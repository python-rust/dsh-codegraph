/**
 * 单例 CodeGraph MCP 桥接层（第一阶段）。
 *
 * 目标：模型只看见一套稳定的 codegraph 工具；桥接层内部自己持有一条**没有默认项目**
 * 的上游 MCP 连接。上游每次重启都只换内部连接，不注销宿主 root scope 里的代理工具。
 * 因此：
 *   - 所有会话/子代理共享同一套工具，不再每 agent / 每工作区挂一个 MCP 进程；
 *   - 调用必须自己传 projectPath，这里检查它非空且为绝对路径，不读取会话 cwd；
 *   - 维护操作（后续的 init / index）会在暂停调用后释放上游的 writer lock，重启上游后再
 *     把排队中的调用放行。
 *
 * 本模块不启动真实进程、不 import DSH 运行时；资源载入全部由 deps 注入，所以核心契约
 * 可以直接用假 host 单测。真机集成在 src/index.ts。
 */
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, parse, resolve } from 'node:path';
import { promptOfContext, readServerInstructions, registerCopiedInstructions, } from './mcp-instructions.js';
const PROJECT_PATH_DESCRIPTION = 'Required. Absolute path to the project or worktree directory to query. '
    + 'The bridge has no default project and does not resolve relative paths against a session.';
const PROJECT_PATH_ERROR = 'CodeGraph requires "projectPath" to be a non-empty absolute path. '
    + 'The bridge has no default project and does not resolve relative paths against a session.';
/**
 * 追加在 codegraph_explore 返回文本末尾的路径提示。上游 1.6.7 的 projectPath 只用来
 * 解析索引根，不会按子目录过滤结果；真正能聚焦的是把路径落到独立 Git 工作树
 * （嵌套仓库 / 子模块 / linked worktree，由本插件在该根自动 init）或在 query 里写文件路径。
 */
const EXPLORE_PATH_HINT = '> If the returned file paths are not the ones you need, pass a more specific path: '
    + 'use a nested repository (or worktree) directory as `projectPath` so it is indexed at its own root, '
    + 'or include the target file path in `query` (e.g. `src/foo/bar.ts`) to pin it.';
const DEFAULT_RETRY_DELAYS_MS = [1000, 2000, 4000];
const MAX_ATTEMPTS = 4;
/** 桥接代理定义 / 执行函数的显式标记：可随对象浅克隆（展开复制可枚举 symbol）一起复制。 */
const BRIDGE_PROXY_MARKER = Symbol('dsh-codegraph.bridge-proxy');
function hasBridgeProxyMarker(value) {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function'))
        return false;
    try {
        return value[BRIDGE_PROXY_MARKER] === true;
    }
    catch {
        return false;
    }
}
function brandBridgeProxy(value) {
    try {
        Object.defineProperty(value, BRIDGE_PROXY_MARKER, { value: true, enumerable: true });
    }
    catch {
        /* 冻结 / 不可扩展对象：仍由 execute 身份与 proxies 表识别 */
    }
    return value;
}
/** 生命周期被 stop 取消（重试等待期间）时抛出；调用方不应把它当成启动失败写状态。 */
class BridgeCancelledError extends Error {
    constructor() {
        super('CodeGraph bridge operation cancelled');
        this.name = 'BridgeCancelledError';
    }
}
const isBridgeCancelled = (error) => error instanceof BridgeCancelledError;
/** 向上查找任何已经初始化的 CodeGraph 索引；命中就说明这个 cwd 不能被当作「无默认项目」。 */
function upwardProjectDb(start) {
    let current = resolve(start);
    const root = parse(current).root;
    for (;;) {
        if (existsSync(join(current, '.codegraph', 'codegraph.db')))
            return join(current, '.codegraph', 'codegraph.db');
        if (current === root)
            return undefined;
        const parent = resolve(current, '..');
        if (parent === current)
            return undefined;
        current = parent;
    }
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** 拿上游工具定义，改成强制绝对 projectPath 的代理定义；没有 projectPath 的工具不暴露。 */
export function prepareBridgeDefinition(definition) {
    if (typeof definition?.name !== 'string' || definition.name === '')
        return undefined;
    const parameters = definition.parameters;
    if (!isRecord(parameters))
        return undefined;
    const properties = parameters.properties;
    if (!isRecord(properties) || !Object.prototype.hasOwnProperty.call(properties, 'projectPath'))
        return undefined;
    const existingProjectPath = isRecord(properties.projectPath) ? properties.projectPath : {};
    const nextProperties = {
        ...properties,
        projectPath: { ...existingProjectPath, description: PROJECT_PATH_DESCRIPTION },
    };
    const required = Array.isArray(parameters.required)
        ? parameters.required.filter((value) => typeof value === 'string')
        : [];
    if (!required.includes('projectPath'))
        required.push('projectPath');
    return {
        ...definition,
        parameters: { ...parameters, properties: nextProperties, required },
    };
}
/** 检查一次模型调用的 projectPath；不 trim、不改写调用参数。 */
export function validateBridgeProjectPath(args) {
    if (!isRecord(args))
        throw new Error(PROJECT_PATH_ERROR);
    const projectPath = args.projectPath;
    if (typeof projectPath !== 'string' || projectPath.trim() === '')
        throw new Error(PROJECT_PATH_ERROR);
    if (!isAbsolute(projectPath))
        throw new Error(PROJECT_PATH_ERROR);
}
/**
 * 把路径提示追加到 MCP 结果最后一个 text 块末尾。只改 canonical MCP 结果
 * `{ content: [...] }`；其它形状（单测里的字符串假结果、纯图片结果、错误结果）原样返回。
 */
export function appendExplorePathHint(result) {
    if (!isRecord(result) || !Array.isArray(result.content) || result.isError === true)
        return result;
    const content = result.content;
    let textIndex = -1;
    for (let index = content.length - 1; index >= 0; index -= 1) {
        const block = content[index];
        if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
            textIndex = index;
            break;
        }
    }
    if (textIndex === -1)
        return result;
    const block = content[textIndex];
    const text = block.text;
    if (text.includes(EXPLORE_PATH_HINT))
        return result;
    const nextContent = content.slice();
    nextContent[textIndex] = { ...block, text: text === '' ? EXPLORE_PATH_HINT : text + '\n\n' + EXPLORE_PATH_HINT };
    return { ...result, content: nextContent };
}
/**
 * 创建桥接层。宿主的 tools 服务与 mcp-client/scope 都由调用方注入；这里不缓存在模块级，
 * 让每个插件实例拥有自己的生命周期（符合插件注册 effect 的归属规则）。
 */
export function createBridge(deps) {
    const prefix = 'mcp__' + deps.serverName + '__';
    const exploreToolName = prefix + 'codegraph_explore';
    let state = 'stopped';
    let connection;
    let lifecycleTail = Promise.resolve();
    let lastError;
    let startedAt;
    let neutralCwd;
    let ownsNeutralCwd = false;
    let offToolsChange;
    let internalToolMutation = 0;
    const proxies = new Map();
    const notifyStateChange = () => {
        try {
            deps.onStateChange?.();
        }
        catch (error) {
            deps.logger.warn('[dsh-codegraph] bridge 状态回调失败：' + messageOf(error));
        }
    };
    /**
     * 判断 definition 是否本 bridge 注册到 root 的代理。
     *
     * 上游重连的 dispose/register 窗口里，私有 scope 的 tools.getAll(key) 可能短暂看到
     * root 上的桥接代理（同名 mcp__codegraph__*）。同对象、保留 execute 引用的克隆，
     * 以及保留显式 marker 的克隆都要识别；否则代理会被写进 connection.definitions，
     * 代理执行时调用自己形成无限递归。
     */
    const isBridgeProxyDefinition = (definition) => {
        if (definition === null || typeof definition !== 'object')
            return false;
        const candidate = definition;
        if (hasBridgeProxyMarker(candidate))
            return true;
        if (hasBridgeProxyMarker(candidate.execute))
            return true;
        if (typeof candidate.name !== 'string')
            return false;
        const registered = proxies.get(candidate.name);
        if (registered === undefined)
            return false;
        if (registered.definition === candidate)
            return true;
        return candidate.execute !== undefined && registered.definition.execute === candidate.execute;
    };
    /** bridge 当前缓存的上游 server instructions（root section 的文本函数实时读它）。 */
    let cachedInstructions;
    let rootInstructionsDispose;
    let rootInstructionsWarned = false;
    /** tools/change 宏任务补读 instructions 的 timer；stop / 换连接时清理。 */
    let delayedInstructionsRefresh;
    /** 同连接上并发刷新时只采用最新一次结果，避免旧读取覆盖新文本。 */
    let instructionsRefreshSeq = 0;
    /** 生命周期代数：stop / 新一轮 lifecycle 操作推进它，用来打断重试等待。 */
    let lifecycleEpoch = 0;
    const waitAborters = new Set();
    const gate = {
        paused: false,
        active: 0,
        waiters: [],
        idle: [],
    };
    const messageOf = (error) => (error instanceof Error ? error.message : String(error));
    const bumpEpoch = () => {
        lifecycleEpoch += 1;
        for (const abort of [...waitAborters])
            abort();
        waitAborters.clear();
        return lifecycleEpoch;
    };
    /**
     * 等一次重试间隔；返回 false 表示被新的生命周期操作（stop）取消。
     * 注入 sleep 自身失败会向上拒绝（由启动/维护失败路径记状态），不误判成 stop 取消。
     */
    const waitForRetryDelay = (ms, epoch) => {
        if (epoch !== lifecycleEpoch)
            return Promise.resolve(false);
        return new Promise((resolve, reject) => {
            let settled = false;
            let timer;
            const finish = (outcome) => {
                if (settled)
                    return;
                settled = true;
                if (timer !== undefined)
                    clearTimeout(timer);
                waitAborters.delete(onAbort);
                if (outcome instanceof Error)
                    reject(outcome);
                else
                    resolve(outcome && epoch === lifecycleEpoch);
            };
            const onAbort = () => finish(false);
            waitAborters.add(onAbort);
            if (deps.sleep !== undefined) {
                try {
                    void Promise.resolve(deps.sleep(ms)).then(() => finish(true), (error) => finish(error instanceof Error ? error : new Error(String(error))));
                }
                catch (error) {
                    finish(error instanceof Error ? error : new Error(String(error)));
                }
                return;
            }
            timer = setTimeout(() => finish(true), ms);
        });
    };
    const retryDelays = () => {
        const configured = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
        return configured.slice(0, MAX_ATTEMPTS - 1).map((ms) => (Number.isFinite(ms) && ms > 0 ? ms : 0));
    };
    const enqueue = (work) => {
        const run = lifecycleTail.then(work);
        lifecycleTail = run.then(() => undefined, () => undefined);
        return run;
    };
    async function acquireCall() {
        while (gate.paused) {
            await new Promise((resolve, reject) => {
                gate.waiters.push({ resolve, reject });
            });
        }
        gate.active += 1;
    }
    function releaseCall() {
        gate.active = Math.max(0, gate.active - 1);
        if (gate.active === 0) {
            for (const wake of gate.idle.splice(0))
                wake();
        }
    }
    async function pauseAndWaitForIdle() {
        gate.paused = true;
        if (gate.active === 0)
            return;
        await new Promise((resolveIdle) => gate.idle.push(resolveIdle));
    }
    function resumeCalls() {
        gate.paused = false;
        for (const waiter of gate.waiters.splice(0))
            waiter.resolve();
    }
    function rejectWaitingCalls(error) {
        gate.paused = false;
        for (const waiter of gate.waiters.splice(0))
            waiter.reject(error);
    }
    function ensureHostTools() {
        const tools = deps.getTools();
        if (tools === undefined || typeof tools.register !== 'function' || typeof tools.getAll !== 'function') {
            throw new Error('宿主 tools 服务不可用（桥接层需要 getAll 与 register）');
        }
        return tools;
    }
    function ensureNeutralDirectory() {
        if (neutralCwd !== undefined)
            return neutralCwd;
        let directory;
        if (deps.neutralCwd !== undefined) {
            directory = resolve(deps.neutralCwd);
            if (!existsSync(directory) || !statSync(directory).isDirectory()) {
                throw new Error('桥接层的 neutral cwd 不存在或不是目录：' + directory);
            }
            ownsNeutralCwd = false;
        }
        else {
            directory = mkdtempSync(join(tmpdir(), 'dsh-codegraph-bridge-'));
            ownsNeutralCwd = true;
        }
        const ancestorDb = upwardProjectDb(directory);
        if (ancestorDb !== undefined) {
            if (ownsNeutralCwd) {
                try {
                    rmSync(directory, { recursive: true, force: true });
                }
                catch { /* best effort */ }
            }
            throw new Error('桥接层的 neutral cwd 位于一个已有 CodeGraph 索引的目录下，上游会把它当作默认项目：'
                + ancestorDb);
        }
        neutralCwd = directory;
        return directory;
    }
    function cleanupNeutralDirectory() {
        if (neutralCwd === undefined)
            return;
        const directory = neutralCwd;
        neutralCwd = undefined;
        if (!ownsNeutralCwd) {
            ownsNeutralCwd = false;
            return;
        }
        ownsNeutralCwd = false;
        try {
            rmSync(directory, { recursive: true, force: true });
        }
        catch { /* best effort */ }
    }
    async function destroyConnection(entry) {
        if (connection === entry) {
            connection = undefined;
            clearDelayedInstructionsRefresh();
        }
        try {
            if (typeof entry.fiber.dispose === 'function') {
                const result = entry.fiber.dispose();
                if (result !== undefined && result !== null)
                    await Promise.resolve(result);
            }
        }
        catch (error) {
            deps.logger.warn('[dsh-codegraph] 释放桥接上游 fiber 失败：' + messageOf(error));
        }
        try {
            if (typeof entry.scope.dispose === 'function') {
                const result = entry.scope.dispose();
                if (result !== undefined && result !== null)
                    await Promise.resolve(result);
            }
            else if (typeof entry.scope.rawDispose === 'function') {
                await Promise.resolve(entry.scope.rawDispose());
            }
        }
        catch (error) {
            deps.logger.warn('[dsh-codegraph] 释放桥接上游 scope 失败：' + messageOf(error));
        }
    }
    /** 注销 root 的 mcp:<serverName> section 并清空缓存 / 告警标记。 */
    function teardownRootInstructions() {
        clearDelayedInstructionsRefresh();
        instructionsRefreshSeq += 1;
        const dispose = rootInstructionsDispose;
        rootInstructionsDispose = undefined;
        cachedInstructions = undefined;
        rootInstructionsWarned = false;
        if (dispose === undefined)
            return;
        try {
            dispose();
        }
        catch (error) {
            deps.logger.warn('[dsh-codegraph] 注销 bridge MCP 服务器说明失败：' + messageOf(error));
        }
    }
    function warnRootInstructionsOnce(message) {
        if (rootInstructionsWarned)
            return;
        rootInstructionsWarned = true;
        deps.logger.warn(message);
    }
    /**
     * 在宿主 root scope 复制上游 server instructions 的 section（整个 bridge 生命周期只注册一次）。
     * 文本函数实时读 cachedInstructions，重连 / 刷新后无需重复注册；
     * 找不到 root systemPrompt / MCP_SERVERS 顺序时只 warn 一次，不阻塞工具挂载。
     */
    function ensureRootInstructionsSection() {
        if (rootInstructionsDispose !== undefined)
            return;
        if (cachedInstructions === undefined || cachedInstructions === '')
            return;
        const prompt = promptOfContext(deps.hostContext);
        if (prompt === undefined) {
            warnRootInstructionsOnce('[dsh-codegraph] 无法注入 bridge MCP 服务器说明：宿主 root systemPrompt 不可用');
            return;
        }
        const result = registerCopiedInstructions(prompt, {
            serverName: deps.serverName,
            text: () => cachedInstructions ?? '',
        });
        if (result.kind === 'registered') {
            rootInstructionsDispose = result.dispose;
            return;
        }
        if (result.kind === 'missing-order') {
            warnRootInstructionsOnce('[dsh-codegraph] 无法注入 bridge MCP 服务器说明：宿主 root systemPrompt 没有可用的 MCP_SERVERS 顺序');
            return;
        }
        if (result.kind === 'unavailable') {
            warnRootInstructionsOnce('[dsh-codegraph] 无法注入 bridge MCP 服务器说明：宿主 root systemPrompt 不可用');
            return;
        }
        deps.logger.warn('[dsh-codegraph] 注入 bridge MCP 服务器说明失败：' + messageOf(result.error));
    }
    function clearDelayedInstructionsRefresh() {
        if (delayedInstructionsRefresh === undefined)
            return;
        clearTimeout(delayedInstructionsRefresh);
        delayedInstructionsRefresh = undefined;
    }
    /**
     * 真实 mcp-client 在 syncTools 注册/注销工具的当下**同步**触发 tools/change，而新的
     * serverInstructions 在 sync 完成后才赋值；立即读可能拿到旧值或空串，所以在下一个
     * 宏任务再补读一次，覆盖真实赋值顺序。timer 不阻止宿主退出。
     */
    function scheduleDelayedInstructionsRefresh() {
        clearDelayedInstructionsRefresh();
        const timer = setTimeout(() => {
            if (delayedInstructionsRefresh === timer)
                delayedInstructionsRefresh = undefined;
            void refreshConnectionInstructions();
        }, 0);
        delayedInstructionsRefresh = timer;
        const unref = timer.unref;
        if (typeof unref === 'function')
            unref.call(timer);
    }
    /** 读取私有 scope 里上游渲染好的 server instructions；失败只 warn，不阻塞工具挂载。 */
    async function refreshConnectionInstructions(current = connection) {
        if (current === undefined)
            return;
        const prompt = promptOfContext(current.scope.ctx);
        if (prompt === undefined || typeof prompt.assemble !== 'function')
            return;
        const requestSeq = ++instructionsRefreshSeq;
        try {
            const text = await readServerInstructions(prompt, current.key, deps.serverName);
            // 等待期间连接可能已被 stop / 维护替换，或又发起了更新的刷新：迟到的结果不能覆盖。
            if (connection !== current || requestSeq !== instructionsRefreshSeq)
                return;
            // 重连窗口里可能读到空串 / 缺失；保留上次非空文本（stop 才清空），等延迟刷新拿新值。
            if (text === undefined || text === '')
                return;
            cachedInstructions = text;
            ensureRootInstructionsSection();
        }
        catch (error) {
            deps.logger.warn('[dsh-codegraph] 读取 bridge MCP 服务器说明失败：' + messageOf(error));
        }
    }
    function readDefinitions(tools, key) {
        const all = tools.getAll(key);
        if (!Array.isArray(all))
            throw new Error('宿主 tools.getAll 没有返回工具数组');
        const result = new Map();
        for (const definition of all) {
            if (typeof definition?.name !== 'string' || !definition.name.startsWith(prefix))
                continue;
            // 排除本 bridge 注册在 root 的代理：重连窗口里私有视图可能短暂回显它们。
            if (isBridgeProxyDefinition(definition))
                continue;
            result.set(definition.name, definition);
        }
        return result;
    }
    async function openConnection() {
        const [client, scopeModule] = await Promise.all([deps.loadClient(), deps.loadScope()]);
        if (client === undefined)
            throw new Error('宿主没有 @deepseek-ai/dsh-mcp-client（可选依赖未安装），桥接层无法启动');
        const createScope = scopeModule?.createScope;
        if (typeof createScope !== 'function') {
            throw new Error('宿主没有 @deepseek-ai/dsh-scope（无法创建桥接私有 scope），桥接层无法启动');
        }
        const key = { root: 'codegraph-bridge' };
        const scope = createScope(deps.hostContext, key);
        let fiber;
        try {
            const privateCtx = scope.ctx;
            const mountPlugin = privateCtx?.plugin;
            if (typeof mountPlugin !== 'function')
                throw new Error('桥接私有 scope 没有 plugin 入口，无法挂载 dsh-mcp-client');
            const neutral = ensureNeutralDirectory();
            fiber = mountPlugin(client, {
                serverName: deps.serverName,
                transport: 'stdio',
                command: deps.command,
                args: ['serve', '--mcp'],
                cwd: neutral,
                env: {
                    CODEGRAPH_NO_DAEMON: '1',
                    // 上游默认最多等 3 秒就返回旧索引；0 = 冷启动首次调用等待补同步完成。
                    CODEGRAPH_CATCHUP_GATE_TIMEOUT_MS: '0',
                    ...(deps.env ?? {}),
                },
                failOnStartupError: true,
            });
            // mcp-client 的 apply 在连接和初始工具同步完成后才 resolve。
            await fiber;
            const tools = ensureHostTools();
            const definitions = readDefinitions(tools, key);
            if (definitions.size === 0) {
                throw new Error('桥接上游没有暴露任何 mcp__' + deps.serverName + '__* 工具');
            }
            const entry = { key, scope, fiber, definitions };
            // 新连接替换前清掉旧连接排队的延迟刷新，避免旧 timer 迟到一个宏任务再触发读取。
            clearDelayedInstructionsRefresh();
            connection = entry;
            // 上游重连 / 维护重开后都从新连接的私有 scope 再读一次 instructions。
            await refreshConnectionInstructions(entry);
            deps.logger.log('[dsh-codegraph] bridge 上游连接已就绪：tools=' + definitions.size
                + ' neutralCwd=' + neutral);
            return entry;
        }
        catch (error) {
            if (connection !== undefined && connection.key === key)
                connection = undefined;
            if (fiber !== undefined && typeof fiber.dispose === 'function') {
                try {
                    await Promise.resolve(fiber.dispose());
                }
                catch { /* best effort */ }
            }
            try {
                if (typeof scope.dispose === 'function')
                    await Promise.resolve(scope.dispose());
                else if (typeof scope.rawDispose === 'function')
                    await Promise.resolve(scope.rawDispose());
            }
            catch { /* best effort */ }
            throw error;
        }
    }
    function unregisterProxies() {
        internalToolMutation += 1;
        try {
            for (const [name, registration] of proxies) {
                proxies.delete(name);
                try {
                    registration.dispose();
                }
                catch (error) {
                    deps.logger.warn('[dsh-codegraph] 注销桥接代理工具失败：' + name + ' — ' + messageOf(error));
                }
            }
        }
        finally {
            internalToolMutation -= 1;
        }
    }
    function registerProxies(tools) {
        if (connection === undefined)
            throw new Error('桥接上游未连接');
        internalToolMutation += 1;
        const added = [];
        try {
            for (const [name, source] of connection.definitions) {
                if (proxies.has(name))
                    continue;
                const prepared = prepareBridgeDefinition(source);
                if (prepared === undefined) {
                    deps.logger.warn('[dsh-codegraph] 跳过没有 projectPath 的桥接工具：' + name);
                    continue;
                }
                const execute = async (args, exec) => {
                    validateBridgeProjectPath(args);
                    try {
                        deps.onProjectPath?.(args.projectPath);
                    }
                    catch (error) {
                        deps.logger.warn('[dsh-codegraph] bridge 登记 projectPath 失败：' + messageOf(error));
                    }
                    if (deps.beforeCall !== undefined) {
                        const callArgs = args;
                        await deps.beforeCall({
                            name,
                            args: callArgs,
                            projectPath: callArgs.projectPath,
                        });
                    }
                    await acquireCall();
                    try {
                        const current = connection?.definitions.get(name);
                        // 纵深防御：即使 connection.definitions 被异常污染成代理本身，也绝不递归调用。
                        if (current === undefined
                            || typeof current.execute !== 'function'
                            || isBridgeProxyDefinition(current)) {
                            throw new Error('CodeGraph bridge is not ready for tool ' + name + '; retry after the upstream reconnect.');
                        }
                        const result = await current.execute(args, exec);
                        return name === exploreToolName ? appendExplorePathHint(result) : result;
                    }
                    finally {
                        releaseCall();
                    }
                };
                const proxy = brandBridgeProxy({
                    ...prepared,
                    execute: brandBridgeProxy(execute),
                });
                const dispose = tools.register(proxy);
                proxies.set(name, {
                    definition: proxy,
                    dispose: typeof dispose === 'function' ? dispose : () => { },
                });
                added.push(name);
            }
            if (proxies.size === 0)
                throw new Error('桥接上游没有可暴露的、带 projectPath 的工具');
        }
        catch (error) {
            for (const name of added) {
                const registration = proxies.get(name);
                if (registration === undefined)
                    continue;
                proxies.delete(name);
                try {
                    registration.dispose();
                }
                catch { /* rollback */ }
            }
            throw error;
        }
        finally {
            internalToolMutation -= 1;
        }
        deps.logger.log('[dsh-codegraph] bridge 代理工具已注册到宿主 root scope：' + [...proxies.keys()].join(', '));
    }
    function refreshDefinitionsFromHost() {
        const current = connection;
        if (current === undefined)
            return;
        let tools;
        try {
            tools = deps.getTools();
        }
        catch {
            tools = undefined;
        }
        if (tools === undefined)
            return;
        try {
            const next = readDefinitions(tools, current.key);
            // 上游重连时 mcp-client 可能短暂撤掉旧的一代工具；绝不因为一个空表就把
            // root 代理工具注销，否则模型会在重连窗口里看到工具消失。
            if (next.size > 0)
                current.definitions = next;
        }
        catch (error) {
            deps.logger.warn('[dsh-codegraph] 刷新桥接上游工具表失败：' + messageOf(error));
        }
    }
    function subscribeToolsChange() {
        if (offToolsChange !== undefined)
            return;
        const host = deps.hostContext;
        if (typeof host?.on !== 'function')
            return;
        try {
            const dispose = host.on('tools/change', () => {
                if (internalToolMutation > 0)
                    return;
                refreshDefinitionsFromHost();
                // 测试 / 已提前更新 instructions 的宿主：立即读一次即可拿到新值。
                void refreshConnectionInstructions();
                // 真实 mcp-client：tools/change 先于新 instructions 赋值，宏任务再补读一次。
                scheduleDelayedInstructionsRefresh();
            });
            offToolsChange = typeof dispose === 'function' ? dispose : undefined;
        }
        catch (error) {
            deps.logger.warn('[dsh-codegraph] 订阅桥接 tools/change 失败，上游自动重连后的工具定义可能滞后：' + messageOf(error));
        }
    }
    function clearError() {
        lastError = undefined;
    }
    /**
     * root scope 里已有同名 codegraph 工具时（旧配置 / 其它插件注册），直接 register 会
     * 同名失败，所以先等它们消失。只轮询 root 工具表，不启动额外子进程；工具表读不出来
     * 就交给 register 的原始错误。
     */
    async function waitForConflictingTools(tools) {
        const timeoutMs = deps.conflictWaitMs ?? 3000;
        if (timeoutMs <= 0)
            return;
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            let conflicting = [];
            try {
                const all = tools.getAll(undefined);
                if (Array.isArray(all)) {
                    conflicting = all
                        .filter((definition) => typeof definition?.name === 'string'
                        && definition.name.startsWith(prefix)
                        && !proxies.has(definition.name))
                        .map((definition) => definition.name);
                }
            }
            catch {
                return;
            }
            if (conflicting.length === 0)
                return;
            if (Date.now() >= deadline) {
                throw new Error('宿主 root scope 仍存在同名 codegraph 工具（' + conflicting.join(', ')
                    + '）；请移除冲突工具后重新加载插件');
            }
            await new Promise((resolveWait) => setTimeout(resolveWait, 100));
        }
    }
    async function openAndRegister() {
        const tools = ensureHostTools();
        try {
            await openConnection();
            registerProxies(tools);
        }
        catch (error) {
            const entry = connection;
            if (entry !== undefined)
                await destroyConnection(entry);
            throw error;
        }
    }
    /**
     * 包住 openAndRegister 的有界重试：默认最多 4 次尝试，失败后等 1s/2s/4s。
     * 每次 openAndRegister 失败都已清理半开连接 / scope / root 工具；等待可被 stop 取消。
     */
    async function openAndRegisterWithRetry(epoch) {
        const delays = retryDelays();
        const attempts = delays.length + 1;
        let lastFailure;
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
            if (epoch !== lifecycleEpoch)
                throw new BridgeCancelledError();
            try {
                await openAndRegister();
                if (epoch !== lifecycleEpoch) {
                    const stale = connection;
                    if (stale !== undefined)
                        await destroyConnection(stale);
                    throw new BridgeCancelledError();
                }
                return;
            }
            catch (error) {
                if (isBridgeCancelled(error))
                    throw error;
                lastFailure = error;
                if (epoch !== lifecycleEpoch)
                    throw new BridgeCancelledError();
                if (attempt === attempts)
                    break;
                const delay = delays[attempt - 1] ?? 0;
                deps.logger.warn('[dsh-codegraph] bridge 上游启动失败（第 ' + attempt + '/' + attempts + ' 次尝试，'
                    + delay + 'ms 后重试）：' + messageOf(error));
                let completed;
                try {
                    completed = await waitForRetryDelay(delay, epoch);
                }
                catch (error) {
                    if (epoch !== lifecycleEpoch)
                        throw new BridgeCancelledError();
                    // 注入的 sleep 自身 reject（测试路径）：不是 stop 取消，按启动失败收口并带尝试次数。
                    throw new Error('bridge 上游启动失败（已尝试 ' + attempt + ' 次）：' + messageOf(error));
                }
                if (!completed)
                    throw new BridgeCancelledError();
            }
        }
        throw new Error('bridge 上游启动失败（已尝试 ' + attempts + ' 次）：' + messageOf(lastFailure));
    }
    const service = {
        start() {
            return enqueue(async () => {
                if (state === 'ready')
                    return;
                // 旧的未完成 retry 等待（若有）在这里失效；新启动从自己的 epoch 开始。
                const epoch = bumpEpoch();
                clearError();
                state = 'starting';
                notifyStateChange();
                await pauseAndWaitForIdle();
                try {
                    const stale = connection;
                    if (stale !== undefined)
                        await destroyConnection(stale);
                    ensureHostTools();
                    subscribeToolsChange();
                    // root scope 里可能已有同名旧工具；先等它清掉，再注册同名代理。
                    await waitForConflictingTools(ensureHostTools());
                    await openAndRegisterWithRetry(epoch);
                    state = 'ready';
                    startedAt = Date.now();
                    notifyStateChange();
                }
                catch (error) {
                    if (isBridgeCancelled(error)) {
                        // stop 已在队列里：保留状态让它完整清理，不把取消写成 failed。
                        deps.logger.log('[dsh-codegraph] bridge 启动已被取消');
                        throw error;
                    }
                    lastError = messageOf(error);
                    state = 'failed';
                    notifyStateChange();
                    deps.logger.warn('[dsh-codegraph] bridge 启动失败：' + lastError);
                    if (proxies.size === 0 && connection === undefined) {
                        cleanupNeutralDirectory();
                        teardownRootInstructions();
                    }
                    throw error;
                }
                finally {
                    resumeCalls();
                }
            });
        },
        stop() {
            // 取消信号先于入队：start / maintenance 正在重试等待时，stop 不必等满退避时间。
            bumpEpoch();
            clearDelayedInstructionsRefresh();
            return enqueue(async () => {
                bumpEpoch();
                clearDelayedInstructionsRefresh();
                if (state === 'stopped'
                    && connection === undefined
                    && proxies.size === 0
                    && rootInstructionsDispose === undefined
                    && offToolsChange === undefined)
                    return;
                state = 'stopping';
                notifyStateChange();
                gate.paused = true;
                rejectWaitingCalls(new Error('CodeGraph bridge stopped'));
                offToolsChange?.();
                offToolsChange = undefined;
                unregisterProxies();
                teardownRootInstructions();
                const entry = connection;
                connection = undefined;
                if (entry !== undefined)
                    await destroyConnection(entry);
                cleanupNeutralDirectory();
                lastError = undefined;
                startedAt = undefined;
                state = 'stopped';
                notifyStateChange();
            });
        },
        restart() {
            return service.runMaintenance(async () => { });
        },
        runMaintenance(work) {
            return enqueue(async () => {
                const epoch = bumpEpoch();
                if (state !== 'ready' || connection === undefined) {
                    throw new Error('CodeGraph bridge is not ready for maintenance (state=' + state + ')');
                }
                await pauseAndWaitForIdle();
                state = 'restarting';
                notifyStateChange();
                const entry = connection;
                if (entry !== undefined)
                    await destroyConnection(entry);
                let result;
                let workError;
                let hasWorkError = false;
                try {
                    result = await work();
                }
                catch (error) {
                    hasWorkError = true;
                    workError = error;
                }
                try {
                    await openAndRegisterWithRetry(epoch);
                    state = 'ready';
                    startedAt = Date.now();
                    notifyStateChange();
                }
                catch (error) {
                    if (isBridgeCancelled(error)) {
                        // stop 已在队列里：保留 restarting/连接已关的中间态让 stop 完整清理，不写成 failed，
                        // 也不打「维护后重启失败」的误导日志。
                        deps.logger.log('[dsh-codegraph] bridge 维护后重启已被取消');
                        if (hasWorkError)
                            throw workError;
                        throw error;
                    }
                    lastError = messageOf(error);
                    state = 'failed';
                    notifyStateChange();
                    deps.logger.warn('[dsh-codegraph] bridge 维护后重启上游失败：' + lastError);
                    resumeCalls();
                    if (!hasWorkError)
                        throw error;
                    deps.logger.warn('[dsh-codegraph] bridge 维护任务已完成，但上游重启失败：' + lastError);
                }
                finally {
                    if (state === 'ready')
                        resumeCalls();
                }
                if (hasWorkError)
                    throw workError;
                return result;
            });
        },
        status() {
            return {
                state,
                tools: connection === undefined ? [] : [...connection.definitions.keys()],
                registeredTools: proxies.size,
                ...(neutralCwd === undefined ? {} : { neutralCwd }),
                ...(lastError === undefined ? {} : { error: lastError }),
                ...(startedAt === undefined ? {} : { startedAt }),
            };
        },
    };
    return service;
}
