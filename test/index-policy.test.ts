import { describe, expect, it } from 'vitest'
import {
  DEFAULT_STATUS_CACHE_MAX_ENTRIES,
  DEFAULT_STATUS_CACHE_TTL_MS,
  assessIndexStatus,
  cacheableAssessment,
  headWindowNeeded,
  indexStateOfStatus,
  pendingChangeCount,
  pendingRepairCount,
  staleReasonsFromStatus,
  worktreeMismatchFromStatus,
  worktreeMismatchSignal,
} from '../src/index-policy.js'

const FRESH = {
  initialized: true,
  projectPath: '/repo',
  version: '1.6.7',
  pendingChanges: { added: 0, modified: 0, removed: 0 },
  index: {
    builtWithVersion: '1.6.7',
    builtWithExtractionVersion: 25,
    currentExtractionVersion: 25,
    reindexRecommended: false,
    state: 'complete',
  },
}

describe('index-policy：过期/边界判据', () => {
  it('默认缓存 TTL 在 15–30s 区间且限额为正', () => {
    expect(DEFAULT_STATUS_CACHE_TTL_MS).toBeGreaterThanOrEqual(15_000)
    expect(DEFAULT_STATUS_CACHE_TTL_MS).toBeLessThanOrEqual(30_000)
    expect(DEFAULT_STATUS_CACHE_MAX_ENTRIES).toBeGreaterThan(0)
  })

  it('staleReasonsFromStatus 只认 reindexRecommended 与提取器版本落后', () => {
    expect(staleReasonsFromStatus(FRESH)).toEqual([])
    expect(staleReasonsFromStatus({ ...FRESH, reindexRecommended: true }))
      .toEqual(['CLI 建议重建索引（reindexRecommended）'])
    expect(staleReasonsFromStatus({ ...FRESH, index: { ...FRESH.index, reindexRecommended: true } }))
      .toEqual(['CLI 建议重建索引（reindexRecommended）'])
    expect(staleReasonsFromStatus({
      ...FRESH,
      index: { ...FRESH.index, builtWithExtractionVersion: 24, currentExtractionVersion: 25 },
    })).toEqual(['索引的提取器版本 24 已落后于当前的 25'])

    // CLI 软件版本不同不再触发重建
    expect(staleReasonsFromStatus({
      ...FRESH,
      version: '1.9.0',
      index: { ...FRESH.index, builtWithVersion: '1.6.0' },
    })).toEqual([])
    // worktreeMismatch 是边界错误，不是重建理由
    expect(staleReasonsFromStatus({ ...FRESH, worktreeMismatch: true })).toEqual([])
    expect(staleReasonsFromStatus({
      ...FRESH,
      worktreeMismatch: { worktreeRoot: '/wt', indexRoot: '/main' },
    })).toEqual([])
    expect(staleReasonsFromStatus({
      ...FRESH,
      index: { ...FRESH.index, worktreeMismatch: { worktreeRoot: '/wt', indexRoot: '/main' } },
    })).toEqual([])
    for (const bad of [null, undefined, 'oops', 42, [], { index: 'not-an-object' }]) {
      expect(staleReasonsFromStatus(bad)).toEqual([])
    }
  })

  it('worktreeMismatch 识别对象/boolean/null/字符串/数组与 index.* 嵌套', () => {
    const mismatch = { worktreeRoot: '/wt', indexRoot: '/main' }
    expect(worktreeMismatchFromStatus({ ...FRESH, worktreeMismatch: true })).toBe(true)
    expect(worktreeMismatchFromStatus({ ...FRESH, worktreeMismatch: mismatch })).toBe(true)
    expect(worktreeMismatchFromStatus({ ...FRESH, index: { ...FRESH.index, worktreeMismatch: mismatch } })).toBe(true)
    expect(worktreeMismatchFromStatus({ ...FRESH, worktreeMismatch: null })).toBe(false)
    expect(worktreeMismatchFromStatus({ ...FRESH, worktreeMismatch: false })).toBe(false)
    expect(worktreeMismatchFromStatus({ ...FRESH, worktreeMismatch: 'true' })).toBe(false)
    expect(worktreeMismatchFromStatus({ ...FRESH, worktreeMismatch: [1] })).toBe(false)
    expect(worktreeMismatchFromStatus(null)).toBe(false)
    expect(worktreeMismatchSignal(mismatch)).toBe(true)
    expect(worktreeMismatchSignal(false)).toBe(false)
  })

  it('pendingChangeCount / pendingRepairCount 汇总并容忍畸形输入', () => {
    expect(pendingChangeCount({ pendingChanges: { added: 1, modified: 2, removed: 3 } })).toBe(6)
    expect(pendingChangeCount({ index: { pendingChanges: { added: 2, modified: 0, removed: 1 } } })).toBe(3)
    expect(pendingChangeCount({ pendingChanges: null })).toBe(0)
    expect(pendingChangeCount({ pendingChanges: { added: '1', modified: Number.NaN, removed: -2 } })).toBe(0)
    expect(pendingChangeCount(undefined)).toBe(0)

    expect(pendingRepairCount({ ...FRESH, index: { ...FRESH.index, pendingRefs: 2, filesNeedingReindex: 3 } })).toBe(5)
    expect(pendingRepairCount({ pendingRefs: 1 })).toBe(1)
    expect(pendingRepairCount({ index: { pendingRefs: 0, filesNeedingReindex: 0 } })).toBe(0)
    expect(pendingRepairCount({ index: { pendingRefs: -1, filesNeedingReindex: 'x' } })).toBe(0)
    expect(pendingRepairCount(null)).toBe(0)
  })

  it('indexStateOfStatus 读取 index.state 或顶层 state，缺省/空串为 undefined', () => {
    expect(indexStateOfStatus({ ...FRESH, index: { ...FRESH.index, state: 'partial' } })).toBe('partial')
    expect(indexStateOfStatus({ state: 'failed' })).toBe('failed')
    expect(indexStateOfStatus({ ...FRESH, index: { ...FRESH.index, state: null } })).toBeUndefined()
    expect(indexStateOfStatus({ index: { state: '' } })).toBeUndefined()
    expect(indexStateOfStatus(null)).toBeUndefined()
  })
})

describe('index-policy：assessIndexStatus 统一决策', () => {
  it('未初始化/未知/畸形输入', () => {
    expect(assessIndexStatus(null).decision).toBe('unknown')
    expect(assessIndexStatus({ initialized: false }).decision).toBe('unindexed')
    expect(assessIndexStatus({ projectPath: '/repo' }).decision).toBe('unknown')
  })

  it('worktreeMismatch 优先判定为 boundary，即使 CLI 同时建议重建', () => {
    const result = assessIndexStatus({
      ...FRESH,
      reindexRecommended: true,
      worktreeMismatch: { worktreeRoot: '/wt', indexRoot: '/main' },
    })
    expect(result.decision).toBe('boundary')
    expect(result.reasons).toEqual([])
    expect(headWindowNeeded(result)).toBe(false)
    expect(cacheableAssessment(result)).toBe(false)
  })

  it('busy：rebuildInProgress 或 index.state=indexing，优先于重建与同步', () => {
    for (const status of [
      { ...FRESH, rebuildInProgress: true },
      { ...FRESH, reindexRecommended: true, rebuildInProgress: true },
      { ...FRESH, index: { ...FRESH.index, state: 'indexing', reindexRecommended: true } },
      { ...FRESH, rebuildInProgress: false, index: { ...FRESH.index, state: 'indexing' } },
    ]) {
      const result = assessIndexStatus(status)
      expect(result.decision).toBe('busy')
      expect(result.busy).toBe(true)
      expect(headWindowNeeded(result)).toBe(false)
      expect(cacheableAssessment(result)).toBe(false)
    }
  })

  it('rebuild 只由 reindexRecommended 或提取器版本落后触发', () => {
    expect(assessIndexStatus({ ...FRESH, reindexRecommended: true }).decision).toBe('rebuild')
    expect(assessIndexStatus({
      ...FRESH,
      index: { ...FRESH.index, builtWithExtractionVersion: 24, currentExtractionVersion: 25 },
    }).decision).toBe('rebuild')
    // 仅软件版本不同 / 仅 worktreeMismatch / state 非 complete 都不算 rebuild
    expect(assessIndexStatus({
      ...FRESH,
      version: '2.0.0',
      index: { ...FRESH.index, builtWithVersion: '1.0.0' },
    }).decision).toBe('current')
    expect(assessIndexStatus({ ...FRESH, index: { ...FRESH.index, state: 'partial' } }).decision).toBe('incomplete')
    expect(assessIndexStatus({ ...FRESH, index: { ...FRESH.index, state: 'failed' } }).decision).toBe('incomplete')
  })

  it('partial/failed 保守为 incomplete；带 CLI 重建建议时才是 rebuild', () => {
    const partialPending = {
      ...FRESH,
      pendingChanges: { added: 2, modified: 0, removed: 0 },
      index: { ...FRESH.index, state: 'partial' },
    }
    expect(assessIndexStatus(partialPending).decision).toBe('incomplete')
    const partialStale = {
      ...FRESH,
      index: { ...FRESH.index, state: 'partial', reindexRecommended: true },
    }
    expect(assessIndexStatus(partialStale).decision).toBe('rebuild')
  })

  it('sync：pendingChanges 或 pendingRefs/filesNeedingReindex 任一需要修复', () => {
    for (const status of [
      { ...FRESH, pendingChanges: { added: 1, modified: 0, removed: 0 } },
      { ...FRESH, index: { ...FRESH.index, pendingRefs: 1 } },
      { ...FRESH, index: { ...FRESH.index, filesNeedingReindex: 1 } },
      { ...FRESH, pendingChanges: { added: 0, modified: 0, removed: 0 }, index: { ...FRESH.index, pendingRefs: 2, filesNeedingReindex: 1 } },
    ]) {
      const result = assessIndexStatus(status)
      expect(result.decision).toBe('sync')
      expect(result.pendingRepairs + result.pendingChanges).toBeGreaterThan(0)
      expect(headWindowNeeded(result)).toBe(true)
      expect(cacheableAssessment(result)).toBe(true)
    }
  })

  it('current 需要 pendingChanges 三个键显式为 0；缺失/畸形为 unknown', () => {
    const current = assessIndexStatus(FRESH)
    expect(current.decision).toBe('current')
    expect(headWindowNeeded(current)).toBe(false)
    expect(cacheableAssessment(current)).toBe(true)
    // 旧 CLI 没有 state 字段但 pendingChanges 明确为 0：仍视为 current
    expect(assessIndexStatus({
      initialized: true,
      projectPath: '/repo',
      pendingChanges: { added: 0, modified: 0, removed: 0 },
    }).decision).toBe('current')
    expect(assessIndexStatus({ ...FRESH, pendingChanges: undefined }).decision).toBe('unknown')
    expect(assessIndexStatus({ ...FRESH, pendingChanges: { added: 0, modified: 0 } }).decision).toBe('unknown')
    expect(assessIndexStatus({ ...FRESH, pendingChanges: { added: '0', modified: 0, removed: 0 } }).decision).toBe('unknown')
    expect(assessIndexStatus({ ...FRESH, pendingChanges: { added: -1, modified: 0, removed: 0 } }).decision).toBe('unknown')
  })
})
