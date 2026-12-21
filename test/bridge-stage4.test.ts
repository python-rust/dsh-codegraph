/**
 * 阶段 4：bridge-only 收口后的装配与迁移接入测试。
 *
 * 用可控 bridge 假实现 + 临时 DSH_HOME，覆盖：
 *   - enabled=false 不迁移 / 不写 profile / 不起 bridge；
 *   - 旧托管行迁移的 external-row / parse-error / write-error 阻断与恢复；
 *   - mcpIntegration=false 仍迁移但不启动；home/profile 两层清理与 dsh-mcp 行停用；
 *   - env 等待取消（过期回调不 start）与启动途中设置变化；
 *   - autoIndex=false 时仍执行 worktree removed 清理，但不自动 watch / HEAD 写盘；
 *   - config fallback 走同一 refreshBridge。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { apply } from '../src/index.js'
import { writeStubCli } from './stub-cli.js'
import type { BridgeDeps } from '../src/bridge.js'

const stage4 = vi.hoisted(() => {
  interface BridgeStatusLike { state: string; tools: string[]; registeredTools: number; error?: string }
  const bridge: {
    status: BridgeStatusLike
    starts: number
    stops: number
    createCount: number
    maintenanceCalls: number
    startError: Error | undefined
    gate: Promise<void> | undefined
    stopGate: Promise<void> | undefined
    onStateChange: (() => void) | undefined
    deps: BridgeDeps | undefined
  } = {
    status: { state: 'stopped', tools: [], registeredTools: 0 },
    starts: 0,
    stops: 0,
    createCount: 0,
    maintenanceCalls: 0,
    startError: undefined,
    gate: undefined,
    stopGate: undefined,
    onStateChange: undefined,
    deps: undefined,
  }
  const migrationOverride: { next: ((input: { patchFile: string; homeLayerFile?: string }) => Promise<unknown>) | undefined } = { next: undefined }
  const watcher: {
    created: number
    watches: string[]
    instance: { checkNow(root: string): Promise<void>; watchedRoots(): string[] } | undefined
  } = { created: 0, watches: [], instance: undefined }
  return { bridge, migrationOverride, watcher }
})

vi.mock('../src/bridge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/bridge.js')>()
  return {
    ...actual,
    createBridge: (deps: BridgeDeps) => {
      stage4.bridge.createCount += 1
      stage4.bridge.status = { state: 'stopped', tools: [], registeredTools: 0 }
      stage4.bridge.starts = 0
      stage4.bridge.stops = 0
      stage4.bridge.gate = undefined
      stage4.bridge.stopGate = undefined
      stage4.bridge.onStateChange = deps.onStateChange
      stage4.bridge.deps = deps
      return {
        async start(): Promise<void> {
          stage4.bridge.starts += 1
          if (stage4.bridge.gate !== undefined) await stage4.bridge.gate
          if (stage4.bridge.startError !== undefined) {
            stage4.bridge.status = { state: 'failed', tools: [], registeredTools: 0, error: stage4.bridge.startError.message }
            stage4.bridge.onStateChange?.()
            throw stage4.bridge.startError
          }
          stage4.bridge.status = { state: 'ready', tools: ['codegraph_explore'], registeredTools: 1 }
          stage4.bridge.onStateChange?.()
        },
        async stop(): Promise<void> {
          stage4.bridge.stops += 1
          if (stage4.bridge.stopGate !== undefined) await stage4.bridge.stopGate
          stage4.bridge.status = { state: 'stopped', tools: [], registeredTools: 0 }
          stage4.bridge.onStateChange?.()
        },
        async restart(): Promise<void> {},
        async runMaintenance<T>(work: (signal?: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
          stage4.bridge.maintenanceCalls += 1
          return work(signal)
        },
        status: () => stage4.bridge.status,
      }
    },
  }
})

vi.mock('../src/managed-mcp-migrate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/managed-mcp-migrate.js')>()
  return {
    ...actual,
    migrateLegacyManagedMcp: async (input: { patchFile: string; homeLayerFile?: string }) => {
      if (stage4.migrationOverride.next !== undefined) return stage4.migrationOverride.next(input)
      return actual.migrateLegacyManagedMcp(input)
    },
  }
})

vi.mock('../src/checkout-watcher.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/checkout-watcher.js')>()
  return {
    ...actual,
    createCheckoutWatcher: (deps: Parameters<typeof actual.createCheckoutWatcher>[0]) => {
      const watcher = actual.createCheckoutWatcher(deps)
      stage4.watcher.created += 1
      const wrapped = {
        ...watcher,
        watch(root: string) {
          stage4.watcher.watches.push(root)
          return watcher.watch(root)
        },
      }
      stage4.watcher.instance = wrapped
      return wrapped
    },
  }
})

const stage4Sandbox = mkdtempSync(join(tmpdir(), 'dsh-cg-stage4-'))
const originalDshHome = process.env.DSH_HOME

/** 有效索引夹具：project-resolution 只认 >=100 字节的 codegraph.db（不打开 DB）。 */
const validIndexDb = (): Buffer => Buffer.concat([Buffer.from('SQLite format 3\0', 'latin1'), Buffer.alloc(84)])
const stubCommand = writeStubCli(stage4Sandbox, 'stage4-cli', [
  "if (process.argv.includes('--version')) console.log('1.6.7')",
  'else console.log(JSON.stringify(process.argv.slice(2)))',
].join('\n'))

afterAll(() => {
  if (originalDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalDshHome
  rmSync(stage4Sandbox, { recursive: true, force: true })
})

const OWN_START = '# --- dsh-codegraph mcp managed (auto-generated; do not edit) ---'
const OWN_END = '# --- end dsh-codegraph mcp managed ---'
const DSH_START = '# --- dsh-mcp-config managed (auto-generated; do not edit) ---'
const DSH_END = '# --- end dsh-mcp-config managed ---'
const OWN_BLOCK_LINES = [
  OWN_START,
  '- insert:',
  '    - id: mcp-codegraph-managed',
  "      name: '@deepseek-ai/dsh-mcp-client'",
  '      config:',
  '        serverName: codegraph',
  '        cwd: /tmp/old-project',
  OWN_END,
]

function createHome(prefix = 'home'): string {
  return mkdtempSync(join(stage4Sandbox, prefix + '-'))
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const start = Date.now()
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error('等待条件超时')
    await sleep(20)
  }
}

interface CapturedRoute {
  kind: string
  path: string
  handler: (req: unknown, res: unknown) => Promise<unknown>
}

function fakeReq(init: { method?: string; url?: string; body?: unknown; rawBody?: string } = {}): unknown {
  const payload = init.rawBody !== undefined
    ? Buffer.from(init.rawBody)
    : init.body === undefined ? undefined : Buffer.from(JSON.stringify(init.body))
  return {
    method: init.method ?? 'GET',
    url: init.url ?? '/',
    headers: { host: '127.0.0.1:3082' },
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      if (payload !== undefined) yield payload
    },
  }
}

async function call(mount: Stage4Mount, path: string, init: { method?: string; url?: string; body?: unknown; rawBody?: string } = {}): Promise<{ status?: number; body?: Record<string, unknown> }> {
  const route = mount.routes.get(path)
  expect(route, '未注册路由 ' + path).toBeDefined()
  const state: { status?: number; body?: Record<string, unknown> } = {}
  const res = {
    writeHead(status: number) { state.status = status },
    end(body?: string) {
      state.body = body === undefined ? undefined : JSON.parse(body) as Record<string, unknown>
      ;(state as { writableEnded?: boolean }).writableEnded = true
    },
    on() {},
    get writableEnded() { return (state as { writableEnded?: boolean }).writableEnded === true },
  }
  await route!.handler(fakeReq(init), res)
  return state
}

interface MountOptions {
  home: string
  profilePath?: string
  envPending?: boolean
  toolsPending?: boolean
  withSettings?: boolean
  defaultPath?: string
  config?: Record<string, unknown>
  initialSettings?: Record<string, unknown>
}

interface Stage4Mount {
  home: string
  routes: Map<string, CapturedRoute>
  sections: Map<string, { name: string; text: string }>
  updateSettings(patch: Record<string, unknown>): Promise<void>
  fireEnv(): void
  provideTools(): void
  emitCleanup(event: unknown): void
  isSubscribed(name: string): boolean
  cleanup(): void
}

function mountStage4(options: MountOptions): Stage4Mount {
  stage4.bridge.createCount = 0
  stage4.bridge.maintenanceCalls = 0
  stage4.watcher.created = 0
  stage4.watcher.watches = []
  stage4.watcher.instance = undefined
  stage4.bridge.startError = undefined
  stage4.bridge.gate = undefined
  stage4.bridge.stopGate = undefined
  stage4.bridge.deps = undefined
  process.env.DSH_HOME = options.home

  const routes = new Map<string, CapturedRoute>()
  const sections = new Map<string, { name: string; text: string }>()
  const settingsStore: Record<string, unknown> = { ...(options.initialSettings ?? {}) }
  const listeners = new Map<string, Set<(...args: unknown[]) => unknown>>()
  const effects: Array<() => unknown> = []
  const eventDisposers: Array<() => void> = []
  const envCallbacks: Array<() => void> = []
  const toolsCallbacks: Array<() => void> = []
  const errors: unknown[] = []
  let envReady = false
  let toolsReady = options.toolsPending !== true
  let cleaned = false
  const profileContext = options.profilePath === undefined ? undefined : { patchPath: options.profilePath }
  const withSettings = options.withSettings !== false

  const on = (name: string, listener: (...args: unknown[]) => unknown): (() => void) => {
    let set = listeners.get(name)
    if (set === undefined) {
      set = new Set()
      listeners.set(name, set)
    }
    set.add(listener)
    let disposed = false
    const dispose = (): void => {
      if (disposed) return
      disposed = true
      listeners.get(name)?.delete(listener)
    }
    eventDisposers.push(dispose)
    return dispose
  }
  const effect = (fn: () => unknown): unknown => {
    const cleanup = fn()
    if (typeof cleanup === 'function') effects.push(cleanup as () => unknown)
    return cleanup
  }
  const emit = (name: string, ...args: unknown[]): void => {
    for (const listener of [...(listeners.get(name) ?? [])]) listener(...args)
  }
  const settings = {
    describe: () => [{ ns: 'codegraph', value: { ...settingsStore } }],
    update: async (_ns: string, patch: Record<string, unknown>) => {
      Object.assign(settingsStore, patch)
      emit('loader/volatile-update')
    },
    configure: () => () => {},
  }
  const systemPrompt = {
    section(section: { name: string; text: string }) {
      sections.set(section.name, section)
      return () => { sections.delete(section.name) }
    },
  }
  const tools = {
    getAll: () => [],
    register: () => () => {},
  }
  const base = { events: { on }, on, effect }
  const sub = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ ...base, ...extra })
  const ctx = {
    ...base,
    get: (name: string): unknown => {
      if (name === 'profileContext') return profileContext
      if (name === 'settings') return withSettings ? settings : undefined
      if (name === 'tools') return toolsReady ? tools : undefined
      if (name === 'dshEnvReady') return envReady ? {} : undefined
      if (name === 'loader' && options.envPending === true) {
        return { entries: () => [{ options: { id: 'env-manager', name: '@hyzyn/dsh-env' } }] }
      }
      return undefined
    },
    inject(names: string[], callback: (context: unknown) => unknown): void {
      const run = (extra: Record<string, unknown>): void => {
        try {
          const returned = callback(sub(extra))
          if (typeof returned === 'function') effects.push(returned as () => unknown)
        } catch (error) {
          errors.push(error)
        }
      }
      if (names.includes('settings') && withSettings) run({ settings })
      if (names.includes('webServer')) {
        run({
          webServer: {
            register(route: CapturedRoute) {
              routes.set(route.path, route)
              return () => { routes.delete(route.path) }
            },
          },
        })
      }
      if (names.includes('systemPrompt')) run({ systemPrompt })
      if (names.includes('workspaceRegistry')) run({ workspaceRegistry: { list: () => [] } })
      if (names.includes('sessions')) run({ sessions: { list: () => [] } })
      if (names.includes('dshEnvReady')) {
        if (envReady) {
          try { callback() } catch (error) { errors.push(error) }
        } else {
          envCallbacks.push(callback)
        }
      }
      if (names.includes('tools')) {
        if (toolsReady) {
          try { callback() } catch (error) { errors.push(error) }
        } else {
          toolsCallbacks.push(callback)
        }
      }
    },
  }
  type ApplyArgs = Parameters<typeof apply>
  apply(ctx as unknown as ApplyArgs[0], {
    command: stubCommand,
    defaultPath: options.defaultPath ?? options.home,
    ...options.config,
  } as ApplyArgs[1])

  return {
    home: options.home,
    routes,
    sections,
    updateSettings: async (patch) => { await settings.update('codegraph', patch) },
    fireEnv: () => {
      envReady = true
      const callbacks = envCallbacks.splice(0)
      for (const callback of callbacks) {
        try { callback() } catch (error) { errors.push(error) }
      }
    },
    provideTools: () => {
      toolsReady = true
      const callbacks = toolsCallbacks.splice(0)
      for (const callback of callbacks) {
        try { callback() } catch (error) { errors.push(error) }
      }
    },
    emitCleanup: (event) => { emit('worktree/cleanup', event) },
    isSubscribed: (name) => (listeners.get(name)?.size ?? 0) > 0,
    cleanupAsync: async () => {
      await Promise.all(runCleanup())
    },
    cleanup: () => {
      void runCleanup()
    },
  }
  function runCleanup(): unknown[] {
    if (cleaned) return []
    cleaned = true
    const results: unknown[] = []
    for (const cleanup of effects.splice(0).reverse()) {
      try { results.push(cleanup()) } catch { /* 测试收尾 */ }
    }
    for (const dispose of eventDisposers.splice(0)) {
      try { dispose() } catch { /* 测试收尾 */ }
    }
    if (originalDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalDshHome
    return results
  }
}

function externalRowFile(): string {
  return [
    '# profile',
    '- insert:',
    '    - id: manual-cg',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: codegraph',
    '        cwd: /manual/project',
    '',
  ].join('\n')
}

describe('阶段 4：bridge-only 装配与旧托管行迁移', () => {
  it('enabled=false：不注册路由、不发布提示、不迁移也不写 profile、不创建 bridge', async () => {
    const home = createHome('disabled')
    const patchFile = join(home, 'cordis.patch.yml')
    const before = ['# profile', ...OWN_BLOCK_LINES, ''].join('\n')
    writeFileSync(patchFile, before)
    const mount = mountStage4({ home, config: { enabled: false } })
    try {
      expect([...mount.routes.keys()]).toEqual([])
      expect(mount.sections.size).toBe(0)
      expect(stage4.bridge.createCount).toBe(0)
      expect(readFileSync(patchFile, 'utf8')).toBe(before)
    } finally {
      mount.cleanup()
    }
  })

  it('external-row：不写文件、bridge 不启动、blockedReason 明确；清理后可重试恢复', async () => {
    const home = createHome('external')
    const patchFile = join(home, 'cordis.patch.yml')
    const before = externalRowFile()
    writeFileSync(patchFile, before)
    const mount = mountStage4({ home })
    try {
      let body: Record<string, unknown> | undefined
      await waitFor(async () => {
        body = (await call(mount, '/api/dsh-codegraph/default-path')).body
        return body?.blockedReason !== undefined
      })
      expect(body?.migration).toMatchObject({ status: 'external-row', changed: false })
      const reason = String(body?.blockedReason ?? '')
      expect(reason).toContain('区块外')
      expect(reason).toContain(patchFile)
      expect(reason).toContain('manual-cg')
      expect(reason).toContain('/manual/project')
      expect(String((body?.mcpTools as { reason?: string }).reason)).toContain('阻断')
      expect(stage4.bridge.starts).toBe(0)
      expect(mount.isSubscribed('worktree/cleanup')).toBe(false)
      expect(readFileSync(patchFile, 'utf8')).toBe(before)

      // 用户处理掉外部行后，保存设置触发新一轮迁移与启动。
      writeFileSync(patchFile, '# clean now\n')
      const retried = await call(mount, '/api/dsh-codegraph/settings', { method: 'POST', body: { announceToAgent: true } })
      expect(retried.status).toBe(200)
      expect(retried.body?.blockedReason).toBeUndefined()
      expect((retried.body?.migration as { status?: string } | undefined)?.status).toBe('clean')
      await waitFor(() => stage4.bridge.starts >= 1)
      expect(mount.isSubscribed('worktree/cleanup')).toBe(true)
    } finally {
      mount.cleanup()
    }
  })

  it('parse-error：不写文件、bridge 不启动、blockedReason 带解析错误', async () => {
    const home = createHome('parse')
    const patchFile = join(home, 'cordis.patch.yml')
    const before = ['# profile', OWN_START, '- insert:', '    - id: x', ''].join('\n')
    writeFileSync(patchFile, before)
    const mount = mountStage4({ home })
    try {
      let body: Record<string, unknown> | undefined
      await waitFor(async () => {
        body = (await call(mount, '/api/dsh-codegraph/default-path')).body
        return body?.blockedReason !== undefined
      })
      expect(body?.migration).toMatchObject({ status: 'parse-error', changed: false })
      expect(String((body?.migration as { error?: string }).error)).toMatch(/缺少结束标记/)
      expect(String(body?.blockedReason)).toContain('解析补丁文件失败')
      expect(stage4.bridge.starts).toBe(0)
      expect(readFileSync(patchFile, 'utf8')).toBe(before)
    } finally {
      mount.cleanup()
    }
  })

  it('write-error：不写文件、bridge 不启动、blockedReason 带写入失败', async () => {
    const home = createHome('write')
    const patchFile = join(home, 'cordis.patch.yml')
    const before = ['# profile', ...OWN_BLOCK_LINES, ''].join('\n')
    writeFileSync(patchFile, before)
    stage4.migrationOverride.next = async (input) => ({
      status: 'write-error',
      changed: false,
      patchFile: input.patchFile,
      files: [],
      error: 'disk full',
      warnings: [],
    })
    const mount = mountStage4({ home })
    try {
      let body: Record<string, unknown> | undefined
      await waitFor(async () => {
        body = (await call(mount, '/api/dsh-codegraph/default-path')).body
        return body?.blockedReason !== undefined
      })
      expect(body?.migration).toMatchObject({ status: 'write-error', error: 'disk full' })
      expect(String(body?.blockedReason)).toContain('迁移旧托管行写入失败')
      expect(stage4.bridge.starts).toBe(0)
      expect(readFileSync(patchFile, 'utf8')).toBe(before)
    } finally {
      stage4.migrationOverride.next = undefined
      mount.cleanup()
    }
  })

  it('mcpIntegration=false：仍迁移 home/profile 两层旧块与停用 dsh-mcp 行，但不启动 bridge', async () => {
    const home = createHome('layers')
    const profilePath = join(home, 'profile.patch.yml')
    const homeLayer = join(home, 'cordis.patch.yml')
    const profileBefore = [
      '# profile layer',
      ...OWN_BLOCK_LINES,
      '',
      '- insert:',
      '    - id: keep-other',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: other',
      '        cwd: /other',
      '',
    ].join('\n')
    const homeBefore = [
      '# home layer',
      ...OWN_BLOCK_LINES,
      '',
      DSH_START,
      '- insert:',
      '    - id: mcp-cg',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: codegraph',
      '        cwd: /app',
      DSH_END,
      '',
    ].join('\n')
    writeFileSync(profilePath, profileBefore)
    writeFileSync(homeLayer, homeBefore)
    const mount = mountStage4({ home, profilePath, config: { mcpIntegration: false } })
    try {
      let body: Record<string, unknown> | undefined
      await waitFor(async () => {
        body = (await call(mount, '/api/dsh-codegraph/default-path')).body
        return body?.migration !== undefined
      })
      expect(body?.migration).toMatchObject({ status: 'migrated', changed: true })
      expect((body?.migration as { files?: Array<{ role: string }> }).files?.map((file) => file.role).sort()).toEqual(['home', 'profile'])
      const profileAfter = readFileSync(profilePath, 'utf8')
      const homeAfter = readFileSync(homeLayer, 'utf8')
      expect(profileAfter).not.toContain(OWN_START)
      expect(profileAfter).toContain('keep-other')
      expect(homeAfter).not.toContain(OWN_START)
      expect(homeAfter).toContain('mcp-cg')
      expect(homeAfter).toContain('disabled: true')
      expect(stage4.bridge.starts).toBe(0)
      expect(mount.isSubscribed('worktree/cleanup')).toBe(false)
      expect(body?.mcpTools).toMatchObject({ tools: 0 })
      expect(String((body?.mcpTools as { reason?: string }).reason)).toContain('mcpIntegration=false')

      // 重新开启 MCP 集成后才启动 bridge。
      const enabled = await call(mount, '/api/dsh-codegraph/settings', { method: 'POST', body: { mcpIntegration: true } })
      expect(enabled.status).toBe(200)
      await waitFor(() => stage4.bridge.starts >= 1)
      expect(mount.isSubscribed('worktree/cleanup')).toBe(true)
    } finally {
      mount.cleanup()
    }
  })

  it('env 等待中切换设置：取消旧等待，过期 env 回调不会启动 bridge；重新开启后才 start', async () => {
    const home = createHome('env')
    const mount = mountStage4({ home, envPending: true })
    try {
      let body: Record<string, unknown> | undefined
      await waitFor(async () => {
        body = (await call(mount, '/api/dsh-codegraph/default-path')).body
        return body?.migration !== undefined
      })
      expect(stage4.bridge.starts).toBe(0)
      expect(mount.isSubscribed('worktree/cleanup')).toBe(true)

      const disabled = await call(mount, '/api/dsh-codegraph/settings', { method: 'POST', body: { mcpIntegration: false } })
      expect(disabled.status).toBe(200)
      await waitFor(() => !mount.isSubscribed('worktree/cleanup'))
      expect(stage4.bridge.starts).toBe(0)

      // 旧的 env 回调迟到：代数已失效，不能启动 bridge。
      mount.fireEnv()
      await sleep(60)
      expect(stage4.bridge.starts).toBe(0)

      // env 就绪已经发生；重新开启后无需再等 env，直接启动。
      const enabled = await call(mount, '/api/dsh-codegraph/settings', { method: 'POST', body: { mcpIntegration: true } })
      expect(enabled.status).toBe(200)
      await waitFor(() => stage4.bridge.starts === 1)
    } finally {
      mount.cleanup()
    }
  })

  it('宿主 tools 服务晚于插件就绪：等待就绪后才 start，不会把竞态写成启动失败', async () => {
    const home = createHome('tools-late')
    const mount = mountStage4({ home, toolsPending: true })
    try {
      let body: Record<string, unknown> | undefined
      await waitFor(async () => {
        body = (await call(mount, '/api/dsh-codegraph/default-path')).body
        return body?.migration !== undefined
      })
      await sleep(60)
      expect(stage4.bridge.starts).toBe(0)
      expect(stage4.bridge.status.state).toBe('stopped')
      expect(mount.isSubscribed('worktree/cleanup')).toBe(true)

      mount.provideTools()
      await waitFor(() => stage4.bridge.starts === 1)
      expect(stage4.bridge.starts).toBe(1)
      expect(stage4.bridge.status.state).toBe('ready')
    } finally {
      mount.cleanup()
    }
  })

  it('tools 等待中关闭 MCP 集成：取消旧等待；tools 迟到不启动，重新开启后才 start', async () => {
    const home = createHome('tools-cancel')
    const mount = mountStage4({ home, toolsPending: true })
    try {
      let body: Record<string, unknown> | undefined
      await waitFor(async () => {
        body = (await call(mount, '/api/dsh-codegraph/default-path')).body
        return body?.migration !== undefined
      })
      const disabled = await call(mount, '/api/dsh-codegraph/settings', { method: 'POST', body: { mcpIntegration: false } })
      expect(disabled.status).toBe(200)
      await waitFor(() => !mount.isSubscribed('worktree/cleanup'))
      expect(stage4.bridge.starts).toBe(0)

      mount.provideTools()
      await sleep(60)
      expect(stage4.bridge.starts).toBe(0)

      const enabled = await call(mount, '/api/dsh-codegraph/settings', { method: 'POST', body: { mcpIntegration: true } })
      expect(enabled.status).toBe(200)
      await waitFor(() => stage4.bridge.starts === 1)
      expect(stage4.bridge.status.state).toBe('ready')
    } finally {
      mount.cleanup()
    }
  })

  it('启动途中设置变更：过期启动收尾后由新 pass 收敛到 stopped，不留下 ready', async () => {
    const home = createHome('inflight')
    const mount = mountStage4({ home })
    try {
      await waitFor(() => stage4.bridge.starts >= 1)
      let release!: () => void
      stage4.bridge.gate = new Promise<void>((resolve) => { release = resolve })
      const first = call(mount, '/api/dsh-codegraph/settings', { method: 'POST', body: { announceToAgent: false } })
      await waitFor(() => stage4.bridge.starts >= 2)
      const second = call(mount, '/api/dsh-codegraph/settings', { method: 'POST', body: { mcpIntegration: false } })
      await sleep(40)
      release()
      const [firstResult, secondResult] = await Promise.all([first, second])
      expect(firstResult.status).toBe(200)
      expect(secondResult.status).toBe(200)
      await waitFor(() => stage4.bridge.status.state === 'stopped')
      expect(stage4.bridge.status.state).toBe('stopped')
      expect(stage4.bridge.stops).toBeGreaterThanOrEqual(1)
    } finally {
      stage4.bridge.gate = undefined
      mount.cleanup()
    }
  })

  it('autoIndex=false：worktree removed 仍删除 .codegraph，但不自动 watch/HEAD 自动写；卸载回收订阅', async () => {
    const home = createHome('autoidx')
    const worktree = join(stage4Sandbox, 'wt-' + Date.now())
    mkdirSync(worktree, { recursive: true })
    mkdirSync(join(worktree, '.git'))
    writeFileSync(join(worktree, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    mkdirSync(join(worktree, '.codegraph'))
    writeFileSync(join(worktree, '.codegraph', 'codegraph.db'), validIndexDb())
    const indexed = join(stage4Sandbox, 'indexed-' + Date.now())
    mkdirSync(join(indexed, '.git'), { recursive: true })
    writeFileSync(join(indexed, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    mkdirSync(join(indexed, '.codegraph'))
    writeFileSync(join(indexed, '.codegraph', 'codegraph.db'), validIndexDb())
    const mount = mountStage4({ home, config: { autoIndex: false, defaultPath: indexed } })
    try {
      await waitFor(() => mount.isSubscribed('worktree/cleanup'))
      // autoIndex=false 时 lifecycle 仍装配（worktree 清理需要），但 checkout watcher 不启动。
      expect(stage4.watcher.created).toBe(1)
      const defaultPath = await call(mount, '/api/dsh-codegraph/default-path')
      expect(defaultPath.status).toBe(200)
      expect(defaultPath.body?.autoIndex).toBe(false)
      expect(stage4.watcher.watches).toEqual([])
      const deps = stage4.bridge.deps
      await expect(deps!.beforeCall!({
        name: 'mcp__codegraph__codegraph_explore',
        args: { query: 'q', projectPath: indexed },
        projectPath: indexed,
      })).resolves.toBeUndefined()
      expect(stage4.watcher.watches).toEqual([])

      // DSH confirmed removed：即使 autoIndex=false，残留 .codegraph 也必须清理。
      mount.emitCleanup({ sessionId: 's1', path: worktree, cleanup: { revision: 1, status: 'scheduled' } })
      // scheduled 清理期间：MCP 调用最终复核拒绝进入上游（beforeCall / afterAcquire 都拦住）。
      await expect(deps!.beforeCall!({
        name: 'mcp__codegraph__codegraph_explore',
        args: { query: 'q', projectPath: worktree },
        projectPath: worktree,
      })).rejects.toThrow()
      expect(() => deps!.afterAcquire!({
        name: 'mcp__codegraph__codegraph_explore',
        args: { query: 'q', projectPath: worktree },
        projectPath: worktree,
      })).toThrow()
      mount.emitCleanup({ sessionId: 's1', path: worktree, cleanup: { revision: 1, status: 'removed' } })
      await waitFor(() => !existsSync(join(worktree, '.codegraph')))
      expect(existsSync(join(worktree, '.codegraph', 'codegraph.db'))).toBe(false)
      // pending 已清：beforeCall 不再因「正在清理」失败；autoIndex=false 也不会自动 init。
      await expect(deps!.beforeCall!({
        name: 'mcp__codegraph__codegraph_explore',
        args: { query: 'q', projectPath: worktree },
        projectPath: worktree,
      })).resolves.toBeUndefined()
    } finally {
      mount.cleanup()
    }
    expect(mount.isSubscribed('worktree/cleanup')).toBe(false)
  })

  it('bridge 超时取 indexTimeoutMs（0 映射到上限），并暴露接线观察信号与 autoIndex 提示', async () => {
    const home = createHome('timeout')
    const mount = mountStage4({ home, config: { indexTimeoutMs: 12_345 } })
    try {
      await waitFor(() => stage4.bridge.starts >= 1)
      expect(stage4.bridge.deps?.toolCallTimeoutMs).toBe(12_345)
      expect(typeof stage4.bridge.deps?.beforeCall).toBe('function')
      expect(typeof stage4.bridge.deps?.afterAcquire).toBe('function')
      await waitFor(() => mount.sections.has('plugin:dsh-codegraph:usage'))
      expect(mount.sections.get('plugin:dsh-codegraph:usage')?.text).toContain('Auto-index: on')
      const status = await call(mount, '/api/dsh-codegraph/default-path')
      expect(typeof status.body?.watchedRoots).toBe('number')
      expect((status.body?.bridge as Record<string, unknown>).state).toBe('ready')
    } finally {
      mount.cleanup()
    }

    const home2 = createHome('timeout-zero')
    const mount2 = mountStage4({ home: home2, config: { indexTimeoutMs: 0, autoIndex: false } })
    try {
      await waitFor(() => stage4.bridge.starts >= 1)
      expect(stage4.bridge.deps?.toolCallTimeoutMs).toBe(2_147_483_647)
      await waitFor(() => mount2.sections.has('plugin:dsh-codegraph:usage'))
      expect(mount2.sections.get('plugin:dsh-codegraph:usage')?.text).toContain('Auto-index: off')
    } finally {
      mount2.cleanup()
    }
  })

  it('afterAcquire 用同一 call 复核准入根/库：pending 清除后，准入时索引已消失的旧调用仍被拒', async () => {
    const home = createHome('acquire')
    const repo = join(stage4Sandbox, 'acquire-' + Date.now())
    mkdirSync(join(repo, '.git'), { recursive: true })
    writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    mkdirSync(join(repo, '.codegraph'), { recursive: true })
    writeFileSync(join(repo, '.codegraph', 'codegraph.db'), validIndexDb())
    const mount = mountStage4({ home, config: { autoIndex: false, defaultPath: repo } })
    try {
      await waitFor(() => mount.isSubscribed('worktree/cleanup'))
      const deps = stage4.bridge.deps!
      const call = {
        name: 'mcp__codegraph__codegraph_explore',
        args: { query: 'q', projectPath: repo },
        projectPath: repo,
      }
      await deps.beforeCall!(call)
      expect(() => deps.afterAcquire!(call)).not.toThrow()
      expect(() => deps.afterAcquire!({ ...call, signal: AbortSignal.abort() })).toThrow()

      mount.emitCleanup({ sessionId: 's1', path: repo, cleanup: { revision: 1, status: 'scheduled' } })
      expect(() => deps.afterAcquire!(call)).toThrow()
      mount.emitCleanup({ sessionId: 's1', path: repo, cleanup: { revision: 1, status: 'removed' } })
      await waitFor(() => !existsSync(join(repo, '.codegraph')))
      // 等 pending 清除：新的 beforeCall 通过；但旧 call 的准入根已消失，仍必须被拒。
      await waitFor(async () => {
        try {
          await deps.beforeCall!({ ...call, args: { query: 'next', projectPath: repo } })
          return true
        } catch {
          return false
        }
      })
      expect(() => deps.afterAcquire!(call)).toThrow(/索引根或索引库已变化/)
    } finally {
      mount.cleanup()
    }
  })

  it('plugin lifecycle 卸载 cleanup 返回 Promise：await bridge.stop 后才结算', async () => {
    const home = createHome('shutdown-await')
    const mount = mountStage4({ home })
    let releaseStop!: () => void
    stage4.bridge.stopGate = new Promise<void>((resolve) => { releaseStop = resolve })
    let settled = false
    try {
      await waitFor(() => stage4.bridge.starts >= 1)
      const pending = mount.cleanupAsync().then(() => { settled = true })
      await sleep(10)
      expect(stage4.bridge.stops).toBeGreaterThan(0)
      expect(settled).toBe(false)
      releaseStop()
      await pending
      expect(settled).toBe(true)
    } finally {
      releaseStop()
      stage4.bridge.stopGate = undefined
      await mount.cleanupAsync()
    }
  })

  it('pending 清理期间被跳过 HEAD 检查的 watched root：retained 后补一次检查', async () => {
    const home = createHome('pending-head')
    const repo = join(stage4Sandbox, 'pending-head-' + Date.now())
    mkdirSync(join(repo, '.git'), { recursive: true })
    writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    mkdirSync(join(repo, '.codegraph'), { recursive: true })
    writeFileSync(join(repo, '.codegraph', 'codegraph.db'), validIndexDb())
    const logFile = join(stage4Sandbox, 'pending-head-status-' + Date.now() + '.log')
    writeFileSync(logFile, '')
    const cli = writeStubCli(stage4Sandbox, 'pending-head-cli-' + Date.now(), [
      'const args = process.argv.slice(2)',
      "if (args[0] === '--version') { console.log('1.6.7'); process.exit(0) }",
      "if (args[0] === 'status') {",
      '  const target = args[args.length - 1]',
      '  fs.appendFileSync(' + JSON.stringify(logFile) + ", 'status\\n')",
      "  console.log(JSON.stringify({ initialized: true, projectPath: target, pendingChanges: { added: 0, modified: 0, removed: 0 }, version: '1.6.7', index: { builtWithVersion: '1.6.7', builtWithExtractionVersion: 25, currentExtractionVersion: 25, reindexRecommended: false } }))",
      '  process.exit(0)',
      '}',
      "console.log('ok')",
    ].join('\n'))
    const countStatus = (): number => readFileSync(logFile, 'utf8').split('\n').filter((line) => line !== '').length
    const mount = mountStage4({ home, config: { command: cli, autoIndex: true, defaultPath: repo } })
    try {
      await waitFor(() => mount.isSubscribed('worktree/cleanup') && stage4.bridge.status.state === 'ready')
      const deps = stage4.bridge.deps!
      const call = {
        name: 'mcp__codegraph__codegraph_explore',
        args: { query: 'q', projectPath: repo },
        projectPath: repo,
      }
      await deps.beforeCall!(call)
      const watcher = stage4.watcher.instance!
      await waitFor(() => watcher.watchedRoots().length > 0)
      // 建立 HEAD 基线，并等 beforeCall 的 ensureReady status 落盘计数。
      await watcher.checkNow(repo)
      const before = countStatus()
      expect(before).toBeGreaterThan(0)

      mount.emitCleanup({ sessionId: 's1', path: repo, cleanup: { revision: 1, status: 'scheduled' } })
      writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/feature\n')
      await watcher.checkNow(repo)
      // pending 期间 watcher 已推进 lastHead，但 HEAD 维护被跳过（无新增 status）。
      await sleep(80)
      expect(countStatus()).toBe(before)

      mount.emitCleanup({ sessionId: 's1', path: repo, cleanup: { revision: 1, status: 'retained' } })
      // retained 清 pending 后对仍被 watch 的 root 补一次 HEAD 检查（grace 后 status）。
      await waitFor(() => countStatus() > before, 6_000)
    } finally {
      mount.cleanup()
    }
  })

  it('config fallback（无 settings 服务）：仍走同一 refreshBridge 完成迁移并启动', async () => {
    const home = createHome('fallback')
    const patchFile = join(home, 'cordis.patch.yml')
    writeFileSync(patchFile, ['# profile', ...OWN_BLOCK_LINES, ''].join('\n'))
    const mount = mountStage4({ home, withSettings: false })
    try {
      let body: Record<string, unknown> | undefined
      await waitFor(async () => {
        body = (await call(mount, '/api/dsh-codegraph/default-path')).body
        return body?.migration?.status === 'migrated' && stage4.bridge.starts >= 1
      })
      expect(body?.migration).toMatchObject({ status: 'migrated' })
      expect(readFileSync(patchFile, 'utf8')).not.toContain(OWN_START)
      expect(stage4.bridge.status.state).toBe('ready')
    } finally {
      mount.cleanup()
    }
  })

  it('/default-path POST 只切 GUI 当前项目：迟到的 volatile 事件也不触发迁移/bridge 重启', async () => {
    const home = createHome('defaultpath')
    const other = join(stage4Sandbox, 'other-project-' + Date.now())
    mkdirSync(other, { recursive: true })
    const mount = mountStage4({ home })
    try {
      await waitFor(() => stage4.bridge.starts >= 1)
      const before = stage4.bridge.starts
      const response = await call(mount, '/api/dsh-codegraph/default-path', {
        method: 'POST',
        body: { path: other, followSession: false },
      })
      expect(response.status).toBe(200)
      expect(response.body?.defaultPath).toBe(other)
      expect(response.body?.effectivePath).toBe(other)
      await sleep(30)
      expect(stage4.bridge.starts).toBe(before)
      // 模拟宿主在 POST 返回后才派发 volatile 事件：runtime.current 已是新路径，仍不应碰 MCP。
      await mount.updateSettings({})
      await sleep(30)
      expect(stage4.bridge.starts).toBe(before)
      expect(mount.isSubscribed('worktree/cleanup')).toBe(true)
    } finally {
      mount.cleanup()
    }
  })

  it('/settings 白名单：旧字段/未知字段/非布尔值/空对象一律 400 且不落库', async () => {
    const home = createHome('whitelist')
    const mount = mountStage4({ home })
    try {
      for (const oldKey of ['mcpScope', 'followSession', 'maxMcpProcesses', 'idleRecycleMinutes', 'autoReindex']) {
        const rejected = await call(mount, '/api/dsh-codegraph/settings', { method: 'POST', body: { [oldKey]: true } })
        expect(rejected.status, oldKey).toBe(400)
        expect(String(rejected.body?.error), oldKey).toContain('缺少可写字段')
      }
      const unknown = await call(mount, '/api/dsh-codegraph/settings', { method: 'POST', body: { announceToAgent: true, wut: 1 } })
      expect(unknown.status).toBe(400)
      expect(String(unknown.body?.error)).toContain('不支持的设置字段')
      const badType = await call(mount, '/api/dsh-codegraph/settings', { method: 'POST', body: { mcpIntegration: 'yes' } })
      expect(badType.status).toBe(400)
      expect(String(badType.body?.error)).toContain('布尔值')
      const empty = await call(mount, '/api/dsh-codegraph/settings', { method: 'POST', body: {} })
      expect(empty.status).toBe(400)
      expect(String(empty.body?.error)).toContain('缺少可写字段')
    } finally {
      mount.cleanup()
    }
  })
})
