/**
 * 阶段 2/3：bridge 自动索引维护协调器。
 *
 * 职责：自动 init、过期重建、HEAD 变化后的预检/同步、single-flight、冷却与成功校验
 * 缓存。CLI 执行、维护窗口与解析函数均由调用方注入；模块本身不启动进程、不落盘，
 * 只读目录/文件身份用于缓存键。纯解析统一来自 ./project-resolution.js，过期与
 * 状态决策统一来自 ./index-policy.js（并在本文件原处兼容重导出旧接口）。
 *
 * 关键约束（来自 CLI 1.6.7 实测与阶段 3 约定）：
 *   - 仅 Git 项目/worktree 自动 init / 重建；未初始化 linked worktree 与嵌套仓库在
 *     autoIndex=false 时必须拒绝，不能借用主仓/父仓索引。
 *   - 自动 init 使用 `init --yes --local-only -- <gitRoot>`；自动重建永远不带
 *     `--force`。初始化后与每次 status 后都校验 CLI 状态根，拒绝借根/无效状态。
 *   - 自动全量重建只看 reindexRecommended 与提取器版本落后；worktreeMismatch 只拒绝
 *     不重建；CLI 软件版本差不再触发重建。
 *   - 成功校验缓存（默认 20s、按键 root+projectIdentity 校验、LRU 限额）只让热路径
 *     跳过只读 status，不能替代写前窗口内的再次确认。
 *   - HEAD grace 之后先在维护窗口外只读预检，只有明确 rebuild/sync 需求才入窗并在
 *     窗内重读 status 确认；busy/partial/failed 保守不写盘。
 *   - 取消按等待者传播：一个等待者取消不中断仍有其他等待者的 single-flight；所有人
 *     取消才中止底层操作。取消不写冷却、不写成功校验缓存。
 */
import { existsSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import {
  DEFAULT_STATUS_CACHE_MAX_ENTRIES,
  DEFAULT_STATUS_CACHE_TTL_MS,
  assessIndexStatus,
  cacheableAssessment,
  headWindowNeeded,
  staleReasonsFromStatus,
} from './index-policy.js'
import {
  ancestorIndexAboveGitRoot,
  assertStatusRoot,
  canonicalPath,
  findGitWorktree,
  findGitWorktreeRoot,
  projectIdentity,
} from './project-resolution.js'
import type { IndexLookup } from './project-resolution.js'

export {
  ancestorIndexAboveGitRoot,
  canonicalPath,
  findGitWorktree,
  findGitWorktreeRoot,
  indexState,
  locateIndex,
  resolveIndexedRoot,
} from './project-resolution.js'
export type { GitWorktreeInfo, IndexLookup, IndexState } from './project-resolution.js'
/** 旧名称兼容：locateIndex 的返回形状。 */
export type { IndexLookup as MaintenanceIndexLookup } from './project-resolution.js'
export {
  assessIndexStatus,
  cacheableAssessment,
  headWindowNeeded,
  indexStateOfStatus,
  pendingChangeCount,
  pendingRepairCount,
  staleReasonsFromStatus,
  worktreeMismatchFromStatus,
  worktreeMismatchSignal,
} from './index-policy.js'
export type { IndexStatusAssessment, IndexStatusDecision } from './index-policy.js'

/**
 * `codegraph sync` 参数。`--` 之后的路径位在 commander 里按位置参数解析，
 * 因此路径带 `-` 开头也安全。
 */
export function syncArgs(cwd: string): string[] {
  return ['sync', '--', cwd]
}

/**
 * `codegraph index` 参数。`--force` 必须排在 `--` 之前（`--` 之后一律按位置参数
 * 处理）；顶层 help 把它藏起来了，但 `codegraph index --help` 里在。
 */
export function indexArgs(cwd: string, force: boolean): string[] {
  return force ? ['index', '--force', '--', cwd] : ['index', '--', cwd]
}

/**
 * `codegraph unlock` 参数：清掉挡住索引的陈旧锁文件。
 *
 * CLI 语义（1.6.0 实测）：没有锁时 exit 0 + "No stale lock files found"，有锁时删除
 * `codegraph.lock` 一类产物。**幂等**，所以卡片可以放心地把它当成一个普通按钮。
 */
export function unlockArgs(cwd: string): string[] {
  return ['unlock', '--', cwd]
}

/**
 * `codegraph uninit` 参数（P2）：删除 `.codegraph/`。
 *
 * **必须带 `-f`**：实测不带 `-f` 时 CLI 会问 `Continue? (y/N)`，运行器没有 TTY、
 * 读到 EOF 就**中止且不删除**（安全但无效）。所以确认这一步由卡片负责（两步确认），
 * CLI 侧一律 `-f`。
 */
export function uninitArgs(cwd: string): string[] {
  return ['uninit', '-f', '--', cwd]
}

/**
 * `codegraph init` 参数——在项目里建 `.codegraph/` 并建好首次索引。
 *
 * 阶段 2 起统一带 `--yes --local-only`（CLI >= 1.6.3）：`--yes` 跳过交互提示，
 * `--local-only` 只写 `.codegraph/{codegraph.db,.gitignore}` 且让 `.codegraph/.gitignore`
 * 内容为 `*`，工作树 git status 保持干净（git worktree remove 也不会被未跟踪文件挡住）。
 * 不支持这组旗标的旧 CLI 会直接失败并显示原始 stderr，不静默回退旧参数。
 *
 * **不带 `-f` / `--force`**：CLI 用它兜住「家目录 / 文件系统根」这类误伤，插件不该替
 * 用户绕过。与 `index` 的关系：`index` 对没有 `.codegraph/` 的目录会报 not initialized，
 * 所以未初始化项目必须走 init。
 */
export function initArgs(cwd: string): string[] {
  return ['init', '--yes', '--local-only', '--', cwd]
}

export type IndexMaintenanceAction = 'init' | 'index' | 'status' | 'sync'
export type IndexMaintenanceInFlight = 'init' | 'index' | 'sync' | 'head'

export interface IndexMaintenanceFailure {
  action: IndexMaintenanceAction
  root: string
  path: string
  at: number
  /** 可读错误正文（含动作、路径、CLI stderr 尾部），不含动态冷却倒计时。 */
  message: string
  stderrTail?: string
}

export interface IndexMaintenanceState {
  root: string
  autoIndex: boolean
  inFlight?: IndexMaintenanceInFlight
  cooldownUntil?: number
  cooldownRemainingMs?: number
  lastFailure?: IndexMaintenanceFailure
}

export interface IndexMaintenanceLogger {
  log(message: string): void
  warn(message: string): void
}

export interface IndexMaintenanceDeps {
  /** 安装级配置 autoIndex；false 时跳过自动 init/rebuild/自动 status（手动路由照常）。 */
  autoIndex: boolean
  locateIndex: (path: string) => IndexLookup
  resolveIndexedRoot: (path: string) => string | undefined
  /** `status --json` 解析结果；CLI / JSON 错误应抛错，由协调器包装。 */
  runStatus: (root: string, signal?: AbortSignal) => Promise<unknown>
  runInit: (root: string, signal?: AbortSignal) => Promise<void>
  runIndex: (root: string, signal?: AbortSignal) => Promise<void>
  /** HEAD 变化处理/维护窗口内使用（待修复引用与改动走增量 sync）。 */
  runSync: (root: string, signal?: AbortSignal) => Promise<void>
  /** 与手动维护共用的串行窗口（index.ts 注入协调器 run(root, work, signal)）。 */
  maintenance: <T>(work: (signal?: AbortSignal) => Promise<T>, root: string, signal?: AbortSignal) => Promise<T>
  now?: () => number
  cooldownMs?: number
  /** 成功校验缓存 TTL（默认 20s，落在 15–30s 区间）；0 关闭缓存。 */
  statusCacheTtlMs?: number
  /** 成功校验缓存条目上限（默认 128，LRU）。 */
  statusCacheMaxEntries?: number
  /** HEAD 变化后的 grace（让上游 1.6.7 自带的 checkout auto-sync 先完成），默认 1000ms；测试可设 0。 */
  headGraceMs?: number
  /** 测试注入的等待（HEAD grace）；默认 setTimeout。 */
  sleep?: (ms: number) => Promise<void>
  /**
   * HEAD 自动维护的运行门禁（阶段 3）：index.ts 传入「watcherGate 仍开且目标 worktree
   * 不在清理 pending」。在 grace 结束、进入维护窗口前、拿到维护窗口后各检查一次；
   * 返回 false 时静默跳过本轮（不写 lastFailure / 冷却）。
   */
  canRunHeadMaintenance?: (root: string) => boolean
  logger?: IndexMaintenanceLogger
  onStateChange?: () => void
}

export interface IndexMaintenance {
  readonly autoIndex: boolean
  /** 工具代理调用前的自动准备钩子；返回解析出的 indexed root（未索引且 autoIndex=false 时为 undefined）。 */
  ensureReady(projectPath: string, signal?: AbortSignal): Promise<string | undefined>
  /** 手动 /init、/index 前清对应 root 的冷却（含从子目录 / 符号链接解析到 root）。 */
  clearCooldown(path: string): void
  /** 清除 path 及其索引根/Git 根（含其下项目）的失败/冷却记录与校验缓存；不删除任何文件。 */
  forget(path: string): void
  /**
   * 使成功校验缓存失效：传 path 清该路径/索引根/Git 根及子项；不传清全部。
   * 手动维护、清理事件、watcher 回收、bridge 状态变化与 HEAD 变化都应调用。
   */
  invalidate(path?: string): void
  /**
   * checkout HEAD commit 变化后的自动维护：grace → 窗外只读预检 → 有明确
   * rebuild/sync 需求才入维护窗口并重读 status 确认。autoIndex=false 时只清缓存。
   */
  handleHeadChange(root: string): Promise<void>
  /** 单个 root 的维护状态（失败 / 冷却 / 进行中），供 /diagnose、卡片与测试读取。 */
  state(root: string): IndexMaintenanceState
  /** 所有有记录的 root 的状态。 */
  states(): IndexMaintenanceState[]
}

const DEFAULT_COOLDOWN_MS = 60_000
const DEFAULT_HEAD_GRACE_MS = 1000
const STDERR_TAIL_MAX = 800
const HEAD_MAX = 600

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function tailOf(text: string, max: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= max) return trimmed
  return '…' + trimmed.slice(trimmed.length - max)
}

function actionLabel(action: IndexMaintenanceAction): string {
  if (action === 'init') return '自动初始化索引'
  if (action === 'index') return '自动重建索引'
  if (action === 'sync') return '自动同步索引'
  return '自动检查索引状态'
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

function isPathInside(candidate: string, base: string): boolean {
  if (candidate === base) return true
  const prefix = base.endsWith(sep) ? base : base + sep
  return candidate.startsWith(prefix)
}

/**
 * 把 CLI / 内部错误折成可读中文：动作 + 路径 + 错误首行 + CLI stderr 尾部。
 * codegraph 运行器的失败形状是 `Command failed: <cmd> <args>\n<stderr>`，所以首行给动作，
 * 后续行作为 stderr 尾部；其它单行错误保留原文。
 */
function describeFailure(
  action: IndexMaintenanceAction,
  root: string,
  error: unknown,
): { message: string; stderrTail?: string } {
  const raw = messageOf(error)
  const newline = raw.indexOf('\n')
  const rawHead = newline === -1 ? raw : raw.slice(0, newline)
  const head = rawHead.length > HEAD_MAX ? tailOf(rawHead, HEAD_MAX) : rawHead
  const rest = newline === -1 ? '' : raw.slice(newline + 1).trim()
  const stderrTail = rest === '' ? undefined : tailOf(rest, STDERR_TAIL_MAX)
  const message = `CodeGraph bridge ${actionLabel(action)}失败（路径：${root}）：${head}`
    + (stderrTail === undefined ? '' : `\nCLI stderr 尾部：${stderrTail}`)
  return { message, stderrTail }
}

function cooldownHint(baseMessage: string, remainingMs: number): string {
  const seconds = Math.max(1, Math.ceil(remainingMs / 1000))
  return `${baseMessage}\n可在 ${seconds} 秒后重试或手动重建（/init 或 /index 清冷却）。`
}

interface RootRecord {
  cooldownUntil?: number
  lastFailure?: IndexMaintenanceFailure
}

interface CacheToken {
  epoch: number
  version: number
}

interface StatusCacheEntry {
  root: string
  identity: string
  expiresAt: number
  epoch: number
  version: number
}

interface Flight {
  controller: AbortController
  promise: Promise<unknown>
  settled: boolean
  waiters: number
}

/** 取消错误统一带 cancelled:true 与 name=AbortError，便于上层区分失败与取消。 */
function cancellationError(signal?: AbortSignal): Error {
  const reason = signal?.reason as unknown
  if (reason instanceof Error && reason.name === 'AbortError' && (reason as { cancelled?: unknown }).cancelled === true) {
    return reason
  }
  const reasonMessage = reason !== null && typeof reason === 'object'
    && typeof (reason as { message?: unknown }).message === 'string'
    ? (reason as { message: string }).message
    : ''
  const message = reasonMessage !== '' ? reasonMessage : 'CodeGraph bridge 自动维护已取消'
  const error = new Error(message) as Error & { cancelled?: boolean; cause?: unknown }
  error.name = 'AbortError'
  error.cancelled = true
  if (reason !== undefined) error.cause = reason
  return error
}

function isCancellation(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const candidate = error as Error & { cancelled?: unknown; code?: unknown }
  return candidate.name === 'AbortError' || candidate.cancelled === true || candidate.code === 'ABORT_ERR'
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw cancellationError(signal)
}

function cancellationOf(error: unknown, signal?: AbortSignal): Error {
  if (error instanceof Error) {
    const candidate = error as Error & { cancelled?: unknown; code?: unknown }
    if (candidate.cancelled === true || candidate.code === 'ABORT_ERR') return error
    if (candidate.name === 'AbortError') {
      try {
        candidate.cancelled = true
      } catch { /* 冻结错误对象时保持原错误 */ }
      return error
    }
  }
  return cancellationError(signal)
}

/** 标记 assertStatusRoot 抛出的边界/无效状态错误，避免被当作 CLI 失败写冷却。 */
function markBoundaryError(error: unknown): unknown {
  if (error !== null && typeof error === 'object') {
    try {
      (error as { statusBoundary?: boolean }).statusBoundary = true
    } catch { /* 冻结对象等不影响原错误抛出 */ }
  }
  return error
}

function isBoundaryError(error: unknown): boolean {
  return error !== null && typeof error === 'object'
    && (error as { statusBoundary?: unknown }).statusBoundary === true
}

function validateStatusRoot(root: string, status: unknown): void {
  try {
    assertStatusRoot(root, status)
  } catch (error) {
    throw markBoundaryError(error)
  }
}

function boundaryError(message: string): Error {
  return markBoundaryError(new Error(message)) as Error
}

function safeProjectIdentity(root: string): string | undefined {
  try {
    return projectIdentity(root)
  } catch {
    return undefined
  }
}

/**
 * 当前 root 是否存在可能被上游 CLI 越界借用的索引来源：
 *   - root 位于 Git 工作树内但不是工作树根（同一仓库内的子项目索引）；
 *   - linked worktree（主仓索引可能被 CLI 借用）；
 *   - root 上方任意祖先目录还有有效索引（同仓父项目或父仓库）。
 * 这些位置成功校验结果不能只靠缓存复用：数据库文件被原地改写但文件身份未变时，
 * 只有重新读取权威 status 才能确认当前根。普通项目根无借用来源，仍走缓存快路径。
 */
function indexHasBorrowRisk(root: string): boolean {
  const canonicalRoot = canonicalPath(root)
  try {
    const git = findGitWorktree(canonicalRoot)
    if (git !== undefined && (git.linked || canonicalPath(git.root) !== canonicalRoot)) return true
  } catch {
    return true
  }
  try {
    return ancestorIndexAboveGitRoot(canonicalRoot) !== undefined
  } catch {
    return true
  }
}

/**
 * 创建自动索引维护协调器。
 *
 * 单飞键：`init:<realpath root>` / `fresh:<realpath root>` / `head:<realpath root>`，
 * 同一路径的并发维护共享一个底层操作；每个等待者各自支持 AbortSignal，一个取消不会
 * 中断仍有需求者的操作，只有所有等待者都取消才中止底层信号。取消不写失败冷却。
 */
export function createIndexMaintenance(deps: IndexMaintenanceDeps): IndexMaintenance {
  const autoIndex = deps.autoIndex
  const now = deps.now ?? (() => Date.now())
  const cooldownMs = deps.cooldownMs ?? DEFAULT_COOLDOWN_MS
  const cacheTtlMs = deps.statusCacheTtlMs ?? DEFAULT_STATUS_CACHE_TTL_MS
  const cacheMaxEntries = deps.statusCacheMaxEntries ?? DEFAULT_STATUS_CACHE_MAX_ENTRIES
  const records = new Map<string, RootRecord>()
  const flights = new Map<string, Flight>()
  const statusCache = new Map<string, StatusCacheEntry>()
  // 全局 epoch 只用于无参 invalidate 的全量清空；局部失效用每个 root 的版本号，
  // 避免删 A 的成功缓存时把无关 B 的快路径一起废掉。在途检查记录开始时的 epoch/version，
  // 期间对应条目被清空或失效就不再回写。
  let cacheEpoch = 0
  const cacheVersions = new Map<string, number>()
  // HEAD single-flight 期间的“再来一次”标记：合并多次变化，当前一轮结束后补跑。
  const headDirty = new Set<string>()

  const notify = (): void => {
    try {
      deps.onStateChange?.()
    } catch {
      /* 状态变更回调失败不影响维护本身 */
    }
  }

  const activeCooldown = (root: string): { until: number; remainingMs: number } | undefined => {
    const record = records.get(root)
    if (record?.cooldownUntil === undefined) return undefined
    const remainingMs = record.cooldownUntil - now()
    if (remainingMs <= 0) return undefined
    return { until: record.cooldownUntil, remainingMs }
  }

  const cooldownError = (root: string): Error => {
    const record = records.get(root)
    const base = record?.lastFailure?.message ?? `CodeGraph bridge 自动维护失败（路径：${root}）`
    const remaining = record?.cooldownUntil === undefined ? cooldownMs : Math.max(1, record.cooldownUntil - now())
    return new Error(cooldownHint(base, remaining))
  }

  const recordFailure = (
    root: string,
    action: IndexMaintenanceAction,
    path: string,
    baseMessage: string,
    stderrTail?: string,
    options: { cooldown?: boolean } = {},
  ): Error => {
    const at = now()
    const record = records.get(root) ?? {}
    if (options.cooldown !== false) record.cooldownUntil = at + Math.max(0, cooldownMs)
    record.lastFailure = {
      action,
      root,
      path,
      at,
      message: baseMessage,
      ...(stderrTail === undefined ? {} : { stderrTail }),
    }
    records.set(root, record)
    notify()
    if (options.cooldown === false) return new Error(baseMessage)
    return new Error(cooldownMs > 0 ? cooldownHint(baseMessage, cooldownMs) : baseMessage)
  }

  const failWith = (root: string, action: IndexMaintenanceAction, error: unknown): Error => {
    const { message, stderrTail } = describeFailure(action, root, error)
    return recordFailure(root, action, root, message, stderrTail)
  }

  const clearCooldownByRoot = (root: string): void => {
    const record = records.get(root)
    if (record === undefined || record.cooldownUntil === undefined) return
    delete record.cooldownUntil
    notify()
  }

  const inFlightAction = (root: string): IndexMaintenanceInFlight | undefined => {
    if (flights.has('init:' + root)) return 'init'
    if (flights.has('fresh:' + root)) return 'index'
    if (flights.has('head:' + root)) return 'head'
    return undefined
  }

  const stateOf = (root: string): IndexMaintenanceState => {
    const record = records.get(root)
    const cooldown = activeCooldown(root)
    const flight = inFlightAction(root)
    return {
      root,
      autoIndex,
      ...(flight === undefined ? {} : { inFlight: flight }),
      ...(cooldown === undefined ? {} : { cooldownUntil: cooldown.until, cooldownRemainingMs: cooldown.remainingMs }),
      ...(record?.lastFailure === undefined ? {} : { lastFailure: record.lastFailure }),
    }
  }

  function state(root: string): IndexMaintenanceState {
    return stateOf(canonicalPath(root))
  }

  function states(): IndexMaintenanceState[] {
    const roots = new Set<string>(records.keys())
    for (const key of flights.keys()) {
      const separator = key.indexOf(':')
      if (separator !== -1) roots.add(key.slice(separator + 1))
    }
    return [...roots].sort().map((root) => stateOf(root))
  }

  const cacheVersionOf = (root: string): number => cacheVersions.get(root) ?? 0

  const cacheTokenOf = (root: string): CacheToken => ({ epoch: cacheEpoch, version: cacheVersionOf(root) })

  /** 局部失效：只删匹配的缓存、只递增受影响 root 的版本（含在途 fresh 检查）。 */
  function invalidateCacheOnly(roots: Set<string>, forms: string[]): void {
    const matches = (root: string): boolean => roots.has(root) || forms.some((base) => isPathInside(root, base))
    const affected = new Set<string>()
    for (const root of roots) affected.add(root)
    for (const root of statusCache.keys()) {
      if (matches(root)) affected.add(root)
    }
    for (const key of flights.keys()) {
      if (!key.startsWith('fresh:')) continue
      const root = key.slice('fresh:'.length)
      if (matches(root)) affected.add(root)
    }
    for (const root of affected) cacheVersions.set(root, cacheVersionOf(root) + 1)
    for (const root of [...statusCache.keys()]) {
      if (matches(root)) statusCache.delete(root)
    }
  }

  function invalidate(path?: string): void {
    if (typeof path !== 'string' || path.trim() === '') {
      cacheEpoch += 1
      statusCache.clear()
      return
    }
    const forms = pathForms(path)
    const roots = new Set<string>(forms)
    try {
      const indexedRoot = deps.resolveIndexedRoot(path)
      if (indexedRoot !== undefined) roots.add(canonicalPath(indexedRoot))
    } catch { /* 解析失败时仍清 path 本身的缓存 */ }
    try {
      const gitRoot = findGitWorktreeRoot(path)
      if (gitRoot !== undefined) roots.add(canonicalPath(gitRoot))
    } catch { /* 同上 */ }
    invalidateCacheOnly(roots, forms)
  }

  function clearCooldown(path: string): void {
    if (typeof path !== 'string' || path.trim() === '') return
    const roots = new Set<string>([canonicalPath(path)])
    const indexedRoot = deps.resolveIndexedRoot(path)
    if (indexedRoot !== undefined) roots.add(canonicalPath(indexedRoot))
    const gitRoot = findGitWorktreeRoot(path)
    if (gitRoot !== undefined) roots.add(canonicalPath(gitRoot))
    for (const root of roots) clearCooldownByRoot(root)
  }

  /** 清掉 path 及其索引根/Git 根、以及位于 path 之下的内存记录与缓存；不碰任何文件。 */
  function forget(path: string): void {
    if (typeof path !== 'string' || path.trim() === '') return
    const forms = pathForms(path)
    const roots = new Set<string>(forms)
    const indexedRoot = deps.resolveIndexedRoot(path)
    if (indexedRoot !== undefined) roots.add(canonicalPath(indexedRoot))
    const gitRoot = findGitWorktreeRoot(path)
    if (gitRoot !== undefined) roots.add(canonicalPath(gitRoot))
    invalidateCacheOnly(roots, forms)
    let changed = false
    for (const key of [...records.keys()]) {
      if (roots.has(key) || forms.some((base) => isPathInside(key, base))) {
        records.delete(key)
        changed = true
      }
    }
    // 已 forgot / removed 的路径不再补跑 HEAD 维护写盘。
    for (const dirtyRoot of [...headDirty]) {
      if (roots.has(dirtyRoot) || forms.some((base) => isPathInside(dirtyRoot, base))) {
        headDirty.delete(dirtyRoot)
      }
    }
    if (changed) notify()
  }

  function cacheFresh(root: string): boolean {
    const entry = statusCache.get(root)
    if (entry === undefined) return false
    if (entry.epoch !== cacheEpoch || entry.version !== cacheVersionOf(root) || entry.expiresAt <= now()) {
      statusCache.delete(root)
      return false
    }
    // 可借祖先/子项目/工作树位置禁用成功缓存：数据库可能被原地改写而文件身份不变。
    if (indexHasBorrowRisk(root)) {
      statusCache.delete(root)
      return false
    }
    const identity = safeProjectIdentity(root)
    if (identity === undefined || identity !== entry.identity) {
      statusCache.delete(root)
      return false
    }
    // LRU：命中移到队尾。
    statusCache.delete(root)
    statusCache.set(root, entry)
    return true
  }

  function cacheStore(root: string, token: CacheToken, identity: string): void {
    if (cacheTtlMs <= 0 || cacheMaxEntries <= 0) return
    // 在途期间发生过全量清空或该 root 的局部失效：旧校验结果不能写回缓存。
    if (token.epoch !== cacheEpoch || token.version !== cacheVersionOf(root)) return
    if (indexHasBorrowRisk(root)) return
    // 写缓存前再核对一次库身份，调用方传入的必须是 status 完成前后一致的身份。
    const current = safeProjectIdentity(root)
    if (current === undefined || current !== identity) return
    const entry: StatusCacheEntry = {
      root,
      identity,
      expiresAt: now() + cacheTtlMs,
      epoch: token.epoch,
      version: token.version,
    }
    statusCache.delete(root)
    statusCache.set(root, entry)
    while (statusCache.size > cacheMaxEntries) {
      const oldest = statusCache.keys().next().value as string | undefined
      if (oldest === undefined) break
      statusCache.delete(oldest)
    }
  }

  /**
   * 加入或创建一个 single-flight。等待者各自的 signal 取消只影响自己；只有所有等待者
   * 都取消时才中止底层 controller 信号。
   */
  function joinFlight<T>(
    key: string,
    run: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted === true) return Promise.reject(cancellationError(signal))
    let flight = flights.get(key)
    if (flight === undefined) {
      const controller = new AbortController()
      const created: Flight = { controller, promise: Promise.resolve(), settled: false, waiters: 0 }
      const promise = (async (): Promise<T> => {
        try {
          return await run(controller.signal)
        } finally {
          created.settled = true
          if (flights.get(key) === created) flights.delete(key)
        }
      })()
      created.promise = promise
      // 所有等待者都取消后 rejection 可能无人接收；先挂空 catch 避免未处理 rejection。
      promise.catch(() => {})
      if (!created.settled) flights.set(key, created)
      flight = created
    }
    const joined = flight
    return new Promise<T>((resolveWaiter, rejectWaiter) => {
      joined.waiters += 1
      let done = false
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = (): void => {
        if (done) return
        done = true
        cleanup()
        joined.waiters -= 1
        if (joined.waiters <= 0 && !joined.settled) joined.controller.abort(cancellationError(signal))
        rejectWaiter(cancellationError(signal))
      }
      if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
      ;(joined.promise as Promise<T>).then((value) => {
        if (done) return
        done = true
        cleanup()
        joined.waiters -= 1
        resolveWaiter(value)
      }, (error: unknown) => {
        if (done) return
        done = true
        cleanup()
        joined.waiters -= 1
        rejectWaiter(error)
      })
    })
  }

  /** 一次已索引 root 的新鲜度检查（窗外只读 status；过期才入窗重建）。 */
  async function runFresh(canonicalRoot: string, flightSignal: AbortSignal): Promise<void> {
    const cacheToken = cacheTokenOf(canonicalRoot)
    throwIfAborted(flightSignal)
    const identityBeforeStatus = safeProjectIdentity(canonicalRoot)
    let status: unknown
    try {
      status = await deps.runStatus(canonicalRoot, flightSignal)
    } catch (error) {
      if (isCancellation(error) || flightSignal.aborted) throw cancellationOf(error, flightSignal)
      if (!autoIndex) {
        throw boundaryError(`无法确认当前项目的独立索引（${canonicalRoot}）：${messageOf(error)}；拒绝回落到父仓库或其他索引根`)
      }
      throw failWith(canonicalRoot, 'status', error)
    }
    throwIfAborted(flightSignal)
    validateStatusRoot(canonicalRoot, status)
    const identityAfterStatus = safeProjectIdentity(canonicalRoot)
    const assessment = assessIndexStatus(status)
    if (!autoIndex) return
    if (assessment.decision === 'busy' || assessment.decision === 'incomplete') {
      deps.logger?.log(`[dsh-codegraph] 自动索引检查跳过：${canonicalRoot}（${assessment.decision === 'busy' ? '索引正在重建' : '索引状态不完整'}）`)
      return
    }
    if (assessment.decision !== 'rebuild') {
      clearCooldownByRoot(canonicalRoot)
      // 只有 status 完成前后库身份一致时才缓存；期间被替换的新库不能继承旧结果。
      if (
        cacheableAssessment(assessment)
        && identityBeforeStatus !== undefined
        && identityBeforeStatus === identityAfterStatus
      ) {
        cacheStore(canonicalRoot, cacheToken, identityAfterStatus)
      }
      return
    }
    if (findGitWorktree(canonicalRoot) === undefined) {
      deps.logger?.log(`[dsh-codegraph] 自动重建跳过：${canonicalRoot} 不是 Git 项目（仅 Git 项目/worktree 自动重建）`)
      clearCooldownByRoot(canonicalRoot)
      return
    }
    if (activeCooldown(canonicalRoot) !== undefined) throw cooldownError(canonicalRoot)

    deps.logger?.log(`[dsh-codegraph] 自动重建：${canonicalRoot} — ${assessment.reasons.join('；')}`)
    let stage: 'status' | 'index' = 'status'
    let result: { indexed: boolean; remaining: string[]; cacheIdentity?: string }
    try {
      result = await deps.maintenance(async (innerSignal) => {
        const workSignal = innerSignal ?? flightSignal
        throwIfAborted(workSignal)
        stage = 'status'
        const recheck = await deps.runStatus(canonicalRoot, workSignal)
        throwIfAborted(workSignal)
        validateStatusRoot(canonicalRoot, recheck)
        const recheckAssessment = assessIndexStatus(recheck)
        if (recheckAssessment.decision !== 'rebuild') return { indexed: false, remaining: [] }
        // 写入前重新确认目标仍是同一个索引根（没有被换根/借到父仓），并核对库身份。
        const targetIdentity = safeProjectIdentity(canonicalRoot)
        assertWritableIndexTarget(canonicalRoot, targetIdentity)
        stage = 'index'
        await deps.runIndex(canonicalRoot, workSignal)
        throwIfAborted(workSignal)
        const identityBeforePostStatus = safeProjectIdentity(canonicalRoot)
        const after = await deps.runStatus(canonicalRoot, workSignal)
        throwIfAborted(workSignal)
        validateStatusRoot(canonicalRoot, after)
        const identityAfterPostStatus = safeProjectIdentity(canonicalRoot)
        return {
          indexed: true,
          remaining: staleReasonsFromStatus(after),
          cacheIdentity: identityBeforePostStatus !== undefined && identityBeforePostStatus === identityAfterPostStatus
            ? identityAfterPostStatus
            : undefined,
        }
      }, canonicalRoot, flightSignal)
    } catch (error) {
      if (isCancellation(error)) throw cancellationOf(error, flightSignal)
      if (isBoundaryError(error)) throw error
      throw failWith(canonicalRoot, stage, error)
    }
    if (!result.indexed) {
      clearCooldownByRoot(canonicalRoot)
      return
    }
    if (result.remaining.length === 0) {
      clearCooldownByRoot(canonicalRoot)
      if (result.cacheIdentity !== undefined) cacheStore(canonicalRoot, cacheToken, result.cacheIdentity)
      deps.logger?.log(`[dsh-codegraph] 自动重建完成：${canonicalRoot}`)
      return
    }
    const message = `CodeGraph bridge 自动重建索引后仍然过期（路径：${canonicalRoot}）：重建后仍存在过期信号：${result.remaining.join('；')}`
    throw recordFailure(canonicalRoot, 'index', canonicalRoot, message)
  }

  /** 已索引 root：命中有效缓存直接返回；否则 single-flight 执行新鲜度检查。 */
  async function ensureFresh(root: string, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal)
    const canonicalRoot = canonicalPath(root)
    if (cacheFresh(canonicalRoot)) return
    await joinFlight('fresh:' + canonicalRoot, (flightSignal) => (
      runFresh(canonicalRoot, flightSignal)
    ), signal)
  }

  /** 未索引 Git root：在维护窗口内确认仍未索引后执行 init，随后复查新鲜度。 */
  async function ensureInitialized(root: string, signal?: AbortSignal): Promise<void> {
    const canonicalRoot = canonicalPath(root)
    if (activeCooldown(canonicalRoot) !== undefined) throw cooldownError(canonicalRoot)
    await joinFlight('init:' + canonicalRoot, async (flightSignal) => {
      try {
        await deps.maintenance(async (innerSignal) => {
          const workSignal = innerSignal ?? flightSignal
          throwIfAborted(workSignal)
          if (!rootStillPresent(canonicalRoot)) {
            throw boundaryError(`自动初始化目标已不存在：${canonicalRoot}`)
          }
          const git = findGitWorktree(canonicalRoot)
          if (git === undefined || canonicalPath(git.root) !== canonicalRoot) {
            throw boundaryError(`自动初始化目标已不再是 Git 工作树根：${canonicalRoot}`)
          }
          const found = deps.locateIndex(canonicalRoot)
          if (found.state === 'indexed') {
            const foundRoot = canonicalPath(found.projectPath ?? canonicalRoot)
            if (foundRoot !== canonicalRoot) {
              throw boundaryError(`自动初始化前解析到的索引根是 ${foundRoot} 而不是 ${canonicalRoot}，拒绝借用其他根`)
            }
            return
          }
          deps.logger?.log(`[dsh-codegraph] 自动初始化索引：${canonicalRoot}`)
          await deps.runInit(canonicalRoot, workSignal)
          throwIfAborted(workSignal)
          // init 完成后再次确认写入目标没有被换根，防止把结果归到其他 Git 工作树/索引根。
          if (!rootStillPresent(canonicalRoot)) {
            throw boundaryError(`自动初始化完成后目标已不存在：${canonicalRoot}`)
          }
          const afterGit = findGitWorktree(canonicalRoot)
          if (afterGit === undefined || canonicalPath(afterGit.root) !== canonicalRoot) {
            throw boundaryError(`自动初始化完成后目标已不再是原 Git 工作树根：${canonicalRoot}`)
          }
          const after = deps.locateIndex(canonicalRoot)
          if (after.state !== 'indexed') {
            throw new Error(`codegraph init 已完成，但 ${canonicalRoot} 仍不是已索引状态（state=${after.state}）`)
          }
          const afterRoot = canonicalPath(after.projectPath ?? canonicalRoot)
          if (afterRoot !== canonicalRoot) {
            throw boundaryError(`codegraph init 后解析到的索引根是 ${afterRoot} 而不是 ${canonicalRoot}，拒绝借用其他根`)
          }
        }, canonicalRoot, flightSignal)
      } catch (error) {
        if (isCancellation(error)) throw cancellationOf(error, flightSignal)
        // 借根/目标被换根等边界错误不写冷却；CLI 失败/init 未产出有效索引才写冷却。
        if (isBoundaryError(error)) throw error
        throw failWith(canonicalRoot, 'init', error)
      }
      clearCooldownByRoot(canonicalRoot)
      deps.logger?.log(`[dsh-codegraph] 自动初始化索引完成：${canonicalRoot}`)
      await ensureFresh(canonicalRoot, flightSignal)
    }, signal)
  }

  function rootStillPresent(root: string): boolean {
    try {
      return existsSync(root)
    } catch {
      return false
    }
  }

  /**
   * 写盘前最后确认：目标目录仍存在、解析出的索引根仍是已确认的 root（没有被换根或被
   * 父仓库/其他根接管），且库身份与 status 确认时一致。任何一项变化都按边界错误拒绝，
   * 不写冷却、不退回父库。
   */
  function assertWritableIndexTarget(root: string, expectedIdentity?: string): void {
    if (!rootStillPresent(root)) throw boundaryError(`写入前目标目录已不存在：${root}`)
    let indexedRoot: string | undefined
    try {
      indexedRoot = deps.resolveIndexedRoot(root)
    } catch (error) {
      throw markBoundaryError(error)
    }
    const resolved = indexedRoot === undefined ? undefined : canonicalPath(indexedRoot)
    if (resolved !== root) {
      throw boundaryError(`写入前确认的索引根已变化：期望 ${root}，当前解析为 ${resolved ?? '未索引'}；拒绝写入其他根`)
    }
    if (expectedIdentity !== undefined) {
      const current = safeProjectIdentity(root)
      if (current !== expectedIdentity) {
        throw boundaryError(`写入前索引库身份已变化：${root}；拒绝把旧结果用于新库`)
      }
    }
  }

  async function ensureReady(projectPath: string, signal?: AbortSignal): Promise<string | undefined> {
    throwIfAborted(signal)
    try {
      statSync(projectPath)
    } catch {
      throw new Error(`CodeGraph bridge 的 projectPath 不存在或无法访问：${projectPath}。请确认该路径存在后重试。`)
    }
    const located = deps.locateIndex(projectPath)
    if (located.state === 'indexed') {
      const resolved = located.projectPath ?? projectPath
      const root = canonicalPath(resolved)
      const git = findGitWorktree(projectPath)
      if (git !== undefined && !isPathInside(root, git.root)) {
        throw new Error(
          `CodeGraph bridge 拒绝借用其他仓库的索引：${projectPath} 解析到的索引根是 ${root}，`
          + `越出了当前 Git 工作树 ${git.root}。请在当前仓库内建立自己的索引后重试。`,
        )
      }
      throwIfAborted(signal)
      if (!autoIndex) {
        // 没有可借祖先（且不是子项目索引/linked worktree）时保持零 status 热路径；
        // 存在借用风险时必须先用权威 status 确认当前根，失败/被换根直接拒绝，绝不回落父库。
        if (indexHasBorrowRisk(root)) await ensureFresh(root, signal)
        return root
      }
      if (!cacheFresh(root)) await ensureFresh(root, signal)
      return root
    }
    const git = findGitWorktree(projectPath)
    if (!autoIndex) {
      if (git?.linked === true) {
        throw new Error(
          `CodeGraph bridge 拒绝借用主仓索引：未索引的 linked worktree ${git.root}（projectPath：${projectPath}）需要独立索引，`
          + `而 autoIndex=false 关闭了自动初始化。请手动运行 codegraph init --yes --local-only -- ${git.root} 后重试，或开启 autoIndex。`,
        )
      }
      if (git !== undefined) {
        const parentIndex = ancestorIndexAboveGitRoot(git.root)
        if (parentIndex !== undefined) {
          throw new Error(
            `CodeGraph bridge 拒绝借用父仓库索引：未索引的嵌套仓库 ${git.root}（projectPath：${projectPath}）`
            + `不能回落到 ${parentIndex} 的索引，而 autoIndex=false 关闭了自动初始化。`
            + `请手动运行 codegraph init --yes --local-only -- ${git.root} 后重试，或开启 autoIndex。`,
          )
        }
      }
      return undefined
    }
    if (git === undefined) {
      throw new Error(
        `CodeGraph bridge 只能自动初始化 Git 仓库或 worktree：${projectPath} 不是 Git 工作树。`
        + '请手动运行 codegraph init，或确认 projectPath 指向项目根目录。',
      )
    }
    await ensureInitialized(git.root, signal)
    return canonicalPath(git.root)
  }

  /**
   * HEAD 变化后的自动维护（阶段 3）。
   *
   * 顺序：短暂 grace（等上游 1.6.7 自带的 checkout auto-sync 完成）→ **维护窗口外**
   * 只读 status 预检 → 只有明确 rebuild（stale 信号）或 sync（pendingChanges /
   * pendingRefs / filesNeedingReindex）需求才进入维护窗口，在窗口内重读 status 确认后
   * 执行 index 或 sync。busy/partial/failed 等保守跳过，不自动写盘。
   *
   * 约束：
   *   - autoIndex=false 时绝不自动 index / sync（仍清该 root 的校验缓存）；
   *   - 同 root 单飞，连续 HEAD 事件共享同一个 Promise，dirty 合并补跑一次；
   *   - 尊重已有的失败冷却（不绕过手动清冷却）；HEAD 路径自身失败只记录最近错误与
   *     日志、不写冷却，下一次 HEAD 变化可以直接重试；
   *   - status 校验失败（借根 / worktreeMismatch / 无效状态）只拒绝，不触发重建；
   *   - 只有 status/index/sync 在维护窗口内执行，与 init/rebuild 共用窗口。
   */
  const headMaintenanceAllowed = (root: string): boolean => {
    if (deps.canRunHeadMaintenance === undefined) return true
    try {
      return deps.canRunHeadMaintenance(root)
    } catch {
      return false
    }
  }

  async function runHeadCycle(canonicalRoot: string, flightSignal: AbortSignal): Promise<void> {
    if (!autoIndex) return
    if (findGitWorktree(canonicalRoot) === undefined) {
      deps.logger?.log(`[dsh-codegraph] HEAD 变化后的自动维护跳过：${canonicalRoot} 不是 Git 项目`)
      return
    }
    if (!headMaintenanceAllowed(canonicalRoot)) {
      deps.logger?.log(`[dsh-codegraph] HEAD 变化后的自动维护跳过：${canonicalRoot} 当前不允许执行（门禁关闭或 worktree 正在清理）`)
      return
    }
    const graceMs = deps.headGraceMs ?? DEFAULT_HEAD_GRACE_MS
    if (graceMs > 0) {
      if (deps.sleep !== undefined) await deps.sleep(graceMs)
      else await new Promise<void>((resolveDelay) => { setTimeout(resolveDelay, graceMs) })
    }
    throwIfAborted(flightSignal)
    if (!autoIndex) return
    if (!headMaintenanceAllowed(canonicalRoot) || !rootStillPresent(canonicalRoot)) {
      deps.logger?.log(`[dsh-codegraph] HEAD 变化后的自动维护跳过：${canonicalRoot} 已不允许执行或目录已不存在`)
      return
    }
    if (activeCooldown(canonicalRoot) !== undefined) {
      deps.logger?.log(`[dsh-codegraph] HEAD 变化后的自动维护跳过：${canonicalRoot} 处于失败冷却中（可用 /index 清冷却）`)
      return
    }
    let stage: 'status' | 'index' | 'sync' = 'status'
    try {
      stage = 'status'
      const preflight = await deps.runStatus(canonicalRoot, flightSignal)
      throwIfAborted(flightSignal)
      validateStatusRoot(canonicalRoot, preflight)
      const preAssessment = assessIndexStatus(preflight)
      if (!headWindowNeeded(preAssessment)) {
        deps.logger?.log(`[dsh-codegraph] HEAD 变化后的自动维护跳过：${canonicalRoot}（窗外预检无明确重建/同步需求：${preAssessment.decision}）`)
        return
      }
      await deps.maintenance(async (innerSignal) => {
        const workSignal = innerSignal ?? flightSignal
        throwIfAborted(workSignal)
        if (!autoIndex) return
        if (!headMaintenanceAllowed(canonicalRoot) || !rootStillPresent(canonicalRoot)) {
          deps.logger?.log(`[dsh-codegraph] HEAD 变化后的自动维护放弃：${canonicalRoot} 在取得维护窗口后已不允许执行、处于清理中或目录已不存在`)
          return
        }
        if (activeCooldown(canonicalRoot) !== undefined) {
          deps.logger?.log(`[dsh-codegraph] HEAD 变化后的自动维护跳过：${canonicalRoot} 处于失败冷却中（可用 /index 清冷却）`)
          return
        }
        stage = 'status'
        const identityBeforeStatus = safeProjectIdentity(canonicalRoot)
        const status = await deps.runStatus(canonicalRoot, workSignal)
        throwIfAborted(workSignal)
        validateStatusRoot(canonicalRoot, status)
        const identityAfterStatus = safeProjectIdentity(canonicalRoot)
        const assessment = assessIndexStatus(status)
        if (!headWindowNeeded(assessment)) {
          deps.logger?.log(`[dsh-codegraph] HEAD 变化后的自动维护跳过：${canonicalRoot}（窗口内复核无写入需求：${assessment.decision}）`)
          return
        }
        // status 确认期间库被替换、或确认后目标索引根发生变化，都不得触发写盘。
        if (identityBeforeStatus !== undefined && identityAfterStatus !== identityBeforeStatus) {
          throw boundaryError(`HEAD 维护确认期间索引库身份已变化：${canonicalRoot}；拒绝写入`)
        }
        assertWritableIndexTarget(canonicalRoot, identityAfterStatus)
        if (assessment.decision === 'rebuild') {
          deps.logger?.log(`[dsh-codegraph] HEAD 变化触发自动重建：${canonicalRoot} — ${assessment.reasons.join('；')}`)
          stage = 'index'
          await deps.runIndex(canonicalRoot, workSignal)
          deps.logger?.log(`[dsh-codegraph] HEAD 变化后的自动重建完成：${canonicalRoot}`)
          return
        }
        deps.logger?.log(
          `[dsh-codegraph] HEAD 变化触发增量同步：${canonicalRoot}`
          + `（待处理改动 ${assessment.pendingChanges}，待修复引用/文件 ${assessment.pendingRepairs}）`,
        )
        stage = 'sync'
        await deps.runSync(canonicalRoot, workSignal)
        deps.logger?.log(`[dsh-codegraph] HEAD 变化后的自动同步完成：${canonicalRoot}`)
      }, canonicalRoot, flightSignal)
    } catch (error) {
      if (isCancellation(error)) throw cancellationOf(error, flightSignal)
      if (isBoundaryError(error)) {
        const message = messageOf(error)
        recordFailure(canonicalRoot, 'status', canonicalRoot, message, undefined, { cooldown: false })
        deps.logger?.warn(`[dsh-codegraph] ${message}`)
        throw new Error(message)
      }
      const { message, stderrTail } = describeFailure(stage, canonicalRoot, error)
      recordFailure(canonicalRoot, stage, canonicalRoot, message, stderrTail, { cooldown: false })
      deps.logger?.warn(`[dsh-codegraph] ${message}`)
      throw new Error(message)
    }
  }

  async function handleHeadChange(root: string): Promise<void> {
    const canonicalRoot = canonicalPath(root)
    // HEAD 变化立即让该 root 的成功校验缓存失效（即使 autoIndex=false 也不让缓存跨 HEAD）。
    invalidate(canonicalRoot)
    if (!autoIndex) return
    const key = 'head:' + canonicalRoot
    if (flights.has(key)) {
      // single-flight 期间再次变化：合并成一个 dirty 标记，当前一轮结束后自动补跑一次。
      headDirty.add(canonicalRoot)
      return flights.get(key)!.promise as Promise<void>
    }
    if (activeCooldown(canonicalRoot) !== undefined) {
      deps.logger?.log(`[dsh-codegraph] HEAD 变化后的自动维护跳过：${canonicalRoot} 处于失败冷却中（可用 /index 清冷却）`)
      return
    }
    await joinFlight(key, async (flightSignal) => {
      await Promise.resolve()
      try {
        for (;;) {
          try {
            await runHeadCycle(canonicalRoot, flightSignal)
          } finally {
            // 写后/失败后都让缓存失效，下一次 ensureReady 必须重新核对 status。
            invalidate(canonicalRoot)
          }
          if (!autoIndex || !headDirty.has(canonicalRoot)) return
          headDirty.delete(canonicalRoot)
        }
      } finally {
        // 失败/forget 后不留下无人消费的 dirty；下一次真实 HEAD 事件会重新触发。
        headDirty.delete(canonicalRoot)
      }
    })
  }

  return {
    autoIndex,
    ensureReady,
    clearCooldown,
    forget,
    invalidate,
    handleHeadChange,
    state,
    states,
  }
}
