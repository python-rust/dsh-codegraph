/**
 * 本地 fork 新增：按工作区（索引根）共享 MCP 连接的挂载器测试。
 *
 * 用假 host 验证核心契约：同工作区的会话/子代理共享一个连接、不同工作区隔离、
 * 并发挂载不重复起连接、上限按连接而非 agent 计、工具只复制 mcp__codegraph__ 命名空间、
 * 引用归零/失败时释放连接。不启动真实 cordis 或 dsh-mcp-client。
 */
import { describe, expect, it, vi } from 'vitest'
import { combineMounters, createWorkspaceMounter } from '../src/shared-scope.js'
import type { ToolDefinitionLike, WorkspaceMounterDeps } from '../src/shared-scope.js'
import { createAgentMounter } from '../src/scope.js'
import type { AgentLike } from '../src/scope.js'

const fakeClient = { apply: () => {} }

interface HarnessOptions {
  maxMounts?: () => number
  resolveRoot?: (cwd: string) => string | undefined
  indexed?: (cwd: string) => boolean
  loadClient?: () => Promise<unknown | undefined>
  loadScope?: () => Promise<unknown | undefined>
  logger?: { log: (message: string) => void; warn: (message: string) => void }
  /** 给私有 scope 提供 systemPrompt.assemble，用来验证 server instructions 复制。 */
  prompt?: boolean
  instructions?: string
}

function makeHarness(options: HarnessOptions = {}) {
  const mounts: Array<{ config: { cwd?: string }; key: unknown }> = []
  const fiberDisposed: string[] = []
  const scopeDisposed: string[] = []
  const definitionsByScope = new WeakMap<object, ToolDefinitionLike[]>()
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const hostContext = {
    on: (name: string, listener: (...args: unknown[]) => void) => {
      const set = listeners.get(name) ?? new Set<(...args: unknown[]) => void>()
      set.add(listener)
      listeners.set(name, set)
      return () => { set.delete(listener) }
    },
  }
  const resolveRoot = options.resolveRoot ?? ((cwd: string) => cwd)
  const indexed = options.indexed ?? (() => true)
  const scopeModule = {
    createScope: (_ctx: unknown, key: unknown) => {
      const root = String((key as { root?: string }).root ?? '')
      return {
        ctx: {
          ...(options.prompt === true
            ? {
              systemPrompt: {
                assemble: async () => ({
                  sections: [{ name: 'mcp:codegraph', text: options.instructions ?? 'Use codegraph_explore. ' + root }],
                }),
              },
            }
            : {}),
          plugin: (_client: unknown, config: { cwd?: string }) => {
            mounts.push({ config, key })
            definitionsByScope.set(key as object, [
              { name: 'global_tool', description: 'must not be copied', execute: async () => 'global' },
              {
                name: 'mcp__codegraph__codegraph_explore',
                description: 'explore ' + String(config.cwd),
                execute: async () => 'result:' + String(config.cwd),
              },
              { name: 'mcp__other__tool', description: 'other server', execute: async () => 'other' },
            ])
            const fiber = Object.assign(Promise.resolve(), {
              dispose: () => {
                fiberDisposed.push(root)
                return Promise.resolve()
              },
            })
            return fiber
          },
        },
        dispose: () => {
          scopeDisposed.push(root)
          return Promise.resolve()
        },
      }
    },
  }
  const toolsService = {
    getAll: (scope?: unknown) => definitionsByScope.get(scope as object) ?? [],
  }
  const deps: WorkspaceMounterDeps = {
    loadClient: options.loadClient ?? (async () => fakeClient),
    serverName: 'codegraph',
    command: 'codegraph',
    cliAvailable: () => true,
    resolveRoot,
    isIndexed: indexed,
    maxMounts: options.maxMounts ?? (() => Number.POSITIVE_INFINITY),
    logger: options.logger ?? { log: () => {}, warn: () => {} },
    hostContext,
    loadScope: options.loadScope ?? (async () => scopeModule),
    getTools: () => toolsService,
  }
  const mounter = createWorkspaceMounter(deps)
  return {
    mounter,
    mounts,
    fiberDisposed,
    scopeDisposed,
    deps,
    emitToolsChange: () => {
      for (const listener of [...(listeners.get('tools/change') ?? [])]) listener()
    },
    setDefinitions: (scopeKey: unknown, definitions: ToolDefinitionLike[]) => {
      definitionsByScope.set(scopeKey as object, definitions)
    },
  }
}

function makeAgent(
  id: string,
  cwd: string,
  hooks: { onRegister?: () => void; onDispose?: () => void } = {},
) {
  const registrations = new Map<string, ToolDefinitionLike>()
  const promptSections = new Map<string, Record<string, unknown>>()
  const agent = {
    id,
    session: { id, header: { cwd } },
    ctx: {
      tools: {
        register: (definition: ToolDefinitionLike) => {
          if (registrations.has(definition.name)) throw new Error('duplicate: ' + definition.name)
          registrations.set(definition.name, definition)
          hooks.onRegister?.()
          return () => {
            if (registrations.get(definition.name) === definition) {
              registrations.delete(definition.name)
              hooks.onDispose?.()
            }
          }
        },
      },
      systemPrompt: {
        section: (section: Record<string, unknown>) => {
          const name = String(section.name)
          promptSections.set(name, section)
          return () => {
            if (promptSections.get(name) === section) promptSections.delete(name)
          }
        },
        getSectionOrder: (name: string) => (name === 'MCP_SERVERS' ? 400 : 0),
      },
      plugin: () => { throw new Error('shared mode must not mount into agent.ctx') },
    },
  } as unknown as AgentLike
  return { agent, registrations, promptSections }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 16; i++) await Promise.resolve()
}

describe('per-workspace 共享挂载器', () => {
  it('同一工作区的多个会话/子代理共享一个连接，工具复制到各自 scope', async () => {
    const h = makeHarness()
    const parent = makeAgent('parent', '/ws/a')
    const child = makeAgent('child', '/ws/a')
    h.mounter.attach(parent.agent, 'per-workspace')
    h.mounter.attach(child.agent, 'per-workspace')
    await flush()

    expect(h.mounter.liveCount()).toBe(1)
    expect(h.mounter.processCount?.()).toBe(1)
    expect(h.mounts).toHaveLength(1)
    expect(h.mounts[0].config.cwd).toBe('/ws/a')
    expect(h.mounter.records().filter((r) => r.mounted)).toHaveLength(2)
    expect([...parent.registrations.keys()]).toEqual(['mcp__codegraph__codegraph_explore'])
    expect([...child.registrations.keys()]).toEqual(['mcp__codegraph__codegraph_explore'])
    // 全局工具与其他 MCP server 的工具不能被复制进 agent scope。
    expect(parent.registrations.has('global_tool')).toBe(false)
    expect(parent.registrations.has('mcp__other__tool')).toBe(false)
    const definition = parent.registrations.get('mcp__codegraph__codegraph_explore')
    await expect(definition?.execute?.({}, {})).resolves.toBe('result:/ws/a')
  })

  it('不同工作区各自一个连接，agent 只拿到所属工作区的工具', async () => {
    const h = makeHarness()
    const a = makeAgent('a', '/ws/a')
    const b = makeAgent('b', '/ws/b')
    h.mounter.attach(a.agent, 'per-workspace')
    h.mounter.attach(b.agent, 'per-workspace')
    await flush()

    expect(h.mounter.liveCount()).toBe(2)
    expect(h.mounter.processCount?.('/ws/a')).toBe(1)
    expect(h.mounter.processCount?.('/ws/b')).toBe(1)
    expect(h.mounts.map((mount) => mount.config.cwd).sort()).toEqual(['/ws/a', '/ws/b'])
    const aDef = a.registrations.get('mcp__codegraph__codegraph_explore')
    const bDef = b.registrations.get('mcp__codegraph__codegraph_explore')
    expect(await aDef?.execute?.({}, {})).toBe('result:/ws/a')
    expect(await bDef?.execute?.({}, {})).toBe('result:/ws/b')
  })

  it('并发 attach 共享同一次连接创建，不会超起第二份', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const h = makeHarness({ loadClient: async () => { await gate; return fakeClient } })
    const first = makeAgent('first', '/ws/a')
    const second = makeAgent('second', '/ws/a')
    h.mounter.attach(first.agent, 'per-workspace')
    h.mounter.attach(second.agent, 'per-workspace')
    // 连接还在异步创建中，此时不应有第二份。
    await flush()
    expect(h.mounts).toHaveLength(0)
    release?.()
    await flush()
    expect(h.mounts).toHaveLength(1)
    expect(h.mounter.liveCount()).toBe(1)
    expect(first.registrations.size).toBe(1)
    expect(second.registrations.size).toBe(1)
  })

  it('无索引 / CLI 不可用 → 不挂载、不创建连接', async () => {
    const h = makeHarness({ resolveRoot: (cwd) => (cwd === '/ws/a' ? '/ws/a' : undefined), indexed: (cwd) => cwd === '/ws/a' })
    const noIndex = makeAgent('n', '/ws/none')
    const record = h.mounter.attach(noIndex.agent, 'per-workspace')
    await flush()
    expect(record.mounted).toBe(false)
    expect(record.reason).toContain('没有可用的 .codegraph/ 索引')
    expect(h.mounter.liveCount()).toBe(0)
    expect(h.mounts).toHaveLength(0)
    expect(noIndex.registrations.size).toBe(0)
  })

  it('按需档（maxMounts=0）→ 不挂连接，工具改走原生按需实现', async () => {
    const h = makeHarness({ maxMounts: () => 0 })
    const agent = makeAgent('a', '/ws/a')
    const record = h.mounter.attach(agent.agent, 'per-workspace')
    await flush()
    expect(record.mounted).toBe(false)
    expect(record.reason).toContain('按需')
    expect(h.mounter.liveCount()).toBe(0)
  })

  it('常驻上限按工作区连接数计，不按 agent 数计', async () => {
    const h = makeHarness({ maxMounts: () => 1 })
    const a1 = makeAgent('a1', '/ws/a')
    const a2 = makeAgent('a2', '/ws/a')
    const b = makeAgent('b', '/ws/b')
    h.mounter.attach(a1.agent, 'per-workspace')
    await flush()
    h.mounter.attach(a2.agent, 'per-workspace')
    await flush()
    expect(a2.registrations.size).toBe(1)
    expect(h.mounter.liveCount()).toBe(1)

    const blocked = h.mounter.attach(b.agent, 'per-workspace')
    await flush()
    expect(blocked.mounted).toBe(false)
    expect(blocked.reason).toContain('工作区 MCP 连接上限')
    expect(b.registrations.size).toBe(0)
    expect(h.mounter.liveCount()).toBe(1)
  })

  it('最后一个 agent 离开时释放连接；期间其他 agent 仍可用', async () => {
    const h = makeHarness()
    const a1 = makeAgent('a1', '/ws/a')
    const a2 = makeAgent('a2', '/ws/a')
    h.mounter.attach(a1.agent, 'per-workspace')
    h.mounter.attach(a2.agent, 'per-workspace')
    await flush()
    h.mounter.detach(a1.agent)
    expect(a1.registrations.size).toBe(0)
    expect(a2.registrations.size).toBe(1)
    expect(h.mounter.liveCount()).toBe(1)
    expect(h.fiberDisposed).toEqual([])

    h.mounter.detach(a2.agent)
    expect(a2.registrations.size).toBe(0)
    expect(h.mounter.liveCount()).toBe(0)
    expect(h.fiberDisposed).toEqual(['/ws/a'])
    expect(h.scopeDisposed).toEqual(['/ws/a'])
  })

  it('detachByRoot 关闭该工作区的全部共享挂载', async () => {
    const h = makeHarness()
    const a1 = makeAgent('a1', '/ws/a')
    const a2 = makeAgent('a2', '/ws/a')
    const b = makeAgent('b', '/ws/b')
    for (const item of [a1, a2, b]) h.mounter.attach(item.agent, 'per-workspace')
    await flush()
    expect(h.mounter.detachByRoot('/ws/a')).toBe(2)
    expect(a1.registrations.size + a2.registrations.size).toBe(0)
    expect(b.registrations.size).toBe(1)
    expect(h.mounter.liveCount()).toBe(1)
  })

  it('启动失败：记录原因、不向调用方抛出、释放名额后可重试', async () => {
    let attempts = 0
    const warn = vi.fn()
    const h = makeHarness({
      loadClient: async () => {
        attempts += 1
        if (attempts === 1) throw new Error('boom')
        return fakeClient
      },
      logger: { log: () => {}, warn },
    })
    const first = makeAgent('first', '/ws/a')
    const record = h.mounter.attach(first.agent, 'per-workspace')
    expect(() => h.mounter.attach(makeAgent('second', '/ws/a').agent, 'per-workspace')).not.toThrow()
    await flush()
    expect(record.mounted).toBe(false)
    expect(record.error).toContain('boom')
    expect(warn).toHaveBeenCalled()
    expect(h.mounter.liveCount()).toBe(0)

    const retry = makeAgent('retry', '/ws/a')
    h.mounter.attach(retry.agent, 'per-workspace')
    await flush()
    expect(attempts).toBe(2)
    expect(h.mounter.records().find((r) => r.id === 'retry')?.mounted).toBe(true)
    expect(h.mounter.liveCount()).toBe(1)
  })

  it('宿主缺少 dsh-scope → 记录原因且不抛（不影响其它模式）', async () => {
    const h = makeHarness({ loadScope: async () => undefined })
    const agent = makeAgent('a', '/ws/a')
    const record = h.mounter.attach(agent.agent, 'per-workspace')
    await flush()
    expect(record.mounted).toBe(false)
    expect(record.reason).toContain('dsh-scope')
    expect(h.mounter.liveCount()).toBe(0)
  })

  it('同一个 agent 重复 attach 幂等；换工作区会重挂', async () => {
    const h = makeHarness()
    const agent = makeAgent('same', '/ws/a')
    h.mounter.attach(agent.agent, 'per-workspace')
    await flush()
    h.mounter.attach(agent.agent, 'per-workspace')
    await flush()
    expect(h.mounts).toHaveLength(1)
    expect(agent.registrations.size).toBe(1)

    const moved = makeAgent('same', '/ws/b')
    h.mounter.attach(moved.agent, 'per-workspace')
    await flush()
    expect(h.mounts).toHaveLength(2)
    expect(h.mounter.liveCount()).toBe(1)
    expect(h.scopeDisposed).toEqual(['/ws/a'])
    expect(moved.registrations.size).toBe(1)
  })

  it('mode 不是 per-workspace 时不走共享挂载', async () => {
    const h = makeHarness()
    const agent = makeAgent('a', '/ws/a')
    const record = h.mounter.attach(agent.agent, 'managed')
    await flush()
    expect(record.mounted).toBe(false)
    expect(h.mounter.liveCount()).toBe(0)
    expect(agent.registrations.size).toBe(0)
  })

  it('server instructions 复制进每个 agent 的 systemPrompt，并随 agent 释放', async () => {
    const h = makeHarness({ prompt: true, instructions: 'Use codegraph_explore before reading files.' })
    const parent = makeAgent('parent', '/ws/a')
    const child = makeAgent('child', '/ws/a')
    h.mounter.attach(parent.agent, 'per-workspace')
    h.mounter.attach(child.agent, 'per-workspace')
    await flush()

    const section = parent.promptSections.get('mcp:codegraph')
    expect(section).toBeDefined()
    expect(section?.order).toBe(400)
    expect(section?.interpolate).toBe(false)
    const text = section?.text as (() => string) | undefined
    expect(text?.()).toContain('Use codegraph_explore before reading files.')
    expect(child.promptSections.has('mcp:codegraph')).toBe(true)

    h.mounter.detach(parent.agent)
    expect(parent.promptSections.has('mcp:codegraph')).toBe(false)
    expect(child.promptSections.has('mcp:codegraph')).toBe(true)
    h.mounter.detach(child.agent)
    expect(child.promptSections.has('mcp:codegraph')).toBe(false)
  })

  it('tools/change 后刷新 agent 工具副本（替换 / 新增工具）', async () => {
    const h = makeHarness()
    const agent = makeAgent('a', '/ws/a')
    h.mounter.attach(agent.agent, 'per-workspace')
    await flush()

    const oldDefinition = agent.registrations.get('mcp__codegraph__codegraph_explore')
    const newDefinition: ToolDefinitionLike = {
      name: 'mcp__codegraph__codegraph_explore',
      description: 'new generation',
      execute: async () => 'new',
    }
    h.setDefinitions(h.mounts[0].key, [
      newDefinition,
      { name: 'mcp__codegraph__extra', execute: async () => 'extra' },
    ])
    h.emitToolsChange()
    await flush()

    expect(agent.registrations.get('mcp__codegraph__codegraph_explore')).toBe(newDefinition)
    expect(agent.registrations.has('mcp__codegraph__extra')).toBe(true)
    expect(oldDefinition).not.toBe(newDefinition)
    expect(h.mounter.liveCount()).toBe(1)
    expect(h.mounter.records()[0]?.mounted).toBe(true)
  })

  it('自身注册工具触发的 tools/change 不会重入导致重复注册', async () => {
    const warnings: string[] = []
    const h = makeHarness({ logger: { log: () => {}, warn: (message) => warnings.push(message) } })
    const agent = makeAgent('a', '/ws/a', {
      onRegister: () => h.emitToolsChange(),
      onDispose: () => h.emitToolsChange(),
    })
    h.mounter.attach(agent.agent, 'per-workspace')
    await flush()

    expect(warnings.filter((message) => message.includes('注册失败'))).toEqual([])
    expect(agent.registrations.size).toBe(1)
    expect(agent.promptSections.size).toBe(0)
    expect(h.mounter.liveCount()).toBe(1)
    expect(h.mounter.records()[0]?.mounted).toBe(true)
  })

  it('空闲回收：释放连接但保留工具代理与说明，首次调用自动重挂', async () => {
    const h = makeHarness({ prompt: true, instructions: 'Use codegraph_explore. /ws/a' })
    const agent = makeAgent('a', '/ws/a')
    h.mounter.attach(agent.agent, 'per-workspace')
    await flush()

    const name = 'mcp__codegraph__codegraph_explore'
    const raw = agent.registrations.get(name)
    expect(agent.promptSections.has('mcp:codegraph')).toBe(true)
    await expect(raw?.execute?.({}, {})).resolves.toBe('result:/ws/a')
    expect(h.mounts).toHaveLength(1)

    expect(h.mounter.reclaimIdleByAgentId?.('a')).toEqual({ reclaimed: true, toolsRetained: true })
    expect(h.mounter.liveCount()).toBe(0)
    expect(h.mounter.processCount?.()).toBe(0)
    expect(h.mounter.records().find((record) => record.id === 'a')?.mounted).toBe(false)
    expect(h.fiberDisposed).toEqual(['/ws/a'])
    expect(h.scopeDisposed).toEqual(['/ws/a'])
    // 工具代理保留在 agent scope：下一回合工具表里仍有这个名字。
    const proxy = agent.registrations.get(name)
    expect(proxy).toBeDefined()
    expect(proxy).not.toBe(raw)
    expect(agent.promptSections.has('mcp:codegraph')).toBe(true)

    // 模型在空闲后首次调用代理（可能早于唤醒重挂）：代理触发重挂并执行。
    await expect(proxy?.execute?.({}, {})).resolves.toBe('result:/ws/a')
    expect(h.mounts).toHaveLength(2)
    expect(h.mounter.liveCount()).toBe(1)
    expect(h.mounter.records().find((record) => record.id === 'a')?.mounted).toBe(true)
    // 重挂成功后注册的是新连接的真实定义，不是代理。
    expect(agent.registrations.get(name)).not.toBe(proxy)
    expect(agent.promptSections.size).toBe(1)
  })

  it('代理触发重挂走 notMounted 时错误信息使用最新 record.reason', async () => {
    let indexed = true
    const h = makeHarness({ indexed: () => indexed })
    const agent = makeAgent('a', '/ws/a')
    h.mounter.attach(agent.agent, 'per-workspace')
    await flush()
    expect(h.mounter.reclaimIdleByAgentId?.('a')).toEqual({ reclaimed: true, toolsRetained: true })
    const proxy = agent.registrations.get('mcp__codegraph__codegraph_explore')
    expect(proxy).toBeDefined()

    indexed = false
    const failure = await proxy?.execute?.({}, {}).catch((error: unknown) => error)
    expect(String(failure)).toMatch(/没有可用的 \.codegraph\/ 索引/)
    expect(String(failure)).not.toContain('空闲回收')
    const record = h.mounter.records().find((item) => item.id === 'a')
    expect(record?.mounted).toBe(false)
    expect(record?.reason).toMatch(/没有可用的 \.codegraph\/ 索引/)
    // 重挂失败后旧代理随 detach 注销，不留下悬挂工具。
    expect(agent.registrations.has('mcp__codegraph__codegraph_explore')).toBe(false)
  })

  it('空闲回收后唤醒 attach 复用代理状态，不重复注册工具', async () => {
    const h = makeHarness()
    const agent = makeAgent('a', '/ws/a')
    h.mounter.attach(agent.agent, 'per-workspace')
    await flush()
    expect(h.mounter.reclaimIdleByAgentId?.('a')).toEqual({ reclaimed: true, toolsRetained: true })

    // 模拟 agent/status=running / user/message 触发的 requestIdleReattach。
    const record = h.mounter.attach(agent.agent, 'per-workspace')
    expect(record.mounted).toBe(false)
    expect(record.reason).toContain('正在挂载')
    await flush()
    expect(h.mounter.records().find((item) => item.id === 'a')?.mounted).toBe(true)
    expect(h.mounter.liveCount()).toBe(1)
    expect(h.mounts).toHaveLength(2)
    expect(agent.registrations.size).toBe(1)
    await expect(agent.registrations.get('mcp__codegraph__codegraph_explore')?.execute?.({}, {}))
      .resolves.toBe('result:/ws/a')
    // 重复 attach 幂等，不会因为代理状态重新 spawn。
    h.mounter.attach(agent.agent, 'per-workspace')
    expect(h.mounter.processCount?.()).toBe(1)
    expect(h.mounter.records().find((item) => item.id === 'a')?.mounted).toBe(true)
  })

  it('同工作区仍有活跃 agent 时空闲回收只移除引用，不释放共享连接', async () => {
    const h = makeHarness()
    const a = makeAgent('a', '/ws/a')
    const b = makeAgent('b', '/ws/a')
    h.mounter.attach(a.agent, 'per-workspace')
    h.mounter.attach(b.agent, 'per-workspace')
    await flush()
    expect(h.mounter.processCount?.()).toBe(1)

    expect(h.mounter.reclaimIdleByAgentId?.('a')).toEqual({ reclaimed: true, toolsRetained: true })
    expect(h.mounter.processCount?.()).toBe(1)
    expect(h.mounter.liveCount()).toBe(1)
    expect(h.fiberDisposed).toEqual([])
    const proxy = a.registrations.get('mcp__codegraph__codegraph_explore')
    expect(proxy).toBeDefined()

    // 活跃的 b 的连接还在：a 的代理直接复用，不新起连接。
    await expect(proxy?.execute?.({}, {})).resolves.toBe('result:/ws/a')
    expect(h.mounts).toHaveLength(1)
    expect(h.mounter.records().find((record) => record.id === 'a')?.mounted).toBe(true)
    expect(h.mounter.records().find((record) => record.id === 'b')?.mounted).toBe(true)
  })

  it('空闲回收后的显式 detach/手动关闭会注销代理工具与说明', async () => {
    const h = makeHarness({ prompt: true, instructions: 'Use codegraph_explore. /ws/a' })
    const agent = makeAgent('a', '/ws/a')
    h.mounter.attach(agent.agent, 'per-workspace')
    await flush()
    expect(h.mounter.reclaimIdleByAgentId?.('a')).toEqual({ reclaimed: true, toolsRetained: true })
    expect(agent.registrations.size).toBe(1)
    expect(agent.promptSections.size).toBe(1)

    h.mounter.detach(agent.agent)
    expect(agent.registrations.size).toBe(0)
    expect(agent.promptSections.size).toBe(0)
    expect(h.mounter.records()).toHaveLength(0)
    expect(h.mounter.reclaimIdleByAgentId?.('a')).toEqual({ reclaimed: false, toolsRetained: false })
  })

  it('reclaimIdleByAgentId 在 combineMounters 中路由到共享挂载器', async () => {
    const perAgent = createAgentMounter({
      loadClient: async () => fakeClient,
      serverName: 'codegraph',
      command: 'codegraph',
      cliAvailable: () => true,
      resolveRoot: (cwd) => cwd,
      isIndexed: () => true,
      maxMounts: () => 10,
      logger: { log: () => {}, warn: () => {} },
    })
    const h = makeHarness()
    const combined = combineMounters(perAgent, h.mounter)
    const agent = makeAgent('shared', '/ws/a')
    combined.attach(agent.agent, 'per-workspace')
    await flush()
    expect(combined.reclaimIdleByAgentId?.('shared')).toEqual({ reclaimed: true, toolsRetained: true })
    expect(h.mounter.liveCount()).toBe(0)
    expect(agent.registrations.size).toBe(1)
  })

  it('combineMounters 的 per-agent 回退返回 toolsRetained=false（工具已注销）', async () => {
    const perAgent = createAgentMounter({
      loadClient: async () => fakeClient,
      serverName: 'codegraph',
      command: 'codegraph',
      cliAvailable: () => true,
      resolveRoot: (cwd) => cwd,
      isIndexed: () => true,
      maxMounts: () => 10,
      logger: { log: () => {}, warn: () => {} },
    })
    const h = makeHarness()
    const combined = combineMounters(perAgent, h.mounter)
    const agent = makeAgent('single', '/ws/a')
    ;(agent.agent.ctx as unknown as { plugin: () => unknown }).plugin = () => Object.assign(Promise.resolve(), {
      dispose: () => Promise.resolve(),
    })
    const record = combined.attach(agent.agent, 'per-agent')
    await flush()
    expect(record.mounted).toBe(true)
    expect(combined.reclaimIdleByAgentId?.('single')).toEqual({ reclaimed: true, toolsRetained: false })
    expect(combined.records().some((item) => item.id === 'single')).toBe(false)
    expect(combined.liveCount()).toBe(0)
  })
})

describe('combineMounters 路由', () => {
  function makePerAgent() {
    const calls: string[] = []
    const mounter = createAgentMounter({
      loadClient: async () => fakeClient,
      serverName: 'codegraph',
      command: 'codegraph',
      cliAvailable: () => true,
      resolveRoot: (cwd) => cwd,
      isIndexed: () => true,
      maxMounts: () => 10,
      logger: { log: () => {}, warn: () => {} },
    })
    return { mounter, calls }
  }
  it('per-workspace 交给共享挂载器；per-agent 交给 per-agent 挂载器', async () => {
    const perAgent = makePerAgent()
    const h = makeHarness()
    const combined = combineMounters(perAgent.mounter, h.mounter)
    const shared = makeAgent('shared', '/ws/a')
    combined.attach(shared.agent, 'per-workspace')
    await flush()
    expect(perAgent.mounter.records()).toHaveLength(0)
    expect(h.mounter.liveCount()).toBe(1)
    expect(combined.liveCount()).toBe(1)
    expect(combined.processCount?.()).toBe(1)

    combined.detach(shared.agent)
    expect(h.mounter.liveCount()).toBe(0)
  })
})
