import type { ToolDefinitionLike } from './shared-scope.js';
/** 桥接层需要的宿主 tools 服务（既读私有 scope，也向 root scope 注册代理工具）。 */
export interface BridgeToolRegistry {
    getAll(scope?: unknown): ToolDefinitionLike[];
    register(definition: unknown): unknown;
}
export interface BridgeLogger {
    log(message: string): void;
    warn(message: string): void;
}
export interface BridgeDeps {
    /** 插件自己的 Cordis context；用来创建私有 scope，也用来监听 tools/change。 */
    hostContext: unknown;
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
     * 宿主 root scope 里还有同名 codegraph 工具时（通常是从 managed 切过来，旧托管行
     * 还没卸载完），最多等多久再尝试注册代理工具。默认 3000ms；0 = 不等。
     */
    conflictWaitMs?: number;
    logger: BridgeLogger;
}
export type BridgeState = 'stopped' | 'starting' | 'ready' | 'restarting' | 'stopping' | 'failed';
export interface BridgeStatus {
    state: BridgeState;
    /** 从上游工具表里识别出的工具名（不含前缀过滤前的其它 server 工具）。 */
    tools: string[];
    /** 已注册到宿主 root scope 的代理工具数。 */
    registeredTools: number;
    neutralCwd?: string;
    error?: string;
    startedAt?: number;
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
     */
    runMaintenance<T>(work: () => Promise<T>): Promise<T>;
    status(): BridgeStatus;
}
/** 拿上游工具定义，改成强制绝对 projectPath 的代理定义；没有 projectPath 的工具不暴露。 */
export declare function prepareBridgeDefinition(definition: ToolDefinitionLike): ToolDefinitionLike | undefined;
/** 检查一次模型调用的 projectPath；不 trim、不改写调用参数。 */
export declare function validateBridgeProjectPath(args: unknown): void;
/**
 * 创建桥接层。宿主的 tools 服务与 mcp-client/scope 都由调用方注入；这里不缓存在模块级，
 * 让每个插件实例拥有自己的生命周期（符合插件注册 effect 的归属规则）。
 */
export declare function createBridge(deps: BridgeDeps): BridgeService;
