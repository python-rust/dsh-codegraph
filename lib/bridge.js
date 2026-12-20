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
const PROJECT_PATH_DESCRIPTION = 'Required. Absolute path to the project or worktree directory to query. '
    + 'The bridge has no default project and does not resolve relative paths against a session.';
const PROJECT_PATH_ERROR = 'CodeGraph requires "projectPath" to be a non-empty absolute path. '
    + 'The bridge has no default project and does not resolve relative paths against a session.';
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
 * 创建桥接层。宿主的 tools 服务与 mcp-client/scope 都由调用方注入；这里不缓存在模块级，
 * 让每个插件实例拥有自己的生命周期（符合插件注册 effect 的归属规则）。
 */
export function createBridge(deps) {
    const prefix = 'mcp__' + deps.serverName + '__';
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
    const gate = {
        paused: false,
        active: 0,
        waiters: [],
        idle: [],
    };
    const messageOf = (error) => (error instanceof Error ? error.message : String(error));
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
        if (connection === entry)
            connection = undefined;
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
    function readDefinitions(tools, key) {
        const all = tools.getAll(key);
        if (!Array.isArray(all))
            throw new Error('宿主 tools.getAll 没有返回工具数组');
        const result = new Map();
        for (const definition of all) {
            if (typeof definition?.name !== 'string' || !definition.name.startsWith(prefix))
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
                env: { CODEGRAPH_NO_DAEMON: '1', ...(deps.env ?? {}) },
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
            connection = entry;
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
                const proxy = {
                    ...prepared,
                    execute: async (args, exec) => {
                        validateBridgeProjectPath(args);
                        try {
                            deps.onProjectPath?.(args.projectPath);
                        }
                        catch (error) {
                            deps.logger.warn('[dsh-codegraph] bridge 登记 projectPath 失败：' + messageOf(error));
                        }
                        await acquireCall();
                        try {
                            const current = connection?.definitions.get(name);
                            if (current === undefined || typeof current.execute !== 'function') {
                                throw new Error('CodeGraph bridge is not ready for tool ' + name + '; retry after the upstream reconnect.');
                            }
                            return await current.execute(args, exec);
                        }
                        finally {
                            releaseCall();
                        }
                    },
                };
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
     * 从 managed 切到 bridge 时，新托管行要先挂起、旧 mcp-client 再卸载；这段窗口里 root
     * scope 仍是旧的 mcp__codegraph__* 工具。直接 register 会同名失败，所以先等它们消失。
     * 只轮询 root 工具表，不启动额外子进程；工具表读不出来就交给 register 的原始错误。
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
                    + '）；旧托管行尚未卸载完，请稍后再切换或重载插件');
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
    const service = {
        start() {
            return enqueue(async () => {
                if (state === 'ready')
                    return;
                clearError();
                state = 'starting';
                await pauseAndWaitForIdle();
                try {
                    const stale = connection;
                    if (stale !== undefined)
                        await destroyConnection(stale);
                    ensureHostTools();
                    subscribeToolsChange();
                    // 从 managed 切过来时旧 root 工具可能还没卸载；先等它清掉，再注册同名代理。
                    await waitForConflictingTools(ensureHostTools());
                    await openAndRegister();
                    state = 'ready';
                    startedAt = Date.now();
                }
                catch (error) {
                    lastError = messageOf(error);
                    state = 'failed';
                    deps.logger.warn('[dsh-codegraph] bridge 启动失败：' + lastError);
                    if (proxies.size === 0 && connection === undefined)
                        cleanupNeutralDirectory();
                    throw error;
                }
                finally {
                    resumeCalls();
                }
            });
        },
        stop() {
            return enqueue(async () => {
                if (state === 'stopped' && connection === undefined && proxies.size === 0)
                    return;
                state = 'stopping';
                gate.paused = true;
                rejectWaitingCalls(new Error('CodeGraph bridge stopped'));
                offToolsChange?.();
                offToolsChange = undefined;
                unregisterProxies();
                const entry = connection;
                connection = undefined;
                if (entry !== undefined)
                    await destroyConnection(entry);
                cleanupNeutralDirectory();
                lastError = undefined;
                startedAt = undefined;
                state = 'stopped';
            });
        },
        restart() {
            return service.runMaintenance(async () => { });
        },
        runMaintenance(work) {
            return enqueue(async () => {
                if (state !== 'ready' || connection === undefined) {
                    throw new Error('CodeGraph bridge is not ready for maintenance (state=' + state + ')');
                }
                await pauseAndWaitForIdle();
                state = 'restarting';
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
                    await openAndRegister();
                    state = 'ready';
                    startedAt = Date.now();
                }
                catch (error) {
                    lastError = messageOf(error);
                    state = 'failed';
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
//# sourceMappingURL=bridge.js.map