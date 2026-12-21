/**
 * 阶段 3：DSH worktree/cleanup 生命周期（假 bridge，不启动真实 DSH 宿主）。
 * 覆盖 scheduled 共享维护窗口、final/超时恢复、并发与重复事件、删除边界、
 * pending 阻断、retained/failed 不删、bridge 失败恢复与 dispose。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { createWorktreeLifecycle, removeResidualIndexDir } from '../src/worktree-lifecycle.js'
import type { WorktreeLifecycleBridgeLike } from '../src/worktree-lifecycle.js'

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-cg-worktree-lifecycle-'))

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true })
})

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out')
    await sleep(5)
  }
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await sleep(0)
}

interface WorkRecord {
  resolved: boolean
  rejected: boolean
  error?: unknown
}

function createFakeBridge(options: { state?: string } = {}) {
  let bridgeState = options.state ?? 'ready'
  const calls = { maintenance: 0, start: 0 }
  const records: WorkRecord[] = []
  const bridge: WorktreeLifecycleBridgeLike = {
    status: () => ({ state: bridgeState }),
    runMaintenance<T>(work: () => Promise<T>): Promise<T> {
      calls.maintenance += 1
      bridgeState = 'restarting'
      const record: WorkRecord = { resolved: false, rejected: false }
      records.push(record)
      return Promise.resolve().then(work).then(
        (value) => {
          record.resolved = true
          bridgeState = 'ready'
          return value
        },
        (error: unknown) => {
          record.rejected = true
          record.error = error
          bridgeState = 'failed'
          throw error
        },
      )
    },
    async start() {
      calls.start += 1
      bridgeState = 'ready'
    },
  }
  return {
    bridge,
    calls,
    records,
    getState: () => bridgeState,
    setState: (state: string) => { bridgeState = state },
  }
}

interface QueuedBridgeOptions {
  initialState?: string
  rejectState?: string
  startFails?: boolean
}

/** runMaintenance 先把 work 排队（不立即执行），用于验证 final 早于窗口开始/拒绝重试。 */
function createQueuedBridge(options: QueuedBridgeOptions = {}) {
  let bridgeState = options.initialState ?? 'ready'
  const calls = { maintenance: 0, start: 0 }
  let pendingWork: (() => Promise<void>) | undefined
  let pendingReject: ((error: unknown) => void) | undefined
  const bridge: WorktreeLifecycleBridgeLike = {
    status: () => ({ state: bridgeState }),
    runMaintenance<T>(work: () => Promise<T>): Promise<T> {
      calls.maintenance += 1
      bridgeState = 'restarting'
      return new Promise<T>((resolveRun, rejectRun) => {
        pendingReject = (error) => {
          pendingWork = undefined
          pendingReject = undefined
          rejectRun(error)
        }
        pendingWork = async () => {
          try {
            const value = await work()
            resolveRun(value)
          } catch (error) {
            rejectRun(error)
          }
        }
      }).then(
        (value) => {
          bridgeState = 'ready'
          return value
        },
        (error: unknown) => {
          bridgeState = options.rejectState ?? (options.startFails === true ? 'stopped' : 'failed')
          throw error
        },
      )
    },
    async start() {
      calls.start += 1
      if (options.startFails === true) {
        bridgeState = 'failed'
        throw new Error('start failed')
      }
      bridgeState = 'ready'
    },
  }
  return {
    bridge,
    calls,
    getState: () => bridgeState,
    hasQueuedWork: () => pendingWork !== undefined,
    startQueuedWork: async () => {
      const run = pendingWork
      pendingWork = undefined
      if (run === undefined) throw new Error('no queued work')
      await run()
    },
    rejectQueuedWork: (error: unknown) => {
      const reject = pendingReject
      if (reject === undefined) throw new Error('no queued work to reject')
      pendingWork = undefined
      pendingReject = undefined
      reject(error)
      return undefined
    },
  }
}

/** 第一次维护立即被拒（模拟 bridge 还在 starting/failed 队列后失败），start 后第二次成功。 */
function createStartingRejectBridge() {
  let bridgeState = 'starting'
  const calls = { maintenance: 0, start: 0 }
  const records: WorkRecord[] = []
  let rejectNext = true
  const bridge: WorktreeLifecycleBridgeLike = {
    status: () => ({ state: bridgeState }),
    runMaintenance<T>(work: () => Promise<T>): Promise<T> {
      calls.maintenance += 1
      if (rejectNext) {
        rejectNext = false
        bridgeState = 'failed'
        return Promise.reject(new Error('bridge starting, maintenance rejected'))
      }
      bridgeState = 'restarting'
      const record: WorkRecord = { resolved: false, rejected: false }
      records.push(record)
      return Promise.resolve().then(work).then(
        (value) => {
          record.resolved = true
          bridgeState = 'ready'
          return value
        },
        (error: unknown) => {
          record.rejected = true
          record.error = error
          bridgeState = 'failed'
          throw error
        },
      )
    },
    async start() {
      calls.start += 1
      bridgeState = 'ready'
    },
  }
  return { bridge, calls, records, getState: () => bridgeState, setState: (state: string) => { bridgeState = state } }
}

function makeWorktree(prefix: string, withIndex = true): string {
  const dir = mkdtempSync(join(sandbox, prefix + '-'))
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'file.ts'), 'export const x = 1\n')
  if (withIndex) {
    mkdirSync(join(dir, '.codegraph'), { recursive: true })
    writeFileSync(join(dir, '.codegraph', 'codegraph.db'), 'db')
  }
  return dir
}

function makeSpies() {
  return {
    log: vi.fn(),
    warn: vi.fn(),
  }
}

describe('createWorktreeLifecycle', () => {
  it('scheduled 启动共享窗口并保持关闭；pending 阻断路径与子路径；removed 清理残留并恢复', async () => {
    const worktree = makeWorktree('wt-basic')
    const wtPath = resolve(worktree)
    const fake = createFakeBridge()
    const unwatchWithin = vi.fn()
    const forget = vi.fn()
    const logger = makeSpies()
    const lifecycle = createWorktreeLifecycle({
      bridge: fake.bridge,
      unwatchWithin,
      forget,
      logger,
    })

    lifecycle.handleEvent({
      sessionId: 's1',
      path: worktree,
      cleanup: { revision: 1, status: 'scheduled' },
    })
    expect(fake.calls.maintenance).toBe(1)
    expect(lifecycle.pendingPaths()).toEqual([wtPath])
    expect(lifecycle.isPendingPath(worktree)).toBe(true)
    expect(lifecycle.isPendingPath(join(worktree, 'src'))).toBe(true)
    expect(lifecycle.isPendingPath(join(worktree, 'src', 'file.ts'))).toBe(true)
    expect(lifecycle.isPendingPath(worktree + '-other')).toBe(false)
    expect(() => lifecycle.assertNotPending(worktree)).toThrow(/正在清理/)
    expect(() => lifecycle.assertNotPending(join(worktree, 'src'))).toThrow(/正在清理/)
    expect(() => lifecycle.assertNotPending(worktree + '-other')).not.toThrow()

    await flush()
    expect(fake.getState()).toBe('restarting')
    expect(fake.records[0]?.resolved).toBe(false)
    expect(lifecycle.state().windowActive).toBe(true)
    expect(existsSync(join(worktree, '.codegraph', 'codegraph.db'))).toBe(true)
    expect(unwatchWithin).not.toHaveBeenCalled()
    expect(forget).not.toHaveBeenCalled()

    lifecycle.handleEvent({
      sessionId: 's1',
      path: worktree,
      cleanup: { revision: 1, status: 'removed' },
    })
    expect(lifecycle.pendingPaths()).toEqual([])
    expect(lifecycle.isPendingPath(worktree)).toBe(false)
    expect(() => lifecycle.assertNotPending(worktree)).not.toThrow()
    expect(unwatchWithin).toHaveBeenCalledTimes(1)
    expect(unwatchWithin).toHaveBeenCalledWith(wtPath)
    expect(forget).toHaveBeenCalledTimes(1)
    expect(forget).toHaveBeenCalledWith(wtPath)
    expect(existsSync(join(worktree, '.codegraph'))).toBe(false)
    expect(existsSync(worktree)).toBe(true)
    expect(existsSync(join(worktree, 'src', 'file.ts'))).toBe(true)

    await waitFor(() => fake.getState() === 'ready' && fake.records[0]?.resolved === true)
    expect(lifecycle.state().windowActive).toBe(false)
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('并发清理共享一个窗口；retained/failed 不删文件；全部 final 后才恢复', async () => {
    const wtA = makeWorktree('wt-concurrent-a')
    const wtB = makeWorktree('wt-concurrent-b')
    const fake = createFakeBridge()
    const unwatchWithin = vi.fn()
    const forget = vi.fn()
    const lifecycle = createWorktreeLifecycle({ bridge: fake.bridge, unwatchWithin, forget })

    lifecycle.handleEvent({ sessionId: 's1', path: wtA, cleanup: { revision: 1, status: 'scheduled' } })
    lifecycle.handleEvent({ sessionId: 's2', path: wtB, cleanup: { revision: 1, status: 'scheduled' } })
    expect(fake.calls.maintenance).toBe(1)
    expect(lifecycle.pendingPaths().sort()).toEqual([resolve(wtA), resolve(wtB)].sort())
    await flush()
    expect(fake.getState()).toBe('restarting')

    lifecycle.handleEvent({ sessionId: 's1', path: wtA, cleanup: { revision: 1, status: 'retained' } })
    expect(lifecycle.pendingPaths()).toEqual([resolve(wtB)])
    expect(lifecycle.isPendingPath(wtA)).toBe(false)
    expect(lifecycle.isPendingPath(wtB)).toBe(true)
    expect(existsSync(join(wtA, '.codegraph', 'codegraph.db'))).toBe(true)
    await flush()
    expect(fake.records[0]?.resolved).toBe(false)
    expect(fake.calls.maintenance).toBe(1)
    expect(unwatchWithin).not.toHaveBeenCalled()
    expect(forget).not.toHaveBeenCalled()

    lifecycle.handleEvent({ sessionId: 's2', path: wtB, cleanup: { revision: 1, status: 'failed' } })
    expect(lifecycle.pendingPaths()).toEqual([])
    expect(existsSync(join(wtB, '.codegraph', 'codegraph.db'))).toBe(true)
    expect(unwatchWithin).not.toHaveBeenCalled()
    expect(forget).not.toHaveBeenCalled()
    await waitFor(() => fake.getState() === 'ready' && fake.records[0]?.resolved === true)
    expect(fake.calls.maintenance).toBe(1)
    expect(lifecycle.state().windowActive).toBe(false)
  })

  it('窗口仍在排队时 final removed 不立即删除，work 取得维护窗口后才删除并先于上游恢复', async () => {
    const worktree = makeWorktree('wt-early-final')
    const queued = createQueuedBridge()
    const unwatchWithin = vi.fn()
    const forget = vi.fn()
    const removedAtStates: string[] = []
    const lifecycle = createWorktreeLifecycle({
      bridge: queued.bridge,
      unwatchWithin,
      forget,
      removeIndexDir: (path) => {
        removedAtStates.push(queued.getState())
        return removeResidualIndexDir(path)
      },
      logger: makeSpies(),
    })
    lifecycle.handleEvent({ sessionId: 's1', path: worktree, cleanup: { revision: 7, status: 'scheduled' } })
    expect(queued.calls.maintenance).toBe(1)
    expect(queued.hasQueuedWork()).toBe(true)
    expect(queued.getState()).toBe('restarting')
    expect(lifecycle.state().windowWorkStarted).toBe(false)

    lifecycle.handleEvent({ sessionId: 's1', path: worktree, cleanup: { revision: 7, status: 'removed' } })
    expect(lifecycle.pendingPaths()).toEqual([])
    expect(lifecycle.state().pendingDeletes).toEqual([resolve(worktree)])
    // 窗口还在排队（work 未开始）：不立刻 rmSync
    expect(existsSync(join(worktree, '.codegraph'))).toBe(true)
    expect(removedAtStates).toEqual([])
    expect(unwatchWithin).toHaveBeenCalledTimes(1)
    expect(forget).toHaveBeenCalledTimes(1)

    await queued.startQueuedWork()
    // work 内删除发生时 bridge 仍处于 restarting（上游尚未恢复）
    expect(removedAtStates).toEqual(['restarting'])
    expect(existsSync(join(worktree, '.codegraph'))).toBe(false)
    expect(queued.getState()).toBe('ready')
    await waitFor(() => lifecycle.state().windowActive === false)
    expect(lifecycle.state().pending).toEqual([])
    expect(lifecycle.state().pendingDeletes).toEqual([])
  })

  it('starting 时维护窗口被拒：start 恢复后自动补窗口并保持关闭到 final', async () => {
    const worktree = makeWorktree('wt-retry-starting')
    const fake = createStartingRejectBridge()
    const errors: unknown[] = []
    const lifecycle = createWorktreeLifecycle({
      bridge: fake.bridge,
      unwatchWithin: vi.fn(),
      forget: vi.fn(),
      windowRetryMs: 5,
      cleanupTimeoutMs: 1000,
      onError: (error) => errors.push(error),
      logger: makeSpies(),
    })
    lifecycle.handleEvent({ sessionId: 's1', path: worktree, cleanup: { revision: 1, status: 'scheduled' } })
    await waitFor(() => fake.calls.maintenance === 2
      && fake.getState() === 'restarting'
      && lifecycle.state().windowActive === true)
    expect(fake.calls.start).toBe(1)
    expect(fake.records).toHaveLength(1)
    expect(fake.records[0]?.resolved).toBe(false)
    expect(errors).toEqual([expect.objectContaining({ kind: 'window' })])
    // 补起来的窗口保持关闭，直到 final
    await sleep(20)
    expect(fake.getState()).toBe('restarting')
    expect(lifecycle.pendingPaths()).toEqual([resolve(worktree)])
    expect(lifecycle.state().windowWorkStarted).toBe(true)
    lifecycle.handleEvent({ sessionId: 's1', path: worktree, cleanup: { revision: 1, status: 'removed' } })
    expect(existsSync(join(worktree, '.codegraph'))).toBe(false)
    await waitFor(() => fake.getState() === 'ready' && fake.records[0]?.resolved === true)
    expect(lifecycle.state().windowActive).toBe(false)
  })

  it('bridge failed 且有多个 pending：一个 final 触发 start 后剩余 pending 仍由新窗口保持关闭', async () => {
    const wtA = makeWorktree('wt-recover-a')
    const wtB = makeWorktree('wt-recover-b')
    const fake = createFakeBridge({ state: 'failed' })
    const lifecycle = createWorktreeLifecycle({
      bridge: fake.bridge,
      unwatchWithin: vi.fn(),
      forget: vi.fn(),
      cleanupTimeoutMs: 1000,
      logger: makeSpies(),
    })
    lifecycle.handleEvent({ sessionId: 's1', path: wtA, cleanup: { revision: 1, status: 'scheduled' } })
    lifecycle.handleEvent({ sessionId: 's2', path: wtB, cleanup: { revision: 1, status: 'scheduled' } })
    expect(fake.calls.maintenance).toBe(0)
    expect(fake.calls.start).toBe(0)
    expect(lifecycle.pendingPaths().sort()).toEqual([resolve(wtA), resolve(wtB)].sort())

    // final A 触发后台 start；start 成功回调必须为剩余 B 补一个窗口
    lifecycle.handleEvent({ sessionId: 's1', path: wtA, cleanup: { revision: 1, status: 'removed' } })
    await waitFor(() => fake.calls.start === 1
      && fake.calls.maintenance === 1
      && fake.getState() === 'restarting'
      && lifecycle.state().windowActive === true)
    expect(lifecycle.pendingPaths()).toEqual([resolve(wtB)])
    expect(fake.records[0]?.resolved).toBe(false)
    lifecycle.handleEvent({ sessionId: 's2', path: wtB, cleanup: { revision: 1, status: 'retained' } })
    await waitFor(() => fake.getState() === 'ready' && fake.records[0]?.resolved === true)
    expect(lifecycle.state().windowActive).toBe(false)
    expect(existsSync(join(wtB, '.codegraph', 'codegraph.db'))).toBe(true)
  })

  it('窗口拒绝后待删队列不丢：重试成功的新窗口在关闭上游时删除', async () => {
    const worktree = makeWorktree('wt-retry-delete')
    const queued = createQueuedBridge()
    const removedAtStates: string[] = []
    const logger = makeSpies()
    const lifecycle = createWorktreeLifecycle({
      bridge: queued.bridge,
      unwatchWithin: vi.fn(),
      forget: vi.fn(),
      windowRetryMs: 5,
      cleanupTimeoutMs: 1000,
      removeIndexDir: (path) => {
        removedAtStates.push(queued.getState())
        return removeResidualIndexDir(path)
      },
      logger,
    })
    lifecycle.handleEvent({ sessionId: 's1', path: worktree, cleanup: { revision: 1, status: 'scheduled' } })
    lifecycle.handleEvent({ sessionId: 's1', path: worktree, cleanup: { revision: 1, status: 'removed' } })
    expect(existsSync(join(worktree, '.codegraph'))).toBe(true)
    expect(lifecycle.state().pendingDeletes).toEqual([resolve(worktree)])

    await flush()
    queued.rejectQueuedWork(new Error('window rejected'))
    await waitFor(() => queued.calls.start === 1 && queued.calls.maintenance === 2 && queued.hasQueuedWork())
    expect(lifecycle.state().pendingDeletes).toEqual([resolve(worktree)])
    expect(existsSync(join(worktree, '.codegraph'))).toBe(true)
    await queued.startQueuedWork()
    expect(removedAtStates).toEqual(['restarting'])
    expect(existsSync(join(worktree, '.codegraph'))).toBe(false)
    await waitFor(() => lifecycle.state().windowActive === false)
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('维护窗口失败'))
  })

  it('bridge 不可用时待删队列回退直接删除并记录限制', async () => {
    const worktree = makeWorktree('wt-delete-fallback')
    const queued = createQueuedBridge({ rejectState: 'stopped' })
    const logger = makeSpies()
    const lifecycle = createWorktreeLifecycle({
      bridge: queued.bridge,
      unwatchWithin: vi.fn(),
      forget: vi.fn(),
      windowRetryMs: 5,
      cleanupTimeoutMs: 1000,
      logger,
    })
    lifecycle.handleEvent({ sessionId: 's1', path: worktree, cleanup: { revision: 1, status: 'scheduled' } })
    lifecycle.handleEvent({ sessionId: 's1', path: worktree, cleanup: { revision: 1, status: 'removed' } })
    expect(existsSync(join(worktree, '.codegraph'))).toBe(true)
    await flush()
    queued.rejectQueuedWork(new Error('bridge stopped'))
    await waitFor(() => !existsSync(join(worktree, '.codegraph')))
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('回退直接删除'))
    expect(lifecycle.state().pendingDeletes).toEqual([])
  })

  it('新 scheduled 重置清理超时：后到的 pending 不被前一个 deadline 提前清掉', async () => {
    const wtA = makeWorktree('wt-timeout-reset-a')
    const wtB = makeWorktree('wt-timeout-reset-b')
    const fake = createFakeBridge()
    const errors: unknown[] = []
    const lifecycle = createWorktreeLifecycle({
      bridge: fake.bridge,
      unwatchWithin: vi.fn(),
      forget: vi.fn(),
      cleanupTimeoutMs: 120,
      onError: (error) => errors.push(error),
      logger: makeSpies(),
    })
    lifecycle.handleEvent({ sessionId: 's1', path: wtA, cleanup: { revision: 1, status: 'scheduled' } })
    await flush()
    await sleep(70)
    lifecycle.handleEvent({ sessionId: 's2', path: wtB, cleanup: { revision: 1, status: 'scheduled' } })
    await sleep(70)
    // 若没有重置，A 的 120ms 定时器会把两个 pending 都提前清掉
    expect(lifecycle.pendingPaths().sort()).toEqual([resolve(wtA), resolve(wtB)].sort())
    expect(errors).toEqual([])
    await waitFor(() => lifecycle.pendingPaths().length === 0, 1000)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({ kind: 'timeout' })
    expect(String((errors[0] as { message?: string }).message)).toContain(resolve(wtA))
    expect(String((errors[0] as { message?: string }).message)).toContain(resolve(wtB))
  })

  it('超时清空 pending、记录错误并恢复上游；迟到 final 仍清理且重复 final 幂等', async () => {
    const worktree = makeWorktree('wt-timeout')
    const fake = createFakeBridge()
    const errors: unknown[] = []
    const logger = makeSpies()
    const unwatchWithin = vi.fn()
    const forget = vi.fn()
    const lifecycle = createWorktreeLifecycle({
      bridge: fake.bridge,
      unwatchWithin,
      forget,
      cleanupTimeoutMs: 30,
      onError: (error) => errors.push(error),
      logger,
    })
    lifecycle.handleEvent({ sessionId: 's1', path: worktree, cleanup: { revision: 1, status: 'scheduled' } })
    await flush()
    expect(fake.getState()).toBe('restarting')
    expect(lifecycle.pendingPaths()).toEqual([resolve(worktree)])

    await waitFor(() => lifecycle.pendingPaths().length === 0, 1000)
    expect(lifecycle.isPendingPath(worktree)).toBe(false)
    expect(() => lifecycle.assertNotPending(worktree)).not.toThrow()
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({ kind: 'timeout' })
    expect(String((errors[0] as { message?: string }).message)).toContain('超时')
    expect(logger.warn).toHaveBeenCalled()
    expect(lifecycle.state().lastError).toContain('超时')
    await waitFor(() => fake.getState() === 'ready' && fake.records[0]?.resolved === true)
    expect(lifecycle.state().windowActive).toBe(false)
    // 超时本身不删文件
    expect(existsSync(join(worktree, '.codegraph', 'codegraph.db'))).toBe(true)

    // 迟到 final：仍按 removed 语义清理残留；同一事件重复到达不重复删除/回调
    lifecycle.handleEvent({ sessionId: 's1', path: worktree, cleanup: { revision: 1, status: 'removed' } })
    expect(existsSync(join(worktree, '.codegraph'))).toBe(false)
    expect(unwatchWithin).toHaveBeenCalledTimes(1)
    expect(forget).toHaveBeenCalledTimes(1)
    lifecycle.handleEvent({ sessionId: 's1', path: worktree, cleanup: { revision: 1, status: 'removed' } })
    expect(unwatchWithin).toHaveBeenCalledTimes(1)
    expect(forget).toHaveBeenCalledTimes(1)
    expect(errors).toHaveLength(1)
  })

  it('bridge failed/stopped 时跳过窗口；final 后 failed 且允许则后台 start；isActive=false 不 start', async () => {
    const worktree = makeWorktree('wt-failed')
    const fake = createFakeBridge({ state: 'failed' })
    const lifecycle = createWorktreeLifecycle({
      bridge: fake.bridge,
      unwatchWithin: vi.fn(),
      forget: vi.fn(),
      logger: makeSpies(),
    })
    lifecycle.handleEvent({ sessionId: 's1', path: worktree, cleanup: { revision: 1, status: 'scheduled' } })
    expect(fake.calls.maintenance).toBe(0)
    expect(lifecycle.pendingPaths()).toEqual([resolve(worktree)])
    await flush()
    expect(fake.calls.start).toBe(0)

    // removed 清 pending、删除残留，并在 failed 状态下后台 start 恢复
    lifecycle.handleEvent({ sessionId: 's1', path: worktree, cleanup: { revision: 1, status: 'removed' } })
    expect(existsSync(join(worktree, '.codegraph'))).toBe(false)
    await waitFor(() => fake.calls.start === 1 && fake.getState() === 'ready')

    // stopped：不启动窗口；retained 不触发 start
    const other = makeWorktree('wt-stopped')
    const fake2 = createFakeBridge({ state: 'stopped' })
    const lifecycle2 = createWorktreeLifecycle({ bridge: fake2.bridge, unwatchWithin: vi.fn(), forget: vi.fn() })
    lifecycle2.handleEvent({ sessionId: 's2', path: other, cleanup: { revision: 1, status: 'scheduled' } })
    expect(fake2.calls.maintenance).toBe(0)
    lifecycle2.handleEvent({ sessionId: 's2', path: other, cleanup: { revision: 1, status: 'retained' } })
    await flush()
    expect(fake2.calls.start).toBe(0)
    expect(existsSync(join(other, '.codegraph', 'codegraph.db'))).toBe(true)

    // failed 但 isActive=false：后台 start 被开关拦住
    const third = makeWorktree('wt-inactive')
    const fake3 = createFakeBridge({ state: 'failed' })
    const lifecycle3 = createWorktreeLifecycle({
      bridge: fake3.bridge,
      unwatchWithin: vi.fn(),
      forget: vi.fn(),
      isActive: () => false,
    })
    lifecycle3.handleEvent({ sessionId: 's3', path: third, cleanup: { revision: 1, status: 'removed' } })
    await flush()
    expect(fake3.calls.start).toBe(0)
  })

  it('bridge failed/stopped 时 pending 也会超时清空并记录错误（不启动窗口）', async () => {
    const worktree = makeWorktree('wt-failed-timeout')
    const fake = createFakeBridge({ state: 'failed' })
    const errors: unknown[] = []
    const lifecycle = createWorktreeLifecycle({
      bridge: fake.bridge,
      unwatchWithin: vi.fn(),
      forget: vi.fn(),
      cleanupTimeoutMs: 25,
      onError: (error) => errors.push(error),
      logger: makeSpies(),
    })
    lifecycle.handleEvent({ sessionId: 's1', path: worktree, cleanup: { revision: 1, status: 'scheduled' } })
    expect(fake.calls.maintenance).toBe(0)
    expect(lifecycle.pendingPaths()).toEqual([resolve(worktree)])
    await waitFor(() => lifecycle.pendingPaths().length === 0, 1000)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({ kind: 'timeout' })
    expect(fake.calls.maintenance).toBe(0)
    expect(fake.calls.start).toBe(0)
  })

  it('畸形事件只 warn 并忽略；重复事件幂等；缺失 sessionId/revision 时按 path+status 去重', async () => {
    const worktree = makeWorktree('wt-invalid')
    const fake = createFakeBridge()
    const logger = makeSpies()
    const unwatchWithin = vi.fn()
    const forget = vi.fn()
    const lifecycle = createWorktreeLifecycle({ bridge: fake.bridge, unwatchWithin, forget, logger })

    const invalid: unknown[] = [
      null,
      42,
      'oops',
      {},
      { path: 'relative/path', cleanup: { status: 'scheduled' } },
      { path: worktree, cleanup: { status: 'bogus' } },
      { path: worktree, cleanup: {} },
      { path: '', cleanup: { status: 'removed' } },
      { path: worktree, cleanup: { revision: 1, status: 'scheduled' } },
    ]
    for (const event of invalid.slice(0, -1)) lifecycle.handleEvent(event)
    expect(logger.warn).toHaveBeenCalledTimes(invalid.length - 1)
    expect(fake.calls.maintenance).toBe(0)
    expect(lifecycle.pendingPaths()).toEqual([])

    // 缺 sessionId/revision：fallback key = path + status；重复 scheduled / removed 都只处理一次
    const fallback = makeWorktree('wt-fallback')
    lifecycle.handleEvent({ path: fallback, cleanup: { status: 'scheduled' } })
    lifecycle.handleEvent({ path: fallback, cleanup: { status: 'scheduled' } })
    expect(fake.calls.maintenance).toBe(1)
    expect(lifecycle.pendingPaths()).toEqual([resolve(fallback)])
    await flush()
    lifecycle.handleEvent({ path: fallback, cleanup: { status: 'removed' } })
    lifecycle.handleEvent({ path: fallback, cleanup: { status: 'removed' } })
    expect(lifecycle.pendingPaths()).toEqual([])
    expect(existsSync(join(fallback, '.codegraph'))).toBe(false)
    expect(unwatchWithin).toHaveBeenCalledTimes(1)
    expect(forget).toHaveBeenCalledTimes(1)
    await flush()

    // 同 sessionId+revision 的 scheduled 与 removed 各自处理，不会因状态不同外的重复而重复
    const dup = makeWorktree('wt-dup')
    lifecycle.handleEvent({ sessionId: 's9', path: dup, cleanup: { revision: 3, status: 'scheduled' } })
    await waitFor(() => fake.calls.maintenance === 2)
    lifecycle.handleEvent({ sessionId: 's9', path: dup, cleanup: { revision: 3, status: 'scheduled' } })
    expect(fake.calls.maintenance).toBe(2)
    lifecycle.handleEvent({ sessionId: 's9', path: dup, cleanup: { revision: 3, status: 'retained' } })
    lifecycle.handleEvent({ sessionId: 's9', path: dup, cleanup: { revision: 3, status: 'retained' } })
    expect(lifecycle.pendingPaths()).toEqual([])
    expect(existsSync(join(dup, '.codegraph', 'codegraph.db'))).toBe(true)
    await waitFor(() => fake.getState() === 'ready')
  })

  it('pending 匹配覆盖子路径、realpath/symlink 别名与路径边界', async () => {
    const worktree = makeWorktree('wt-alias')
    const alias = join(sandbox, 'alias-' + Date.now())
    if (!existsSync(alias)) {
      try {
        symlinkSync(worktree, alias, 'dir')
      } catch {
        /* 平台不允许创建符号链接时跳过别名断言 */
      }
    }
    const fake = createFakeBridge()
    const lifecycle = createWorktreeLifecycle({
      bridge: fake.bridge,
      unwatchWithin: vi.fn(),
      forget: vi.fn(),
      logger: makeSpies(),
    })
    lifecycle.handleEvent({ sessionId: 's1', path: alias, cleanup: { revision: 1, status: 'scheduled' } })
    expect(lifecycle.isPendingPath(worktree)).toBe(true)
    expect(lifecycle.isPendingPath(join(worktree, 'src', 'deep'))).toBe(true)
    expect(lifecycle.isPendingPath(alias)).toBe(true)
    expect(lifecycle.isPendingPath(join(alias, 'src'))).toBe(true)
    expect(lifecycle.isPendingPath(worktree + '-sibling')).toBe(false)
    lifecycle.handleEvent({ sessionId: 's1', path: alias, cleanup: { revision: 1, status: 'retained' } })
    expect(lifecycle.pendingPaths()).toEqual([])
    await waitFor(() => fake.getState() === 'ready')
    if (existsSync(alias)) rmSync(alias, { force: true })
  })

  it('removed 时删除失败记录错误与日志，但不影响 pending 清理与上游恢复', async () => {
    const worktree = makeWorktree('wt-delete-fail')
    const fake = createFakeBridge()
    const errors: unknown[] = []
    const logger = makeSpies()
    const lifecycle = createWorktreeLifecycle({
      bridge: fake.bridge,
      unwatchWithin: vi.fn(),
      forget: vi.fn(),
      removeIndexDir: () => ({ removed: false, reason: 'delete-failed', error: 'EACCES simulated' }),
      onError: (error) => errors.push(error),
      logger,
    })
    lifecycle.handleEvent({ sessionId: 's1', path: worktree, cleanup: { revision: 1, status: 'scheduled' } })
    await flush()
    lifecycle.handleEvent({ sessionId: 's1', path: worktree, cleanup: { revision: 1, status: 'removed' } })
    expect(lifecycle.pendingPaths()).toEqual([])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({ kind: 'delete', path: resolve(worktree) })
    expect(String((errors[0] as { message?: string }).message)).toContain('EACCES simulated')
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('EACCES simulated'))
    await waitFor(() => fake.getState() === 'ready')
  })

  it('dispose 清 pending、唤醒共享窗口，之后事件被忽略', async () => {
    const worktree = makeWorktree('wt-dispose')
    const fake = createFakeBridge()
    const unwatchWithin = vi.fn()
    const lifecycle = createWorktreeLifecycle({
      bridge: fake.bridge,
      unwatchWithin,
      forget: vi.fn(),
      logger: makeSpies(),
    })
    lifecycle.handleEvent({ sessionId: 's1', path: worktree, cleanup: { revision: 1, status: 'scheduled' } })
    await flush()
    expect(fake.getState()).toBe('restarting')
    lifecycle.dispose()
    expect(lifecycle.pendingPaths()).toEqual([])
    expect(lifecycle.isPendingPath(worktree)).toBe(false)
    await waitFor(() => fake.getState() === 'ready' && fake.records[0]?.resolved === true)
    expect(lifecycle.state().windowActive).toBe(false)

    // dispose 之后迟到事件不再处理（不删文件、不回调）
    lifecycle.handleEvent({ sessionId: 's1', path: worktree, cleanup: { revision: 1, status: 'removed' } })
    expect(existsSync(join(worktree, '.codegraph', 'codegraph.db'))).toBe(true)
    expect(unwatchWithin).not.toHaveBeenCalled()
    lifecycle.dispose()

    // dispose 也停止 failed 状态下的窗口重试定时器：等过重试间隔也不会再 start/维护
    const worktree2 = makeWorktree('wt-dispose-retry')
    const failed = createFakeBridge({ state: 'failed' })
    const lifecycle2 = createWorktreeLifecycle({
      bridge: failed.bridge,
      unwatchWithin: vi.fn(),
      forget: vi.fn(),
      windowRetryMs: 5,
      cleanupTimeoutMs: 1000,
      logger: makeSpies(),
    })
    lifecycle2.handleEvent({ sessionId: 's2', path: worktree2, cleanup: { revision: 1, status: 'scheduled' } })
    lifecycle2.dispose()
    await sleep(30)
    expect(failed.calls.start).toBe(0)
    expect(failed.calls.maintenance).toBe(0)
    expect(existsSync(join(worktree2, '.codegraph', 'codegraph.db'))).toBe(true)
  })
})

describe('removeResidualIndexDir 安全边界', () => {
  it('只删除 path 的直接子目录 .codegraph；不删 worktree 本身、子目录索引与兄弟目录', () => {
    const worktree = makeWorktree('rm-direct')
    const nested = join(worktree, 'packages', 'sub')
    mkdirSync(join(nested, '.codegraph'), { recursive: true })
    writeFileSync(join(nested, '.codegraph', 'codegraph.db'), 'nested')
    const sibling = makeWorktree('rm-sibling')
    expect(removeResidualIndexDir(worktree)).toEqual({ removed: true })
    expect(existsSync(join(worktree, '.codegraph'))).toBe(false)
    expect(existsSync(worktree)).toBe(true)
    expect(existsSync(join(nested, '.codegraph', 'codegraph.db'))).toBe(true)
    expect(existsSync(join(sibling, '.codegraph', 'codegraph.db'))).toBe(true)
    expect(removeResidualIndexDir(worktree)).toEqual({ removed: false, reason: 'no-index' })
  })

  it('不存在 / 非目录 / 非绝对路径 / 文件系统根 / home 目录都拒绝', () => {
    const missing = join(sandbox, 'no-such-' + Date.now())
    expect(removeResidualIndexDir(missing)).toEqual({ removed: false, reason: 'missing' })
    expect(removeResidualIndexDir('relative/path')).toEqual({ removed: false, reason: 'not-absolute' })
    const file = join(sandbox, 'plain-file-' + Date.now())
    writeFileSync(file, 'x')
    expect(removeResidualIndexDir(file)).toEqual({ removed: false, reason: 'not-directory' })
    expect(removeResidualIndexDir('/')).toEqual({ removed: false, reason: 'filesystem-root' })

    const fakeHome = makeWorktree('rm-fake-home')
    expect(removeResidualIndexDir(fakeHome, { homedir: () => fakeHome })).toEqual({ removed: false, reason: 'home-directory' })
    expect(existsSync(join(fakeHome, '.codegraph', 'codegraph.db'))).toBe(true)
  })

  it('.codegraph 是符号链接或非目录时不跟随、不删除', () => {
    const worktree = makeWorktree('rm-symlink', false)
    const outside = makeWorktree('rm-outside')
    symlinkSync(join(outside, '.codegraph'), join(worktree, '.codegraph'), 'dir')
    expect(removeResidualIndexDir(worktree)).toEqual({ removed: false, reason: 'index-symlink' })
    expect(existsSync(join(outside, '.codegraph', 'codegraph.db'))).toBe(true)
    expect(existsSync(join(worktree, '.codegraph'))).toBe(true)

    const worktree2 = makeWorktree('rm-file-index', false)
    writeFileSync(join(worktree2, '.codegraph'), 'not a dir')
    expect(removeResidualIndexDir(worktree2)).toEqual({ removed: false, reason: 'index-not-directory' })
    expect(existsSync(join(worktree2, '.codegraph'))).toBe(true)
  })

  it('path 本身是符号链接时拒绝（不跟随链接删除目标索引）', () => {
    const realWorktree = makeWorktree('rm-real-wt')
    const link = join(sandbox, 'rm-link-' + Date.now())
    symlinkSync(realWorktree, link, 'dir')
    expect(removeResidualIndexDir(link)).toEqual({ removed: false, reason: 'path-symlink' })
    expect(existsSync(join(realWorktree, '.codegraph', 'codegraph.db'))).toBe(true)
    rmSync(link, { force: true })
  })
})
