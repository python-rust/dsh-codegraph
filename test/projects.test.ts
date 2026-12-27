import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { rmStubDir, writeStubCli } from './stub-cli.js'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/index.js'
import { createProjectRegistry, MISSING_ARCHIVE_MS, TRASH_LIMIT, TRASH_RETENTION_MS } from '../src/project-registry.js'


/*
 * 隔离（CG68 同类）：本文件真的调用 `apply()`，它的兜底 effect 会按 `dshHome()`
 * 读写 `$DSH_HOME/cordis.patch.yml`。不隔离时那就是用户**真实**的
 * `~/.dsh/cordis.patch.yml`——用例把 `defaultPath` 指向本文件造的临时项目（跑完即删），
 * 插件随即把托管行的 `cwd` 写成那个路径，于是 `pnpm test` 每跑一次就把真机配置弄脏。
 *
 * 写法与 `cli-route.test.ts` / `adoption.test.ts` 同一套。**必须在 `apply()` 之前设好**
 * （`dshHome()` 每次调用现读 `process.env`，所以 `beforeAll` 早于任何用例即可）。
 */
const originalDshHome = process.env.DSH_HOME
const isolatedHome = mkdtempSync(join(tmpdir(), 'dsh-cg-projects-home-'))

beforeAll(() => {
  process.env.DSH_HOME = isolatedHome
})

afterAll(() => {
  if (originalDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalDshHome
  rmSync(isolatedHome, { recursive: true, force: true })
})

/*
 * P2「已索引项目列表 + 一键切换」。
 *
 * 这一层的价值在**列表里有什么、没有什么**，而两者写错都不会报错：
 *   - 少登记 → 用户找不到自己上周那个仓库（功能白做）；
 *   - 多登记 → 列出一堆无关目录，或者更糟：把未索引目录当成可切换目标；
 *   - 不归并 → monorepo 子目录和仓库根各占一行，切哪个才对？
 *
 * 数据源只用「界内」的（活跃会话 + 插件观察到的 cwd），所以用例也按这个边界设计。
 */

/**
 * 挂载并捕获路由；`sessions` 服务可选（用来验 seed）。
 *
 * `command` 默认指向一个回显固定 JSON 的 stub：真 `codegraph status --json` 在临时目录上
 * 会失败（无索引 → 非零退出），而 `/status` 路由**只有成功时**才登记项目——用真 CLI
 * 会让「查过状态进列表」这条用例假红。
 *
 * stub 的**形态**交给共享的 `writeStubCli`：POSIX 上带 shebang 的 `.mjs` + 0o755，
 * Windows 上 `.cmd` shim + `.js`。这里原本自己内联写 `.mjs` + `chmod`，而 Windows
 * 既没有可执行位、也不认 shebang，直接 spawn 报 `EFTYPE`（win-arm64 真机实测）——
 * `/status` 整个失败，项目永远进不了列表，两条用例因此红。
 *
 * 这个文件当年把症状当成了「win32 上慢」并放了个 60s 超时（见下面那条用例），
 * 其实是 spawn 根本起不来；`cli-surface` / `auto-reindex` / `agent-created-mode`
 * 早已迁到 `writeStubCli`，只漏了这里。
 */
function mount(opts: { defaultPath: string; sessions?: unknown[] } = { defaultPath: '/tmp' }) {
  const stubDir = mkdtempSync(join(tmpdir(), 'cg-proj-stub-'))
  const stub = writeStubCli(stubDir, 'cg-stub', `
const args = process.argv.slice(2)
if (args[0] === '--version') { process.stdout.write('1.6.0'); process.exit(0) }
if (args[0] === 'status') {
  const target = args[args.length - 1]
  process.stdout.write(JSON.stringify({ initialized: true, projectPath: target, version: '1.6.0', lastIndexed: '2026-12-21T00:00:00.000Z', index: { reindexRecommended: false } }))
  process.exit(0)
}
process.stdout.write(JSON.stringify({ initialized: true, index: { reindexRecommended: false } }))
`)
  const routes = new Map<string, { handler: (req: unknown, res: unknown) => Promise<unknown> }>()
  const base = { effect: (fn: () => unknown) => fn(), on: () => () => {} }
  const ctx = {
    ...base,
    inject(names: string[], callback: (sub: unknown) => void) {
      // sessions 只在提供时才注入，否则那段 effect 整体跳过（真实宿主缺服务也是这个效果）。
      // settings 恒提供：0.4 的 base 组合必有 dsh-settings，插件不再有"无 settings"的兜底启动路径。
      const delivered = names.filter((n) => n === 'webServer' || n === 'settings' || (n === 'sessions' && opts.sessions !== undefined))
      if (delivered.length === 0) return
      const sub: Record<string, unknown> = { ...base }
      if (delivered.includes('settings')) {
        sub.settings = {
          describe: () => [{ ns: 'codegraph', value: { defaultPath: opts.defaultPath } }],
          update: async () => {},
          configure: () => () => {},
        }
      }
      if (delivered.includes('webServer')) {
        sub.webServer = {
          register(route: { path: string; handler: (req: unknown, res: unknown) => Promise<unknown> }) {
            routes.set(route.path, route)
            return () => {}
          },
        }
      }
      if (delivered.includes('sessions')) sub.sessions = { list: () => opts.sessions ?? [] }
      callback(sub)
    },
  }
  apply(ctx as never, { command: stub, defaultPath: opts.defaultPath, announceToAgent: false, usageGuidance: false })
  const call = async (path: string, init: { method?: string; url?: string; body?: unknown } = {}) => {
    const state: { status?: number; body?: Record<string, unknown> } = {}
    const res = {
      writeHead(status: number) { state.status = status },
      end(body?: string) { state.body = body === undefined ? undefined : JSON.parse(body) },
      on() {},
      get writableEnded() { return true },
    }
    const payload = init.body === undefined ? undefined : Buffer.from(JSON.stringify(init.body))
    await routes.get(path)?.handler({
      method: init.method ?? 'GET',
      url: init.url ?? path,
      headers: { host: '127.0.0.1:3080' },
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() { if (payload !== undefined) yield payload },
    }, res)
    return state
  }
  /** 非回环来源（验证 loopback 门禁）。 */
  const callRemote = async (path: string) => {
    const state: { status?: number; body?: Record<string, unknown> } = {}
    const res = {
      writeHead(status: number) { state.status = status },
      end(body?: string) { state.body = body === undefined ? undefined : JSON.parse(body) },
      on() {},
      get writableEnded() { return true },
    }
    await routes.get(path)?.handler({
      method: 'GET', url: path, headers: { host: '127.0.0.1:3080' },
      socket: { remoteAddress: '10.0.0.9' }, async *[Symbol.asyncIterator]() {},
    }, res)
    return state
  }
  return { call, callRemote }
}

/** 造一个已索引项目：codegraph.db 按真实 SQLite 文件头规模（≥100 字节）写入。 */
function indexedProject(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  mkdirSync(join(dir, '.codegraph'), { recursive: true })
  writeFileSync(join(dir, '.codegraph', 'codegraph.db'), Buffer.concat([Buffer.from('SQLite format 3\0', 'binary'), Buffer.alloc(84)]))
  // 统一解析按真实路径返回索引根（macOS 的 /var → /private/var），列表键也随之规范化。
  return realpathSync(dir)
}

let storeCounter = 0
/** 每个用例用自己的登记表文件，避免共享默认 store 里的 removed/trash 相互影响。 */
function uniqueStore(name: string): string {
  const dir = join(isolatedHome, 'storages')
  mkdirSync(dir, { recursive: true })
  storeCounter += 1
  return join(dir, `${name}-${process.pid}-${storeCounter}.json`)
}

describe('P2 项目列表', () => {
  it('只认 GET + 回环来源', async () => {
    const { call, callRemote } = mount()
    expect((await call('/api/dsh-codegraph/projects', { method: 'POST' })).status).toBe(405)
    expect((await callRemote('/api/dsh-codegraph/projects')).status).toBe(403)
  })

  it('活跃会话 seed 进列表，并归并到索引根', async () => {
    const repo = indexedProject('cg-proj-repo-')
    const sub = join(repo, 'packages', 'api')
    mkdirSync(sub, { recursive: true })
    const { call } = mount({ defaultPath: '/tmp', sessions: [{ header: { cwd: sub } }] })
    const out = await call('/api/dsh-codegraph/projects')
    expect(out.status).toBe(200)
    const list = out.body?.projects as Array<Record<string, unknown>>
    // 子目录会话归并到仓库根（与托管行 cwd、采纳率同一口径）
    const paths = list.map((p) => p.path)
    expect(paths).toContain(repo)
    expect(paths).not.toContain(sub)
    const row = list.find((p) => p.path === repo)
    expect(row?.indexed).toBe(true)
    expect(row?.via).toContain('活跃会话')
    rmStubDir(repo)
  })

  it('未索引目录也列出，但标记 indexed=false（前端据此禁用切换）', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'cg-proj-plain-'))
    const { call } = mount({ defaultPath: '/tmp', sessions: [{ header: { cwd: plain } }] })
    const out = await call('/api/dsh-codegraph/projects')
    const row = (out.body?.projects as Array<Record<string, unknown>>).find((p) => p.path === plain)
    expect(row).toBeDefined()
    expect(row?.indexed).toBe(false)
    rmStubDir(plain)
  })

  it('GUI 当前项目始终在列表里（否则「切换」会缺掉正在用的那个）', async () => {
    const repo = indexedProject('cg-proj-current-')
    const { call } = mount({ defaultPath: repo })
    const out = await call('/api/dsh-codegraph/projects')
    expect((out.body?.projects as Array<Record<string, unknown>>).map((p) => p.path)).toContain(repo)
    expect(out.body?.effectivePath).toBe(repo)
    rmStubDir(repo)
  })

  it('/default-path 设置的 GUI 当前项目也进列表', async () => {
    const repo = indexedProject('cg-proj-default-')
    const { call } = mount({ defaultPath: '/tmp' })
    const set = await call('/api/dsh-codegraph/default-path', { method: 'POST', body: { path: repo } })
    expect(set.status).toBe(200)
    const out = await call('/api/dsh-codegraph/projects')
    const row = (out.body?.projects as Array<Record<string, unknown>>).find((p) => p.path === repo)
    expect(row).toBeDefined()
    expect(row?.via).toContain('GUI 当前项目')
    rmStubDir(repo)
  })

  it('查过状态的路径进列表（用户正在关注它）', async () => {
    const repo = indexedProject('cg-proj-status-')
    const { call } = mount({ defaultPath: '/tmp' })
    await call('/api/dsh-codegraph/status', { url: `/api/dsh-codegraph/status?path=${encodeURIComponent(repo)}` })
    const out = await call('/api/dsh-codegraph/projects')
    const row = (out.body?.projects as Array<Record<string, unknown>>).find((p) => p.path === repo)
    expect(row).toBeDefined()
    expect(row?.via).toContain('status')
    rmStubDir(repo)
    /*
     * 这条曾单独挂 60_000 超时，理由是「win32 上要起两次 node 子进程（挂载探测 + /status），
     * 20s 偶发不够」（v0.1.43 的 CI 同一提交红/绿交替）。win-arm64 真机复跑才发现**不是慢**：
     * stub 是 POSIX 式的 `.mjs`，Windows 上 spawn 直接 EFTYPE，`/status` 压根没成功过——
     * 超时只是把「起不来」拖成了「很久」。改用 writeStubCli 的 `.cmd` shim 后这条只要几百毫秒，
     * 特殊超时随之删掉（真机上 692ms 跑完整个文件）。
     */
  })

  it('没提供 sessions 服务时也能工作（列表随使用增长）', async () => {
    const { call } = mount({ defaultPath: '/tmp' })   // 不传 sessions
    const out = await call('/api/dsh-codegraph/projects')
    expect(out.status).toBe(200)
    expect(Array.isArray(out.body?.projects)).toBe(true)
  })

  it('最近见过的排在前面', async () => {
    const older = indexedProject('cg-proj-old-')
    const newer = indexedProject('cg-proj-new-')
    const { call } = mount({ defaultPath: '/tmp' })
    // 先看 older，再看 newer → newer 应排在前面
    await call('/api/dsh-codegraph/status', { url: `/api/dsh-codegraph/status?path=${encodeURIComponent(older)}` })
    await new Promise((r) => setTimeout(r, 20))
    await call('/api/dsh-codegraph/status', { url: `/api/dsh-codegraph/status?path=${encodeURIComponent(newer)}` })
    const out = await call('/api/dsh-codegraph/projects')
    const paths = (out.body?.projects as Array<Record<string, unknown>>).map((p) => p.path)
    expect(paths.indexOf(newer)).toBeLessThan(paths.indexOf(older))
    rmStubDir(older)
    rmStubDir(newer)
  })

  it('indexedCount 与列表一致', async () => {
    const repo = indexedProject('cg-proj-count-')
    const plain = mkdtempSync(join(tmpdir(), 'cg-proj-countplain-'))
    const { call } = mount({ defaultPath: '/tmp', sessions: [{ header: { cwd: repo } }, { header: { cwd: plain } }] })
    const out = await call('/api/dsh-codegraph/projects')
    const list = out.body?.projects as Array<Record<string, unknown>>
    expect(out.body?.indexedCount).toBe(list.filter((p) => p.indexed).length)
    rmStubDir(repo)
    rmStubDir(plain)
  })

  it('从列表移除记录不删目录或索引；自动来源不回填，显式状态查询可重新登记', async () => {
    const repo = indexedProject('cg-proj-remove-')
    const { call } = mount({ defaultPath: repo, sessions: [{ header: { cwd: repo } }] })
    const paths = async () => ((await call('/api/dsh-codegraph/projects')).body?.projects as Array<{ path: string }>)
      .map((entry) => entry.path)
    expect(await paths()).toContain(repo)

    const removed = await call('/api/dsh-codegraph/summary/remove', { method: 'POST', body: { path: repo } })
    expect(removed.status).toBe(200)
    expect((removed.body?.projects as Array<{ path: string }>).map((entry) => entry.path)).not.toContain(repo)
    expect(existsSync(join(repo, '.codegraph', 'codegraph.db')), '移除记录不该删除磁盘上的索引').toBe(true)

    // 当前项目与列表自动刷新都属于自动来源；移除后不能立刻把它带回来。
    expect(await paths()).not.toContain(repo)

    const status = await call('/api/dsh-codegraph/status', { url: `/api/dsh-codegraph/status?path=${encodeURIComponent(repo)}` })
    expect(status.status).toBe(200)
    expect(await paths()).toContain(repo)
    rmStubDir(repo)
  })

  it('移除接口：缺 path 400、未登记 404、只认 POST', async () => {
    const { call } = mount({ defaultPath: '/tmp' })
    const missing = await call('/api/dsh-codegraph/summary/remove', { method: 'POST', body: {} })
    expect(missing.status).toBe(400)
    const unknown = await call('/api/dsh-codegraph/summary/remove', {
      method: 'POST',
      body: { path: '/tmp/not-registered-codegraph-project' },
    })
    expect(unknown.status).toBe(404)
    expect((await call('/api/dsh-codegraph/summary/remove')).status).toBe(405)
  })

  it('目录不存在的项目带 missing 标记，列表接口仍 200 而不是报错', async () => {
    const missingPath = join(homedir(), '.cg-missing-project-' + process.pid + '-' + Date.now())
    const { call } = mount({ defaultPath: missingPath })
    const out = await call('/api/dsh-codegraph/projects')
    expect(out.status).toBe(200)
    const row = (out.body?.projects as Array<Record<string, unknown>>).find((p) => p.path === missingPath)
    expect(row).toMatchObject({ missing: true, indexed: false })
  })

  it('系统临时目录下失效的登记在打开列表时自动清理，不留在 UI 里', async () => {
    const missingTemp = join(tmpdir(), 'cg-missing-ephemeral-' + process.pid + '-' + Date.now())
    const { call } = mount({ defaultPath: '/tmp', sessions: [{ header: { cwd: missingTemp } }] })
    const out = await call('/api/dsh-codegraph/projects')
    expect(out.status).toBe(200)
    const paths = (out.body?.projects as Array<{ path: string }>).map((p) => p.path)
    expect(paths).not.toContain(missingTemp)
  })

  it('失效目录：missing 不阻断手动移除；临时目录清理落盘后自动来源不回填', () => {
    const store = join(isolatedHome, 'storages', 'missing-projects.json')
    mkdirSync(join(isolatedHome, 'storages'), { recursive: true })
    const realMissing = join(homedir(), '.cg-missing-registry-' + process.pid + '-' + Date.now())
    const tempMissing = join(tmpdir(), 'cg-missing-registry-temp-' + process.pid + '-' + Date.now())
    writeFileSync(store, JSON.stringify({
      version: 1,
      projects: [
        { path: realMissing, via: 'MCP 调用', lastSeenAt: Date.now(), hidden: false },
        { path: tempMissing, via: 'MCP 调用', lastSeenAt: Date.now(), hidden: false },
      ],
      removed: [],
    }))
    const registry = createProjectRegistry(store, { isEphemeral: (path) => path === tempMissing })
    const first = registry.list()
    expect(first.find((entry) => entry.path === realMissing)).toMatchObject({ missing: true, indexed: false })
    expect(first.find((entry) => entry.path === tempMissing)).toBeUndefined()
    registry.flush()
    const saved = JSON.parse(readFileSync(store, 'utf8')) as { removed: string[] }
    expect(saved.removed).toContain(tempMissing)

    // 清理标记落盘后，重新加载也不能被「工作区」这类自动来源带回来。
    const reloaded = createProjectRegistry(store, { isEphemeral: () => false })
    reloaded.note(tempMissing, '宿主工作区', true)
    expect(reloaded.list().find((entry) => entry.path === tempMissing)).toBeUndefined()

    // 用户仍然可以手动移除失效记录（不要求目录存在）。
    expect(registry.remove(realMissing)).toBe(true)
    expect(registry.list().find((entry) => entry.path === realMissing)).toBeUndefined()
  })

  it('回收站接口：list 带 trash；remove/restore/purge 往返；缺失目录 restore 返回 409', async () => {
    const repo = indexedProject('cg-proj-trash-route-')
    const missingPath = join(homedir(), '.cg-missing-restore-route-' + process.pid + '-' + Date.now())
    const { call } = mount({ defaultPath: missingPath, sessions: [{ header: { cwd: repo } }] })

    const list = await call('/api/dsh-codegraph/summary/list')
    expect(list.status).toBe(200)
    expect(Array.isArray(list.body?.trash)).toBe(true)
    const projectsList = await call('/api/dsh-codegraph/projects')
    expect(projectsList.status).toBe(200)
    expect(Array.isArray(projectsList.body?.trash)).toBe(true)

    const removed = await call('/api/dsh-codegraph/summary/remove', { method: 'POST', body: { path: repo } })
    expect(removed.status).toBe(200)
    expect((removed.body?.trash as Array<Record<string, unknown>>).find((item) => item.path === repo))
      .toMatchObject({ reason: 'user' })

    const restored = await call('/api/dsh-codegraph/summary/restore', { method: 'POST', body: { path: repo } })
    expect(restored.status).toBe(200)
    expect((restored.body?.projects as Array<{ path: string }>).map((item) => item.path)).toContain(repo)

    // 彻底清除后，removed 墓碑仍在：会话与工作区自动 seed 不能回填；显式状态查询可以。
    await call('/api/dsh-codegraph/summary/remove', { method: 'POST', body: { path: repo } })
    const purged = await call('/api/dsh-codegraph/summary/purge', { method: 'POST', body: { path: repo } })
    expect(purged.status).toBe(200)
    expect((purged.body?.trash as Array<{ path: string }>).map((item) => item.path)).not.toContain(repo)
    const afterPurge = await call('/api/dsh-codegraph/projects')
    expect((afterPurge.body?.projects as Array<{ path: string }>).map((item) => item.path)).not.toContain(repo)
    const status = await call('/api/dsh-codegraph/status', { url: `/api/dsh-codegraph/status?path=${encodeURIComponent(repo)}` })
    expect(status.status).toBe(200)

    // 默认项目目录不存在：移除后在回收站，但 restore 必须拒绝（不能恢复一个不存在的目录）。
    const missingRemoved = await call('/api/dsh-codegraph/summary/remove', { method: 'POST', body: { path: missingPath } })
    expect(missingRemoved.status).toBe(200)
    const missingRestore = await call('/api/dsh-codegraph/summary/restore', { method: 'POST', body: { path: missingPath } })
    expect(missingRestore.status).toBe(409)

    expect((await call('/api/dsh-codegraph/summary/restore', { method: 'POST', body: {} })).status).toBe(400)
    expect((await call('/api/dsh-codegraph/summary/purge', { method: 'POST', body: {} })).status).toBe(400)
    expect((await call('/api/dsh-codegraph/summary/restore', { method: 'POST', body: { path: '/tmp/cg-no-such-removed' } })).status).toBe(404)
    expect((await call('/api/dsh-codegraph/summary/purge', { method: 'POST', body: { path: '/tmp/cg-no-such-purged' } })).status).toBe(404)
    expect((await call('/api/dsh-codegraph/summary/restore')).status).toBe(405)
    expect((await call('/api/dsh-codegraph/summary/purge')).status).toBe(405)
    rmStubDir(repo)
  })

  it('移除进回收站并保留元数据；恢复后隐藏状态清除、名称与摘要还原', () => {
    const store = uniqueStore('trash-remove')
    const dir = mkdtempSync(join(tmpdir(), 'cg-trash-remove-'))
    const registry = createProjectRegistry(store)
    registry.note(dir, 'MCP 调用')
    expect(registry.setDisplayName(dir, '我的项目')).toBe(true)
    expect(registry.setSummary(dir, {
      text: '手写描述',
      at: 1,
      model: 'manual',
      basis: { fileCount: 0, lastIndexed: '' },
      source: 'manual',
    })).toBe(true)
    expect(registry.setHidden(dir, true)).toBe(true)

    expect(registry.remove(dir)).toBe(true)
    expect(registry.list().find((entry) => entry.path === dir)).toBeUndefined()
    const trashed = registry.trash().find((entry) => entry.path === dir)
    expect(trashed).toMatchObject({ path: dir, name: '我的项目', displayName: '我的项目', missing: false, reason: 'user' })
    expect(trashed?.summary?.text).toBe('手写描述')

    // 自动来源看到 removed 墓碑后不能复活；恢复后元数据仍在。
    registry.note(dir, '宿主工作区', true)
    expect(registry.list().find((entry) => entry.path === dir)).toBeUndefined()
    expect(registry.restore(dir)).toBe('restored')
    const restored = registry.list().find((entry) => entry.path === dir)
    expect(restored).toMatchObject({ name: '我的项目', displayName: '我的项目', hidden: false, missing: false })
    expect(restored?.summary?.text).toBe('手写描述')
    expect(registry.trash().find((entry) => entry.path === dir)).toBeUndefined()

    // 再次移除后不用 restore 按钮，显式使用（MCP / status / 设为当前项目）也能从回收站
    // 取回元数据并重新可见。
    expect(registry.remove(dir)).toBe(true)
    registry.note(dir, 'MCP 调用')
    const explicit = registry.list().find((entry) => entry.path === dir)
    expect(explicit).toMatchObject({ displayName: '我的项目', hidden: false })
    expect(explicit?.summary?.text).toBe('手写描述')
    expect(registry.trash().find((entry) => entry.path === dir)).toBeUndefined()

    registry.flush()
    const saved = JSON.parse(readFileSync(store, 'utf8')) as { version: number; trash: Array<{ path: string }> }
    expect(saved.version).toBe(2)
    expect(saved.trash.find((entry) => entry.path === dir)).toBeUndefined()
    rmStubDir(dir)
  })

  it('目录缺失的回收站记录不能恢复；purge 后仍阻止自动来源，显式使用可重新登记', () => {
    const store = uniqueStore('trash-purge')
    const base = mkdtempSync(join(tmpdir(), 'cg-trash-purge-'))
    const missing = join(base, 'gone-project')
    const registry = createProjectRegistry(store, { isEphemeral: () => false })
    registry.note(missing, 'MCP 调用')
    registry.setDisplayName(missing, '缺失项目')
    expect(registry.remove(missing)).toBe(true)
    expect(registry.restore(missing)).toBe('missing')
    expect(registry.trash().find((entry) => entry.path === missing)).toMatchObject({ missing: true, reason: 'user' })

    expect(registry.purge(missing)).toBe(true)
    expect(registry.trash().find((entry) => entry.path === missing)).toBeUndefined()
    registry.note(missing, '宿主工作区', true)
    expect(registry.list().find((entry) => entry.path === missing)).toBeUndefined()
    registry.note(missing, 'MCP 调用')
    expect(registry.list().find((entry) => entry.path === missing)).toMatchObject({ missing: true })
    rmStubDir(base)
  })

  it('非临时目录连续缺失 30 天进回收站（missingSince 落盘），目录回来清除计时，回收站 30 天后只清元数据', () => {
    const store = uniqueStore('trash-grace')
    const base = mkdtempSync(join(tmpdir(), 'cg-trash-grace-'))
    const project = join(base, 'project')
    const t0 = 1_800_000_000_000
    let now = t0
    const registry = createProjectRegistry(store, { isEphemeral: () => false, now: () => now })
    registry.note(project, 'MCP 调用')
    registry.setDisplayName(project, '外接盘项目')

    expect(registry.list().find((entry) => entry.path === project)).toMatchObject({ missing: true })
    registry.flush()
    const persisted = JSON.parse(readFileSync(store, 'utf8')) as {
      projects: Array<{ path: string; missingSince?: number }>
      trash: unknown[]
    }
    expect(persisted.projects.find((entry) => entry.path === project)?.missingSince).toBe(t0)
    expect(persisted.trash).toEqual([])

    now = t0 + MISSING_ARCHIVE_MS - 1
    const reloaded = createProjectRegistry(store, { isEphemeral: () => false, now: () => now })
    expect(reloaded.list().find((entry) => entry.path === project)).toMatchObject({ missing: true })
    expect(reloaded.list().find((entry) => entry.path === project)?.displayName).toBe('外接盘项目')
    expect(reloaded.trash()).toHaveLength(0)

    // 目录回来：缺失计时清除，仍是原项目且元数据不丢。
    mkdirSync(project, { recursive: true })
    expect(reloaded.list().find((entry) => entry.path === project)).toMatchObject({ missing: false, displayName: '外接盘项目' })
    reloaded.flush()
    const afterReturn = JSON.parse(readFileSync(store, 'utf8')) as {
      projects: Array<{ path: string; missingSince?: number }>
    }
    expect(afterReturn.projects.find((entry) => entry.path === project)?.missingSince).toBeUndefined()

    // 再次缺失：重新计时，29 天仍保留，满 30 天进回收站。
    rmSync(project, { recursive: true, force: true })
    expect(reloaded.list().find((entry) => entry.path === project)).toMatchObject({ missing: true })
    now += MISSING_ARCHIVE_MS - 1
    expect(reloaded.list().find((entry) => entry.path === project)).toBeDefined()
    expect(reloaded.trash().find((entry) => entry.path === project)).toBeUndefined()
    now += 1
    expect(reloaded.list().find((entry) => entry.path === project)).toBeUndefined()
    expect(reloaded.trash().find((entry) => entry.path === project)).toMatchObject({
      missing: true,
      reason: 'missing',
      displayName: '外接盘项目',
    })

    // 回收站 30 天后元数据清理，removed 墓碑继续拦截自动来源。
    now += TRASH_RETENTION_MS + 1
    expect(reloaded.trash().find((entry) => entry.path === project)).toBeUndefined()
    reloaded.note(project, '宿主工作区', true)
    expect(reloaded.list().find((entry) => entry.path === project)).toBeUndefined()
    rmStubDir(base)
  })

  it('系统临时目录缺失直接进回收站（ephemeral）并保留元数据，不是硬删', () => {
    const store = uniqueStore('trash-ephemeral')
    const project = join(tmpdir(), 'cg-ephemeral-trash-' + process.pid + '-' + Date.now())
    const isEphemeral = (path: string) => path === project
    const registry = createProjectRegistry(store, { isEphemeral })
    registry.note(project, 'MCP 调用')
    registry.setDisplayName(project, '临时登记')
    registry.setSummary(project, {
      text: '临时描述',
      at: 1,
      model: 'manual',
      basis: { fileCount: 0, lastIndexed: '' },
      source: 'manual',
    })

    expect(registry.list().find((entry) => entry.path === project)).toBeUndefined()
    expect(registry.trash().find((entry) => entry.path === project)).toMatchObject({
      path: project,
      name: '临时登记',
      missing: true,
      reason: 'ephemeral',
    })
    expect(registry.trash().find((entry) => entry.path === project)?.summary?.text).toBe('临时描述')

    registry.flush()
    const reloaded = createProjectRegistry(store, { isEphemeral })
    expect(reloaded.trash().find((entry) => entry.path === project)).toMatchObject({ reason: 'ephemeral', displayName: '临时登记' })
    reloaded.note(project, '宿主工作区', true)
    expect(reloaded.list().find((entry) => entry.path === project)).toBeUndefined()
  })

  it('v1 removed 迁移为 legacy 回收站；v2 清理后重载不会从 removed 重建', () => {
    const store = uniqueStore('migrate-v1')
    const removedPath = join(homedir(), '.cg-legacy-removed-' + process.pid + '-' + Date.now())
    writeFileSync(store, JSON.stringify({ version: 1, projects: [], removed: [removedPath] }))
    const registry = createProjectRegistry(store)
    expect(registry.trash().find((entry) => entry.path === removedPath)).toMatchObject({
      path: removedPath,
      reason: 'legacy',
      missing: true,
    })

    expect(registry.purge(removedPath)).toBe(true)
    registry.flush()
    const saved = JSON.parse(readFileSync(store, 'utf8')) as { version: number; removed: string[]; trash: unknown[] }
    expect(saved.version).toBe(2)
    expect(saved.removed).toContain(removedPath)

    const reloaded = createProjectRegistry(store)
    expect(reloaded.trash().find((entry) => entry.path === removedPath)).toBeUndefined()
    reloaded.note(removedPath, '宿主工作区', true)
    expect(reloaded.list().find((entry) => entry.path === removedPath)).toBeUndefined()
  })

  it('回收站超过上限时只保留最近的 200 条，removed 墓碑不受影响', () => {
    const store = uniqueStore('trash-cap')
    const paths = Array.from({ length: TRASH_LIMIT + 1 }, (_, index) => join(homedir(), `.cg-trash-cap-${process.pid}-${index}`))
    writeFileSync(store, JSON.stringify({ version: 1, projects: [], removed: paths }))
    const registry = createProjectRegistry(store)
    expect(registry.trash()).toHaveLength(TRASH_LIMIT)
    expect(registry.trash().every((entry) => entry.reason === 'legacy')).toBe(true)
    const blocked = paths[0]
    registry.note(blocked, '宿主工作区', true)
    expect(registry.list().find((entry) => entry.path === blocked)).toBeUndefined()
  })

  it('v2 的坏 projects/trash 行逐条跳过，不影响有效记录', () => {
    const store = uniqueStore('corrupt-v2')
    const dir = mkdtempSync(join(tmpdir(), 'cg-registry-good-'))
    writeFileSync(store, JSON.stringify({
      version: 2,
      projects: [
        null,
        { path: 42 },
        { path: dir, via: 'MCP 调用', lastSeenAt: 123, hidden: false, missingSince: 'bad' },
      ],
      removed: ['/cg-legacy-bad-row'],
      trash: [
        null,
        { path: 7 },
        { path: '/cg-legacy-bad-row', removedAt: 'bad', reason: 'weird', via: 'MCP 调用' },
      ],
    }))
    const registry = createProjectRegistry(store)
    expect(registry.list().find((entry) => entry.path === dir)).toMatchObject({ missing: false, indexed: false })
    expect(registry.trash().find((entry) => entry.path === '/cg-legacy-bad-row')).toMatchObject({
      reason: 'legacy',
      missing: true,
    })
    rmStubDir(dir)
  })

  it('version 2 的 trash 形状损坏时不从 removed 重建 legacy', () => {
    const store = uniqueStore('v2-bad-trash')
    const tombstone = join(homedir(), '.cg-v2-bad-trash-' + process.pid + '-' + Date.now())
    writeFileSync(store, JSON.stringify({ version: 2, projects: [], removed: [tombstone], trash: {} }))
    const registry = createProjectRegistry(store)
    expect(registry.trash()).toEqual([])
    registry.note(tombstone, '宿主工作区', true)
    expect(registry.list().find((entry) => entry.path === tombstone)).toBeUndefined()
  })

  it('载入 v1 后无需其他操作会在防抖后写回 v2，legacy removedAt 不因重启重置', async () => {
    const store = uniqueStore('autosave-v1')
    const removedPath = join(homedir(), '.cg-autosave-removed-' + process.pid + '-' + Date.now())
    writeFileSync(store, JSON.stringify({ version: 1, projects: [], removed: [removedPath] }))
    const registry = createProjectRegistry(store)
    expect(registry.trash().find((entry) => entry.path === removedPath)).toMatchObject({ reason: 'legacy' })
    await new Promise((resolve) => setTimeout(resolve, 650))
    const saved = JSON.parse(readFileSync(store, 'utf8')) as {
      version: number
      trash: Array<{ path: string; reason: string; removedAt: number }>
    }
    expect(saved.version).toBe(2)
    const migrated = saved.trash.find((entry) => entry.path === removedPath)
    expect(migrated).toMatchObject({ reason: 'legacy' })
    expect(Number.isFinite(migrated?.removedAt)).toBe(true)
  })
})
