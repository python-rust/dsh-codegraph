/**
 * 上游 MCP server instructions 的读取与复制。
 *
 * mcp-client 把 server instructions 注册在它自己的私有 scope 的 systemPrompt 里
 * （section 名 `mcp:<serverName>`）。bridge 把上游连接放在私有
 * scope 中，root / agent scope 看不到这段说明；这里收口两处共用的口径：
 *   - promptOfContext：经 `ctx.get('systemPrompt')` 读宿主 systemPrompt 服务；
 *   - readServerInstructions：`assemble({ scope: key })` 后取同名 section 并 trim；
 *   - registerCopiedInstructions：经 @hyzyn/dsh-kit 的 registerLiteralSection 复制同名
 *     section（固定 interpolate:false），预算与 mcp-client 对齐（32768）。
 */
import { registerLiteralSection } from '@hyzyn/dsh-kit'
import type { PromptSectionApi } from '@hyzyn/dsh-kit'

/** 宿主 systemPrompt 服务里本模块用到的部分（server instructions 的读取与注入）。 */
export interface SystemPromptLike {
  assemble?: (context?: { scope?: unknown }) => Promise<{ sections?: { name?: unknown; text?: unknown }[] }>
  section?: (section: Record<string, unknown>) => unknown
  getSectionOrder?: (name: string) => number
}

/** 与 mcp-client 的 server instructions 预算对齐（DEFAULT_MAX_INSTRUCTION_BYTES=32768）。 */
export const SERVER_INSTRUCTIONS_MAX_CHARS = 32768

const MCP_SERVERS_SECTION = 'MCP_SERVERS'

const asPromptService = (candidate: unknown): SystemPromptLike | undefined => {
  if (candidate === null || typeof candidate !== 'object') return undefined
  const service = candidate as SystemPromptLike
  return typeof service.section === 'function' || typeof service.assemble === 'function' ? service : undefined
}

/**
 * 取上下文上的 systemPrompt 服务。
 *
 * 只走 `ctx.get('systemPrompt')`：cordis 4.3 里未声明 inject 的服务属性访问会直接抛，
 * 而 `get` 是"问有没有"的合法通道（与 @hyzyn/dsh-kit 的 services.getService 同口径）。
 * 早先还读过 `ctx.systemPrompt` 直接属性作为第一条路径，那条路径只在宿主把服务挂成
 * 普通属性（0.3 线的最小宿主 / 单测桩）时才命中，0.4 恒有服务，故删除。
 */
export function promptOfContext(context: unknown): SystemPromptLike | undefined {
  if (context === null || typeof context !== 'object') return undefined
  const ctx = context as { get?: (name: string) => unknown }
  try {
    return asPromptService(ctx.get?.('systemPrompt'))
  } catch {
    return undefined
  }
}

/** 上游 mcp-client 在私有 scope 里注册的 server instructions section 名。 */
export function instructionsSectionName(serverName: string): string {
  return `mcp:${serverName}`
}

/**
 * 读取私有 scope 里已渲染的 server instructions；空 / 缺失返回 undefined。
 * assemble 失败会抛出，由调用方决定如何记日志（读取失败不阻塞工具挂载）。
 */
export async function readServerInstructions(
  prompt: SystemPromptLike | undefined,
  scopeKey: unknown,
  serverName: string,
): Promise<string | undefined> {
  if (prompt === undefined || typeof prompt.assemble !== 'function') return undefined
  const assembly = await prompt.assemble({ scope: scopeKey })
  const sections = Array.isArray(assembly?.sections) ? assembly.sections : []
  const section = sections.find((candidate) => candidate?.name === instructionsSectionName(serverName))
  const text = typeof section?.text === 'string' ? section.text.trim() : ''
  return text === '' ? undefined : text
}

export type RegisterCopiedInstructionsResult =
  | { kind: 'registered'; dispose: () => void }
  | { kind: 'unavailable' }
  | { kind: 'missing-order' }
  | { kind: 'failed'; error: unknown }

/**
 * 把上游 instructions 复制成 `mcp:<serverName>` 段落。
 *
 * 顺序取宿主的 `MCP_SERVERS`；没有该顺序时返回 missing-order（调用方告警）。
 * `interpolate: false` 由 registerLiteralSection 固定，防止上游说明里的 `{{...}}` 在
 * 宿主组装 systemPrompt 时被当作变量而抛错。
 */
export function registerCopiedInstructions(
  prompt: SystemPromptLike | undefined,
  options: { serverName: string; text: () => string; maxChars?: number },
): RegisterCopiedInstructionsResult {
  if (prompt === undefined || typeof prompt.section !== 'function') return { kind: 'unavailable' }
  let order: number | undefined
  try {
    order = prompt.getSectionOrder?.(MCP_SERVERS_SECTION)
  } catch {
    order = undefined
  }
  if (typeof order !== 'number' || !Number.isFinite(order)) return { kind: 'missing-order' }
  try {
    const dispose = registerLiteralSection(prompt as unknown as PromptSectionApi, {
      name: instructionsSectionName(options.serverName),
      order,
      text: options.text,
      maxChars: options.maxChars ?? SERVER_INSTRUCTIONS_MAX_CHARS,
    })
    return { kind: 'registered', dispose: typeof dispose === 'function' ? dispose as () => void : () => {} }
  } catch (error) {
    return { kind: 'failed', error }
  }
}
