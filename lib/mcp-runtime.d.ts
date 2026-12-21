/**
 * 官方 MCP 客户端的私有域托管。
 *
 * 生产路径只走 DSH `@deepseek-ai/dsh-mcp-client` 的官方 `McpClientHost`：
 * `createScope` 只负责 scope tag，并不会隔离服务；直接在该 scope 上构造 host 会与宿主
 * `dsh-mcp-manager` 的 root `mcpClientHost` 冲突，因此必须在
 * `scope.ctx.isolate("mcpClientHost")` 出的子上下文里构造 host，再 validate/mount。
 *
 * 关闭契约：连接运行中 `closure()` 返回未确认是正常的；只有 `await instance.dispose()`
 * 之后才检查 `closeConfirmed` / `cleanupError`。确认关闭（或激活从未注册连接）才释放
 * scope；未确认时保留 scope 与句柄，交给 bridge 做粘性阻断。
 */
export interface McpCloseResult {
    closeConfirmed: boolean;
    cleanupError?: string;
}
export type McpUpstreamState = 'closed' | 'waiting-credentials' | 'waiting-authorization' | 'connecting' | 'connected' | 'reconnecting' | 'failed';
export type McpConnectionStatus = {
    state: 'closed';
    result: McpCloseResult;
} | {
    state: 'waiting-credentials';
    lastError: string;
} | {
    state: 'waiting-authorization';
    reason: string;
    lastError: string;
} | {
    state: 'connecting';
    attempt: number;
} | {
    state: 'connected';
    toolCount: number;
    connectedAt: number;
} | {
    state: 'reconnecting';
    attempt: number;
    maxAttempts: number;
    nextRetryAtMs: number;
    lastError: string;
} | {
    state: 'failed';
    reason: 'gave-up' | 'reconnect-disabled' | 'unclosed-generation';
    lastError?: string;
};
/** 官方 McpConnectionStatusHandle 里本模块实际消费的部分（不 import 宿主运行时）。 */
export interface McpConnectionStatusHandleLike {
    current(): McpConnectionStatus;
    onChange(callback: (status: McpConnectionStatus) => void | Promise<void>): () => void;
    registers(definition: unknown): boolean;
    closure(): McpCloseResult;
}
/** 官方 McpServerInstance 的结构形状；dispose 的返回值可能缺失（激活未注册连接）。 */
export interface McpServerInstanceLike {
    readonly ready: PromiseLike<McpConnectionStatusHandleLike>;
    dispose(): PromiseLike<McpCloseResult | undefined> | McpCloseResult | undefined;
}
export interface McpClientHostLike {
    validate(input: unknown, path: readonly string[]): unknown;
    mount(config: unknown): McpServerInstanceLike;
}
export interface McpClientModuleLike {
    McpClientHost?: new (ctx: unknown) => McpClientHostLike;
}
export interface McpScopeHandleLike {
    ctx: unknown;
    dispose?: () => unknown;
    rawDispose?: () => unknown;
}
export interface McpScopeModuleLike {
    createScope?: (ctx: unknown, key: unknown) => McpScopeHandleLike;
}
/** 传给官方 host.validate 的 stdio 配置（默认值由官方 schema 解析）。 */
export interface McpRuntimeConfigInput {
    transport: 'stdio';
    serverName: string;
    command: string;
    args: string[];
    env: Record<string, string>;
    cwd: string;
    toolCallTimeoutMs: number;
    startupTimeoutMs?: number;
    failOnStartupError?: boolean;
}
export interface McpRuntimeLogger {
    warn(message: string): void;
}
/** bridge 持有的唯一上游运行时句柄。 */
export interface McpRuntime {
    readonly key: {
        root: string;
    };
    /** 私有 scope 的上下文（读 systemPrompt 里上游 instructions 用）。 */
    readonly scopeCtx: unknown;
    current(): McpConnectionStatus;
    onChange(callback: (status: McpConnectionStatus) => void | Promise<void>): () => void;
    registers(definition: unknown): boolean;
    /** 幂等：dispose 官方实例；确认关闭才释放 scope；返回官方关闭结果。 */
    dispose(): Promise<McpCloseResult | undefined>;
}
export interface MountMcpRuntimeOptions {
    hostContext: unknown;
    clientModule: unknown;
    scopeModule: unknown;
    config: McpRuntimeConfigInput;
    logger: McpRuntimeLogger;
    /** 官方 validate 的诊断路径；默认 ['codegraph', 'mcp']。 */
    configPath?: readonly string[];
}
/** 关闭未确认时的可读原因；closeConfirmed 且无 cleanupError 时返回 undefined。 */
export declare function closeFailureDescription(result: McpCloseResult | undefined): string | undefined;
/** 激活/打开失败且官方 dispose 未确认关闭：bridge 据此设置粘性阻断。 */
export declare class UnconfirmedCloseError extends Error {
    readonly result: McpCloseResult;
    readonly runtime?: McpRuntime;
    constructor(message: string, result: McpCloseResult, runtime?: McpRuntime);
}
export declare function isUnconfirmedCloseError(error: unknown): error is UnconfirmedCloseError;
/**
 * 在一个私有 scope（隔离 mcpClientHost 服务）里挂载官方 McpClientHost 的一条上游。
 * 任一失败路径都会检查关闭结果：确认关闭才释放 scope，未确认则抛出 UnconfirmedCloseError。
 */
export declare function mountMcpRuntime(options: MountMcpRuntimeOptions): Promise<McpRuntime>;
