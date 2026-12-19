/**
 * 按工作区（索引根）共享的 MCP 连接池。
 *
 * 上游（0.8.x）的 `per-agent` 模式把 `dsh-mcp-client` 挂进每个 agent 自己的 scope：
 * 一个 agent 一个 MCP 子进程。主会话开一个子代理就多一个，即使它们服务的是同一个
 * 工作区。本模块把这层改成 **每个索引根一个连接**：
 *
 *   1. 用 `@deepseek-ai/dsh-scope` 的 `createScope` 建一个对 agent 不可见的私有 scope，
 *      把 `dsh-mcp-client` 挂进去；连接、工具定义、server instructions 都归这个 scope。
 *   2. 私有 scope 里的工具定义只在池内读取（按 `mcp__<serverName>__` 前缀过滤，避免把
 *      全局工具也搬过去），再以 `agent.ctx.tools.register()` 复制进每个使用该工作区的
 *      agent scope。agent 看到的工具名与 per-agent 模式完全一致。
 *   3. 同索引根的 agent 只登记引用；最后一个 agent 离开时释放连接。连接创建中的并发
 *      attach 共享同一个 Promise，不会像旧 `fibers.size` 检查那样竞态超限。
 *
 * 失败模式沿用 `scope.ts`：任何 agent 的挂载失败只记日志和该 agent 的记录，不向
 * `agent/created` 抛错。
 */
import { agentIdOf, agentMountDecision, } from './scope.js';
import { registerLiteralSection } from '@hyzyn/dsh-kit';
function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
}
const asPromptService = (candidate) => {
    if (candidate === null || typeof candidate !== 'object')
        return undefined;
    const service = candidate;
    return typeof service.section === 'function' || typeof service.assemble === 'function' ? service : undefined;
};
/** 取上下文上的 systemPrompt 服务（直接属性或 get，形状不符按没有处理）。 */
function promptOfContext(context) {
    if (context === null || typeof context !== 'object')
        return undefined;
    const ctx = context;
    try {
        const direct = asPromptService(ctx.systemPrompt);
        if (direct !== undefined)
            return direct;
    }
    catch {
        /* 服务不可用时按没有处理 */
    }
    try {
        return asPromptService(ctx.get?.('systemPrompt'));
    }
    catch {
        return undefined;
    }
}
/** 取 agent scope 上的 systemPrompt 服务（section 必须注册进 agent 自己的分层）。 */
function agentPromptOf(agent) {
    return promptOfContext(agent.ctx);
}
/** 取 agent scope 上绑定好的 tools 服务（注册必须落在这个 agent 的分层里）。 */
function agentToolsOf(agent) {
    const ctx = agent.ctx;
    if (ctx === undefined)
        return undefined;
    try {
        const direct = ctx.tools;
        if (direct !== undefined && typeof direct === 'object' && typeof direct.register === 'function') {
            return direct;
        }
    }
    catch {
        /* 服务不可用时按没有处理 */
    }
    try {
        const viaGet = ctx.get?.('tools');
        if (viaGet !== undefined && typeof viaGet === 'object' && typeof viaGet.register === 'function') {
            return viaGet;
        }
    }
    catch {
        /* 同上 */
    }
    return undefined;
}
/**
 * 创建按工作区共享的挂载器。
 */
export function createWorkspaceMounter(deps) {
    const agents = new Map();
    const entries = new Map();
    /** 本模块自己增删 agent 工具期间，忽略由此产生的 tools/change，避免在注册中途重入。 */
    let internalToolMutation = 0;
    const disposeRegistrations = (state) => {
        internalToolMutation += 1;
        try {
            for (const [name, registration] of [...state.registrations]) {
                state.registrations.delete(name);
                try {
                    registration.dispose();
                }
                catch (error) {
                    deps.logger.warn(`[dsh-codegraph] 注销共享 MCP 工具失败：agent=${state.id} tool=${name} — ${messageOf(error)}`);
                }
            }
        }
        finally {
            internalToolMutation -= 1;
        }
    };
    const disposeInstructions = (state) => {
        const registration = state.instructions;
        if (registration === undefined)
            return;
        state.instructions = undefined;
        try {
            registration.dispose();
        }
        catch (error) {
            deps.logger.warn(`[dsh-codegraph] 注销共享 MCP 服务器说明失败：agent=${state.id} — ${messageOf(error)}`);
        }
    };
    /**
     * 把私有 scope 里 mcp-client 注册的 server instructions 复制进 agent scope。
     *
     * per-agent 模式下 mcp-client 直接挂在 agent scope，instructions 自然可见；共享模式把它
     * 搬进私有 scope 后，agent 只能看到工具、看不到那段“什么时候该用 codegraph”的说明。
     * 这里按上游同名 section 重新登记，文本函数实时读取 entry.instructions（重连后刷新）。
     */
    const syncAgentInstructions = (state, entry) => {
        if (state.instructions !== undefined)
            return;
        if (entry.instructions === undefined || entry.instructions === '')
            return;
        const prompt = agentPromptOf(state.agent);
        if (prompt === undefined || typeof prompt.section !== 'function')
            return;
        let order;
        try {
            order = prompt.getSectionOrder?.('MCP_SERVERS');
        }
        catch {
            order = undefined;
        }
        if (typeof order !== 'number' || !Number.isFinite(order)) {
            deps.logger.warn(`[dsh-codegraph] 无法注入共享 MCP 服务器说明：agent=${state.id} 的 systemPrompt 没有可用的 MCP_SERVERS 顺序`);
            return;
        }
        try {
            // 与 mcp-client 的 server instructions 预算对齐（DEFAULT_MAX_INSTRUCTION_BYTES=32768）；
            // kit 的默认 4000 字符会在长说明上截断，模型看到的指引就不完整了。
            const dispose = registerLiteralSection(prompt, {
                name: `mcp:${deps.serverName}`,
                order,
                // 空闲回收后 state.entry 会换成新连接：优先读当前 entry，连接重建期间沿用旧文本，
                // 避免说明在重挂握手窗口里变成空串。
                text: () => state.entry?.instructions ?? entry.instructions ?? '',
                maxChars: 32768,
            });
            state.instructions = { dispose: typeof dispose === 'function' ? dispose : () => { } };
        }
        catch (error) {
            deps.logger.warn(`[dsh-codegraph] 注入共享 MCP 服务器说明失败：agent=${state.id} — ${messageOf(error)}`);
        }
    };
    /** 读取私有 scope 里已注册的 server instructions；失败只记日志，不影响工具挂载。 */
    const readEntryInstructions = async (entry) => {
        const prompt = entry.prompt;
        if (prompt === undefined || typeof prompt.assemble !== 'function')
            return;
        if (entries.get(entry.root) !== entry)
            return;
        try {
            const assembly = await prompt.assemble({ scope: entry.key });
            if (entries.get(entry.root) !== entry)
                return;
            const sections = Array.isArray(assembly?.sections) ? assembly.sections : [];
            const section = sections.find((candidate) => candidate?.name === `mcp:${deps.serverName}`);
            const text = typeof section?.text === 'string' ? section.text.trim() : '';
            entry.instructions = text === '' ? undefined : text;
        }
        catch (error) {
            deps.logger.warn(`[dsh-codegraph] 读取共享 MCP 服务器说明失败：root=${entry.root} — ${messageOf(error)}`);
        }
    };
    /** 工具表变化（mcp-client 的工具同步 / 重连）后刷新所有共享连接的 agent 副本。 */
    let refreshing = false;
    let refreshRequested = false;
    const refreshConnections = () => {
        if (refreshing) {
            refreshRequested = true;
            return;
        }
        refreshing = true;
        try {
            for (const entry of [...entries.values()]) {
                if (entry.state !== 'ready' || entries.get(entry.root) !== entry)
                    continue;
                try {
                    const tools = deps.getTools();
                    if (tools !== undefined && typeof tools.getAll === 'function') {
                        const all = tools.getAll(entry.key);
                        if (!Array.isArray(all))
                            throw new Error('宿主 tools.getAll 没有返回工具数组');
                        const prefix = `mcp__${deps.serverName}__`;
                        entry.definitions = all.filter((definition) => typeof definition?.name === 'string' && definition.name.startsWith(prefix));
                    }
                }
                catch (error) {
                    deps.logger.warn(`[dsh-codegraph] 刷新共享 MCP 工具表失败：root=${entry.root} — ${messageOf(error)}`);
                }
                if (entry.prompt === undefined && entry.scope !== undefined) {
                    entry.prompt = promptOfContext(entry.scope.ctx);
                }
                for (const id of [...entry.agents]) {
                    const state = agents.get(id);
                    if (state !== undefined && state.entry === entry)
                        syncAgent(state, entry);
                }
                if (entry.prompt !== undefined) {
                    void readEntryInstructions(entry).then(() => {
                        if (entry.state !== 'ready' || entries.get(entry.root) !== entry)
                            return;
                        for (const id of [...entry.agents]) {
                            const state = agents.get(id);
                            if (state !== undefined && state.entry === entry)
                                syncAgentInstructions(state, entry);
                        }
                    }, () => {
                        /* readEntryInstructions 内部已经记日志 */
                    });
                }
            }
        }
        finally {
            refreshing = false;
            if (refreshRequested) {
                refreshRequested = false;
                queueMicrotask(refreshConnections);
            }
        }
    };
    /** 释放连接本体：先 fiber 再 scope，二者都可能异步；失败只记日志。 */
    const destroyConnection = (entry) => {
        entry.cancelled = true;
        if (entries.get(entry.root) === entry)
            entries.delete(entry.root);
        const fiber = entry.fiber;
        entry.fiber = undefined;
        if (fiber?.dispose !== undefined) {
            try {
                const result = fiber.dispose();
                if (result !== undefined && result !== null && typeof result.then === 'function') {
                    void Promise.resolve(result).catch((error) => {
                        deps.logger.warn(`[dsh-codegraph] 释放共享 MCP 连接失败：root=${entry.root} — ${messageOf(error)}`);
                    });
                }
            }
            catch (error) {
                deps.logger.warn(`[dsh-codegraph] 释放共享 MCP 连接失败：root=${entry.root} — ${messageOf(error)}`);
            }
        }
        const scope = entry.scope;
        entry.scope = undefined;
        if (scope?.dispose !== undefined) {
            try {
                const result = scope.dispose();
                if (result !== undefined && result !== null && typeof result.then === 'function') {
                    void Promise.resolve(result).catch((error) => {
                        deps.logger.warn(`[dsh-codegraph] 释放共享 MCP scope 失败：root=${entry.root} — ${messageOf(error)}`);
                    });
                }
            }
            catch (error) {
                deps.logger.warn(`[dsh-codegraph] 释放共享 MCP scope 失败：root=${entry.root} — ${messageOf(error)}`);
            }
        }
        else if (scope?.rawDispose !== undefined) {
            try {
                void scope.rawDispose();
            }
            catch {
                /* 已经是失败路径，不再抛 */
            }
        }
    };
    const failConnection = (entry, error) => {
        const message = messageOf(error);
        entry.state = 'failed';
        entry.error = message;
        if (!entry.cancelled) {
            deps.logger.warn(`[dsh-codegraph] per-workspace MCP 启动失败：root=${entry.root} — ${message}`);
        }
        if (entries.get(entry.root) === entry)
            entries.delete(entry.root);
        // 把等待中的 agent 从「正在挂载…」推进到失败记录；不抛给 agent/created。
        for (const state of [...agents.values()]) {
            if (state.entry !== entry)
                continue;
            state.entry = undefined;
            state.pending = false;
            // 保留空闲回收时已注册的工具代理；下次调用/唤醒会走 attach 的 dormant 复用分支。
            state.dormant = true;
            state.record.mounted = false;
            state.record.error = message;
            state.record.reason = '启动失败：' + message;
            entry.agents.delete(state.id);
        }
        destroyConnection(entry);
    };
    const registerDefinitions = (state, definitions) => {
        const tools = agentToolsOf(state.agent);
        if (tools === undefined || typeof tools.register !== 'function') {
            return '该 agent 没有可注册工具的 tools 服务（agent.ctx.tools.register 不可用）';
        }
        const desired = new Map();
        for (const definition of definitions) {
            if (typeof definition?.name !== 'string' || definition.name === '')
                continue;
            desired.set(definition.name, definition);
        }
        internalToolMutation += 1;
        try {
            // 先撤掉不再存在或已换代的定义，再补新的；同一对象的重复 refresh 不会重复注册。
            for (const [name, registration] of [...state.registrations]) {
                const next = desired.get(name);
                if (next === registration.definition)
                    continue;
                state.registrations.delete(name);
                try {
                    registration.dispose();
                }
                catch {
                    /* 旧定义已经不存在时 disposer 可能重复调用，忽略 */
                }
            }
            for (const [name, definition] of desired) {
                if (state.registrations.has(name))
                    continue;
                const dispose = tools.register(definition);
                state.registrations.set(name, {
                    definition,
                    dispose: typeof dispose === 'function' ? dispose : () => { },
                });
            }
            return undefined;
        }
        catch (error) {
            // 注册失败时把本 agent 已注册的部分回滚，避免半套工具留在模型眼前。
            for (const [name, registration] of [...state.registrations]) {
                state.registrations.delete(name);
                try {
                    registration.dispose();
                }
                catch {
                    /* 回滚失败不覆盖原始错误 */
                }
            }
            return messageOf(error);
        }
        finally {
            internalToolMutation -= 1;
        }
    };
    const maybeRelease = (entry) => {
        if (entry.agents.size > 0)
            return;
        if (entry.state === 'ready')
            destroyConnection(entry);
        // connecting：让它继续完成；完成后发现没有 agent 会自行释放。
    };
    const syncAgent = (state, entry) => {
        if (agents.get(state.id) !== state || state.entry !== entry)
            return;
        if (entry.state !== 'ready')
            return;
        const registrationError = registerDefinitions(state, entry.definitions);
        if (registrationError !== undefined) {
            disposeInstructions(state);
            state.pending = false;
            state.record.mounted = false;
            state.record.error = registrationError;
            state.record.reason = '注册共享 MCP 工具失败：' + registrationError;
            state.entry = undefined;
            entry.agents.delete(state.id);
            deps.logger.warn(`[dsh-codegraph] 共享 MCP 工具注册失败：agent=${state.id} root=${entry.root} — ${registrationError}`);
            maybeRelease(entry);
            return;
        }
        syncAgentInstructions(state, entry);
        state.pending = false;
        state.record.mounted = true;
        delete state.record.error;
        state.record.reason = '已挂载（按工作区共享连接）';
        state.record.at = Date.now();
    };
    const createConnection = (root) => {
        const entry = {
            root,
            key: { root },
            state: 'connecting',
            ready: Promise.resolve(false),
            definitions: [],
            agents: new Set(),
            cancelled: false,
            at: Date.now(),
        };
        entry.ready = (async () => {
            try {
                const [client, scopeModule] = await Promise.all([deps.loadClient(), deps.loadScope()]);
                if (entry.cancelled)
                    return false;
                if (client === undefined) {
                    throw new Error('宿主没有 @deepseek-ai/dsh-mcp-client（可选依赖未安装），未挂载');
                }
                const createScope = scopeModule?.createScope;
                if (typeof createScope !== 'function') {
                    throw new Error('宿主没有 @deepseek-ai/dsh-scope（无法创建按工作区共享的私有 scope），未挂载');
                }
                const scope = createScope(deps.hostContext, entry.key);
                entry.scope = scope;
                if (entry.cancelled) {
                    destroyConnection(entry);
                    return false;
                }
                const privateCtx = scope.ctx;
                const mountPlugin = privateCtx?.plugin;
                if (typeof mountPlugin !== 'function') {
                    throw new Error('共享 scope 没有 plugin 入口（无法挂载 dsh-mcp-client），未挂载');
                }
                const fiber = mountPlugin(client, {
                    serverName: deps.serverName,
                    transport: 'stdio',
                    command: deps.command,
                    args: ['serve', '--mcp'],
                    cwd: root,
                    failOnStartupError: true,
                });
                entry.fiber = fiber;
                // mcp-client 的 apply 在连接和初始工具同步完成后才 resolve；等它才读工具表。
                await fiber;
                if (entry.cancelled) {
                    destroyConnection(entry);
                    return false;
                }
                const tools = deps.getTools();
                if (tools === undefined || typeof tools.getAll !== 'function') {
                    throw new Error('宿主 tools 服务不可用，无法读取共享 MCP 工具表');
                }
                const all = tools.getAll(entry.key);
                if (!Array.isArray(all))
                    throw new Error('宿主 tools.getAll 没有返回工具数组');
                const prefix = `mcp__${deps.serverName}__`;
                entry.definitions = all.filter((definition) => typeof definition?.name === 'string' && definition.name.startsWith(prefix));
                if (entry.agents.size === 0) {
                    // 启动期间最后一个 agent 已经走了：不保留空连接。
                    entry.state = 'ready';
                    destroyConnection(entry);
                    return false;
                }
                entry.prompt = promptOfContext(scope.ctx);
                await readEntryInstructions(entry);
                if (entry.cancelled) {
                    destroyConnection(entry);
                    return false;
                }
                entry.state = 'ready';
                deps.logger.log(`[dsh-codegraph] per-workspace MCP 已挂载：root=${root} tools=${entry.definitions.length} agents=${entry.agents.size}`);
                return true;
            }
            catch (error) {
                if (entry.cancelled) {
                    destroyConnection(entry);
                    return false;
                }
                failConnection(entry, error);
                return false;
            }
        })();
        return entry;
    };
    const attach = (agent, mode) => {
        const id = agentIdOf(agent) ?? '(anonymous)';
        const cwdRaw = agent.session?.header?.cwd;
        const cwd = typeof cwdRaw === 'string' ? cwdRaw : undefined;
        let resume;
        const existing = agents.get(id);
        if (existing !== undefined) {
            if ((existing.record.mounted || existing.pending) && existing.record.cwd === cwd)
                return existing.record;
            if (existing.dormant === true && existing.record.cwd === cwd) {
                // 空闲回收后保留的工具代理：复用同一个 state，不注销代理，等连接就绪后
                // syncAgent 再把代理换成新连接的真实定义（避免「先无工具、后重挂」的窗口）。
                resume = existing;
            }
            else if (existing.record.mounted || existing.pending || existing.entry !== undefined || existing.dormant === true) {
                detachById(id);
            }
        }
        const notMounted = (reason, root, error) => {
            const record = { id, cwd, root, mounted: false, reason, at: Date.now() };
            if (error !== undefined)
                record.error = error;
            agents.set(id, {
                id,
                agent,
                record,
                pending: false,
                registrations: new Map(),
            });
            return record;
        };
        if (resume !== undefined && mode !== 'per-workspace') {
            detachById(id);
            resume = undefined;
        }
        if (mode !== 'per-workspace') {
            return notMounted('当前模式不是 per-workspace，不走按工作区共享挂载');
        }
        const decision = agentMountDecision({
            sessionCwd: cwdRaw,
            root: cwd === undefined ? undefined : deps.resolveRoot(cwd),
            indexed: cwd === undefined ? false : deps.isIndexed(cwd),
            cliAvailable: deps.cliAvailable(),
        });
        if (!decision.mount || typeof decision.root !== 'string' || decision.root === '') {
            if (resume !== undefined)
                detachById(id);
            return notMounted(decision.reason);
        }
        const root = decision.root;
        const limit = deps.maxMounts();
        if (limit === 0) {
            if (resume !== undefined)
                detachById(id);
            return notMounted('按需模式：不常驻 MCP 连接（工具每次调用临时启动，用完退出）', root);
        }
        if (Number.isFinite(limit) && limit > 0 && !entries.has(root) && entries.size >= limit) {
            if (resume !== undefined)
                detachById(id);
            return notMounted('已达常驻工作区 MCP 连接上限 ' + limit
                + ' 个（在「项目汇总 → 全局设置」里调大，或切回 managed）', root);
        }
        let entry = entries.get(root);
        if (entry === undefined) {
            entry = createConnection(root);
            entries.set(root, entry);
        }
        const pendingReason = entry.state === 'ready' ? '正在登记共享 MCP 工具…' : '正在挂载共享 MCP 连接…';
        let state;
        if (resume !== undefined) {
            state = resume;
            state.agent = agent;
            state.pending = true;
            state.dormant = false;
            state.entry = entry;
            state.record.cwd = cwd;
            state.record.root = root;
            state.record.mounted = false;
            state.record.reason = pendingReason;
            state.record.at = Date.now();
            delete state.record.error;
        }
        else {
            const record = {
                id,
                cwd,
                root,
                mounted: false,
                reason: pendingReason,
                at: Date.now(),
            };
            state = {
                id,
                agent,
                record,
                entry,
                pending: true,
                registrations: new Map(),
            };
            agents.set(id, state);
        }
        entry.agents.add(id);
        if (entry.state === 'ready') {
            deps.logger.log(`[dsh-codegraph] per-workspace MCP 复用：agent=${id} root=${root}`);
            syncAgent(state, entry);
        }
        else if (entry.state === 'connecting') {
            void entry.ready.then((ok) => {
                if (agents.get(id) !== state || state.entry !== entry)
                    return;
                if (ok && entry.state === 'ready') {
                    deps.logger.log(`[dsh-codegraph] per-workspace MCP 复用：agent=${id} root=${root}`);
                    syncAgent(state, entry);
                }
                else if (!ok) {
                    const message = entry.error ?? '连接启动失败';
                    state.entry = undefined;
                    state.pending = false;
                    state.dormant = true;
                    state.record.mounted = false;
                    state.record.error = message;
                    state.record.reason = '启动失败：' + message;
                }
            }).catch((error) => {
                if (agents.get(id) !== state || state.entry !== entry)
                    return;
                const message = messageOf(error);
                state.entry = undefined;
                state.pending = false;
                state.dormant = true;
                state.record.mounted = false;
                state.record.error = message;
                state.record.reason = '启动失败：' + message;
            });
        }
        else {
            const message = entry.error ?? '连接启动失败';
            state.entry = undefined;
            state.pending = false;
            state.dormant = true;
            state.record.error = message;
            state.record.reason = '启动失败：' + message;
        }
        return state.record;
    };
    const detachById = (id) => {
        const state = agents.get(id);
        if (state === undefined)
            return;
        agents.delete(id);
        disposeRegistrations(state);
        disposeInstructions(state);
        const entry = state.entry;
        state.entry = undefined;
        if (entry !== undefined) {
            entry.agents.delete(id);
            maybeRelease(entry);
        }
    };
    const detach = (agent) => {
        const id = agentIdOf(agent);
        if (id === undefined)
            return;
        detachById(id);
    };
    const detachByRoot = (root) => {
        const wanted = root.toLowerCase();
        let closed = 0;
        for (const [id, state] of [...agents.entries()]) {
            if (typeof state.record.root !== 'string' || state.record.root.toLowerCase() !== wanted)
                continue;
            if (!state.record.mounted && state.entry === undefined && state.dormant !== true)
                continue;
            detachById(id);
            closed += 1;
        }
        return closed;
    };
    const detachByAgentId = (id) => {
        const state = agents.get(id);
        if (state === undefined)
            return false;
        if (!state.record.mounted && state.entry === undefined && state.dormant !== true)
            return false;
        detachById(id);
        return true;
    };
    /**
     * 空闲回收：释放连接引用，但把已注册的工具换成惰性代理（保留工具名与 server instructions）。
     *
     * 为什么不能直接 detach：宿主在下一回合组装工具表/系统说明时，重挂事件（user/message、
     * agent/status）可能还没被处理或连接尚未握手完成；直接 detach 会让首步模型看到没有
     * codegraph 工具，调用时抛 "tools.mcp__codegraph__... is not a function"。代理让首步工具表
     * 保持完整，真正执行时再重挂连接。未实现此方法的挂载器（per-agent）仍退回 detach。
     */
    const idleRecycleById = (id) => {
        const state = agents.get(id);
        if (state === undefined)
            return { reclaimed: false, toolsRetained: false };
        if (state.dormant === true)
            return { reclaimed: false, toolsRetained: false };
        if (!state.record.mounted && state.entry === undefined)
            return { reclaimed: false, toolsRetained: false };
        const proxies = [...state.registrations.values()].map((registration) => createProxyDefinition(state, registration.definition));
        const registrationError = registerDefinitions(state, proxies);
        if (registrationError !== undefined) {
            deps.logger.warn(`[dsh-codegraph] 空闲回收时注册工具代理失败：agent=${state.id} — ${registrationError}`);
        }
        const entry = state.entry;
        state.entry = undefined;
        state.pending = false;
        state.dormant = true;
        state.record.mounted = false;
        state.record.at = Date.now();
        state.record.reason = '空闲回收：已释放会话连接引用，工具代理保留（下次调用/唤醒自动重挂）';
        delete state.record.error;
        if (entry !== undefined) {
            entry.agents.delete(id);
            maybeRelease(entry);
        }
        return { reclaimed: true, toolsRetained: true };
    };
    /**
     * 工具代理的元数据沿用旧定义，execute 时解析当前连接里的真实定义。
     *
     * 已知限制：对象展开会把宿主定义上的 `projectContent` 闭包一并复制；它绑定旧定义的
     * projection WeakMap，重挂后的图片/附件结果投影可能失效。codegraph 当前工具只返回文本，
     * 不受影响；若未来返回图片，需要把它委托给当前真实定义（见 README「当前边界」）。
     */
    const createProxyDefinition = (state, definition) => ({
        ...definition,
        execute: async (args, exec) => {
            const current = await ensureToolDefinition(state, definition.name);
            if (current === undefined || typeof current.execute !== 'function') {
                throw new Error('codegraph 工具暂不可用（' + latestMountReason(state) + '）：' + definition.name);
            }
            return current.execute.call(current, args, exec);
        },
    });
    /** 代理出错时报告最新挂载原因：attach 失败可能已把旧 dormant 记录替换成 notMounted。 */
    const latestMountReason = (state) => {
        const current = agents.get(state.id);
        return current?.record.reason || state.record.reason || '挂载未就绪';
    };
    /**
     * 取当前连接里名为 `name` 的工具定义；连接不存在/未就绪时先复用 dormant state 重挂。
     * 重挂失败返回 undefined，由代理的 execute 抛带最新 record.reason 的可读错误。
     */
    async function ensureToolDefinition(state, name) {
        const readyDefinition = (entry) => entry !== undefined && entry.state === 'ready'
            ? entry.definitions.find((definition) => definition?.name === name)
            : undefined;
        let definition = readyDefinition(state.entry);
        if (definition !== undefined)
            return definition;
        if (agents.get(state.id) !== state)
            return undefined;
        if (!state.pending && state.entry === undefined) {
            attach(state.agent, 'per-workspace');
        }
        const entry = state.entry;
        if (entry !== undefined) {
            try {
                await entry.ready;
            }
            catch {
                /* entry.ready 是 boolean promise；失败原因由 attach 写进 record */
            }
            definition = readyDefinition(state.entry);
            if (definition !== undefined)
                return definition;
        }
        return undefined;
    }
    const detachAll = () => {
        for (const id of [...agents.keys()])
            detachById(id);
        // 清除没有 agent 的在途连接（例如启动期间全部 detach）。
        for (const entry of [...entries.values()]) {
            entry.cancelled = true;
            destroyConnection(entry);
        }
        entries.clear();
        agents.clear();
    };
    // mcp-client 的工具同步 / 重连会重写私有 scope 的工具表；宿主 tools/change 是全局事件，
    // 收到后重读并按新定义刷新各 agent 的副本（registerDefinitions 按对象身份做增量）。
    try {
        const host = deps.hostContext;
        if (typeof host?.on === 'function') {
            host.on('tools/change', () => {
                if (internalToolMutation > 0)
                    return;
                refreshConnections();
            });
        }
    }
    catch (error) {
        deps.logger.warn(`[dsh-codegraph] 订阅 tools/change 失败，共享 MCP 工具表不会自动刷新 — ${messageOf(error)}`);
    }
    return {
        attach,
        detach,
        detachByRoot,
        detachByAgentId,
        reclaimIdleByAgentId: idleRecycleById,
        detachAll,
        records: () => [...agents.values()].map((state) => state.record),
        liveCount: () => entries.size,
        processCount: (root) => {
            if (root === undefined || root === '')
                return entries.size;
            const wanted = root.toLowerCase();
            let count = 0;
            for (const entry of entries.values()) {
                if (entry.root.toLowerCase() === wanted)
                    count += 1;
            }
            return count;
        },
    };
}
/**
 * 把 per-agent 与 per-workspace 两个挂载器合成对外唯一的 `AgentMounter`。
 *
 * 一次只会有一种 scoped 模式生效；同一个 agent 换模式时先停掉旧模式的挂载。
 * managed 模式保持旧行为：交给 per-agent 挂载器生成「当前模式是 managed」的未挂载记录。
 */
export function combineMounters(perAgent, perWorkspace) {
    return {
        attach(agent, mode) {
            if (mode === 'per-workspace') {
                perAgent.detach(agent);
                return perWorkspace.attach(agent, mode);
            }
            if (mode === 'per-agent') {
                perWorkspace.detach(agent);
                return perAgent.attach(agent, mode);
            }
            perWorkspace.detach(agent);
            return perAgent.attach(agent, mode);
        },
        detach(agent) {
            perAgent.detach(agent);
            perWorkspace.detach(agent);
        },
        detachAll() {
            perAgent.detachAll();
            perWorkspace.detachAll();
        },
        detachByRoot(root) {
            return perAgent.detachByRoot(root) + perWorkspace.detachByRoot(root);
        },
        detachByAgentId(id) {
            const shared = perWorkspace.detachByAgentId(id);
            const single = perAgent.detachByAgentId(id);
            return shared || single;
        },
        reclaimIdleByAgentId(id) {
            // 优先走支持「保留工具代理」的共享挂载器；per-agent 没实现时保持旧行为（直接 detach），
            // 并在结果里标记 toolsRetained=false，扫描器据此写「工具已注销」而不是「工具代理保留」。
            if (perWorkspace.reclaimIdleByAgentId !== undefined) {
                const result = perWorkspace.reclaimIdleByAgentId(id);
                if (result.reclaimed)
                    return result;
            }
            else if (perWorkspace.detachByAgentId(id)) {
                return { reclaimed: true, toolsRetained: false };
            }
            if (perAgent.reclaimIdleByAgentId !== undefined)
                return perAgent.reclaimIdleByAgentId(id);
            return perAgent.detachByAgentId(id)
                ? { reclaimed: true, toolsRetained: false }
                : { reclaimed: false, toolsRetained: false };
        },
        records: () => [...perAgent.records(), ...perWorkspace.records()],
        liveCount: () => perAgent.liveCount() + perWorkspace.liveCount(),
        processCount: (root) => (perAgent.processCount?.(root) ?? 0) + (perWorkspace.processCount?.(root) ?? 0),
    };
}
//# sourceMappingURL=shared-scope.js.map