/**
 * 上游 MCP server instructions 的读取与复制。
 *
 * mcp-client 把 server instructions 注册在它自己的私有 scope 的 systemPrompt 里
 * （section 名 `mcp:<serverName>`）。bridge 把上游连接放在私有
 * scope 中，root / agent scope 看不到这段说明；这里收口两处共用的口径：
 *   - promptOfContext：兼容 `ctx.systemPrompt` 与 `ctx.get('systemPrompt')`；
 *   - readServerInstructions：`assemble({ scope: key })` 后取同名 section 并 trim；
 *   - registerCopiedInstructions：经 @hyzyn/dsh-kit 的 registerLiteralSection 复制同名
 *     section（固定 interpolate:false），预算与 mcp-client 对齐（32768）。
 */
import { registerLiteralSection } from '@hyzyn/dsh-kit';
/** 与 mcp-client 的 server instructions 预算对齐（DEFAULT_MAX_INSTRUCTION_BYTES=32768）。 */
export const SERVER_INSTRUCTIONS_MAX_CHARS = 32768;
const MCP_SERVERS_SECTION = 'MCP_SERVERS';
const asPromptService = (candidate) => {
    if (candidate === null || typeof candidate !== 'object')
        return undefined;
    const service = candidate;
    return typeof service.section === 'function' || typeof service.assemble === 'function' ? service : undefined;
};
/** 取上下文上的 systemPrompt 服务（直接属性或 get，形状不符按没有处理）。 */
export function promptOfContext(context) {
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
/** 上游 mcp-client 在私有 scope 里注册的 server instructions section 名。 */
export function instructionsSectionName(serverName) {
    return `mcp:${serverName}`;
}
/**
 * 读取私有 scope 里已渲染的 server instructions；空 / 缺失返回 undefined。
 * assemble 失败会抛出，由调用方决定如何记日志（读取失败不阻塞工具挂载）。
 */
export async function readServerInstructions(prompt, scopeKey, serverName) {
    if (prompt === undefined || typeof prompt.assemble !== 'function')
        return undefined;
    const assembly = await prompt.assemble({ scope: scopeKey });
    const sections = Array.isArray(assembly?.sections) ? assembly.sections : [];
    const section = sections.find((candidate) => candidate?.name === instructionsSectionName(serverName));
    const text = typeof section?.text === 'string' ? section.text.trim() : '';
    return text === '' ? undefined : text;
}
/**
 * 把上游 instructions 复制成 `mcp:<serverName>` 段落。
 *
 * 顺序取宿主的 `MCP_SERVERS`；没有该顺序时返回 missing-order（调用方告警）。
 * `interpolate: false` 由 registerLiteralSection 固定，防止上游说明里的 `{{...}}` 在
 * 宿主组装 systemPrompt 时被当作变量而抛错。
 */
export function registerCopiedInstructions(prompt, options) {
    if (prompt === undefined || typeof prompt.section !== 'function')
        return { kind: 'unavailable' };
    let order;
    try {
        order = prompt.getSectionOrder?.(MCP_SERVERS_SECTION);
    }
    catch {
        order = undefined;
    }
    if (typeof order !== 'number' || !Number.isFinite(order))
        return { kind: 'missing-order' };
    try {
        const dispose = registerLiteralSection(prompt, {
            name: instructionsSectionName(options.serverName),
            order,
            text: options.text,
            maxChars: options.maxChars ?? SERVER_INSTRUCTIONS_MAX_CHARS,
        });
        return { kind: 'registered', dispose: typeof dispose === 'function' ? dispose : () => { } };
    }
    catch (error) {
        return { kind: 'failed', error };
    }
}
//# sourceMappingURL=mcp-instructions.js.map