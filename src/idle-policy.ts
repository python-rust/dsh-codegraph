/**
 * 空闲回收策略：配置下限与「是否该回收」的纯判定。
 *
 * 为什么不再按「最后一次用 codegraph 工具」计时：长会话可能连续工作几个小时，
 * 中间只在一开始用了 codegraph；按工具使用计时会在工作途中把挂载误回收。现在只看
 * 宿主公开的 agent 生命周期：`running` 表示仍在工作，不回收；进入 `idle` 后才开始
 * 计时。停止工作超过阈值（有了工作态检测后可以降到 5 分钟）才释放，下一次唤醒再挂回。
 */

/** 空闲回收的最小分钟数；0 仍然表示关闭回收。 */
export const IDLE_RECYCLE_MIN_MINUTES = 5

/** 空闲回收的结果：是否实际回收，以及工具是否以惰性代理保留。 */
export interface IdleReclaimResult {
  reclaimed: boolean
  /** true = per-workspace 工具代理保留；false = 工具已随 detach 注销（per-agent 等）。 */
  toolsRetained: boolean
}

/** 空闲回收日志的结果后缀；按实际回收路径区分，避免 per-agent 注销工具却写“代理保留”。 */
export function idleReclaimDetail(result: IdleReclaimResult): string {
  if (!result.reclaimed) return ''
  return result.toolsRetained ? '工具代理保留' : '工具已注销'
}

/** 未配置时的默认分钟数。 */
export const IDLE_RECYCLE_DEFAULT_MINUTES = 60

/** 0 = 关闭；其余向下取整并夹到最小值；非法或未配置回落默认。 */
export function effectiveIdleRecycleMinutes(value: unknown): number {
  if (value === 0) return 0
  const parsed = typeof value === 'number' && Number.isFinite(value)
    ? Math.floor(value)
    : IDLE_RECYCLE_DEFAULT_MINUTES
  return Math.max(IDLE_RECYCLE_MIN_MINUTES, parsed)
}

/** dsh-agent 的 AgentStatus 只有 idle / running；只有 running 算「正在工作」。 */
export function isAgentWorking(agent: unknown): boolean {
  return (agent as { status?: unknown } | null | undefined)?.status === 'running'
}

export type IdleScanDecision =
  | { kind: 'working'; idleSince: undefined }
  | { kind: 'started'; idleSince: number }
  | { kind: 'waiting'; idleSince: number }
  | { kind: 'reclaim'; idleSince: number }

/**
 * 扫描一个已挂载的 agent，决定是否回收它的挂载。
 *
 * - working：清掉空闲起点（刚忙完要等下一次 idle 才重新计时）；
 * - 第一次看到空闲：记下 now，不回收；
 * - 空闲未到阈值：继续等；
 * - 达到阈值：回收。
 *
 * 调用方自己会跳过 0（关闭）；这里对非正阈值再保险一次，不会误回收。
 */
export function scanIdleAgent(input: {
  working: boolean
  idleSince: number | undefined
  now: number
  thresholdMinutes: number
}): IdleScanDecision {
  if (input.working) return { kind: 'working', idleSince: undefined }
  const since = input.idleSince ?? input.now
  if (input.idleSince === undefined) return { kind: 'started', idleSince: since }
  const thresholdMs = input.thresholdMinutes * 60_000
  if (thresholdMs > 0 && input.now - since >= thresholdMs) {
    return { kind: 'reclaim', idleSince: since }
  }
  return { kind: 'waiting', idleSince: since }
}
