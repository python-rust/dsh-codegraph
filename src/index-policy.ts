/**
 * 索引健康策略（阶段 3）：只读解析 `codegraph status --json` 的字段并给出统一决策。
 *
 * 这里是宿主侧自动维护与客户端展示口径的唯一来源，纯函数、不触碰文件系统或进程：
 *   - 自动全量重建只看 CLI 的 `reindexRecommended` 与提取器版本落后；CLI 软件版本
 *     字符串不同不再触发重建（仍可由界面展示），自动重建绝不带 `--force`；
 *   - `worktreeMismatch` 是边界错误（由 project-resolution 的 assertStatusRoot 拒绝），
 *     不是重建理由；
 *   - 中断引用解析（`pendingRefs`）与缺少符号的文件（`filesNeedingReindex`）由
 *     `sync` 修复；普通 `pendingChanges` 同样走增量 sync；
 *   - `rebuildInProgress` / `indexing`（busy）与无推荐重建的 `partial`/`failed`
 *     （incomplete）保守处理：不自动写盘，也不写入成功校验缓存。
 */

/** 成功校验缓存默认 TTL：落在 15–30s 区间，只用于热路径跳过只读 status。 */
export const DEFAULT_STATUS_CACHE_TTL_MS = 20_000
/** 成功校验缓存默认上限，超过按 LRU 淘汰。 */
export const DEFAULT_STATUS_CACHE_MAX_ENTRIES = 128

export type IndexStatusDecision =
  | 'unindexed'
  | 'unknown'
  | 'busy'
  | 'boundary'
  | 'rebuild'
  | 'sync'
  | 'incomplete'
  | 'current'

export interface IndexStatusAssessment {
  decision: IndexStatusDecision
  reasons: string[]
  pendingChanges: number
  pendingRepairs: number
  busy: boolean
  indexState?: string
  initialized?: boolean
}

function recordOf(status: unknown): Record<string, unknown> | undefined {
  return status !== null && typeof status === 'object' && !Array.isArray(status)
    ? status as Record<string, unknown>
    : undefined
}

function indexMetaOf(record: Record<string, unknown>): Record<string, unknown> {
  return record.index !== null && typeof record.index === 'object' && !Array.isArray(record.index)
    ? record.index as Record<string, unknown>
    : {}
}

/** worktreeMismatch：兼容 boolean 与 CLI 1.6.7 的 `{worktreeRoot,indexRoot}` 对象（null 不算）。 */
export function worktreeMismatchSignal(value: unknown): boolean {
  if (value === true) return true
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** CLI 报告索引与当前 worktree 不匹配（顶层或 index.* 均可）。 */
export function worktreeMismatchFromStatus(status: unknown): boolean {
  const record = recordOf(status)
  if (record === undefined) return false
  const meta = indexMetaOf(record)
  return worktreeMismatchSignal(record.worktreeMismatch) || worktreeMismatchSignal(meta.worktreeMismatch)
}

/**
 * 需要自动全量重建的原因（仅 CLI 推荐重建 / 提取器版本落后）。
 *
 * 为什么不含 CLI 版本差：实测 sync 清不掉提取器过期信号，只有全量 index 能清；而单纯
 * 软件版本变化并不说明提取器或索引内容过期，升级 CLI 不应自动重建用户索引。
 * worktreeMismatch 也不再混进这里——它必须作为边界错误拒绝而不是被重建掩盖。
 */
export function staleReasonsFromStatus(status: unknown): string[] {
  const record = recordOf(status)
  if (record === undefined) return []
  const meta = indexMetaOf(record)
  const reasons: string[] = []
  if (record.reindexRecommended === true || meta.reindexRecommended === true) {
    reasons.push('CLI 建议重建索引（reindexRecommended）')
  }
  const builtExtraction = meta.builtWithExtractionVersion ?? record.builtWithExtractionVersion
  const currentExtraction = meta.currentExtractionVersion ?? record.currentExtractionVersion
  if (typeof builtExtraction === 'number' && typeof currentExtraction === 'number'
    && builtExtraction < currentExtraction) {
    reasons.push(`索引的提取器版本 ${builtExtraction} 已落后于当前的 ${currentExtraction}`)
  }
  return reasons
}

function pendingCountsOf(status: unknown): Record<string, unknown> | undefined {
  const record = recordOf(status)
  if (record === undefined) return undefined
  const meta = indexMetaOf(record)
  const raw = record.pendingChanges ?? meta.pendingChanges
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  return raw as Record<string, unknown>
}

/** `status.pendingChanges`（`{added,modified,removed}`）的总数；畸形输入按 0 处理。 */
export function pendingChangeCount(status: unknown): number {
  const pending = pendingCountsOf(status)
  if (pending === undefined) return 0
  let total = 0
  for (const key of ['added', 'modified', 'removed'] as const) {
    const value = pending[key]
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) total += value
  }
  return total
}

/** pendingChanges 是否明确给出了三个合法的非负计数（只有明确为 0 才算「已确认干净」）。 */
export function pendingChangesKnownClean(status: unknown): boolean {
  const pending = pendingCountsOf(status)
  if (pending === undefined) return false
  for (const key of ['added', 'modified', 'removed'] as const) {
    const value = pending[key]
    if (typeof value !== 'number' || !Number.isFinite(value) || value !== 0) return false
  }
  return true
}

function repairCount(status: unknown, key: 'pendingRefs' | 'filesNeedingReindex'): number {
  const record = recordOf(status)
  if (record === undefined) return 0
  const meta = indexMetaOf(record)
  const value = meta[key] ?? record[key]
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/** 需要增量 sync 才能修复的中断引用/缺符号文件数量（packed 成一个总数）。 */
export function pendingRepairCount(status: unknown): number {
  return repairCount(status, 'pendingRefs') + repairCount(status, 'filesNeedingReindex')
}

/** index.state：'complete' | 'partial' | 'indexing' | 'failed' | null。 */
export function indexStateOfStatus(status: unknown): string | undefined {
  const record = recordOf(status)
  if (record === undefined) return undefined
  const value = indexMetaOf(record).state ?? record.state
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** 统一评估 status：宿主自动维护、HEAD 预检与测试共用同一口径。 */
export function assessIndexStatus(status: unknown): IndexStatusAssessment {
  const record = recordOf(status)
  if (record === undefined) {
    return { decision: 'unknown', reasons: [], pendingChanges: 0, pendingRepairs: 0, busy: false }
  }
  const initialized = typeof record.initialized === 'boolean' ? record.initialized : undefined
  const indexState = indexStateOfStatus(status)
  const base = {
    reasons: [] as string[],
    pendingChanges: pendingChangeCount(status),
    pendingRepairs: pendingRepairCount(status),
    busy: false,
    ...(indexState === undefined ? {} : { indexState }),
    ...(initialized === undefined ? {} : { initialized }),
  }
  if (initialized === false) return { ...base, decision: 'unindexed' }
  if (initialized !== true) return { ...base, decision: 'unknown' }
  if (worktreeMismatchFromStatus(status)) return { ...base, decision: 'boundary' }
  const busy = record.rebuildInProgress === true || indexState === 'indexing'
  if (busy) return { ...base, decision: 'busy', busy: true }
  const reasons = staleReasonsFromStatus(status)
  if (reasons.length > 0) return { ...base, decision: 'rebuild', reasons }
  if (indexState === 'partial' || indexState === 'failed') return { ...base, decision: 'incomplete' }
  if (base.pendingChanges > 0 || base.pendingRepairs > 0) return { ...base, decision: 'sync' }
  if (pendingChangesKnownClean(status)) return { ...base, decision: 'current' }
  return { ...base, decision: 'unknown' }
}

/** HEAD 变化后是否值得进入维护窗口：只有明确的 rebuild/sync 需求才开窗。 */
export function headWindowNeeded(assessment: IndexStatusAssessment): boolean {
  return assessment.decision === 'rebuild' || assessment.decision === 'sync'
}

/** ensureReady 属性能否写入成功校验缓存：只缓存已确认安全且无待修复的状态。 */
export function cacheableAssessment(assessment: IndexStatusAssessment): boolean {
  if (assessment.decision === 'current') return true
  // 有待处理改动但没有自动写入需求时，索引本身仍是合法已校验状态；缓存只用于跳过只读 status。
  return assessment.decision === 'sync'
}
