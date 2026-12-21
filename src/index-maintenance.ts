/**
 * 阶段 2：bridge 自动索引维护。
 *
 * 把「Git 根解析 / CLI 参数 / 过期判定」这些纯函数，以及「自动 init、过期重建、
 * single-flight、冷却、手动清冷却」的协调器放在这里，index.ts 只负责把它们接到
 * beforeCall 与手动路由上。CLI 执行全部由 deps 注入，模块本身不启动进程、不落盘，
 * 所以 CI 与临时仓库都能直接单测。
 *
 * 阶段 3 扩展：ensureReady 返回解析出的 indexed root（调用方可忽略）；forget 清内存
 * 失败/冷却记录；handleHeadChange 处理 checkout watcher 的 HEAD 变化——grace 后在
 * 维护窗口内重读 status，过期走全量 index（无 --force），有 pendingChanges 走 sync，
 * 否则跳过。autoIndex=false 时绝不自动 index / sync。
 *
 * 关键约束（来自 CLI 1.6.7 实测，见 .trellis/tasks/12-21-bridge-stage-3/research/cli-behavior.md）：
 *   - 未初始化的 **linked worktree** 会被上游解析为借用主仓索引并给出 worktreeMismatch；
 *     autoIndex 关闭时必须在 beforeCall 直接拒绝，不能放行给上游去借主仓索引。
 *   - 自动 init 使用 `init --yes --local-only -- <root>`（CLI >= 1.6.3），只写
 *     `.codegraph/{codegraph.db,.gitignore}`，工作树保持干净。
 *   - 自动重建永远不带 `--force`：那面旗子绕开 CLI 对家目录 / 文件系统根的保护。
 *   - 自动重建只能走维护窗口；手动维护也走同一窗口，否则会撞上游 writer lock。
 */
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'

/** `locateIndex` 的最小结构形状：避免本模块反向依赖 index.ts（也便于独立单测）。 */
export interface MaintenanceIndexLookup {
  state: 'indexed' | 'missing' | 'not-a-project'
  projectPath?: string
}

/** 路径存在时取 realpath（macOS 的 /tmp → /private/tmp），不存在时回落 resolve。 */
export function canonicalPath(target: string): string {
  try {
    return realpathSync(target)
  } catch {
    return resolve(target)
  }
}

export interface GitWorktreeInfo {
  /** realpath 规范化后的工作树根。 */
  root: string
  /** `.git` 是文件（linked worktree / submodule）而不是目录。 */
  linked: boolean
}

/**
 * 找到 target 所属 Git 工作树：文件路径从所在目录开始，向上找最近的 `.git`
 * （文件或目录），不跳过 linked worktree 的 `.git` 文件，也不越到主仓根。
 * target 不存在或不在 Git 工作树里返回 undefined。
 */
export function findGitWorktree(target: string): GitWorktreeInfo | undefined {
  let start = resolve(target)
  try {
    if (statSync(start).isFile()) start = dirname(start)
  } catch {
    return undefined
  }
  let current = start
  for (;;) {
    const marker = join(current, '.git')
    if (existsSync(marker)) {
      let linked = false
      try {
        linked = statSync(marker).isFile()
      } catch {
        linked = false
      }
      return { root: canonicalPath(current), linked }
    }
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

/** 只要 Git 工作树根（不区分是否 linked worktree）。 */
export function findGitWorktreeRoot(target: string): string | undefined {
  return findGitWorktree(target)?.root
}

/**
 * 在 Git 根之上继续向上找已有的 CodeGraph 索引（带 `*.db` 的 `.codegraph/`）。
 * `locateIndex` 会在 Git 根停止，这里专门回答「上游会不会越过边界借用父仓库索引」：
 * 上游 `findNearestCodeGraphRoot` 不看 `.git`，会一路走到文件系统根。
 */
function ancestorIndexAboveGitRoot(gitRoot: string): string | undefined {
  let current = dirname(gitRoot)
  for (;;) {
    let entries: string[] | undefined
    try {
      entries = readdirSync(join(current, '.codegraph'))
    } catch {
      entries = undefined
    }
    if (entries !== undefined && entries.some((name) => name.endsWith('.db'))) return current
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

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

/** worktreeMismatch：兼容 boolean 与 CLI 1.6.7 的 `{worktreeRoot,indexRoot}` 对象（null 不算）。 */
function worktreeMismatchSignal(value: unknown): boolean {
  if (value === true) return true
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 读 `status --json` 输出里的过期信号（宿主侧版本）。
 *
 * 为什么要在宿主侧也实现一遍：卡片那侧（`client-src/pure.js` 的 `staleReasons`）只负责
 * **显示**，而自动重建要在宿主里**决策**。两处必须同口径，否则会出现「卡片说还没过期、
 * 宿主偷偷重建」或者反过来。判定刻意保持极简：只看 CLI 自己给的字段。
 *
 * 实测（1.6.0）：`sync` 对「提取器版本落后」这类过期**返回 "Already up to date" 且
 * 不清除信号**——所以过期只能靠 `index` 重建修，不能靠 sync。这正是本函数存在的理由。
 * 实测（1.6.7）：`worktreeMismatch` 顶层是对象 `{worktreeRoot,indexRoot}` 或 `null`，
 * 只认 `=== true` 会漏信号，所以对象 / boolean 两种形状都要识别。
 */
export function staleReasonsFromStatus(status: unknown): string[] {
  if (status === null || typeof status !== 'object') return []
  const record = status as Record<string, unknown>
  const meta = (record.index !== null && typeof record.index === 'object' ? record.index : {}) as Record<string, unknown>
  const reasons: string[] = []
  if (record.reindexRecommended === true || meta.reindexRecommended === true) {
    reasons.push('CLI 建议重建索引（reindexRecommended）')
  }
  const builtWith = meta.builtWithVersion ?? record.builtWithVersion
  if (typeof builtWith === 'string' && builtWith !== ''
    && typeof record.version === 'string' && builtWith !== record.version) {
    reasons.push(`索引由 CLI ${builtWith} 构建，当前 CLI 是 ${record.version}`)
  }
  const builtExtraction = meta.builtWithExtractionVersion ?? record.builtWithExtractionVersion
  const currentExtraction = meta.currentExtractionVersion ?? record.currentExtractionVersion
  if (typeof builtExtraction === 'number' && typeof currentExtraction === 'number'
    && builtExtraction < currentExtraction) {
    reasons.push(`索引的提取器版本 ${builtExtraction} 已落后于当前的 ${currentExtraction}`)
  }
  if (worktreeMismatchSignal(record.worktreeMismatch) || worktreeMismatchSignal(meta.worktreeMismatch)) {
    reasons.push('索引与当前 worktree 不匹配')
  }
  return reasons
}

/** `status.pendingChanges`（`{added,modified,removed}`）的总数；畸形输入按 0 处理。 */
export function pendingChangeCount(status: unknown): number {
  if (status === null || typeof status !== 'object') return 0
  const record = status as Record<string, unknown>
  const meta = (record.index !== null && typeof record.index === 'object' ? record.index : {}) as Record<string, unknown>
  const raw = record.pendingChanges ?? meta.pendingChanges
  if (raw === null || typeof raw !== 'object') return 0
  const pending = raw as Record<string, unknown>
  let total = 0
  for (const key of ['added', 'modified', 'removed'] as const) {
    const value = pending[key]
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) total += value
  }
  return total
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
  /** 安装级配置 autoIndex；false 时跳过自动 init/rebuild（手动路由照常）。 */
  autoIndex: boolean
  locateIndex: (path: string) => MaintenanceIndexLookup
  resolveIndexedRoot: (path: string) => string | undefined
  /** `status --json` 解析结果；CLI / JSON 错误应抛错，由协调器包装。 */
  runStatus: (root: string) => Promise<unknown>
  runInit: (root: string) => Promise<void>
  runIndex: (root: string) => Promise<void>
  /** 阶段 3 的 HEAD 变化处理在维护窗口内使用（有待处理改动时增量 sync）。 */
  runSync: (root: string) => Promise<void>
  /** 与手动维护共用的串行窗口（index.ts 注入 withBridgeMaintenance）。 */
  maintenance: <T>(work: () => Promise<T>) => Promise<T>
  now?: () => number
  cooldownMs?: number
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
  ensureReady(projectPath: string): Promise<string | undefined>
  /** 手动 /init、/index 前清对应 root 的冷却（含从子目录 / 符号链接解析到 root）。 */
  clearCooldown(path: string): void
  /** 清除 path 及其索引根/Git 根（含其下项目）的失败/冷却内存记录；不删除任何文件。 */
  forget(path: string): void
  /**
   * checkout HEAD commit 变化后的自动维护：grace → 维护窗口内重读 status →
   * 过期全量 index / 有 pendingChanges 增量 sync / 否则跳过。autoIndex=false 时直接跳过。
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

/**
 * 创建自动索引维护协调器。
 *
 * 单飞键：`init:<realpath root>` / `fresh:<realpath root>`，同一路径的并发维护共享一个
 * Promise（等待者拿到与首个相同的成功/错误）。失败（含重建后仍过期）写入冷却，
 * 冷却期内同 root 的自动维护直接抛缓存错误；手动入口通过 clearCooldown 解除。
 */
export function createIndexMaintenance(deps: IndexMaintenanceDeps): IndexMaintenance {
  const autoIndex = deps.autoIndex
  const now = deps.now ?? (() => Date.now())
  const cooldownMs = deps.cooldownMs ?? DEFAULT_COOLDOWN_MS
  const records = new Map<string, RootRecord>()
  const inFlight = new Map<string, Promise<void>>()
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
    if (inFlight.has('init:' + root)) return 'init'
    if (inFlight.has('fresh:' + root)) return 'index'
    if (inFlight.has('head:' + root)) return 'head'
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
    for (const key of inFlight.keys()) {
      const separator = key.indexOf(':')
      if (separator !== -1) roots.add(key.slice(separator + 1))
    }
    return [...roots].sort().map((root) => stateOf(root))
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

  /** 清掉 path 及其索引根/Git 根、以及位于 path 之下的内存记录；不碰任何文件。 */
  function forget(path: string): void {
    if (typeof path !== 'string' || path.trim() === '') return
    const forms = pathForms(path)
    const roots = new Set<string>(forms)
    const indexedRoot = deps.resolveIndexedRoot(path)
    if (indexedRoot !== undefined) roots.add(canonicalPath(indexedRoot))
    const gitRoot = findGitWorktreeRoot(path)
    if (gitRoot !== undefined) roots.add(canonicalPath(gitRoot))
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

  /** 已索引 root：读取 status，发现过期信号才在维护窗口内全量 index。 */
  async function ensureFresh(root: string): Promise<void> {
    const canonicalRoot = canonicalPath(root)
    const key = 'fresh:' + canonicalRoot
    const existing = inFlight.get(key)
    if (existing !== undefined) return existing
    const operation = (async (): Promise<void> => {
      await Promise.resolve()
      let status: unknown
      try {
        status = await deps.runStatus(canonicalRoot)
      } catch (error) {
        // autoIndex=false 时自动维护整体关闭：只读 status 失败也不该让调用失败。
        if (!autoIndex) return
        throw failWith(canonicalRoot, 'status', error)
      }
      const reasons = staleReasonsFromStatus(status)
      if (reasons.length === 0) {
        clearCooldownByRoot(canonicalRoot)
        return
      }
      if (!autoIndex) return
      if (activeCooldown(canonicalRoot) !== undefined) throw cooldownError(canonicalRoot)

      deps.logger?.log(`[dsh-codegraph] 自动重建：${canonicalRoot} — ${reasons.join('；')}`)
      let result: { indexed: boolean; remaining: string[] }
      try {
        result = await deps.maintenance(async () => {
          const recheck = await deps.runStatus(canonicalRoot)
          const stillStale = staleReasonsFromStatus(recheck)
          if (stillStale.length === 0) return { indexed: false, remaining: [] }
          await deps.runIndex(canonicalRoot)
          const after = await deps.runStatus(canonicalRoot)
          return { indexed: true, remaining: staleReasonsFromStatus(after) }
        })
      } catch (error) {
        throw failWith(canonicalRoot, 'index', error)
      }
      if (!result.indexed) {
        clearCooldownByRoot(canonicalRoot)
        return
      }
      if (result.remaining.length === 0) {
        clearCooldownByRoot(canonicalRoot)
        deps.logger?.log(`[dsh-codegraph] 自动重建完成：${canonicalRoot}`)
        return
      }
      const message = `CodeGraph bridge 自动重建索引后仍然过期（路径：${canonicalRoot}）：重建后仍存在过期信号：${result.remaining.join('；')}`
      throw recordFailure(canonicalRoot, 'index', canonicalRoot, message)
    })()
    inFlight.set(key, operation)
    try {
      await operation
    } finally {
      if (inFlight.get(key) === operation) inFlight.delete(key)
    }
  }

  /** 未索引 Git root：在维护窗口内确认仍未索引后执行 init，随后复查新鲜度。 */
  async function ensureInitialized(root: string): Promise<void> {
    const canonicalRoot = canonicalPath(root)
    const key = 'init:' + canonicalRoot
    const existing = inFlight.get(key)
    if (existing !== undefined) return existing
    if (activeCooldown(canonicalRoot) !== undefined) throw cooldownError(canonicalRoot)

    const operation = (async (): Promise<void> => {
      await Promise.resolve()
      try {
        await deps.maintenance(async () => {
          const found = deps.locateIndex(canonicalRoot)
          if (found.state === 'indexed') return
          deps.logger?.log(`[dsh-codegraph] 自动初始化索引：${canonicalRoot}`)
          await deps.runInit(canonicalRoot)
          const after = deps.locateIndex(canonicalRoot)
          if (after.state !== 'indexed') {
            throw new Error(`codegraph init 已完成，但 ${canonicalRoot} 仍不是已索引状态（state=${after.state}）`)
          }
        })
      } catch (error) {
        throw failWith(canonicalRoot, 'init', error)
      }
      clearCooldownByRoot(canonicalRoot)
      deps.logger?.log(`[dsh-codegraph] 自动初始化索引完成：${canonicalRoot}`)
      await ensureFresh(canonicalRoot)
    })()
    inFlight.set(key, operation)
    try {
      await operation
    } finally {
      if (inFlight.get(key) === operation) inFlight.delete(key)
    }
  }

  async function ensureReady(projectPath: string): Promise<string | undefined> {
    try {
      statSync(projectPath)
    } catch {
      throw new Error(`CodeGraph bridge 的 projectPath 不存在或无法访问：${projectPath}。请确认该路径存在后重试。`)
    }
    const located = deps.locateIndex(projectPath)
    if (located.state === 'indexed') {
      const resolved = located.projectPath ?? projectPath
      await ensureFresh(resolved)
      return canonicalPath(resolved)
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
    await ensureInitialized(git.root)
    return canonicalPath(git.root)
  }

  /**
   * HEAD 变化后的自动维护（阶段 3）。
   *
   * 顺序：短暂 grace（等上游 1.6.7 自带的 checkout auto-sync 完成）→ 维护窗口内重新
   * 读 status（窗口已关闭上游，避免和它抢文件锁）→ 有 stale 信号走全量 index（绝不
   * 带 --force）→ 否则 pendingChangeCount>0 走增量 sync → 否则跳过。
   *
   * 约束：
   *   - autoIndex=false 时绝不自动 index / sync；
   *   - 同 root 单飞，连续 HEAD 事件共享同一个 Promise；
   *   - 尊重阶段 2 已有的失败冷却（不绕过手动清冷却）；HEAD 路径自身失败只记录最近
   *     错误与日志、不写冷却，下一次 HEAD 变化可以直接重试；
   *   - 只有 status/index/sync 在维护窗口内执行，与阶段 2 的 init/rebuild 共用队列。
   */
  const headMaintenanceAllowed = (root: string): boolean => {
    if (deps.canRunHeadMaintenance === undefined) return true
    try {
      return deps.canRunHeadMaintenance(root)
    } catch {
      return false
    }
  }

  const rootStillPresent = (root: string): boolean => {
    try {
      return existsSync(root)
    } catch {
      return false
    }
  }

  /** 一轮 HEAD 维护：grace → 门禁/存在性复查 → 取得维护窗口 → 再复查 → status → index/sync。 */
  async function runHeadCycle(canonicalRoot: string): Promise<void> {
    if (!autoIndex) return
    if (!headMaintenanceAllowed(canonicalRoot)) {
      deps.logger?.log(`[dsh-codegraph] HEAD 变化后的自动维护跳过：${canonicalRoot} 当前不允许执行（门禁关闭或 worktree 正在清理）`)
      return
    }
    const graceMs = deps.headGraceMs ?? DEFAULT_HEAD_GRACE_MS
    if (graceMs > 0) {
      if (deps.sleep !== undefined) await deps.sleep(graceMs)
      else await new Promise<void>((resolveDelay) => { setTimeout(resolveDelay, graceMs) })
    }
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
      await deps.maintenance(async () => {
        if (!autoIndex) return
        if (!headMaintenanceAllowed(canonicalRoot) || !rootStillPresent(canonicalRoot)) {
          deps.logger?.log(`[dsh-codegraph] HEAD 变化后的自动维护放弃：${canonicalRoot} 在取得维护窗口后已不允许执行、处于清理中或目录已不存在`)
          return
        }
        stage = 'status'
        const status = await deps.runStatus(canonicalRoot)
        const reasons = staleReasonsFromStatus(status)
        if (reasons.length > 0) {
          deps.logger?.log(`[dsh-codegraph] HEAD 变化触发自动重建：${canonicalRoot} — ${reasons.join('；')}`)
          stage = 'index'
          await deps.runIndex(canonicalRoot)
          deps.logger?.log(`[dsh-codegraph] HEAD 变化后的自动重建完成：${canonicalRoot}`)
          return
        }
        const pending = pendingChangeCount(status)
        if (pending > 0) {
          deps.logger?.log(`[dsh-codegraph] HEAD 变化触发增量同步：${canonicalRoot}（待处理改动 ${pending}）`)
          stage = 'sync'
          await deps.runSync(canonicalRoot)
          deps.logger?.log(`[dsh-codegraph] HEAD 变化后的自动同步完成：${canonicalRoot}`)
        }
      })
    } catch (error) {
      const { message, stderrTail } = describeFailure(stage, canonicalRoot, error)
      recordFailure(canonicalRoot, stage, canonicalRoot, message, stderrTail, { cooldown: false })
      deps.logger?.warn(`[dsh-codegraph] ${message}`)
      throw new Error(message)
    }
  }

  async function handleHeadChange(root: string): Promise<void> {
    if (!autoIndex) return
    const canonicalRoot = canonicalPath(root)
    const key = 'head:' + canonicalRoot
    const existing = inFlight.get(key)
    if (existing !== undefined) {
      // single-flight 期间再次变化：合并成一个 dirty 标记，当前一轮结束后自动补跑一次。
      headDirty.add(canonicalRoot)
      return existing
    }
    if (activeCooldown(canonicalRoot) !== undefined) {
      deps.logger?.log(`[dsh-codegraph] HEAD 变化后的自动维护跳过：${canonicalRoot} 处于失败冷却中（可用 /index 清冷却）`)
      return
    }
    const operation = (async (): Promise<void> => {
      await Promise.resolve()
      for (;;) {
        await runHeadCycle(canonicalRoot)
        if (!autoIndex || !headDirty.has(canonicalRoot)) return
        headDirty.delete(canonicalRoot)
      }
    })()
    inFlight.set(key, operation)
    try {
      await operation
    } finally {
      if (inFlight.get(key) === operation) {
        inFlight.delete(key)
        // 失败/forget 后不留下无人消费的 dirty；下一次真实 HEAD 事件会重新触发。
        headDirty.delete(canonicalRoot)
      }
    }
  }

  return {
    autoIndex,
    ensureReady,
    clearCooldown,
    forget,
    handleHeadChange,
    state,
    states,
  }
}
