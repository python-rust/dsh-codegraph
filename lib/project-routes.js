import { existsSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { admitRoute, readJsonBody, writeJson } from '@hyzyn/dsh-kit';
import { runCodegraph } from './cli-process.js';
import { ancestorIndexAboveGitRoot, assertStatusRoot, canonicalPath, findGitWorktree, findGitWorktreeRoot, indexState as locateIndexState, locateIndex, projectIdentity, resolveIndexedRoot, } from './project-resolution.js';
import { indexArgs, initArgs, syncArgs, uninitArgs, unlockArgs } from './index-maintenance.js';
/** 请求体上限：卡片只发一个小 JSON，512KB 足够。 */
const MAX_JSON_BODY_BYTES = 512 * 1024;
/** query 的 limit 上限：CLI 对超大值会静默回空结果，这里钳住（CG10）。 */
const MAX_QUERY_LIMIT = 10_000;
/**
 * `codegraph files` 参数（P2）。只读：列索引里的文件结构。
 * `--json` 走结构化输出，卡片按行渲染；`--filter` / `--pattern` / `--max-depth`
 * 都是 CLI 自带的旋钮，透传即可（不替用户做取舍）。
 */
export function filesArgs(cwd, options = {}) {
    const args = ['files', '--json', '--path', cwd];
    if (options.filter !== undefined && options.filter !== '')
        args.push('--filter', options.filter);
    if (options.pattern !== undefined && options.pattern !== '')
        args.push('--pattern', options.pattern);
    if (options.maxDepth !== undefined)
        args.push('--max-depth', String(options.maxDepth));
    return args;
}
/**
 * `codegraph context` 参数（P2）：为一个任务话题组装上下文（相关符号 + 关系 + 代码块）。
 * 与 `explore` 的区别是它面向「一个任务」而不是「一个区域」。
 */
export function contextArgs(cwd, task, options = {}) {
    const args = ['context', '--path', cwd];
    if (options.maxNodes !== undefined)
        args.push('--max-nodes', String(options.maxNodes));
    return [...args, '--', task];
}
/**
 * `codegraph explore` 参数（P2）：旗舰子命令，与 MCP 的 `codegraph_explore` 同输出。
 * 卡片补它是因为**模型**那条路走 MCP、而人在卡片上此前够不着同一个能力。
 */
export function exploreArgs(cwd, query, options = {}) {
    const args = ['explore', '--path', cwd];
    if (options.maxFiles !== undefined)
        args.push('--max-files', String(options.maxFiles));
    return [...args, '--', query];
}
/** 未索引时拼进状态 note 的原因描述（点名家目录这个最常见的坑）。 */
function indexProblem(state) {
    return state === 'not-a-project'
        ? '的 .codegraph/ 里没有索引库，不是 codegraph 项目（家目录最常见：~/.codegraph 是 CLI 自身的安装目录）'
        : '及其祖先（到 git 根为止）都没有 .codegraph/ 索引';
}
/** 与前运行器一致的取消错误形状：`cancelled` 供失败响应识别，name 对齐 AbortError。 */
function cancelledError() {
    const error = new Error('codegraph 命令已取消');
    error.name = 'AbortError';
    error.cancelled = true;
    return error;
}
function throwIfCancelled(...signals) {
    for (const signal of signals) {
        if (signal?.aborted === true)
            throw cancelledError();
    }
}
/** 把 CLI 调用的错误翻成卡片上看得懂的文案（超时/取消显式标记，CG22）。 */
function cliErrorMessage(error, timeoutMs, timeoutHint) {
    const failure = error;
    if (failure?.cancelled === true)
        return 'codegraph 命令已取消';
    if (failure?.timedOut === true)
        return `codegraph 命令超时（>${timeoutMs}ms）：可用插件配置 ${timeoutHint} 调大`;
    return error instanceof Error ? error.message : String(error);
}
function tryParseJson(text) {
    try {
        return JSON.parse(text);
    }
    catch {
        return undefined;
    }
}
function queryString(url) {
    try {
        return new URL(url ?? '/', 'http://localhost').searchParams;
    }
    catch {
        return new URLSearchParams();
    }
}
function worktreeMismatchValue(status) {
    if (status === null || typeof status !== 'object')
        return undefined;
    const record = status;
    for (const candidate of [record.worktreeMismatch, record.index?.worktreeMismatch]) {
        if (candidate !== undefined && candidate !== null && candidate !== false)
            return candidate;
    }
    return undefined;
}
/** 已有索引的 409 文案（init 入口与排队窗口复核共用）。 */
const INIT_EXISTING_INDEX_ERROR = '该目录（或其祖先）已有索引；要重建请用「重建索引」';
/** 规范化绝对路径中 ancestor 是否是 descendant 的严格祖先（不含自身）。 */
function isStrictAncestorPath(ancestor, descendant) {
    const rel = relative(ancestor, descendant);
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
/**
 * 手工 init 前的权威状态判定。
 *
 * 已索引候选遇到 initialized:false 且 projectPath 明确等于目标时允许安全修复；子仓目标
 * 被 CLI 回退到其独立祖先时，也允许在子仓自己的 Git 根 init（绝不写 CLI 返回的祖先）。
 * 其余有效库、缺路径/乱序结果与 worktreeMismatch 一律拒绝，绝不带 force 覆盖。
 */
function classifyInitIndexStatus(cwd, target, status) {
    if (status === null || typeof status !== 'object' || Array.isArray(status)) {
        throw new Error(`CodeGraph status 返回了无法识别的结果，无法确认索引状态：${target}；已拒绝手动初始化`);
    }
    const record = status;
    const canonicalTarget = canonicalPath(target);
    const initialized = record.initialized;
    if (initialized === false) {
        if (worktreeMismatchValue(status) !== undefined) {
            throw new Error(`CodeGraph status 带 worktreeMismatch，无法确认索引状态：${target}；已拒绝手动初始化`);
        }
        const projectPath = record.projectPath;
        if (typeof projectPath !== 'string' || projectPath.trim() === '' || !isAbsolute(projectPath)) {
            throw new Error(`CodeGraph status 显示未初始化但缺少有效的绝对 projectPath（期望目标：${target}），无法确认精确目标；已拒绝手动初始化`);
        }
        const reported = canonicalPath(projectPath);
        if (reported !== canonicalTarget) {
            throw new Error(`CodeGraph status 返回的 projectPath（${reported}）与确认的索引根（${canonicalTarget}）不一致；无法确认精确目标尚未初始化，已拒绝手动初始化`);
        }
        return 'repair';
    }
    if (initialized !== true) {
        throw new Error(`CodeGraph status 缺少 initialized 布尔值，无法确认索引状态：${target}；已拒绝手动初始化`);
    }
    try {
        assertStatusRoot(target, status);
        return 'existing';
    }
    catch {
        /* 用 projectPath 区分独立子仓回退与其它不明确结果。 */
    }
    const projectPath = record.projectPath;
    if (typeof projectPath !== 'string' || projectPath.trim() === '' || !isAbsolute(projectPath)) {
        throw new Error(`CodeGraph status 缺少有效的 projectPath（期望索引根：${target}），无法确认索引归属；已拒绝手动初始化`);
    }
    const reported = canonicalPath(projectPath);
    if (reported !== canonicalTarget && isStrictAncestorPath(reported, canonicalTarget)) {
        const gitRoot = findGitWorktreeRoot(cwd);
        if (gitRoot !== undefined && canonicalPath(gitRoot) === canonicalTarget)
            return 'repair';
        return 'existing';
    }
    if (worktreeMismatchValue(status) !== undefined) {
        throw new Error(`CodeGraph 索引与当前 Git 工作树不匹配（worktreeMismatch）：确认的索引根是 ${canonicalTarget}；无法确认索引状态，已拒绝手动初始化`);
    }
    if (reported === canonicalTarget) {
        throw new Error(`CodeGraph status 与确认的索引根（${canonicalTarget}）无法对齐；无法确认索引状态，已拒绝手动初始化`);
    }
    throw new Error(`CodeGraph status 返回的 projectPath（${reported}）与确认的索引根（${canonicalTarget}）不一致；无法确认索引状态，已拒绝手动初始化`);
}
export function createProjectRoutes(deps) {
    const cli = deps.cli;
    const guard = (req, res, method) => {
        const rejection = admitRoute(deps.ctx, req);
        if (rejection !== undefined) {
            writeJson(res, rejection.status, { error: rejection.error });
            return false;
        }
        if (req.method !== method) {
            writeJson(res, 405, { error: 'method not allowed: ' + String(req.method) });
            return false;
        }
        return true;
    };
    /** GUI/API 当前项目：settings 里保存过的 defaultPath 优先，其次插件配置 / 进程 cwd。 */
    const currentDefaultPath = () => {
        const current = deps.runtime()?.current.defaultPath.trim();
        return current !== undefined && current !== '' ? current : deps.defaultPath || process.cwd();
    };
    const resolvePath = (params) => {
        const target = params.get('path')?.trim() || currentDefaultPath();
        // GUI 的只读查询/状态入口同样算「显式路径」：bridge 生效且条件满足时挂 HEAD watcher。
        deps.watchIndexedRoot(target);
        return target;
    };
    const failCli = (res, cwd, error) => {
        deps.recordFailure?.('cli', cwd, error);
        writeJson(res, 500, { ok: false, error: cliErrorMessage(error, cli.cliTimeoutMs, 'cliTimeoutMs'), path: cwd });
    };
    const failIndex = (res, cwd, error) => {
        deps.recordFailure?.('index', cwd, error);
        writeJson(res, 500, { ok: false, error: cliErrorMessage(error, cli.indexTimeoutMs, 'indexTimeoutMs'), path: cwd });
    };
    /** 目标必须真是个目录——写动作不能凭字符串开工，也挡住排队期间目录被删。 */
    const directoryError = (target) => {
        try {
            if (!existsSync(target))
                return '路径不存在: ' + target;
            if (!statSync(target).isDirectory())
                return '路径不是目录: ' + target;
            return undefined;
        }
        catch (error) {
            return '路径不可访问: ' + (error instanceof Error ? error.message : String(error));
        }
    };
    /** 正整数查询参数（CG10）：缺省 undefined，非法值返回 400 文案。 */
    const positiveIntParam = (raw, name) => {
        if (raw === undefined || raw === '')
            return {};
        const parsed = Number(raw);
        if (!Number.isInteger(parsed) || parsed < 1)
            return { error: `${name} 必须是正整数: ${raw}` };
        return { value: parsed };
    };
    const readPostBody = async (req, res) => {
        const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
        if (body === undefined) {
            writeJson(res, 400, { error: 'invalid JSON body' });
            return undefined;
        }
        return body;
    };
    const run = async (args, cwd, timeoutMs = cli.cliTimeoutMs, cancel) => {
        const output = await runCodegraph(cli.command, args, cwd, timeoutMs, cancel);
        return { ok: true, output, data: tryParseJson(output) };
    };
    const runJson = async (args, cwd) => {
        const output = await runCodegraph(cli.command, args, cwd, cli.cliTimeoutMs);
        const data = tryParseJson(output);
        if (data === undefined)
            return { ok: true, output, data: { raw: output } };
        return { ok: true, output, data };
    };
    /** 权威 status：解析不了就抛错，绝不把未知/借用的索引当有效。 */
    const assertAuthoritativeIndex = async (target, signal) => {
        const output = await runCodegraph(cli.command, ['status', '--json', '--', target], target, cli.cliTimeoutMs, signal);
        const status = tryParseJson(output);
        if (status === undefined) {
            throw new Error(`codegraph status --json 输出不是合法 JSON，无法确认索引根：${target}；已拒绝`);
        }
        assertStatusRoot(target, status);
    };
    /** 手工 init 的权威 status：只把解析后的结果交给 classifyInitIndexStatus 决定是否可修复。 */
    const initStatusDecision = async (cwd, target, signal) => {
        const output = await runCodegraph(cli.command, ['status', '--json', '--', target], target, cli.cliTimeoutMs, signal);
        const status = tryParseJson(output);
        if (status === undefined) {
            throw new Error(`codegraph status --json 输出不是合法 JSON，无法确认索引状态：${target}；已拒绝手动初始化`);
        }
        return classifyInitIndexStatus(cwd, target, status);
    };
    /** 运行中的路由请求登记表（路径 → 控制器集合）：POST /cancel 的靶子（CG05）。 */
    const activeRuns = new Map();
    /** 登记 / 注销一次可取消运行；同路径可并存多个请求，注销只摘自己的那份。 */
    const trackRun = (cwd, controller) => {
        let controllers = activeRuns.get(cwd);
        if (controllers === undefined) {
            controllers = new Set();
            activeRuns.set(cwd, controllers);
        }
        controllers.add(controller);
        return () => {
            const current = activeRuns.get(cwd);
            if (current === undefined)
                return;
            current.delete(controller);
            if (current.size === 0)
                activeRuns.delete(cwd);
        };
    };
    /** 请求断连 → abort（CG30）：客户端没在等时不留下跑不完的 CLI。 */
    const abortOnDisconnect = (res, controller) => {
        const withOn = res;
        if (typeof withOn.on !== 'function')
            return;
        withOn.on('close', () => {
            const writableEnded = res.writableEnded;
            if (writableEnded !== true)
                controller.abort();
        });
    };
    /** 写成功但 bridge 重连失败：仍算写成功，单独带出 bridgeWarning。 */
    const bridgeWarning = () => {
        try {
            const recovery = deps.bridgeStatus?.()?.recoveryError;
            if (typeof recovery !== 'string' || recovery.trim() === '')
                return undefined;
            return recovery;
        }
        catch {
            return undefined;
        }
    };
    const okBody = (path, output, extra = {}) => {
        const warning = bridgeWarning();
        return { ok: true, path, output, ...extra, ...(warning === undefined ? {} : { bridgeWarning: warning }) };
    };
    const invalidatePaths = (...paths) => {
        for (const path of new Set(paths)) {
            try {
                deps.indexMaintenance.invalidate(path);
            }
            catch {
                /* 缓存失效失败不覆盖路由响应 */
            }
        }
    };
    /** 登记请求路径与写入根（同一 controller 去重）；返回释放函数。 */
    const trackTarget = (cwd, target, controller) => {
        const untrackCwd = trackRun(cwd, controller);
        if (target === cwd)
            return untrackCwd;
        const untrackTarget = trackRun(target, controller);
        return () => {
            untrackCwd();
            untrackTarget();
        };
    };
    /**
     * 读路由的目标路径：已索引根直接作为 --path，避免 CLI 越过 .git 借用父仓/主仓索引；
     * 在 Git 边界内没有自己的索引、且 CLI 会向上借库时拒绝查询。
     *
     * 存在可借来源（linked worktree、Git 根上方还有索引、或 Git 内的子项目索引）时，
     * 哪怕本地解析出了候选根也要再跑一次权威 status 并核对 projectPath/worktreeMismatch，
     * 防止 ≥100 字节无 schema 假库或同路径换库被当成自己的索引；无可借祖先才走轻量路径。
     * 非 Git 项目同理：自身有候选但更高层还有索引，CLI 也可能越过候选借用更高层的根。
     */
    const readTargetFor = async (cwd) => {
        const indexed = resolveIndexedRoot(cwd);
        const git = findGitWorktree(cwd);
        if (indexed === undefined) {
            if (git !== undefined) {
                if (git.linked) {
                    throw new Error(`当前工作树（${git.root}）没有自己的 CodeGraph 索引；拒绝借用主仓库或其他工作树的索引，请先在当前工作树根初始化索引`);
                }
                const ancestor = ancestorIndexAboveGitRoot(git.root);
                if (ancestor !== undefined) {
                    throw new Error(`当前 Git 仓库（${git.root}）没有自己的 CodeGraph 索引，父目录 ${ancestor} 的索引属于其他仓库；拒绝借用父仓库索引，请先初始化当前仓库`);
                }
            }
            return cwd;
        }
        if (git !== undefined) {
            const canonicalRoot = canonicalPath(indexed);
            const borrowRisk = git.linked
                || canonicalPath(git.root) !== canonicalRoot
                || ancestorIndexAboveGitRoot(git.root) !== undefined;
            if (borrowRisk) {
                try {
                    await assertAuthoritativeIndex(indexed);
                }
                catch (error) {
                    throw new Error(`无法确认当前项目的独立索引：${error instanceof Error ? error.message : String(error)}`);
                }
            }
        }
        else if (ancestorIndexAboveGitRoot(indexed) !== undefined) {
            // 非 Git 的自身候选之上还有索引：CLI 可能继续向上借根，必须用权威 status 确认候选就是它。
            try {
                await assertAuthoritativeIndex(indexed);
            }
            catch (error) {
                throw new Error(`无法确认当前项目的独立索引：${error instanceof Error ? error.message : String(error)}`);
            }
        }
        return indexed;
    };
    const syncNotIndexedError = (cwd) => new Error(findGitWorktreeRoot(cwd) !== undefined
        ? '当前仓库没有可同步的索引，请先初始化'
        : '当前目录没有可同步的索引，请先初始化');
    const indexNotIndexedError = (cwd) => new Error(findGitWorktreeRoot(cwd) !== undefined
        ? '当前仓库没有可重建的索引，请先初始化'
        : '当前目录没有可重建的索引，请先初始化');
    const targetChangedError = (action, cwd, target, detail) => new Error(`写入目标已变化：${action} 排队期间 ${cwd} 的索引根已变化或消失（原确认根 ${target}）` + (detail === undefined ? '' : `：${detail}`) + '；请刷新后重试');
    /** 写入口快照：确认根 canonical + 同一路径的索引库身份；排队后/写前都要与它比对。 */
    const verifyConfirmedRoot = (action, cwd, target, confirmedCanonical, expectedIdentity) => {
        if (canonicalPath(target) !== confirmedCanonical) {
            throw targetChangedError(action, cwd, target, '同一路径的 canonical 目标已变化');
        }
        const currentIdentity = projectIdentity(target);
        if (expectedIdentity === undefined) {
            if (currentIdentity !== undefined) {
                throw targetChangedError(action, cwd, target, '排队期间同一路径出现了新的索引库');
            }
            return;
        }
        if (currentIdentity === undefined) {
            throw targetChangedError(action, cwd, target, '索引库已消失');
        }
        if (currentIdentity !== expectedIdentity) {
            throw targetChangedError(action, cwd, target, '同一路径的索引库已被替换');
        }
    };
    /** /index、/sync、/uninit 取得窗口后的最终复核：目录仍在、解析根仍是确认的同一 canonical 根。 */
    const revalidateIndexedTarget = (action, cwd, target) => {
        const invalid = directoryError(cwd) ?? (cwd === target ? undefined : directoryError(target));
        if (invalid !== undefined)
            throw targetChangedError(action, cwd, target, invalid);
        const current = resolveIndexedRoot(cwd);
        if (current === undefined || canonicalPath(current) !== canonicalPath(target)) {
            throw targetChangedError(action, cwd, target, current === undefined ? '索引已不存在' : `当前解析根为 ${current}`);
        }
    };
    const localUninitializedStatus = (cwd, status) => {
        const record = status !== null && typeof status === 'object' ? status : undefined;
        const local = {
            initialized: false,
            projectPath: cwd,
            version: record?.version,
            lastIndexed: null,
        };
        const mismatch = worktreeMismatchValue(status);
        if (mismatch !== undefined)
            local.worktreeMismatch = mismatch;
        return local;
    };
    const unlockBorrowSnapshot = (cwd) => {
        const resolved = resolveIndexedRoot(cwd);
        const git = findGitWorktree(cwd);
        const ancestor = git === undefined ? undefined : ancestorIndexAboveGitRoot(git.root);
        return {
            canonicalResolved: resolved === undefined ? undefined : canonicalPath(resolved),
            gitRoot: git === undefined ? undefined : canonicalPath(git.root),
            linked: git?.linked === true,
            ancestor: ancestor === undefined ? undefined : canonicalPath(ancestor),
            risk: resolved !== undefined || (git !== undefined && (git.linked || ancestor !== undefined)),
        };
    };
    const sameUnlockBorrow = (a, b) => a.canonicalResolved === b.canonicalResolved
        && a.gitRoot === b.gitRoot
        && a.linked === b.linked
        && a.ancestor === b.ancestor;
    const routes = [
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/status',
            handler: async (req, res) => {
                if (!guard(req, res, 'GET'))
                    return;
                const params = queryString(req.url);
                const cwd = resolvePath(params);
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                const indexedRoot = resolveIndexedRoot(cwd);
                const git = findGitWorktree(cwd);
                // 未索引的 Git 仓/工作树若上方/主仓有索引，CLI status 会越过 .git 借用父仓：
                // 不启动这次读，直接按本地未初始化返回，避免展示父仓统计。
                const wouldBorrow = indexedRoot === undefined && git !== undefined
                    && (git.linked || ancestorIndexAboveGitRoot(git.root) !== undefined);
                if (wouldBorrow) {
                    deps.projects.note(cwd, 'status 查询');
                    deps.watchIndexedRoot(cwd);
                    const local = localUninitializedStatus(cwd, undefined);
                    writeJson(res, 200, { ok: true, path: cwd, status: local, raw: JSON.stringify(local) });
                    return;
                }
                try {
                    const { output, data } = await runJson(['status', '--json', '--', cwd], cwd);
                    // 查过状态 = 用户正在关注这个项目 → 进项目列表（P2）
                    deps.projects.note(cwd, 'status 查询');
                    deps.watchIndexedRoot(cwd);
                    const status = data;
                    if (status?.initialized === true) {
                        let confirmed = false;
                        if (indexedRoot !== undefined) {
                            try {
                                assertStatusRoot(indexedRoot, status);
                                confirmed = true;
                            }
                            catch {
                                confirmed = false;
                            }
                        }
                        // 解析不到有效索引、或 CLI 返回的 projectPath/worktreeMismatch 与确认根不一致：
                        // 不把父仓/其他工作树的状态展示给当前项目。
                        if (!confirmed) {
                            const local = localUninitializedStatus(cwd, status);
                            writeJson(res, 200, { ok: true, path: cwd, status: local, raw: JSON.stringify(local) });
                            return;
                        }
                    }
                    writeJson(res, 200, { ok: true, path: cwd, status: data, raw: output });
                }
                catch (error) {
                    failCli(res, cwd, error);
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/query',
            handler: async (req, res) => {
                if (!guard(req, res, 'GET'))
                    return;
                const params = queryString(req.url);
                const cwd = resolvePath(params);
                const q = params.get('q')?.trim() ?? '';
                if (!q) {
                    writeJson(res, 400, { error: '缺少 q 参数' });
                    return;
                }
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                const limitCheck = positiveIntParam(params.get('limit')?.trim(), 'limit');
                if (limitCheck.error !== undefined) {
                    writeJson(res, 400, { error: limitCheck.error });
                    return;
                }
                const limit = Math.min(limitCheck.value ?? 10, MAX_QUERY_LIMIT);
                // `-k/--kind`（P2 查询参数面板）：CLI 自带按节点类型过滤，值不做白名单。
                const kind = params.get('kind')?.trim();
                if (kind !== undefined && kind !== '' && kind.startsWith('-')) {
                    writeJson(res, 400, { error: 'kind 不能以 - 开头: ' + kind });
                    return;
                }
                try {
                    const target = await readTargetFor(cwd);
                    // 位置参数前补 `--`（CG09）：`-abc` 会撞上 commander 的 unknown option。
                    const args = ['query', '--json', '--path', target, '--limit', String(limit)];
                    if (kind !== undefined && kind !== '')
                        args.push('--kind', kind);
                    args.push('--', q);
                    const { output, data } = await runJson(args, target);
                    writeJson(res, 200, { ok: true, path: cwd, results: data, raw: output });
                }
                catch (error) {
                    failCli(res, cwd, error);
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/callers',
            handler: async (req, res) => {
                if (!guard(req, res, 'GET'))
                    return;
                const params = queryString(req.url);
                const cwd = resolvePath(params);
                const symbol = params.get('symbol')?.trim() ?? '';
                if (!symbol) {
                    writeJson(res, 400, { error: '缺少 symbol 参数' });
                    return;
                }
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                const limitCheck = positiveIntParam(params.get('limit')?.trim(), 'limit');
                if (limitCheck.error !== undefined) {
                    writeJson(res, 400, { error: limitCheck.error });
                    return;
                }
                try {
                    const target = await readTargetFor(cwd);
                    const args = ['callers', '--json', '--path', target];
                    if (limitCheck.value !== undefined)
                        args.push('--limit', String(Math.min(limitCheck.value, MAX_QUERY_LIMIT)));
                    args.push('--', symbol);
                    const { output, data } = await runJson(args, target);
                    writeJson(res, 200, { ok: true, path: cwd, symbol, callers: data, raw: output });
                }
                catch (error) {
                    failCli(res, cwd, error);
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/callees',
            handler: async (req, res) => {
                if (!guard(req, res, 'GET'))
                    return;
                const params = queryString(req.url);
                const cwd = resolvePath(params);
                const symbol = params.get('symbol')?.trim() ?? '';
                if (!symbol) {
                    writeJson(res, 400, { error: '缺少 symbol 参数' });
                    return;
                }
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                const limitCheck = positiveIntParam(params.get('limit')?.trim(), 'limit');
                if (limitCheck.error !== undefined) {
                    writeJson(res, 400, { error: limitCheck.error });
                    return;
                }
                try {
                    const target = await readTargetFor(cwd);
                    const args = ['callees', '--json', '--path', target];
                    if (limitCheck.value !== undefined)
                        args.push('--limit', String(Math.min(limitCheck.value, MAX_QUERY_LIMIT)));
                    args.push('--', symbol);
                    const { output, data } = await runJson(args, target);
                    writeJson(res, 200, { ok: true, path: cwd, symbol, callees: data, raw: output });
                }
                catch (error) {
                    failCli(res, cwd, error);
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/impact',
            handler: async (req, res) => {
                if (!guard(req, res, 'GET'))
                    return;
                const params = queryString(req.url);
                const cwd = resolvePath(params);
                const symbol = params.get('symbol')?.trim() ?? '';
                if (!symbol) {
                    writeJson(res, 400, { error: '缺少 symbol 参数' });
                    return;
                }
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                const depthCheck = positiveIntParam(params.get('depth')?.trim(), 'depth');
                if (depthCheck.error !== undefined) {
                    writeJson(res, 400, { error: depthCheck.error });
                    return;
                }
                const depth = String(depthCheck.value ?? 2);
                try {
                    const target = await readTargetFor(cwd);
                    const { output, data } = await runJson(['impact', '--json', '--path', target, '--depth', depth, '--', symbol], target);
                    writeJson(res, 200, { ok: true, path: cwd, symbol, impact: data, raw: output });
                }
                catch (error) {
                    failCli(res, cwd, error);
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/node',
            handler: async (req, res) => {
                if (!guard(req, res, 'GET'))
                    return;
                const params = queryString(req.url);
                const cwd = resolvePath(params);
                const name = params.get('name')?.trim() ?? '';
                if (!name) {
                    writeJson(res, 400, { error: '缺少 name 参数' });
                    return;
                }
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                const file = params.get('file')?.trim();
                if (file !== undefined && file.startsWith('-')) {
                    writeJson(res, 400, { error: 'file 不能以 - 开头: ' + file });
                    return;
                }
                try {
                    const target = await readTargetFor(cwd);
                    const args = ['node', '--path', target];
                    if (file)
                        args.push('--file', file);
                    // 刻意**不带 --json**：CLI 的 node 子命令没有这个旗标（CG27 钉住）。
                    args.push('--', name);
                    const { output, data } = await run(args, target);
                    writeJson(res, 200, { ok: true, path: cwd, name, node: data ?? output, raw: output });
                }
                catch (error) {
                    writeJson(res, 500, { ok: false, error: cliErrorMessage(error, cli.cliTimeoutMs, 'cliTimeoutMs'), path: cwd, name });
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/sync',
            handler: async (req, res) => {
                if (!guard(req, res, 'POST'))
                    return;
                const body = await readPostBody(req, res);
                if (body === undefined)
                    return;
                const cwd = (typeof body.path === 'string' && body.path.trim()) || currentDefaultPath();
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                const resolved = resolveIndexedRoot(cwd);
                if (resolved === undefined) {
                    invalidatePaths(cwd);
                    failIndex(res, cwd, syncNotIndexedError(cwd));
                    return;
                }
                const target = resolved;
                const confirmedCanonical = canonicalPath(target);
                const confirmedIdentity = projectIdentity(target);
                const controller = new AbortController();
                const untrack = trackTarget(cwd, target, controller);
                abortOnDisconnect(res, controller);
                try {
                    const result = await deps.operations.run(target, async (signal) => {
                        throwIfCancelled(signal, controller.signal);
                        revalidateIndexedTarget('sync', cwd, target);
                        throwIfCancelled(signal, controller.signal);
                        await assertAuthoritativeIndex(target, signal);
                        throwIfCancelled(signal, controller.signal);
                        revalidateIndexedTarget('sync', cwd, target);
                        verifyConfirmedRoot('sync', cwd, target, confirmedCanonical, confirmedIdentity);
                        throwIfCancelled(signal, controller.signal);
                        const { output } = await run(syncArgs(target), target, cli.indexTimeoutMs, signal);
                        return { output };
                    }, controller.signal);
                    deps.watchIndexedRoot(target);
                    writeJson(res, 200, okBody(target, result.output));
                }
                catch (error) {
                    failIndex(res, cwd, error);
                }
                finally {
                    invalidatePaths(cwd, target);
                    untrack();
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/index',
            handler: async (req, res) => {
                if (!guard(req, res, 'POST'))
                    return;
                const body = await readPostBody(req, res);
                if (body === undefined)
                    return;
                const cwd = (typeof body.path === 'string' && body.path.trim()) || currentDefaultPath();
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                // 用户手动重建：先清自动维护留下的失败冷却，成功后再清一次（含子目录解析到 root）。
                deps.indexMaintenance.clearCooldown(cwd);
                const resolved = resolveIndexedRoot(cwd);
                if (resolved === undefined) {
                    invalidatePaths(cwd);
                    failIndex(res, cwd, indexNotIndexedError(cwd));
                    return;
                }
                const target = resolved;
                const confirmedCanonical = canonicalPath(target);
                const confirmedIdentity = projectIdentity(target);
                const controller = new AbortController();
                const untrack = trackTarget(cwd, target, controller);
                abortOnDisconnect(res, controller);
                try {
                    const result = await deps.operations.run(target, async (signal) => {
                        throwIfCancelled(signal, controller.signal);
                        revalidateIndexedTarget('index', cwd, target);
                        throwIfCancelled(signal, controller.signal);
                        await assertAuthoritativeIndex(target, signal);
                        throwIfCancelled(signal, controller.signal);
                        revalidateIndexedTarget('index', cwd, target);
                        verifyConfirmedRoot('index', cwd, target, confirmedCanonical, confirmedIdentity);
                        throwIfCancelled(signal, controller.signal);
                        const { output } = await run(indexArgs(target, cli.indexForce), target, cli.indexTimeoutMs, signal);
                        return { output };
                    }, controller.signal);
                    deps.indexMaintenance.clearCooldown(cwd);
                    deps.watchIndexedRoot(target);
                    writeJson(res, 200, okBody(target, result.output));
                }
                catch (error) {
                    failIndex(res, cwd, error);
                }
                finally {
                    invalidatePaths(cwd, target);
                    untrack();
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/unlock',
            handler: async (req, res) => {
                if (!guard(req, res, 'POST'))
                    return;
                const body = await readPostBody(req, res);
                if (body === undefined)
                    return;
                const cwd = (typeof body.path === 'string' && body.path.trim()) || currentDefaultPath();
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                const resolved = resolveIndexedRoot(cwd);
                // unlock 只在「祖先/主仓/父目录存在可借用的有效索引」时才需要强制权威校验：
                // 此时按确认根执行（子目录请求也落到索引根），无法确认就拒绝；
                // 没有任何可借索引时保留传统无锁幂等行为（清陈旧锁不依赖 status 成功）。
                const entryBorrow = unlockBorrowSnapshot(cwd);
                const target = resolved ?? cwd;
                // coordinator.assertAllowed 只放行已确认的写入根：无本地索引且 Git 工作树确认无借用风险时，
                // 仅把队列归属换成 canonical Git 根；执行目标、响应路径与快照/根变化检查仍按请求目录。
                const queueTarget = resolved === undefined && !entryBorrow.risk && entryBorrow.gitRoot !== undefined
                    ? entryBorrow.gitRoot
                    : target;
                const confirmedCanonical = canonicalPath(target);
                const confirmedIdentity = projectIdentity(target);
                const controller = new AbortController();
                const untrack = trackTarget(cwd, target, controller);
                abortOnDisconnect(res, controller);
                try {
                    const result = await deps.operations.run(queueTarget, async (signal) => {
                        throwIfCancelled(signal, controller.signal);
                        // 排队期间可能在 candidate/.git 边界之上新长出可借索引：resolveIndexedRoot 止步 .git，
                        // 必须重新比较含 ancestor 在内的完整候选快照，不能只看排队前的 borrowRisk。
                        const windowBorrow = unlockBorrowSnapshot(cwd);
                        if (!sameUnlockBorrow(windowBorrow, entryBorrow)) {
                            throw targetChangedError('unlock', cwd, target, '排队期间可出现借用的索引或工作树已变化');
                        }
                        if (resolved !== undefined) {
                            revalidateIndexedTarget('unlock', cwd, target);
                        }
                        else {
                            const invalidTarget = directoryError(cwd);
                            if (invalidTarget !== undefined)
                                throw targetChangedError('unlock', cwd, target, invalidTarget);
                        }
                        if (windowBorrow.risk) {
                            throwIfCancelled(signal, controller.signal);
                            await assertAuthoritativeIndex(target, signal);
                            throwIfCancelled(signal, controller.signal);
                        }
                        const settledBorrow = unlockBorrowSnapshot(cwd);
                        if (!sameUnlockBorrow(settledBorrow, entryBorrow)) {
                            throw targetChangedError('unlock', cwd, target, '排队期间可出现借用的索引或工作树已变化');
                        }
                        if (resolved !== undefined) {
                            revalidateIndexedTarget('unlock', cwd, target);
                        }
                        else {
                            const invalidTarget = directoryError(cwd);
                            if (invalidTarget !== undefined)
                                throw targetChangedError('unlock', cwd, target, invalidTarget);
                        }
                        verifyConfirmedRoot('unlock', cwd, target, confirmedCanonical, confirmedIdentity);
                        throwIfCancelled(signal, controller.signal);
                        const { output } = await run(unlockArgs(target), target, cli.cliTimeoutMs, signal);
                        return { output };
                    }, controller.signal);
                    writeJson(res, 200, okBody(target, result.output));
                }
                catch (error) {
                    failCli(res, cwd, error);
                }
                finally {
                    invalidatePaths(cwd, target);
                    untrack();
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/files',
            handler: async (req, res) => {
                // 索引里的文件结构（P2）。只读；三个过滤旋钮都是 CLI 自带的，透传不替用户取舍。
                if (!guard(req, res, 'GET'))
                    return;
                const params = queryString(req.url);
                const cwd = resolvePath(params);
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                const maxDepthCheck = positiveIntParam(params.get('maxDepth')?.trim(), 'maxDepth');
                if (maxDepthCheck.error !== undefined) {
                    writeJson(res, 400, { error: maxDepthCheck.error });
                    return;
                }
                try {
                    const target = await readTargetFor(cwd);
                    const args = filesArgs(target, {
                        filter: params.get('filter')?.trim(),
                        pattern: params.get('pattern')?.trim(),
                        maxDepth: maxDepthCheck.value,
                    });
                    const { output, data } = await runJson(args, target);
                    writeJson(res, 200, { ok: true, path: cwd, files: data, raw: output });
                }
                catch (error) {
                    failCli(res, cwd, error);
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/explore',
            handler: async (req, res) => {
                // 旗舰子命令（P2）：与 MCP 的 codegraph_explore 同输出。
                if (!guard(req, res, 'GET'))
                    return;
                const params = queryString(req.url);
                const cwd = resolvePath(params);
                const query = params.get('q')?.trim() ?? '';
                if (query === '') {
                    writeJson(res, 400, { error: '缺少 q 参数' });
                    return;
                }
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                const maxFilesCheck = positiveIntParam(params.get('maxFiles')?.trim(), 'maxFiles');
                if (maxFilesCheck.error !== undefined) {
                    writeJson(res, 400, { error: maxFilesCheck.error });
                    return;
                }
                try {
                    const target = await readTargetFor(cwd);
                    // explore 输出是 markdown（不是 JSON），所以走 run 而不是 runJson。
                    const { output } = await run(exploreArgs(target, query, { maxFiles: maxFilesCheck.value }), target);
                    writeJson(res, 200, { ok: true, path: cwd, query, output });
                }
                catch (error) {
                    failCli(res, cwd, error);
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/context',
            handler: async (req, res) => {
                // 为一个任务组装上下文（P2）：与 explore 的区别是面向任务而非区域。
                if (!guard(req, res, 'GET'))
                    return;
                const params = queryString(req.url);
                const cwd = resolvePath(params);
                const task = params.get('q')?.trim() ?? '';
                if (task === '') {
                    writeJson(res, 400, { error: '缺少 q 参数' });
                    return;
                }
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                const maxNodesCheck = positiveIntParam(params.get('maxNodes')?.trim(), 'maxNodes');
                if (maxNodesCheck.error !== undefined) {
                    writeJson(res, 400, { error: maxNodesCheck.error });
                    return;
                }
                try {
                    const target = await readTargetFor(cwd);
                    const { output } = await run(contextArgs(target, task, { maxNodes: maxNodesCheck.value }), target);
                    writeJson(res, 200, { ok: true, path: cwd, task, output });
                }
                catch (error) {
                    failCli(res, cwd, error);
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/uninit',
            handler: async (req, res) => {
                // 删除 `.codegraph/`（P2）：目标必须真是目录 + 必须有可撤销的索引；CLI 一律带 -f。
                if (!guard(req, res, 'POST'))
                    return;
                const body = await readPostBody(req, res);
                if (body === undefined)
                    return;
                const cwd = (typeof body.path === 'string' && body.path.trim()) || currentDefaultPath();
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                const found = locateIndex(cwd);
                if (found.state !== 'indexed') {
                    writeJson(res, 409, {
                        ok: false,
                        path: cwd,
                        error: `该目录${indexProblem(found.state)}，没有可撤销的索引`,
                    });
                    return;
                }
                const target = found.projectPath ?? cwd;
                const confirmedCanonical = canonicalPath(target);
                const confirmedIdentity = projectIdentity(target);
                const controller = new AbortController();
                // CG52：请求路径与索引根都登记，取消按任一键都命中且按 controller 去重。
                const untrack = trackTarget(cwd, target, controller);
                abortOnDisconnect(res, controller);
                try {
                    const result = await deps.operations.run(target, async (signal) => {
                        throwIfCancelled(signal, controller.signal);
                        revalidateIndexedTarget('uninit', cwd, target);
                        throwIfCancelled(signal, controller.signal);
                        await assertAuthoritativeIndex(target, signal);
                        throwIfCancelled(signal, controller.signal);
                        revalidateIndexedTarget('uninit', cwd, target);
                        verifyConfirmedRoot('uninit', cwd, target, confirmedCanonical, confirmedIdentity);
                        throwIfCancelled(signal, controller.signal);
                        const { output } = await run(uninitArgs(target), target, cli.indexTimeoutMs, signal);
                        return { output };
                    }, controller.signal);
                    deps.unwatchIndexedRoot?.(target);
                    writeJson(res, 200, okBody(target, result.output, { indexed: false }));
                }
                catch (error) {
                    failIndex(res, target, error);
                }
                finally {
                    invalidatePaths(cwd, target);
                    untrack();
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/init',
            handler: async (req, res) => {
                // 本插件往用户项目里写 `.codegraph/` 的入口：loopback + POST + 目标必须真是目录。
                if (!guard(req, res, 'POST'))
                    return;
                const body = await readPostBody(req, res);
                if (body === undefined)
                    return;
                const cwd = (typeof body.path === 'string' && body.path.trim()) || currentDefaultPath();
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                // 手动 init 未索引 Git 仓落 Git 工作树根；非 Git 项目保留请求目录（不自动写盘）。
                const target = findGitWorktreeRoot(cwd) ?? cwd;
                // 已经初始化过就不重复 init；但本地索引候选可能只是 ≥100B 无 schema 假库。
                // 只有权威 status 确认精确目标未初始化（或独立子仓被 CLI 回退到祖先）才允许修复；
                // 有效库仍按原 409 语义拒绝，结果不明/非法 JSON 也绝不覆盖，且始终不用 force。
                const hadIndexCandidate = locateIndexState(cwd) === 'indexed';
                if (hadIndexCandidate) {
                    let entryDecision;
                    try {
                        entryDecision = await initStatusDecision(cwd, target);
                    }
                    catch (error) {
                        failIndex(res, cwd, error);
                        return;
                    }
                    if (entryDecision === 'existing') {
                        writeJson(res, 409, { ok: false, error: INIT_EXISTING_INDEX_ERROR, path: cwd });
                        return;
                    }
                }
                const confirmedCanonical = canonicalPath(target);
                const confirmedIdentity = projectIdentity(target);
                const controller = new AbortController();
                const untrack = trackTarget(cwd, target, controller);
                abortOnDisconnect(res, controller);
                // 手动初始化：清掉自动 init 失败留下的冷却，并走同一维护窗口。
                deps.indexMaintenance.clearCooldown(cwd);
                try {
                    const result = await deps.operations.run(target, async (signal) => {
                        throwIfCancelled(signal, controller.signal);
                        const invalidTarget = directoryError(cwd) ?? (cwd === target ? undefined : directoryError(target));
                        if (invalidTarget !== undefined)
                            throw new Error(`写入目标已变化：${invalidTarget}`);
                        const currentTarget = findGitWorktreeRoot(cwd) ?? cwd;
                        if (canonicalPath(currentTarget) !== canonicalPath(target)) {
                            throw new Error(`写入目标已变化：init 排队期间写入根从 ${target} 变为 ${currentTarget}，请刷新后重试`);
                        }
                        if (hadIndexCandidate) {
                            // 假库修复：窗口内重新核对目标的索引库身份与权威状态，避免排队期间被换成正库。
                            verifyConfirmedRoot('init', cwd, target, confirmedCanonical, confirmedIdentity);
                            throwIfCancelled(signal, controller.signal);
                            const windowDecision = await initStatusDecision(cwd, target, signal);
                            throwIfCancelled(signal, controller.signal);
                            if (windowDecision === 'existing')
                                return { conflict: INIT_EXISTING_INDEX_ERROR };
                            verifyConfirmedRoot('init', cwd, target, confirmedCanonical, confirmedIdentity);
                        }
                        else {
                            if (locateIndexState(cwd) === 'indexed') {
                                throw new Error('写入目标已变化：排队期间该目录（或其祖先）已出现索引，请改用重建索引');
                            }
                            verifyConfirmedRoot('init', cwd, target, confirmedCanonical, confirmedIdentity);
                        }
                        throwIfCancelled(signal, controller.signal);
                        const { output } = await run(initArgs(target), target, cli.indexTimeoutMs, signal);
                        return { output };
                    }, controller.signal);
                    if ('conflict' in result) {
                        writeJson(res, 409, { ok: false, error: result.conflict, path: cwd });
                    }
                    else {
                        deps.indexMaintenance.clearCooldown(cwd);
                        deps.watchIndexedRoot(target);
                        writeJson(res, 200, okBody(target, result.output, { indexed: true }));
                    }
                }
                catch (error) {
                    failIndex(res, cwd, error);
                }
                finally {
                    invalidatePaths(cwd, target);
                    untrack();
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/cancel',
            handler: async (req, res) => {
                // 显式取消入口：`{}` = 全部取消；body 走 readPostBody（CG53）。
                if (!guard(req, res, 'POST'))
                    return;
                const body = await readPostBody(req, res);
                if (body === undefined)
                    return;
                const target = typeof body.path === 'string' ? body.path.trim() : '';
                let cancelled = 0;
                // 只取消本路由登记过的请求：同一 controller 可能登记在多个键下（请求路径 + 写入根），
                // 按 controller 去重，且已中止的不重复计数。不能按路径去取消自动维护或其他路由的运行。
                const controllers = new Set();
                if (target === '') {
                    for (const registered of activeRuns.values()) {
                        for (const controller of registered)
                            controllers.add(controller);
                    }
                }
                else {
                    const registered = activeRuns.get(target);
                    if (registered !== undefined) {
                        for (const controller of registered)
                            controllers.add(controller);
                    }
                }
                for (const controller of controllers) {
                    if (controller.signal.aborted)
                        continue;
                    controller.abort();
                    cancelled += 1;
                }
                writeJson(res, 200, { ok: true, cancelled });
            },
        },
    ];
    return routes;
}
