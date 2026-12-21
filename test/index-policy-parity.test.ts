import { describe, expect, it } from 'vitest'
import { assessIndexStatus } from '../src/index-policy.js'
import { syncDecision } from '../client-src/pure.js'

/*
 * 跨层索引判定契约：宿主自动维护（assessIndexStatus）与浏览器半体（syncDecision）
 * 必须给出同一个 decision，判定顺序也一致。任何一行变红都说明两处口径漂了，
 * 不允许通过放宽预期抹平分歧。
 */

const ZERO_PENDING = { added: 0, modified: 0, removed: 0 }

const COMPLETE = {
  initialized: true,
  projectPath: '/repo',
  version: '1.6.7',
  pendingChanges: ZERO_PENDING,
  index: {
    builtWithVersion: '1.6.7',
    builtWithExtractionVersion: 25,
    currentExtractionVersion: 25,
    reindexRecommended: false,
    state: 'complete',
  },
}

type Decision = ReturnType<typeof assessIndexStatus>['decision']

const PARITY_TABLE: Array<{ name: string; status: unknown; expected: Decision }> = [
  {
    name: 'initialized:false 优先于 boundary/busy/rebuild → unindexed',
    status: { ...COMPLETE, initialized: false, worktreeMismatch: true, rebuildInProgress: true, reindexRecommended: true },
    expected: 'unindexed',
  },
  {
    name: 'initialized 缺失 → unknown',
    status: { projectPath: '/repo', pendingChanges: ZERO_PENDING },
    expected: 'unknown',
  },
  {
    name: 'complete 且 pendingChanges 显式全 0 → current',
    status: COMPLETE,
    expected: 'current',
  },
  {
    name: '旧 CLI 无 index.state、pendingChanges 全 0 → current',
    status: { initialized: true, projectPath: '/repo', pendingChanges: ZERO_PENDING },
    expected: 'current',
  },
  {
    name: '旧 CLI 顶层 state:failed → incomplete',
    status: { initialized: true, projectPath: '/repo', pendingChanges: ZERO_PENDING, state: 'failed' },
    expected: 'incomplete',
  },
  {
    name: 'partial 且有改动 → incomplete（不自动 sync）',
    status: { ...COMPLETE, pendingChanges: { added: 2, modified: 0, removed: 0 }, index: { ...COMPLETE.index, state: 'partial' } },
    expected: 'incomplete',
  },
  {
    name: 'failed → incomplete',
    status: { ...COMPLETE, index: { ...COMPLETE.index, state: 'failed' } },
    expected: 'incomplete',
  },
  {
    name: 'index.state=indexing（rebuildInProgress=false）→ busy',
    status: { ...COMPLETE, rebuildInProgress: false, pendingChanges: { added: 1, modified: 0, removed: 0 }, index: { ...COMPLETE.index, state: 'indexing' } },
    expected: 'busy',
  },
  {
    name: 'rebuildInProgress:true 优先于 rebuild/sync → busy',
    status: { ...COMPLETE, rebuildInProgress: true, reindexRecommended: true, pendingChanges: { added: 1, modified: 0, removed: 0 } },
    expected: 'busy',
  },
  {
    name: 'reindexRecommended（顶层）→ rebuild',
    status: { ...COMPLETE, reindexRecommended: true },
    expected: 'rebuild',
  },
  {
    name: 'reindexRecommended（index.*）优先于 partial → rebuild',
    status: { ...COMPLETE, index: { ...COMPLETE.index, state: 'partial', reindexRecommended: true } },
    expected: 'rebuild',
  },
  {
    name: 'worktreeMismatch:true 优先于 rebuild/sync → boundary',
    status: { ...COMPLETE, worktreeMismatch: true, reindexRecommended: true, pendingChanges: { added: 1, modified: 0, removed: 0 } },
    expected: 'boundary',
  },
  {
    name: 'worktreeMismatch 对象（index.*）→ boundary',
    status: { ...COMPLETE, index: { ...COMPLETE.index, reindexRecommended: true, worktreeMismatch: { worktreeRoot: '/wt', indexRoot: '/main' } } },
    expected: 'boundary',
  },
  {
    name: 'worktreeMismatch:null → 不误判',
    status: { ...COMPLETE, worktreeMismatch: null },
    expected: 'current',
  },
  {
    name: '提取器版本落后（index.* 24<25）→ rebuild',
    status: { ...COMPLETE, index: { ...COMPLETE.index, builtWithExtractionVersion: 24, currentExtractionVersion: 25 } },
    expected: 'rebuild',
  },
  {
    name: '提取器版本落后（顶层字段）→ rebuild',
    status: { initialized: true, projectPath: '/repo', pendingChanges: ZERO_PENDING, builtWithExtractionVersion: 24, currentExtractionVersion: 25 },
    expected: 'rebuild',
  },
  {
    name: '仅 CLI 版本变化（version/builtWithVersion 不同）→ current',
    status: { ...COMPLETE, version: '2.0.0', index: { ...COMPLETE.index, builtWithVersion: '1.0.0' } },
    expected: 'current',
  },
  {
    name: '仅待删除改动（removed>0）→ sync',
    status: { ...COMPLETE, pendingChanges: { added: 0, modified: 0, removed: 2 } },
    expected: 'sync',
  },
  {
    name: 'pendingRefs（index.*）→ sync',
    status: { ...COMPLETE, index: { ...COMPLETE.index, pendingRefs: 1 } },
    expected: 'sync',
  },
  {
    name: 'filesNeedingReindex（顶层）→ sync',
    status: { ...COMPLETE, filesNeedingReindex: 2 },
    expected: 'sync',
  },
  {
    name: 'pendingChanges 缺失 → unknown',
    status: { initialized: true, projectPath: '/repo' },
    expected: 'unknown',
  },
  {
    name: 'pendingChanges 缺键 → unknown',
    status: { ...COMPLETE, pendingChanges: { added: 0, modified: 0 } },
    expected: 'unknown',
  },
  {
    name: 'pendingChanges 非数值 → unknown',
    status: { ...COMPLETE, pendingChanges: { added: '0', modified: 0, removed: 0 } },
    expected: 'unknown',
  },
  {
    name: 'pendingChanges 负值/NaN → unknown',
    status: { ...COMPLETE, pendingChanges: { added: -1, modified: Number.NaN, removed: 0 } },
    expected: 'unknown',
  },
  {
    name: 'pendingChanges:null → unknown',
    status: { ...COMPLETE, pendingChanges: null },
    expected: 'unknown',
  },
  {
    name: 'index 非对象但 pendingChanges 全 0 → current',
    status: { ...COMPLETE, index: 'broken' },
    expected: 'current',
  },
  {
    name: 'status:null → unknown',
    status: null,
    expected: 'unknown',
  },
  {
    name: 'status:数组 → unknown',
    status: [],
    expected: 'unknown',
  },
  {
    name: 'status:字符串 → unknown',
    status: 'oops',
    expected: 'unknown',
  },
]

describe('索引判定跨层契约：宿主 assessIndexStatus 与客户端 syncDecision 同口径', () => {
  for (const { name, status, expected } of PARITY_TABLE) {
    it(name, () => {
      expect(assessIndexStatus(status).decision).toBe(expected)
      expect(syncDecision(status)).toBe(expected)
    })
  }
})
