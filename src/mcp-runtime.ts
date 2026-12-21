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
  closeConfirmed: boolean
  cleanupError?: string
}

export type McpUpstreamState =
  | 'closed'
  | 'waiting-credentials'
  | 'waiting-authorization'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'failed'

export type McpConnectionStatus =
  | { state: 'closed'; result: McpCloseResult }
  | { state: 'waiting-credentials'; lastError: string }
  | { state: 'waiting-authorization'; reason: string; lastError: string }
  | { state: 'connecting'; attempt: number }
  | { state: 'connected'; toolCount: number; connectedAt: number }
  | {
    state: 'reconnecting'
    attempt: number
    maxAttempts: number
    nextRetryAtMs: number
    lastError: string
  }
  | {
    state: 'failed'
    reason: 'gave-up' | 'reconnect-disabled' | 'unclosed-generation'
    lastError?: string
  }

/** 官方 McpConnectionStatusHandle 里本模块实际消费的部分（不 import 宿主运行时）。 */
export interface McpConnectionStatusHandleLike {
  current(): McpConnectionStatus
  onChange(callback: (status: McpConnectionStatus) => void | Promise<void>): () => void
  registers(definition: unknown): boolean
  closure(): McpCloseResult
}

/** 官方 McpServerInstance 的结构形状；dispose 的返回值可能缺失（激活未注册连接）。 */
export interface McpServerInstanceLike {
  readonly ready: PromiseLike<McpConnectionStatusHandleLike>
  dispose(): PromiseLike<McpCloseResult | undefined> | McpCloseResult | undefined
}

export interface McpClientHostLike {
  validate(input: unknown, path: readonly string[]): unknown
  mount(config: unknown): McpServerInstanceLike
}

export interface McpClientModuleLike {
  McpClientHost?: new (ctx: unknown) => McpClientHostLike
}

export interface McpScopeHandleLike {
  ctx: unknown
  dispose?: () => unknown
  rawDispose?: () => unknown
}

export interface McpScopeModuleLike {
  createScope?: (ctx: unknown, key: unknown) => McpScopeHandleLike
}

interface IsolatableContextLike {
  isolate?: (name: string) => unknown
}

/** 传给官方 host.validate 的 stdio 配置（默认值由官方 schema 解析）。 */
export interface McpRuntimeConfigInput {
  transport: 'stdio'
  serverName: string
  command: string
  args: string[]
  env: Record<string, string>
  cwd: string
  toolCallTimeoutMs: number
  startupTimeoutMs?: number
  failOnStartupError?: boolean
}

export interface McpRuntimeLogger {
  warn(message: string): void
}

/** bridge 持有的唯一上游运行时句柄。 */
export interface McpRuntime {
  readonly key: { root: string }
  /** 私有 scope 的上下文（读 systemPrompt 里上游 instructions 用）。 */
  readonly scopeCtx: unknown
  current(): McpConnectionStatus
  onChange(callback: (status: McpConnectionStatus) => void | Promise<void>): () => void
  registers(definition: unknown): boolean
  /** 幂等：dispose 官方实例；确认关闭才释放 scope；返回官方关闭结果。 */
  dispose(): Promise<McpCloseResult | undefined>
}

export interface MountMcpRuntimeOptions {
  hostContext: unknown
  clientModule: unknown
  scopeModule: unknown
  config: McpRuntimeConfigInput
  logger: McpRuntimeLogger
  /** 官方 validate 的诊断路径；默认 ['codegraph', 'mcp']。 */
  configPath?: readonly string[]
}

const DEFAULT_CONFIG_PATH: readonly string[] = ['codegraph', 'mcp']
const HOST_SERVICE_NAME = 'mcpClientHost'

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 关闭未确认时的可读原因；closeConfirmed 且无 cleanupError 时返回 undefined。 */
export function closeFailureDescription(result: McpCloseResult | undefined): string | undefined {
  if (result === undefined) return undefined
  const reasons: string[] = []
  if (!result.closeConfirmed) reasons.push('transport closure unconfirmed')
  if (result.cleanupError !== undefined) {
    reasons.push(result.cleanupError === '' ? 'cleanup failed' : 'cleanup failed: ' + result.cleanupError)
  }
  if (reasons.length === 0) return undefined
  return '上游 MCP 连接关闭未确认（' + reasons.join('；') + '）'
}

/** 激活/打开失败且官方 dispose 未确认关闭：bridge 据此设置粘性阻断。 */
export class UnconfirmedCloseError extends Error {
  readonly result: McpCloseResult
  readonly runtime?: McpRuntime

  constructor(message: string, result: McpCloseResult, runtime?: McpRuntime) {
    super(message)
    this.name = 'UnconfirmedCloseError'
    this.result = result
    this.runtime = runtime
  }
}

export function isUnconfirmedCloseError(error: unknown): error is UnconfirmedCloseError {
  return error instanceof UnconfirmedCloseError
}

/**
 * 在一个私有 scope（隔离 mcpClientHost 服务）里挂载官方 McpClientHost 的一条上游。
 * 任一失败路径都会检查关闭结果：确认关闭才释放 scope，未确认则抛出 UnconfirmedCloseError。
 */
export async function mountMcpRuntime(options: MountMcpRuntimeOptions): Promise<McpRuntime> {
  const { hostContext, logger } = options
  if (options.clientModule === undefined || options.clientModule === null) {
    throw new Error('宿主没有 @deepseek-ai/dsh-mcp-client（可选依赖未安装），桥接层无法启动')
  }
  const hostModule = options.clientModule as McpClientModuleLike
  if (typeof hostModule.McpClientHost !== 'function') {
    throw new Error('宿主 @deepseek-ai/dsh-mcp-client 缺少官方 McpClientHost，桥接层无法启动')
  }
  if (options.scopeModule === undefined || options.scopeModule === null) {
    throw new Error('宿主没有 @deepseek-ai/dsh-scope（无法创建桥接私有 scope），桥接层无法启动')
  }
  const scopeModule = options.scopeModule as McpScopeModuleLike
  if (typeof scopeModule.createScope !== 'function') {
    throw new Error('宿主 @deepseek-ai/dsh-scope 缺少 createScope，桥接层无法启动')
  }

  // 每次 mount 都使用新的 scope key 对象：官方 scope 不能复用同一个全局 key，否则多次挂载会命中同一隔离域。
  const key: { root: string } = { root: 'codegraph-bridge' }
  const scope = scopeModule.createScope(hostContext, key)
  if (scope === undefined || scope === null || typeof scope !== 'object') {
    throw new Error('创建桥接私有 scope 失败（createScope 未返回句柄）')
  }
  if (scope.ctx === undefined || scope.ctx === null) {
    await releaseScope(scope, logger)
    throw new Error('创建桥接私有 scope 失败（缺少 scope.ctx）')
  }

  let instance: McpServerInstanceLike | undefined
  let runtime: McpRuntime | undefined
  let scopeReleased = false
  /** ready 已成功返回（即使句柄校验随后失败）：官方 dispose 返回 undefined 不能当成未注册连接。 */
  let activated = false

  const releaseScopeOnce = async (): Promise<void> => {
    if (scopeReleased) return
    scopeReleased = true
    await releaseScope(scope, logger)
  }

  const safeDisposeInstance = async (): Promise<McpCloseResult | undefined> => {
    if (instance === undefined || typeof instance.dispose !== 'function') return undefined
    try {
      const result = await Promise.resolve(instance.dispose())
      // 官方 dispose 只在从未注册连接时可能返回 undefined；activation 取得句柄后缺失关闭结果必须按未确认处理。
      if (result === undefined && activated) {
        return { closeConfirmed: false, cleanupError: 'dispose returned no close result after activation' }
      }
      return result
    } catch (error) {
      return { closeConfirmed: false, cleanupError: messageOf(error) }
    }
  }

  try {
    const isolatable = scope.ctx as IsolatableContextLike
    if (typeof isolatable.isolate !== 'function') {
      throw new Error('桥接私有 scope 不支持 isolate("mcpClientHost")，无法隔离官方 McpClientHost')
    }
    const control = isolatable.isolate(HOST_SERVICE_NAME)
    const Host = hostModule.McpClientHost
    const host = new Host(control)
    if (host === undefined || host === null
      || typeof host.validate !== 'function' || typeof host.mount !== 'function') {
      throw new Error('官方 McpClientHost 接口不完整（需要 validate 与 mount）')
    }
    const config = host.validate(options.config, options.configPath ?? DEFAULT_CONFIG_PATH)
    instance = host.mount(config)
    if (instance === undefined || instance === null
      || typeof instance.dispose !== 'function' || instance.ready === undefined) {
      throw new Error('官方 McpClientHost.mount 未返回可用的 server instance')
    }
    const handle = await Promise.resolve(instance.ready)
    activated = true
    if (handle === undefined || handle === null
      || typeof handle.current !== 'function'
      || typeof handle.onChange !== 'function'
      || typeof handle.registers !== 'function') {
      throw new Error('官方 McpClientHost 状态句柄接口不完整（需要 current/onChange/registers）')
    }
    let disposePromise: Promise<McpCloseResult | undefined> | undefined
    const runtimeValue: McpRuntime = {
      key,
      scopeCtx: scope.ctx,
      current: () => handle.current(),
      onChange: (callback) => handle.onChange(callback),
      registers: (definition) => handle.registers(definition),
      dispose: () => {
        if (disposePromise !== undefined) return disposePromise
        disposePromise = (async () => {
          const result = await safeDisposeInstance()
          if (closeFailureDescription(result) === undefined) await releaseScopeOnce()
          return result
        })()
        return disposePromise
      },
    }
    runtime = runtimeValue
    return runtimeValue
  } catch (error) {
    if (instance !== undefined) {
      const result = await safeDisposeInstance()
      const closeFailure = closeFailureDescription(result)
      if (closeFailure !== undefined) {
        throw new UnconfirmedCloseError(
          messageOf(error) + '；' + closeFailure,
          result as McpCloseResult,
          runtime,
        )
      }
    }
    await releaseScopeOnce()
    throw error
  }
}

async function releaseScope(scope: McpScopeHandleLike, logger: McpRuntimeLogger): Promise<void> {
  try {
    if (typeof scope.dispose === 'function') {
      await Promise.resolve(scope.dispose())
    } else if (typeof scope.rawDispose === 'function') {
      await Promise.resolve(scope.rawDispose())
    }
  } catch (error) {
    logger.warn('[dsh-codegraph] 释放桥接上游 scope 失败：' + messageOf(error))
  }
}
