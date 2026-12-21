/**
 * 可取消的单写者操作协调器。
 *
 * 背景：codegraph CLI 的 init / index / sync / uninit 需要独占 writer lock，而 bridge
 * 维护窗口负责在关闭上游后释放该锁。自动维护与手动路由必须共用同一个串行队列，并且
 * 所有写（包括 bridge stopped/failed、无上游时）都经 bridge.runMaintenance 进入 bridge
 * 的生命周期队列，与 start/stop/restart 串行，避免重新启用 MCP 时 start 与持 writer lock
 * 的 CLI 重叠。failed 且 maintenanceBlocked（仍有连接或关闭未确认）时直接拒绝。
 *
 * 取消语义：
 * - 排队中取消：立即以 AbortError（cancelled=true）拒绝并从队列移除；之后轮不到它执行，
 *   不会出现幽灵写。
 * - 运行中取消：中止传给 work 的 AbortSignal，并等 work settle（CLI 需等子进程 close）
 *   后才释放串行槽、启动下一个操作；取消标志置位后 work 即使正常返回也不按成功结算。
 * - failed 且 maintenanceBlocked（仍有连接或旧上游关闭未确认）时拒绝执行写操作。
 * - 取消/失败都不写失败冷却；写结果与 bridge 重连结果分离（work 的返回值原样返回，
 *   重连失败只通过 bridge.status().recoveryError / onRecoveryFailure 暴露）。
 */
import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export type OperationBridgeState = 'stopped' | 'starting' | 'ready' | 'restarting' | 'stopping' | 'failed'

/** bridge 结构只需 status() 与 runMaintenance()；其余字段按需可选。 */
export interface OperationBridgeStatus {
  state: OperationBridgeState
  /** failed 时仍有连接或旧上游关闭未确认：不得绕过维护窗口直接执行写操作。 */
  maintenanceBlocked?: boolean
  /** 写成功但上游恢复/重连失败时的原因；由调用方映射为 bridgeWarning 等提示。 */
  recoveryError?: string
  error?: string
}

export interface OperationBridge {
  status(): OperationBridgeStatus
  runMaintenance<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T>
}

export interface OperationCoordinatorOptions {
  bridge: OperationBridge
  /** 启动前与取得维护窗口后各调用一次；抛错则本次操作中止且不执行 work。 */
  assertAllowed?: (path: string) => void
  /** bridge.status().recoveryError 变化时的通知（同一消息不重复触发）。 */
  onRecoveryFailure?: (message: string) => void
}

export interface OperationCoordinator {
  /** 串行执行一次写/维护操作，返回 work 的原值（含写成功但重连失败的情况）。 */
  run<T>(path: string, work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T>
  /** 取消排队/运行中的、属于该路径的操作。 */
  cancelWithin(path: string): void
  /** 取消所有排队/运行中的操作（实例保持可用）。 */
  cancelAll(): void
  /** 取消全部并等待运行中的操作 settle；之后拒绝新的 run。 */
  dispose(): Promise<void>
}

interface PendingJob {
  path: string
  work: (signal: AbortSignal) => Promise<unknown>
  controller: AbortController
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
  done: Promise<void>
  markDone: () => void
  settled: boolean
  started: boolean
  cancelled: boolean
  /** work 是否已成功返回（之后仅剩 bridge 重开阶段）。 */
  workSucceeded: boolean
  workResult?: unknown
  callerSignal?: AbortSignal
  onCallerAbort?: () => void
}

/** 取消错误的统一形状：与 cli-process 的取消错误一致。 */
function cancelledError(): Error & { cancelled?: boolean } {
  const error = new Error('codegraph 命令已取消') as Error & { cancelled?: boolean }
  error.name = 'AbortError'
  error.cancelled = true
  return error
}

/**
 * 取消匹配用的路径规范化：优先 realpath；目标已删除时沿父目录找到最近的
 * 存在祖先做 realpath，再拼回剩余段，符号链接路径与真实路径因此可比较。
 */
function canonicalForMatch(target: string): string {
  const absolute = resolve(target)
  try {
    return realpathSync(absolute)
  } catch {
    // 目标可能已删除：继续尝试父目录
  }
  let current = absolute
  const tail: string[] = []
  for (;;) {
    const parent = dirname(current)
    if (parent === current) return absolute
    tail.unshift(basename(current))
    current = parent
    try {
      return join(realpathSync(current), ...tail)
    } catch {
      // 继续向上
    }
  }
}

/** 规范化后判断 candidate 是否等于 root 或位于 root 之内（不误伤 foo/bar 与 foo/bar2）。 */
function pathWithin(candidate: string, root: string): boolean {
  const child = canonicalForMatch(candidate)
  const scope = canonicalForMatch(root)
  if (child === scope) return true
  const rel = relative(scope, child)
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

function maintenanceBlockedError(status: OperationBridgeStatus): Error {
  const detail = status.recoveryError ?? status.error
  return new Error(
    'CodeGraph bridge maintenance is unavailable: upstream connection or closure is still unconfirmed'
    + (detail === undefined ? '' : ': ' + detail),
  )
}

export function createOperationCoordinator(options: OperationCoordinatorOptions): OperationCoordinator {
  const { bridge } = options
  let active: PendingJob | undefined
  const queue: PendingJob[] = []
  let disposed = false
  let disposePromise: Promise<void> | undefined
  let lastRecoveryError: string | undefined

  /** 读取 bridge 状态中的恢复失败原因；变化时通知，回调异常不影响队列。 */
  const reportRecoveryFailure = (): void => {
    let status: OperationBridgeStatus
    try {
      status = bridge.status()
    } catch {
      return
    }
    const message = typeof status.recoveryError === 'string' && status.recoveryError !== ''
      ? status.recoveryError
      : undefined
    if (message === lastRecoveryError) return
    lastRecoveryError = message
    if (message === undefined) return
    try {
      options.onRecoveryFailure?.(message)
    } catch {
      // 回调失败不能卡住串行队列
    }
  }

  const detachCallerSignal = (job: PendingJob): void => {
    if (job.callerSignal !== undefined && job.onCallerAbort !== undefined) {
      job.callerSignal.removeEventListener('abort', job.onCallerAbort)
    }
    job.callerSignal = undefined
    job.onCallerAbort = undefined
  }

  const removeQueued = (job: PendingJob): void => {
    const index = queue.indexOf(job)
    if (index !== -1) queue.splice(index, 1)
  }

  const markSettled = (job: PendingJob): void => {
    job.settled = true
    detachCallerSignal(job)
    job.markDone()
  }

  /** 排队中取消：立即拒绝并移出队列，之后不可能再被 pump 取到。 */
  const rejectQueued = (job: PendingJob): void => {
    if (job.settled) return
    job.cancelled = true
    removeQueued(job)
    markSettled(job)
    job.reject(cancelledError())
  }

  const cancelJob = (job: PendingJob): void => {
    if (job.settled) return
    if (!job.started) {
      rejectQueued(job)
      return
    }
    if (job.cancelled) return
    job.cancelled = true
    // 运行中：只中止信号，结算与释放串行槽要等 work settle（含子进程 close）
    if (!job.controller.signal.aborted) job.controller.abort()
  }

  const workInSlot = async (job: PendingJob): Promise<unknown> => {
    // 取得串行槽/维护窗口后的最终同步复核：排队期间被取消或路径已失效都不能开始写
    if (disposed || job.cancelled || job.controller.signal.aborted) throw cancelledError()
    options.assertAllowed?.(job.path)
    if (disposed || job.cancelled || job.controller.signal.aborted) throw cancelledError()
    const value = await job.work(job.controller.signal)
    // 取消发生在 work 完成前：不按成功结算；work 成功返回后进入 bridge 重开阶段，
    // 该阶段再收到 abort 不能吞掉已经完成的写结果
    if (job.cancelled) throw cancelledError()
    job.workSucceeded = true
    job.workResult = value
    return value
  }

  const runJob = async (job: PendingJob): Promise<unknown> => {
    // 启动前检查：取消/关闭优先，其次复核写入目标
    if (disposed || job.cancelled || job.controller.signal.aborted) throw cancelledError()
    options.assertAllowed?.(job.path)
    if (disposed || job.cancelled || job.controller.signal.aborted) throw cancelledError()
    const status = bridge.status()
    if (status.state === 'failed' && status.maintenanceBlocked === true) {
      // failed 但仍有连接或旧上游关闭未确认：既不进入维护窗口也不执行写操作
      throw maintenanceBlockedError(status)
    }
    // 所有写都经 bridge.runMaintenance 进入 bridge 的 lifecycleTail：stopped/failed 无连接时
    // 由 bridge 直接执行 work，但仍排在 start/stop/restart 之后，避免与重新启用 MCP 重叠。
    try {
      return await bridge.runMaintenance(() => workInSlot(job), job.controller.signal)
    } catch (error) {
      // work 已成功返回、仅处于 MCP 重开阶段（失败或 abort）：保留写结果，重连问题由
      // bridge.status().recoveryError / onRecoveryFailure 暴露，不伪装成写失败或取消
      if (job.workSucceeded) return job.workResult
      throw error
    }
  }

  const pump = (): void => {
    if (active !== undefined) return
    while (queue.length > 0) {
      const job = queue.shift() as PendingJob
      if (job.settled) continue
      if (disposed) {
        rejectQueued(job)
        continue
      }
      active = job
      job.started = true
      void execute(job)
      return
    }
  }

  const execute = async (job: PendingJob): Promise<void> => {
    try {
      const value = await runJob(job)
      if (job.cancelled && !job.workSucceeded) throw cancelledError()
      markSettled(job)
      job.resolve(value)
    } catch (error) {
      markSettled(job)
      job.reject(error)
    } finally {
      reportRecoveryFailure()
      if (active === job) active = undefined
      pump()
    }
  }

  const run = <T>(path: string, work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (disposed) return Promise.reject(cancelledError())
    if (signal?.aborted) return Promise.reject(cancelledError())
    return new Promise<T>((resolvePromise, rejectPromise) => {
      let markDone: () => void = () => {}
      const done = new Promise<void>((resolveDone) => { markDone = resolveDone })
      const job: PendingJob = {
        path,
        work: work as (signal: AbortSignal) => Promise<unknown>,
        controller: new AbortController(),
        resolve: (value) => resolvePromise(value as T),
        reject: rejectPromise,
        done,
        markDone,
        settled: false,
        started: false,
        cancelled: false,
        workSucceeded: false,
      }
      if (signal !== undefined) {
        const onCallerAbort = (): void => { cancelJob(job) }
        job.callerSignal = signal
        job.onCallerAbort = onCallerAbort
        signal.addEventListener('abort', onCallerAbort, { once: true })
      }
      queue.push(job)
      pump()
    })
  }

  const cancelWithin = (path: string): void => {
    for (const job of [...queue]) {
      if (pathWithin(job.path, path)) cancelJob(job)
    }
    if (active !== undefined && pathWithin(active.path, path)) cancelJob(active)
  }

  const cancelAll = (): void => {
    for (const job of [...queue]) cancelJob(job)
    if (active !== undefined) cancelJob(active)
  }

  const dispose = (): Promise<void> => {
    if (disposePromise !== undefined) return disposePromise
    disposed = true
    disposePromise = (async () => {
      cancelAll()
      if (active !== undefined) await active.done
    })()
    return disposePromise
  }

  return { run, cancelWithin, cancelAll, dispose }
}
