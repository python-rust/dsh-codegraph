/**
 * 桥接层第一阶段核心契约测试。全部用假 host / 假 mcp-client，不启动真实进程。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createBridge, prepareBridgeDefinition, validateBridgeProjectPath } from '../src/bridge.js'
import type { BridgeDeps } from '../src/bridge.js'
import type { ToolDefinitionLike } from '../src/shared-scope.js'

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

  const hostContext = {
    on: (name: string, listener: (...args: unknown[]) => void) => {
      const set = listeners.get(name) ?? new Set<(...args: unknown[]) => void>()
      set.add(listener)
      listeners.set(name, set)
      return () => { set.delete(listener) }
    },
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
          plugin: (_client: unknown, config: Record<string, unknown>) => {
            const connection = ++connectionCount
            mounts.push({ config, key: keyObject })
            definitionsByScope.set(keyObject, privateDefinitions(connection, execute))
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
    loadClient: options.loadClient ?? (async () => fakeClient),
    loadScope: options.loadScope ?? (async () => scopeModule),
    getTools: () => toolsService,
    serverName: 'codegraph',
    command: 'codegraph',
    // 大多数用例没有旧 root 工具冲突，默认不等待。
    conflictWaitMs: options.conflictWaitMs ?? 0,
    ...(options.useDefaultNeutral === true
      ? {}
      : { neutralCwd: options.neutralCwd ?? sharedNeutral }),
    logger: {
      log: (message) => { logs.push(message) },
      warn: (message) => { warnings.push(message) },
    },
    onProjectPath: (projectPath) => { projectPaths.push(projectPath) },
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
    emit,
    setDefinitions: (key: object, definitions: ToolDefinitionLike[]) => { definitionsByScope.set(key, definitions) },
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
})

describe('单例桥接层', () => {
  it('只创建一个上游连接，并以中性的 cwd 运行、不开启 daemon', async () => {
    const h = makeHarness()
    await Promise.all([h.bridge.start(), h.bridge.start()])
    await flush()

    expect(h.mounts).toHaveLength(1)
    expect(h.mounts[0]?.config.cwd).toBe(sharedNeutral)
    expect(h.mounts[0]?.config.args).toEqual(['serve', '--mcp'])
    expect(h.mounts[0]?.config.env).toMatchObject({ CODEGRAPH_NO_DAEMON: '1' })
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

  it('从 managed 切换时先等旧 root 工具卸载，再注册同名代理', async () => {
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
