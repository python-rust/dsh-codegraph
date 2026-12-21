import type { McpUpstreamState } from './mcp-runtime.js';
/** Cordis 的 `ctx.plugin()` 返回值：thenable（可 await 到「启动完成」）+ 继承自 fiber 的 dispose。 */
export interface PluginFiberLike {
    dispose?: () => unknown;
}
/** 宿主 tools 服务给出的定义（只用到 name，其余原样转发给 register）。 */
export interface ToolDefinitionLike {
    name: string;
    execute?: (args: unknown, exec: unknown) => unknown;
    [key: string]: unknown;
}
/** `@deepseek-ai/dsh-scope` 的 createScope 返回值里本模块使用的部分。 */
export interface ScopeHandleLike {
    ctx: unknown;
    dispose?: () => unknown;
    rawDispose?: () => unknown;
}
export interface ScopeModuleLike {
    createScope?: (ctx: unknown, key: unknown) => ScopeHandleLike;
}
/** 桥接层需要的宿主 tools 服务（既读私有 scope，也向 root scope 注册代理工具）。 */
export interface BridgeToolRegistry {
    getAll(scope?: unknown): ToolDefinitionLike[];
    register(definition: unknown): unknown;
}
export interface BridgeLogger {
    log(message: string): void;
    warn(message: string): void;
}
/** 未传/非正/非有限时传给官方 mcp-client 的默认单次工具调用超时（毫秒）。 */
export declare const DEFAULT_TOOL_CALL_TIMEOUT_MS = 600000;
/** Node timer 可接受的最大正超时（2^31-1）；超过时 clamp，不声称绝对无限。 */
export declare const MAX_TOOL_CALL_TIMEOUT_MS = 2147483647;
export interface BridgeDeps {
    /** 插件自己的 Cordis context；用来创建私有 scope，也用来监听 tools/change。 */
    hostContext: unknown;
    /** 由调用方载入**宿主那一份** @deepseek-ai/dsh-mcp-client 模块（需导出官方 McpClientHost）。 */
    loadClient: () => Promise<unknown | undefined>;
    loadScope: () => Promise<unknown | undefined>;
    /** 当前宿主的 tools 服务；桥接层向它的 root scope 注册稳定代理工具。 */
    getTools: () => BridgeToolRegistry | undefined;
    serverName: string;
    command: string;
    /**
     * 可选的空目录。不提供时在系统临时目录 mkdtemp 一个，停止时删除。
     * 目录及其所有祖先不能有已经初始化的 CodeGraph 索引，否则上游会把那里当作默认项目。
     */
    neutralCwd?: string;
    /** 额外传给上游 mcp-client 子进程的环境变量。 */
    env?: Record<string, string>;
    /** 每次合法调用都通知一次（用于 GUI 项目候选登记）；不参与路由、不改写参数。 */
    onProjectPath?: (projectPath: string) => void;
    /**
     * bridge 状态变化（starting / ready / restarting / stopping / failed / stopped）时通知。
     * 插件用它即时刷新 systemPrompt 的使用指引段；回调抛错不影响 bridge 状态机。
     */
    onStateChange?: () => void;
    /**
     * 在 projectPath 校验与 onProjectPath 之后、acquireCall 之前 awaited。
     * 自动索引维护（auto init / 过期重建）从这里触发；抛错则本次调用直接失败，
     * 不占用 gate、不影响 root 代理工具注册，也不会阻塞正在进行/排队的维护窗口。
     * signal 来自 DSH 工具执行上下文（exec.signal）。
     */
    beforeCall?: (call: {
        name: string;
        args: Record<string, unknown>;
        projectPath: string;
        signal?: AbortSignal;
    }) => Promise<void>;
    /**
     * 取得调用 gate 之后、真正调用上游之前的最终同步复核。
     * 抛错则本次调用直接失败（不触达上游）并释放 gate。
     */
    afterAcquire?: (call: {
        name: string;
        args: Record<string, unknown>;
        projectPath: string;
        signal?: AbortSignal;
    }) => void | Promise<void>;
    /**
     * 传给官方 mcp-client 的单次 RPC/工具调用超时（毫秒）。
     * 有限正数原样使用（上限 clamp 到 MAX_TOOL_CALL_TIMEOUT_MS）；
     * 未传、0、负数或非有限值回退 DEFAULT_TOOL_CALL_TIMEOUT_MS（600000）。
     */
    toolCallTimeoutMs?: number;
    /**
     * 宿主 root scope 里还有同名 codegraph 工具时（通常是旧配置 / 其它插件注册的同名工具），
     * 最多等多久再尝试注册代理工具。默认 3000ms；0 = 不等。
     */
    conflictWaitMs?: number;
    /**
     * 启动 / 维护重开上游失败后的重试等待（毫秒），最多 4 次尝试。
     * 默认 [1000, 2000, 4000]；空数组 = 只尝试一次；超过 3 个只取前 3 个。
     */
    retryDelaysMs?: number[];
    /** 测试用可注入等待；stop 会通过 epoch 取消等待，不依赖注入实现自行打断。 */
    sleep?: (ms: number) => Promise<void>;
    logger: BridgeLogger;
}
export type BridgeState = 'stopped' | 'starting' | 'ready' | 'restarting' | 'stopping' | 'failed';
/** 官方 McpConnectionStatus 的 state 原值（可观测性；无上游句柄时省略）。 */
export type BridgeUpstreamState = McpUpstreamState;
export interface BridgeStatus {
    state: BridgeState;
    /** 从上游工具表里识别出的工具名（不含前缀过滤前的其它 server 工具）。 */
    tools: string[];
    /** 已注册到宿主 root scope 的代理工具数。 */
    registeredTools: number;
    neutralCwd?: string;
    error?: string;
    startedAt?: number;
    /** failed 但仍有挂载的上游句柄，或旧上游关闭未确认：不得绕过维护窗口直接写。 */
    maintenanceBlocked?: boolean;
    /** 最近一次恢复（维护后重开 / 自动重连终态 / 从失败中再次 start）失败的原因。 */
    recoveryError?: string;
    /** 官方 McpConnectionStatusHandle.current().state 原值，便于区分重连与关闭。 */
    upstreamState?: BridgeUpstreamState;
}
export interface BridgeService {
    /** 启动唯一上游连接并注册稳定的 root 代理工具；重复调用幂等。 */
    start(): Promise<void>;
    /** 释放上游连接、注销代理工具并清理内部状态。 */
    stop(): Promise<void>;
    /** 重新开始一条上游连接，保持代理工具注册不变。 */
    restart(): Promise<void>;
    /**
     * 维护窗口：等待在途调用结束，关闭上游（释放 writer lock），执行 work，再重开上游。
     * 期间新调用在 gate 里排队，工具定义保持在宿主里，因此模型看不到工具消失。
     * 写成功但重开失败时返回 work 的原值，同时 state=failed、error/recoveryError 记录失败。
     * signal 只取消排队/等 gate/取得窗口之前的操作；work 与随后重开由 stop 的 epoch 取消。
     */
    runMaintenance<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T>;
    status(): BridgeStatus;
}
/** 拿上游工具定义，改成强制绝对 projectPath 的代理定义；没有 projectPath 的工具不暴露。 */
export declare function prepareBridgeDefinition(definition: ToolDefinitionLike): ToolDefinitionLike | undefined;
/** 检查一次模型调用的 projectPath；不 trim、不改写调用参数。 */
export declare function validateBridgeProjectPath(args: unknown): void;
/**
 * 把路径提示追加到 MCP 结果最后一个 text 块末尾。只改 canonical MCP 结果
 * `{ content: [...] }`；其它形状（单测里的字符串假结果、纯图片结果、错误结果）原样返回。
 */
export declare function appendExplorePathHint(result: unknown): unknown;
/**
 * 创建桥接层。宿主的 tools 服务与 mcp-client/scope 都由调用方注入；这里不缓存在模块级，
 * 让每个插件实例拥有自己的生命周期（符合插件注册 effect 的归属规则）。
 */
export declare function createBridge(deps: BridgeDeps): BridgeService;
