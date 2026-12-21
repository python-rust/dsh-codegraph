/**
 * 阶段 3：DSH worktree 清理生命周期（worktree/cleanup 事件）。
 *
 * DSH 0.3.0-rc.4 的 worktree/cleanup 事件形状（dsh-experimental-worktree）：
 *   { sessionId?, path, cleanup: { revision, status } }
 * status ∈ { scheduled, removed, retained, failed }。DSH 用同步 emit，不 await 监听器；
 * scheduled 之后的 worktree removal 与插件关闭上游是并发的——插件只能在收到 scheduled
 * 后尽快登记 pending（阻断该路径的 MCP preflight）并启动共享维护窗口关闭唯一上游，不能
 * 声称「先于 emit 同步阻塞」。因此本文档与错误文案不做这种承诺。
 *
 * 语义（见 .trellis/tasks/12-21-bridge-stage-3/design.md §3）：
 *   - scheduled：登记 pending（路径及子路径的 MCP preflight 快速失败）并启动一个共享的
 *     bridge 维护窗口；窗口保持上游关闭直到所有 pending 收到 final 或超时（默认 30s）。
 *     并发清理共享同一个窗口；final 早于窗口开始也会立刻完成清理，窗口启动后看到
 *     pending 为空会立即返回。每次新的 scheduled 都重置清理超时计时器，后到的 pending
 *     不会因前一个 pending 的 deadline 被提前清掉。
 *   - 维护窗口启动失败/被拒（bridge starting/failed 或队列拒绝）不会丢窗口：只要仍有
 *     pending 或待删项、窗口未活动且 bridge 可能恢复，就按 windowRetryMs（默认 1s）有界重试
 *     launchWindow；后台 start() 成功/失败后也会重新触发。30s 超时仍兜底。
 *   - removed：清 pending → unwatchWithin → forget；删除该 worktree 内残留的
 *     `.codegraph/`（仅 DSH confirmed removed 后的唯一自动删除动作）。若清理窗口已存在但
 *     还没真正取得维护窗口（work 尚未开始），删除排进待删队列，由窗口 work 在取得维护窗口
 *     （上游已关闭）后先执行；窗口 work 已开始或根本没有清理窗口时同步删除。没有清理窗口
 *     的同步删除仍可能与 stage 2 / HEAD 的在途维护并发，这是已知限制（见 README）。
 *   - 窗口启动失败/重试不丢失待删队列；若 bridge 不可用、超时或 dispose，队列回退为直接
 *     删除并告警记录限制。
 *   - retained / failed：清 pending，不删除任何文件，也不停止 watcher。
 *   - final 后若 bridge state=failed 且仍被允许，后台 start() 恢复；超时清 pending、
 *     记录错误并让窗口返回以恢复上游；迟到 final 仍按事件语义处理。
 *   - 重复事件按 sessionId + revision（缺失时 path + status）去重，状态维度参与 key，
 *     所以同一 attempt 的 scheduled 与 removed 各自只处理一次。真实 DSH 0.3.0-rc.4 的
 *     worktree/cleanup 始终带 sessionId 与全局递增的 revision；缺字段的 fallback 键只
 *     按 path+status 永久去重，同一路径第二次清理会被当作重复事件忽略（已知限制）。
 */
import { lstatSync, realpathSync, rmSync } from 'node:fs'
import { homedir as osHomedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path'

export type WorktreeCleanupStatus = 'scheduled' | 'removed' | 'retained' | 'failed'

export interface WorktreeCleanupEvent {
  sessionId?: string
  /** 规范化（resolve）后的绝对路径。 */
  path: string
  status: WorktreeCleanupStatus
  revision?: string
}

export interface WorktreeLifecycleBridgeLike {
  status(): { state: string }
  runMaintenance<T>(work: () => Promise<T>): Promise<T>
  start(): Promise<void>
}

export interface WorktreeLifecycleLogger {
  log(message: string): void
  warn(message: string): void
}

export interface WorktreeIndexRemoval {
  removed: boolean
  reason?: string
  error?: string
}

export interface WorktreeLifecycleError {
  kind: 'timeout' | 'window' | 'delete'
  path?: string
  message: string
}

export interface WorktreeLifecycleDeps {
  /** 单例 bridge；也可传 getter（运行期取当前值）。 */
  bridge?: WorktreeLifecycleBridgeLike | (() => WorktreeLifecycleBridgeLike | undefined)
  /** 停止 path 及子路径的 checkout watcher。 */
  unwatchWithin: (path: string) => void
  /** 清除 path 对应的自动维护失败/冷却内存记录（不删文件）。 */
  forget: (path: string) => void
  /** final 后是否允许自动 start bridge（bridge 仍生效且开关允许）。缺省允许。 */
  isActive?: () => boolean
  /** 清理窗口等待 final 的超时，默认 30_000ms；测试可缩短。 */
  cleanupTimeoutMs?: number
  /** 维护窗口无法立即启动/被拒绝后的重试间隔，默认 1_000ms；测试可缩短。 */
  windowRetryMs?: number
  /** 测试注入的 .codegraph 删除（默认 removeResidualIndexDir + 本机 homedir）。 */
  removeIndexDir?: (path: string) => WorktreeIndexRemoval
  /**
   * 删除残留 .codegraph/（仅 DSH confirmed removed 的清理动作）是否允许。缺省允许；
   * 插件按 bridgeLifecycleGate（enabled + mcpIntegration + 无迁移阻断）传入。autoIndex
   * 只关闭自动 init/rebuild/HEAD 写盘，不在此门禁内。关闭时仍处理 pending/窗口，只跳过删除。
   */
  canAutoWrite?: () => boolean
  logger?: WorktreeLifecycleLogger
  /** 超时 / 窗口失败 / 删除失败的通知钩子（测试与诊断用）。 */
  onError?: (error: WorktreeLifecycleError) => void
}

export interface WorktreeLifecycleState {
  pending: string[]
  /** 等待清理窗口取得维护窗口后再删除的 removed 路径。 */
  pendingDeletes: string[]
  windowActive: boolean
  /** 当前窗口的 work 是否已真正开始（bridge 已关闭上游、取得维护串行权）。 */
  windowWorkStarted: boolean
  lastError?: string
}

export interface WorktreeLifecycle {
  /** 处理一个 worktree/cleanup 事件；畸形/重复事件只 warn/忽略，永不抛错。 */
  handleEvent(raw: unknown): void
  /** 该路径（或其子路径）是否有正在清理的 worktree。 */
  isPendingPath(path: string): boolean
  /** 命中 pending 时抛「worktree 正在清理」错误；否则返回。 */
  assertNotPending(path: string): void
  pendingPaths(): string[]
  /** 离开 bridge / 卸载：清 pending、清定时器、唤醒共享窗口等待者，之后忽略事件。 */
  dispose(): void
  state(): WorktreeLifecycleState
}

const DEFAULT_CLEANUP_TIMEOUT_MS = 30_000
const DEFAULT_WINDOW_RETRY_MS = 1_000
const SEEN_LIMIT = 1024
const CLEANUP_STATUSES: readonly WorktreeCleanupStatus[] = ['scheduled', 'removed', 'retained', 'failed']

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function pathForms(target: string): string[] {
  const resolved = resolve(target)
  const forms = new Set<string>([resolved])
  let current = resolved
  const suffix: string[] = []
  for (;;) {
    try {
      const real = realpathSync(current)
      forms.add(suffix.length === 0 ? real : join(real, ...suffix.slice().reverse()))
      break
    } catch {
      const parent = dirname(current)
      if (parent === current) break
      suffix.push(basename(current))
      current = parent
    }
  }
  return [...forms]
}

function isWithin(candidate: string, base: string): boolean {
  if (candidate === base) return true
  const prefix = base.endsWith(sep) ? base : base + sep
  return candidate.startsWith(prefix)
}

function pathsOverlap(left: string[], right: string[]): boolean {
  for (const a of left) {
    for (const b of right) {
      if (isWithin(a, b) || isWithin(b, a)) return true
    }
  }
  return false
}

function safeHomedir(): string {
  try {
    return osHomedir()
  } catch {
    return ''
  }
}

/**
 * 安全删除单个 worktree 根下直接子目录 `.codegraph/`（唯一的自动删除动作）。
 *
 * 拒绝：非绝对路径、文件系统根、当前用户 home（含 realpath 比较）、path 本身是符号
 * 链接/不是目录、`.codegraph` 本身是符号链接或不是目录。只删 `path/.codegraph`
 * 这一层目录，不扫描/删除其它位置，也不删除 worktree 目录本身；`rmSync` 不跟随目录
 * 内部符号链接。
 */
export function removeResidualIndexDir(
  path: string,
  options: { homedir?: () => string; rm?: typeof rmSync } = {},
): WorktreeIndexRemoval {
  if (typeof path !== 'string' || path.trim() === '') return { removed: false, reason: 'invalid-path' }
  if (!isAbsolute(path)) return { removed: false, reason: 'not-absolute' }
  const base = resolve(path)
  // 文件系统根（'/' 或 'C:\\'）拒绝
  if (parse(base).root === base) return { removed: false, reason: 'filesystem-root' }
  const homeRaw = (options.homedir ?? safeHomedir)()
  const home = typeof homeRaw === 'string' && homeRaw.trim() !== '' ? resolve(homeRaw) : ''
  if (home !== '' && base === home) return { removed: false, reason: 'home-directory' }
  let baseStat: ReturnType<typeof lstatSync>
  try {
    baseStat = lstatSync(base)
  } catch {
    return { removed: false, reason: 'missing' }
  }
  if (baseStat.isSymbolicLink()) return { removed: false, reason: 'path-symlink' }
  if (!baseStat.isDirectory()) return { removed: false, reason: 'not-directory' }
  if (home !== '') {
    try {
      if (realpathSync(base) === realpathSync(home)) return { removed: false, reason: 'home-directory' }
    } catch {
      /* home 或 base realpath 失败时已按 resolve 比较；继续 */
    }
  }
  const target = join(base, '.codegraph')
  // 防御性断言：目标必须直接位于规范化后的 path 下（dirname(target) === path）。
  if (dirname(target) !== base) return { removed: false, reason: 'unsafe-target' }
  let targetStat: ReturnType<typeof lstatSync>
  try {
    targetStat = lstatSync(target)
  } catch {
    return { removed: false, reason: 'no-index' }
  }
  if (targetStat.isSymbolicLink()) return { removed: false, reason: 'index-symlink' }
  if (!targetStat.isDirectory()) return { removed: false, reason: 'index-not-directory' }
  try {
    const rm = options.rm ?? rmSync
    rm(target, { recursive: true, force: false })
  } catch (error) {
    return { removed: false, reason: 'delete-failed', error: messageOf(error) }
  }
  return { removed: true }
}

interface ParsedEventResult {
  event?: WorktreeCleanupEvent
  reason?: string
}

function normalizeCleanupEvent(raw: unknown): ParsedEventResult {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { reason: '事件不是对象' }
  }
  const record = raw as Record<string, unknown>
  const cleanup = record.cleanup !== null && typeof record.cleanup === 'object' && !Array.isArray(record.cleanup)
    ? record.cleanup as Record<string, unknown>
    : undefined
  const statusRaw = cleanup?.status ?? record.status
  if (typeof statusRaw !== 'string' || !(CLEANUP_STATUSES as readonly string[]).includes(statusRaw)) {
    return { reason: 'cleanup.status 缺失或非法：' + String(statusRaw) }
  }
  const pathRaw = record.path
  if (typeof pathRaw !== 'string' || pathRaw.trim() === '') return { reason: 'path 缺失' }
  if (!isAbsolute(pathRaw)) return { reason: 'path 不是绝对路径：' + pathRaw }
  const sessionRaw = record.sessionId
  const sessionId = typeof sessionRaw === 'string' && sessionRaw.trim() !== '' ? sessionRaw.trim() : undefined
  const revisionRaw = cleanup?.revision ?? record.revision
  let revision: string | undefined
  if (typeof revisionRaw === 'number' && Number.isFinite(revisionRaw)) revision = String(revisionRaw)
  else if (typeof revisionRaw === 'string' && revisionRaw.trim() !== '') revision = revisionRaw.trim()
  return {
    event: {
      ...(sessionId === undefined ? {} : { sessionId }),
      path: resolve(pathRaw),
      status: statusRaw as WorktreeCleanupStatus,
      ...(revision === undefined ? {} : { revision }),
    },
  }
}

/**
 * 去重键。带 sessionId+revision 的键刻意不含 path：真实 DSH 0.3.0-rc.4 的 revision 全局
 * 递增、每个 session 同一时刻只有一个 attempt，所以 (sessionId, revision, status) 唯一；
 * 若宿主换成局部 revision 或同一 session 并发同 revision 的 attempt，需要把 path 加回键。
 * 缺任一字段时退回 path+status（兼容扁平模拟事件），代价是同一路径第二次清理会被永久
 * 当成重复事件（已知限制；真实 DSH 不会走这条）。
 */
function eventKey(event: WorktreeCleanupEvent): string {
  if (event.sessionId !== undefined && event.revision !== undefined) {
    return 'attempt:' + event.sessionId + ':' + event.revision + ':' + event.status
  }
  return 'event:' + event.path + ':' + event.status
}

function attemptKey(event: WorktreeCleanupEvent): string {
  if (event.sessionId !== undefined && event.revision !== undefined) {
    return 'attempt:' + event.sessionId + ':' + event.revision
  }
  return 'path:' + event.path
}

interface PendingCleanup {
  key: string
  path: string
  forms: string[]
}

export function createWorktreeLifecycle(deps: WorktreeLifecycleDeps): WorktreeLifecycle {
  const timeoutMs = typeof deps.cleanupTimeoutMs === 'number' && Number.isFinite(deps.cleanupTimeoutMs) && deps.cleanupTimeoutMs >= 0
    ? deps.cleanupTimeoutMs
    : DEFAULT_CLEANUP_TIMEOUT_MS
  const retryMs = typeof deps.windowRetryMs === 'number' && Number.isFinite(deps.windowRetryMs) && deps.windowRetryMs >= 0
    ? deps.windowRetryMs
    : DEFAULT_WINDOW_RETRY_MS
  const pending = new Map<string, PendingCleanup>()
  const pendingDeletes = new Set<string>()
  const waiters = new Set<() => void>()
  const seen = new Set<string>()
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined
  let windowRetryTimer: ReturnType<typeof setTimeout> | undefined
  let windowActive = false
  let windowWorkStarted = false
  let disposed = false
  let restarting = false
  let lastError: string | undefined

  const log = (message: string): void => {
    try {
      deps.logger?.log(message)
    } catch { /* logger 失败不影响生命周期 */ }
  }
  const warn = (message: string): void => {
    try {
      deps.logger?.warn(message)
    } catch { /* logger 失败不影响生命周期 */ }
  }
  const notifyError = (error: WorktreeLifecycleError): void => {
    lastError = error.message
    try {
      deps.onError?.(error)
    } catch { /* 通知失败不影响生命周期 */ }
  }
  const resolveBridge = (): WorktreeLifecycleBridgeLike | undefined => {
    try {
      const value = typeof deps.bridge === 'function' ? deps.bridge() : deps.bridge
      return value
    } catch {
      return undefined
    }
  }
  const active = (): boolean => {
    if (disposed) return false
    try {
      return deps.isActive === undefined ? true : deps.isActive()
    } catch {
      return false
    }
  }
  const removeIndexDir = (path: string): WorktreeIndexRemoval => {
    try {
      if (deps.canAutoWrite !== undefined && !deps.canAutoWrite()) return { removed: false, reason: 'cleanup-disabled' }
    } catch {
      return { removed: false, reason: 'cleanup-disabled' }
    }
    if (deps.removeIndexDir !== undefined) {
      try {
        return deps.removeIndexDir(path)
      } catch (error) {
        return { removed: false, reason: 'delete-failed', error: messageOf(error) }
      }
    }
    return removeResidualIndexDir(path)
  }

  const clearTimeoutTimer = (): void => {
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer)
      timeoutTimer = undefined
    }
  }
  const clearWindowRetry = (): void => {
    if (windowRetryTimer !== undefined) {
      clearTimeout(windowRetryTimer)
      windowRetryTimer = undefined
    }
  }
  const bridgeStateOf = (bridge: WorktreeLifecycleBridgeLike | undefined): string | undefined => {
    if (bridge === undefined) return undefined
    try {
      return bridge.status().state
    } catch {
      return undefined
    }
  }
  const removePathIndex = (path: string): void => {
    const removal = removeIndexDir(path)
    if (removal.error !== undefined) {
      const message = '删除 worktree 残留索引失败（' + join(path, '.codegraph') + '）：' + removal.error
      warn('[dsh-codegraph] ' + message)
      notifyError({ kind: 'delete', path, message })
    } else if (removal.removed) {
      log('[dsh-codegraph] 已删除 worktree 残留索引：' + join(path, '.codegraph'))
    } else if (removal.reason !== undefined
      && removal.reason !== 'missing'
      && removal.reason !== 'no-index') {
      warn('[dsh-codegraph] 跳过删除 worktree 残留索引（' + path + '）：' + removal.reason)
    }
  }
  /** 窗口不可用时的回退删除：不丢待删队列，但明确记录「回退直接删除」的限制。 */
  const flushPendingDeletes = (reason: string): void => {
    if (pendingDeletes.size === 0) return
    const paths = [...pendingDeletes]
    pendingDeletes.clear()
    warn('[dsh-codegraph] worktree 清理窗口不可用（' + reason + '），回退直接删除残留索引：' + paths.join(', '))
    for (const path of paths) removePathIndex(path)
    if (pending.size === 0) {
      clearTimeoutTimer()
      clearWindowRetry()
    }
  }
  /** 已在维护窗口内（上游已关闭）时执行排队删除。 */
  const drainPendingDeletes = (): void => {
    if (pendingDeletes.size === 0) return
    const paths = [...pendingDeletes]
    pendingDeletes.clear()
    for (const path of paths) removePathIndex(path)
    if (pending.size === 0) {
      clearTimeoutTimer()
      clearWindowRetry()
    }
  }
  const wakeWaitersIfEmpty = (): void => {
    if (pending.size > 0) return
    for (const wake of [...waiters]) {
      waiters.delete(wake)
      wake()
    }
    if (pendingDeletes.size === 0) {
      clearTimeoutTimer()
      clearWindowRetry()
    }
  }
  const waitForPending = (): Promise<void> => {
    if (pending.size === 0) return Promise.resolve()
    return new Promise<void>((resolveWait) => {
      const wake = (): void => { resolveWait() }
      waiters.add(wake)
    })
  }
  /** 每次新 scheduled 都重置清理超时，后到的 pending 不会被前一个 deadline 提前清掉。 */
  const resetTimeoutTimer = (): void => {
    clearTimeoutTimer()
    const timer = setTimeout(() => {
      if (timeoutTimer === timer) timeoutTimer = undefined
      const paths = [...new Set([...pending.values()].map((entry) => entry.path))]
      const hadPending = pending.size > 0
      if (hadPending) {
        pending.clear()
        const message = 'worktree 清理等待 final 超时（' + timeoutMs + 'ms）：' + paths.join(', ')
        warn('[dsh-codegraph] ' + message + '；已清空 pending 并恢复上游')
        notifyError({ kind: 'timeout', path: paths[0], message })
      }
      if (!windowWorkStarted && pendingDeletes.size > 0) {
        flushPendingDeletes('timeout')
      }
      wakeWaitersIfEmpty()
      if (pending.size === 0 && pendingDeletes.size === 0) clearTimeoutTimer()
    }, timeoutMs)
    const candidate = timer as unknown as { unref?: () => void }
    if (typeof candidate.unref === 'function') candidate.unref.call(timer)
    timeoutTimer = timer
  }

  /**
   * 窗口无法立即启动时的有界重试：只保留一个 timer；只要仍有 pending 或待删项、
   * 窗口未活动且 bridge 可能恢复，就按 retryMs 再次尝试 launchWindow（由清理超时兜底）。
   */
  const scheduleWindowRetry = (): void => {
    if (disposed || windowRetryTimer !== undefined || windowActive) return
    if (!active()) return
    if (pending.size === 0 && pendingDeletes.size === 0) return
    const bridge = resolveBridge()
    if (bridge !== undefined) {
      const state = bridgeStateOf(bridge)
      if (state === undefined) return
      if (state === 'stopped' || state === 'stopping') {
        if (pendingDeletes.size > 0) flushPendingDeletes('bridge ' + state)
        return
      }
    }
    const timer = setTimeout(() => {
      if (windowRetryTimer === timer) windowRetryTimer = undefined
      if (disposed) return
      // failed 时由重试节奏触发恢复（scheduled 本身不立刻 start，等既有 final/catch 或
      // 下一拍重试）；start 成功后 launchWindow 会补窗口。
      maybeRestartBridge()
      launchWindow()
      if (!windowActive && (pending.size > 0 || pendingDeletes.size > 0)) scheduleWindowRetry()
    }, retryMs)
    const candidate = timer as unknown as { unref?: () => void }
    if (typeof candidate.unref === 'function') candidate.unref.call(timer)
    windowRetryTimer = timer
  }

  const maybeRestartBridge = (): void => {
    if (!active()) return
    const bridge = resolveBridge()
    if (bridge === undefined) return
    const state = bridgeStateOf(bridge)
    if (state !== 'failed' || restarting) return
    restarting = true
    void Promise.resolve()
      .then(() => bridge.start())
      .then(
        () => {
          restarting = false
          if (disposed) return
          // start 成功后立即补清理窗口（covering pending / 待删项），再按需保底重试。
          if (pending.size > 0 || pendingDeletes.size > 0) launchWindow()
          if (!windowActive && (pending.size > 0 || pendingDeletes.size > 0)) scheduleWindowRetry()
        },
        (error) => {
          restarting = false
          if (!active()) return
          const message = 'worktree 清理后重启 bridge 失败：' + messageOf(error)
          warn('[dsh-codegraph] ' + message)
          notifyError({ kind: 'window', message })
          if (pending.size > 0 || pendingDeletes.size > 0) scheduleWindowRetry()
        },
      )
  }

  const launchWindow = (): void => {
    if (!active() || windowActive || (pending.size === 0 && pendingDeletes.size === 0)) return
    const bridge = resolveBridge()
    if (bridge === undefined) {
      scheduleWindowRetry()
      return
    }
    const state = bridgeStateOf(bridge)
    if (state === 'failed') {
      // 不在这里立即 start（final / runMaintenance 失败会触发恢复）；重试定时器到点后
      // 会先 maybeRestartBridge 再尝试开窗，start 的成功回调也会补窗口。
      scheduleWindowRetry()
      return
    }
    // stopped / stopping 没有可释放的上游句柄（或正在离开）：跳过窗口；如果还有排队
    // 的 removed 删除，回退直接删除并记录，pending 仍由超时定时器兜底清空。
    if (state === 'stopped' || state === 'stopping') {
      if (pendingDeletes.size > 0) flushPendingDeletes('bridge ' + state)
      return
    }
    if (state !== 'ready' && state !== 'starting' && state !== 'restarting') {
      scheduleWindowRetry()
      return
    }
    clearWindowRetry()
    windowActive = true
    windowWorkStarted = false
    const work = async (): Promise<void> => {
      windowWorkStarted = true
      clearWindowRetry()
      // 已取得维护窗口（上游已关闭）：先执行排队删除，再等待剩余 pending final。
      drainPendingDeletes()
      await waitForPending()
      // work 已返回、bridge 正在重开上游：此后到达的 final 排到下一个窗口，避免并发删除。
      windowWorkStarted = false
    }
    let promise: Promise<unknown>
    try {
      promise = bridge.runMaintenance(work)
    } catch (error) {
      windowActive = false
      windowWorkStarted = false
      const message = 'worktree 清理维护窗口启动失败：' + messageOf(error)
      warn('[dsh-codegraph] ' + message)
      notifyError({ kind: 'window', message })
      maybeRestartBridge()
      const current = bridgeStateOf(resolveBridge())
      if (current === 'stopped' || current === 'stopping') flushPendingDeletes('bridge ' + current)
      else scheduleWindowRetry()
      return
    }
    Promise.resolve(promise).then(
      () => {
        windowActive = false
        windowWorkStarted = false
        if (disposed) return
        maybeRestartBridge()
        // 窗口 work 返回后、上游重开期间又来了 scheduled / 排队删除：共享窗口已结束，补一个
        // 新窗口继续处理（不并发维护，由 bridge 自己的生命周期队列串行）。
        if (pending.size > 0 || pendingDeletes.size > 0) {
          launchWindow()
          if (!windowActive) scheduleWindowRetry()
        }
      },
      (error) => {
        windowActive = false
        windowWorkStarted = false
        if (disposed) return
        const message = 'worktree 清理维护窗口失败：' + messageOf(error)
        warn('[dsh-codegraph] ' + message)
        notifyError({ kind: 'window', message })
        maybeRestartBridge()
        const current = bridgeStateOf(resolveBridge())
        if (current === 'stopped' || current === 'stopping') flushPendingDeletes('bridge ' + current)
        else scheduleWindowRetry()
        if (!windowActive && (pending.size > 0 || pendingDeletes.size > 0)) scheduleWindowRetry()
      },
    )
  }

  const rememberSeen = (key: string): void => {
    if (seen.size >= SEEN_LIMIT) {
      const first = seen.values().next().value
      if (typeof first === 'string') seen.delete(first)
    }
    seen.add(key)
  }

  const matchesPending = (entry: PendingCleanup, event: WorktreeCleanupEvent, forms: string[]): boolean => {
    if (entry.path === event.path) return true
    return pathsOverlap(entry.forms, forms)
  }

  const clearPendingForFinal = (event: WorktreeCleanupEvent): void => {
    const key = attemptKey(event)
    if (pending.has(key)) pending.delete(key)
    const forms = pathForms(event.path)
    for (const [pendingKey, entry] of [...pending]) {
      if (key.startsWith('path:')) {
        if (matchesPending(entry, event, forms)) pending.delete(pendingKey)
        continue
      }
      // final 带 sessionId+revision：只清同 attempt 或同路径的 fallback 条目；
      // 同一路径的其它 revision（并发清理）继续保留在 pending 中等待自己的 final。
      if (pendingKey.startsWith('path:') && matchesPending(entry, event, forms)) pending.delete(pendingKey)
    }
  }

  const handleScheduled = (event: WorktreeCleanupEvent): void => {
    const key = attemptKey(event)
    if (!pending.has(key)) {
      pending.set(key, { key, path: event.path, forms: pathForms(event.path) })
    }
    resetTimeoutTimer()
    launchWindow()
  }

  const handleFinal = (event: WorktreeCleanupEvent): void => {
    clearPendingForFinal(event)
    if (event.status === 'removed') {
      try {
        deps.unwatchWithin(event.path)
      } catch (error) {
        warn('[dsh-codegraph] worktree removed 时停止 checkout watcher 失败（' + event.path + '）：' + messageOf(error))
      }
      try {
        deps.forget(event.path)
      } catch (error) {
        warn('[dsh-codegraph] worktree removed 时清理自动维护内存记录失败（' + event.path + '）：' + messageOf(error))
      }
      if (windowActive && !windowWorkStarted) {
        // 窗口已排队但尚未真正取得维护窗口（上游可能仍开着、前面有 init/index 在途）：
        // 不立刻 rmSync，由窗口 work 在取得维护窗口后先执行删除；窗口重试/失败不丢队列。
        pendingDeletes.add(event.path)
      } else {
        // 窗口 work 已开始（上游已关闭）或根本没有清理窗口：保持同步删除。
        // 无清理窗口时仍可能与 stage 2 / HEAD 的在途维护并发，这是已知限制。
        removePathIndex(event.path)
      }
    }
    // retained / failed：不删文件、不停止 watcher、不 forget；只清 pending 并恢复上游。
    wakeWaitersIfEmpty()
    maybeRestartBridge()
    if (!windowActive) scheduleWindowRetry()
  }

  const pendingPaths = (): string[] => [...new Set([...pending.values()].map((entry) => entry.path))]

  const isPendingPath = (path: string): boolean => {
    if (pending.size === 0) return false
    if (typeof path !== 'string' || path.trim() === '') return false
    const forms = pathForms(path)
    for (const entry of pending.values()) {
      for (const query of forms) {
        for (const base of entry.forms) {
          if (isWithin(query, base)) return true
        }
      }
    }
    return false
  }

  const assertNotPending = (path: string): void => {
    if (!isPendingPath(path)) return
    const pendingPath = [...pending.values()][0]?.path ?? path
    throw new Error(
      'CodeGraph bridge 拒绝调用：worktree ' + pendingPath + ' 正在清理，临时暂停访问该路径及其子目录；'
      + '请等待清理结束（removed/retained/failed）后重试。',
    )
  }

  const handleEvent = (raw: unknown): void => {
    if (disposed) return
    const parsed = normalizeCleanupEvent(raw)
    if (parsed.event === undefined) {
      warn('[dsh-codegraph] 忽略畸形 worktree/cleanup 事件：' + (parsed.reason ?? '未知原因'))
      return
    }
    const event = parsed.event
    const key = eventKey(event)
    if (seen.has(key)) return
    rememberSeen(key)
    if (event.status === 'scheduled') handleScheduled(event)
    else handleFinal(event)
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    pending.clear()
    clearTimeoutTimer()
    clearWindowRetry()
    // 卸载/离开 bridge 时不让已排队删除丢失：bridge 可能不可用，回退直接删除并记录。
    if (pendingDeletes.size > 0) flushPendingDeletes('dispose')
    for (const wake of [...waiters]) {
      waiters.delete(wake)
      wake()
    }
    seen.clear()
  }

  const state = (): WorktreeLifecycleState => ({
    pending: pendingPaths(),
    pendingDeletes: [...pendingDeletes],
    windowActive,
    windowWorkStarted,
    ...(lastError === undefined ? {} : { lastError }),
  })

  return { handleEvent, isPendingPath, assertNotPending, pendingPaths, dispose, state }
}
