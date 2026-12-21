/**
 * 桥接层第一阶段核心契约测试。全部用假 host / 假 mcp-client，不启动真实进程。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { appendExplorePathHint, createBridge, prepareBridgeDefinition, validateBridgeProjectPath } from '../src/bridge.js'
import type { BridgeDeps } from '../src/bridge.js'
import { createWorktreeLifecycle } from '../src/worktree-lifecycle.js'
import type { ToolDefinitionLike } from '../src/bridge.js'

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
  onProjectPath?: BridgeDeps['onProjectPath']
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

function makeHarness(options: HarnessOptions = {}) {
  const mounts: Array<{ config: Record<string, unknown>; key: object }> = []
  const fiberDisposed: number[] = []
  const scopeDisposed: object[] = []
  const upstreamExecuteCalls: Array<{ connection: number; args: Record<string, unknown> }> = []
  const registerCalls: ToolDefinitionLike[] = []
  const logs: string[] = []
  const warnings: string[] = []
  const projectPaths: string[] = []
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
    // 与真实插件 ctx 一致：root systemPrompt 通过 ctx.get('systemPrompt') 取。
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
  const fakeClient = { apply: () => {} }
  const scopeModule = {
    createScope: (_ctx: unknown, key: unknown) => {
      const keyObject = key as object
      return {
        ctx: {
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
          plugin: (_client: unknown, config: Record<string, unknown>) => {
            const connection = ++connectionCount
            mounts.push({ config, key: keyObject })
            const base = privateDefinitions(connection, execute)
            const provided = nextConnectionDefinitions?.(connection, base) ?? base
            nextConnectionDefinitions = undefined
            definitionsByScope.set(keyObject, provided)
            const fiber = Object.assign(Promise.resolve(), {
              dispose: () => {
                fiberDisposed.push(connection)
                return Promise.resolve()
              },
            })
            return fiber
          },
        },
        dispose: () => {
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
    getTools: () => toolsService,
    serverName: 'codegraph',
    command: 'codegraph',
    // 大多数用例没有旧 root 工具冲突，默认不等待。
    conflictWaitMs: options.conflictWaitMs ?? 0,
    ...(options.retryDelaysMs === 'default'
      ? {}
      : { retryDelaysMs: options.retryDelaysMs ?? [] }),
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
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
    ...(options.beforeCall === undefined ? {} : { beforeCall: options.beforeCall }),
  }
  const bridge = createBridge(deps)
  const rootTool = (): ToolDefinitionLike | undefined => rootTools.get('mcp__codegraph__codegraph_explore')
  return {
    bridge,
    mounts,
    fiberDisposed,
    scopeDisposed,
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
    setInstructions: (next: string | Error | undefined) => { instructionsValue = next },
    failNextClientLoads: (count: number) => { clientLoadFailures += count },
    setDefinitions: (key: object, definitions: ToolDefinitionLike[]) => { definitionsByScope.set(key, definitions) },
    setNextConnectionDefinitions: (
      factory: (connection: number, base: ToolDefinitionLike[]) => ToolDefinitionLike[],
    ) => { nextConnectionDefinitions = factory },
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
    expect(h.mounts[0]?.config.cwd).toBe(sharedNeutral)
    expect(h.mounts[0]?.config.args).toEqual(['serve', '--mcp'])
    expect(h.mounts[0]?.config.env).toMatchObject({
      CODEGRAPH_NO_DAEMON: '1',
      CODEGRAPH_CATCHUP_GATE_TIMEOUT_MS: '0',
    })
    expect(h.bridge.status().state).toBe('ready')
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

  it('维护重开失败进入 failed 后，再次 start() 可恢复 ready 并保留 root 代理', async () => {
    const h = makeHarness()
    await h.bridge.start()
    const tool = h.rootTool()
    h.failNextClientLoads(1)
    await expect(h.bridge.runMaintenance(async () => 'work-ok')).rejects.toThrow(/client load failed/)
    expect(h.bridge.status().state).toBe('failed')
    expect(h.rootTool()).toBe(tool)
    expect(h.rootTools.size).toBe(1)

    await h.bridge.start()
    expect(h.bridge.status().state).toBe('ready')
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
    expect(h.fiberDisposed).toEqual([1])
    expect(h.scopeDisposed).toHaveLength(1)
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

  it('维护重开耗尽重试后 failed：抛 reopen 错误，root 工具保持注册但无半开连接', async () => {
    const sleeps: number[] = []
    const h = makeHarness({
      retryDelaysMs: [1, 2, 3],
      sleep: async (ms) => { sleeps.push(ms) },
    })
    await h.bridge.start()
    const rootTool = h.rootTool()
    h.failNextClientLoads(4)
    await expect(h.bridge.runMaintenance(async () => 'work-ok')).rejects.toThrow(/已尝试 4 次/)

    expect(sleeps).toEqual([1, 2, 3])
    const status = h.bridge.status()
    expect(status.state).toBe('failed')
    expect(status.error).toContain('已尝试 4 次')
    expect(status.error).toContain('client load failed')
    expect(status.tools).toEqual([])
    expect(h.rootTool()).toBe(rootTool)
    expect(h.rootTools.size).toBe(1)
    expect(h.registerCalls).toHaveLength(1)
    await h.bridge.stop()
    expect(h.rootTools.size).toBe(0)
  })

  it('维护 work 失败且重开也失败时优先抛 work 错误，同时把 reopen 错误留在 lastError', async () => {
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
