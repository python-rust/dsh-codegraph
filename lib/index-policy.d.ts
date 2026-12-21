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
export declare const DEFAULT_STATUS_CACHE_TTL_MS = 20000;
/** 成功校验缓存默认上限，超过按 LRU 淘汰。 */
export declare const DEFAULT_STATUS_CACHE_MAX_ENTRIES = 128;
export type IndexStatusDecision = 'unindexed' | 'unknown' | 'busy' | 'boundary' | 'rebuild' | 'sync' | 'incomplete' | 'current';
export interface IndexStatusAssessment {
    decision: IndexStatusDecision;
    reasons: string[];
    pendingChanges: number;
    pendingRepairs: number;
    busy: boolean;
    indexState?: string;
    initialized?: boolean;
}
/** worktreeMismatch：兼容 boolean 与 CLI 1.6.7 的 `{worktreeRoot,indexRoot}` 对象（null 不算）。 */
export declare function worktreeMismatchSignal(value: unknown): boolean;
/** CLI 报告索引与当前 worktree 不匹配（顶层或 index.* 均可）。 */
export declare function worktreeMismatchFromStatus(status: unknown): boolean;
/**
 * 需要自动全量重建的原因（仅 CLI 推荐重建 / 提取器版本落后）。
 *
 * 为什么不含 CLI 版本差：实测 sync 清不掉提取器过期信号，只有全量 index 能清；而单纯
 * 软件版本变化并不说明提取器或索引内容过期，升级 CLI 不应自动重建用户索引。
 * worktreeMismatch 也不再混进这里——它必须作为边界错误拒绝而不是被重建掩盖。
 */
export declare function staleReasonsFromStatus(status: unknown): string[];
/** `status.pendingChanges`（`{added,modified,removed}`）的总数；畸形输入按 0 处理。 */
export declare function pendingChangeCount(status: unknown): number;
/** pendingChanges 是否明确给出了三个合法的非负计数（只有明确为 0 才算「已确认干净」）。 */
export declare function pendingChangesKnownClean(status: unknown): boolean;
/** 需要增量 sync 才能修复的中断引用/缺符号文件数量（packed 成一个总数）。 */
export declare function pendingRepairCount(status: unknown): number;
/** index.state：'complete' | 'partial' | 'indexing' | 'failed' | null。 */
export declare function indexStateOfStatus(status: unknown): string | undefined;
/** 统一评估 status：宿主自动维护、HEAD 预检与测试共用同一口径。 */
export declare function assessIndexStatus(status: unknown): IndexStatusAssessment;
/** HEAD 变化后是否值得进入维护窗口：只有明确的 rebuild/sync 需求才开窗。 */
export declare function headWindowNeeded(assessment: IndexStatusAssessment): boolean;
/** ensureReady 属性能否写入成功校验缓存：只缓存已确认安全且无待修复的状态。 */
export declare function cacheableAssessment(assessment: IndexStatusAssessment): boolean;
