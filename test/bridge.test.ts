/**
 * 桥接层核心契约测试。全部用假 host / 假官方 McpClientHost，不启动真实进程。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  appendExplorePathHint,
  createBridge,
  DEFAULT_TOOL_CALL_TIMEOUT_MS,
  MAX_TOOL_CALL_TIMEOUT_MS,
  prepareBridgeDefinition,
  validateBridgeProjectPath,
} from '../src/bridge.js'
import type { BridgeDeps, ToolDefinitionLike } from '../src/bridge.js'
import type { McpCloseResult, McpConnectionStatus } from '../src/mcp-runtime.js'
import { createWorktreeLifecycle } from '../src/worktree-lifecycle.js'

const sharedNeutral = mkdtempSync(join(tmpdir(), 'dsh-codegraph-bridge-test-'))
afterAll(() => rmSync(sharedNeutral, { recursive: true, force: true }))

interface HarnessOptions {
  neutralCwd?: string
  useDefaultNeutral?: boolean
  execute?: (args: Record<string, unknown>, exec: unknown, connection: number) => unknown
  initialRootTools?: ToolDefinitionLike[]
  loadClient?: () => Promise<unknown | undefined>
  loadScope?: () => Promise<unknown | undefined>
  conflictWaitMs?: number
  /** 不传 = 空数组（只尝试一次，保持旧测试速度）；'default' = 不注入，走桥接默认 [1000,2000,4000]。 */
  retryDelaysMs?: number[] | 'default'
  sleep?: (ms: number) => Promise<void>
  rootPromptMode?: 'ok' | 'missing' | 'no-order' | 'throws'
  /** 私有 scope 里 mcp-client 渲染的 instructions；Error 用来模拟 assemble 失败。 */
  instructions?: string | Error
  beforeCall?: BridgeDeps['beforeCall']
  afterAcquire?: BridgeDeps['afterAcquire']
  onProjectPath?: BridgeDeps['onProjectPath']
  onStateChange?: () => void
  toolCallTimeoutMs?: number
  env?: Record<string, string>
  /** 官方 host.mount 被调用时触发；用于模拟挂载同时 tools 服务消失。 */
  onMount?: (connection: number) => void
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 24; i++) await Promise.resolve()
}

async function nextMacrotask(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

function privateDefinitions(
  connection: number,
  execute: HarnessOptions['execute'],
): ToolDefinitionLike[] {
  return [
    { name: 'global_tool', description: 'global must not be copied', execute: () => 'global' },
    {
      name: 'mcp__codegraph__codegraph_explore',
      description: 'explore connection ' + connection,
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          projectPath: { type: 'string', description: "Omit to use this session's default project." },
        },
        required: ['query'],
      },
      execute: async (args: unknown, exec: unknown) => {
        if (execute !== undefined) return execute(args as Record<string, unknown>, exec, connection)
        return 'result:' + connection + ':' + String((args as Record<string, unknown>).projectPath)
      },
    },
    { name: 'mcp__other__tool', description: 'other server', execute: () => 'other' },
  ]
}

interface FakeConnection {
  number: number
  key: object
  config: Record<string, unknown>
  status: McpConnectionStatus
  listeners: Set<(status: McpConnectionStatus) => void | Promise<void>>
  /** 官方 handle.registers 按定义身份确认的当前 generation 定义。 */
  registered: Set<ToolDefinitionLike>
  scopeDefinitions: ToolDefinitionLike[]
  disposeResult: McpCloseResult | undefined
  disposed: boolean
  disposeCalls: number
  activated: boolean
}

interface IsolatedControl {
  __isolatedHost?: string
  __scopeKey?: object
}

function makeHarness(options: HarnessOptions = {}) {
  const mounts: Array<{ config: Record<string, unknown>; key: object }> = []
  const connections: FakeConnection[] = []
  const fiberDisposed: number[] = []
  let toolsAvailable = true
  let activeMounts = 0
  let maxActiveMounts = 0
  /** 测试可让指定连接的首次官方 dispose 暂停，以覆盖 await destroyConnection 期间的取消/竞态。 */
  const disposeGates = new Map<number, { started: ReturnType<typeof deferred>; gate: ReturnType<typeof deferred> }>()
  const scopeDisposed: object[] = []
  const isolates: Array<{ key: object; name: string }> = []
  const createScopeCalls: Array<{ ctx: unknown; key: object }> = []
  const hostContexts: unknown[] = []
  const validateCalls: Array<{ input: unknown; path: string[] }> = []
  const activationFailures: McpCloseResult[] = []
  const upstreamExecuteCalls: Array<{ connection: number; args: Record<string, unknown> }> = []
  const registerCalls: ToolDefinitionLike[] = []
  const logs: string[] = []
  const warnings: string[] = []
  const projectPaths: string[] = []
  let stateChangeCount = 0
  const rootTools = new Map<string, ToolDefinitionLike>()
  for (const initial of options.initialRootTools ?? []) rootTools.set(initial.name, initial)
  const definitionsByScope = new WeakMap<object, ToolDefinitionLike[]>()
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  let connectionCount = 0
  let nextConnectionDefinitions: ((connection: number, base: ToolDefinitionLike[]) => ToolDefinitionLike[]) | undefined
  let instructionsValue: string | Error | undefined = options.instructions
  const rootPromptMode = options.rootPromptMode ?? 'ok'
  const rootPromptSections = new Map<string, Record<string, unknown>>()
  const rootSectionCalls: Array<Record<string, unknown>> = []
  const rootOrderCalls: string[] = []
  const assembleCalls: Array<{ scope?: unknown }> = []
  let clientLoadFailures = 0
  let clientLoadCalls = 0
  const rootPrompt = {
    section: (section: Record<string, unknown>) => {
      if (rootPromptMode === 'throws') throw new Error('root section unavailable')
      const name = String(section.name)
      if (rootPromptSections.has(name)) throw new Error('duplicate section: ' + name)
      rootPromptSections.set(name, section)
      rootSectionCalls.push(section)
      return () => {
        if (rootPromptSections.get(name) === section) rootPromptSections.delete(name)
      }
    },
    getSectionOrder: (name: string) => {
      rootOrderCalls.push(name)
      if (rootPromptMode === 'no-order') return undefined as unknown as number
      return name === 'MCP_SERVERS' ? 400 : 0
    },
  }
  const hostContext: Record<string, unknown> = {
    on: (name: string, listener: (...args: unknown[]) => void) => {
      const set = listeners.get(name) ?? new Set<(...args: unknown[]) => void>()
      set.add(listener)
      listeners.set(name, set)
      return () => { set.delete(listener) }
    },
  }
  if (rootPromptMode !== 'missing') {
    hostContext.get = (name: string) => (name === 'systemPrompt' ? rootPrompt : undefined)
  }
  const emit = (name: string): void => {
    for (const listener of [...(listeners.get(name) ?? [])]) listener()
  }
  const execute = async (args: unknown, exec: unknown, connection: number): Promise<unknown> => {
    upstreamExecuteCalls.push({ connection, args: args as Record<string, unknown> })
    if (options.execute !== undefined) return options.execute(args as Record<string, unknown>, exec, connection)
    return 'result:' + connection + ':' + String((args as Record<string, unknown>).projectPath)
  }
  const toolsService = {
    getAll: (scope?: unknown): ToolDefinitionLike[] => {
      if (scope === undefined) return [...rootTools.values()]
      return definitionsByScope.get(scope as object) ?? []
    },
    register: (definition: unknown): (() => void) => {
      const tool = definition as ToolDefinitionLike
      if (rootTools.has(tool.name)) throw new Error('duplicate tool: ' + tool.name)
      rootTools.set(tool.name, tool)
      registerCalls.push(tool)
      emit('tools/change')
      return () => {
        if (rootTools.get(tool.name) === tool) {
          rootTools.delete(tool.name)
          emit('tools/change')
        }
      }
    },
  }
  function emitStatus(connectionNumber: number, status: McpConnectionStatus): void {
    const conn = connections[connectionNumber - 1]
    if (conn === undefined) throw new Error('unknown connection #' + connectionNumber)
    conn.status = status
    for (const listener of [...conn.listeners]) void listener(status)
  }
  function mountConnection(config: Record<string, unknown>, key: object) {
    const number = ++connectionCount
    options.onMount?.(number)
    const activationFailure = activationFailures.shift()
    const conn: FakeConnection = {
      number,
      key,
      config: { ...config },
      status: { state: 'connecting', attempt: 0 },
      listeners: new Set(),
      registered: new Set(),
      scopeDefinitions: [],
      disposeResult: activationFailure ?? { closeConfirmed: true },
      disposed: false,
      disposeCalls: 0,
      activated: activationFailure === undefined,
    }
    connections.push(conn)
    activeMounts += 1
    maxActiveMounts = Math.max(maxActiveMounts, activeMounts)
    mounts.push({ config: { ...config }, key })
    const handle = {
      current: () => conn.status,
      onChange: (callback: (status: McpConnectionStatus) => void | Promise<void>) => {
        conn.listeners.add(callback)
        return () => { conn.listeners.delete(callback) }
      },
      registers: (definition: unknown) => conn.registered.has(definition as ToolDefinitionLike),
      closure: () => (conn.disposeResult ?? { closeConfirmed: false }),
    }
    const instance = {
      ready: activationFailure === undefined
        ? Promise.resolve(handle)
        : Promise.reject(new Error('activation failed #' + number)),
      dispose: async (): Promise<McpCloseResult | undefined> => {
        conn.disposeCalls += 1
        if (conn.disposeCalls === 1) {
          fiberDisposed.push(number)
          activeMounts -= 1
        }
        const gate = disposeGates.get(number)
        if (gate !== undefined) {
          gate.started.resolve()
          await gate.gate.promise
        }
        const result = conn.disposeResult
        conn.disposed = true
        conn.registered.clear()
        conn.scopeDefinitions = []
        conn.status = { state: 'closed', result: result ?? { closeConfirmed: true } }
        for (const listener of [...conn.listeners]) void listener(conn.status)
        return result
      },
    }
    if (activationFailure === undefined) {
      const base = privateDefinitions(number, execute)
      const provided = nextConnectionDefinitions?.(number, base) ?? base
      nextConnectionDefinitions = undefined
      conn.registered = new Set(provided)
      conn.scopeDefinitions = provided
      definitionsByScope.set(key, provided)
      conn.status = { state: 'connected', toolCount: provided.length, connectedAt: Date.now() + number }
    }
    return instance
  }
  class FakeMcpClientHost {
    private readonly control: IsolatedControl
    constructor(ctx: unknown) {
      const control = ctx as IsolatedControl | undefined
      if (control?.__isolatedHost !== 'mcpClientHost' || control.__scopeKey === undefined) {
        throw new Error('service "mcpClientHost" has been registered at <root>')
      }
      this.control = control
      hostContexts.push(ctx)
    }
    validate(input: unknown, path: readonly string[]) {
      validateCalls.push({ input, path: [...path] })
      return { ...(input as Record<string, unknown>) }
    }
    mount(config: unknown) {
      return mountConnection(config as Record<string, unknown>, this.control.__scopeKey as object)
    }
  }
  const fakeClient = { McpClientHost: FakeMcpClientHost }
  const scopeModule = {
    createScope: (hostCtx: unknown, key: unknown) => {
      const keyObject = key as object
      createScopeCalls.push({ ctx: hostCtx, key: keyObject })
      const scopeCtx: Record<string, unknown> = {
        systemPrompt: {
          assemble: async (context?: { scope?: unknown }) => {
            assembleCalls.push(context ?? {})
            const value = instructionsValue
            if (value instanceof Error) throw value
            if (value === undefined || value === '') return { sections: [] }
            return {
              sections: [
                { name: 'other:section', text: 'decoy' },
                { name: 'mcp:codegraph', text: '\n  ' + value + '  \n' },
              ],
            }
          },
        },
        isolate: function isolate(this: Record<string, unknown>, name: string) {
          isolates.push({ key: keyObject, name })
          void this
          return { __isolatedHost: name, __scopeKey: keyObject }
        },
      }
      return {
        ctx: scopeCtx,
        dispose: () => {
          scopeDisposed.push(keyObject)
          return Promise.resolve()
        },
        rawDispose: () => {
          scopeDisposed.push(keyObject)
          return Promise.resolve()
        },
      }
    },
  }
  const deps: BridgeDeps = {
    hostContext,
    loadClient: options.loadClient ?? (async () => {
      clientLoadCalls += 1
      if (clientLoadFailures > 0) {
        clientLoadFailures -= 1
        throw new Error('client load failed #' + clientLoadCalls)
      }
      return fakeClient
    }),
    loadScope: options.loadScope ?? (async () => scopeModule),
    getTools: () => (toolsAvailable ? toolsService : undefined),
    serverName: 'codegraph',
    command: 'codegraph',
    conflictWaitMs: options.conflictWaitMs ?? 0,
    ...(options.retryDelaysMs === 'default'
      ? {}
      : { retryDelaysMs: options.retryDelaysMs ?? [] }),
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    ...(options.toolCallTimeoutMs === undefined ? {} : { toolCallTimeoutMs: options.toolCallTimeoutMs }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.afterAcquire === undefined ? {} : { afterAcquire: options.afterAcquire }),
    ...(options.useDefaultNeutral === true
      ? {}
      : { neutralCwd: options.neutralCwd ?? sharedNeutral }),
    logger: {
      log: (message) => { logs.push(message) },
      warn: (message) => { warnings.push(message) },
    },
    onProjectPath: (projectPath) => {
      projectPaths.push(projectPath)
      options.onProjectPath?.(projectPath)
    },
    onStateChange: () => {
      stateChangeCount += 1
      options.onStateChange?.()
    },
    ...(options.beforeCall === undefined ? {} : { beforeCall: options.beforeCall }),
  }
  const bridge = createBridge(deps)
  const rootTool = (): ToolDefinitionLike | undefined => rootTools.get('mcp__codegraph__codegraph_explore')
  return {
    bridge,
    mounts,
    connections,
    fiberDisposed,
    scopeDisposed,
    isolates,
    createScopeCalls,
    hostContexts,
    validateCalls,
    upstreamExecuteCalls,
    registerCalls,
    rootTools,
    rootTool,
    logs,
    warnings,
    projectPaths,
    rootPromptSections,
    rootSectionCalls,
    rootOrderCalls,
    assembleCalls,
    emit,
    emitStatus,
    setInstructions: (next: string | Error | undefined) => { instructionsValue = next },
    failNextClientLoads: (count: number) => { clientLoadFailures += count },
    failNextActivations: (count: number, result: McpCloseResult = { closeConfirmed: true }) => {
      for (let i = 0; i < count; i += 1) activationFailures.push(result)
    },
    setDisposeResult: (connectionNumber: number, result: McpCloseResult | undefined) => {
      const conn = connections[connectionNumber - 1]
      if (conn === undefined) throw new Error('unknown connection #' + connectionNumber)
      conn.disposeResult = result
    },
    holdDispose: (connectionNumber: number) => {
      const conn = connections[connectionNumber - 1]
      if (conn === undefined) throw new Error('unknown connection #' + connectionNumber)
      const started = deferred()
      const gate = deferred()
      disposeGates.set(connectionNumber, { started, gate })
      return { started: started.promise, release: () => gate.resolve() }
    },
    setDefinitions: (
      key: object,
      definitions: ToolDefinitionLike[],
      registered: boolean | ToolDefinitionLike[] = true,
    ) => {
      definitionsByScope.set(key, definitions)
      const conn = connections.find((candidate) => candidate.key === key)
      if (conn === undefined) throw new Error('unknown scope key')
      conn.scopeDefinitions = definitions
      conn.registered = registered === false ? new Set() : registered === true ? new Set(definitions) : new Set(registered)
    },
    setNextConnectionDefinitions: (
      factory: (connection: number, base: ToolDefinitionLike[]) => ToolDefinitionLike[],
    ) => { nextConnectionDefinitions = factory },
    stateChangeCount: () => stateChangeCount,
    setToolsAvailable: (available: boolean) => { toolsAvailable = available },
    activeMounts: () => activeMounts,
    maxActiveMounts: () => maxActiveMounts,
  }
}
describe('桥接层纯函数', () => {
  it('把 projectPath 改成必填，并去掉「省略即默认项目」的残留说明', () => {
    const prepared = prepareBridgeDefinition({
      name: 'mcp__codegraph__codegraph_explore',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          projectPath: { type: 'string', description: "Omit to use this session's default project." },
        },
        required: ['query'],
      },
    })
    const parameters = prepared?.parameters as {
      required?: string[]
      properties: { projectPath: { description?: string } }
    }
    expect(parameters.required).toEqual(['query', 'projectPath'])
    expect(parameters.properties.projectPath.description).toContain('Required')
    expect(parameters.properties.projectPath.description).not.toContain('Omit')
  })

  it('没有 projectPath 的工具不暴露；非对象参数也不暴露', () => {
    expect(prepareBridgeDefinition({
      name: 'mcp__codegraph__no_path',
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
    })).toBeUndefined()
    expect(prepareBridgeDefinition({ name: 'mcp__codegraph__broken' })).toBeUndefined()
    expect(prepareBridgeDefinition({ name: '', parameters: { properties: { projectPath: {} } } })).toBeUndefined()
  })

  it('projectPath 必须非空且为绝对路径', () => {
    expect(() => validateBridgeProjectPath(undefined)).toThrow(/absolute path/)
    expect(() => validateBridgeProjectPath({})).toThrow(/absolute path/)
    expect(() => validateBridgeProjectPath({ projectPath: '' })).toThrow(/absolute path/)
    expect(() => validateBridgeProjectPath({ projectPath: '   ' })).toThrow(/absolute path/)
    expect(() => validateBridgeProjectPath({ projectPath: 'repo' })).toThrow(/absolute path/)
    expect(() => validateBridgeProjectPath({ projectPath: './repo' })).toThrow(/absolute path/)
    expect(() => validateBridgeProjectPath({ projectPath: 42 })).toThrow(/absolute path/)
    expect(() => validateBridgeProjectPath({ projectPath: '/cross/repo' })).not.toThrow()
  })

  it('appendExplorePathHint：只在最后一个 text 块末尾追加提示，幂等且不修改原结果', () => {
    const original = {
      content: [
        { type: 'text', text: 'answer' },
        { type: 'image', data: 'x' },
        { type: 'text', text: 'footer' },
      ],
      structuredContent: { ok: true },
    }
    const decorated = appendExplorePathHint(original) as {
      content: Array<Record<string, unknown>>
      structuredContent?: unknown
    }
    expect(decorated).not.toBe(original)
    expect(decorated.structuredContent).toBe(original.structuredContent)
    expect(decorated.content).toHaveLength(3)
    expect(decorated.content[0]).toBe(original.content[0])
    expect(decorated.content[1]).toBe(original.content[1])
    const text = decorated.content[2]?.text as string
    expect(text.startsWith('footer\n\n> If the returned file paths are not the ones you need')).toBe(true)
    expect(text).toContain('`projectPath`')
    expect(text).toContain('not a directory filter')
    expect(text).toContain('auto-init applies only when enabled')
    expect(text).toContain('`query`')
    expect(text).toContain('src/foo/bar.ts')
    expect(original.content[2]?.text).toBe('footer')

    const again = appendExplorePathHint(decorated)
    expect(again).toBe(decorated)
    expect((decorated.content[2]?.text as string).split('If the returned file paths').length - 1).toBe(1)
  })

  it('appendExplorePathHint：字符串、错误结果与无 text 块的结果原样返回', () => {
    expect(appendExplorePathHint('plain')).toBe('plain')
    const error = { isError: true, content: [{ type: 'text', text: 'bad' }] }
    expect(appendExplorePathHint(error)).toBe(error)
    const imageOnly = { content: [{ type: 'image', data: 'x' }] }
    expect(appendExplorePathHint(imageOnly)).toBe(imageOnly)
  })
})

describe('单例桥接层', () => {
  it('只创建一个上游连接，并以中性的 cwd 运行、不开启 daemon', async () => {
    const h = makeHarness()
    await Promise.all([h.bridge.start(), h.bridge.start()])
    await flush()

    expect(h.mounts).toHaveLength(1)
    expect(h.createScopeCalls).toHaveLength(1)
    expect(h.createScopeCalls[0]?.key).toBe(h.mounts[0]?.key)
    expect(h.isolates).toEqual([{ key: h.mounts[0]?.key, name: 'mcpClientHost' }])
    expect(h.hostContexts).toHaveLength(1)
    expect(h.hostContexts[0]).not.toBe(h.createScopeCalls[0]?.ctx)
    expect(h.validateCalls).toHaveLength(1)
    expect(h.validateCalls[0]?.path).toEqual(['codegraph', 'mcp'])
    expect(h.mounts[0]?.config.cwd).toBe(sharedNeutral)
    expect(h.mounts[0]?.config.args).toEqual(['serve', '--mcp'])
    expect(h.mounts[0]?.config.env).toMatchObject({
      CODEGRAPH_NO_DAEMON: '1',
      CODEGRAPH_CATCHUP_GATE_TIMEOUT_MS: '0',
    })
    expect(h.mounts[0]?.config).toMatchObject({
      transport: 'stdio',
      serverName: 'codegraph',
      command: 'codegraph',
      toolCallTimeoutMs: DEFAULT_TOOL_CALL_TIMEOUT_MS,
      startupTimeoutMs: 30_000,
      failOnStartupError: true,
    })
    expect(h.bridge.status().state).toBe('ready')
    expect(h.bridge.status().upstreamState).toBe('connected')
    expect(h.bridge.status().maintenanceBlocked).toBeUndefined()
    expect(h.bridge.status().recoveryError).toBeUndefined()
    expect(h.bridge.status().registeredTools).toBe(1)
    expect([...h.rootTools.keys()]).toEqual(['mcp__codegraph__codegraph_explore'])
    expect(h.registerCalls).toHaveLength(1)

    const tool = h.rootTool()
    const parameters = tool?.parameters as {
      required: string[]
      properties: { projectPath: { description: string } }
    }
    expect(parameters.required).toContain('projectPath')
    expect(parameters.required).toContain('query')
    expect(parameters.properties.projectPath.description).toContain('Required')
    expect(parameters.properties.projectPath.description).not.toContain('Omit')
    await h.bridge.stop()
  })

  it('缺失、空值、相对 projectPath 都在进入上游前被拒绝，绝对路径可以跨仓库使用', async () => {
    const h = makeHarness()
    await h.bridge.start()
    const execute = h.rootTool()?.execute

    await expect(Promise.resolve(execute?.({ query: 'q' }, {}))).rejects.toThrow(/absolute path/)
    await expect(Promise.resolve(execute?.({ query: 'q', projectPath: '' }, {}))).rejects.toThrow(/absolute path/)
    await expect(Promise.resolve(execute?.({ query: 'q', projectPath: 'repo' }, {}))).rejects.toThrow(/absolute path/)
    await expect(Promise.resolve(execute?.({ query: 'q', projectPath: '/a/../b' }, {}))).resolves.toBe('result:1:/a/../b')
    expect(h.upstreamExecuteCalls).toHaveLength(1)
    expect(h.upstreamExecuteCalls[0]).toMatchObject({ connection: 1, args: { projectPath: '/a/../b' } })
    expect(h.projectPaths).toEqual(['/a/../b'])
    await h.bridge.stop()
  })

  it('beforeCall 在 validate 与 onProjectPath 之后、acquireCall 之前 awaited', async () => {
    const order: string[] = []
    const entered = deferred()
    const release = deferred()
    const h = makeHarness({
      onProjectPath: () => { order.push('onProjectPath') },
      beforeCall: async ({ name, args, projectPath }) => {
        order.push('beforeCall-start')
        entered.resolve()
        await release.promise
        order.push('beforeCall-end:' + name + ':' + String(args.query) + ':' + projectPath)
      },
      execute: async () => {
        order.push('upstream')
        return 'ok'
      },
    })
    await h.bridge.start()
    const tool = h.rootTool()
    const pending = Promise.resolve(tool?.execute?.({ query: 'q', projectPath: '/x' }, {}))
    await entered.promise
    expect(h.upstreamExecuteCalls).toHaveLength(0)
    expect(h.projectPaths).toEqual(['/x'])
    release.resolve()
    await expect(pending).resolves.toBe('ok')
    expect(order).toEqual([
      'onProjectPath',
      'beforeCall-start',
      'beforeCall-end:mcp__codegraph__codegraph_explore:q:/x',
      'upstream',
    ])

    order.length = 0
    await expect(Promise.resolve(tool?.execute?.({ query: 'q', projectPath: 'relative' }, {})))
      .rejects.toThrow(/absolute path/)
    expect(order).toEqual([])
    await h.bridge.stop()
  })

  it('codegraph_explore 的 MCP 结果文本末尾追加路径提示', async () => {
    const result = { content: [{ type: 'text', text: 'Found 1 symbol.' }] }
    const h = makeHarness({ execute: async () => result })
    await h.bridge.start()
    const decorated = await Promise.resolve(h.rootTool()?.execute?.({ query: 'q', projectPath: '/x' }, {})) as {
      content: Array<{ text: string }>
    }
    expect(decorated.content[0]?.text).toMatch(/^Found 1 symbol\.\n\n> If the returned file paths are not the ones you need/)
    expect(result.content[0]?.text).toBe('Found 1 symbol.')
    await h.bridge.stop()
  })

  it('beforeCall 抛错时调用失败、不进入上游也不占用 gate，root 工具仍可用', async () => {
    let calls = 0
    let fail = true
    const h = makeHarness({
      beforeCall: async () => {
        calls += 1
        if (fail) throw new Error('auto init failed: boom')
      },
    })
    await h.bridge.start()
    const tool = h.rootTool()
    await expect(Promise.resolve(tool?.execute?.({ query: 'q', projectPath: '/x' }, {})))
      .rejects.toThrow('auto init failed: boom')
    expect(h.upstreamExecuteCalls).toHaveLength(0)
    expect(calls).toBe(1)
    expect(h.rootTool()).toBe(tool)
    expect([...h.rootTools.keys()]).toEqual(['mcp__codegraph__codegraph_explore'])
    await expect(h.bridge.runMaintenance(async () => 'maintenance-ok')).resolves.toBe('maintenance-ok')
    fail = false
    await expect(Promise.resolve(tool?.execute?.({ query: 'q', projectPath: '/x' }, {}))).resolves.toBe('result:2:/x')
    expect(calls).toBe(2)
    expect(h.upstreamExecuteCalls).toHaveLength(1)
    await h.bridge.stop()
  })

  it('beforeCall 内触发维护窗口不会与本次调用死锁（维护先完成，再进入上游）', async () => {
    let bridgeRef: ReturnType<typeof makeHarness>['bridge'] | undefined
    const order: string[] = []
    const h = makeHarness({
      beforeCall: async () => {
        order.push('beforeCall')
        await bridgeRef!.runMaintenance(async () => { order.push('maintenance') })
        order.push('beforeCall-done')
      },
    })
    bridgeRef = h.bridge
    await h.bridge.start()
    const tool = h.rootTool()
    await expect(Promise.resolve(tool?.execute?.({ query: 'q', projectPath: '/x' }, {})))
      .resolves.toBe('result:2:/x')
    expect(order).toEqual(['beforeCall', 'maintenance', 'beforeCall-done'])
    expect(h.bridge.status().state).toBe('ready')
    expect(h.rootTool()).toBe(tool)
    await h.bridge.stop()
  })

  it('清理维护窗口等待外部事件时保持上游关闭；stop 等 work 返回后完成并清理，不卡死', async () => {
    const workEntered = deferred()
    const releaseWork = deferred()
    const h = makeHarness()
    await h.bridge.start()
    const tool = h.rootTool()
    const maintenance = h.bridge.runMaintenance(async () => {
      workEntered.resolve()
      await releaseWork.promise
      return 'done'
    })
    const maintenanceOutcome = maintenance.then(
      () => 'resolved',
      (error: unknown) => 'rejected:' + (error instanceof Error ? error.message : String(error)),
    )
    await workEntered.promise
    expect(h.bridge.status().state).toBe('restarting')
    const queuedOutcome = Promise.resolve(tool?.execute?.({ query: 'q', projectPath: '/q' }, {}))
      .then(() => 'resolved', (error: unknown) => 'rejected:' + (error instanceof Error ? error.message : String(error)))
    await flush()
    expect(h.upstreamExecuteCalls).toHaveLength(0)

    let stopped = false
    const stopping = h.bridge.stop().then(() => { stopped = true })
    await flush()
    expect(stopped).toBe(false)
    expect(h.bridge.status().state).toBe('restarting')

    releaseWork.resolve()
    const outcome = await maintenanceOutcome
    expect(outcome.startsWith('rejected:')).toBe(true)
    await stopping
    expect(stopped).toBe(true)
    expect(h.bridge.status().state).toBe('stopped')
    expect(h.rootTool()).toBeUndefined()
    expect(h.rootTools.size).toBe(0)
    expect((await queuedOutcome).startsWith('rejected:')).toBe(true)
    expect(h.upstreamExecuteCalls).toHaveLength(0)
    // stop 后不应残留半开连接
    expect(h.mounts).toHaveLength(1)
    // 取消不是维护失败：不写 failed，也没有「维护后重启失败」告警
    expect(h.logs.join('\n')).toContain('bridge 维护后重启已被取消')
    expect(h.warnings.join('\n')).not.toContain('维护后重启上游失败')
    expect(h.bridge.status().error).toBeUndefined()
  })

  it('真实 bridge + worktree lifecycle：dispose 唤醒清理窗口后 stop 取消重开，不误报 failed', async () => {
    const h = makeHarness()
    await h.bridge.start()
    const worktree = mkdtempSync(join(tmpdir(), 'dsh-cg-bridge-lifecycle-'))
    const lifecycle = createWorktreeLifecycle({
      bridge: h.bridge,
      unwatchWithin: () => {},
      forget: () => {},
      cleanupTimeoutMs: 10_000,
      logger: {
        log: (message) => h.logs.push(message),
        warn: (message) => h.warnings.push(message),
      },
    })
    try {
      lifecycle.handleEvent({ sessionId: 's1', path: worktree, cleanup: { revision: 1, status: 'scheduled' } })
      await flush()
      expect(h.bridge.status().state).toBe('restarting')
      lifecycle.dispose()
      await expect(h.bridge.stop()).resolves.toBeUndefined()
      expect(h.bridge.status().state).toBe('stopped')
      expect(h.bridge.status().error).toBeUndefined()
      expect(h.logs.join('\n')).toContain('bridge 维护后重启已被取消')
      expect(h.warnings.join('\n')).not.toContain('维护后重启上游失败')
    } finally {
      lifecycle.dispose()
      rmSync(worktree, { recursive: true, force: true })
    }
  })

  it('写成功但重开失败返回 work 值并进入 failed，再次 start() 可恢复 ready 并保留 root 代理', async () => {
    const h = makeHarness()
    await h.bridge.start()
    const tool = h.rootTool()
    h.failNextClientLoads(1)
    await expect(h.bridge.runMaintenance(async () => 'work-ok')).resolves.toBe('work-ok')
    const failed = h.bridge.status()
    expect(failed.state).toBe('failed')
    expect(failed.error).toMatch(/client load failed/)
    expect(failed.recoveryError).toMatch(/client load failed/)
    expect(failed.maintenanceBlocked).toBeUndefined()
    expect(failed.tools).toEqual([])
    expect(failed.upstreamState).toBeUndefined()
    expect(h.rootTool()).toBe(tool)
    expect(h.rootTools.size).toBe(1)

    await h.bridge.start()
    const ready = h.bridge.status()
    expect(ready.state).toBe('ready')
    expect(ready.error).toBeUndefined()
    expect(ready.recoveryError).toBeUndefined()
    expect(ready.upstreamState).toBe('connected')
    expect(h.rootTool()).toBe(tool)
    await expect(Promise.resolve(tool?.execute?.({ query: 'q', projectPath: '/x' }, {}))).resolves.toMatch(/^result:/)
    await h.bridge.stop()
  })
  it('上游重启保持 root 工具不变，重启后才用新连接', async () => {
    const h = makeHarness()
    await h.bridge.start()
    const rootBefore = h.rootTool()
    const registrationsBefore = h.registerCalls.length

    await h.bridge.restart()
    await flush()

    expect(h.mounts).toHaveLength(2)
    expect(h.mounts[0]?.key).toEqual({ root: 'codegraph-bridge' })
    expect(h.mounts[0]?.key).not.toBe(h.mounts[1]?.key)
    expect(h.fiberDisposed).toEqual([1])
    expect(h.scopeDisposed).toEqual([h.mounts[0]?.key])
    expect(h.registerCalls).toHaveLength(registrationsBefore)
    expect(h.rootTool()).toBe(rootBefore)
    expect(h.rootTools.size).toBe(1)
    await expect(Promise.resolve(rootBefore?.execute?.({ query: 'q', projectPath: '/x' }, {})))
      .resolves.toBe('result:2:/x')
    expect(h.bridge.status().state).toBe('ready')
    await h.bridge.stop()
  })

  it('维护期间关闭上游、等待在途调用、让新调用排队，结束后再放行', async () => {
    const firstStarted = deferred()
    const releaseFirst = deferred()
    const workStarted = deferred()
    const releaseWork = deferred()
    const order: string[] = []
    const h = makeHarness({
      execute: async (_args, _exec, connection) => {
        if (connection === 1) {
          order.push('first-start')
          firstStarted.resolve()
          await releaseFirst.promise
          order.push('first-end')
          return 'first'
        }
        order.push('second-start')
        return 'second'
      },
    })
    await h.bridge.start()
    const tool = h.rootTool()
    const first = tool?.execute?.({ query: 'q', projectPath: '/x' }, {})
    await firstStarted.promise
    const maintenance = h.bridge.runMaintenance(async () => {
      order.push('work-start')
      workStarted.resolve()
      await releaseWork.promise
      order.push('work-end')
      return 'maintenance-result'
    })
    await flush()
    const second = tool?.execute?.({ query: 'q', projectPath: '/y' }, {})
    await flush()
    expect(h.upstreamExecuteCalls.map((call) => call.connection)).toEqual([1])
    expect(order).toEqual(['first-start'])

    releaseFirst.resolve()
    await expect(first).resolves.toBe('first')
    await workStarted.promise
    expect(h.fiberDisposed).toEqual([1])
    expect(order).toEqual(['first-start', 'first-end', 'work-start'])
    expect(h.upstreamExecuteCalls.map((call) => call.connection)).toEqual([1])

    releaseWork.resolve()
    await expect(maintenance).resolves.toBe('maintenance-result')
    await expect(second).resolves.toBe('second')
    expect(h.upstreamExecuteCalls.map((call) => call.connection)).toEqual([1, 2])
    expect(h.registerCalls).toHaveLength(1)
    expect(h.rootTool()).toBe(tool)
    expect(order).toEqual(['first-start', 'first-end', 'work-start', 'work-end', 'second-start'])
    await h.bridge.stop()
  })

  it('维护窗口未结束前调用仍运行 beforeCall 并在 gate 排队，重开成功后放行', async () => {
    const workStarted = deferred()
    const releaseWork = deferred()
    const beforePaths: string[] = []
    const h = makeHarness({
      beforeCall: async ({ projectPath }) => { beforePaths.push(projectPath) },
    })
    await h.bridge.start()
    const tool = h.rootTool()
    const maintenance = h.bridge.runMaintenance(async () => {
      workStarted.resolve()
      await releaseWork.promise
      return 'work'
    })
    await workStarted.promise
    const queued = Promise.resolve(tool?.execute?.({ query: 'q', projectPath: '/queued' }, {}))
    await flush()
    expect(beforePaths).toEqual(['/queued'])
    expect(h.upstreamExecuteCalls).toHaveLength(0)
    expect(h.bridge.status().state).toBe('restarting')
    releaseWork.resolve()
    await expect(maintenance).resolves.toBe('work')
    await expect(queued).resolves.toBe('result:2:/queued')
    expect(h.upstreamExecuteCalls).toHaveLength(1)
    await h.bridge.stop()
  })

  it('上游自动重连导致工具表变化时，root 代理不注销但执行会读到新定义', async () => {
    const h = makeHarness()
    await h.bridge.start()
    const rootTool = h.rootTool()
    const key = h.mounts[0]!.key
    const replacement = privateDefinitions(2, async () => 'new-definition')
    h.setDefinitions(key, replacement)
    h.emit('tools/change')

    expect(h.rootTool()).toBe(rootTool)
    expect(h.registerCalls).toHaveLength(1)
    await expect(Promise.resolve(rootTool?.execute?.({ query: 'q', projectPath: '/x' }, {})))
      .resolves.toBe('new-definition')
    await h.bridge.stop()
  })

  it('重连窗口私有视图只回显 root 代理时不污染 definitions、不自递归，恢复后仍正常刷新', async () => {
    const h = makeHarness()
    await h.bridge.start()
    const rootTool = h.rootTool()
    const key = h.mounts[0]!.key
    expect(rootTool).toBeDefined()

    // 重连窗口：私有视图暂时只看得到 root 代理——同对象、保留 execute 引用的克隆、
    // 展开复制 marker 但重新包一层 execute 的克隆，以及剥掉 symbol marker 只留 execute 引用的克隆。
    const cloneSameExecute = { ...rootTool!, execute: rootTool!.execute }
    const cloneWithWrappedExecute = {
      ...rootTool!,
      execute: async (args: unknown, exec: unknown) => rootTool!.execute?.(args, exec),
    }
    const markerStrippedClone = Object.fromEntries(Object.entries(rootTool!)) as ToolDefinitionLike
    expect(Object.getOwnPropertySymbols(markerStrippedClone)).toHaveLength(0)
    h.setDefinitions(key, [rootTool!, cloneSameExecute, cloneWithWrappedExecute, markerStrippedClone])
    h.emit('tools/change')
    await flush()

    expect(h.rootTool()).toBe(rootTool)
    expect(h.rootTools.size).toBe(1)
    expect(h.registerCalls).toHaveLength(1)
    expect(h.bridge.status().state).toBe('ready')
    await expect(Promise.resolve(rootTool?.execute?.({ query: 'q', projectPath: '/x' }, {})))
      .resolves.toBe('result:1:/x')
    expect(h.upstreamExecuteCalls).toHaveLength(1)
    expect(h.upstreamExecuteCalls[0]).toMatchObject({ connection: 1 })

    // 上游工具恢复：同一批里同时回显代理克隆（放最后）和真实上游定义，必须选真实定义。
    const recovered = privateDefinitions(2, async () => 'recovered-upstream')
    h.setDefinitions(key, [...recovered, cloneWithWrappedExecute, markerStrippedClone])
    h.emit('tools/change')
    await flush()
    await expect(Promise.resolve(rootTool?.execute?.({ query: 'q', projectPath: '/x' }, {})))
      .resolves.toBe('recovered-upstream')
    expect(h.registerCalls).toHaveLength(1)
    expect(h.rootTool()).toBe(rootTool)
    await h.bridge.stop()
  })

  it('维护重开时新私有视图混入 root 代理，readDefinitions 仍只取真实上游定义', async () => {
    const h = makeHarness()
    await h.bridge.start()
    const rootTool = h.rootTool()
    const leakedClone = {
      ...rootTool!,
      execute: async (args: unknown, exec: unknown) => rootTool!.execute?.(args, exec),
    }
    h.setNextConnectionDefinitions((_connection, base) => [...base, leakedClone])
    await h.bridge.restart()
    await flush()

    expect(h.mounts).toHaveLength(2)
    expect(h.rootTool()).toBe(rootTool)
    expect(h.rootTools.size).toBe(1)
    expect(h.registerCalls).toHaveLength(1)
    await expect(Promise.resolve(rootTool?.execute?.({ query: 'q', projectPath: '/x' }, {})))
      .resolves.toBe('result:2:/x')
    expect(h.upstreamExecuteCalls.at(-1)).toMatchObject({ connection: 2 })
    await h.bridge.stop()
  })

  it('stop 注销 root 工具并释放上游', async () => {
    const h = makeHarness()
    await h.bridge.start()
    expect(h.rootTools.size).toBe(1)
    await h.bridge.stop()
    expect(h.rootTools.size).toBe(0)
    expect(h.fiberDisposed).toEqual([1])
    expect(h.scopeDisposed).toHaveLength(1)
    expect(h.bridge.status().state).toBe('stopped')
    expect(h.bridge.status().registeredTools).toBe(0)
  })

  it('默认创建临时 neutral cwd，并在 stop 时删除', async () => {
    const h = makeHarness({ useDefaultNeutral: true })
    await h.bridge.start()
    const neutral = h.bridge.status().neutralCwd
    expect(neutral).toBeTruthy()
    expect(existsSync(neutral!)).toBe(true)
    expect(h.mounts[0]?.config.cwd).toBe(neutral)
    await h.bridge.stop()
    expect(existsSync(neutral!)).toBe(false)
    expect(h.bridge.status().neutralCwd).toBeUndefined()
  })

  it('neutral cwd 的祖先已有 CodeGraph 索引时拒绝启动，避免被当成默认项目', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'dsh-codegraph-bridge-ancestor-'))
    try {
      mkdirSync(join(parent, 'child'))
      mkdirSync(join(parent, '.codegraph'))
      writeFileSync(join(parent, '.codegraph', 'codegraph.db'), '')
      const h = makeHarness({ neutralCwd: join(parent, 'child') })
      await expect(h.bridge.start()).rejects.toThrow(/已有 CodeGraph 索引/)
      expect(h.mounts).toHaveLength(0)
      expect(h.rootTools.size).toBe(0)
      expect(h.bridge.status().state).toBe('failed')
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('root 已有同名工具时启动失败但不留下重复注册或半开连接', async () => {
    const h = makeHarness({
      initialRootTools: [{
        name: 'mcp__codegraph__codegraph_explore',
        description: 'existing managed row',
        execute: () => 'managed',
      }],
    })
    await expect(h.bridge.start()).rejects.toThrow(/duplicate tool/)
    expect(h.rootTools.size).toBe(1)
    expect(h.registerCalls).toHaveLength(0)
    expect(h.fiberDisposed).toEqual([1])
    expect(h.scopeDisposed).toHaveLength(1)
    expect(h.bridge.status().state).toBe('failed')
    await h.bridge.stop()
  })

  it('挂载成功后 tools 服务消失：销毁旧上游，重试不产生重叠上游', async () => {
    let h!: ReturnType<typeof makeHarness>
    const sleeps: number[] = []
    h = makeHarness({
      retryDelaysMs: [1],
      onMount: (connection) => {
        if (connection === 1) h.setToolsAvailable(false)
      },
      sleep: async (ms) => {
        sleeps.push(ms)
        h.setToolsAvailable(true)
      },
    })
    await h.bridge.start()
    await flush()
    expect(sleeps).toEqual([1])
    expect(h.mounts).toHaveLength(2)
    expect(h.fiberDisposed).toEqual([1])
    expect(h.scopeDisposed).toEqual([h.mounts[0]?.key])
    expect(h.activeMounts()).toBe(1)
    expect(h.maxActiveMounts()).toBe(1)
    expect(h.bridge.status().state).toBe('ready')
    expect(h.bridge.status().upstreamState).toBe('connected')
    expect(h.rootTools.size).toBe(1)
    expect(h.mounts[0]?.key).not.toBe(h.mounts[1]?.key)
    await expect(Promise.resolve(h.rootTool()?.execute?.({ query: 'q', projectPath: '/x' }, {})))
      .resolves.toBe('result:2:/x')
    await h.bridge.stop()
    expect(h.activeMounts()).toBe(0)
  })

  it('root scope 存在同名旧工具时先等它卸载，再注册同名代理', async () => {
    const oldName = 'mcp__codegraph__codegraph_explore'
    const h = makeHarness({
      initialRootTools: [{ name: oldName, description: 'old managed row', execute: () => 'old' }],
      conflictWaitMs: 1000,
    })
    setTimeout(() => { h.rootTools.delete(oldName) }, 30)
    await h.bridge.start()
    expect(h.rootTool()).toBeDefined()
    expect(h.registerCalls).toHaveLength(1)
    expect(await h.rootTool()?.execute?.({ query: 'q', projectPath: '/x' }, {})).toBe('result:1:/x')
    await h.bridge.stop()
  })
})

describe('bridge 上游 instructions 复制', () => {
  it('复制 mcp:codegraph 到 root 同名 section，随 tools/change 刷新，stop 注销', async () => {
    const h = makeHarness({ instructions: 'Use codegraph_explore. {{language}} first' })
    await h.bridge.start()

    expect(h.bridge.status().state).toBe('ready')
    expect(h.rootSectionCalls).toHaveLength(1)
    expect(h.rootOrderCalls).toContain('MCP_SERVERS')
    expect(h.assembleCalls[0]?.scope).toBe(h.mounts[0]?.key)
    const section = h.rootPromptSections.get('mcp:codegraph')
    expect(section?.order).toBe(400)
    expect(section?.interpolate).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(section, 'maxChars')).toBe(false)
    const text = section?.text as (() => string) | undefined
    // 上游文本原样保留（不插值 {{language}}），首尾空白被 trim。
    expect(text?.()).toBe('Use codegraph_explore. {{language}} first')

    h.setInstructions('Updated instructions after reconnect.')
    h.emit('tools/change')
    await flush()
    expect(text?.()).toBe('Updated instructions after reconnect.')
    expect(h.rootSectionCalls).toHaveLength(1)
    expect(h.registerCalls).toHaveLength(1)
    expect(h.rootTool()).toBeDefined()

    await h.bridge.stop()
    expect(h.rootPromptSections.has('mcp:codegraph')).toBe(false)
    expect(h.bridge.status().state).toBe('stopped')
  })

  it('维护重启后重新读取上游 instructions 并更新同一个 root section', async () => {
    const h = makeHarness({ instructions: 'before maintenance' })
    await h.bridge.start()
    const section = h.rootPromptSections.get('mcp:codegraph')
    const text = section?.text as () => string
    expect(text()).toBe('before maintenance')

    h.setInstructions('after maintenance')
    await h.bridge.restart()

    expect(h.rootPromptSections.get('mcp:codegraph')).toBe(section)
    expect(text()).toBe('after maintenance')
    expect(h.rootSectionCalls).toHaveLength(1)
    expect(h.registerCalls).toHaveLength(1)
    expect(h.bridge.status().state).toBe('ready')
    await h.bridge.stop()
  })

  it('tools/change 先触发、后赋值新 instructions：延迟宏任务刷新后 root section 更新', async () => {
    const h = makeHarness({ instructions: 'old instructions' })
    await h.bridge.start()
    const section = h.rootPromptSections.get('mcp:codegraph')
    const text = section?.text as () => string
    expect(text()).toBe('old instructions')

    // 真实 mcp-client 顺序：syncTools 同步触发 tools/change 时仍是旧值，sync 完成后才写新值。
    h.emit('tools/change')
    expect(text()).toBe('old instructions')
    h.setInstructions('new instructions')
    await nextMacrotask()
    await flush()

    expect(text()).toBe('new instructions')
    expect(h.rootPromptSections.get('mcp:codegraph')).toBe(section)
    expect(h.rootSectionCalls).toHaveLength(1)
    await h.bridge.stop()
  })

  it('重连窗口读到空 instructions 或 assemble 失败时保留上次非空文本', async () => {
    const h = makeHarness({ instructions: 'previous instructions' })
    await h.bridge.start()
    const section = h.rootPromptSections.get('mcp:codegraph')
    const text = section?.text as () => string
    expect(text()).toBe('previous instructions')

    h.setInstructions('')
    h.emit('tools/change')
    await flush()
    expect(text()).toBe('previous instructions')
    await nextMacrotask()
    await flush()
    expect(text()).toBe('previous instructions')

    h.setInstructions(new Error('assemble exploded'))
    h.emit('tools/change')
    await nextMacrotask()
    await flush()
    expect(text()).toBe('previous instructions')
    expect(h.rootPromptSections.get('mcp:codegraph')).toBe(section)
    await h.bridge.stop()
  })

  it('stop 清理延迟刷新 timer，不再为已停止连接 assemble', async () => {
    const h = makeHarness({ instructions: 'old instructions' })
    await h.bridge.start()
    h.emit('tools/change')
    await h.bridge.stop()
    const assembleCallsAfterStop = h.assembleCalls.length

    h.setInstructions('new instructions')
    await nextMacrotask()
    await flush()
    expect(h.assembleCalls).toHaveLength(assembleCallsAfterStop)
    expect(h.rootPromptSections.size).toBe(0)
    expect(h.bridge.status().state).toBe('stopped')
  })

  it('维护替换连接时清理旧连接的延迟刷新 timer，不额外读取已替换连接', async () => {
    const h = makeHarness({ instructions: 'connection 1 instructions' })
    await h.bridge.start()
    const section = h.rootPromptSections.get('mcp:codegraph')
    const text = section?.text as () => string

    h.emit('tools/change')
    h.setInstructions('connection 2 instructions')
    await h.bridge.restart()
    const assembleCallsAfterRestart = h.assembleCalls.length
    await nextMacrotask()
    await flush()

    expect(text()).toBe('connection 2 instructions')
    expect(h.assembleCalls).toHaveLength(assembleCallsAfterRestart)
    expect(h.rootPromptSections.get('mcp:codegraph')).toBe(section)
    await h.bridge.stop()
  })

  it('instructions 读取失败只 warn，不阻塞 root 工具挂载', async () => {
    const h = makeHarness({ instructions: new Error('assemble exploded') })
    await h.bridge.start()

    expect(h.bridge.status().state).toBe('ready')
    expect(h.rootTools.size).toBe(1)
    expect(h.rootPromptSections.size).toBe(0)
    expect(h.warnings.some((message) => message.includes('读取 bridge MCP 服务器说明失败'))).toBe(true)
    await h.bridge.stop()
  })

  it('root systemPrompt 不可用或没有 MCP_SERVERS 顺序时只 warn 一次', async () => {
    for (const rootPromptMode of ['missing', 'no-order'] as const) {
      const h = makeHarness({ instructions: 'instructions text', rootPromptMode })
      await h.bridge.start()
      expect(h.bridge.status().state).toBe('ready')
      expect(h.rootTools.size).toBe(1)
      expect(h.rootPromptSections.size).toBe(0)

      h.emit('tools/change')
      await flush()
      h.emit('tools/change')
      await flush()
      const warnings = h.warnings.filter((message) => message.includes('bridge MCP 服务器说明'))
      expect(warnings).toHaveLength(1)
      await h.bridge.stop()
    }
  })

  it('root section 注册抛错只 warn，不阻塞启动', async () => {
    const h = makeHarness({ instructions: 'instructions text', rootPromptMode: 'throws' })
    await h.bridge.start()
    expect(h.bridge.status().state).toBe('ready')
    expect(h.rootPromptSections.size).toBe(0)
    expect(h.warnings.some((message) => message.includes('注入 bridge MCP 服务器说明失败'))).toBe(true)
    await h.bridge.stop()
  })

  it('启动失败耗尽重试时清掉已注册的 root instructions section', async () => {
    const h = makeHarness({
      instructions: 'instructions on failed connection',
      retryDelaysMs: [],
      initialRootTools: [{
        name: 'mcp__codegraph__codegraph_explore',
        description: 'existing managed row',
        execute: () => 'managed',
      }],
    })
    await expect(h.bridge.start()).rejects.toThrow(/duplicate tool/)
    expect(h.rootPromptSections.has('mcp:codegraph')).toBe(false)
    expect(h.fiberDisposed).toEqual([1])
    expect(h.scopeDisposed).toHaveLength(1)
    await h.bridge.stop()
  })
})

describe('bridge 启动与维护重开的有界重试', () => {
  it('启动失败按注入延迟重试，成功后 ready 且只注册一次 root 工具', async () => {
    const sleeps: number[] = []
    const h = makeHarness({
      retryDelaysMs: [5, 10, 20],
      sleep: async (ms) => { sleeps.push(ms) },
    })
    h.failNextClientLoads(2)
    await h.bridge.start()

    expect(sleeps).toEqual([5, 10])
    expect(h.bridge.status().state).toBe('ready')
    expect(h.bridge.status().registeredTools).toBe(1)
    expect(h.registerCalls).toHaveLength(1)
    expect(h.mounts).toHaveLength(1)
    expect(h.warnings.filter((message) => message.includes('次尝试'))).toHaveLength(2)
    await h.bridge.stop()
  })

  it('注入 sleep 拒绝按启动失败处理，不会误判为 stop 取消停在 starting', async () => {
    const h = makeHarness({
      retryDelaysMs: [5, 10],
      sleep: async () => { throw new Error('sleep exploded') },
    })
    h.failNextClientLoads(1)
    await expect(h.bridge.start()).rejects.toThrow(/sleep exploded/)
    expect(h.bridge.status().state).toBe('failed')
    expect(h.bridge.status().error).toContain('sleep exploded')
    expect(h.bridge.status().error).toContain('已尝试 1 次')
    expect(h.bridge.status().registeredTools).toBe(0)
    await h.bridge.stop()
    expect(h.bridge.status().state).toBe('stopped')
  })

  it('默认延迟为 1s/2s/4s、最多 4 次尝试；耗尽后 failed 且不留半开连接/section', async () => {
    const sleeps: number[] = []
    const h = makeHarness({
      instructions: 'instructions on failed connection',
      retryDelaysMs: 'default',
      sleep: async (ms) => { sleeps.push(ms) },
      initialRootTools: [{
        name: 'mcp__codegraph__codegraph_explore',
        description: 'existing managed row',
        execute: () => 'managed',
      }],
    })
    await expect(h.bridge.start()).rejects.toThrow(/已尝试 4 次/)

    expect(sleeps).toEqual([1000, 2000, 4000])
    expect(h.mounts).toHaveLength(4)
    expect(h.fiberDisposed).toEqual([1, 2, 3, 4])
    expect(h.scopeDisposed).toHaveLength(4)
    expect(h.registerCalls).toHaveLength(0)
    expect(h.rootTools.size).toBe(1)
    expect(h.rootPromptSections.has('mcp:codegraph')).toBe(false)
    const status = h.bridge.status()
    expect(status.state).toBe('failed')
    expect(status.registeredTools).toBe(0)
    expect(status.error).toContain('已尝试 4 次')
    expect(status.error).toContain('duplicate tool')
    await h.bridge.stop()
    expect(h.rootPromptSections.size).toBe(0)
  })

  it('stop 取消正在等待的重试，不推进后续尝试', async () => {
    const sleepStarted = deferred()
    let sleepCalls = 0
    const h = makeHarness({
      retryDelaysMs: 'default',
      sleep: () => {
        sleepCalls += 1
        sleepStarted.resolve()
        return new Promise<void>(() => {})
      },
    })
    h.failNextClientLoads(4)
    const startResult = h.bridge.start().then(() => undefined, (error: unknown) => error)
    await sleepStarted.promise
    const stopPromise = h.bridge.stop()
    const error = await startResult
    expect(String(error)).toMatch(/cancel/i)
    await stopPromise

    expect(sleepCalls).toBe(1)
    expect(h.bridge.status().state).toBe('stopped')
    expect(h.bridge.status().registeredTools).toBe(0)
    expect(h.rootTools.size).toBe(0)
    expect(h.mounts).toHaveLength(0)
    expect(h.rootPromptSections.size).toBe(0)
  })

  it('stop 取消重试等待时一并清理已注册的 instructions section、半开连接与临时 neutral cwd', async () => {
    const sleepStarted = deferred()
    const h = makeHarness({
      useDefaultNeutral: true,
      instructions: 'instructions on cancelled attempt',
      retryDelaysMs: 'default',
      sleep: () => {
        sleepStarted.resolve()
        return new Promise<void>(() => {})
      },
      initialRootTools: [{
        name: 'mcp__codegraph__codegraph_explore',
        description: 'existing managed row',
        execute: () => 'managed',
      }],
    })
    const startResult = h.bridge.start().then(() => undefined, (error: unknown) => error)
    await sleepStarted.promise
    const neutral = h.bridge.status().neutralCwd
    expect(neutral).toBeTruthy()
    expect(h.rootPromptSections.has('mcp:codegraph')).toBe(true)

    const stopPromise = h.bridge.stop()
    const error = await startResult
    expect(String(error)).toMatch(/cancel/i)
    await stopPromise

    expect(h.rootPromptSections.has('mcp:codegraph')).toBe(false)
    expect(h.rootTools.size).toBe(1)
    expect(h.fiberDisposed).toEqual([1])
    expect(h.scopeDisposed).toHaveLength(1)
    expect(existsSync(neutral!)).toBe(false)
    expect(h.bridge.status().state).toBe('stopped')
    expect(h.bridge.status().registeredTools).toBe(0)
  })

  it('维护窗口重开上游失败时重试恢复，期间 root 工具保持注册并刷新 instructions', async () => {
    const sleeps: number[] = []
    const h = makeHarness({
      instructions: 'before maintenance',
      retryDelaysMs: [1, 2, 3],
      sleep: async (ms) => { sleeps.push(ms) },
    })
    await h.bridge.start()
    const rootTool = h.rootTool()
    const section = h.rootPromptSections.get('mcp:codegraph')
    const text = section?.text as () => string

    h.failNextClientLoads(2)
    h.setInstructions('after retried maintenance')
    const result = await h.bridge.runMaintenance(async () => {
      expect(h.rootTool()).toBe(rootTool)
      return 'work-done'
    })

    expect(result).toBe('work-done')
    expect(sleeps).toEqual([1, 2])
    expect(h.fiberDisposed).toEqual([1])
    expect(h.rootTool()).toBe(rootTool)
    expect(h.registerCalls).toHaveLength(1)
    expect(h.rootPromptSections.get('mcp:codegraph')).toBe(section)
    expect(text()).toBe('after retried maintenance')
    expect(h.bridge.status().state).toBe('ready')
    await h.bridge.stop()
  })

  it('维护重开耗尽重试后：写结果保留、state failed + error/recoveryError，root 工具保持注册但无半开连接', async () => {
    const sleeps: number[] = []
    const h = makeHarness({
      retryDelaysMs: [1, 2, 3],
      sleep: async (ms) => { sleeps.push(ms) },
    })
    await h.bridge.start()
    const rootTool = h.rootTool()
    h.failNextClientLoads(4)
    await expect(h.bridge.runMaintenance(async () => 'work-ok')).resolves.toBe('work-ok')

    expect(sleeps).toEqual([1, 2, 3])
    const status = h.bridge.status()
    expect(status.state).toBe('failed')
    expect(status.error).toContain('已尝试 4 次')
    expect(status.error).toContain('client load failed')
    expect(status.recoveryError).toBe(status.error)
    expect(status.maintenanceBlocked).toBeUndefined()
    expect(status.tools).toEqual([])
    expect(h.rootTool()).toBe(rootTool)
    expect(h.rootTools.size).toBe(1)
    expect(h.registerCalls).toHaveLength(1)
    await h.bridge.stop()
    expect(h.rootTools.size).toBe(0)
  })

  it('维护 work 失败且重开也失败时优先抛 work 错误，同时把 reopen 错误留在 error/recoveryError', async () => {
    const sleeps: number[] = []
    const h = makeHarness({
      retryDelaysMs: [1, 2],
      sleep: async (ms) => { sleeps.push(ms) },
    })
    await h.bridge.start()
    h.failNextClientLoads(3)
    await expect(h.bridge.runMaintenance(async () => { throw new Error('work exploded') }))
      .rejects.toThrow(/work exploded/)

    expect(sleeps).toEqual([1, 2])
    expect(h.bridge.status().state).toBe('failed')
    expect(h.bridge.status().error).toContain('已尝试 3 次')
    expect(h.bridge.status().error).toContain('client load failed')
    expect(h.bridge.status().recoveryError).toBe(h.bridge.status().error)
    expect(h.bridge.status().maintenanceBlocked).toBeUndefined()
    await h.bridge.stop()
  })

  it('维护 work 失败但重开成功：抛 work 错误、state 回到 ready 且清除 error/recoveryError', async () => {
    const h = makeHarness()
    await h.bridge.start()
    await expect(h.bridge.runMaintenance(async () => { throw new Error('work exploded') }))
      .rejects.toThrow(/work exploded/)
    const status = h.bridge.status()
    expect(status.state).toBe('ready')
    expect(status.error).toBeUndefined()
    expect(status.recoveryError).toBeUndefined()
    expect(status.upstreamState).toBe('connected')
    const tool = h.rootTool()
    await expect(Promise.resolve(tool?.execute?.({ query: 'q', projectPath: '/x' }, {}))).resolves.toMatch(/^result:/)
    await h.bridge.stop()
  })
  it('stop 取消维护重开的重试等待，随后清理 root 工具与 instructions section', async () => {
    const sleepStarted = deferred()
    let sleepCalls = 0
    const h = makeHarness({
      instructions: 'instructions before cancelled maintenance',
      retryDelaysMs: 'default',
      sleep: () => {
        sleepCalls += 1
        sleepStarted.resolve()
        return new Promise<void>(() => {})
      },
    })
    await h.bridge.start()
    expect(h.rootPromptSections.has('mcp:codegraph')).toBe(true)
    h.failNextClientLoads(4)
    const maintenance = h.bridge.runMaintenance(async () => 'work-ok')
      .then(() => undefined, (error: unknown) => error)
    await sleepStarted.promise
    const stopPromise = h.bridge.stop()
    const error = await maintenance
    expect(String(error)).toMatch(/cancel/i)
    await stopPromise

    expect(sleepCalls).toBe(1)
    expect(h.bridge.status().state).toBe('stopped')
    expect(h.rootTools.size).toBe(0)
    expect(h.rootPromptSections.size).toBe(0)
    expect(h.bridge.status().registeredTools).toBe(0)
  })
})
describe('官方 McpClientHost 状态映射、重连耗尽与关闭确认', () => {
  it('toolCallTimeoutMs：显式正值透传，超过上限 clamp，0/负/NaN 回退 600000', async () => {
    const cases: Array<[number | undefined, number]> = [
      [120_000, 120_000],
      [5_000_000_000, MAX_TOOL_CALL_TIMEOUT_MS],
      [0, DEFAULT_TOOL_CALL_TIMEOUT_MS],
      [-5, DEFAULT_TOOL_CALL_TIMEOUT_MS],
      [Number.NaN, DEFAULT_TOOL_CALL_TIMEOUT_MS],
      [undefined, DEFAULT_TOOL_CALL_TIMEOUT_MS],
    ]
    for (const [configured, expected] of cases) {
      const h = makeHarness(configured === undefined ? {} : { toolCallTimeoutMs: configured })
      await h.bridge.start()
      expect(h.mounts[0]?.config.toolCallTimeoutMs, String(configured)).toBe(expected)
      await h.bridge.stop()
    }
  })

  it('额外 env 合并且保留 catch-up gate 0 / 禁用 daemon', async () => {
    const h = makeHarness({ env: { CODEGRAPH_CATCHUP_GATE_TIMEOUT_MS: '0', EXTRA: '1' } })
    await h.bridge.start()
    expect(h.mounts[0]?.config.env).toMatchObject({
      CODEGRAPH_NO_DAEMON: '1',
      CODEGRAPH_CATCHUP_GATE_TIMEOUT_MS: '0',
      EXTRA: '1',
    })
    await h.bridge.stop()
  })

  it('官方 reconnecting/connecting → restarting；connected → ready（刷新新定义）；期间代理不调用旧定义', async () => {
    const h = makeHarness()
    await h.bridge.start()
    const rootTool = h.rootTool()
    const key = h.mounts[0]!.key
    const before = h.stateChangeCount()

    h.emitStatus(1, {
      state: 'reconnecting',
      attempt: 1,
      maxAttempts: 10,
      nextRetryAtMs: Date.now() + 500,
      lastError: 'connection closed',
    })
    let status = h.bridge.status()
    expect(status.state).toBe('restarting')
    expect(status.upstreamState).toBe('reconnecting')
    expect(status.error).toContain('connection closed')
    expect(status.maintenanceBlocked).toBeUndefined()
    expect(h.stateChangeCount()).toBeGreaterThan(before)
    await expect(Promise.resolve(rootTool?.execute?.({ query: 'q', projectPath: '/x' }, {})))
      .rejects.toThrow(/not ready|暂不可用/)
    expect(h.upstreamExecuteCalls).toHaveLength(0)

    h.emitStatus(1, { state: 'connecting', attempt: 1 })
    status = h.bridge.status()
    expect(status.state).toBe('restarting')
    expect(status.upstreamState).toBe('connecting')

    const replacement = privateDefinitions(2, async () => 'reconnected-definition')
    h.setDefinitions(key, replacement)
    h.emitStatus(1, { state: 'connected', toolCount: replacement.length, connectedAt: 12_345 })
    status = h.bridge.status()
    expect(status.state).toBe('ready')
    expect(status.upstreamState).toBe('connected')
    expect(status.error).toBeUndefined()
    expect(status.startedAt).toBe(12_345)
    expect(h.rootTool()).toBe(rootTool)
    expect(h.registerCalls).toHaveLength(1)
    await expect(Promise.resolve(rootTool?.execute?.({ query: 'q', projectPath: '/x' }, {})))
      .resolves.toBe('reconnected-definition')
    expect(h.upstreamExecuteCalls).toHaveLength(0)
    await h.bridge.stop()
  })

  it('gave-up：failed + maintenanceBlocked + 清空 tools，调用快速失败，start() 确认关闭旧句柄后恢复', async () => {
    const h = makeHarness()
    await h.bridge.start()
    const rootTool = h.rootTool()
    const oldCount = h.upstreamExecuteCalls.length
    h.emitStatus(1, { state: 'failed', reason: 'gave-up', lastError: 'server died' })
    const failed = h.bridge.status()
    expect(failed.state).toBe('failed')
    expect(failed.upstreamState).toBe('failed')
    expect(failed.maintenanceBlocked).toBe(true)
    expect(failed.tools).toEqual([])
    expect(failed.error).toContain('重连耗尽')
    expect(failed.error).toContain('server died')
    expect(failed.recoveryError).toContain('重连耗尽')
    expect(failed.registeredTools).toBe(1)
    expect(h.rootTool()).toBe(rootTool)
    await expect(Promise.resolve(rootTool?.execute?.({ query: 'q', projectPath: '/x' }, {})))
      .rejects.toThrow(/重连耗尽|restart\/start|暂不可用/)
    expect(h.upstreamExecuteCalls).toHaveLength(oldCount)

    await h.bridge.start()
    const ready = h.bridge.status()
    expect(ready.state).toBe('ready')
    expect(ready.upstreamState).toBe('connected')
    expect(ready.maintenanceBlocked).toBeUndefined()
    expect(ready.error).toBeUndefined()
    expect(ready.recoveryError).toBeUndefined()
    expect(h.fiberDisposed).toEqual([1])
    expect(h.scopeDisposed).toHaveLength(1)
    expect(h.mounts).toHaveLength(2)
    expect(h.mounts[0]?.key).not.toBe(h.mounts[1]?.key)
    expect(h.scopeDisposed).toEqual([h.mounts[0]?.key])
    expect(h.rootTool()).toBe(rootTool)
    expect(h.registerCalls).toHaveLength(1)
    await expect(Promise.resolve(rootTool?.execute?.({ query: 'q', projectPath: '/x' }, {})))
      .resolves.toBe('result:2:/x')
    expect(h.upstreamExecuteCalls.at(-1)).toMatchObject({ connection: 2 })
    await h.bridge.stop()
  })

  it('永久 failed（gave-up）在 beforeCall 前快速失败，不触发自动写入；start 恢复后正常执行', async () => {
    const beforePaths: string[] = []
    const h = makeHarness({
      beforeCall: async ({ projectPath }) => { beforePaths.push(projectPath) },
    })
    await h.bridge.start()
    const rootTool = h.rootTool()
    h.emitStatus(1, { state: 'failed', reason: 'gave-up', lastError: 'server died' })
    await expect(Promise.resolve(rootTool?.execute?.({ query: 'q', projectPath: '/blocked' }, {})))
      .rejects.toThrow(/重连耗尽|暂不可用/)
    expect(beforePaths).toEqual([])
    expect(h.projectPaths).toEqual([])
    expect(h.upstreamExecuteCalls).toHaveLength(0)
    expect(h.rootTool()).toBe(rootTool)

    await h.bridge.start()
    await expect(Promise.resolve(rootTool?.execute?.({ query: 'q', projectPath: '/after' }, {})))
      .resolves.toBe('result:2:/after')
    expect(beforePaths).toEqual(['/after'])
    expect(h.projectPaths).toEqual(['/after'])
    await h.bridge.stop()
  })

  it('restart() 可从 gave-up 恢复：确认关闭旧句柄后重开，root 代理不变', async () => {
    const h = makeHarness()
    await h.bridge.start()
    const rootTool = h.rootTool()
    h.emitStatus(1, { state: 'failed', reason: 'gave-up', lastError: 'server died' })
    await h.bridge.restart()
    expect(h.bridge.status().state).toBe('ready')
    expect(h.bridge.status().upstreamState).toBe('connected')
    expect(h.mounts).toHaveLength(2)
    expect(h.fiberDisposed).toEqual([1])
    expect(h.rootTool()).toBe(rootTool)
    expect(h.registerCalls).toHaveLength(1)
    await expect(Promise.resolve(rootTool?.execute?.({ query: 'q', projectPath: '/x' }, {})))
      .resolves.toBe('result:2:/x')
    await h.bridge.stop()
  })

  it('显式 restart 重开失败必须 reject（ready 与 gave-up 分支），不能沿用 runMaintenance 的宽容语义', async () => {
    const h = makeHarness()
    await h.bridge.start()
    const rootTool = h.rootTool()

    h.failNextClientLoads(1)
    await expect(h.bridge.restart()).rejects.toThrow(/client load failed/)
    let status = h.bridge.status()
    expect(status.state).toBe('failed')
    expect(status.error).toMatch(/client load failed/)
    expect(status.recoveryError).toBe(status.error)
    expect(status.maintenanceBlocked).toBeUndefined()
    expect(status.tools).toEqual([])
    expect(h.rootTool()).toBe(rootTool)
    expect(h.registerCalls).toHaveLength(1)

    await h.bridge.start()
    expect(h.bridge.status().state).toBe('ready')
    h.emitStatus(2, { state: 'failed', reason: 'gave-up', lastError: 'gone again' })
    h.failNextClientLoads(1)
    await expect(h.bridge.restart()).rejects.toThrow(/client load failed/)
    status = h.bridge.status()
    expect(status.state).toBe('failed')
    expect(status.error).toMatch(/client load failed/)
    expect(status.recoveryError).toBe(status.error)
    expect(status.maintenanceBlocked).toBeUndefined()
    expect(h.rootTool()).toBe(rootTool)
    await expect(Promise.resolve(rootTool?.execute?.({ query: 'q', projectPath: '/x' }, {})))
      .rejects.toThrow(/暂不可用|重连耗尽/)

    await h.bridge.start()
    await expect(Promise.resolve(rootTool?.execute?.({ query: 'q', projectPath: '/x' }, {})))
      .resolves.toBe('result:3:/x')
    await h.bridge.stop()
  })

  it('reconnect-disabled 映射为 failed 并可 start 恢复', async () => {
    const h = makeHarness()
    await h.bridge.start()
    h.emitStatus(1, { state: 'failed', reason: 'reconnect-disabled', lastError: 'connection lost' })
    expect(h.bridge.status().state).toBe('failed')
    expect(h.bridge.status().maintenanceBlocked).toBe(true)
    expect(h.bridge.status().error).toContain('reconnect-disabled')
    expect(h.bridge.status().error).toContain('connection lost')
    await h.bridge.start()
    expect(h.bridge.status().state).toBe('ready')
    expect(h.mounts).toHaveLength(2)
    await h.bridge.stop()
  })

  it('官方 unclosed-generation：进入粘性阻断，不替换/不重写，scope 保留', async () => {
    const h = makeHarness()
    await h.bridge.start()
    h.setDisposeResult(1, { closeConfirmed: false, cleanupError: 'cleanup stuck' })
    h.emitStatus(1, { state: 'failed', reason: 'unclosed-generation', lastError: 'cleanup stalled' })
    const status = h.bridge.status()
    expect(status.state).toBe('failed')
    expect(status.maintenanceBlocked).toBe(true)
    expect(status.error).toContain('unclosed-generation')
    expect(status.error).toContain('重载插件')
    await expect(h.bridge.start()).rejects.toThrow(/已阻断|关闭未确认/)
    expect(h.mounts).toHaveLength(1)
    await expect(h.bridge.runMaintenance(async () => 'never')).rejects.toThrow(/已阻断|关闭未确认/)
    await h.bridge.stop()
    expect(h.bridge.status().state).toBe('failed')
    expect(h.bridge.status().maintenanceBlocked).toBe(true)
    expect(h.scopeDisposed).toHaveLength(0)
    expect(h.rootTools.size).toBe(0)
    expect(h.rootPromptSections.size).toBe(0)
  })
})

describe('未确认关闭、清理失败与竞态', () => {
  it('stop 时 !closeConfirmed：state failed + maintenanceBlocked，保留 scope/neutral，阻止后续 start 与写入', async () => {
    const h = makeHarness({ useDefaultNeutral: true, instructions: 'instructions before stop' })
    await h.bridge.start()
    const neutral = h.bridge.status().neutralCwd
    h.setDisposeResult(1, { closeConfirmed: false, cleanupError: 'transport hung' })
    await h.bridge.stop()
    const status = h.bridge.status()
    expect(status.state).toBe('failed')
    expect(status.maintenanceBlocked).toBe(true)
    expect(status.error).toContain('关闭未确认')
    expect(status.error).toContain('transport closure unconfirmed')
    expect(status.error).toContain('transport hung')
    expect(status.recoveryError).toContain('transport hung')
    expect(status.registeredTools).toBe(0)
    expect(status.startedAt).toBeUndefined()
    expect(h.rootTools.size).toBe(0)
    expect(h.rootPromptSections.size).toBe(0)
    expect(h.scopeDisposed).toHaveLength(0)
    expect(existsSync(neutral!)).toBe(true)
    await expect(h.bridge.start()).rejects.toThrow(/已阻断|关闭未确认/)
    expect(h.mounts).toHaveLength(1)
    await expect(h.bridge.runMaintenance(async () => 'never')).rejects.toThrow(/已阻断|关闭未确认/)
    await h.bridge.stop()
    expect(h.bridge.status().state).toBe('failed')
    expect(h.scopeDisposed).toHaveLength(0)
  })

  it('stop 时 closeConfirmed=true 但 cleanupError：同样粘性阻断且不释放 scope', async () => {
    const h = makeHarness()
    await h.bridge.start()
    h.setDisposeResult(1, { closeConfirmed: true, cleanupError: 'scope cleanup timeout' })
    await h.bridge.stop()
    expect(h.bridge.status().state).toBe('failed')
    expect(h.bridge.status().maintenanceBlocked).toBe(true)
    expect(h.bridge.status().error).toContain('cleanup failed: scope cleanup timeout')
    expect(h.scopeDisposed).toHaveLength(0)
    await expect(h.bridge.restart()).rejects.toThrow(/已阻断|关闭未确认/)
    expect(h.mounts).toHaveLength(1)
  })

  it('运行中 dispose 返回 undefined：按关闭未确认处理，stop 后 failed + maintenanceBlocked 并保留 scope', async () => {
    const h = makeHarness()
    await h.bridge.start()
    h.setDisposeResult(1, undefined)
    await h.bridge.stop()
    const status = h.bridge.status()
    expect(status.state).toBe('failed')
    expect(status.maintenanceBlocked).toBe(true)
    expect(status.error).toContain('关闭未确认')
    expect(status.error).toContain('dispose returned no close result after activation')
    expect(status.recoveryError).toContain('dispose returned no close result after activation')
    expect(h.scopeDisposed).toHaveLength(0)
    expect(h.rootTools.size).toBe(0)
    await expect(h.bridge.start()).rejects.toThrow(/已阻断|关闭未确认/)
    expect(h.mounts).toHaveLength(1)
  })

  it('维护开始时旧连接关闭未确认：拒绝且不执行 work，阻断后续写入/替换', async () => {
    const h = makeHarness()
    await h.bridge.start()
    const rootTool = h.rootTool()
    h.setDisposeResult(1, { closeConfirmed: false })
    let workCalls = 0
    await expect(h.bridge.runMaintenance(async () => { workCalls += 1; return 'nope' }))
      .rejects.toThrow(/关闭未确认/)
    expect(workCalls).toBe(0)
    const status = h.bridge.status()
    expect(status.state).toBe('failed')
    expect(status.maintenanceBlocked).toBe(true)
    expect(status.recoveryError).toBeDefined()
    expect(h.rootTool()).toBe(rootTool)
    expect(h.scopeDisposed).toHaveLength(0)
    await expect(h.bridge.start()).rejects.toThrow(/已阻断|关闭未确认/)
    expect(h.mounts).toHaveLength(1)
    await h.bridge.stop()
    expect(h.bridge.status().state).toBe('failed')
  })

  it('启动重试失败路径上的未确认关闭：立即粘性阻断、不再重试', async () => {
    const sleeps: number[] = []
    const h = makeHarness({
      retryDelaysMs: [5, 10],
      sleep: async (ms) => { sleeps.push(ms) },
    })
    h.failNextActivations(1, { closeConfirmed: false, cleanupError: 'dispose failed' })
    await expect(h.bridge.start()).rejects.toThrow(/关闭未确认/)
    expect(sleeps).toEqual([])
    expect(h.mounts).toHaveLength(1)
    expect(h.fiberDisposed).toEqual([1])
    expect(h.scopeDisposed).toHaveLength(0)
    const status = h.bridge.status()
    expect(status.state).toBe('failed')
    expect(status.maintenanceBlocked).toBe(true)
    expect(status.error).toContain('dispose failed')
    expect(status.error).toContain('已尝试 1 次')
    expect(status.recoveryError).toContain('dispose failed')
    expect(h.rootTools.size).toBe(0)
    await expect(h.bridge.start()).rejects.toThrow(/已阻断|关闭未确认/)
    expect(h.mounts).toHaveLength(1)
    await h.bridge.stop()
    expect(h.bridge.status().state).toBe('failed')
    expect(h.scopeDisposed).toHaveLength(0)
  })

  it('维护重开的重试失败路径上的未确认关闭：保留 work 结果，state failed + recoveryError，保持粘性', async () => {
    const sleeps: number[] = []
    const h = makeHarness({
      retryDelaysMs: [1, 2, 3],
      sleep: async (ms) => { sleeps.push(ms) },
    })
    await h.bridge.start()
    const rootTool = h.rootTool()
    h.failNextActivations(1, { closeConfirmed: false, cleanupError: 'reopen dispose failed' })
    await expect(h.bridge.runMaintenance(async () => 'work-done')).resolves.toBe('work-done')
    expect(sleeps).toEqual([])
    expect(h.mounts).toHaveLength(2)
    expect(h.scopeDisposed).toHaveLength(1)
    const status = h.bridge.status()
    expect(status.state).toBe('failed')
    expect(status.maintenanceBlocked).toBe(true)
    expect(status.error).toContain('已尝试 1 次')
    expect(status.error).toContain('reopen dispose failed')
    expect(status.recoveryError).toBe(status.error)
    expect(h.rootTool()).toBe(rootTool)
    await expect(Promise.resolve(rootTool?.execute?.({ query: 'q', projectPath: '/x' }, {})))
      .rejects.toThrow(/已阻断|关闭未确认/)
    await expect(h.bridge.start()).rejects.toThrow(/已阻断|关闭未确认/)
    expect(h.mounts).toHaveLength(2)
    await h.bridge.stop()
    expect(h.bridge.status().state).toBe('failed')
    expect(h.scopeDisposed).toHaveLength(1)
  })

  it('维护重开干净失败后 start() 可恢复并清除 recoveryError', async () => {
    const h = makeHarness({ retryDelaysMs: [1], sleep: async () => {} })
    await h.bridge.start()
    h.failNextClientLoads(2)
    await expect(h.bridge.runMaintenance(async () => 'work-ok')).resolves.toBe('work-ok')
    expect(h.bridge.status().state).toBe('failed')
    expect(h.bridge.status().recoveryError).toContain('client load failed')
    await h.bridge.start()
    expect(h.bridge.status().state).toBe('ready')
    expect(h.bridge.status().recoveryError).toBeUndefined()
    expect(h.bridge.status().error).toBeUndefined()
    expect(h.mounts).toHaveLength(2)
    await h.bridge.stop()
  })
})

describe('调用取消、afterAcquire 与 gate 清理', () => {
  it('beforeCall/afterAcquire 收到同一 signal 与调用参数，afterAcquire 在 acquireCall 之后执行', async () => {
    const order: string[] = []
    const seen: Array<{ phase: string; signal?: AbortSignal; name: string; projectPath: string; args: Record<string, unknown> }> = []
    const holdWork = deferred()
    const h = makeHarness({
      onProjectPath: () => { order.push('onProjectPath') },
      beforeCall: async (call) => {
        order.push('beforeCall')
        seen.push({ phase: 'beforeCall', ...call })
      },
      afterAcquire: async (call) => {
        order.push('afterAcquire')
        seen.push({ phase: 'afterAcquire', ...call })
      },
      execute: async () => {
        order.push('upstream')
        return 'ok'
      },
    })
    await h.bridge.start()
    const tool = h.rootTool()
    const controller = new AbortController()
    await expect(Promise.resolve(tool?.execute?.({ query: 'q', projectPath: '/x' }, { signal: controller.signal })))
      .resolves.toBe('ok')
    expect(order).toEqual(['onProjectPath', 'beforeCall', 'afterAcquire', 'upstream'])
    expect(seen).toHaveLength(2)
    for (const entry of seen) {
      expect(entry.signal).toBe(controller.signal)
      expect(entry.name).toBe('mcp__codegraph__codegraph_explore')
      expect(entry.projectPath).toBe('/x')
      expect(entry.args).toEqual({ query: 'q', projectPath: '/x' })
    }

    order.length = 0
    seen.length = 0
    const maintenance = h.bridge.runMaintenance(async () => {
      order.push('work-start')
      holdWork.resolve()
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      order.push('work-end')
    })
    await holdWork.promise
    const queued = Promise.resolve(tool?.execute?.({ query: 'q', projectPath: '/y' }, { signal: controller.signal }))
    await flush()
    expect(order).toEqual(['work-start', 'onProjectPath', 'beforeCall'])
    await maintenance
    await expect(queued).resolves.toBe('ok')
    expect(order).toEqual(['work-start', 'onProjectPath', 'beforeCall', 'work-end', 'afterAcquire', 'upstream'])
    expect(seen.find((entry) => entry.phase === 'afterAcquire')?.signal).toBe(controller.signal)
    await h.bridge.stop()
  })

  it('afterAcquire 抛错：不触达上游、释放 gate，后续调用可正常执行', async () => {
    let afterCalls = 0
    const h = makeHarness({
      afterAcquire: () => {
        afterCalls += 1
        if (afterCalls === 1) throw new Error('target changed while queued')
      },
    })
    await h.bridge.start()
    const tool = h.rootTool()
    await expect(Promise.resolve(tool?.execute?.({ query: 'q', projectPath: '/x' }, {})))
      .rejects.toThrow('target changed while queued')
    expect(h.upstreamExecuteCalls).toHaveLength(0)
    await expect(Promise.resolve(tool?.execute?.({ query: 'q', projectPath: '/x' }, {})))
      .resolves.toBe('result:1:/x')
    expect(afterCalls).toBe(2)
    expect(h.upstreamExecuteCalls).toHaveLength(1)
    await h.bridge.stop()
  })

  it('取消 gate waiter：AbortError 立即拒绝并从等待队列移除，后续不触发幽灵上游调用', async () => {
    const workStarted = deferred()
    const releaseWork = deferred()
    const afterAcquireCalls: string[] = []
    const h = makeHarness({
      afterAcquire: ({ projectPath }) => { afterAcquireCalls.push(projectPath) },
    })
    await h.bridge.start()
    const tool = h.rootTool()
    const maintenance = h.bridge.runMaintenance(async () => {
      workStarted.resolve()
      await releaseWork.promise
    })
    await workStarted.promise
    const controller = new AbortController()
    const queued = Promise.resolve(tool?.execute?.({ query: 'q', projectPath: '/x' }, { signal: controller.signal }))
    const outcome = queued.then(() => 'resolved', (error: unknown) => error)
    await flush()
    expect(afterAcquireCalls).toEqual([])
    controller.abort()
    const error = await outcome
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).name).toBe('AbortError')
    releaseWork.resolve()
    await maintenance
    expect(afterAcquireCalls).toEqual([])
    expect(h.upstreamExecuteCalls).toHaveLength(0)
    expect(h.bridge.status().state).toBe('ready')
    // 维护已重开，当前是第 2 条连接
    await expect(Promise.resolve(tool?.execute?.({ query: 'q', projectPath: '/x' }, {})))
      .resolves.toBe('result:2:/x')
    expect(afterAcquireCalls).toEqual(['/x'])
    expect(h.upstreamExecuteCalls).toHaveLength(1)
    await h.bridge.stop()
  })

  it('已中止的 exec.signal 在 beforeCall 前拦截，不登记、不调用上游也不占用 gate', async () => {
    const beforePaths: string[] = []
    const h = makeHarness({
      beforeCall: async ({ projectPath }) => { beforePaths.push(projectPath) },
    })
    await h.bridge.start()
    const tool = h.rootTool()
    const controller = new AbortController()
    controller.abort()
    await expect(Promise.resolve(tool?.execute?.({ query: 'q', projectPath: '/x' }, { signal: controller.signal })))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(beforePaths).toEqual([])
    expect(h.projectPaths).toEqual([])
    expect(h.upstreamExecuteCalls).toHaveLength(0)
    await expect(Promise.resolve(tool?.execute?.({ query: 'q', projectPath: '/x' }, {})))
      .resolves.toBe('result:1:/x')
    await h.bridge.stop()
  })

  it('runMaintenance 预取消的 signal：AbortError 且不执行 work、不改变状态', async () => {
    const h = makeHarness()
    await h.bridge.start()
    const tool = h.rootTool()
    const controller = new AbortController()
    controller.abort()
    let workCalled = false
    await expect(h.bridge.runMaintenance(async () => { workCalled = true; return 'x' }, controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(workCalled).toBe(false)
    expect(h.bridge.status().state).toBe('ready')
    await expect(Promise.resolve(tool?.execute?.({ query: 'q', projectPath: '/x' }, {})))
      .resolves.toBe('result:1:/x')
    await h.bridge.stop()
  })

  it('取消等待 gate idle 的维护：AbortError、不执行 work、恢复被暂停的 gate', async () => {
    const firstStarted = deferred()
    const releaseFirst = deferred()
    const h = makeHarness({
      execute: async (args) => {
        if (args.projectPath === '/x') {
          firstStarted.resolve()
          await releaseFirst.promise
          return 'first'
        }
        return 'second'
      },
    })
    await h.bridge.start()
    const tool = h.rootTool()
    const first = Promise.resolve(tool?.execute?.({ query: 'q', projectPath: '/x' }, {}))
    await firstStarted.promise
    const controller = new AbortController()
    let workCalled = false
    const maintenance = h.bridge.runMaintenance(async () => { workCalled = true; return 'never' }, controller.signal)
    const maintenanceOutcome = maintenance.then(() => 'resolved', (error: unknown) => error)
    await flush()
    const second = Promise.resolve(tool?.execute?.({ query: 'q', projectPath: '/y' }, {}))
    await flush()
    controller.abort()
    const error = await maintenanceOutcome
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).name).toBe('AbortError')
    expect(workCalled).toBe(false)
    releaseFirst.resolve()
    await expect(first).resolves.toBe('first')
    await expect(second).resolves.toBe('second')
    expect(h.bridge.status().state).toBe('ready')
    expect(h.upstreamExecuteCalls).toHaveLength(2)
    await h.bridge.stop()
  })

  it('stop 在维护等待 gate idle 时入队：维护取消且不执行 work，stop 完成清理', async () => {
    const firstStarted = deferred()
    const releaseFirst = deferred()
    const h = makeHarness({
      execute: async (_args, _exec, connection) => {
        if (connection === 1) {
          firstStarted.resolve()
          await releaseFirst.promise
          return 'first'
        }
        return 'second'
      },
    })
    await h.bridge.start()
    const tool = h.rootTool()
    const first = Promise.resolve(tool?.execute?.({ query: 'q', projectPath: '/x' }, {}))
    await firstStarted.promise
    let workCalled = false
    const maintenance = h.bridge.runMaintenance(async () => { workCalled = true; return 'never' })
    const maintenanceOutcome = maintenance.then(() => 'resolved', (error: unknown) => error)
    await flush()
    const stopPromise = h.bridge.stop()
    releaseFirst.resolve()
    await expect(first).resolves.toBe('first')
    const error = await maintenanceOutcome
    expect(String(error)).toMatch(/cancel/i)
    await stopPromise
    expect(workCalled).toBe(false)
    expect(h.bridge.status().state).toBe('stopped')
    expect(h.rootTool()).toBeUndefined()
    expect(h.mounts).toHaveLength(1)
    await h.bridge.stop()
  })

  it('await 旧连接 destroy 期间维护 signal 取消：不执行 work，重开上游并抛 AbortError，排队调用继续', async () => {
    const beforePaths: string[] = []
    const h = makeHarness({
      beforeCall: async ({ projectPath }) => { beforePaths.push(projectPath) },
    })
    await h.bridge.start()
    const tool = h.rootTool()
    const hold = h.holdDispose(1)
    const controller = new AbortController()
    let workCalled = 0
    const maintenance = h.bridge.runMaintenance(async () => { workCalled += 1; return 'never' }, controller.signal)
    const maintenanceOutcome = maintenance.then(() => 'resolved', (error: unknown) => error)
    await hold.started
    const queued = Promise.resolve(tool?.execute?.({ query: 'q', projectPath: '/queued' }, {}))
    await flush()
    expect(beforePaths).toEqual(['/queued'])
    expect(h.bridge.status().state).toBe('restarting')
    controller.abort()
    hold.release()
    const error = await maintenanceOutcome
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).name).toBe('AbortError')
    expect(workCalled).toBe(0)
    const status = h.bridge.status()
    expect(status.state).toBe('ready')
    expect(status.upstreamState).toBe('connected')
    expect(status.error).toBeUndefined()
    expect(status.recoveryError).toBeUndefined()
    expect(h.mounts).toHaveLength(2)
    expect(h.mounts[0]?.key).not.toBe(h.mounts[1]?.key)
    expect(h.scopeDisposed).toEqual([h.mounts[0]?.key])
    expect(h.rootTool()).toBe(tool)
    await expect(queued).resolves.toBe('result:2:/queued')
    expect(h.upstreamExecuteCalls).toHaveLength(1)
    await h.bridge.stop()
  })

  it('await 旧连接 destroy 期间取消且重开失败：不执行 work，state failed + error/recoveryError', async () => {
    const h = makeHarness()
    await h.bridge.start()
    const tool = h.rootTool()
    const hold = h.holdDispose(1)
    const controller = new AbortController()
    let workCalled = 0
    const maintenance = h.bridge.runMaintenance(async () => { workCalled += 1; return 'never' }, controller.signal)
    const outcome = maintenance.then(() => 'resolved', (error: unknown) => error)
    await hold.started
    h.failNextClientLoads(1)
    controller.abort()
    hold.release()
    const error = await outcome
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).name).toBe('AbortError')
    expect(workCalled).toBe(0)
    const status = h.bridge.status()
    expect(status.state).toBe('failed')
    expect(status.error).toMatch(/client load failed/)
    expect(status.recoveryError).toBe(status.error)
    expect(status.maintenanceBlocked).toBeUndefined()
    expect(status.tools).toEqual([])
    expect(h.mounts).toHaveLength(1)
    expect(h.scopeDisposed).toEqual([h.mounts[0]?.key])
    expect(h.rootTool()).toBe(tool)

    await h.bridge.start()
    expect(h.bridge.status().state).toBe('ready')
    await expect(Promise.resolve(tool?.execute?.({ query: 'q', projectPath: '/x' }, {})))
      .resolves.toBe('result:2:/x')
    await h.bridge.stop()
  })

  it('await 旧连接 destroy 期间 stop 入队（epoch 变化）：维护不执行 work，stop 完成清理', async () => {
    const h = makeHarness()
    await h.bridge.start()
    const hold = h.holdDispose(1)
    let workCalled = 0
    const maintenance = h.bridge.runMaintenance(async () => { workCalled += 1; return 'never' })
    const outcome = maintenance.then(() => 'resolved', (error: unknown) => error)
    await hold.started
    const stopPromise = h.bridge.stop()
    hold.release()
    const error = await outcome
    expect(String(error)).toMatch(/cancel/i)
    expect(workCalled).toBe(0)
    await stopPromise
    expect(h.bridge.status().state).toBe('stopped')
    expect(h.rootTools.size).toBe(0)
    expect(h.rootPromptSections.size).toBe(0)
    expect(h.scopeDisposed).toEqual([h.mounts[0]?.key])
    expect(h.mounts).toHaveLength(1)
    await h.bridge.stop()
  })
})
