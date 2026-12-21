/**
 * codegraph CLI 子进程运行器。
 *
 * 从 index.ts 的 runViaSpawn / runCodegraph 抽出（平台终止、Git 隔离、超时与取消错误
 * 形状保持不变），并收紧取消/超时后的收尾：先终止进程树，等子进程真正 `close` 后才拒绝
 * 调用方。维护窗口/串行槽只有等工作 settle 才会释放，因此下一个写操作不会在旧 CLI 尚未
 * 退出、writer lock 尚未释放时启动。
 */
import { createOutputDecoder, killProcessTree, spawnPortable } from '@hyzyn/dsh-kit';
/** SIGTERM 之后给 CLI 的清理宽限（删锁文件 / flush 输出）；仍不退就整组 SIGKILL。 */
const KILL_GRACE_MS = 3_000;
/** stdout 上限（20 MiB）；超过即终止进程树并报错，stderr 只截断累积不杀进程。 */
const MAX_BUFFER = 20 * 1024 * 1024;
/**
 * 一次 CLI 调用的超时错误。`timedOut` 是给 cliErrorMessage 的**显式**标记
 * （CG22：以前靠 killed/signal 反推，任何带信号的死法——包括被 OOM 杀掉——都会被
 * 报成「超时」，把排障引向 cliTimeoutMs）。killed/signal 保留只是兼容旧断言。
 */
function timeoutError(command, timeoutMs) {
    const error = new Error(`Command failed: ${command} (timeout after ${timeoutMs}ms)`);
    error.killed = true;
    error.signal = 'SIGTERM';
    error.timedOut = true;
    return error;
}
/** 取消错误的统一形状：`cancelled` 供 cliErrorMessage 显式判定，`name` 对齐 AbortError。 */
function cancelledError() {
    const error = new Error('codegraph 命令已取消');
    error.name = 'AbortError';
    error.cancelled = true;
    return error;
}
/**
 * 收尾判定（纯函数，便于覆盖「超时与 close 竞态」）。
 *
 * 为什么必须显式带 `timedOut`：超时时我们先置标志再收进程树，而被杀的子进程会先
 * 触发 `close`——不认这个标志的话，close 分支会抢先以「Command failed: …」结案，
 * `cliErrorMessage` 就认不出超时，卡片报的错也不会点名 `cliTimeoutMs` /
 * `indexTimeoutMs`（Windows CI 上实测到的就是这个）。反过来，**非**超时的信号死亡
 * （被用户 / OOM 杀掉）不会进这个分支，卡片也就不会谎报「超时」。
 */
export function settleCliRun(input) {
    if (input.timedOut)
        return { ok: false, error: timeoutError(input.command, input.timeoutMs) };
    if (input.code === 0)
        return { ok: true, stdout: input.stdout };
    return { ok: false, error: new Error(`Command failed: ${input.command} ${input.args.join(' ')}\n${input.stderr}`) };
}
/**
 * spawn + 自管超时/取消的执行器（全平台唯一路径，CG05）。
 *
 * POSIX 上 `detached: true` 让 CLI 成为进程组长：kit 的 killProcessTree 对 -pid 发
 * 信号时才能连它拉起的子孙（daemon 预热等）一起收；Windows 分支经 cmd.exe
 * （portableSpawnPlan 决定），taskkill /T 本就收整树。stdout 上限按 MAX_BUFFER 卡，
 * 超限杀树报错。cmd.exe 的报错按控制台代码页解码（两个流各持一个容错解码器）。
 */
function runViaSpawn(command, args, cwd, timeoutMs, cancel) {
    return new Promise((resolve, reject) => {
        // 已中止的信号不再拉起子进程：排队期间已取消的操作不能偷偷执行写命令（幽灵写）。
        if (cancel?.aborted) {
            reject(cancelledError());
            return;
        }
        /*
         * 中和被测仓库 `.git/config` 里的「命令执行」配置（2026-10-19 外部测评 issue #13 第 5 条）。
         *
         * 直接执行者是上游 CLI 里的 `git ls-files` / `git diff`；而 `.git/config` 是**仓库内容**
         * 的一部分（压缩包、共享目录、别人给的目录都能带），它有两处能在 `git status` 这类
         * 「看起来只读」的操作里执行命令：
         *
         *   - `core.fsmonitor`：git 会把它当**程序**调用；
         *   - `core.hooksPath`：指向别处的 hooks 目录，`post-index-change` 之类照跑。
         *
         * 本插件连「查看状态」这种只读按钮都会起 CLI，所以用户点一下就可能触发。用
         * `GIT_CONFIG_COUNT` 把这两项在**子进程环境**里覆盖成空值（git ≥ 2.31 支持该机制；
         * 更老的 git 忽略这些变量，行为与改动前一致，不会更糟）。
         *
         * 为什么只覆盖这两项、不覆盖 `filter.<driver>.clean`：那个键的名字由 `.gitattributes`
         * 决定，事先不知道要覆盖哪个；要收它得让上游 CLI 配合（或用不触发过滤器的读法）。
         * 这一层的射程到此为止，边界写进 README 的安全段。
         */
        const gitNeutralizers = {
            GIT_CONFIG_COUNT: '2',
            GIT_CONFIG_KEY_0: 'core.fsmonitor',
            GIT_CONFIG_VALUE_0: '',
            GIT_CONFIG_KEY_1: 'core.hooksPath',
            GIT_CONFIG_VALUE_1: '/dev/null',
        };
        const child = spawnPortable(command, args, {
            cwd,
            windowsHide: true,
            detached: true,
            // 用户环境照旧继承（CLI 需要 PATH / HOME / 代理等），只在上面的两项 git 配置上覆盖
            env: { ...process.env, ...gitNeutralizers },
        });
        let stdout = '';
        let stderr = '';
        /**
         * stdout 已收的**字节数**（CG60）。
         *
         * 为什么单独记：判定上限时用的是 `chunk.length`（Buffer 的字节数），而 `stdout.length`
         * 是 JS 字符串的**字符**数——中文 / emoji 一个字节能占 3–4 个字节，混着加会让上限
         * 系统性偏松（最多放到 4 倍）。MAX_BUFFER 是给「CLI 输出失控」兜底的护栏，护栏本身
         * 不该有 4 倍的误差。
         */
        let stdoutBytes = 0;
        /** stderr 已收的字节数（同一口径，CG60）。 */
        let stderrBytes = 0;
        let settled = false;
        let timedOut = false;
        let cancelled = false;
        let terminating = false;
        let overflowError;
        let timer;
        let escalation;
        // cmd.exe 自己的报错（`'codegraph' 不是内部或外部命令…`）按**控制台代码页**写管道，
        // 中文系统是 CP936；直接 `chunk.toString()` 会把它解成乱码。两条流各持一个解码器：
        // CLI 的 stdout 是 UTF-8、cmd.exe 的 stderr 是 OEM，互不影响。
        const stdoutDecoder = createOutputDecoder();
        const stderrDecoder = createOutputDecoder();
        const drainDecoders = () => {
            stdout += stdoutDecoder.flush();
            stderr += stderrDecoder.flush();
        };
        const clearTimers = () => {
            if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
            }
            if (escalation !== undefined) {
                clearTimeout(escalation);
                escalation = undefined;
            }
        };
        /** SIGTERM 后留一个清理窗口，仍不走就整组 SIGKILL（不加宽限的 SIGKILL 会留下 codegraph.lock）。 */
        const terminate = () => {
            if (terminating)
                return;
            terminating = true;
            // 本运行器经 spawnPortable({ detached: true }) 启动、子进程是组长——group: true
            // 才能连子孙一起收；非 detached 的消费者（如 dsh-mcp 的连接测试）保持默认单杀（CG36）
            void killProcessTree(child.pid, 'SIGTERM', { group: true }).finally(() => {
                if (settled)
                    return;
                escalation = setTimeout(() => {
                    escalation = undefined;
                    if (!settled)
                        void killProcessTree(child.pid, 'SIGKILL', { group: true });
                }, KILL_GRACE_MS);
                // 补刀计时器不为结束中的调用拖住宿主退出
                escalation.unref?.();
            });
        };
        const finish = (outcome) => {
            if (settled)
                return;
            settled = true;
            clearTimers();
            cancel?.removeEventListener('abort', onAbort);
            if (outcome.ok)
                resolve(outcome.stdout);
            else
                reject(outcome.error);
        };
        const settle = (code) => {
            drainDecoders();
            return settleCliRun({ command, args, timeoutMs, timedOut, code, stdout, stderr });
        };
        /**
         * 取消/超时/输出超限只触发终止；真正结算等子进程 `close`，避免维护窗口在子进程
         * 尚未退出、锁文件还没清理完时释放给下一个写操作。
         */
        const onAbort = () => {
            if (settled || cancelled || timedOut || overflowError !== undefined)
                return;
            cancelled = true;
            if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
            }
            terminate();
        };
        cancel?.addEventListener('abort', onAbort, { once: true });
        // timeoutMs 为 0 表示不限时（CG23）：不设计时器
        if (timeoutMs > 0) {
            timer = setTimeout(() => {
                if (settled || cancelled || timedOut || overflowError !== undefined)
                    return;
                // 先置标志、再连进程树一起收：被杀的子进程会先触发 close，标志不到位就会被
                // close 分支抢先结案，超时形状丢失
                timedOut = true;
                timer = undefined;
                terminate();
            }, timeoutMs);
        }
        child.stdout?.on('data', (chunk) => {
            // 终止状态（超时/取消/输出超限）不再累积数据，也不覆盖已确定的失败原因
            if (settled || timedOut || cancelled || overflowError !== undefined)
                return;
            // 字节数判定（CG60）：不能拿字符串长度与 Buffer 长度相加
            stdoutBytes += chunk.length;
            if (stdoutBytes > MAX_BUFFER) {
                overflowError = new Error(`stdout maxBuffer exceeded (${MAX_BUFFER} bytes)`);
                // 只清超时定时器；升级链交由 terminate() 一次排程，后续 data 不再进入本分支
                if (timer !== undefined) {
                    clearTimeout(timer);
                    timer = undefined;
                }
                terminate();
                return;
            }
            stdout += stdoutDecoder.decode(chunk);
        });
        child.stderr?.on('data', (chunk) => {
            if (settled || timedOut || cancelled || overflowError !== undefined)
                return;
            // stderr 不参与结果、只用于报错文案，所以不做杀进程，只停止累积（同样按字节计）
            if (stderrBytes < MAX_BUFFER) {
                stderrBytes += chunk.length;
                stderr += stderrDecoder.decode(chunk);
            }
        });
        child.on('error', (error) => {
            if (settled)
                return;
            if (overflowError !== undefined) {
                finish({ ok: false, error: overflowError });
                return;
            }
            if (timedOut) {
                finish(settle(null));
                return;
            }
            if (cancelled) {
                finish({ ok: false, error: cancelledError() });
                return;
            }
            finish({ ok: false, error });
        });
        child.on('close', (code) => {
            if (settled)
                return;
            if (cancelled && !timedOut) {
                finish({ ok: false, error: cancelledError() });
                return;
            }
            if (overflowError !== undefined) {
                finish({ ok: false, error: overflowError });
                return;
            }
            finish(settle(code));
        });
    });
}
/**
 * 运行 codegraph CLI，返回 stdout；失败时抛错。
 *
 * `cancel` 可选：路由把「请求断连（res close 且未写完）/ POST /cancel」转成 AbortSignal
 * 传进来（CG05/CG30）——关掉标签页不该留下 10 分钟跑不完的 index。取消与超时都等子进程
 * `close` 后才 reject，取消错误带 `cancelled: true` 与 `name: 'AbortError'`。
 */
export async function runCodegraph(command, args, cwd, timeoutMs, cancel) {
    return runViaSpawn(command, args, cwd, timeoutMs, cancel);
}
