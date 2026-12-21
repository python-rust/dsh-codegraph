/**
 * 阶段 2：自动索引维护（纯函数 + 协调器）以及 index.ts 装配（beforeCall / 手动路由共用窗口 /
 * 诊断字段）的测试。全部用假 CLI / 假 bridge，不启动真实 DSH 宿主或真实 codegraph 进程。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  canonicalPath,
  createIndexMaintenance,
  findGitWorktree,
  findGitWorktreeRoot,
  indexArgs,
  initArgs,
  pendingChangeCount,
  staleReasonsFromStatus,
  syncArgs,
  uninitArgs,
  unlockArgs,
} from '../src/index-maintenance.js'
import type { IndexMaintenanceDeps } from '../src/index-maintenance.js'
import { rmStubDir, writeStubCli } from './stub-cli.js'
import type { BridgeDeps } from '../src/bridge.js'

const bridgeMocks = vi.hoisted(() => {
  const state: {
    deps?: BridgeDeps
    maintenanceCalls: number
    bridgeState: 'ready' | 'stopped' | 'failed'
  } = { maintenanceCalls: 0, bridgeState: 'ready' }
  const fakeBridge = {
    start: async () => {},
    stop: async () => {},
    restart: async () => {},
    status: () => ({
      state: state.bridgeState,
      tools: ['mcp__codegraph__codegraph_explore'],
      registeredTools: 1,
    }),
    runMaintenance: async <T>(work: () => Promise<T>): Promise<T> => {
      state.maintenanceCalls += 1
      return work()
    },
  }
  return { state, fakeBridge }
})

vi.mock('../src/bridge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/bridge.js')>()
  return {
    ...actual,
    createBridge: (deps: BridgeDeps) => {
      bridgeMocks.state.deps = deps
      return bridgeMocks.fakeBridge
    },
  }
})

import { apply, locateIndex, resolveIndexedRoot } from '../src/index.js'

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-cg-maintenance-'))
const stubDir = join(sandbox, 'stubs')
const dshHome = join(sandbox, 'dsh-home')
const originalDshHome = process.env.DSH_HOME

beforeAll(() => {
  mkdirSync(stubDir, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  process.env.DSH_HOME = dshHome
})

afterAll(() => {
  if (originalDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalDshHome
  rmStubDir(sandbox)
})

const FRESH_STATUS = {
  initialized: true,
  version: '1.6.7',
  index: {
    builtWithVersion: '1.6.7',
    builtWithExtractionVersion: 25,
    currentExtractionVersion: 25,
    reindexRecommended: false,
  },
}
const STALE_STATUS = {
  initialized: true,
  version: '1.6.7',
  index: {
    builtWithVersion: '1.6.7',
    builtWithExtractionVersion: 24,
    currentExtractionVersion: 25,
    reindexRecommended: true,
  },
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

function makeGitRepo(indexed = false): string {
  const dir = mkdtempSync(join(sandbox, 'git-repo-'))
  mkdirSync(join(dir, '.git'))
  if (indexed) {
    mkdirSync(join(dir, '.codegraph'))
    writeFileSync(join(dir, '.codegraph', 'codegraph.db'), '')
  }
  return dir
}

function makeLinkedWorktree(indexed = false): { main: string; worktree: string } {
  const main = mkdtempSync(join(sandbox, 'git-main-'))
  mkdirSync(join(main, '.git'))
  mkdirSync(join(main, '.codegraph'))
  writeFileSync(join(main, '.codegraph', 'codegraph.db'), 'main-index')
  const worktree = join(main, '.agents', 'worktrees', 'wt')
  mkdirSync(worktree, { recursive: true })
  writeFileSync(join(worktree, '.git'), 'gitdir: ../../.git/worktrees/wt\n')
  if (indexed) {
    mkdirSync(join(worktree, '.codegraph'))
    writeFileSync(join(worktree, '.codegraph', 'codegraph.db'), '')
  }
  return { main, worktree }
}

function makeNestedGitRepo(options: { parentIndexed?: boolean; nestedIndexed?: boolean } = {}): { main: string; nested: string } {
  const main = mkdtempSync(join(sandbox, 'git-main-'))
  mkdirSync(join(main, '.git'))
  if (options.parentIndexed !== false) {
    mkdirSync(join(main, '.codegraph'))
    writeFileSync(join(main, '.codegraph', 'codegraph.db'), 'main-index')
  }
  const nested = join(main, 'vendor', 'nested')
  mkdirSync(join(nested, '.git'), { recursive: true })
  mkdirSync(join(nested, 'src'), { recursive: true })
  if (options.nestedIndexed === true) {
    mkdirSync(join(nested, '.codegraph'))
    writeFileSync(join(nested, '.codegraph', 'codegraph.db'), 'nested-index')
  }
  return { main, nested }
}

interface FakeOptions {
  autoIndex?: boolean
  now?: () => number
  cooldownMs?: number
  status?: unknown
  headGraceMs?: number
  sleep?: (ms: number) => Promise<void>
  canRunHeadMaintenance?: (root: string) => boolean
  logger?: { log(message: string): void; warn(message: string): void }
}

function createFakeMaintenance(options: FakeOptions = {}) {
  let currentStatus: unknown = options.status ?? FRESH_STATUS
  const calls = { status: [] as string[], init: [] as string[], index: [] as string[], sync: [] as string[], maintenance: 0 }
  const controls: {
    initError?: unknown
    indexError?: unknown
    statusError?: unknown
    syncError?: unknown
    status?: (root: string) => unknown
    init?: (root: string) => Promise<void> | void
    index?: (root: string) => Promise<void> | void
    sync?: (root: string) => Promise<void> | void
    maintenance?: <T>(work: () => Promise<T>) => Promise<T>
    canRunHeadMaintenance?: (root: string) => boolean
  } = {}
  controls.canRunHeadMaintenance = options.canRunHeadMaintenance
  const deps: IndexMaintenanceDeps = {
    autoIndex: options.autoIndex ?? true,
    locateIndex: (path) => locateIndex(path),
    resolveIndexedRoot: (path) => resolveIndexedRoot(path),
    runStatus: async (root) => {
      calls.status.push(root)
      if (controls.statusError !== undefined) throw controls.statusError
      if (controls.status !== undefined) return controls.status(root)
      return currentStatus
    },
    runInit: async (root) => {
      calls.init.push(root)
      if (controls.initError !== undefined) throw controls.initError
      if (controls.init !== undefined) {
        await controls.init(root)
        return
      }
      mkdirSync(join(root, '.codegraph'), { recursive: true })
      writeFileSync(join(root, '.codegraph', 'codegraph.db'), '')
    },
    runIndex: async (root) => {
      calls.index.push(root)
      if (controls.indexError !== undefined) throw controls.indexError
      if (controls.index !== undefined) {
        await controls.index(root)
        return
      }
      currentStatus = FRESH_STATUS
    },
    runSync: async (root) => {
      calls.sync.push(root)
      if (controls.syncError !== undefined) throw controls.syncError
      if (controls.sync !== undefined) {
        await controls.sync(root)
        return
      }
    },
    maintenance: async (work) => {
      calls.maintenance += 1
      if (controls.maintenance !== undefined) return controls.maintenance(work)
      return work()
    },
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.cooldownMs === undefined ? {} : { cooldownMs: options.cooldownMs }),
    ...(options.headGraceMs === undefined ? { headGraceMs: 0 } : { headGraceMs: options.headGraceMs }),
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    canRunHeadMaintenance: (root) => (controls.canRunHeadMaintenance === undefined ? true : controls.canRunHeadMaintenance(root)),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  }
  const service = createIndexMaintenance(deps)
  return {
    service,
    calls,
    controls,
    setStatus(next: unknown) { currentStatus = next },
  }
}

describe('Git 根解析与 CLI 参数（纯函数）', () => {
  it('findGitWorktreeRoot：仓库根/子目录/文件路径，linked worktree 的 .git 文件不跳过也不越到主仓', () => {
    const main = mkdtempSync(join(sandbox, 'git-main-'))
    mkdirSync(join(main, '.git'))
    const sub = join(main, 'src', 'deep')
    mkdirSync(sub, { recursive: true })
    const file = join(sub, 'file.ts')
    writeFileSync(file, '')
    expect(findGitWorktreeRoot(main)).toBe(realpathSync(main))
    expect(findGitWorktreeRoot(sub)).toBe(realpathSync(main))
    expect(findGitWorktreeRoot(file)).toBe(realpathSync(main))
    expect(findGitWorktree(main)).toEqual({ root: realpathSync(main), linked: false })

    const { worktree } = makeLinkedWorktree()
    const wtSub = join(worktree, 'src')
    mkdirSync(wtSub)
    expect(findGitWorktreeRoot(worktree)).toBe(realpathSync(worktree))
    expect(findGitWorktreeRoot(wtSub)).toBe(realpathSync(worktree))
    expect(findGitWorktreeRoot(worktree)).not.toBe(realpathSync(main))
    expect(findGitWorktree(worktree)).toEqual({ root: realpathSync(worktree), linked: true })

    const external = mkdtempSync(join(sandbox, 'wt-ext-'))
    writeFileSync(join(external, '.git'), 'gitdir: /x\n')
    expect(findGitWorktreeRoot(external)).toBe(realpathSync(external))
    expect(findGitWorktree(external)?.linked).toBe(true)

    const plain = mkdtempSync(join(sandbox, 'plain-'))
    expect(findGitWorktreeRoot(plain)).toBeUndefined()
    expect(findGitWorktreeRoot(join(sandbox, 'no-such-path'))).toBeUndefined()
  })

  it('CLI 参数：init 统一 --yes --local-only，index 默认不带 --force 且路径在 -- 之后', () => {
    expect(initArgs('/tmp/proj')).toEqual(['init', '--yes', '--local-only', '--', '/tmp/proj'])
    expect(initArgs('-weird-dir')).toEqual(['init', '--yes', '--local-only', '--', '-weird-dir'])
    expect(indexArgs('/tmp/proj', false)).toEqual(['index', '--', '/tmp/proj'])
    expect(indexArgs('/tmp/proj', true)).toEqual(['index', '--force', '--', '/tmp/proj'])
    expect(indexArgs('/tmp/proj', true).indexOf('--force')).toBeLessThan(indexArgs('/tmp/proj', true).indexOf('--'))
    expect(indexArgs('-weird-dir', true)).toEqual(['index', '--force', '--', '-weird-dir'])
    expect(syncArgs('/tmp/proj')).toEqual(['sync', '--', '/tmp/proj'])
    expect(unlockArgs('/tmp/proj')).toEqual(['unlock', '--', '/tmp/proj'])
    expect(uninitArgs('/tmp/proj')).toEqual(['uninit', '-f', '--', '/tmp/proj'])
  })

  it('staleReasonsFromStatus：worktreeMismatch 兼容对象 {worktreeRoot,indexRoot}、boolean 与 null', () => {
    expect(staleReasonsFromStatus({ ...FRESH_STATUS, worktreeMismatch: null })).toEqual([])
    expect(staleReasonsFromStatus({ ...FRESH_STATUS, worktreeMismatch: false })).toEqual([])
    expect(staleReasonsFromStatus({ ...FRESH_STATUS, worktreeMismatch: true })).toContain('索引与当前 worktree 不匹配')
    expect(staleReasonsFromStatus({
      ...FRESH_STATUS,
      worktreeMismatch: { worktreeRoot: '/wt', indexRoot: '/main' },
    })).toContain('索引与当前 worktree 不匹配')
    expect(staleReasonsFromStatus({
      ...FRESH_STATUS,
      index: { ...FRESH_STATUS.index, worktreeMismatch: { worktreeRoot: '/wt', indexRoot: '/main' } },
    })).toContain('索引与当前 worktree 不匹配')
    expect(staleReasonsFromStatus({
      ...FRESH_STATUS,
      worktreeMismatch: null,
      index: { ...FRESH_STATUS.index, reindexRecommended: true },
    })).toEqual(['CLI 建议重建索引（reindexRecommended）'])
    expect(staleReasonsFromStatus(null)).toEqual([])
    expect(staleReasonsFromStatus('oops')).toEqual([])
  })

  it('pendingChangeCount：汇总 {added,modified,removed}，畸形输入按 0', () => {
    expect(pendingChangeCount({ pendingChanges: { added: 1, modified: 2, removed: 3 } })).toBe(6)
    expect(pendingChangeCount({ pendingChanges: { added: 0, modified: 0, removed: 0 } })).toBe(0)
    expect(pendingChangeCount({ pendingChanges: null })).toBe(0)
    expect(pendingChangeCount({ pendingChanges: { added: '1', modified: Number.NaN, removed: -2 } })).toBe(0)
    expect(pendingChangeCount({})).toBe(0)
    expect(pendingChangeCount(undefined)).toBe(0)
  })
})

describe('createIndexMaintenance 自动维护', () => {
  it('已索引且无 stale 信号：只读 status，不写盘、不进入维护窗口', async () => {
    const repo = makeGitRepo(true)
    const root = realpathSync(repo)
    const h = createFakeMaintenance()
    await h.service.ensureReady(repo)
    expect(h.calls.status).toEqual([root])
    expect(h.calls.init).toEqual([])
    expect(h.calls.index).toEqual([])
    expect(h.calls.maintenance).toBe(0)
    expect(h.service.state(repo).lastFailure).toBeUndefined()
    expect(h.service.states()).toEqual([])
  })

  it('未索引 Git 仓库：在 Git 工作树根自动 init，随后复查新鲜度，重复调用不重复 init', async () => {
    const repo = makeGitRepo()
    const sub = join(repo, 'src', 'deep')
    mkdirSync(sub, { recursive: true })
    const root = realpathSync(repo)
    const h = createFakeMaintenance()
    await h.service.ensureReady(sub)
    expect(h.calls.init).toEqual([root])
    expect(h.calls.maintenance).toBe(1)
    expect(h.calls.status).toEqual([root])
    expect(h.calls.index).toEqual([])
    expect(existsSync(join(repo, '.codegraph', 'codegraph.db'))).toBe(true)

    await h.service.ensureReady(repo)
    expect(h.calls.init).toHaveLength(1)
    expect(h.calls.index).toHaveLength(0)
    expect(h.calls.maintenance).toBe(1)
  })

  it('init 后索引仍过期：随后 ensureFresh 再走一次维护窗口自动重建', async () => {
    const repo = makeGitRepo()
    const root = realpathSync(repo)
    const h = createFakeMaintenance({ status: STALE_STATUS })
    await h.service.ensureReady(repo)
    expect(h.calls.init).toEqual([root])
    expect(h.calls.index).toEqual([root])
    expect(h.calls.maintenance).toBe(2)
    expect(h.service.state(repo).lastFailure).toBeUndefined()
  })

  it('已索引但过期：维护窗口内复查后执行全量 index，成功后不再重复', async () => {
    const repo = makeGitRepo(true)
    const root = realpathSync(repo)
    const h = createFakeMaintenance({ status: STALE_STATUS })
    await h.service.ensureReady(repo)
    expect(h.calls.status).toEqual([root, root, root])
    expect(h.calls.index).toEqual([root])
    expect(h.calls.maintenance).toBe(1)
    expect(h.service.state(repo).lastFailure).toBeUndefined()

    await h.service.ensureReady(repo)
    expect(h.calls.status).toHaveLength(4)
    expect(h.calls.index).toHaveLength(1)
    expect(h.calls.maintenance).toBe(1)
  })

  it('维护窗口内复查已变新鲜时不再执行 index', async () => {
    const repo = makeGitRepo(true)
    const root = realpathSync(repo)
    const h = createFakeMaintenance({ status: STALE_STATUS })
    let statusCalls = 0
    h.controls.status = () => {
      statusCalls += 1
      return statusCalls === 1 ? STALE_STATUS : FRESH_STATUS
    }
    await h.service.ensureReady(repo)
    expect(h.calls.status).toEqual([root, root])
    expect(h.calls.index).toEqual([])
    expect(h.calls.maintenance).toBe(1)
  })

  it('同 root 并发自动 init 共享一个 Promise（single-flight）', async () => {
    const repo = makeGitRepo()
    const root = realpathSync(repo)
    const entered = deferred()
    const release = deferred()
    const h = createFakeMaintenance()
    h.controls.init = async (r) => {
      entered.resolve()
      await release.promise
      mkdirSync(join(r, '.codegraph'), { recursive: true })
      writeFileSync(join(r, '.codegraph', 'codegraph.db'), '')
    }
    const first = h.service.ensureReady(repo)
    const second = h.service.ensureReady(repo)
    await entered.promise
    expect(h.calls.init).toEqual([root])
    expect(h.calls.maintenance).toBe(1)
    expect(h.service.state(repo).inFlight).toBe('init')
    release.resolve()
    await Promise.all([first, second])
    expect(h.calls.init).toHaveLength(1)
    expect(h.calls.maintenance).toBe(1)
    expect(h.service.state(repo).inFlight).toBeUndefined()
  })

  it('同 root 并发过期重建共享一个 Promise，只执行一次 index', async () => {
    const repo = makeGitRepo(true)
    const root = realpathSync(repo)
    const entered = deferred()
    const release = deferred()
    const h = createFakeMaintenance({ status: STALE_STATUS })
    h.controls.index = async () => {
      entered.resolve()
      await release.promise
      h.setStatus(FRESH_STATUS)
    }
    const first = h.service.ensureReady(repo)
    const second = h.service.ensureReady(repo)
    await entered.promise
    expect(h.calls.index).toEqual([root])
    expect(h.calls.maintenance).toBe(1)
    expect(h.service.state(repo).inFlight).toBe('index')
    release.resolve()
    await Promise.all([first, second])
    expect(h.calls.index).toHaveLength(1)
    expect(h.calls.maintenance).toBe(1)
    expect(h.calls.status).toHaveLength(3)
    expect(h.service.state(repo).inFlight).toBeUndefined()
  })

  it('init 失败：写 60s 冷却，错误含动作/路径/CLI stderr 尾部，冷却内不重试，到期恢复', async () => {
    const repo = makeGitRepo()
    const root = realpathSync(repo)
    let clock = 1_000_000
    const h = createFakeMaintenance({ now: () => clock })
    h.controls.initError = new Error('Command failed: codegraph init --yes --local-only -- ' + root + '\n✗ init-stderr-boom')
    const error = await h.service.ensureReady(repo).then(() => undefined, (e: unknown) => e as Error)
    expect(error?.message).toContain('自动初始化索引失败')
    expect(error?.message).toContain(root)
    expect(error?.message).toContain('init-stderr-boom')
    expect(error?.message).toContain('可在 60 秒后重试或手动重建')
    expect(h.calls.init).toHaveLength(1)
    expect(h.calls.maintenance).toBe(1)

    const state = h.service.state(repo)
    expect(state.cooldownUntil).toBe(clock + 60_000)
    expect(state.cooldownRemainingMs).toBe(60_000)
    expect(state.lastFailure).toMatchObject({ action: 'init', root, path: root })
    expect(state.lastFailure?.stderrTail).toContain('init-stderr-boom')

    const cooling = await h.service.ensureReady(repo).then(() => undefined, (e: unknown) => e as Error)
    expect(cooling?.message).toContain('可在 60 秒后重试或手动重建')
    expect(h.calls.init).toHaveLength(1)
    expect(h.calls.maintenance).toBe(1)

    clock += 30_000
    expect(h.service.state(repo).cooldownRemainingMs).toBe(30_000)
    const mid = await h.service.ensureReady(repo).then(() => undefined, (e: unknown) => e as Error)
    expect(mid?.message).toContain('可在 30 秒后重试或手动重建')
    expect(h.calls.init).toHaveLength(1)

    clock += 30_001
    h.controls.initError = undefined
    await expect(h.service.ensureReady(repo)).resolves.toBe(root)
    expect(h.calls.init).toHaveLength(2)
    expect(h.service.state(repo).cooldownUntil).toBeUndefined()
    expect(h.service.state(repo).cooldownRemainingMs).toBeUndefined()
  })

  it('clearCooldown 可从子目录解除 root 冷却', async () => {
    const repo = makeGitRepo()
    const sub = join(repo, 'sub')
    mkdirSync(sub)
    const h = createFakeMaintenance()
    h.controls.initError = new Error('Command failed: init\nboom')
    await expect(h.service.ensureReady(repo)).rejects.toThrow(/boom/)
    expect(h.service.state(repo).cooldownRemainingMs).toBeGreaterThan(0)
    h.service.clearCooldown(sub)
    expect(h.service.state(repo).cooldownUntil).toBeUndefined()
    h.controls.initError = undefined
    await expect(h.service.ensureReady(repo)).resolves.toBe(realpathSync(repo))
    expect(h.calls.init).toHaveLength(2)
  })

  it('clearCooldown 可从符号链接路径解除 root 冷却', async () => {
    const repo = makeGitRepo()
    const link = join(sandbox, 'link-' + Date.now())
    try {
      symlinkSync(repo, link, 'dir')
    } catch {
      return
    }
    const h = createFakeMaintenance()
    h.controls.initError = new Error('Command failed: init\nboom')
    await expect(h.service.ensureReady(repo)).rejects.toThrow(/boom/)
    expect(h.service.state(repo).cooldownRemainingMs).toBeGreaterThan(0)
    h.service.clearCooldown(link)
    expect(h.service.state(repo).cooldownUntil).toBeUndefined()
    h.controls.initError = undefined
    await expect(h.service.ensureReady(repo)).resolves.toBe(realpathSync(repo))
    expect(h.calls.init).toHaveLength(2)
  })

  it('index 失败：写冷却并含 stderr 尾部，冷却内不重复 index，到期恢复', async () => {
    const repo = makeGitRepo(true)
    const root = realpathSync(repo)
    let clock = 5_000_000
    const h = createFakeMaintenance({ status: STALE_STATUS, now: () => clock })
    h.controls.indexError = new Error('Command failed: codegraph index -- ' + root + '\n✗ index-stderr-boom')
    const error = await h.service.ensureReady(repo).then(() => undefined, (e: unknown) => e as Error)
    expect(error?.message).toContain('自动重建索引失败')
    expect(error?.message).toContain(root)
    expect(error?.message).toContain('index-stderr-boom')
    expect(error?.message).toContain('可在 60 秒后重试或手动重建')
    expect(h.calls.index).toHaveLength(1)
    expect(h.calls.maintenance).toBe(1)
    expect(h.service.state(repo).lastFailure).toMatchObject({ action: 'index', root })

    const cooling = await h.service.ensureReady(repo).then(() => undefined, (e: unknown) => e as Error)
    expect(cooling?.message).toContain('自动重建索引失败')
    expect(cooling?.message).toContain('可在 60 秒后重试或手动重建')
    expect(h.calls.index).toHaveLength(1)
    expect(h.calls.maintenance).toBe(1)
    expect(h.calls.status).toHaveLength(3)

    clock += 60_001
    h.controls.indexError = undefined
    await expect(h.service.ensureReady(repo)).resolves.toBe(root)
    expect(h.calls.index).toHaveLength(2)
    expect(h.service.state(repo).cooldownUntil).toBeUndefined()
  })

  it('index 成功但过期信号仍在：写冷却并报仍过期原因；clearCooldown 后可重试', async () => {
    const repo = makeGitRepo(true)
    const h = createFakeMaintenance({ status: STALE_STATUS })
    h.controls.index = async () => {}
    const error = await h.service.ensureReady(repo).then(() => undefined, (e: unknown) => e as Error)
    expect(error?.message).toContain('自动重建索引后仍然过期')
    expect(error?.message).toContain('reindexRecommended')
    expect(error?.message).toContain('可在 60 秒后重试或手动重建')
    expect(h.calls.index).toHaveLength(1)
    expect(h.calls.maintenance).toBe(1)
    expect(h.service.state(repo).lastFailure?.message).toContain('重建后仍存在过期信号')
    expect(h.service.state(repo).cooldownUntil).toBeDefined()

    const cooling = await h.service.ensureReady(repo).then(() => undefined, (e: unknown) => e as Error)
    expect(cooling?.message).toContain('自动重建索引后仍然过期')
    expect(h.calls.index).toHaveLength(1)

    h.service.clearCooldown(repo)
    const retry = await h.service.ensureReady(repo).then(() => undefined, (e: unknown) => e as Error)
    expect(h.calls.index).toHaveLength(2)
    expect(retry?.message).toContain('自动重建索引后仍然过期')
  })

  it('非 Git 未索引路径：autoIndex=true 报可操作错误且不写盘', async () => {
    const plain = mkdtempSync(join(sandbox, 'plain-unindexed-'))
    const h = createFakeMaintenance()
    const error = await h.service.ensureReady(plain).then(() => undefined, (e: unknown) => e as Error)
    expect(error?.message).toContain('只能自动初始化 Git 仓库或 worktree')
    expect(error?.message).toContain(plain)
    expect(error?.message).toContain('不是 Git 工作树')
    expect(h.calls.init).toEqual([])
    expect(h.calls.status).toEqual([])
    expect(h.calls.maintenance).toBe(0)
    expect(existsSync(join(plain, '.codegraph'))).toBe(false)
  })

  it('status 读取失败：报「自动检查索引状态失败」并保留 stderr 尾部；autoIndex=false 时放行', async () => {
    const repo = makeGitRepo(true)
    const root = realpathSync(repo)
    let clock = 9_000_000
    const h = createFakeMaintenance({ now: () => clock })
    h.controls.statusError = new Error('Command failed: codegraph status --json -- ' + root + '\n✗ status-stderr-boom')
    const error = await h.service.ensureReady(repo).then(() => undefined, (e: unknown) => e as Error)
    expect(error?.message).toContain('自动检查索引状态失败')
    expect(error?.message).toContain(root)
    expect(error?.message).toContain('status-stderr-boom')
    expect(error?.message).toContain('可在 60 秒后重试或手动重建')
    expect(h.calls.status).toEqual([root])
    expect(h.calls.init).toEqual([])
    expect(h.calls.index).toEqual([])
    expect(h.calls.maintenance).toBe(0)
    expect(h.service.state(repo).cooldownUntil).toBe(clock + 60_000)
    expect(h.service.state(repo).lastFailure).toMatchObject({ action: 'status', root })

    const h2 = createFakeMaintenance({ autoIndex: false })
    h2.controls.statusError = new Error('Command failed: codegraph status --json -- ' + root + '\nstatus-off-boom')
    await expect(h2.service.ensureReady(repo)).resolves.toBe(root)
    expect(h2.calls.status).toEqual([root])
    expect(h2.calls.maintenance).toBe(0)
    expect(h2.service.state(repo).lastFailure).toBeUndefined()
  })

  it('目标不存在：抛明确错误，不写盘', async () => {
    const missing = join(sandbox, 'does-not-exist-' + Date.now())
    const h = createFakeMaintenance()
    await expect(h.service.ensureReady(missing)).rejects.toThrow(/不存在或无法访问/)
    expect(h.calls).toMatchObject({ init: [], index: [], status: [], maintenance: 0 })
  })

  it('autoIndex=false：未索引 Git 不 init/不写盘；已索引过期不 index', async () => {
    const repo = makeGitRepo()
    const h = createFakeMaintenance({ autoIndex: false })
    await expect(h.service.ensureReady(repo)).resolves.toBeUndefined()
    expect(h.calls.init).toEqual([])
    expect(h.calls.status).toEqual([])
    expect(h.calls.maintenance).toBe(0)
    expect(existsSync(join(repo, '.codegraph'))).toBe(false)

    const indexed = makeGitRepo(true)
    const h2 = createFakeMaintenance({ autoIndex: false, status: STALE_STATUS })
    await expect(h2.service.ensureReady(indexed)).resolves.toBe(realpathSync(indexed))
    expect(h2.calls.index).toEqual([])
    expect(h2.calls.init).toEqual([])
    expect(h2.calls.maintenance).toBe(0)
    expect(h2.calls.status).toEqual([realpathSync(indexed)])
  })

  it('autoIndex=false：未初始化 linked worktree 直接拒绝，不借主仓索引也不写盘', async () => {
    const { main, worktree } = makeLinkedWorktree()
    const h = createFakeMaintenance({ autoIndex: false })
    const error = await h.service.ensureReady(worktree).then(() => undefined, (e: unknown) => e as Error)
    expect(error?.message).toContain('linked worktree')
    expect(error?.message).toContain(realpathSync(worktree))
    expect(error?.message).toContain('autoIndex=false')
    expect(h.calls.init).toEqual([])
    expect(h.calls.status).toEqual([])
    expect(h.calls.maintenance).toBe(0)
    expect(existsSync(join(worktree, '.codegraph'))).toBe(false)

    const wtSub = join(worktree, 'src')
    mkdirSync(wtSub)
    await expect(h.service.ensureReady(wtSub)).rejects.toThrow(/linked worktree/)
    expect(readFileSync(join(main, '.codegraph', 'codegraph.db'), 'utf8')).toBe('main-index')
  })

  it('autoIndex=true：未初始化 linked worktree 在 worktree 根 init，不碰主仓索引', async () => {
    const { main, worktree } = makeLinkedWorktree()
    const h = createFakeMaintenance()
    await expect(h.service.ensureReady(worktree)).resolves.toBe(realpathSync(worktree))
    expect(h.calls.init).toEqual([realpathSync(worktree)])
    expect(h.calls.status).toEqual([realpathSync(worktree)])
    expect(existsSync(join(worktree, '.codegraph', 'codegraph.db'))).toBe(true)
    expect(readFileSync(join(main, '.codegraph', 'codegraph.db'), 'utf8')).toBe('main-index')
    expect(h.calls.init).not.toContain(realpathSync(main))
  })

  it('autoIndex=true：未索引的嵌套 Git 仓库在嵌套仓库根 init，不碰父仓库索引', async () => {
    const { main, nested } = makeNestedGitRepo()
    const h = createFakeMaintenance()
    const sub = join(nested, 'src')
    await expect(h.service.ensureReady(sub)).resolves.toBe(realpathSync(nested))
    expect(h.calls.init).toEqual([realpathSync(nested)])
    expect(h.calls.status).toEqual([realpathSync(nested)])
    expect(existsSync(join(nested, '.codegraph', 'codegraph.db'))).toBe(true)
    expect(readFileSync(join(main, '.codegraph', 'codegraph.db'), 'utf8')).toBe('main-index')
    expect(h.calls.init).not.toContain(realpathSync(main))
  })

  it('autoIndex=false：未索引的嵌套 Git 仓库直接拒绝，不借用父仓库索引也不写盘', async () => {
    const { main, nested } = makeNestedGitRepo()
    const h = createFakeMaintenance({ autoIndex: false })
    const error = await h.service.ensureReady(join(nested, 'src')).then(() => undefined, (e: unknown) => e as Error)
    expect(error?.message).toContain('嵌套仓库')
    expect(error?.message).toContain('autoIndex=false')
    expect(error?.message).toContain(realpathSync(nested))
    expect(error?.message).toContain(realpathSync(main))
    expect(h.calls.init).toEqual([])
    expect(h.calls.status).toEqual([])
    expect(h.calls.maintenance).toBe(0)
    expect(existsSync(join(nested, '.codegraph'))).toBe(false)
    expect(readFileSync(join(main, '.codegraph', 'codegraph.db'), 'utf8')).toBe('main-index')
  })

  it('autoIndex=false：未索引的嵌套 Git 仓库没有上层索引时仍放行且不写盘', async () => {
    const { main, nested } = makeNestedGitRepo({ parentIndexed: false })
    const h = createFakeMaintenance({ autoIndex: false })
    await expect(h.service.ensureReady(nested)).resolves.toBeUndefined()
    expect(h.calls.init).toEqual([])
    expect(h.calls.status).toEqual([])
    expect(h.calls.maintenance).toBe(0)
    expect(existsSync(join(nested, '.codegraph'))).toBe(false)
    expect(existsSync(join(main, '.codegraph'))).toBe(false)
  })

  it('autoIndex=false 且手动清冷却后仍不自动写盘（autoIndex 开关优先）', async () => {
    const repo = makeGitRepo()
    const h = createFakeMaintenance({ autoIndex: false })
    h.service.clearCooldown(repo)
    await expect(h.service.ensureReady(repo)).resolves.toBeUndefined()
    expect(h.calls.init).toEqual([])
    expect(existsSync(join(repo, '.codegraph'))).toBe(false)
  })

  it('ensureReady 返回解析出的 indexed root（子目录 -> root；非 Git 已索引项目也返回 root）', async () => {
    const repo = makeGitRepo(true)
    const sub = join(repo, 'src', 'deep')
    mkdirSync(sub, { recursive: true })
    const h = createFakeMaintenance()
    await expect(h.service.ensureReady(sub)).resolves.toBe(realpathSync(repo))
    expect(h.calls.status).toEqual([realpathSync(repo)])

    const plain = mkdtempSync(join(sandbox, 'manual-indexed-'))
    mkdirSync(join(plain, '.codegraph'))
    writeFileSync(join(plain, '.codegraph', 'codegraph.db'), 'x')
    const h2 = createFakeMaintenance()
    await expect(h2.service.ensureReady(plain)).resolves.toBe(realpathSync(plain))
    expect(h2.calls.maintenance).toBe(0)
  })

  it('forget 清除 path/子目录/符号链接对应的失败与冷却内存记录，但不删除任何文件', async () => {
    const repo = makeGitRepo(true)
    const root = realpathSync(repo)
    const sub = join(repo, 'src')
    mkdirSync(sub)
    const h = createFakeMaintenance()
    h.controls.statusError = new Error('status boom\nstderr-forget')
    await expect(h.service.ensureReady(repo)).rejects.toThrow(/自动检查索引状态失败/)
    expect(h.service.state(repo).lastFailure).toBeDefined()
    expect(h.service.state(repo).cooldownUntil).toBeDefined()
    expect(h.service.states()).toHaveLength(1)

    h.service.forget(sub)
    expect(h.service.state(repo).lastFailure).toBeUndefined()
    expect(h.service.state(repo).cooldownUntil).toBeUndefined()
    expect(h.service.states()).toEqual([])
    expect(existsSync(join(repo, '.codegraph', 'codegraph.db'))).toBe(true)

    // 再次失败后用符号链接路径 forget 也能清掉 root 记录
    const link = join(sandbox, 'forget-link-' + Date.now())
    symlinkSync(repo, link, 'dir')
    await expect(h.service.ensureReady(repo)).rejects.toThrow(/自动检查索引状态失败/)
    expect(h.service.state(root).lastFailure).toBeDefined()
    h.service.forget(link)
    expect(h.service.states()).toEqual([])
    expect(existsSync(join(repo, '.codegraph', 'codegraph.db'))).toBe(true)
  })

  it('HEAD 变化：grace 后在维护窗口内重读 status；无 stale 且无 pending 时只读跳过', async () => {
    const repo = makeGitRepo(true)
    const root = realpathSync(repo)
    let insideWindow = false
    const h = createFakeMaintenance({ status: FRESH_STATUS })
    h.controls.maintenance = async (work) => {
      insideWindow = true
      try {
        return await work()
      } finally {
        insideWindow = false
      }
    }
    const statusInside: boolean[] = []
    h.controls.status = () => {
      statusInside.push(insideWindow)
      return FRESH_STATUS
    }
    await h.service.handleHeadChange(repo)
    expect(h.calls.maintenance).toBe(1)
    expect(h.calls.status).toEqual([root])
    expect(statusInside).toEqual([true])
    expect(h.calls.index).toEqual([])
    expect(h.calls.sync).toEqual([])
    expect(h.service.state(repo).lastFailure).toBeUndefined()
    expect(h.service.state(repo).cooldownUntil).toBeUndefined()
  })

  it('HEAD 变化遇到 stale 信号：维护窗口内全量 index（不是 sync），随后新鲜则跳过', async () => {
    const repo = makeGitRepo(true)
    const root = realpathSync(repo)
    const h = createFakeMaintenance({ status: STALE_STATUS })
    await h.service.handleHeadChange(repo)
    expect(h.calls.maintenance).toBe(1)
    expect(h.calls.status).toEqual([root])
    expect(h.calls.index).toEqual([root])
    expect(h.calls.sync).toEqual([])
    expect(h.service.state(repo).lastFailure).toBeUndefined()
    expect(h.service.state(repo).cooldownUntil).toBeUndefined()

    await h.service.handleHeadChange(repo)
    expect(h.calls.maintenance).toBe(2)
    expect(h.calls.status).toEqual([root, root])
    expect(h.calls.index).toEqual([root])
    expect(h.calls.sync).toEqual([])
  })

  it('HEAD 变化遇到 pendingChanges：增量 sync；stale 与 pending 同时存在时优先全量 index', async () => {
    const repo = makeGitRepo(true)
    const root = realpathSync(repo)
    const pendingStatus = {
      ...FRESH_STATUS,
      pendingChanges: { added: 2, modified: 1, removed: 0 },
    }
    const h = createFakeMaintenance({ status: pendingStatus })
    await h.service.handleHeadChange(repo)
    expect(h.calls.maintenance).toBe(1)
    expect(h.calls.status).toEqual([root])
    expect(h.calls.index).toEqual([])
    expect(h.calls.sync).toEqual([root])

    const both = { ...STALE_STATUS, pendingChanges: { added: 3, modified: 0, removed: 0 } }
    const h2 = createFakeMaintenance({ status: both })
    await h2.service.handleHeadChange(repo)
    expect(h2.calls.index).toEqual([root])
    expect(h2.calls.sync).toEqual([])
  })

  it('HEAD 变化：grace 可注入（默认 1000ms），sleep 结束前不进入维护窗口', async () => {
    const repo = makeGitRepo(true)
    const root = realpathSync(repo)
    const slept: number[] = []
    let release!: () => void
    const h = createFakeMaintenance({
      headGraceMs: 1000,
      sleep: (ms) => {
        slept.push(ms)
        return new Promise<void>((resolveSleep) => { release = resolveSleep })
      },
    })
    const promise = h.service.handleHeadChange(repo)
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 0))
    expect(slept).toEqual([1000])
    expect(h.calls.maintenance).toBe(0)
    expect(h.calls.status).toEqual([])
    expect(h.service.state(repo).inFlight).toBe('head')
    release()
    await promise
    expect(h.calls.maintenance).toBe(1)
    expect(h.calls.status).toEqual([root])
    expect(h.service.state(repo).inFlight).toBeUndefined()

    // 注入 0 时不 sleep
    const slept0: number[] = []
    const h0 = createFakeMaintenance({ headGraceMs: 0, sleep: async (ms) => { slept0.push(ms) } })
    await h0.service.handleHeadChange(repo)
    expect(slept0).toEqual([])
    expect(h0.calls.maintenance).toBe(1)
  })

  it('HEAD 变化：autoIndex=false 时绝不调用 status/index/sync，也不进维护窗口', async () => {
    const repo = makeGitRepo(true)
    const h = createFakeMaintenance({ autoIndex: false, status: STALE_STATUS })
    await h.service.handleHeadChange(repo)
    await h.service.handleHeadChange(repo)
    expect(h.calls).toMatchObject({ status: [], init: [], index: [], sync: [], maintenance: 0 })
    expect(h.service.state(repo).lastFailure).toBeUndefined()
  })

  it('HEAD 变化失败：记录最近错误与日志、不写冷却；下一次 HEAD 变化可重试', async () => {
    const repo = makeGitRepo(true)
    const root = realpathSync(repo)
    const warnings: string[] = []
    const h = createFakeMaintenance({
      status: STALE_STATUS,
      logger: { log: () => {}, warn: (message) => warnings.push(message) },
    })
    h.controls.indexError = new Error('Command failed: codegraph index -- ' + root + '\nhead-index-boom')
    const error = await h.service.handleHeadChange(repo).then(() => undefined, (e: unknown) => e as Error)
    expect(error?.message).toContain('自动重建索引失败')
    expect(error?.message).toContain('head-index-boom')
    expect(warnings.some((line) => line.includes('head-index-boom'))).toBe(true)
    expect(h.service.state(repo).lastFailure).toMatchObject({ action: 'index', root, path: root })
    expect(h.service.state(repo).cooldownUntil).toBeUndefined()

    // 下一次 HEAD 变化重试（stale 仍在、CLI 恢复）
    h.controls.indexError = undefined
    await h.service.handleHeadChange(repo)
    expect(h.calls.index).toEqual([root, root])
    expect(h.calls.maintenance).toBe(2)
    expect(h.service.state(repo).lastFailure?.action).toBe('index')

    // sync 失败与 status 失败也各自记录最近错误、不写冷却
    const pendingStatus = { ...FRESH_STATUS, pendingChanges: { added: 1, modified: 0, removed: 0 } }
    const hSync = createFakeMaintenance({ status: pendingStatus })
    hSync.controls.syncError = new Error('sync boom\nhead-sync-boom')
    const syncError = await hSync.service.handleHeadChange(repo).then(() => undefined, (e: unknown) => e as Error)
    expect(syncError?.message).toContain('自动同步索引失败')
    expect(syncError?.message).toContain('head-sync-boom')
    expect(hSync.service.state(repo).lastFailure).toMatchObject({ action: 'sync' })
    expect(hSync.service.state(repo).cooldownUntil).toBeUndefined()

    const hStatus = createFakeMaintenance({ status: FRESH_STATUS })
    hStatus.controls.statusError = new Error('status boom\nhead-status-boom')
    const statusError = await hStatus.service.handleHeadChange(repo).then(() => undefined, (e: unknown) => e as Error)
    expect(statusError?.message).toContain('自动检查索引状态失败')
    expect(statusError?.message).toContain('head-status-boom')
    expect(hStatus.service.state(repo).lastFailure).toMatchObject({ action: 'status' })
    expect(hStatus.service.state(repo).cooldownUntil).toBeUndefined()
    expect(hStatus.calls.maintenance).toBe(1)
  })

  it('HEAD 变化尊重阶段 2 已有的失败冷却（不绕过手动清冷却）', async () => {
    const repo = makeGitRepo(true)
    const root = realpathSync(repo)
    const h = createFakeMaintenance({ status: STALE_STATUS })
    h.controls.statusError = new Error('stage2 status boom')
    await expect(h.service.ensureReady(repo)).rejects.toThrow(/自动检查索引状态失败/)
    expect(h.service.state(repo).cooldownUntil).toBeDefined()
    expect(h.calls.status).toEqual([root])
    expect(h.calls.maintenance).toBe(0)
    h.controls.statusError = undefined
    await h.service.handleHeadChange(repo)
    expect(h.calls.status).toEqual([root])
    expect(h.calls.maintenance).toBe(0)
    expect(h.calls.index).toEqual([])
    expect(h.service.state(repo).cooldownUntil).toBeDefined()

    h.service.clearCooldown(repo)
    await h.service.handleHeadChange(repo)
    expect(h.calls.maintenance).toBe(1)
    expect(h.calls.index).toEqual([root])
  })

  it('同 root 并发 HEAD 变化共享 single-flight，并在结束后补跑一次（dirty 合并）', async () => {
    const repo = makeGitRepo(true)
    const root = realpathSync(repo)
    const h = createFakeMaintenance({ status: STALE_STATUS })
    const entered = deferred()
    const release = deferred()
    let indexCalls = 0
    h.controls.index = async () => {
      indexCalls += 1
      if (indexCalls === 1) {
        entered.resolve()
        await release.promise
      }
    }
    const first = h.service.handleHeadChange(repo)
    const second = h.service.handleHeadChange(repo)
    await entered.promise
    // 在途期间连续两次变化只合并成一个 dirty 标记
    const third = h.service.handleHeadChange(repo)
    expect(h.calls.status).toEqual([root])
    expect(h.calls.maintenance).toBe(1)
    expect(h.service.state(repo).inFlight).toBe('head')
    release.resolve()
    await Promise.all([first, second, third])
    expect(h.calls.maintenance).toBe(2)
    expect(h.calls.status).toEqual([root, root])
    expect(h.calls.index).toEqual([root, root])
    expect(h.service.state(repo).inFlight).toBeUndefined()
  })

  it('HEAD 在途期间 forget（removed）后不再补跑写盘', async () => {
    const repo = makeGitRepo(true)
    const root = realpathSync(repo)
    const h = createFakeMaintenance({ status: STALE_STATUS })
    const entered = deferred()
    const release = deferred()
    h.controls.index = async () => {
      entered.resolve()
      await release.promise
    }
    const first = h.service.handleHeadChange(repo)
    await entered.promise
    void h.service.handleHeadChange(repo)
    h.service.forget(repo)
    release.resolve()
    await first
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 10))
    expect(h.calls.maintenance).toBe(1)
    expect(h.calls.status).toEqual([root])
    expect(h.calls.index).toEqual([root])
    expect(h.service.state(repo).inFlight).toBeUndefined()
  })

  it('HEAD 维护在 grace 结束与取得窗口后复查 canRunHeadMaintenance；窗口排队时目录消失也跳过', async () => {
    const repo = makeGitRepo(true)
    const root = realpathSync(repo)
    let releaseSleep!: () => void
    let canRun = true
    const h = createFakeMaintenance({
      headGraceMs: 1000,
      sleep: () => new Promise<void>((resolveSleep) => { releaseSleep = resolveSleep }),
      canRunHeadMaintenance: () => canRun,
    })
    const promise = h.service.handleHeadChange(repo)
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 0))
    canRun = false
    releaseSleep()
    await promise
    expect(h.calls.maintenance).toBe(0)
    expect(h.calls.status).toEqual([])
    expect(h.calls.index).toEqual([])
    expect(h.calls.sync).toEqual([])
    expect(h.service.state(repo).lastFailure).toBeUndefined()
    expect(h.service.state(repo).cooldownUntil).toBeUndefined()

    // 窗口已排队但 work 尚未执行：pending（canRun=false）到达后不写盘
    const h2 = createFakeMaintenance({ status: STALE_STATUS })
    let queuedWork: (() => Promise<void>) | undefined
    h2.controls.maintenance = (work) => new Promise<void>((resolveRun, rejectRun) => {
      queuedWork = async () => {
        try {
          resolveRun(await work())
        } catch (error) {
          rejectRun(error)
        }
      }
    })
    const queuedRun = h2.service.handleHeadChange(repo)
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 0))
    expect(queuedWork).toBeDefined()
    h2.controls.canRunHeadMaintenance = () => false
    await queuedWork!()
    await queuedRun
    expect(h2.calls.maintenance).toBe(1)
    expect(h2.calls.status).toEqual([])
    expect(h2.calls.index).toEqual([])
    expect(h2.calls.sync).toEqual([])
    expect(h2.service.state(repo).lastFailure).toBeUndefined()

    // 窗口排队期间 root 被删除：拿到窗口后同样跳过
    const repo3 = makeGitRepo(true)
    const h3 = createFakeMaintenance({ status: STALE_STATUS })
    let queuedWork3: (() => Promise<void>) | undefined
    h3.controls.maintenance = (work) => new Promise<void>((resolveRun, rejectRun) => {
      queuedWork3 = async () => {
        try {
          resolveRun(await work())
        } catch (error) {
          rejectRun(error)
        }
      }
    })
    const queuedRun3 = h3.service.handleHeadChange(repo3)
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 0))
    expect(queuedWork3).toBeDefined()
    rmSync(repo3, { recursive: true, force: true })
    await queuedWork3!()
    await queuedRun3
    expect(h3.calls.maintenance).toBe(1)
    expect(h3.calls.status).toEqual([])
    expect(h3.calls.index).toEqual([])
    expect(h3.calls.sync).toEqual([])
    expect(h3.service.state(repo3).lastFailure).toBeUndefined()
    // 原 repo 仍在，未被前置测试破坏
    expect(existsSync(join(repo, '.codegraph', 'codegraph.db'))).toBe(true)
    expect(root).toBe(realpathSync(repo))
  })
})

/* ------------------------------------------------------------------ *
 * index.ts 装配：用假 bridge + stub CLI 跑真实 apply 与路由
 * ------------------------------------------------------------------ */

interface CapturedRoute {
  kind: string
  path: string
  handler: (req: unknown, res: unknown) => unknown
}

function fakeReq(init: { method?: string; url?: string; body?: unknown } = {}): unknown {
  const payload = init.body === undefined ? undefined : Buffer.from(JSON.stringify(init.body))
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

function fakeRes(): { status: number | undefined; body: Record<string, unknown> | undefined; res: unknown } {
  const state: { status?: number; body?: Record<string, unknown> } = {}
  return {
    get status() { return state.status },
    get body() { return state.body },
    res: {
      writeHead(status: number) { state.status = status },
      end(body?: string) {
        state.body = body === undefined ? undefined : (JSON.parse(body) as Record<string, unknown>)
        ;(state as { writableEnded?: boolean }).writableEnded = true
      },
      on() {},
      get writableEnded() { return (state as { writableEnded?: boolean }).writableEnded === true },
    },
  }
}

async function callRoute(
  routes: Map<string, CapturedRoute>,
  path: string,
  init: { method?: string; url?: string; body?: unknown } = {},
): Promise<{ status: number | undefined; body: Record<string, unknown> | undefined }> {
  const route = routes.get(path)
  expect(route, '未注册路由 ' + path).toBeDefined()
  const capture = fakeRes()
  await route?.handler(fakeReq(init), capture.res)
  return capture
}

type BridgeAppRoutes = Map<string, CapturedRoute> & {
  emitCleanup(event: unknown): void
  isEventSubscribed(name: string): boolean
  eventDisposedCount(name: string): number
  updateSettings(patch: Record<string, unknown>): Promise<void>
  cleanup(): void
}

function mountBridgeApp(
  command: string,
  extra: Record<string, unknown> = {},
  options: { withSettings?: boolean } = {},
): BridgeAppRoutes {
  const routes = new Map<string, CapturedRoute>()
  const listeners: Array<() => void> = []
  const eventListeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const disposedCounts = new Map<string, number>()
  const disposers: Array<() => void> = []
  const effectCleanups: Array<() => void> = []
  const on = (name: string, listener: (...args: unknown[]) => unknown) => {
    if (name === 'session/event') listeners.push(listener as () => void)
    const list = eventListeners.get(name) ?? []
    list.push(listener)
    eventListeners.set(name, list)
    let disposed = false
    const dispose = () => {
      if (disposed) return
      disposed = true
      disposedCounts.set(name, (disposedCounts.get(name) ?? 0) + 1)
      const current = eventListeners.get(name)
      if (current !== undefined) {
        const index = current.indexOf(listener)
        if (index !== -1) current.splice(index, 1)
      }
    }
    disposers.push(dispose)
    return dispose
  }
  const effect = (fn: () => unknown) => {
    const cleanup = fn()
    if (typeof cleanup === 'function') effectCleanups.push(cleanup as () => void)
    return cleanup
  }
  const settingsStore: Record<string, unknown> = {}
  const emitVolatile = (): void => {
    for (const listener of [...(eventListeners.get('loader/volatile-update') ?? [])]) listener()
  }
  const settings = {
    describe: () => [{ ns: 'codegraph', value: { ...settingsStore } }],
    update: async (_ns: string, patch: Record<string, unknown>) => {
      Object.assign(settingsStore, patch)
      emitVolatile()
    },
    configure: () => () => {},
  }
  const base = {
    events: {
      on(_name: string, listener: () => void) {
        listeners.push(listener)
        return () => {}
      },
    },
    on,
    effect,
  }
  const ctx = {
    ...base,
    get: (name: string) => (name === 'settings' ? settings : undefined),
    inject(names: string[], callback: (sub: unknown) => void) {
      if (options.withSettings === true && names.includes('settings')) {
        callback({
          ...base,
          get: (name: string) => (name === 'settings' ? settings : undefined),
          settings,
        })
      }
      if (!names.includes('webServer')) return
      callback({
        effect,
        webServer: {
          register(route: CapturedRoute) {
            routes.set(route.path, route)
            return () => {}
          },
        },
      })
    },
  }
  const defaultPath = mkdtempSync(join(sandbox, 'bridge-default-'))
  apply(ctx as never, {
    command,
    defaultPath,
    announceToAgent: false,
    usageGuidance: false,
    ...extra,
  } as never)
  const mounted = routes as BridgeAppRoutes
  mounted.emitCleanup = (event: unknown) => {
    for (const listener of [...(eventListeners.get('worktree/cleanup') ?? [])]) listener(event)
  }
  mounted.isEventSubscribed = (name: string) => (eventListeners.get(name)?.length ?? 0) > 0
  mounted.eventDisposedCount = (name: string) => disposedCounts.get(name) ?? 0
  mounted.updateSettings = async (patch: Record<string, unknown>) => {
    await settings.update('codegraph', patch)
  }
  mounted.cleanup = () => {
    for (const cleanup of effectCleanups.splice(0).reverse()) {
      try {
        cleanup()
      } catch { /* 卸载清理失败不阻塞测试收尾 */ }
    }
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch { /* 卸载清理失败不阻塞测试收尾 */ }
    }
  }
  return mounted
}

function writeNamedStub(name: string, lines: string[]): string {
  return writeStubCli(stubDir, name, lines.join('\n'))
}

describe('index.ts 装配与手动维护窗口（stub CLI + 假 bridge）', () => {
  it('MCP 自动建子仓索引后，面板刷新到独立根并保留原子目录的显示设置', async () => {
    const { main, nested } = makeNestedGitRepo()
    const sub = join(nested, 'src')
    const stub = writeNamedStub('nested-status', [
      "const args = process.argv.slice(2)",
      "if (args[0] === '--version') { console.log('1.6.7'); process.exit(0) }",
      'const parent = ' + JSON.stringify(main),
      'const child = ' + JSON.stringify(nested),
      "if (args[0] === 'init') {",
      "  fs.mkdirSync(path.join(args.at(-1), '.codegraph'))",
      "  fs.writeFileSync(path.join(args.at(-1), '.codegraph', 'codegraph.db'), 'child')",
      '}',
      "const projectPath = fs.existsSync(path.join(child, '.codegraph', 'codegraph.db')) ? child : parent",
      'console.log(JSON.stringify({ initialized: true, projectPath, fileCount: projectPath === child ? 2 : 99 }))',
    ])
    const routes = mountBridgeApp(stub, { defaultPath: main })
    const deps = bridgeMocks.state.deps!
    const list = async (route = 'summary/list') => {
      const response = await callRoute(routes, '/api/dsh-codegraph/' + route)
      return (response.body?.projects as Array<{ path: string; indexed: boolean }>).filter((row) => row.path.startsWith(main))
    }
    const status = () => callRoute(routes, '/api/dsh-codegraph/status', {
      url: '/api/dsh-codegraph/status?path=' + encodeURIComponent(sub),
    })
    try {
      deps.onProjectPath!(sub)
      expect((await status()).body?.status).toMatchObject({ initialized: false, projectPath: sub })
      expect(await list()).toMatchObject([{ path: main, indexed: true }, { path: sub, indexed: false }])
      const sync = await callRoute(routes, '/api/dsh-codegraph/sync', { method: 'POST', body: { path: sub } })
      expect(sync.body?.error).toContain('当前仓库没有可同步的索引')
      for (const [route, body] of [['rename', { name: 'child' }], ['visibility', { hidden: true }], ['describe', { text: 'manual note' }]] as const) {
        const response = await callRoute(routes, '/api/dsh-codegraph/summary/' + route, {
          method: 'POST', body: { path: sub, ...body },
        })
        expect(response.status).toBe(200)
      }
      await deps.beforeCall!({ name: 'mcp__codegraph__codegraph_explore', args: { projectPath: sub }, projectPath: sub })
      deps.onProjectPath!(nested)
      for (const route of ['summary/list', 'projects']) {
        const rows = await list(route)
        expect(rows).toHaveLength(2)
        expect(rows.find((row) => row.path === nested)).toMatchObject({
          name: 'child', indexed: true, hidden: true, summary: { text: 'manual note', source: 'manual' },
        })
      }
      expect((await status()).body?.status).toMatchObject({ initialized: true, projectPath: nested, fileCount: 2 })
      expect(readFileSync(join(main, '.codegraph', 'codegraph.db'), 'utf8')).toBe('main-index')
    } finally {
      routes.cleanup()
    }
  })

  it('手动 /init /index /sync /uninit 全部经过桥接维护窗口；诊断字段可见', async () => {
    bridgeMocks.state.maintenanceCalls = 0
    const echo = writeNamedStub('bridge-echo', [
      'console.log(JSON.stringify(process.argv.slice(2)))',
    ])
    const routes = mountBridgeApp(echo)
    const deps = bridgeMocks.state.deps
    expect(deps?.beforeCall).toBeTypeOf('function')

    const freshInit = mkdtempSync(join(sandbox, 'manual-init-'))
    const freshSync = mkdtempSync(join(sandbox, 'manual-sync-'))
    const freshIndex = makeGitRepo(true)
    const freshUninit = makeGitRepo(true)

    let before = bridgeMocks.state.maintenanceCalls
    let capture = await callRoute(routes, '/api/dsh-codegraph/init', { method: 'POST', body: { path: freshInit } })
    expect(capture.status).toBe(200)
    expect(bridgeMocks.state.maintenanceCalls).toBe(before + 1)

    before = bridgeMocks.state.maintenanceCalls
    capture = await callRoute(routes, '/api/dsh-codegraph/sync', { method: 'POST', body: { path: freshSync } })
    expect(capture.status).toBe(200)
    expect(bridgeMocks.state.maintenanceCalls).toBe(before + 1)

    before = bridgeMocks.state.maintenanceCalls
    capture = await callRoute(routes, '/api/dsh-codegraph/index', { method: 'POST', body: { path: freshIndex } })
    expect(capture.status).toBe(200)
    expect(bridgeMocks.state.maintenanceCalls).toBe(before + 1)

    before = bridgeMocks.state.maintenanceCalls
    capture = await callRoute(routes, '/api/dsh-codegraph/uninit', { method: 'POST', body: { path: freshUninit } })
    expect(capture.status).toBe(200)
    expect(bridgeMocks.state.maintenanceCalls).toBe(before + 1)

    const defaultPath = await callRoute(routes, '/api/dsh-codegraph/default-path')
    expect(defaultPath.status).toBe(200)
    expect(defaultPath.body?.autoIndex).toBe(true)
    expect(defaultPath.body?.indexMaintenance).toBeTypeOf('object')

    const diagnose = await callRoute(routes, '/api/dsh-codegraph/diagnose')
    expect(diagnose.status).toBe(200)
    expect(diagnose.body?.autoIndex).toBe(true)
    expect(Array.isArray(diagnose.body?.indexMaintenance)).toBe(true)
    const report = String(diagnose.body?.report ?? '')
    expect(report).toContain('自动索引维护（bridge beforeCall）')
    expect(report).toContain('autoIndex：开')
  })

  it('自动 init 失败进入冷却并在 /diagnose、/default-path 可见；手动 /index 清冷却后自动路径重试', async () => {
    bridgeMocks.state.maintenanceCalls = 0
    const repo = makeGitRepo()
    const root = realpathSync(repo)
    const logFile = join(sandbox, 'auto-index-manual-index.log')
    writeFileSync(logFile, '')
    const countFile = join(sandbox, 'auto-index-manual-index.count')
    const stub = writeNamedStub('bridge-init-then-index', [
      'const log = ' + JSON.stringify(logFile),
      'const countFile = ' + JSON.stringify(countFile),
      'const args = process.argv.slice(2)',
      "fs.appendFileSync(log, JSON.stringify(args) + String.fromCharCode(10))",
      "if (args[0] === '--version') { process.stdout.write('1.6.7'); process.exit(0) }",
      "if (args[0] === 'init') {",
      '  let n = 0',
      "  try { n = Number(fs.readFileSync(countFile, 'utf8')) || 0 } catch {}",
      '  n += 1',
      '  fs.writeFileSync(countFile, String(n))',
      "  if (n === 1) { console.error('init-stub-boom'); process.exit(5) }",
      '  const target = args[args.length - 1]',
      "  fs.mkdirSync(path.join(target, '.codegraph'), { recursive: true })",
      "  fs.writeFileSync(path.join(target, '.codegraph', 'codegraph.db'), '')",
      "  console.log('done')",
      '  process.exit(0)',
      '}',
      "if (args[0] === 'status') {",
      '  const target = args[args.length - 1]',
      "  const indexed = fs.existsSync(path.join(target, '.codegraph', 'codegraph.db'))",
      "  if (indexed) console.log(JSON.stringify({ version: '1.6.7', index: { builtWithVersion: '1.6.7', builtWithExtractionVersion: 25, currentExtractionVersion: 25, reindexRecommended: false } }))",
      "  else console.log(JSON.stringify({ initialized: false, version: '1.6.7' }))",
      '  process.exit(0)',
      '}',
      'console.log(JSON.stringify(args))',
    ])
    const routes = mountBridgeApp(stub, { defaultPath: repo })
    const deps = bridgeMocks.state.deps
    expect(deps?.beforeCall).toBeTypeOf('function')
    expect(bridgeMocks.state.maintenanceCalls).toBe(0)

    const failure = await deps!.beforeCall!({
      name: 'mcp__codegraph__codegraph_explore',
      args: { query: 'q', projectPath: repo },
      projectPath: repo,
    }).then(() => undefined, (e: unknown) => e as Error)
    expect(failure?.message).toContain('自动初始化索引失败')
    expect(failure?.message).toContain('init-stub-boom')
    expect(failure?.message).toContain('可在 60 秒后重试或手动重建')
    expect(existsSync(join(repo, '.codegraph'))).toBe(false)
    expect(bridgeMocks.state.maintenanceCalls).toBe(1)

    const defaultPath = await callRoute(routes, '/api/dsh-codegraph/default-path')
    const defaultMaintenance = defaultPath.body?.indexMaintenance as Record<string, unknown>
    expect(defaultMaintenance?.cooldownRemainingMs).toBeGreaterThan(0)
    expect((defaultMaintenance?.lastFailure as Record<string, unknown>)?.action).toBe('init')

    const diagnose = await callRoute(routes, '/api/dsh-codegraph/diagnose')
    const report = String(diagnose.body?.report ?? '')
    expect(report).toContain('自动索引维护（bridge beforeCall）')
    expect(report).toContain('init-stub-boom')
    expect(report).toContain('冷却：剩余')
    const maintenanceStates = diagnose.body?.indexMaintenance as Array<Record<string, unknown>>
    expect(maintenanceStates[0]?.lastFailure).toMatchObject({ action: 'init', root, path: root })

    // 手动 /index 清冷却并走同一维护窗口
    const indexed = await callRoute(routes, '/api/dsh-codegraph/index', { method: 'POST', body: { path: repo } })
    expect(indexed.status).toBe(200)
    expect(bridgeMocks.state.maintenanceCalls).toBe(2)

    // 冷却已清：自动路径再次尝试 init，第二次成功建索引后 status 新鲜
    await expect(deps!.beforeCall!({
      name: 'mcp__codegraph__codegraph_explore',
      args: { query: 'q', projectPath: repo },
      projectPath: repo,
    })).resolves.toBeUndefined()
    expect(existsSync(join(repo, '.codegraph', 'codegraph.db'))).toBe(true)
    expect(bridgeMocks.state.maintenanceCalls).toBe(3)
    expect(readFileSync(logFile, 'utf8')).toContain('"init","--yes","--local-only","--"')
  })

  it('手动 /init 清冷却：自动 init 失败后调用 /init，下一次自动路径重新尝试并成功', async () => {
    bridgeMocks.state.maintenanceCalls = 0
    const repo = makeGitRepo()
    const countFile = join(sandbox, 'auto-init-manual-init.count')
    const stub = writeNamedStub('bridge-init-manual-init', [
      'const countFile = ' + JSON.stringify(countFile),
      'const args = process.argv.slice(2)',
      "if (args[0] === '--version') { process.stdout.write('1.6.7'); process.exit(0) }",
      "if (args[0] === 'init') {",
      '  let n = 0',
      "  try { n = Number(fs.readFileSync(countFile, 'utf8')) || 0 } catch {}",
      '  n += 1',
      '  fs.writeFileSync(countFile, String(n))',
      "  if (n === 1) { console.error('init-manual-boom'); process.exit(5) }",
      '  if (n >= 3) {',
      '    const target = args[args.length - 1]',
      "    fs.mkdirSync(path.join(target, '.codegraph'), { recursive: true })",
      "    fs.writeFileSync(path.join(target, '.codegraph', 'codegraph.db'), '')",
      '  }',
      "  console.log('done')",
      '  process.exit(0)',
      '}',
      "if (args[0] === 'status') {",
      '  const target = args[args.length - 1]',
      "  const indexed = fs.existsSync(path.join(target, '.codegraph', 'codegraph.db'))",
      "  if (indexed) console.log(JSON.stringify({ version: '1.6.7', index: { builtWithVersion: '1.6.7', builtWithExtractionVersion: 25, currentExtractionVersion: 25, reindexRecommended: false } }))",
      "  else console.log(JSON.stringify({ initialized: false, version: '1.6.7' }))",
      '  process.exit(0)',
      '}',
      'console.log(JSON.stringify(args))',
    ])
    const routes = mountBridgeApp(stub, { defaultPath: repo })
    const deps = bridgeMocks.state.deps
    const failure = await deps!.beforeCall!({
      name: 'mcp__codegraph__codegraph_explore',
      args: { query: 'q', projectPath: repo },
      projectPath: repo,
    }).then(() => undefined, (e: unknown) => e as Error)
    expect(failure?.message).toContain('init-manual-boom')
    expect(bridgeMocks.state.maintenanceCalls).toBe(1)

    const manualInit = await callRoute(routes, '/api/dsh-codegraph/init', { method: 'POST', body: { path: repo } })
    expect(manualInit.status).toBe(200)
    expect(bridgeMocks.state.maintenanceCalls).toBe(2)
    expect(existsSync(join(repo, '.codegraph'))).toBe(false)

    await expect(deps!.beforeCall!({
      name: 'mcp__codegraph__codegraph_explore',
      args: { query: 'q', projectPath: repo },
      projectPath: repo,
    })).resolves.toBeUndefined()
    expect(bridgeMocks.state.maintenanceCalls).toBe(3)
    expect(existsSync(join(repo, '.codegraph', 'codegraph.db'))).toBe(true)
    expect(readFileSync(countFile, 'utf8')).toBe('3')
  })

  it('autoIndex=false：装配后的 beforeCall 不写盘、不进入维护窗口，诊断显示关闭', async () => {
    bridgeMocks.state.maintenanceCalls = 0
    const repo = makeGitRepo()
    const echo = writeNamedStub('bridge-echo-off', [
      'console.log(JSON.stringify(process.argv.slice(2)))',
    ])
    const routes = mountBridgeApp(echo, { defaultPath: repo, autoIndex: false })
    const deps = bridgeMocks.state.deps
    await expect(deps!.beforeCall!({
      name: 'mcp__codegraph__codegraph_explore',
      args: { query: 'q', projectPath: repo },
      projectPath: repo,
    })).resolves.toBeUndefined()
    expect(existsSync(join(repo, '.codegraph'))).toBe(false)
    expect(bridgeMocks.state.maintenanceCalls).toBe(0)

    const diagnose = await callRoute(routes, '/api/dsh-codegraph/diagnose')
    expect(diagnose.body?.autoIndex).toBe(false)
    expect(String(diagnose.body?.report ?? '')).toContain('autoIndex：关')
    const defaultPath = await callRoute(routes, '/api/dsh-codegraph/default-path')
    expect(defaultPath.body?.autoIndex).toBe(false)
  })
})

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'user.name=Maintenance Test', '-c', 'user.email=maintenance@example.com', ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim()
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out')
    await sleep(20)
  }
}

describe('桥接装配：worktree/cleanup 生命周期与 HEAD watcher', () => {
  it('bridge 生效时订阅 worktree/cleanup：scheduled 阻断 beforeCall，removed 清理残留，卸载释放订阅', async () => {
    bridgeMocks.state.maintenanceCalls = 0
    const worktree = mkdtempSync(join(sandbox, 'cleanup-wt-'))
    mkdirSync(join(worktree, '.git'))
    writeFileSync(join(worktree, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    mkdirSync(join(worktree, '.codegraph'))
    writeFileSync(join(worktree, '.codegraph', 'codegraph.db'), 'old-index')
    const logFile = join(sandbox, 'cleanup-wt-stub.log')
    const stub = writeNamedStub('cleanup-wt-stub', [
      `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n')`,
      "const args = process.argv.slice(2)",
      "if (args[0] === 'init') { const root = args[args.length - 1]; fs.mkdirSync(path.join(root, '.codegraph'), { recursive: true }); fs.writeFileSync(path.join(root, '.codegraph', 'codegraph.db'), 'new') }",
      `if (args[0] === 'status') { console.log(JSON.stringify(${JSON.stringify(FRESH_STATUS)})) } else { console.log('ok') }`,
    ])
    const routes = mountBridgeApp(stub, { defaultPath: worktree })
    try {
      // 迁移是异步的；生命周期在迁移干净后才装配。
      await waitFor(() => routes.isEventSubscribed('worktree/cleanup'))
      expect(routes.isEventSubscribed('worktree/cleanup')).toBe(true)
      routes.emitCleanup({ sessionId: 's1', path: worktree, cleanup: { revision: 1, status: 'scheduled' } })
      const deps = bridgeMocks.state.deps
      await expect(deps!.beforeCall!({
        name: 'mcp__codegraph__codegraph_explore',
        args: { query: 'q', projectPath: worktree },
        projectPath: worktree,
      })).rejects.toThrow(/正在清理/)
      expect(existsSync(logFile)).toBe(false)

      routes.emitCleanup({ sessionId: 's1', path: worktree, cleanup: { revision: 1, status: 'removed' } })
      expect(existsSync(join(worktree, '.codegraph'))).toBe(false)
      // pending 已清：同一路径的 beforeCall 不再被「正在清理」拦住，而是走自动 init
      await expect(deps!.beforeCall!({
        name: 'mcp__codegraph__codegraph_explore',
        args: { query: 'q', projectPath: worktree },
        projectPath: worktree,
      })).resolves.toBeUndefined()
      expect(existsSync(join(worktree, '.codegraph', 'codegraph.db'))).toBe(true)
    } finally {
      routes.cleanup()
    }
    expect(routes.eventDisposedCount('worktree/cleanup')).toBeGreaterThanOrEqual(1)
    expect(routes.isEventSubscribed('worktree/cleanup')).toBe(false)
    // 卸载后的迟到事件不再被处理，也不会删除文件
    routes.emitCleanup({ sessionId: 's2', path: worktree, cleanup: { revision: 2, status: 'removed' } })
    expect(existsSync(join(worktree, '.codegraph', 'codegraph.db'))).toBe(true)
  })

  it('retained / failed 不删除 worktree 内的 .codegraph', async () => {
    bridgeMocks.state.maintenanceCalls = 0
    const worktree = mkdtempSync(join(sandbox, 'cleanup-retain-'))
    mkdirSync(join(worktree, '.codegraph'))
    writeFileSync(join(worktree, '.codegraph', 'codegraph.db'), 'keep')
    const echo = writeNamedStub('cleanup-retain-stub', ['console.log(JSON.stringify(process.argv.slice(2)))'])
    const routes = mountBridgeApp(echo, { defaultPath: worktree })
    try {
      await waitFor(() => routes.isEventSubscribed('worktree/cleanup'))
      routes.emitCleanup({ sessionId: 'r1', path: worktree, cleanup: { revision: 1, status: 'scheduled' } })
      routes.emitCleanup({ sessionId: 'r1', path: worktree, cleanup: { revision: 1, status: 'retained' } })
      expect(existsSync(join(worktree, '.codegraph', 'codegraph.db'))).toBe(true)
      await waitFor(() => bridgeMocks.state.maintenanceCalls >= 1)
      routes.emitCleanup({ sessionId: 'r2', path: worktree, cleanup: { revision: 2, status: 'scheduled' } })
      routes.emitCleanup({ sessionId: 'r2', path: worktree, cleanup: { revision: 2, status: 'failed' } })
      await sleep(20)
      expect(existsSync(join(worktree, '.codegraph', 'codegraph.db'))).toBe(true)
    } finally {
      routes.cleanup()
    }
  })

  it.skipIf(!hasGit)('/status 显式路径在 bridge 生效时挂 HEAD watcher：提交后经 grace 与维护窗口触发 sync', async () => {
    bridgeMocks.state.maintenanceCalls = 0
    const repo = mkdtempSync(join(sandbox, 'head-watch-'))
    try {
      execFileSync('git', ['init', '-b', 'main', repo], { stdio: 'ignore' })
    } catch {
      execFileSync('git', ['init', repo], { stdio: 'ignore' })
    }
    git(repo, ['commit', '--allow-empty', '-m', 'init'])
    mkdirSync(join(repo, '.codegraph'))
    writeFileSync(join(repo, '.codegraph', 'codegraph.db'), 'db')
    const logFile = join(sandbox, 'head-watch-stub.log')
    const pendingStatus = { ...FRESH_STATUS, pendingChanges: { added: 1, modified: 0, removed: 0 } }
    const stub = writeNamedStub('head-watch-stub', [
      `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n')`,
      "const args = process.argv.slice(2)",
      `if (args[0] === 'status') { console.log(JSON.stringify(${JSON.stringify(pendingStatus)})) } else { console.log('ok') }`,
    ])
    const routes = mountBridgeApp(stub, { defaultPath: repo })
    const readLog = (): string[] => {
      if (!existsSync(logFile)) return []
      return readFileSync(logFile, 'utf8').split('\n').filter((line) => line !== '').map((line) => line)
    }
    try {
      await waitFor(() => routes.isEventSubscribed('worktree/cleanup'))
      const status = await callRoute(routes, '/api/dsh-codegraph/status', {
        method: 'GET',
        url: '/api/dsh-codegraph/status?path=' + encodeURIComponent(repo),
      })
      expect(status.status).toBe(200)
      // 等初始 HEAD 基线建立
      await sleep(250)
      git(repo, ['commit', '--allow-empty', '-m', 'watcher-head-change'])
      await waitFor(() => readLog().some((line) => (JSON.parse(line) as string[])[0] === 'sync'), 10_000)
      expect(bridgeMocks.state.maintenanceCalls).toBeGreaterThanOrEqual(1)
      const syncCall = readLog().map((line) => JSON.parse(line) as string[]).find((args) => args[0] === 'sync')
      expect(syncCall?.slice(0, 2)).toEqual(['sync', '--'])
      expect(syncCall?.[2]).toBe(realpathSync(repo))
    } finally {
      routes.cleanup()
    }
  })

  it('关闭 mcpIntegration 回收清理订阅与 pending，重新开启后重新装配', async () => {
    bridgeMocks.state.maintenanceCalls = 0
    const worktree = mkdtempSync(join(sandbox, 'cleanup-switch-'))
    mkdirSync(join(worktree, '.git'))
    writeFileSync(join(worktree, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    mkdirSync(join(worktree, '.codegraph'))
    writeFileSync(join(worktree, '.codegraph', 'codegraph.db'), 'keep-on-switch')
    const logFile = join(sandbox, 'cleanup-switch-stub.log')
    const stub = writeNamedStub('cleanup-switch-stub', [
      `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n')`,
      "const args = process.argv.slice(2)",
      `if (args[0] === 'status') { console.log(JSON.stringify(${JSON.stringify(FRESH_STATUS)})) } else { console.log('ok') }`,
    ])
    const routes = mountBridgeApp(stub, { defaultPath: worktree }, { withSettings: true })
    try {
      await waitFor(() => routes.isEventSubscribed('worktree/cleanup'))
      expect(routes.isEventSubscribed('worktree/cleanup')).toBe(true)
      routes.emitCleanup({ sessionId: 'm1', path: worktree, cleanup: { revision: 1, status: 'scheduled' } })
      const deps = bridgeMocks.state.deps
      await expect(deps!.beforeCall!({
        name: 'mcp__codegraph__codegraph_explore',
        args: { query: 'q', projectPath: worktree },
        projectPath: worktree,
      })).rejects.toThrow(/正在清理/)

      await routes.updateSettings({ mcpIntegration: false })
      await waitFor(() => !routes.isEventSubscribed('worktree/cleanup'))
      expect(routes.isEventSubscribed('worktree/cleanup')).toBe(false)
      expect(routes.eventDisposedCount('worktree/cleanup')).toBeGreaterThanOrEqual(1)
      // 关闭 mcpIntegration 后 pending 已清（beforeCall 不再被「正在清理」拦住），也不再处理 cleanup 事件
      await expect(deps!.beforeCall!({
        name: 'mcp__codegraph__codegraph_explore',
        args: { query: 'q', projectPath: worktree },
        projectPath: worktree,
      })).resolves.toBeUndefined()
      routes.emitCleanup({ sessionId: 'm1', path: worktree, cleanup: { revision: 1, status: 'removed' } })
      expect(existsSync(join(worktree, '.codegraph', 'codegraph.db'))).toBe(true)

      await routes.updateSettings({ mcpIntegration: true })
      await waitFor(() => routes.isEventSubscribed('worktree/cleanup'))
      routes.emitCleanup({ sessionId: 'm2', path: worktree, cleanup: { revision: 2, status: 'scheduled' } })
      await expect(deps!.beforeCall!({
        name: 'mcp__codegraph__codegraph_explore',
        args: { query: 'q', projectPath: worktree },
        projectPath: worktree,
      })).rejects.toThrow(/正在清理/)
      routes.emitCleanup({ sessionId: 'm2', path: worktree, cleanup: { revision: 2, status: 'retained' } })
      expect(existsSync(join(worktree, '.codegraph', 'codegraph.db'))).toBe(true)
    } finally {
      routes.cleanup()
    }
  })
})
