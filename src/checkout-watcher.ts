/**
 * 阶段 3：每个 checkout 的轻量 Git HEAD watcher。
 *
 * 职责刻意收得很窄：解析该 checkout 的 per-worktree gitdir / commondir，用 fs.watch
 * 加低频轮询兜底观察 HEAD 相关文件，防抖后比较 HEAD commit，只在 commit 真的变化时
 * 通知调用方。它不读配置、不执行 CLI、不碰索引文件；过期判定与 sync / index 由
 * index.ts + indexMaintenance.handleHeadChange 在 bridge 维护窗口里完成。
 *
 * 关键事实（见 .trellis/tasks/12-21-bridge-stage-3/research/cli-behavior.md）：
 *   - linked worktree 的 .git 是文件（gitdir: <main>/.git/worktrees/<name>），它的
 *     gitDir 不落在 worktree 根内，commondir 文件再指回主仓 .git；不能把主仓 .git
 *     当成 worktree 的 gitDir。
 *   - 分支切换会同时改 gitDir/HEAD 与 reflog（logs/HEAD），分支引用在 commonDir/refs。
 *   - watcher 只负责「HEAD 真的变了」通知；root 消失时只回收 watcher/内存态并回调
 *     onVanished，不删除任何索引或文件。
 *   - 资源约束：同时最多保留 maxRoots 个 checkout（默认 8，按外部 watch 使用做 LRU），
 *     超过 idleTimeoutMs 未再被 watch 使用时自动关闭其 fs.watch 句柄与定时器并回调
 *     onEvicted；轮询只负责兜底发现 HEAD 变化，不刷新最近使用时间。
 */
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync, watch as watchFs } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

export interface CheckoutGitDirs {
  /** realpath 规范化后的 checkout 根。 */
  root: string
  /** 该 checkout 的私有 gitdir（普通仓库 root/.git；linked worktree 为 .git 文件指向处）。 */
  gitDir: string
  /** 共享的 common gitdir（linked worktree 为 commondir 指向的主仓 .git）。 */
  commonDir: string
  /** `.git` 是文件而不是目录。 */
  linked: boolean
}

export interface WatcherHandleLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown
  close(): void
  unref?(): void
}

export interface CheckoutWatcherLogger {
  warn(message: string): void
}

export interface CheckoutHeadChange {
  previous: string | null
  head: string | null
}

export interface CheckoutWatcherDeps {
  /**
   * 读取当前 HEAD commit。返回字符串、null（仓库还没有 commit）、undefined（这次读取
   * 不确定，跳过本轮比较，避免把瞬时 git 失败误判成 HEAD 变化）。默认执行只读的
   * `git -C <root> rev-parse --verify HEAD`。
   */
  resolveHead?: (root: string, dirs: CheckoutGitDirs) => string | null | undefined | Promise<string | null | undefined>
  /** HEAD commit 真的变化时回调；只传 root 也能用（第二个参数带前后 commit）。 */
  onHeadChange?: (root: string, change: CheckoutHeadChange) => void
  /** root 不再是有效 checkout（或 watch 时 .git 解析失败）时回调；只回收内存态。 */
  onVanished?: (root: string) => void
  /** fs.watch 事件防抖，默认 300ms。 */
  debounceMs?: number
  /** 低频轮询兜底，默认 3000ms；0 = 关闭轮询（测试可缩短/关闭）。 */
  pollIntervalMs?: number
  /** 同时保留的 checkout 上限（LRU），默认 8；非正整数回退默认值。 */
  maxRoots?: number
  /**
   * 空闲回收阈值，默认 600000ms；只由外部 watch 使用刷新最近使用时间，轮询不续租。
   * 超时后自动释放该 entry 的 fs.watch 句柄、定时器与内存态并回调 onEvicted；
   * 0 = 关闭空闲回收。
   */
  idleTimeoutMs?: number
  /** 测试注入的当前时间（毫秒），默认 Date.now。 */
  now?: () => number
  /**
   * LRU 或空闲回收时回调（参数为 canonical root）。目录/.git 消失仍走 onVanished，
   * 显式 unwatch/unwatchWithin/dispose 不回调；用于通知协调器失效缓存。
   */
  onEvicted?: (root: string) => void
  fsWatch?: (path: string, options?: { recursive?: boolean }) => WatcherHandleLike
  /** 测试注入的 .git 解析（默认 resolveCheckoutGitDirs）。 */
  resolveGitDirs?: (root: string) => CheckoutGitDirs | undefined
  logger?: CheckoutWatcherLogger
}

export interface CheckoutWatcher {
  /** 为一个 checkout 启动 watcher；同一 root 幂等。.git 解析失败返回 false 并回调 onVanished。 */
  watch(root: string): boolean
  unwatch(root: string): void
  /** 停止 root 等于 path 或位于 path 之下的所有 watcher（worktree removed 时使用）。 */
  unwatchWithin(path: string): void
  dispose(): void
  /** 立即检查一次（绕过防抖），供测试与显式触发使用。 */
  checkNow(root: string): Promise<void>
  watchedRoots(): string[]
}

const DEFAULT_DEBOUNCE_MS = 300
const DEFAULT_POLL_INTERVAL_MS = 3000
const DEFAULT_MAX_ROOTS = 8
const DEFAULT_IDLE_TIMEOUT_MS = 600_000
const MAX_TIMER_DELAY_MS = 2_147_483_647

function normalizeMs(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const int = Math.floor(value)
  return int >= 1 ? int : fallback
}

function unrefTimer(timer: unknown): void {
  const candidate = timer as { unref?: () => void } | undefined
  if (typeof candidate?.unref === 'function') candidate.unref.call(timer)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 返回 resolve(path) 与尽量规范化（realpath 最近存在祖先）后的候选形式。 */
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

/**
 * 解析 checkout 的 git 目录（纯函数，只做同步只读文件系统操作，可独立单测）。
 *
 * - `root/.git` 目录 → gitDir = root/.git，linked=false；
 * - `root/.git` 文件 → 读首行 `gitdir: <path>`，相对路径相对 root 解析，linked=true；
 * - `<gitDir>/commondir` 存在 → 读取并相对 gitDir 解析 commonDir，否则等于 gitDir。
 * root 不存在/不是目录、.git 无法解析或 gitDir 不存在时返回 undefined。
 */
export function resolveCheckoutGitDirs(root: string): CheckoutGitDirs | undefined {
  if (typeof root !== 'string' || root.trim() === '') return undefined
  const absolute = resolve(root)
  let canonicalRoot: string
  try {
    if (!statSync(absolute).isDirectory()) return undefined
    canonicalRoot = realpathSync(absolute)
  } catch {
    return undefined
  }
  const marker = join(canonicalRoot, '.git')
  let markerStat: ReturnType<typeof statSync>
  try {
    markerStat = statSync(marker)
  } catch {
    return undefined
  }
  let gitDirRaw: string
  let linked: boolean
  if (markerStat.isDirectory()) {
    gitDirRaw = marker
    linked = false
  } else if (markerStat.isFile()) {
    let content: string
    try {
      content = readFileSync(marker, 'utf8')
    } catch {
      return undefined
    }
    const firstLine = (content.split(/\r?\n/, 1)[0] ?? '').trim()
    if (!firstLine.toLowerCase().startsWith('gitdir:')) return undefined
    const value = firstLine.slice(firstLine.indexOf(':') + 1).trim()
    if (value === '') return undefined
    gitDirRaw = isAbsolute(value) ? value : resolve(canonicalRoot, value)
    linked = true
  } else {
    return undefined
  }
  let gitDir: string
  try {
    if (!statSync(gitDirRaw).isDirectory()) return undefined
    gitDir = realpathSync(gitDirRaw)
  } catch {
    return undefined
  }
  let commonDir = gitDir
  const commonDirMarker = join(gitDir, 'commondir')
  if (existsSync(commonDirMarker)) {
    try {
      const content = readFileSync(commonDirMarker, 'utf8')
      const line = (content.split(/\r?\n/, 1)[0] ?? '').trim()
      if (line !== '') {
        const candidate = isAbsolute(line) ? line : resolve(gitDir, line)
        if (statSync(candidate).isDirectory()) commonDir = realpathSync(candidate)
      }
    } catch {
      /* commondir 损坏时退回 gitDir；监听与轮询仍可用 */
    }
  }
  return { root: canonicalRoot, gitDir, commonDir, linked }
}

function defaultResolveHead(root: string): Promise<string | null | undefined> {
  return new Promise((resolvePromise) => {
    try {
      execFile(
        'git',
        ['-C', root, 'rev-parse', '--verify', 'HEAD'],
        { timeout: 5000, maxBuffer: 64 * 1024, windowsHide: true },
        (error, stdout, stderr) => {
          if (error === null) {
            const text = String(stdout).trim()
            resolvePromise(text === '' ? null : text)
            return
          }
          const detail = String(stderr ?? '')
          // 空仓库 / 还没有 commit 是合法状态；其它失败（超时、git 不可用、仓库损坏）
          // 返回 undefined 跳过本轮，避免把瞬时失败当成 HEAD 变 null。
          if (/Needed a single revision|unknown revision|ambiguous argument 'HEAD'|does not have any commits yet/i.test(detail)) {
            resolvePromise(null)
            return
          }
          resolvePromise(undefined)
        },
      )
    } catch {
      resolvePromise(undefined)
    }
  })
}

interface WatcherEntry {
  root: string
  dirs: CheckoutGitDirs
  handles: WatcherHandleLike[]
  debounceTimer?: ReturnType<typeof setTimeout>
  pollTimer?: ReturnType<typeof setInterval>
  lastHead: string | null
  primed: boolean
  /** 最近一次外部 watch 使用时间；轮询与检查不刷新。 */
  lastUsed: number
  checkRunning: boolean
  /** 至多排队一次后续检查，事件/轮询爆发时合并，避免检查积压。 */
  queuedCheck?: { promise: Promise<void>; resolve: () => void }
  closed: boolean
}

export function createCheckoutWatcher(deps: CheckoutWatcherDeps = {}): CheckoutWatcher {
  const debounceMs = normalizeMs(deps.debounceMs, DEFAULT_DEBOUNCE_MS)
  const pollIntervalMs = normalizeMs(deps.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS)
  const maxRoots = normalizePositiveInt(deps.maxRoots, DEFAULT_MAX_ROOTS)
  const idleTimeoutMs = normalizeMs(deps.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS)
  const now = deps.now ?? Date.now
  const resolveDirs = deps.resolveGitDirs ?? resolveCheckoutGitDirs
  const fsWatch = deps.fsWatch ?? ((path: string, options?: { recursive?: boolean }): WatcherHandleLike => {
    const watcher = options?.recursive === true ? watchFs(path, { recursive: true }) : watchFs(path)
    return watcher as unknown as WatcherHandleLike
  })
  const entries = new Map<string, WatcherEntry>()
  let idleTimer: ReturnType<typeof setTimeout> | undefined

  const warn = (message: string): void => {
    try {
      deps.logger?.warn(message)
    } catch {
      /* logger 失败不影响 watcher */
    }
  }

  const notifyVanished = (root: string): void => {
    try {
      deps.onVanished?.(root)
    } catch (error) {
      warn('[dsh-codegraph] checkout watcher 的 onVanished 回调失败：' + messageOf(error))
    }
  }

  const notifyEvicted = (root: string): void => {
    try {
      deps.onEvicted?.(root)
    } catch (error) {
      warn('[dsh-codegraph] checkout watcher 的 onEvicted 回调失败：' + messageOf(error))
    }
  }

  const clearIdleTimer = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
  }

  const scheduleIdleSweep = (): void => {
    clearIdleTimer()
    if (idleTimeoutMs === 0 || entries.size === 0) return
    const current = now()
    let earliest = Number.POSITIVE_INFINITY
    for (const entry of entries.values()) {
      if (entry.closed) continue
      earliest = Math.min(earliest, entry.lastUsed + idleTimeoutMs)
    }
    if (!Number.isFinite(earliest)) return
    const delay = Math.min(Math.max(1, earliest - current), MAX_TIMER_DELAY_MS)
    const timer = setTimeout(() => {
      if (idleTimer === timer) idleTimer = undefined
      sweepIdle()
    }, delay)
    unrefTimer(timer)
    idleTimer = timer
  }

  const closeEntry = (entry: WatcherEntry, reason: 'manual' | 'vanished' | 'evicted'): void => {
    if (entry.closed) return
    entry.closed = true
    if (entry.debounceTimer !== undefined) {
      clearTimeout(entry.debounceTimer)
      entry.debounceTimer = undefined
    }
    if (entry.pollTimer !== undefined) {
      clearInterval(entry.pollTimer)
      entry.pollTimer = undefined
    }
    for (const handle of entry.handles.splice(0)) {
      try {
        handle.close()
      } catch {
        /* 关闭失败不阻塞 */
      }
    }
    if (entries.get(entry.root) === entry) entries.delete(entry.root)
    const queued = entry.queuedCheck
    entry.queuedCheck = undefined
    queued?.resolve()
    if (reason === 'vanished') notifyVanished(entry.root)
    else if (reason === 'evicted') notifyEvicted(entry.root)
    scheduleIdleSweep()
  }

  const sweepIdle = (): void => {
    if (idleTimeoutMs === 0 || entries.size === 0) return
    const current = now()
    for (const entry of [...entries.values()]) {
      if (entry.closed) continue
      if (current - entry.lastUsed >= idleTimeoutMs) {
        closeEntry(entry, 'evicted')
      }
    }
    scheduleIdleSweep()
  }

  const touchEntry = (entry: WatcherEntry): void => {
    entry.lastUsed = now()
    // Map 插入顺序即 LRU 顺序（最久未使用在头部）；删除再插入把当前 root 移到最近使用端。
    if (entries.get(entry.root) === entry) {
      entries.delete(entry.root)
      entries.set(entry.root, entry)
    }
    scheduleIdleSweep()
  }

  const readHead = async (entry: WatcherEntry): Promise<string | null | undefined> => {
    const raw = deps.resolveHead !== undefined
      ? await deps.resolveHead(entry.root, entry.dirs)
      : await defaultResolveHead(entry.root)
    if (raw === undefined) return undefined
    if (raw === null) return null
    const text = String(raw).trim()
    return text === '' ? null : text
  }

  const doCheck = async (entry: WatcherEntry): Promise<void> => {
    if (entry.closed) return
    // 每次检查都重新确认 .git 仍然可解析：root 被删或 .git 消失时回收 watcher，
    // 但不删除任何索引/文件。
    let resolved: CheckoutGitDirs | undefined
    try {
      resolved = resolveDirs(entry.root)
    } catch (error) {
      warn('[dsh-codegraph] 解析 checkout git 目录失败（' + entry.root + '）：' + messageOf(error))
      return
    }
    if (entry.closed) return
    if (resolved === undefined) {
      closeEntry(entry, 'vanished')
      return
    }
    let head: string | null | undefined
    try {
      head = await readHead(entry)
    } catch (error) {
      if (!entry.closed) warn('[dsh-codegraph] 读取 checkout HEAD 失败（' + entry.root + '）：' + messageOf(error))
      return
    }
    if (entry.closed) return
    if (head === undefined) return
    if (!entry.primed) {
      entry.primed = true
      entry.lastHead = head
      return
    }
    if (head === entry.lastHead) return
    const previous = entry.lastHead
    entry.lastHead = head
    try {
      deps.onHeadChange?.(entry.root, { previous, head })
    } catch (error) {
      warn('[dsh-codegraph] checkout HEAD 变化回调失败（' + entry.root + '）：' + messageOf(error))
    }
  }

  const drainChecks = async (entry: WatcherEntry): Promise<void> => {
    try {
      while (true) {
        const request = entry.queuedCheck
        if (request === undefined) break
        entry.queuedCheck = undefined
        if (!entry.closed) {
          try {
            await doCheck(entry)
          } catch (error) {
            warn('[dsh-codegraph] checkout watcher 检查失败（' + entry.root + '）：' + messageOf(error))
          }
        }
        request.resolve()
      }
    } finally {
      entry.checkRunning = false
      if (entry.queuedCheck !== undefined) {
        entry.checkRunning = true
        void drainChecks(entry).catch((error) => {
          warn('[dsh-codegraph] checkout watcher 检查队列失败（' + entry.root + '）：' + messageOf(error))
        })
      }
    }
  }

  const enqueueCheck = (entry: WatcherEntry): Promise<void> => {
    if (entry.closed) return Promise.resolve()
    if (entry.queuedCheck === undefined) {
      let resolveQueued: () => void = () => {}
      const promise = new Promise<void>((resolvePromise) => { resolveQueued = resolvePromise })
      entry.queuedCheck = { promise, resolve: resolveQueued }
    }
    const request = entry.queuedCheck
    if (!entry.checkRunning) {
      entry.checkRunning = true
      void drainChecks(entry).catch((error) => {
        warn('[dsh-codegraph] checkout watcher 检查队列失败（' + entry.root + '）：' + messageOf(error))
      })
    }
    return request.promise
  }

  const scheduleDebouncedCheck = (entry: WatcherEntry): void => {
    if (entry.closed) return
    if (entry.debounceTimer !== undefined) clearTimeout(entry.debounceTimer)
    const timer = setTimeout(() => {
      if (entry.debounceTimer === timer) entry.debounceTimer = undefined
      void enqueueCheck(entry)
    }, debounceMs)
    unrefTimer(timer)
    entry.debounceTimer = timer
  }

  const attachWatcher = (entry: WatcherEntry, target: string, recursive?: boolean): boolean => {
    if (entry.closed) return false
    try {
      const handle = fsWatch(target, recursive === undefined ? undefined : { recursive })
      const trigger = (): void => scheduleDebouncedCheck(entry)
      if (typeof handle.on === 'function') {
        try {
          handle.on('change', trigger)
          handle.on('rename', trigger)
          handle.on('error', () => {
            try {
              handle.close()
            } catch {
              /* 降级到轮询 */
            }
          })
        } catch {
          /* 注入句柄可能不支持事件；忽略，轮询仍兜底 */
        }
      }
      handle.unref?.()
      entry.handles.push(handle)
      return true
    } catch {
      // 目录不存在/权限不足/平台不支持递归：只降级，不影响其它监听与轮询。
      return false
    }
  }

  const attachWatchers = (entry: WatcherEntry): void => {
    const { gitDir, commonDir } = entry.dirs
    attachWatcher(entry, join(gitDir, 'HEAD'))
    attachWatcher(entry, join(gitDir, 'logs', 'HEAD'))
    attachWatcher(entry, join(gitDir, 'logs'))
    attachWatcher(entry, gitDir)
    attachWatcher(entry, join(commonDir, 'packed-refs'))
    if (!attachWatcher(entry, join(commonDir, 'refs'), true)) {
      attachWatcher(entry, join(commonDir, 'refs', 'heads'))
      attachWatcher(entry, join(commonDir, 'refs'))
    }
  }

  const watch = (root: string): boolean => {
    if (typeof root !== 'string' || root.trim() === '') return false
    let dirs: CheckoutGitDirs | undefined
    try {
      dirs = resolveDirs(root)
    } catch {
      dirs = undefined
    }
    if (dirs === undefined) {
      const key = pathForms(root)[pathForms(root).length - 1] ?? resolve(root)
      notifyVanished(key)
      return false
    }
    const existing = entries.get(dirs.root)
    if (existing !== undefined) {
      touchEntry(existing)
      return true
    }
    // 新建前先清掉已过期 entry，再按 LRU 腾出名额（onEvicted 重入 watch 时下面的再查会复用）。
    sweepIdle()
    while (entries.size >= maxRoots) {
      const oldest = entries.values().next().value as WatcherEntry | undefined
      if (oldest === undefined) break
      closeEntry(oldest, 'evicted')
    }
    const raced = entries.get(dirs.root)
    if (raced !== undefined) {
      touchEntry(raced)
      return true
    }
    const entry: WatcherEntry = {
      root: dirs.root,
      dirs,
      handles: [],
      lastHead: null,
      primed: false,
      lastUsed: now(),
      checkRunning: false,
      closed: false,
    }
    entries.set(dirs.root, entry)
    attachWatchers(entry)
    if (pollIntervalMs > 0) {
      const timer = setInterval(() => {
        void enqueueCheck(entry)
      }, pollIntervalMs)
      unrefTimer(timer)
      entry.pollTimer = timer
    }
    scheduleIdleSweep()
    // 先建立基线：初始检查不触发 onHeadChange；后续 checkNow 会排在它后面。
    void enqueueCheck(entry)
    return true
  }

  const unwatch = (root: string): void => {
    if (typeof root !== 'string' || root.trim() === '') return
    const key = pathForms(root)[0] ?? resolve(root)
    const candidates = new Set([key, ...pathForms(root)])
    for (const [watchedRoot, entry] of [...entries]) {
      if (candidates.has(watchedRoot)) closeEntry(entry, 'manual')
    }
  }

  const unwatchWithin = (path: string): void => {
    if (typeof path !== 'string' || path.trim() === '') return
    const forms = pathForms(path)
    for (const [watchedRoot, entry] of [...entries]) {
      if (forms.some((base) => isWithin(watchedRoot, base))) {
        closeEntry(entry, 'manual')
      }
    }
  }

  const dispose = (): void => {
    for (const entry of [...entries.values()]) closeEntry(entry, 'manual')
    clearIdleTimer()
  }

  const checkNow = async (root: string): Promise<void> => {
    if (typeof root !== 'string' || root.trim() === '') return
    const forms = pathForms(root)
    let entry: WatcherEntry | undefined
    for (const [watchedRoot, candidate] of entries) {
      if (forms.includes(watchedRoot) || watchedRoot === resolve(root)) {
        entry = candidate
        break
      }
    }
    if (entry === undefined) return
    if (entry.debounceTimer !== undefined) {
      clearTimeout(entry.debounceTimer)
      entry.debounceTimer = undefined
    }
    await enqueueCheck(entry)
  }

  return {
    watch,
    unwatch,
    unwatchWithin,
    dispose,
    checkNow,
    watchedRoots(): string[] {
      return [...entries.keys()]
    },
  }
}

