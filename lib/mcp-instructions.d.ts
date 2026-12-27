/** 宿主 systemPrompt 服务里本模块用到的部分（server instructions 的读取与注入）。 */
export interface SystemPromptLike {
    assemble?: (context?: {
        scope?: unknown;
    }) => Promise<{
        sections?: {
            name?: unknown;
            text?: unknown;
        }[];
    }>;
    section?: (section: Record<string, unknown>) => unknown;
    getSectionOrder?: (name: string) => number;
}
/** 与 mcp-client 的 server instructions 预算对齐（DEFAULT_MAX_INSTRUCTION_BYTES=32768）。 */
export declare const SERVER_INSTRUCTIONS_MAX_CHARS = 32768;
/**
 * 取上下文上的 systemPrompt 服务。
 *
 * 只走 `ctx.get('systemPrompt')`：cordis 4.3 里未声明 inject 的服务属性访问会直接抛，
 * 而 `get` 是"问有没有"的合法通道（与 @hyzyn/dsh-kit 的 services.getService 同口径）。
 * 早先还读过 `ctx.systemPrompt` 直接属性作为第一条路径，那条路径只在宿主把服务挂成
 * 普通属性（0.3 线的最小宿主 / 单测桩）时才命中，0.4 恒有服务，故删除。
 */
export declare function promptOfContext(context: unknown): SystemPromptLike | undefined;
/** 上游 mcp-client 在私有 scope 里注册的 server instructions section 名。 */
export declare function instructionsSectionName(serverName: string): string;
/**
 * 读取私有 scope 里已渲染的 server instructions；空 / 缺失返回 undefined。
 * assemble 失败会抛出，由调用方决定如何记日志（读取失败不阻塞工具挂载）。
 */
export declare function readServerInstructions(prompt: SystemPromptLike | undefined, scopeKey: unknown, serverName: string): Promise<string | undefined>;
export type RegisterCopiedInstructionsResult = {
    kind: 'registered';
    dispose: () => void;
} | {
    kind: 'unavailable';
} | {
    kind: 'missing-order';
} | {
    kind: 'failed';
    error: unknown;
};
/**
 * 把上游 instructions 复制成 `mcp:<serverName>` 段落。
 *
 * 顺序取宿主的 `MCP_SERVERS`；没有该顺序时返回 missing-order（调用方告警）。
 * `interpolate: false` 由 registerLiteralSection 固定，防止上游说明里的 `{{...}}` 在
 * 宿主组装 systemPrompt 时被当作变量而抛错。
 */
export declare function registerCopiedInstructions(prompt: SystemPromptLike | undefined, options: {
    serverName: string;
    text: () => string;
    maxChars?: number;
}): RegisterCopiedInstructionsResult;
