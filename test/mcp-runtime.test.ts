/**
 * mcp-runtime：官方 McpClientHost 私有域托管、隔离与关闭结果消费的单元测试。
 * 全部用假宿主 / 假 scope，不启动真实进程，不触达真实 ~/.dsh。
 */
import { describe, expect, it } from 'vitest'
import {
  closeFailureDescription,
  isUnconfirmedCloseError,
  mountMcpRuntime,
  UnconfirmedCloseError,
} from '../src/mcp-runtime.js'
import type {
  McpClientModuleLike,
  McpCloseResult,
  McpConnectionStatus,
  McpConnectionStatusHandleLike,
  McpRuntimeConfigInput,
  McpScopeHandleLike,
  McpScopeModuleLike,
  McpServerInstanceLike,
} from '../src/mcp-runtime.js'

const CONFIG: McpRuntimeConfigInput = {
  transport: 'stdio',
  serverName: 'codegraph',
  command: 'codegraph',
  args: ['serve', '--mcp'],
  env: { CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_CATCHUP_GATE_TIMEOUT_MS: '0' },
  cwd: '/tmp/neutral',
  toolCallTimeoutMs: 600_000,
  startupTimeoutMs: 30_000,
  failOnStartupError: true,
}

interface HarnessOptions {
  validateError?: Error
  readyError?: Error
  disposeThrows?: Error
  /** 用 'has' 判断是否显式传入（允许测试 dispose 返回 undefined）。 */
  disposeResult?: McpCloseResult | undefined
  noHostClass?: boolean
  noScopeModule?: boolean
  noCreateScope?: boolean
  noIsolate?: boolean
  scopeDisposeError?: Error
  configPath?: readonly string[]
}

function makeHarness(options: HarnessOptions = {}) {
  const warnings: string[] = []
  const createScopeCalls: Array<{ ctx: unknown; key: unknown }> = []
  const isolates: Array<{ ctx: unknown; name: string }> = []
  const hostContexts: unknown[] = []
  const validateCalls: Array<{ input: unknown; path: string[]; thisOk: boolean }> = []
  const mountCalls: Array<{ config: unknown; thisOk: boolean }> = []
  const scopeDisposed: object[] = []
  let currentScope: { key: object; ctx: Record<string, unknown>; disposeCount: number } | undefined
  let isolatedControl: Record<string, unknown> | undefined
  let instance: (McpServerInstanceLike & { disposeCalls: number }) | undefined
  const handleListeners = new Set<(status: McpConnectionStatus) => void | Promise<void>>()
  const registered = new Set<unknown>([{ name: 'mcp__codegraph__codegraph_explore' }])
  const sampleDefinition = [...registered][0]
  const status: McpConnectionStatus = { state: 'connected', toolCount: 1, connectedAt: 123 }
  const handle = {
    value: status,
    closureValue: { closeConfirmed: false } as McpCloseResult,
    current() { return this.value },
    onChange(callback: (status: McpConnectionStatus) => void | Promise<void>) {
      handleListeners.add(callback)
      return () => { handleListeners.delete(callback) }
    },
    registers(definition: unknown) { return registered.has(definition) },
    closure() { return this.closureValue },
  }
  class FakeHost {
    readonly ctx: unknown
    constructor(ctx: unknown) {
      this.ctx = ctx
      hostContexts.push(ctx)
    }
    validate(input: unknown, path: readonly string[]) {
      validateCalls.push({ input, path: [...path], thisOk: this instanceof FakeHost })
      if (options.validateError !== undefined) throw options.validateError
      return { ...(input as Record<string, unknown>), validated: true }
    }
    mount(config: unknown): McpServerInstanceLike {
      mountCalls.push({ config, thisOk: this instanceof FakeHost })
      if (instance !== undefined) throw new Error('already mounted')
      const hasDisposeResult = Object.prototype.hasOwnProperty.call(options, 'disposeResult')
      const disposeResult = hasDisposeResult
        ? options.disposeResult
        : ({ closeConfirmed: true } satisfies McpCloseResult)
      const created: McpServerInstanceLike & { disposeCalls: number } = {
        ready: options.readyError === undefined
          ? Promise.resolve(handle)
          : Promise.reject(options.readyError),
        disposeCalls: 0,
        async dispose() {
          this.disposeCalls += 1
          if (options.disposeThrows !== undefined) throw options.disposeThrows
          return disposeResult
        },
      }
      instance = created
      return created
    }
  }
  const clientModule: McpClientModuleLike = options.noHostClass === true
    ? {}
    : { McpClientHost: FakeHost }
  const scopeModule: McpScopeModuleLike = options.noScopeModule === true
    ? {}
    : {
      createScope: (ctx: unknown, key: unknown): McpScopeHandleLike => {
        if (options.noCreateScope === true) throw new Error('createScope should not be registered')
        createScopeCalls.push({ ctx, key })
        const keyObject = key as object
        const scopeCtx: Record<string, unknown> = {
          systemPrompt: { assemble: async () => ({ sections: [] }) },
        }
        if (options.noIsolate !== true) {
          scopeCtx.isolate = function isolate(this: Record<string, unknown>, name: string) {
            isolates.push({ ctx: this, name })
            const control: Record<string, unknown> = { isolatedFor: name, scopeCtx: this }
            isolatedControl = control
            return control
          }
        }
        currentScope = { key: keyObject, ctx: scopeCtx, disposeCount: 0 }
        return {
          ctx: scopeCtx,
          dispose: async () => {
            currentScope!.disposeCount += 1
            scopeDisposed.push(keyObject)
            if (options.scopeDisposeError !== undefined) throw options.scopeDisposeError
          },
          rawDispose: async () => {
            scopeDisposed.push(keyObject)
          },
        }
      },
    }
  return {
    warnings,
    createScopeCalls,
    isolates,
    hostContexts,
    validateCalls,
    mountCalls,
    scopeDisposed,
    handleListeners,
    registered,
    sampleDefinition,
    handle,
    clientModule,
    scopeModule,
    get currentScope() { return currentScope },
    get isolatedControl() { return isolatedControl },
    get instance() { return instance },
    logger: { warn: (message: string) => { warnings.push(message) } },
  }
}

describe('mountMcpRuntime', () => {
  it('在私有 scope 内 isolate("mcpClientHost") 后创建官方 McpClientHost，validate/mount/ready 一路走官方接口', async () => {
    const h = makeHarness()
    const runtime = await mountMcpRuntime({
      hostContext: { root: true },
      clientModule: h.clientModule,
      scopeModule: h.scopeModule,
      config: CONFIG,
      logger: h.logger,
    })

    expect(h.createScopeCalls).toHaveLength(1)
    expect(h.createScopeCalls[0]?.ctx).toEqual({ root: true })
    expect(h.createScopeCalls[0]?.key).toEqual({ root: 'codegraph-bridge' })
    expect(h.isolates).toHaveLength(1)
    expect(h.isolates[0]?.name).toBe('mcpClientHost')
    expect(h.isolates[0]?.ctx).toBe(h.currentScope?.ctx)
    expect(h.hostContexts).toHaveLength(1)
    expect(h.hostContexts[0]).toBe(h.isolatedControl)
    expect(h.hostContexts[0]).not.toBe(h.currentScope?.ctx)
    expect(h.validateCalls).toHaveLength(1)
    expect(h.validateCalls[0]).toMatchObject({ input: CONFIG, path: ['codegraph', 'mcp'], thisOk: true })
    expect(h.mountCalls).toHaveLength(1)
    expect(h.mountCalls[0]?.config).toMatchObject({ ...CONFIG, validated: true })
    expect(h.mountCalls[0]?.thisOk).toBe(true)

    expect(runtime.key).toBe(h.createScopeCalls[0]?.key)
    expect(runtime.scopeCtx).toBe(h.currentScope?.ctx)
    // handle 方法保留 this 上下文
    expect(runtime.current()).toEqual({ state: 'connected', toolCount: 1, connectedAt: 123 })
    expect(runtime.registers(h.sampleDefinition)).toBe(true)
    expect(runtime.registers({ ...(h.sampleDefinition as object) })).toBe(false)
    const callback = (): void => {}
    const off = runtime.onChange(callback)
    expect(h.handleListeners.has(callback)).toBe(true)
    off()
    expect(h.handleListeners.has(callback)).toBe(false)

    const result = await runtime.dispose()
    expect(result).toEqual({ closeConfirmed: true })
    expect(h.instance?.disposeCalls).toBe(1)
    expect(h.scopeDisposed).toEqual([runtime.key])
    // dispose 幂等：不重复调用官方实例或 scope
    await expect(runtime.dispose()).resolves.toEqual({ closeConfirmed: true })
    expect(h.instance?.disposeCalls).toBe(1)
    expect(h.scopeDisposed).toHaveLength(1)
  })

  it('支持自定义 validate 诊断路径', async () => {
    const h = makeHarness({ configPath: ['profile', 'mcp'] })
    const runtime = await mountMcpRuntime({
      hostContext: {},
      clientModule: h.clientModule,
      scopeModule: h.scopeModule,
      config: CONFIG,
      logger: h.logger,
      configPath: ['profile', 'mcp'],
    })
    expect(h.validateCalls[0]?.path).toEqual(['profile', 'mcp'])
    await runtime.dispose()
  })

  it('缺少官方依赖 / McpClientHost / createScope / isolate 时拒绝，不解锁任何私有回退', async () => {
    const noClient = makeHarness()
    await expect(mountMcpRuntime({
      hostContext: {},
      clientModule: undefined,
      scopeModule: noClient.scopeModule,
      config: CONFIG,
      logger: noClient.logger,
    })).rejects.toThrow(/dsh-mcp-client/)
    expect(noClient.createScopeCalls).toHaveLength(0)

    const noHost = makeHarness({ noHostClass: true })
    await expect(mountMcpRuntime({
      hostContext: {},
      clientModule: noHost.clientModule,
      scopeModule: noHost.scopeModule,
      config: CONFIG,
      logger: noHost.logger,
    })).rejects.toThrow(/McpClientHost/)
    expect(noHost.createScopeCalls).toHaveLength(0)

    const noScope = makeHarness({ noScopeModule: true })
    await expect(mountMcpRuntime({
      hostContext: {},
      clientModule: noScope.clientModule,
      scopeModule: noScope.scopeModule,
      config: CONFIG,
      logger: noScope.logger,
    })).rejects.toThrow(/dsh-scope/)

    const noCreate = makeHarness({ noCreateScope: true })
    await expect(mountMcpRuntime({
      hostContext: {},
      clientModule: noCreate.clientModule,
      scopeModule: noCreate.scopeModule,
      config: CONFIG,
      logger: noCreate.logger,
    })).rejects.toThrow(/createScope/)

    const noIsolate = makeHarness({ noIsolate: true })
    await expect(mountMcpRuntime({
      hostContext: {},
      clientModule: noIsolate.clientModule,
      scopeModule: noIsolate.scopeModule,
      config: CONFIG,
      logger: noIsolate.logger,
    })).rejects.toThrow(/isolate/)
    expect(noIsolate.scopeDisposed).toHaveLength(1)
  })

  it('validate 抛错时释放 scope，不 mount 也不创建实例', async () => {
    const h = makeHarness({ validateError: new Error('bad config') })
    await expect(mountMcpRuntime({
      hostContext: {},
      clientModule: h.clientModule,
      scopeModule: h.scopeModule,
      config: CONFIG,
      logger: h.logger,
    })).rejects.toThrow('bad config')
    expect(h.mountCalls).toHaveLength(0)
    expect(h.instance).toBeUndefined()
    expect(h.scopeDisposed).toHaveLength(1)
  })

  it('activation（ready）失败且 dispose 确认关闭：抛出激活错误并释放 scope', async () => {
    const h = makeHarness({ readyError: new Error('initial connect failed') })
    await expect(mountMcpRuntime({
      hostContext: {},
      clientModule: h.clientModule,
      scopeModule: h.scopeModule,
      config: CONFIG,
      logger: h.logger,
    })).rejects.toThrow('initial connect failed')
    expect(h.instance?.disposeCalls).toBe(1)
    expect(h.scopeDisposed).toHaveLength(1)
  })

  it('activation 失败且 dispose 未确认关闭：抛出 UnconfirmedCloseError，保留 scope 与句柄引用', async () => {
    const failure: McpCloseResult = { closeConfirmed: false, cleanupError: 'cleanup timed out' }
    const h = makeHarness({ readyError: new Error('initial connect failed'), disposeResult: failure })
    const caught = await mountMcpRuntime({
      hostContext: {},
      clientModule: h.clientModule,
      scopeModule: h.scopeModule,
      config: CONFIG,
      logger: h.logger,
    }).then(() => undefined, (error: unknown) => error)
    expect(isUnconfirmedCloseError(caught)).toBe(true)
    expect(caught).toBeInstanceOf(UnconfirmedCloseError)
    const error = caught as UnconfirmedCloseError
    expect(error.message).toContain('initial connect failed')
    expect(error.message).toContain('关闭未确认')
    expect(error.message).toContain('cleanup timed out')
    expect(error.result).toEqual(failure)
    expect(h.instance?.disposeCalls).toBe(1)
    expect(h.scopeDisposed).toHaveLength(0)
  })

  it('activation 失败且 dispose 自身抛错：合成 cleanupError，仍视为未确认并保留 scope', async () => {
    const h = makeHarness({ readyError: new Error('ready failed'), disposeThrows: new Error('dispose exploded') })
    const caught = await mountMcpRuntime({
      hostContext: {},
      clientModule: h.clientModule,
      scopeModule: h.scopeModule,
      config: CONFIG,
      logger: h.logger,
    }).then(() => undefined, (error: unknown) => error)
    expect(isUnconfirmedCloseError(caught)).toBe(true)
    expect((caught as Error).message).toContain('dispose exploded')
    expect(h.scopeDisposed).toHaveLength(0)
  })

  it('运行中 dispose 未确认（!closeConfirmed 或 cleanupError）：不释放 scope，再次 dispose 复用结果', async () => {
    for (const result of [
      { closeConfirmed: false } satisfies McpCloseResult,
      { closeConfirmed: true, cleanupError: 'tool cleanup failed' } satisfies McpCloseResult,
    ]) {
      const h = makeHarness({ disposeResult: result })
      const runtime = await mountMcpRuntime({
        hostContext: {},
        clientModule: h.clientModule,
        scopeModule: h.scopeModule,
        config: CONFIG,
        logger: h.logger,
      })
      expect(closeFailureDescription(result)).toBeDefined()
      await expect(runtime.dispose()).resolves.toEqual(result)
      expect(h.instance?.disposeCalls).toBe(1)
      expect(h.scopeDisposed).toHaveLength(0)
      await expect(runtime.dispose()).resolves.toEqual(result)
      expect(h.instance?.disposeCalls).toBe(1)
      expect(h.scopeDisposed).toHaveLength(0)
    }
  })

  it('ready 成功后 dispose 返回 undefined 不视为确认关闭：合成未确认结果、保留 scope 且幂等', async () => {
    const h = makeHarness({ disposeResult: undefined })
    const runtime = await mountMcpRuntime({
      hostContext: {},
      clientModule: h.clientModule,
      scopeModule: h.scopeModule,
      config: CONFIG,
      logger: h.logger,
    })
    const first = await runtime.dispose()
    expect(first).toMatchObject({ closeConfirmed: false })
    expect(first?.cleanupError).toContain('dispose returned no close result after activation')
    expect(closeFailureDescription(first)).toContain('关闭未确认')
    expect(h.instance?.disposeCalls).toBe(1)
    expect(h.scopeDisposed).toHaveLength(0)
    await expect(runtime.dispose()).resolves.toEqual(first)
    expect(h.instance?.disposeCalls).toBe(1)
    expect(h.scopeDisposed).toHaveLength(0)
  })

  it('activation 尚未成功（ready 失败）时 dispose 返回 undefined 保留为未注册连接的确认例外', async () => {
    const h = makeHarness({ readyError: new Error('initial connect failed'), disposeResult: undefined })
    await expect(mountMcpRuntime({
      hostContext: {},
      clientModule: h.clientModule,
      scopeModule: h.scopeModule,
      config: CONFIG,
      logger: h.logger,
    })).rejects.toThrow('initial connect failed')
    expect(h.instance?.disposeCalls).toBe(1)
    expect(h.scopeDisposed).toHaveLength(1)
  })

  it('每次 mount 新建 scope key：同一宿主模块连续挂载两次使用不同 key 与 scope，可独立释放', async () => {
    const keys: unknown[] = []
    const disposedKeys: unknown[] = []
    const scopeContexts: unknown[] = []
    let isolateCalls = 0
    class SharedHost {
      constructor(_ctx: unknown) { void _ctx }
      validate(input: unknown) { return input }
      mount(): McpServerInstanceLike {
        const status: McpConnectionStatus = { state: 'connected', toolCount: 1, connectedAt: 1 }
        const handle: McpConnectionStatusHandleLike = {
          current: () => status,
          onChange: () => () => {},
          registers: () => true,
          closure: () => ({ closeConfirmed: false }),
        }
        return { ready: Promise.resolve(handle), dispose: async () => ({ closeConfirmed: true }) }
      }
    }
    const scopeModule: McpScopeModuleLike = {
      createScope: (_ctx: unknown, key: unknown): McpScopeHandleLike => {
        keys.push(key)
        const scopeCtx: Record<string, unknown> = {
          systemPrompt: { assemble: async () => ({ sections: [] }) },
          isolate: (name: string) => {
            isolateCalls += 1
            return { isolatedFor: name }
          },
        }
        scopeContexts.push(scopeCtx)
        return {
          ctx: scopeCtx,
          dispose: async () => { disposedKeys.push(key) },
        }
      },
    }
    const clientModule: McpClientModuleLike = { McpClientHost: SharedHost }
    const first = await mountMcpRuntime({
      hostContext: {},
      clientModule,
      scopeModule,
      config: CONFIG,
      logger: { warn: () => {} },
    })
    const second = await mountMcpRuntime({
      hostContext: {},
      clientModule,
      scopeModule,
      config: CONFIG,
      logger: { warn: () => {} },
    })
    expect(first.key).toEqual({ root: 'codegraph-bridge' })
    expect(second.key).toEqual({ root: 'codegraph-bridge' })
    expect(first.key).not.toBe(second.key)
    expect(keys).toEqual([first.key, second.key])
    expect(first.scopeCtx).not.toBe(second.scopeCtx)
    expect(scopeContexts).toEqual([first.scopeCtx, second.scopeCtx])
    expect(isolateCalls).toBe(2)
    await first.dispose()
    expect(disposedKeys).toEqual([first.key])
    await second.dispose()
    expect(disposedKeys).toEqual([first.key, second.key])
  })

  it('dispose 抛错时返回合成 cleanupError 并保留 scope', async () => {
    const h = makeHarness({ disposeThrows: new Error('dispose exploded') })
    const runtime = await mountMcpRuntime({
      hostContext: {},
      clientModule: h.clientModule,
      scopeModule: h.scopeModule,
      config: CONFIG,
      logger: h.logger,
    })
    const result = await runtime.dispose()
    expect(result).toEqual({ closeConfirmed: false, cleanupError: 'dispose exploded' })
    expect(h.scopeDisposed).toHaveLength(0)
  })

  it('释放 scope 失败只 warn，不阻断确认关闭结果', async () => {
    const h = makeHarness({ scopeDisposeError: new Error('scope dispose exploded') })
    const runtime = await mountMcpRuntime({
      hostContext: {},
      clientModule: h.clientModule,
      scopeModule: h.scopeModule,
      config: CONFIG,
      logger: h.logger,
    })
    await expect(runtime.dispose()).resolves.toEqual({ closeConfirmed: true })
    expect(h.scopeDisposed).toHaveLength(1)
    expect(h.warnings.join('\n')).toContain('scope dispose exploded')
  })

  it('closeFailureDescription 区分未确认关闭与 cleanupError', () => {
    expect(closeFailureDescription(undefined)).toBeUndefined()
    expect(closeFailureDescription({ closeConfirmed: true })).toBeUndefined()
    expect(closeFailureDescription({ closeConfirmed: false })).toContain('transport closure unconfirmed')
    expect(closeFailureDescription({ closeConfirmed: true, cleanupError: 'oops' })).toContain('cleanup failed: oops')
  })
})
