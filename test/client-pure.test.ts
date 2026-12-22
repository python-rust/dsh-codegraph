import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import {
  REL_LIMIT,
  adoptionText,
  bridgeStatusView,
  buildFunctionTree,
  buildQuery,
  featureRuleOf,
  filterTrashEntries,
  fmtBytes,
  fmtNum,
  fmtTime,
  indexStateNotice,
  indexStatusNotice,
  mergeSummaryListState,
  moduleAnchorOf,
  moduleKindEvidence,
  moduleKindOf,
  pendingFiles,
  positiveIntText,
  preferredProjectPath,
  queryOutputEmpty,
  seenAgoText,
  shortPath,
  sideKindOf,
  staleReasons,
  syncDecision,
  syncProjects,
  truncationNote,
  worktreeBoundaryIssue,
  worktreeMismatchFromStatus,
  worktreeUnindexedIssue,
} from '../client-src/pure.js'

describe('CodeGraph 项目选择和按需同步', () => {
  const pending = { initialized: true, index: { state: 'complete' }, pendingChanges: { added: 0, modified: 0, removed: 2 } }
  const current = { ...pending, pendingChanges: { added: 0, modified: 0, removed: 0 } }

  it('子目录自动归并后选中最近的独立根，不选隐藏或同名前缀的项目', () => {
    const projects = ['/app', '/app/ab', '/app/a'].map((path) => ({ path, indexed: true }))
    expect(preferredProjectPath(projects, '/app', '/app/a/src')).toBe('/app/a')
    expect(preferredProjectPath(projects, '/app/abc', '')).toBe('/app')
    const hidden = projects.map((item) => ({ ...item, hidden: true }))
    expect(preferredProjectPath(hidden, '/app', '')).toBe('')
    expect(preferredProjectPath([...hidden, { path: '/b', indexed: false }], '/app', '')).toBe('/b')
    // 目录已不存在的项（missing）也不能被自动选中；即使它是唯一的已索引项。
    expect(preferredProjectPath([
      { path: '/gone', indexed: true, missing: true },
      { path: '/ok', indexed: false },
    ], '/gone', '')).toBe('/ok')
    expect(preferredProjectPath([{ path: '/gone', indexed: true, missing: true }], '/gone', '')).toBe('')
  })

  it('索引决策与宿主 index-policy 对齐：只删除文件也要 sync，busy/partial/boundary 保守处理', () => {
    expect(pendingFiles(pending)).toBe(2)
    expect(syncDecision(pending)).toBe('sync')
    expect(syncDecision({ initialized: true, index: { pendingChanges: { added: 1 } } })).toBe('sync')
    expect(syncDecision(current)).toBe('current')
    expect(syncDecision({ ...current, index: { pendingRefs: 1 } })).toBe('sync')
    expect(syncDecision({ ...current, index: { filesNeedingReindex: 1 } })).toBe('sync')
    expect(syncDecision({ ...current, pendingRefs: 1 })).toBe('sync')
    expect(syncDecision({ ...current, filesNeedingReindex: 2 })).toBe('sync')
    // indexing 一律先按 busy：即使 writer lock 已消失（上次运行被中断）也不当可写
    expect(syncDecision({ ...pending, index: { state: 'indexing' }, rebuildInProgress: false })).toBe('busy')
    expect(syncDecision({ ...pending, initialized: false })).toBe('unindexed')
    expect(syncDecision({ ...pending, rebuildInProgress: true })).toBe('busy')
    expect(syncDecision({ ...pending, index: { state: 'indexing' } })).toBe('busy')
    // partial / failed 保守为 incomplete：不自动重建、不自动 sync
    expect(syncDecision({ ...pending, index: { state: 'partial' } })).toBe('incomplete')
    expect(syncDecision({ ...pending, index: { state: 'failed' } })).toBe('incomplete')
    // worktreeMismatch 是边界问题（且优先于 busy/rebuild）
    expect(syncDecision({ ...pending, worktreeMismatch: { indexRoot: '/parent' } })).toBe('boundary')
    expect(syncDecision({ ...pending, rebuildInProgress: true, worktreeMismatch: true })).toBe('boundary')
    // 只有 reindexRecommended / 提取器版本落后才走重建
    expect(syncDecision({ ...pending, index: { reindexRecommended: true } })).toBe('rebuild')
    expect(syncDecision({
      ...current,
      index: { builtWithExtractionVersion: 20, currentExtractionVersion: 21 },
    })).toBe('rebuild')
    // CLI 软件版本差不再触发重建
    expect(syncDecision({ ...current, version: '1.6.7', builtWithVersion: '1.2.0' })).toBe('current')
    expect(syncDecision({
      ...current,
      version: '1.6.7',
      index: { builtWithVersion: '1.2.0', builtWithExtractionVersion: 21, currentExtractionVersion: 21 },
    })).toBe('current')
    expect(syncDecision({ ...pending, pendingChanges: { added: '2' } })).toBe('unknown')
    expect(syncDecision({})).toBe('unknown')
    expect(syncDecision(null)).toBe('unknown')
  })

  it('只对可见且有改动的根串行写入；重复路径去重，探测或写入失败都不影响下一项', async () => {
    const projects = ['clean', 'stale', 'unreadable', 'broken', 'ok', 'ok'].map((path) => ({ path, indexed: true }))
    const calls: string[] = []
    const result = await syncProjects([
      { path: 'missing', indexed: false }, { path: 'hidden', hidden: true, indexed: true }, ...projects,
    ], {
      progress: () => {}, signal: new AbortController().signal,
      readStatus: async (path: string) => {
        calls.push('check:' + path)
        if (path === 'unreadable') throw new Error('status error')
        if (path === 'clean') return current
        if (path === 'stale') return { ...pending, reindexRecommended: true }
        return pending
      },
      sync: async (path: string) => {
        calls.push('sync:' + path)
        if (path === 'broken') throw new Error('sync error')
      },
    })
    expect(calls).toEqual(['check:clean', 'check:stale', 'check:unreadable', 'check:broken', 'sync:broken', 'check:ok', 'sync:ok'])
    expect(result).toMatchObject({ synced: 1, current: 1,
      skipped: [{ reason: 'rebuild' }], failed: [{ error: 'status error' }, { error: 'sync error' }],
    })
  })

  it('预检中停止后不写入，也不再检查后续项目', async () => {
    const controller = new AbortController()
    const calls: string[] = []
    await syncProjects(['one', 'two'].map((path) => ({ path, indexed: true })), {
      signal: controller.signal, progress: () => {},
      readStatus: async (path: string) => { calls.push(path); controller.abort(); return pending },
      sync: async () => { calls.push('sync') },
    })
    expect(calls).toEqual(['one'])
  })

  it('写成功但桥接未恢复：保留成功结果并收集 bridgeWarning（空白或缺失不丢也不误报）', async () => {
    const warned = { path: 'warned', indexed: true }
    const quiet = { path: 'quiet', indexed: true }
    const result = await syncProjects([warned, quiet], {
      progress: () => {}, signal: new AbortController().signal,
      readStatus: async () => pending,
      sync: async (path: string) => (path === 'warned'
        ? { ok: true, bridgeWarning: '  重开上游失败：boom  ' }
        : { ok: true, bridgeWarning: '   ' }),
    })
    expect(result).toMatchObject({ synced: 2, current: 0, failed: [] })
    expect(result.warnings).toEqual([{ project: warned, warning: '重开上游失败：boom' }])
  })
})

/*
 * 浏览器半体的纯逻辑测试（首次给 client-src 配上单测）。
 *
 * 为什么只有这几个函数：client-src/index.js 剩下的部分都要 React / DOM 才能跑，而仓库的
 * 测试底座（vitest.config.ts）刻意只收宿主半体、也没装 react / jsdom。纯判定抽到
 * client-src/pure.js 后可以在这里直接测——CG11 / bridge 状态 / CG17 三条的判定核心从此有了
 * 自动化防线，不再只靠「人工点卡片」。
 *
 * 注意：本文件 import 的是**源码** pure.js，不是构建产物 client.js。产物那一侧由 CI 的
 * artifact-diff（构建前后 git diff）与 scripts/build-client.mjs 里的残留 import 检查兜住。
 */

/**
 * 断言用的翻译桩：把「键 + 参数」渲染成一行可读文本。
 *
 * 为什么不用一份中文夹具：文案的唯一归宿是目录（`client-src/index.js` 的 `I18N_ZH`，
 * 键集与占位符由 `scripts/check-i18n.mjs` 校验）。测试再抄一份中文就是本仓最忌讳的
 * 「同一件事实现在两处」。所以这批函数只断言**抛哪个键、带哪些参数**，措辞归目录。
 */
const t = (key: string, params?: Record<string, unknown>): string =>
  params === undefined
    ? key
    : key + '(' + Object.entries(params).map(([name, value]) => name + '=' + String(value)).join(',') + ')'

describe('CG11：staleReasons 汇总 CLI 的过期信号（与宿主 index-policy 同口径）', () => {
  it('只报 reindexRecommended 与提取器版本落后；CLI 版本差和 worktreeMismatch 不算重建信号', () => {
    expect(staleReasons({
      reindexRecommended: true,
      version: '1.6.0',
      builtWithVersion: '1.1.1',
      builtWithExtractionVersion: 24,
      currentExtractionVersion: 25,
      worktreeMismatch: true,
    }, t)).toEqual([
      'status.reasonReindex',
      'status.reasonExtraction(built=24,current=25)',
    ])
  })

  it('嵌套在 index.* 下时同样读到（CLI 版本间字段位置有差异）', () => {
    const reasons = staleReasons({
      version: '1.6.0',
      index: {
        reindexRecommended: true,
        builtWithVersion: '1.1.1',
        builtWithExtractionVersion: 24,
        currentExtractionVersion: 25,
        worktreeMismatch: true,
      },
    }, t)
    expect(reasons).toEqual([
      'status.reasonReindex',
      'status.reasonExtraction(built=24,current=25)',
    ])
  })

  it('CLI 版本一致或不同都不报（升级 CLI 不触发重建）', () => {
    expect(staleReasons({ version: '1.6.0', builtWithVersion: '1.6.0' })).toEqual([])
    expect(staleReasons({ version: '1.6.0', builtWithVersion: '1.1.1' }, t)).toEqual([])
    expect(staleReasons({ version: '1.6.7', index: { builtWithVersion: '1.2.0' } }, t)).toEqual([])
  })

  it('提取器版本相等或更新时不报（只有严格落后才算）', () => {
    const base = { builtWithExtractionVersion: 25, currentExtractionVersion: 25 }
    expect(staleReasons(base)).toEqual([])
    expect(staleReasons({ builtWithExtractionVersion: 26, currentExtractionVersion: 25 })).toEqual([])
  })

  it('健康索引 / 非对象入参都返回空数组（面板据此不渲染警告行）', () => {
    expect(staleReasons({ version: '1.6.0', index: { reindexRecommended: false } })).toEqual([])
    expect(staleReasons(null)).toEqual([])
    expect(staleReasons(undefined)).toEqual([])
    expect(staleReasons('boom')).toEqual([])
  })

  it('真值不是布尔 true 或 mismatch 对象时不算信号（CLI 给字符串 "true" 不该误报）', () => {
    expect(staleReasons({ reindexRecommended: 'true', worktreeMismatch: 1 })).toEqual([])
    expect(staleReasons({ worktreeMismatch: 'true' })).toEqual([])
    expect(staleReasons({ worktreeMismatch: [] })).toEqual([])
  })

  it('worktreeMismatch（布尔或对象、顶层或 index.* 下）不再混进 staleReasons', () => {
    const mismatch = { worktreeRoot: '/wt', indexRoot: '/main' }
    expect(staleReasons({ worktreeMismatch: mismatch }, t)).toEqual([])
    expect(staleReasons({ version: '1.6.7', index: { worktreeMismatch: mismatch } }, t)).toEqual([])
    expect(staleReasons({ worktreeMismatch: null })).toEqual([])
    expect(staleReasons({ index: { worktreeMismatch: null } })).toEqual([])
    expect(staleReasons({ worktreeMismatch: false })).toEqual([])
    // 与真实重建信号同时存在时只报重建信号，不丢失也不重复
    expect(staleReasons({ reindexRecommended: true, worktreeMismatch: mismatch }, t)).toEqual([
      'status.reasonReindex',
    ])
  })

  it('index 字段不是对象时退回顶层读，不抛错', () => {
    expect(staleReasons({ index: 'oops', reindexRecommended: true }, t)).toEqual([
      'status.reasonReindex',
    ])
  })
})

describe('worktreeMismatch：边界问题展示（不触发重建）', () => {
  const mismatch = { worktreeRoot: '/wt', indexRoot: '/main' }

  it('布尔、对象、顶层与 index.* 下都识别；null/false/字符串/数组不算', () => {
    expect(worktreeMismatchFromStatus({ worktreeMismatch: true })).toBe(true)
    expect(worktreeMismatchFromStatus({ worktreeMismatch: mismatch })).toBe(true)
    expect(worktreeMismatchFromStatus({ index: { worktreeMismatch: mismatch } })).toBe(true)
    expect(worktreeMismatchFromStatus({ worktreeMismatch: null })).toBe(false)
    expect(worktreeMismatchFromStatus({ worktreeMismatch: false })).toBe(false)
    expect(worktreeMismatchFromStatus({ worktreeMismatch: 'true' })).toBe(false)
    expect(worktreeMismatchFromStatus({ worktreeMismatch: [] })).toBe(false)
    expect(worktreeMismatchFromStatus(null)).toBe(false)
  })

  it('有路径时带出 worktreeRoot/indexRoot，否则回落到通用边界文案', () => {
    expect(worktreeBoundaryIssue({ worktreeMismatch: mismatch }, t)).toBe(
      'status.worktreeBoundaryPaths(worktree=/wt,index=/main)',
    )
    expect(worktreeBoundaryIssue({ index: { worktreeMismatch: mismatch } }, t)).toBe(
      'status.worktreeBoundaryPaths(worktree=/wt,index=/main)',
    )
    expect(worktreeBoundaryIssue({ worktreeMismatch: true }, t)).toBe('status.worktreeBoundary')
    expect(worktreeBoundaryIssue({ worktreeMismatch: { indexRoot: '/main' } }, t)).toBe(
      'status.worktreeBoundary',
    )
    expect(worktreeBoundaryIssue({ worktreeMismatch: null }, t)).toBe('')
    expect(worktreeBoundaryIssue({}, t)).toBe('')
    expect(worktreeBoundaryIssue(null, t)).toBe('')
  })

  it('indexStateNotice 保守描述 indexing/partial/failed，不给出自动重建建议', () => {
    expect(indexStateNotice({ rebuildInProgress: true }, t)).toBe('status.busyNotice')
    expect(indexStateNotice({ index: { state: 'indexing' }, rebuildInProgress: false }, t)).toBe('status.busyNotice')
    expect(indexStateNotice({ index: { state: 'partial' } }, t)).toBe(
      'status.incompleteNotice(state=partial)',
    )
    expect(indexStateNotice({ index: { state: 'failed' } }, t)).toBe(
      'status.incompleteNotice(state=failed)',
    )
    expect(indexStateNotice({ index: { state: 'complete' } }, t)).toBe('')
    expect(indexStateNotice({}, t)).toBe('')
    expect(indexStateNotice(null, t)).toBe('')
  })

  it('initialized:false 且带 worktreeMismatch：指向正确工作树的 Git 根创建独立索引，不提“已移除”', () => {
    const unindexed = { initialized: false, projectPath: '/wt', worktreeMismatch: mismatch }
    expect(syncDecision(unindexed)).toBe('unindexed')
    expect(worktreeUnindexedIssue(unindexed, t)).toBe(
      'status.worktreeInitPaths(worktree=/wt,index=/main)',
    )
    expect(worktreeUnindexedIssue({ initialized: false, worktreeMismatch: true }, t)).toBe(
      'status.worktreeInit',
    )
    expect(worktreeUnindexedIssue({ initialized: false, index: { worktreeMismatch: mismatch } }, t)).toBe(
      'status.worktreeInitPaths(worktree=/wt,index=/main)',
    )
    expect(worktreeUnindexedIssue({ initialized: false }, t)).toBe('')
    expect(worktreeUnindexedIssue({ initialized: true, worktreeMismatch: mismatch }, t)).toBe('')
    expect(worktreeUnindexedIssue(null, t)).toBe('')
  })
})

describe('indexStatusNotice：状态区由 syncDecision 决定唯一提示', () => {
  const base = {
    initialized: true,
    pendingChanges: { added: 0, modified: 0, removed: 0 },
    index: { state: 'complete' },
  }

  it('busy 即使带 reindexRecommended 也只报 busy，不劝重建', () => {
    const busy = {
      ...base,
      rebuildInProgress: true,
      reindexRecommended: true,
      index: { state: 'indexing', reindexRecommended: true },
    }
    expect(syncDecision(busy)).toBe('busy')
    expect(indexStatusNotice(busy, t)).toBe('status.busyNotice')
  })

  it('partial + reindexRecommended 按宿主 rebuild，不显示“不会自动重建”的 incomplete 提示', () => {
    const status = { ...base, index: { state: 'partial', reindexRecommended: true } }
    expect(syncDecision(status)).toBe('rebuild')
    expect(indexStatusNotice(status, t)).toBe('status.staleWarning(reasons=status.reasonReindex)')
    expect(indexStatusNotice(status, t)).not.toContain('incompleteNotice')
  })

  it('boundary 优先于 stale；incomplete 只报不完整；clean/unknown/unindexed 不误报', () => {
    const boundary = {
      ...base,
      reindexRecommended: true,
      worktreeMismatch: { worktreeRoot: '/wt', indexRoot: '/main' },
      index: { state: 'complete', reindexRecommended: true },
    }
    expect(syncDecision(boundary)).toBe('boundary')
    expect(indexStatusNotice(boundary, t)).toBe(
      'status.worktreeBoundaryPaths(worktree=/wt,index=/main)',
    )
    expect(indexStatusNotice({ ...base, pendingChanges: { added: 1, modified: 0, removed: 0 } }, t)).toBe('')
    expect(indexStatusNotice({ ...base, index: { state: 'failed' } }, t)).toBe(
      'status.incompleteNotice(state=failed)',
    )
    expect(indexStatusNotice(base, t)).toBe('')
    expect(indexStatusNotice({ initialized: true }, t)).toBe('')
    expect(indexStatusNotice({ initialized: false }, t)).toBe('')
    expect(indexStatusNotice({
      initialized: false,
      worktreeMismatch: { worktreeRoot: '/wt', indexRoot: '/main' },
    }, t)).toBe('status.worktreeInitPaths(worktree=/wt,index=/main)')
    expect(indexStatusNotice(null, t)).toBe('')
  })
})

describe('bridge-only 只读状态：bridgeStatusView 的状态行与问题说明', () => {
  const readyBridge = { state: 'ready', tools: ['codegraph_explore'], registeredTools: 1 }

  it('ready：状态行读真实计数，有工具时不给问题', () => {
    const view = bridgeStatusView(readyBridge, { tools: 1, reason: '已就绪' }, '', t)
    expect(view).toEqual({
      state: 'ready',
      tools: 1,
      upstream: 1,
      ready: true,
      statusLine: 'bridge.statusLine(state=ready,tools=1,upstream=1)',
      problem: '',
    })
  })

  it('mcpIntegration=false：tools=0 时把 reason 与 nextStep 一起透出', () => {
    const view = bridgeStatusView(
      { state: 'stopped', tools: [], registeredTools: 0 },
      { tools: 0, reason: 'MCP 桥接已关闭', nextStep: '在卡片中开启' },
      '',
      t,
    )
    expect(view.ready).toBe(false)
    expect(view.statusLine).toBe('bridge.statusLine(state=stopped,tools=0,upstream=0)')
    expect(view.problem).toBe('MCP 桥接已关闭list.separator在卡片中开启')
  })

  it('迁移阻断：缺 mcpTools 时回落到 blockedReason', () => {
    const view = bridgeStatusView({ state: 'stopped', tools: [], registeredTools: 0 }, null, '外部手工行', t)
    expect(view.problem).toBe('bridge.blocked(reason=外部手工行)')
  })

  it('bridge failed：缺 mcpTools 时回落到 bridge.error', () => {
    const view = bridgeStatusView({ state: 'failed', tools: [], registeredTools: 0, error: 'boom' }, undefined, '', t)
    expect(view.problem).toBe('bridge.failedDetail(error=boom)')
  })

  it('bridge 缺失：状态行明确说未知，仍按 mcpTools 给出下一步', () => {
    const view = bridgeStatusView(null, { tools: 0, reason: '插件已停用', nextStep: '启用插件' }, '', t)
    expect(view.state).toBe('unknown')
    expect(view.upstream).toBe(0)
    expect(view.ready).toBe(false)
    expect(view.statusLine).toBe('bridge.unknown')
    expect(view.problem).toBe('插件已停用list.separator启用插件')
  })

  it('有工具时不显示迁移/错误说明（旧态不能压过 ready）', () => {
    const view = bridgeStatusView({ ...readyBridge, error: 'stale' }, { tools: 1, reason: 'ok' }, '旧的阻断原因', t)
    expect(view.ready).toBe(true)
    expect(view.problem).toBe('')
  })
})

describe('CG17：truncationNote 不再静默截断', () => {
  it('超出上限时报出「已显示前 N 条，共 M 条」', () => {
    expect(truncationNote(31, REL_LIMIT, t)).toBe('list.truncatedShown(shown=30,total=31)')
    expect(truncationNote(500, REL_LIMIT, t)).toBe('list.truncatedShown(shown=30,total=500)')
  })

  it('恰好等于上限时不提示（全部都在，没有截断）', () => {
    expect(truncationNote(REL_LIMIT, REL_LIMIT)).toBe('')
  })

  it('未超上限（含空列表）时不提示', () => {
    expect(truncationNote(0, REL_LIMIT)).toBe('')
    expect(truncationNote(29, REL_LIMIT)).toBe('')
  })

  it('上限是 30（与 relList 的 slice(0, REL_LIMIT) 同源，改一处即两边同步）', () => {
    expect(REL_LIMIT).toBe(30)
  })
})

describe('P1 采纳率：adoptionText 的边界', () => {
  it('无 summary / 非对象 → 空串（不渲染那一行）', () => {
    expect(adoptionText(null)).toBe('')
    expect(adoptionText(undefined)).toBe('')
    expect(adoptionText('nope')).toBe('')
  })

  it('一次调用都没有：明说没有记录，而不是 0%', () => {
    const text = adoptionText({ codegraph: 0, discovery: 0, discoveryTotal: 0, file: 0, other: 0 }, t)
    expect(text).toContain('meta.adoptionNoRecords')
    expect(text).not.toContain('0%')
  })

  it('只有其它工具：说「还没有探索类调用」，不显示 0%', () => {
    const text = adoptionText({ codegraph: 0, discovery: 0, discoveryTotal: 0, file: 0, other: 5 }, t)
    expect(text).toContain('meta.adoptionNoDiscoveryCalls')
    expect(text).toContain('other=5')
    expect(text).not.toContain('0%')
  })

  it('有读取但没有发现类：与「只有其它工具」区分开', () => {
    const onlyReads = adoptionText({ codegraph: 0, discovery: 0, discoveryTotal: 0, file: 4, other: 0 }, t)
    expect(onlyReads).toContain('meta.adoptionNoDiscovery')
    expect(onlyReads).toContain('file=4')
    const onlyOther = adoptionText({ codegraph: 0, discovery: 0, discoveryTotal: 0, file: 0, other: 4 }, t)
    expect(onlyOther).toContain('meta.adoptionNoDiscoveryCalls')
  })

  it('有发现类调用：窄口径是主口径，宽口径仅在不同时带出', () => {
    // grep 进 discovery；read 只进 file —— 两个口径给出不同的百分比
    expect(adoptionText({ codegraph: 2, discovery: 1, discoveryTotal: 3, file: 1, other: 0, indexed: true }, t))
      .toBe('meta.adoptionMain(codegraph=2,discovery=1,narrow=67)meta.adoptionBroad(broad=67)')
    // 只有读取时宽口径不同，必须标出来
    expect(adoptionText({ codegraph: 0, discovery: 0, discoveryTotal: 0, file: 4, other: 2, indexed: true }, t))
      .toBe('meta.adoptionNoDiscovery(codegraph=0,file=4,other=2)')
    expect(adoptionText({ codegraph: 3, discovery: 0, discoveryTotal: 3, file: 0, other: 0, indexed: true }, t))
      .toBe('meta.adoptionMain(codegraph=3,discovery=0,narrow=100)')
  })

  it('两个口径确实是两个数（真实历史里差别巨大：2.2% vs 28.8%）', () => {
    const text = adoptionText({ codegraph: 1, discovery: 3, discoveryTotal: 4, file: 20, other: 0, indexed: true }, t)
    expect(text).toContain('discovery=3')
    expect(text).toContain('narrow=25')
    expect(text).toContain('broad=5')
  })

  it('未索引项目要标明数字不代表提示词效果', () => {
    const text = adoptionText({ codegraph: 0, discovery: 2, discoveryTotal: 2, file: 2, other: 0, indexed: false }, t)
    expect(text).toContain('meta.adoptionUnindexed')
  })
})

describe('P2 项目列表：shortPath / seenAgoText', () => {
  it('shortPath 保留最后两段（这是还能分辨的粒度），非字符串原样空串', () => {
    expect(shortPath('/Users/you/coding/project/demo-app')).toBe('…/project/demo-app')
    expect(shortPath('/a/b')).toBe('/a/b')            // 两段以内不动
    expect(shortPath('/a')).toBe('/a')
    expect(shortPath('')).toBe('')
    expect(shortPath(null)).toBe('')
    expect(shortPath(undefined)).toBe('')
    // 尾斜杠不该产生空段
    expect(shortPath('/a/b/c/')).toBe('…/b/c')
  })

  it('CG59：Windows 路径也缩短（分隔符要认 \\，否则整串是一段、永远不缩）', () => {
    // 只按 '/' 切时，下面这些会整串命中 `parts.length <= 2` 而原样返回
    expect(shortPath('C:\\Users\\me\\proj\\repo')).toBe('…/proj/repo')
    expect(shortPath('C:\\repo')).toBe('C:\\repo')          // 两段以内仍不动
    expect(shortPath('C:\\a\\b\\c\\')).toBe('…/b/c')         // 尾分隔符不产生空段
    expect(shortPath('\\\\server\\share\\a\\b')).toBe('…/a/b') // UNC 前缀不产生空段
    // 混合分隔符（编辑器 / git 在不同平台给出来的形状）
    expect(shortPath('C:/Users/me/proj/repo')).toBe('…/proj/repo')
  })

  it('seenAgoText 分档给人话，非法值返回空串', () => {
    expect(seenAgoText(0, t)).toBe('meta.seenJustNow')
    expect(seenAgoText(30_000, t)).toBe('meta.seenJustNow')
    expect(seenAgoText(90_000, t)).toBe('meta.seenMinutes(count=1)')
    expect(seenAgoText(3 * 3600_000, t)).toBe('meta.seenHours(count=3)')
    expect(seenAgoText(2 * 86400_000, t)).toBe('meta.seenDays(count=2)')
    expect(seenAgoText(-1)).toBe('')
    expect(seenAgoText(NaN)).toBe('')
    expect(seenAgoText('nope')).toBe('')
  })
})

describe('CG51：查询串拼装（数组必须逐个 append）', () => {
  it('数组 → 重复参数（多值参数的唯一正确形态）', () => {
    // 关键：不能是 `files=a.ts%2Cb.ts`（一个值）——宿主按 getAll('files') 收，
    // 那样 CLI 会收到一个名叫 "a.ts,b.ts" 的、不存在的文件
    expect(buildQuery({ files: ['a.ts', 'b.ts'] })).toBe('?files=a.ts&files=b.ts')
    expect(buildQuery({ path: '/p', files: ['a.ts', 'b.ts'] })).toBe('?path=%2Fp&files=a.ts&files=b.ts')
  })

  it('空数组不产生参数；数组里的空值被跳过', () => {
    expect(buildQuery({ path: '/p', files: [] })).toBe('?path=%2Fp')
    expect(buildQuery({ files: ['a.ts', '', undefined, null, 'b.ts'] })).toBe('?files=a.ts&files=b.ts')
  })

  it('标量照旧；undefined / null / 空串整键跳过；没有参数时返回空串', () => {
    expect(buildQuery({ q: 'x', limit: 20 })).toBe('?q=x&limit=20')
    expect(buildQuery({ q: '', path: undefined, kind: null })).toBe('')
    expect(buildQuery({})).toBe('')
    expect(buildQuery()).toBe('')
    expect(buildQuery({ n: 0 })).toBe('?n=0') // 0 是合法值，不该被当空
  })
})

describe('查询上限旋钮：positiveIntText 只放行正整数', () => {
  it('空 / 非法 → undefined（不传参数，走 CLI 默认）', () => {
    for (const blank of ['', '   ', undefined, null]) {
      expect(positiveIntText(blank), String(blank)).toBeUndefined()
    }
    // 0 / 负数 / 小数 / 非数字都不传：宿主侧 positiveIntParam 会回 400，
    // 而 CLI 对 -1 是 exit 0 + 空结果（静默失败），所以这里先归一成「不传」
    for (const bad of ['0', '-1', '2.5', 'abc', ' ', NaN]) {
      expect(positiveIntText(bad), String(bad)).toBeUndefined()
    }
  })

  it('正整数原样返回（数字与字符串都收）', () => {
    expect(positiveIntText('3')).toBe(3)
    expect(positiveIntText(' 8 ')).toBe(8)
    expect(positiveIntText(12)).toBe(12)
  })
})

describe('空结果判据：queryOutputEmpty 只认 CLI 输出的结构标记', () => {
  /*
   * fixture 是**真机抓下来的原样输出**（hcckc-backend，codegraph 1.6.0）：
   * 中文查询在 explore / context 上都是空命中。判据取结构标记而不是「长度够不够」，
   * 因为非空输出可以是 2 行（Entry Points 之后没有 Related Symbols 也很正常）。
   */
  const CONTEXT_EMPTY = '## Code Context\n\n**Query:** 考生提交考试答案\n'
  const CONTEXT_FULL = '## Code Context\n\n**Query:** StudentExamServiceImpl submitExam\n\n### Entry Points\n\n- **submitExam** (method) - a/b/StudentExamService.java:233\n'
  const EXPLORE_EMPTY = 'No relevant code found for "考生提交考试后如何保存答案"'
  const EXPLORE_FULL = '**Exploration: studentexam**\n\nFound 182 symbols across 8 files.\n'

  it('命中 / 没命中各自判对', () => {
    expect(queryOutputEmpty('context', CONTEXT_EMPTY)).toBe(true)
    expect(queryOutputEmpty('context', CONTEXT_FULL)).toBe(false)
    expect(queryOutputEmpty('explore', EXPLORE_EMPTY)).toBe(true)
    expect(queryOutputEmpty('explore', EXPLORE_FULL)).toBe(false)
  })

  it('只有 Related Symbols 也算命中（入口可能本来就少）', () => {
    expect(queryOutputEmpty('context', '## Code Context\n\n### Related Symbols\n- a: f:1\n')).toBe(false)
  })

  it('那句话出现在正文中间时不算空（判据锚在行首，不做子串匹配）', () => {
    expect(queryOutputEmpty('explore', '**Exploration: x**\n\nNo relevant code found for "y"\n')).toBe(false)
  })

  it('非字符串 / 空串一律当空；别的路由不下判断', () => {
    expect(queryOutputEmpty('context', '')).toBe(true)
    expect(queryOutputEmpty('explore', '   \n')).toBe(true)
    expect(queryOutputEmpty('explore', undefined)).toBe(true)
    expect(queryOutputEmpty('files', '/a/b.ts\n')).toBe(false)
  })
})

describe('查询引导文案：示例必须是英文标识符', () => {
  /*
   * codegraph 只按符号名 / 路径做**词法**匹配：实测纯中文句子（「串口帧解析的入口在哪」）
   * 在 2165 个文件的项目上返回 0 条。原先 placeholder 印的就是这类句子——等于把
   * 错误示范写在引导位上。这里钉两件事：① 示例里必须有英文单词；② 旧的中文示例不许回来。
   */
  const src = readFileSync(new URL('../client-src/index.js', import.meta.url), 'utf8')
  const catalog = src.slice(src.indexOf('dsh-i18n:begin'), src.indexOf('dsh-i18n:end'))

  it('探索 / 上下文的引导文案里必须出现英文标识符（中英各一条）', () => {
    for (const key of ['summary.query.explorePlaceholder', 'summary.query.explainHint', 'summary.query.contextHint']) {
      const pattern = new RegExp(`'${key.replace(/\./g, '\\.')}': '([^']*)'`, 'g')
      const lines = catalog.match(pattern) ?? []
      expect(lines.length, `${key} 应有中英两条`).toBe(2)
      for (const line of lines) expect(line, `${key} 缺英文标识符：${line}`).toMatch(/[a-z]{3,}/i)
    }
    expect(catalog, '旧的纯中文示例不许回来').not.toContain('串口帧解析的入口在哪')
  })

  it('两个上限旋钮与空态文案真的接到了界面上（不是只加进目录）', () => {
    for (const key of ['summary.query.maxFiles', 'summary.query.maxNodes', 'summary.query.noHitsTitle', 'summary.query.noHitsHint']) {
      expect(src, `源码里缺少 ${key} 的使用`).toContain(`t('${key}')`)
    }
    // 参数真的传下去了（explore 吃 maxFiles、context 吃 maxNodes）
    expect(src).toContain('maxFiles: positiveIntText(maxFiles)')
    expect(src).toContain('maxNodes: positiveIntText(maxNodes)')
    expect(src).toContain("maxFiles: positiveIntText(queryMaxFiles)")
    expect(src).toContain("maxNodes: positiveIntText(queryMaxNodes)")
  })
})

describe('P3 状态面板格式化：fmtNum / fmtBytes / fmtTime 的边界', () => {
  it('fmtNum：非有限值与非数字一律占位符（状态里字段缺失是常态）', () => {
    expect(fmtNum(6542)).toBe((6542).toLocaleString())
    expect(fmtNum(0)).toBe('0')
    for (const bad of [NaN, Infinity, -Infinity, '6542', null, undefined, {}]) {
      expect(fmtNum(bad), String(bad)).toBe('—')
    }
  })

  it('fmtBytes：1000 进制进位、>=100 不留小数、非法值占位符', () => {
    expect(fmtBytes(0)).toBe('0 B')
    expect(fmtBytes(999)).toBe('999 B')
    // 1000 整就进位（十进制口径，与 CLI 的 dbSizeBytes 一致）
    expect(fmtBytes(1000)).toBe('1.0 kB')
    expect(fmtBytes(1500)).toBe('1.5 kB')
    // >= 100 的带单位量值不留小数
    expect(fmtBytes(99900)).toBe('99.9 kB')
    expect(fmtBytes(100000)).toBe('100 kB')
    expect(fmtBytes(45105152)).toBe('45.1 MB')
    // 上限封在 TB，不越界
    expect(fmtBytes(1e15)).toBe('1000 TB')
    for (const bad of [-1, NaN, Infinity, '100', null, undefined]) {
      expect(fmtBytes(bad), String(bad)).toBe('—')
    }
  })

  it('fmtTime：解析不出来【原样返回】，不是 Invalid Date、也不是 —', () => {
    // 这条是刻意的：吞掉原串会让人以为索引从未建立，而真相是 CLI 换了格式
    expect(fmtTime('not-a-date')).toBe('not-a-date')
    expect(fmtTime('2026-09-22T05:28:00.708Z')).not.toBe('—')
    expect(fmtTime('2026-09-22T05:28:00.708Z')).not.toContain('Invalid')
    for (const bad of ['', null, undefined, 42, {}]) {
      expect(fmtTime(bad), String(bad)).toBe('—')
    }
  })
})

describe('工具栏布局守卫：按钮组不许「整组不可断行」', () => {
  /*
   * 实测过的 bug（用户截图）：P2 把按钮从 5 个加到 12 个之后，「撤销索引」被裁掉。
   *
   * 根因不是按钮太多，而是 CSS 的选择错了：`.cg_toolbarBtns` 当时是
   * `flex-wrap:nowrap` + `flex-shrink:0`——**整组不许断行**。5 个按钮（约 300px）时
   * 这招是对的（要么整组留在标题右边、要么整组换行）；12 个按钮约 900px，而侧边栏
   * 只有 ~360px，整组不许断行就只能溢出被裁。
   *
   * 这条守卫钉的是**性质**而不是像素：只要按钮数超出一行能放下的量，容器就必须允许
   * 换行。它跑在源码文本上（不需要 DOM），所以在这个没有 jsdom / 无头 Chrome 的仓库里
   * 也能挡住回归。
   */
  const src = readFileSync(new URL('../client-src/index.js', import.meta.url), 'utf8')
  const cssOf = (cls: string): string => {
    const m = src.match(new RegExp(`'\\.${cls}\\{([^}]*)\\}'`))
    expect(m, `找不到 .${cls} 的样式定义`).not.toBeNull()
    return m?.[1] ?? ''
  }

  it('.cg_toolbarBtns 必须允许换行（nowrap 是那条被裁的根因）', () => {
    const css = cssOf('cg_toolbarBtns')
    expect(css).toContain('flex-wrap:wrap')
    expect(css).not.toContain('nowrap')
  })

  it('.cg_row 必须允许换行（P2 把探索/上下文放进这一行后列数变多）', () => {
    const css = cssOf('cg_row')
    expect(css).toContain('flex-wrap:wrap')
    // 不能再是固定列数的 grid：4-5 列会把两个输入框挤到不可用
    expect(css).not.toContain('grid-template-columns')
  })

  it('输入框在 flex 行里可伸缩（否则窄栏下会撑破容器）', () => {
    expect(cssOf('cg_row .cg_input')).toContain('flex:1 1')
  })

  it('探索 / 上下文 与搜索按钮同处搜索行（它们吃搜索框的关键词）', () => {
    // 结构断言的近似：这三个按钮的 onClick 都读 query，应当出现在同一区块里。
    // 锚点用动作键（busyOr('search'）而不是按钮文案——文案会随 UX 调整变，
    // 动作键是稳定标识（第一版锚在 "children: '搜索'" 上，加了忙碌态文案后立刻失效）。
    const anchor = "busyOr('search'"
    const searchBlock = src.slice(src.indexOf(anchor), src.indexOf(anchor) + 1400)
    expect(searchBlock).toContain("runQuery('explore'")
    expect(searchBlock).toContain("runQuery('context'")
  })
})

describe('UX 重构：面板信息架构（顺序 / 分层）守卫', () => {
  /*
   * 2026-09-22 的卡片重构：用户反馈「设置面板有点乱」。乱的具体形态是——
   *   1. 「索引状态」沉在最底部：打开卡片要先越过两行输入框和 9 个按钮，才知道
   *      这个目录索引健不健康。首屏应该回答「状态如何」，而不是先给一堆操作。
   *   2. 索引维护 9 个按钮零层级：每天点的 Sync、排障用的诊断包、罕见的解锁、
   *      破坏性的撤销索引完全同样式混在一行。
   *   3. 查询区混了两个工作流：符号查询（搜索/探索/上下文）和「改动文件 → 影响面」
   *      是两种不同心智，却共享一行参数。
   *   4. Agent 集成三个开关视觉同权：公告 / 使用指引是 prompt 注入，MCP 桥接是
   *      进程与工具拓扑——前者轻量、后者改运行形态，不该混成一行。
   *
   * 修法是**重排 + 分层**而不是删功能。下面钉的是这次重构的核心性质，
   * 免得下次「顺手调一下」又把状态塞回底部、把按钮拍平。
   */
  const src = readFileSync(new URL('../client-src/index.js', import.meta.url), 'utf8')

  /*
   * 锚点用 **i18n 键**（`group(t('panel.groupStatus')`）而不是界面文案（原来是 `group('索引状态'`）：
   * 文案已进 `client-src/index.js` 的目录块（docs/i18n.md），源码里不再有中文字面量，
   * 而键是比文案更稳定的标识——这条守卫钉的是**结构顺序**，与界面用哪种语言无关。
   * 与上面「探索 / 上下文」那条同一个理由（第一版锚在 "children: '搜索'" 上，加了忙碌态
   * 文案后立刻失效）。
   */
  /** 某个结构标记在源码里的位置（用源码文本顺序近似 DOM 顺序；所有标记都在同一个 children 数组里）。 */
  const pos = (needle: string): number => {
    const at = src.indexOf(needle)
    expect(at, `结构标记缺失：${needle}`).toBeGreaterThan(-1)
    return at
  }

  it('状态先于操作：索引状态 必须排在 索引维护 之前', () => {
    expect(pos("group(t('panel.groupStatus')")).toBeLessThan(pos("t('panel.groupMaintenance')"))
  })

  it('自上而下顺序：目标项目 → 索引状态 → 索引维护 → 搜索与查询 → Agent 集成', () => {
    const order = ["group(t('panel.groupTarget')", "group(t('panel.groupStatus')", "t('panel.groupMaintenance')", "t('panel.groupSearch')", "group(t('panel.groupAgent')"]
    for (let index = 1; index < order.length; index++) {
      expect(pos(order[index]), `${order[index - 1]} 应在 ${order[index]} 之前`).toBeGreaterThan(pos(order[index - 1]))
    }
  })

  it('索引维护按动作性质分层（生命周期 / 查看与诊断），删除类动作带独立标记', () => {
    expect(src).toContain("t('panel.rowLifecycle')")
    expect(src).toContain("t('panel.rowDiagnostics')")
    expect(pos("t('panel.rowLifecycle')")).toBeLessThan(pos("t('panel.rowDiagnostics')"))
    /*
     * 删除类动作（撤销索引）的落点变过一次，这里钉住**现在**的设计：
     *   - 它在「生命周期」行内（写索引的动作同档），不另起一行——独立成行会变成
     *     「一个按钮 + 右侧大片空白」，用户直接问「为什么单独换行」，看起来像换行 bug；
     *   - 但用竖向虚线槽（.cg_dangerSlot）与常规按钮隔开，排在它们之后。
     * 取 JSX 用法（className）而不是 CSS 定义——样式表里先出现该名字。
     */
    expect(src).toContain('cg_dangerSlot')
    const slotAt = pos("className: 'cg_dangerSlot'")
    expect(slotAt, '危险槽应在生命周期行内（查看与诊断之前）').toBeLessThan(pos("t('panel.rowDiagnostics')"))
    expect(slotAt, '危险槽应排在常规生命周期按钮之后').toBeGreaterThan(pos("busyOr('unlock'"))
  })

  it('Sync 是生命周期行的主按钮（cg_btn）：这张卡片最高频的安全操作要做视觉锚点', () => {
    // 生命周期子行内，Sync 用 cg_btn 而其它用 cg_btnGhost
    const lifecycle = src.slice(pos("t('panel.rowLifecycle')"), pos("t('panel.rowDiagnostics')"))
    expect(lifecycle).toContain("busyOr('sync'")
    const syncAt = lifecycle.indexOf("busyOr('sync'")
    expect(lifecycle.lastIndexOf("className: 'cg_btn'", syncAt), 'Sync 应使用 cg_btn 主样式').toBeGreaterThan(lifecycle.lastIndexOf("className: 'cg_btnGhost'", syncAt))
  })

  it('查询区拆成两个工作流：符号查询（吃关键词）在上，「其他查询」单列子行', () => {
    expect(src).toContain("t('panel.rowOtherQueries')")
    // 「其他查询」这一行现在只剩「文件」（影响面/改动文件整块已下架，见 ROADMAP）
    const rowStart = pos("t('panel.rowOtherQueries')")
    const rowEnd = pos("group(t('panel.groupResults')")
    const row = src.slice(rowStart, rowEnd)
    expect(row, '「其他查询」应保留文件按钮').toContain("busyOr('files'")
    // 不许再把改动文件输入塞回来：它属于已下架的 affected
    expect(src, '改动文件输入应已下架').not.toContain("field.changedFiles")
    expect(src, 'affected 查询入口应已下架').not.toContain("runQuery('affected'")
    // 「类型」「上限」贴着搜索按钮（它们是 query 的参数）
    expect(pos("busyOr('search'")).toBeLessThan(pos("t('field.kind')"))
    expect(pos("t('field.kind')")).toBeLessThan(rowStart)
  })

  it('「文件」按钮与它的结果同处一区（不再与结果区割裂）', () => {
    /*
     * 用户反馈：「上面的文件和下面的搜索是一个东西吗，现在太割裂了」。
     * 上一轮我只把**结果区**上移，忘了「文件」的**按钮**还在「查看与诊断」里——
     * 同一个东西的按钮与结果分居两处，中间还夹着一个展开的诊断包。
     *
     * 这条钉住：文件按钮在「搜索与查询」组内、且在结果区之前（= 与结果区同处一区）。
     */
    const fileButton = pos("busyOr('files'")
    expect(fileButton, '文件按钮应在「搜索与查询」组内').toBeGreaterThan(pos("t('panel.groupSearch')"))
    expect(fileButton, '文件按钮应在结果区之前（同处一区）').toBeLessThan(pos("group(t('panel.groupResults')"))
    // 且不该再出现在「查看与诊断」里（那是卡片/CLI 自检动作，不产生查询结果）
    const diagnostics = src.slice(pos("t('panel.rowDiagnostics')"), pos("t('panel.groupSearch')"))
    expect(diagnostics, '「查看与诊断」里不该再有文件按钮').not.toContain("busyOr('files'")
  })

  it('「刷新」挂在「索引状态」组头（它刷的就是这一组，不该隔着一屏）', () => {
    /*
     * 用户反馈（截图）：「这个状态和刷新状态有关系吗」——箭头从「状态 ● 已索引」格
     * 指到「刷新状态」按钮。有关系：那个按钮重新读取的正是填充本组网格的数据
     * （`loadStatus` 只打 `/status`）。但它原先在「索引维护 → 查看与诊断」里，
     * 与它刷新的东西隔着一整屏，而且两边都叫「状态」。
     *
     * 修法：挪进「索引状态」的**组头右侧**——「这个按钮属于这一组」一眼可见。
     */
    const refresh = pos('onClick: loadStatus')
    expect(refresh, '刷新应在「索引状态」组内').toBeGreaterThan(pos("group(t('panel.groupStatus')"))
    expect(refresh, '刷新应在「索引维护」之前（即属于索引状态组）').toBeLessThan(pos("t('panel.groupMaintenance')"))
    // 组头里的辅助动作用**图标**而不是文字按钮（不抢组内主控件的视觉重量）
    const button = src.slice(refresh - 700, refresh + 700)
    expect(button, '刷新应是图标按钮').toContain('cg_iconBtn')
    expect(button, '图标按钮必须带 aria-label').toContain("'aria-label'")
    expect(button, '图标按钮必须带 title（悬停可读）').toContain('title:')
    expect(button, '应使用刷新图标路径').toContain('REFRESH_PATH')
    // 「查看与诊断」里不该再有它
    const diagnostics = src.slice(pos("t('panel.rowDiagnostics')"), pos("t('panel.groupSearch')"))
    expect(diagnostics, '「查看与诊断」里不该再有刷新').not.toContain('onClick: loadStatus')
  })

  it('「索引状态」组无条件渲染（否则读取失败时连重试入口都没了）', () => {
    // 刷新按钮挂在这个组的组头；整组若随 status 一起消失，status 读失败就无从重试
    expect(src, '缺少无数据占位').toContain("t('list.statusEmpty')")
    const groupAt = pos("group(t('panel.groupStatus')")
    // 组调用前不能是「status ? ...」那种整体守卫
    const before = src.slice(groupAt - 200, groupAt)
    expect(before, '「索引状态」组不该被 status 守卫包住').not.toMatch(/status\s*\n\s*\?\s*$/)
  })

  it('组头尾随动作靠显式细线元素右对齐（::after 会让按钮跑到细线左边）', () => {
    expect(src).toContain('cg_sectionRule')
    expect(src, '::after 已换成显式元素').not.toContain('.cg_sectionHead::after')
    // group 的第三个参数就是尾随动作槽
    expect(src).toMatch(/const group = \(label, children, action\)/)
  })

  it('诊断包默认折叠（展开的 260px 会把下方结果区推远）', () => {
    // report 的 details 不该带 open:true——它很长，自动展开会挡住结果
    const details = src.slice(pos("t('panel.reportSummary')") - 400, pos("t('panel.reportSummary')"))
    expect(details, '诊断包应默认折叠').not.toContain('open: true')
  })

  it('Agent 集成只保留三个开关：公告 / 使用指引 / MCP 桥接（旧模式控件已删除）', () => {
    expect(src).toContain("t('panel.rowPrompts')")
    expect(src).toContain("t('panel.rowMcp')")
    expect(src).toContain("t('check.mcpIntegration')")
    expect(pos("t('panel.rowPrompts')")).toBeLessThan(pos("t('panel.rowMcp')"))
    // 公告 / 指引在提示词行，MCP 桥接开关在 MCP 行
    expect(pos("t('check.guidance')")).toBeLessThan(pos("t('panel.rowMcp')"))
    expect(pos("t('panel.rowMcp')")).toBeLessThan(pos("t('check.mcpIntegration')"))
    // 三个开关都写真实 settings key
    expect(src).toContain("toggleSetting('announceToAgent'")
    expect(src).toContain("toggleSetting('usageGuidance'")
    expect(src).toContain("toggleSetting('mcpIntegration'")
    for (const legacy of [
      "toggleSetting('mcpScope'",
      "toggleSetting('followSession'",
      "t('check.perAgent')",
      "t('check.shared')",
      "t('check.bridge')",
      "t('check.followSession')",
      'SummaryMaxProcs',
      'SummaryIdleRecycle',
      '/summary/processes',
      'installSessionReporter',
      '/api/dsh-codegraph/follow',
    ]) {
      expect(src, `旧模式残留：${legacy}`).not.toContain(legacy)
    }
    // 不再读旧 API 字段；bridge 状态用新合同的 bridge / mcpTools / blockedReason
    for (const legacy of [
      'data.mcpScope',
      'data.effectiveMcpScope',
      'data.mcpScopeReason',
      'data.followSession',
      'data.sessionPath',
      'data.mcpOnDemand',
      'data.maxMcpProcesses',
      'data.idleRecycleMinutes',
      'data.recommendedMaxMcpProcesses',
      'data.agentMounts',
      'data.mcp ',
      'data.host',
    ]) {
      expect(src, `仍在读旧 API 字段：${legacy}`).not.toContain(legacy)
    }
    expect(src).toContain('data.mcpTools')
    expect(src).toContain('data.bridge')
    expect(src).toContain('data.blockedReason')
    expect(src).toContain('bridgeStatusView(')
  })
})

describe('UX 重构：忙碌态指示器（在标题行，不在正文中间）', () => {
  /*
   * 用户反馈（截图）：正文中间那句**居中大块**的「加载中…」不好——它夹在
   * 「匿名用量统计」与「搜索与查询」之间，三个毛病：
   *   ① 不说在加载**什么**（同步？重建？搜索？）；
   *   ② 插入/移除会把下面整组控件上下推（布局跳动，约 70px）；
   *   ③ 索引重建可能跑十分钟，而它会随滚动移出视野——最需要它的时候看不见。
   *
   * 改法：指示器提到**面板标题行**（常驻、零布局跳动），带动作文案，并把「取消」
   * 挪到它旁边（原先在危险行，与进度隔着用量统计，真要取消时找不到）。
   */
  const src = readFileSync(new URL('../client-src/index.js', import.meta.url), 'utf8')
  const pos = (needle: string): number => {
    const at = src.indexOf(needle)
    expect(at, `结构标记缺失：${needle}`).toBeGreaterThan(-1)
    return at
  }

  it('不再有笼统的居中大块「加载中…」', () => {
    expect(src, '旧的居中 loading 块应已删除').not.toContain("children: '加载中…'")
    // 只查**实际用法**（className），不查任何提及——注释里会说明「cg_loading 已退役」，
    // 直接断言源码不含该字样会把那条注释本身判红（第一版就是这么假失败的）。
    expect(src, '.cg_loading 的用法应已移除').not.toContain("className: 'cg_loading'")
  })

  it('忙碌指示器在面板标题行里（标题之后、目标项目之前 = 常驻且零布局跳动）', () => {
    expect(src).toContain('cg_panelHeader')
    expect(src).toContain('cg_busy')
    expect(pos('cg_panelHeader')).toBeLessThan(pos("group(t('panel.groupTarget')"))
    // 标题文案已进 i18n 目录（docs/i18n.md），锚点用键而不是中文字面量
    expect(pos("children: t('panel.title')")).toBeLessThan(pos("className: 'cg_busy'"))
  })

  it('忙碌文案具体到动作（不用笼统的「加载中」）', () => {
    /*
     * 每个动作各给一句，用户才知道在等什么、该不该取消。
     *
     * 文案迁移到 i18n 目录后（docs/i18n.md），这里钉两件事：
     *   ① 源码里用的是**动作键**（`t('msg.syncing')`）——键是稳定标识，文案会随语言变；
     *   ② 中文目录里这些键的译文仍是那六句具体动作文案（不是笼统的「加载中」）。
     * 键集 / 空值 / 中英一致由 `scripts/check-i18n.mjs` 兜，这里只钉「哪几句」。
     */
    const catalog = src.slice(src.indexOf('dsh-i18n:begin'), src.indexOf('dsh-i18n:end'))
    const expected: [string, string][] = [
      ['msg.syncing', '同步中…'],
      ['msg.reindexing', '重建索引中…'],
      ['msg.searching', '搜索中…'],
      ['msg.initializingIndex', '初始化索引中…'],
      ['msg.uninitializing', '撤销索引中…'],
      ['msg.readingStatus', '读取索引状态…'],
    ]
    for (const [key, label] of expected) {
      expect(src, `源码里缺少动作键：${key}`).toContain(`t('${key}')`)
      expect(catalog, `${key} 的中文译文应仍是「${label}」`).toContain(`'${key}': '${label}'`)
    }
  })

  it('「取消」紧挨着它要停的那件事（在 cg_busy 里，不在删除类动作那一格）', () => {
    const busyAt = pos("className: 'cg_busy'")
    const cancelAt = pos("children: t('btn.cancel')")
    const slotAt = pos("className: 'cg_dangerSlot'")
    expect(cancelAt, '取消应在忙碌指示器之后').toBeGreaterThan(busyAt)
    expect(cancelAt, '取消不应与删除类动作同格（那是撤销索引的位置）').toBeLessThan(slotAt)
  })

  it('刷新图标只在**本动作**在跑时自转（不是任何动作都转）', () => {
    /*
     * `loading` 是全局忙态：搜索时它也是 true。若图标跟着 loading 转，搜个符号就会看到
     * 刷新图标在转——那不是「正在刷新」而是错误信息。所以自转由 busyAction === 'status'
     * 驱动（busyAction 正是为「哪个动作在跑」引入的）。
     */
    expect(src).toContain("'data-busy': busyAction === 'status' ? '1' : undefined")
    expect(src).toContain('.cg_iconBtn[data-busy="1"] svg')
    // 减少动态效果时不自转，靠 aria/title 表达
    expect(src).toMatch(/prefers-reduced-motion:reduce\)\{\.cg_spinner,\.cg_iconBtn\[data-busy="1"\] svg\{animation:none\}\}/)
  })

  it('问题警告排在数据之前，且不再留在「Agent 集成」里', () => {
    /*
     * 用户问「Agent 集成这个是否有必要放在前面」。设置项留在后面是对的，但那一节里
     * 混着两条「什么都干不了」的警告，被埋在卡片最底部。现在它们进「问题区」，
     * 位置在「目标项目」之后、「索引状态」之前。
     */
    expect(src).toContain('cg_alerts')
    // 取 JSX 用法（className）而不是 CSS 定义——样式表里先出现该名字，
    // 直接 indexOf 会把 CSS 那一处当成结构位置（第一版就是这么假失败的）。
    const alerts = pos("className: 'cg_alerts'")
    expect(alerts, '问题区应在目标项目之后').toBeGreaterThan(pos("group(t('panel.groupTarget')"))
    expect(alerts, '问题区应在索引状态之前').toBeLessThan(pos("group(t('panel.groupStatus')"))
    // Agent 集成里不该再有它们
    const agent = src.slice(pos("group(t('panel.groupAgent')"))
    expect(agent, 'Agent 集成里不该再有 CLI 警告').not.toContain('cliWarning ?')
    expect(agent, 'Agent 集成里不该再有桥接问题警告').not.toContain('bridgeIssue ?')
    // 桥接问题来自新字段（mcpTools.reason/nextStep、blockedReason、bridge.error）
    expect(src).toContain('bridgeView.problem')
  })

  it('三个查询按钮有就地说明（信息不能只藏在 title 悬停里）', () => {
    /*
     * 用户直接问「这两个按钮做啥的」（指 探索 / 上下文）。它们的信息原先只在 `title`
     * 悬停提示里，而卡片是要被「扫一眼」的——需要就地说明。
     *
     * 标签保持 CLI 子命令的对应关系（query/explore/context）不改名，改用一行说明把
     * 「产物有什么不同」讲清楚。
     */
    expect(src, '缺少查询按钮说明行').toContain("t('hint.queryButtons')")
    // 说明行的中文译文仍要把「产物有什么不同」讲清楚（键存在 ≠ 文案还在）
    for (const phrase of ['搜索 = 符号列表', '探索 = 相关符号源码 + 调用链', '上下文 = 为任务组装上下文']) {
      expect(src, `说明行缺少：${phrase}`).toContain(phrase)
    }
    // 说明行必须紧跟这三个按钮之后、且在「其他查询」之前
    const legend = pos("t('hint.queryButtons')")
    expect(legend, '说明应在三个按钮之后').toBeGreaterThan(pos("runQuery('context'"))
    expect(legend, '说明应在「其他查询」之前').toBeLessThan(pos("t('panel.rowOtherQueries')"))
  })

  it('反馈项包成一个整体（.cg_feedback 收紧间距），且遥测脚注排在它之后', () => {
    /*
     * 用户反馈「这一块交互 ui 挺乱的」：四段（成功提示 / 脚注 / 诊断包行）各 12px 堆着，
     * 且脚注被夹在按钮与结果之间。
     */
    expect(src, '缺少反馈容器').toContain('cg_feedback')
    expect(src, '反馈容器应收紧间距').toMatch(/\.cg_feedback\{[^}]*gap:6px/)
    // 脚注在源码顺序上必须晚于反馈容器（= 晚于结果）
    expect(pos('cg_feedback')).toBeLessThan(pos("t('panel.telemetryOn')"))
    // 且脚注不该再留在「索引维护」组内（那正是它夹在中间的原因）
    const maintenance = src.slice(pos("t('panel.groupMaintenance')"), pos('cg_feedback'))
    expect(maintenance, '遥测脚注不该留在索引维护组里').not.toContain("t('panel.telemetryOn')")
  })

  it('组头槽只放单个辅助动作，不放主操作组（生命周期那排按钮不该上组头）', () => {
    /*
     * 被问过：「生命周期那几个按钮要不要也放到头上」。不该：
     *   - 组头细线靠 flex:1 占满剩余宽度，塞进 4 个文字按钮（约 390px）会把细线挤没、
     *     窄栏折行成两截，看起来像布局坏了；
     *   - Sync 是主按钮（cg_btn 实心蓝），进组头就降级成与标签并排的小控件，主次颠倒；
     *   - 「索引维护」这一节的**内容本来就是这些动作**，组头只负责命名。
     * 判据：一个辅助动作 → 组头；一组动作 / 本节主体 → 组内。
     */
    // 组头的第三个参数不该是一整排按钮（cg_toolbarBtns）
    expect(src, '组头槽里不该出现按钮行').not.toMatch(/\],\s*jsxs?\('div',\s*\{\s*className: 'cg_toolbarBtns'/)
    // 生命周期那排必须在「索引维护」组**体内**
    const sync = pos("busyOr('sync'")
    expect(pos("t('panel.groupMaintenance')")).toBeLessThan(pos("t('panel.rowLifecycle')"))
    expect(pos("t('panel.rowLifecycle')")).toBeLessThan(sync)
  })

  it('结果区在「搜索与查询」下方、且在「Agent 集成」之前（不再沉到面板最底部）', () => {
    /*
     * 用户反馈：「点击文件看不到对应的列表」——结果区原先在 Agent 集成**之后**
     * （面板最底部），而触发按钮在索引维护 / 搜索与查询，点完要翻两屏。
     */
    expect(src).toContain("group(t('panel.groupResults')")
    const resultAt = pos("group(t('panel.groupResults')")
    expect(resultAt, '结果区应在搜索与查询之后').toBeGreaterThan(pos("t('panel.groupSearch')"))
    expect(resultAt, '结果区应在 Agent 集成之前（这是本次修复的核心）').toBeLessThan(pos("group(t('panel.groupAgent')"))
  })

  it('结果按路由分槽保存（页签切回去还在，不是单槽覆盖）', () => {
    // 单槽 output 会让「点文件 → 点探索 → 切回文件」变空白
    expect(src).toContain('setOutputs((previous) =>')
    expect(src).toContain('outputs[activeTab]')
    expect(src, '单槽 output 应已退役').not.toContain('const [output, setOutput]')
  })

  it('每个触发按钮都会切到自己的页签', () => {
    for (const key of ['search', 'files', 'explore', 'context', 'detail']) {
      expect(src, `缺少页签 key：${key}`).toContain(`key: '${key}'`)
    }
    // 查询路由用同一个 key 既当动作键又当页签键（busyOr(route) 与 setActiveTab(route) 同源）
    expect(src).toContain('setActiveTab(route)')
    expect(src).toContain("setActiveTab('search')")
    expect(src).toContain("setActiveTab('detail')")
  })

  it('结果出来后滚到可见处，且对假 DOM 有守卫（block:nearest = 已在视野就不动）', () => {
    expect(src).toContain('scrollIntoView')
    expect(src).toContain("block: 'nearest'")
    // 预览的假 DOM 没有 scrollIntoView：不守卫的话预览会直接崩
    expect(src).toMatch(/typeof el\.scrollIntoView !== 'function'/)
  })

  it('索引被重建 / 撤销后清掉陈旧的结果（文件列表描述的是旧索引）', () => {
    expect(src).toContain('clearIndexResults')
    expect(src).toContain('INDEX_RESULT_TABS')
  })

  it('转圈是纯 CSS 且尊重「减少动态效果」', () => {
    expect(src).toContain('@keyframes cg_spin')
    expect(src).toContain('prefers-reduced-motion')
  })

  it('每个动作按钮自己也要显示忙碌态（不能只靠标题行）', () => {
    /*
     * 用户反馈（截图）：「在这里点，会看不到加载的 loading」。根因是我上一轮把指示器
     * 只放到了标题行——卡片很长，滚到下半部分时它已移出视野。修法是**两级反馈**：
     * 按钮自己（busyOr）+ 标题行全局。
     *
     * 这条守卫钉住「每个动作按钮都接了 busyOr」：漏掉任何一个，那个按钮点了就没反馈。
     */
    expect(src, '缺少 busyAction 状态').toContain('busyAction')
    expect(src, '缺少 busyOr 助手').toContain('const busyOr =')
    expect(src, '缺少按钮内忙碌样式').toContain('cg_btnBusy')
    // 9 个**文字**动作按钮走 busyOr：init / sync / index / unlock / files / uninit /
    // search / explore / context。
    // 另有 1 个（status = 索引状态组头的刷新）是**图标**按钮，文案换成 aria/title，
    // 忙碌态用图标自转（data-busy）——见下一条断言。
    const used = [...src.matchAll(/busyOr\('/g)].length
    expect(used, `接了 busyOr 的按钮数 = ${String(used)}，应为 9`).toBe(9)
    for (const action of ['init', 'sync', 'index', 'unlock', 'files', 'uninit', 'search', 'explore', 'context']) {
      expect(src, `缺少动作键：${action}`).toContain(`busyOr('${action}'`)
    }
  })
})

/*
 * 功能页（2026-12-06 改成可下钻的功能树）。
 *
 * 用户要的形状：「眼疗仪 → 小程序 / 服务器 / 数据库 / 后台程序 → 小程序 → 通讯 /
 * 界面显示 → 通讯 → 服务器通讯 / 设备通讯」。所以这一层测的是**分树规则**：
 * 模块怎么认、旁支怎么摘、功能域怎么分——全错都不会抛异常，只会让树长歪。
 */
describe('功能树：旁支识别', () => {
  it('第三方库与构建产物进 thirdParty', () => {
    expect(sideKindOf('bust-app-master/miniprogram_npm/echarts/index.js')).toBe('thirdParty')
    expect(sideKindOf('bustionTJ2-new/Drivers/STM32F0xx_HAL_Driver/stm32f0xx_hal.c')).toBe('thirdParty')
    expect(sideKindOf('node_modules/react/index.js')).toBe('thirdParty')
  })

  it('测试、脚本、文档、配置、备份各归各类', () => {
    expect(sideKindOf('bust-app-master/docs/handshake_wx_test.mjs')).toBe('tests')
    expect(sideKindOf('bust-server-master/src/test/java/A.java')).toBe('tests')
    expect(sideKindOf('scripts/_fake_server.py')).toBe('scripts')
    expect(sideKindOf('bust-server-master/docs/gen-demo-data.py')).toBe('docs')
    expect(sideKindOf('bust-server-master/src/main/resources/application.yml')).toBe('config')
    expect(sideKindOf('backup-20261030/src/main.c')).toBe('backup')
  })

  it('工具链配置文件不算功能代码（.eslintrc.js 踩过）', () => {
    expect(sideKindOf('bust-app-master/.eslintrc.js')).toBe('config')
    expect(sideKindOf('bust-app-master/eslint.config.mjs')).toBe('config')
    expect(sideKindOf('vite.config.ts')).toBe('config')
  })

  it('业务代码返回 undefined（要进功能树）', () => {
    expect(sideKindOf('bust-app-master/utils/bleManager.js')).toBeUndefined()
    expect(sideKindOf('bustionTJ2-new/APP/APPComm.c')).toBeUndefined()
  })
})

describe('功能树：模块识别', () => {
  it('小程序（app.json / miniprogram_npm / app.js + pages/ + wxml）', () => {
    expect(moduleKindOf(['bust-app-master/app.js', 'bust-app-master/app.json', 'bust-app-master/pages/index/index.js'])).toBe('miniapp')
    // 只有 app.js + pages/ 不够：Web 工程里 src/utils/app.js + src/pages/ 到处都是
    expect(moduleKindOf(['bust-app-master/app.js', 'bust-app-master/pages/index/index.js'])).not.toBe('miniapp')
    expect(moduleKindOf([
      'bust-app-master/app.js',
      'bust-app-master/app.wxss',
      'bust-app-master/pages/index/index.wxml',
    ])).toBe('miniapp')
  })

  it('Web 前端：index.html / 构建配置 / umi 的 config+pages（不再判成小程序）', () => {
    // 实测形状：React 中台有 src/utils/app.js + src/pages/ + config/config.ts
    // 注意夹具里**没有 package.json / index.html**——索引只收代码文件，判据不能靠它们
    expect(moduleKindOf([
      'ui/src/utils/app.js',
      'ui/src/pages/Home.tsx',
      'ui/config/config.ts',
      'ui/config/routes.ts',
    ])).toBe('web')
    expect(moduleKindEvidence([
      'ui/src/utils/app.js',
      'ui/src/pages/Home.tsx',
      'ui/config/config.ts',
    ])).toEqual({ kind: 'web', evidence: 'config/config.* + src/pages/' })
    expect(moduleKindOf(['web/vite.config.ts', 'web/src/App.vue'])).toBe('web')
    expect(moduleKindOf(['web/src/App.tsx'])).toBe('web')
    // Java 模块里塞个演示页不会被判成网页前端
    expect(moduleKindOf(['svc/pom.xml', 'svc/docs/index.html'])).toBe('server')
  })

  it('Java 服务端（pom.xml / src/main/java）', () => {
    expect(moduleKindOf(['bust-server-master/pom.xml'])).toBe('server')
    expect(moduleKindOf(['x/src/main/java/A.java'])).toBe('server')
  })

  it('固件：Keil 工程没有 CMakeLists.txt，靠 APP/ + Drivers/ 认出来', () => {
    expect(moduleKindOf([
      'bustionTJ2-new/APP/APPComm.c',
      'bustionTJ2-new/Core/main.c',
      'bustionTJ2-new/Drivers/stm32f0xx_hal.c',
      'bustionTJ2-new/FreeRTOS/freertos.c',
    ])).toBe('firmware')
  })

  it('Qt 上位机 / 数据库 / 普通库 / 认不出', () => {
    expect(moduleKindOf(['bust-monitor-master/src/mainwindow.cpp'])).toBe('desktop')
    expect(moduleKindOf(['db/migrations/001_init.sql'])).toBe('database')
    expect(moduleKindOf(['pkg/package.json'])).toBe('library')
    expect(moduleKindOf(['misc/whatever.txt'])).toBe('other')
  })

  it('类型判定带依据（卡片 tooltip 用它解释「凭什么」）', () => {
    expect(moduleKindEvidence(['x/pom.xml'])).toEqual({ kind: 'server', evidence: 'pom.xml' })
    expect(moduleKindEvidence(['x/app.json']).evidence).toBe('app.json')
    expect(moduleKindEvidence(['x/package.json']).evidence).toBe('package.json')
    // 认不出时没有依据，卡片就不该渲染 tooltip
    expect(moduleKindEvidence(['x/whatever.txt'])).toEqual({ kind: 'other', evidence: '' })
    // 只要类型的老调用点与带依据的新函数必须同一判据
    expect(moduleKindOf(['x/src/main/java/A.java'])).toBe('server')
  })

  it('模块对象带上依据（buildFunctionTree 透传，不在这里再判一遍）', () => {
    const tree = buildFunctionTree([
      { path: 'svc/pom.xml', nodeCount: 0 },
      { path: 'svc/src/main/java/A.java', nodeCount: 3 },
    ])
    expect(tree.modules[0]?.kind).toBe('server')
    expect(tree.modules[0]?.evidence).toBe('pom.xml')
  })
})

/*
 * 服务端功能域扩表（2026-12-10）。
 *
 * 起因是拿一份真实 Java 工程的索引跑覆盖率：979 / 2374 个文件落进「其他」，其中
 * vo 337 + dto 287 + model 142；而「数据存储」里 87% 其实是 `service/` 业务代码。
 * 规则改完后同一份索引未归类降到个位数。这几条钉的是**语义归属**，不只是「能匹配上」。
 */
describe('功能树：服务端功能域归属', () => {
  const groupOf = (path: string) => featureRuleOf('server', path)?.group

  it('网页前端按前端分工归类（页面/服务/模型/工具/入口各就各位）', () => {
    expect(featureRuleOf('web', 'ui/src/pages/Home.tsx')?.group).toBe('ui')
    expect(featureRuleOf('web', 'ui/src/components/Button.tsx')?.group).toBe('ui')
    expect(featureRuleOf('web', 'ui/src/layouts/Basic.tsx')?.group).toBe('ui')
    // 前端没有「对外接口」：services 是调后端 → 接口调用
    expect(featureRuleOf('web', 'ui/src/services/user.ts')?.group).toBe('request')
    expect(featureRuleOf('web', 'ui/src/interceptors/http.ts')?.group).toBe('request')
    // models 是数据模型，不是「数据存储」
    expect(featureRuleOf('web', 'ui/src/models/user.ts')?.group).toBe('model')
    expect(featureRuleOf('web', 'ui/src/router/index.ts')?.group).toBe('route')
    // 前端没有「后台任务」：service-worker 是 PWA 运行时，不是定时任务
    expect(featureRuleOf('web', 'ui/src/service-worker.js')?.group).toBe('config')
    expect(featureRuleOf('web', 'ui/src/typings.d.ts')?.group).toBe('config')
    expect(featureRuleOf('web', 'ui/mock/user.ts')?.group).toBe('config')
    expect(featureRuleOf('web', 'ui/src/utils/format.ts')?.group).toBe('config')
    expect(featureRuleOf('web', 'ui/src/main.tsx')?.group).toBe('entry')
    // pages/index.tsx 是页面，不是入口
    expect(featureRuleOf('web', 'ui/src/pages/index.tsx')?.group).toBe('ui')
    // http/ 封装与 common/http 都是调后端的入口 → 接口调用；common 的其余部分是公共层
    expect(featureRuleOf('web', 'ui/src/http/axios.ts')?.group).toBe('request')
    expect(featureRuleOf('web', 'ui/src/common/http/request.ts')?.group).toBe('request')
    expect(featureRuleOf('web', 'ui/src/common/hooks/useDate.ts')?.group).toBe('config')
    expect(featureRuleOf('web', 'ui/src/hooks/useUser.ts')?.group).toBe('config')
    expect(featureRuleOf('web', 'ui/src/lang/en.ts')?.group).toBe('config')
    // types/ 里几乎全是 .d.ts；非声明文件也归公共层，不落「其他」
    expect(featureRuleOf('web', 'ui/src/types/user.ts')?.group).toBe('config')
    expect(featureRuleOf('web', 'ui/public/config.js')?.group).toBe('config')
    // 单文件分层（src/api.js 这种小工程形状）与 serviceWork 目录、entrys 入口目录
    expect(featureRuleOf('web', 'ui/src/api.js')?.group).toBe('request')
    expect(featureRuleOf('web', 'ui/src/router.js')?.group).toBe('route')
    expect(featureRuleOf('web', 'ui/src/store.js')?.group).toBe('model')
    expect(featureRuleOf('web', 'ui/src/serviceWork/sw.js')?.group).toBe('config')
    expect(featureRuleOf('web', 'ui/src/entrys/bootstrap.js')?.group).toBe('entry')
  })

  it('service/ 是业务逻辑，dao/mapper/repository 才是数据存储', () => {
    expect(groupOf('app/src/main/java/com/x/service/UserService.java')).toBe('business')
    expect(groupOf('app/src/main/java/com/x/dao/UserDao.java')).toBe('storage')
    expect(groupOf('app/src/main/java/com/x/mapper/UserMapper.java')).toBe('storage')
    expect(groupOf('app/src/main/java/com/x/repository/UserRepository.java')).toBe('storage')
  })

  it('vo/dto/model 归数据模型，且 service/vo 也算模型（顺序是决策）', () => {
    expect(groupOf('a/vo/UserVo.java')).toBe('model')
    expect(groupOf('a/dto/UserDto.java')).toBe('model')
    expect(groupOf('a/src/main/java/com/x/model/User.java')).toBe('model')
    expect(groupOf('a/src/main/java/com/x/service/vo/UserVo.java')).toBe('model')
  })

  it('下游调用 / 缓存 / 定时与 MQ / 横切件 / 通知各有归属', () => {
    expect(groupOf('a/client/UserClient.java')).toBe('api')
    expect(groupOf('a/feign/RemoteClient.java')).toBe('api')
    expect(groupOf('a/cache/UserCache.java')).toBe('storage')
    expect(groupOf('a/consumer/OrderConsumer.java')).toBe('task')
    expect(groupOf('a/scheduler/JobRunner.java')).toBe('task')
    expect(groupOf('a/interceptor/AuthInterceptor.java')).toBe('middleware')
    expect(groupOf('a/filter/TraceFilter.java')).toBe('middleware')
    expect(groupOf('a/sms/SmsSender.java')).toBe('comm')
  })

  /*
   * 「后台任务」曾经是个大杂烩：consumer / producer / timer / task 四种目录同一个桶。
   * 真机上 14 个文件挤一页、用户直接问「MQ 消费算后台任务吗」。这里钉两件事：
   * ①消息与定时分成两个子功能（分组键仍是 task，卡片多一层下钻）；
   * ②`*Config` 按角色归配置，不被 task 目录吸进去。
   */
  it('后台任务分「MQ 消息」与「定时任务」两个子功能', () => {
    const ruleOf = (path: string) => featureRuleOf('server', path)
    // 消息侧：消费 / 发送 / 队列目录
    expect(ruleOf('a/consumer/OrderConsumer.java')).toMatchObject({ group: 'task', sub: 'mq' })
    expect(ruleOf('a/producer/ScoreMessageSender.java')).toMatchObject({ group: 'task', sub: 'mq' })
    expect(ruleOf('app/src/main/java/com/x/mq/MqProducer.java')).toMatchObject({ group: 'task', sub: 'mq' })
    // listener/ 不收：真实工程里那是流程引擎的事件监听器，不是 MQ（一份真实工程 23 个）
    expect(ruleOf('common/flow/src/main/java/com/x/listener/FlowFinishedListener.java')?.group).not.toBe('task')
    // 定时侧：timer / task / schedule 目录，以及类名兜底
    expect(ruleOf('a/timer/ScoreReleaseTimer.java')).toMatchObject({ group: 'task', sub: 'timer' })
    expect(ruleOf('a/task/ScheduleTask.java')).toMatchObject({ group: 'task', sub: 'timer' })
    expect(ruleOf('a/scheduler/JobRunner.java')).toMatchObject({ group: 'task', sub: 'timer' })
    expect(ruleOf('app/src/main/java/com/x/SyncJob.java')).toMatchObject({ group: 'task', sub: 'timer' })
    // 分组键没变：卡片名还是「后台任务」
    expect(groupOf('a/consumer/OrderConsumer.java')).toBe('task')
    expect(groupOf('a/timer/ScoreReleaseTimer.java')).toBe('task')
  })

  it('*Config / *Properties 排在分层目录之后：配置归配置，业务模型仍归模型', () => {
    expect(groupOf('app/src/main/java/com/x/consumer/ConsumerConfig.java')).toBe('config')
    expect(groupOf('app/src/main/java/com/x/outbound/MoanOpenApiProperties.java')).toBe('config')
    expect(groupOf('app/src/main/java/com/x/service/config/ApplicationConfig.java')).toBe('config')
    // 真实回归（某 Java 工程 16 个）：model/ 与 object/ 下的 *Config 是业务模型，不能被配置规则抢走
    expect(groupOf('app/src/main/java/com/x/service/model/TrainPlanExamConfig.java')).toBe('model')
    expect(groupOf('common/flow/src/main/java/com/x/object/AutoTaskConfig.java')).toBe('model')
    // 缓存目录仍归存储；*ConfigService 是业务逻辑
    expect(groupOf('common/redis/src/main/java/com/x/cache/CacheConfig.java')).toBe('storage')
    expect(groupOf('app/src/main/java/com/x/config/OrderConfigService.java')).toBe('business')
  })

  it('入口类住在 service/ 下也还是入口（被业务规则抢走就少一个）', () => {
    expect(groupOf('app/src/main/java/com/x/service/DemoApplication.java')).toBe('entry')
  })

  it('目录暗示不能压过类名角色：notice/ 下的 Controller 仍是接口（实测回归）', () => {
    // 用户当场抓到的形状：通知目录 + Controller 类名，旧顺序判成了「通讯」
    expect(groupOf('app/src/main/java/com/x/notice/NoticeInfoController.java')).toBe('api')
    expect(groupOf('app/src/main/java/com/x/notice/NoticeTypeController.java')).toBe('api')
    // 通知渠道本身仍归通讯（类名不是接口角色时，目录照旧生效）
    expect(groupOf('app/src/main/java/com/x/notice/NoticeSender.java')).toBe('comm')
    expect(groupOf('app/src/main/java/com/x/push/PushClient.java')).toBe('comm')
  })

  it('领域目录不能压过分层：notice/ 下的 dao/model/service 各归各位（实测回归二）', () => {
    // 用户当场抓到的形状：整个 notice 包（24 个文件）被判成「通讯」
    expect(groupOf('app/src/main/java/com/x/notice/model/NoticeInfo.java')).toBe('model')
    expect(groupOf('app/src/main/java/com/x/notice/dto/NoticeInfoDto.java')).toBe('model')
    expect(groupOf('app/src/main/java/com/x/notice/vo/NoticeInfoVo.java')).toBe('model')
    expect(groupOf('app/src/main/java/com/x/notice/dao/NoticeInfoMapper.java')).toBe('storage')
    expect(groupOf('app/src/main/java/com/x/notice/service/NoticeInfoService.java')).toBe('business')
    expect(groupOf('app/src/main/java/com/x/notice/service/impl/NoticeInfoServiceImpl.java')).toBe('business')
    expect(groupOf('app/src/main/java/com/x/notice/client/NoticeInfoClient.java')).toBe('api')
    // 只有「通道本身」才是通讯：邮件 / 推送的处理器，以及没有分层信息的通道文件
    expect(groupOf('app/src/main/java/com/x/notice/email/EmailProcessor.java')).toBe('comm')
    expect(groupOf('app/src/main/java/com/x/notice/push/PushExample.java')).toBe('comm')
    expect(groupOf('app/src/main/java/com/x/notice/NoticeSender.java')).toBe('comm')
    // 类名角色同样压过领域目录（MailVo 在 email/ 下）
    expect(groupOf('app/src/main/java/com/x/email/MailVo.java')).toBe('model')
  })

  it('扁平包结构靠强类名后缀兜底；弱词不兜（ServiceException 不能变成存储）', () => {
    expect(groupOf('server/src/main/java/ApiController.java')).toBe('api')
    expect(groupOf('server/src/main/java/RecordStore.java')).toBe('storage')
    expect(groupOf('server/src/main/java/PersistJob.java')).toBe('task')
    expect(groupOf('server/src/main/java/FrameDecoder.java')).toBe('comm')
    // 目录规则优先：类名后缀只是兜底
    expect(groupOf('app/src/main/java/com/x/service/UserService.java')).toBe('business')
    // 文件名里的 "Service" 不能当成角色词——这正是「只认强后缀」的由来
    expect(groupOf('a/ServiceException.java')).toBeUndefined()
  })

  it('公共层杂物间目录归配置：exception/properties/support/runner/generator；persistence 归存储', () => {
    expect(groupOf('a/exception/BizException.java')).toBe('config')
    expect(groupOf('a/properties/PayMerchant.java')).toBe('config')
    expect(groupOf('a/support/OrderBuilder.java')).toBe('config')
    expect(groupOf('a/runner/CacheWarmUpRunner.java')).toBe('config')
    expect(groupOf('a/generator/NoGenerator.java')).toBe('config')
    // persistence/ 是存储层（DDD 基础设施），压过 generator 的配置归属
    expect(groupOf('a/infrastructure/persistence/SnowflakeIdGenerator.java')).toBe('storage')
    // *Constant 与 package-info.java 同样是公共层（弱后缀段，不抢目录规则）
    expect(groupOf('a/constans/CacheConstant.java')).toBe('config')
    expect(groupOf('a/service/package-info.java')).toBe('config')
  })

  it('excel 归数据模型；facade/outbound/proxy/webservice 与生成桩归接口', () => {
    expect(groupOf('a/excel/UserExportRow.java')).toBe('model')
    expect(groupOf('a/facade/UserFeignImpl.java')).toBe('api')
    expect(groupOf('a/outbound/OpenApiClient.java')).toBe('api')
    expect(groupOf('a/proxy/SignPDF.java')).toBe('api')
    expect(groupOf('a/webservice/ReportMngStub.java')).toBe('api')
    // 没有目录时靠类名：*Stub/*PortType 是生成客户端的尾巴
    expect(groupOf('a/gen/ReportServiceStub.java')).toBe('api')
    expect(groupOf('a/gen/ReportServicePortType.java')).toBe('api')
    // DTO 尾巴扩表：Param/Response/Request/Return/Result 与 Vo/Dto 同组
    expect(groupOf('a/report/CalcParam.java')).toBe('model')
    expect(groupOf('a/report/CalcResponse.java')).toBe('model')
    expect(groupOf('a/report/CalcRequest.java')).toBe('model')
    expect(groupOf('a/report/CalcResult.java')).toBe('model')
  })

  it('横切件扩表：validator/security/annotation/serializer 目录与 Aspect/Interceptor/Filter 后缀', () => {
    expect(groupOf('a/validator/CardNoValidator.java')).toBe('middleware')
    expect(groupOf('a/security/TokenProvider.java')).toBe('middleware')
    // 子包已经是 utils/constants 等公共层时按分层归配置，不被上层 security 包名吸进中间件
    expect(groupOf('a/security/utils/TokenUtils.java')).toBe('config')
    expect(groupOf('a/security/constants/AppStatus.java')).toBe('config')
    expect(groupOf('a/annotation/OpLog.java')).toBe('middleware')
    expect(groupOf('a/serializer/MoneySerializer.java')).toBe('middleware')
    expect(groupOf('a/auth/OpenApiPermissionInterceptor.java')).toBe('middleware')
    expect(groupOf('a/auth/LoginFilter.java')).toBe('middleware')
    expect(groupOf('a/audit/AuditAspect.java')).toBe('middleware')
  })

  it('listener/ 与 assembler/ 归业务逻辑；Mq 前缀类名归 MQ 子功能', () => {
    expect(groupOf('a/listener/OrderPlacedListener.java')).toBe('business')
    expect(groupOf('a/assembler/OrderAssembler.java')).toBe('business')
    expect(featureRuleOf('server', 'a/stream/MqMessageSender.java')).toMatchObject({ group: 'task', sub: 'mq' })
    expect(featureRuleOf('server', 'a/stream/MqMessageListener.java')).toMatchObject({ group: 'task', sub: 'mq' })
  })
})

describe('功能树：分树与下钻', () => {
  const makeFiles = (rows: [string, number][]) => rows.map(([path, nodeCount]) => ({ path, nodeCount }))

  const sample = makeFiles([
    // 小程序
    ['app/utils/bleManager.js', 40],
    ['app/utils/handshake.js', 20],
    ['app/utils/http.js', 15],
    ['app/api/user.js', 8],
    ['app/pages/index/index.js', 30],
    ['app/utils/trendStore.js', 10],
    ['app/app.js', 5],
    // 不命中任何功能规则 → 必须落进「其他」，而不是被硬塞进某类
    ['app/misc/whatever.js', 2],
    // 第三方与旁支
    ['app/miniprogram_npm/echarts/index.js', 300],
    ['app/docs/handshake_test.mjs', 12],
    ['scripts/tool.py', 3],
    ['app/package.json', 0],
  ])

  it('旁支被摘出业务统计，模块与功能域按规则分组', () => {
    const tree = buildFunctionTree(sample)
    expect(tree.side.thirdParty).toBe(1)
    expect(tree.side.tests).toBe(1)
    expect(tree.side.scripts).toBe(1)
    expect(tree.side.config).toBe(1)
    expect(tree.total).toBe(8)

    const app = tree.modules.find((m) => m.root === 'app')
    expect(app?.files).toBe(8)
    const comm = app?.groups.find((g) => g.key === 'comm')
    expect(comm?.files).toBe(4)
    expect(comm?.subs.map((s) => s.key)).toEqual(['deviceComm', 'serverComm'])
    expect(comm?.subs.find((s) => s.key === 'deviceComm')?.files).toBe(2)
  })

  it('「其他」永远排在最后', () => {
    const tree = buildFunctionTree(sample)
    const app = tree.modules.find((m) => m.root === 'app')
    const keys = app?.groups.map((g) => g.key) ?? []
    expect(keys.at(-1)).toBe('other')
  })

  it('模块按文件数降序', () => {
    const tree = buildFunctionTree(sample)
    const counts = tree.modules.map((m) => m.files)
    expect([...counts].sort((a, b) => b - a)).toEqual(counts)
  })

  it('单仓库的容器目录（src/）会再下钻一层当模块', () => {
    const tree = buildFunctionTree(makeFiles([
      ['src/api/handler.js', 10],
      ['src/ui/view.js', 5],
      ['src/core/engine.js', 3],
    ]))
    expect(tree.modules.map((m) => m.root).sort()).toEqual(['src/api', 'src/core', 'src/ui'])
  })

  it('子功能里的文件按定义数降序，且最多留 40 个', () => {
    const rows: [string, number][] = []
    for (let i = 0; i < 50; i += 1) rows.push([`app/utils/ble${String(i)}.js`, i])
    const tree = buildFunctionTree(makeFiles(rows))
    const sub = tree.modules[0]?.groups[0]?.subs[0]
    expect(sub?.files).toBe(50)
    expect(sub?.items).toHaveLength(40)
    expect(sub?.items[0]?.nodes).toBe(49)
  })

  it('空列表 / 脏数据不炸', () => {
    expect(buildFunctionTree([]).modules).toEqual([])
    expect(buildFunctionTree([{ path: '' }]).total).toBe(0)
    expect(buildFunctionTree(undefined as unknown as []).total).toBe(0)
  })
})

/*
 * 前端单 app 工程的碎片化回归（2026-12-11）：工程根是单个前端应用时，容器下钻把
 * src/views、src/api、src/types…… 各切成一个模块，各自的作用域里又没有任何判定
 * 标记，于是卡片上是一屏「其他」模块、且全部文件落进「未归类」（一份真实工程
 * 15 个模块、425/432 个文件未归类）。修法是按证据锚点定模块起点 +
 * 无证据的源码布局子目录并回已判定祖先。这几条钉每个出口：锚点各档位、
 * 并回、真容器不并、普通顶级目录不并、框架根目录并回、Java 根单模块。
 */
describe('功能树：证据锚点与子模块并回（前端 src 碎片化回归）', () => {
  it('moduleAnchorOf：标记坐落在第几档，锚点回退几级', () => {
    expect(moduleAnchorOf(['vite.config.ts'])).toBe('')
    expect(moduleAnchorOf(['proj/src/App.tsx'])).toBe('proj')
    expect(moduleAnchorOf(['src/App.vue'])).toBe('')
    expect(moduleAnchorOf(['mod/src/main/java/com/x/A.java'])).toBe('mod')
    expect(moduleAnchorOf(['mod/pom.xml'])).toBe('mod')
    expect(moduleAnchorOf(['proj/config/config.ts', 'proj/src/pages/Home.tsx'])).toBe('proj')
    expect(moduleAnchorOf(['miniapp/miniprogram_npm/x.js'])).toBe('miniapp')
    // 认不出与比例型证据都没有锚点（空串才是根目录锚点，不要混）
    expect(moduleAnchorOf(['misc/whatever.js'])).toBeUndefined()
    expect(moduleAnchorOf(['a/x.c', 'a/y.c', 'a/z.h'])).toBeUndefined()
  })

  it('单 app 前端工程：src 下的各层并回项目根，成为一份「网页前端」', () => {
    const tree = buildFunctionTree([
      { path: 'vite.config.ts', nodeCount: 0 },
      { path: 'env.d.ts', nodeCount: 2 },
      { path: 'src/App.vue', nodeCount: 10 },
      { path: 'src/main.ts', nodeCount: 5 },
      { path: 'src/views/Home.vue', nodeCount: 20 },
      { path: 'src/api/user.ts', nodeCount: 8 },
      { path: 'src/common/http/request.ts', nodeCount: 6 },
      { path: 'src/types/user.d.ts', nodeCount: 3 },
      { path: 'src/types/api.ts', nodeCount: 3 },
      { path: 'src/components/Button.vue', nodeCount: 7 },
      { path: 'src/utils/format.ts', nodeCount: 4 },
      { path: 'src/store/user.ts', nodeCount: 9 },
      { path: 'src/router/index.ts', nodeCount: 2 },
      { path: 'src/hooks/useUser.ts', nodeCount: 4 },
      { path: 'src/lang/en.ts', nodeCount: 1 },
      { path: 'public/config.js', nodeCount: 2 },
    ])
    expect(tree.modules).toHaveLength(1)
    const mod = tree.modules[0]
    expect(mod?.root).toBe('')
    expect(mod?.kind).toBe('web')
    expect(mod?.evidence).toBe('*.config.*')
    const groupFiles = (key: string) => mod?.groups.find((g) => g.key === key)?.files
    expect(groupFiles('entry')).toBe(2)
    expect(groupFiles('ui')).toBe(2)
    expect(groupFiles('request')).toBe(2)
    expect(groupFiles('model')).toBe(1)
    expect(groupFiles('route')).toBe(1)
    expect(groupFiles('config')).toBe(7)
    expect(groupFiles('other')).toBeUndefined()
  })

  it('真容器（packages/）下没证据的子包不并回根，有自己标记的子包保持独立', () => {
    const tree = buildFunctionTree([
      { path: 'main.js', nodeCount: 5 },
      { path: 'vite.config.ts', nodeCount: 0 },
      { path: 'packages/foo/vite.config.ts', nodeCount: 0 },
      { path: 'packages/foo/src/App.tsx', nodeCount: 9 },
      { path: 'packages/foo/src/views/Home.tsx', nodeCount: 4 },
      { path: 'packages/bar/lib.ts', nodeCount: 3 },
    ])
    expect(tree.modules.map((m) => m.root).sort()).toEqual(['', 'packages/bar', 'packages/foo'])
    expect(tree.modules.find((m) => m.root === 'packages/foo')?.kind).toBe('web')
    expect(tree.modules.find((m) => m.root === 'packages/bar')?.kind).toBe('other')
  })

  it('普通顶级目录不因根模块有 pom 就被并回去（多模块工程的散目录保持独立）', () => {
    const tree = buildFunctionTree([
      { path: 'pom.xml', nodeCount: 0 },
      { path: 'Main.java', nodeCount: 5 },
      { path: 'misc/Whatever.java', nodeCount: 2 },
    ])
    expect(tree.modules.map((m) => m.root).sort()).toEqual(['', 'misc'])
    expect(tree.modules.find((m) => m.root === '')?.kind).toBe('server')
  })

  it('框架根目录 pages/、components/ 并回根模块（祖先已判定为 Web 时）', () => {
    const tree = buildFunctionTree([
      { path: 'next.config.js', nodeCount: 0 },
      { path: 'main.js', nodeCount: 3 },
      { path: 'pages/index.tsx', nodeCount: 6 },
      { path: 'pages/about.tsx', nodeCount: 4 },
      { path: 'components/Button.tsx', nodeCount: 5 },
    ])
    expect(tree.modules).toHaveLength(1)
    expect(tree.modules[0]?.root).toBe('')
    expect(tree.modules[0]?.kind).toBe('web')
  })

  it('根上单模块 Java 工程：src/main 不再是独立模块，锚点回到项目根', () => {
    const tree = buildFunctionTree([
      { path: 'pom.xml', nodeCount: 0 },
      { path: 'src/main/java/com/x/DemoApplication.java', nodeCount: 10 },
      { path: 'src/main/java/com/x/service/UserService.java', nodeCount: 8 },
    ])
    expect(tree.modules).toHaveLength(1)
    expect(tree.modules[0]?.root).toBe('')
    expect(tree.modules[0]?.kind).toBe('server')
  })

  it('老 umi 工程：证据对被候选拆开时按虚拟项目根并回（config/config.*.js + src/pages）', () => {
    const tree = buildFunctionTree([
      { path: 'config/config.js', nodeCount: 3 },
      { path: 'config/config.shopDev.js', nodeCount: 2 },
      { path: 'src/pages/Home.js', nodeCount: 20 },
      { path: 'src/modules/Report/List.js', nodeCount: 9 },
      { path: 'src/services/user.js', nodeCount: 8 },
      { path: 'src/components/Btn.js', nodeCount: 5 },
      { path: 'src/models/user.js', nodeCount: 4 },
      { path: 'src/layouts/Basic.js', nodeCount: 3 },
      { path: 'src/locales/en.js', nodeCount: 1 },
      { path: 'public/config.js', nodeCount: 1 },
    ])
    expect(tree.modules).toHaveLength(1)
    const mod = tree.modules[0]
    expect(mod?.root).toBe('')
    expect(mod?.kind).toBe('web')
    const groupFiles = (key: string) => mod?.groups.find((g) => g.key === key)?.files
    expect(groupFiles('ui')).toBe(3)
    expect(groupFiles('business')).toBe(1)
    expect(groupFiles('request')).toBe(1)
    expect(groupFiles('model')).toBe(1)
    expect(groupFiles('config')).toBe(4)
    expect(groupFiles('other')).toBeUndefined()
  })

  it('根目录没有业务文件时 public/ 也能经虚拟项目根并回', () => {
    const tree = buildFunctionTree([
      { path: 'vite.config.ts', nodeCount: 0 },
      { path: 'src/App.vue', nodeCount: 10 },
      { path: 'src/main.ts', nodeCount: 5 },
      { path: 'public/config.js', nodeCount: 2 },
      { path: 'public/lib/pdf.js', nodeCount: 3 },
    ])
    expect(tree.modules).toHaveLength(1)
    expect(tree.modules[0]?.root).toBe('')
    expect(tree.modules[0]?.kind).toBe('web')
    expect(tree.modules[0]?.files).toBe(4)
  })

  it('father/dumi 工具链的库工程判为 library；深层标记不冒充祖先已判定', () => {
    expect(moduleKindOf(['pkg/.fatherrc.ts', 'pkg/src/components/Btn.tsx'])).toBe('library')
    expect(moduleAnchorOf(['pkg/.dumirc.ts'])).toBe('pkg')
    expect(featureRuleOf('library', 'pkg/src/components/Btn.tsx')?.group).toBe('ui')
    expect(featureRuleOf('library', 'pkg/src/lib/util.ts')?.group).toBe('config')
    expect(featureRuleOf('library', 'pkg/src/index.ts')?.group).toBe('entry')
    // 深层子包的 pom 只够判定子包自身，不许把项目根/src 冒充成已判定模块（P1 守卫的虚拟版）
    const tree = buildFunctionTree([
      { path: 'src/main.c', nodeCount: 3 },
      { path: 'src/api/handler.js', nodeCount: 5 },
      { path: 'src/api/pom.xml', nodeCount: 0 },
    ])
    expect(tree.modules.map((m) => m.root).sort()).toEqual(['src', 'src/api'])
  })

})

/*
 * 功能树的审查回归（2026-12-06 自查发现的两个 P0）。
 *
 * 这两条都是「数据看着正常、用起来是坏的」类型：一个模块点不开、一堆临时目录
 * 冒充功能。没有用例就只会在用户手上发现，所以每条都钉死。
 */
describe('功能树：审查回归', () => {
  it('P0-1：散在项目根的文件会聚成 root 为空串的模块（前端必须能进去）', () => {
    const tree = buildFunctionTree([
      { path: 'main.js', nodeCount: 5 },
      { path: 'tool.js', nodeCount: 3 },
      { path: 'app/server.js', nodeCount: 9 },
    ])
    const root = tree.modules.find((m) => m.root === '')
    expect(root, '根目录模块不能被丢掉').toBeTruthy()
    expect(root?.files).toBe(2)
  })

  it('P0-1 守卫：前端用 null 表示「未选」，不能用空串（空串是根模块的合法 root）', () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'client-src', 'index.js'), 'utf8')
    expect(src, '下钻状态的初值必须是 null').toContain('useState({ module: null, group: null, sub: null })')
    expect(src, '不能再用空串判断「未选」').not.toContain("view.module === ''")
    expect(src).not.toContain("view.group === ''")
  })

  it('P0-2：.backup / _临时目录 / 隐藏目录 / 产物目录都进旁支', () => {
    expect(sideKindOf('.backup/a/b.js')).toBe('backup')
    expect(sideKindOf('backup-20261030/c.c')).toBe('backup')
    expect(sideKindOf('_box_analysis/d.py')).toBe('scratch')
    expect(sideKindOf('.graphflow/e.json')).toBe('scratch')
    expect(sideKindOf('asar-out/f.js')).toBe('scratch')
    // 只认顶层：子目录里的 `_internal` 可能是真业务，不能一刀切
    expect(sideKindOf('packages/_internal/g.js')).toBeUndefined()
    expect(sideKindOf('src/_helpers/h.js')).toBeUndefined()
  })

  it('P0-2：这些目录不参与功能统计，也不会变成模块', () => {
    const tree = buildFunctionTree([
      { path: '.backup/a.js', nodeCount: 1 },
      { path: '_tmp/b.js', nodeCount: 1 },
      { path: 'asar-out/app.js', nodeCount: 1 },
      { path: 'real/app.js', nodeCount: 2 },
    ])
    expect(tree.modules.map((m) => m.root)).toEqual(['real'])
    expect(tree.side.backup).toBe(1)
    expect(tree.side.scratch).toBe(2)
  })

  it('P1：浅模块的类型判定不被更深模块的路径污染', () => {
    const tree = buildFunctionTree([
      { path: 'src/main.c', nodeCount: 3 },
      { path: 'src/api/handler.js', nodeCount: 5 },
      { path: 'src/api/pom.xml', nodeCount: 0 },
    ])
    // `src` 只有 main.c → 不是服务端；`src/api` 有 pom.xml → 才是
    expect(tree.modules.find((m) => m.root === 'src')?.kind).toBe('other')
    expect(tree.modules.find((m) => m.root === 'src/api')?.kind).toBe('server')
  })
})

/*
 * 评审回归（2026-12-07）：跨项目临时态必须随「选中的项目」复位。
 *
 * 这三处都是「数据看着正常、动作落到别的项目上」：组件以**固定 key** 挂载，选项目只换
 * props、不卸载组件，所以任何没绑在项目上的临时态都会跨项目存活。它们活在无法进 vitest
 * 的渲染闭包里，只能对源码断言；判据是「复位 effect 存在、且依赖项是项目」——形状变了
 * 就得连用例一起改，这正是要让人看见的那一下。
 */
describe('项目汇总：跨项目临时态必须复位（2026-12-07 评审回归）', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'client-src', 'index.js'), 'utf8')

  it('维护页的「删除索引」二次确认随项目复位', () => {
    expect(src, '确认态没绑项目：切到 B 后点确定会删 B 的索引')
      .toMatch(/setConfirming\(false\)[\s\S]{0,200}\[props\.projectPath\]\)/)
    expect(src, '确认文案没说清是哪个项目').toContain("t('summary.maintenance.confirmUninit', {")
  })

  it('页面级的编辑草稿随选中项目复位（旧进程确认态已删除）', () => {
    expect(src, '切项目时没清编辑草稿：A 的描述会被存到 B')
      .toMatch(/setEditingSummary\(false\)[\s\S]{0,500}\[selectedPath\]\)/)
    expect(src, '旧进程确认态不该再回来').not.toContain('pendingAgentId')
  })

  it('查询页的结果随项目复位，并带请求序号防止旧响应覆盖新结果', () => {
    expect(src, '切项目时没清查询结果：B 的页面上会显示 A 的命中')
      .toMatch(/setHits\(\{ kind: 'idle' \}\)[\s\S]{0,600}\[props\.projectPath\]\)/)
    expect(src, '连按两次回车时旧响应可能覆盖新结果').toContain('searchSeq.current !== seq')
  })

  it('删除索引的确认按钮走宿主 danger 配方（client-lint 按类名识别，改名即盲区）', () => {
    expect(src, '确认按钮不是 danger 类').toContain("className: 'cgs_btnDanger'")
    expect(src, '缺少 danger 配方的样式规则').toContain('.cgs_btnDanger:hover:not(:disabled)')
  })
})

describe('项目汇总：bridge-only 设置与概览', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'client-src', 'index.js'), 'utf8')

  it('全局设置只保留三个开关，并展示桥接状态与阻断原因', () => {
    for (const key of ['summary.checkAnnounce', 'summary.checkGuidance', 'summary.checkMcpIntegration']) {
      expect(src, `缺少开关：${key}`).toContain(`t('${key}')`)
    }
    expect(src).toContain('bridgeStatusView(data.bridge, data.mcpTools, data.blockedReason, t)')
    expect(src).toContain("handlers.patch({ mcpIntegration: value })")
    expect(src).not.toContain('summary.checkPerAgent')
    expect(src).not.toContain('summary.checkShared')
    expect(src).not.toContain('summary.checkBridge')
    expect(src).not.toContain('summary.checkFollow')
    expect(src).not.toContain('handlers.patch({ followSession:')
    expect(src).not.toContain("handlers.patch({ mcpScope:")
  })

  it('概览不再渲染每会话/每项目进程表', () => {
    expect(src).not.toContain('summary.processes')
    expect(src).not.toContain('summary/processes')
    expect(src).not.toContain('cgs_agentRow')
    expect(src).not.toContain('summary.closeProcesses')
  })

  it('当前项目语义改为 GUI 当前项目：按钮文案与提示不涉及 MCP 热切换', () => {
    expect(src).toContain("t('summary.currentProject')")
    expect(src).toContain("t('summary.setCurrent')")
    expect(src).toContain("t('panel.setCurrentTitle')")
    expect(src).toContain("t('btn.setCurrent')")
    expect(src).not.toContain("t('panel.setDefaultTitle')")
    expect(src).not.toContain("t('btn.setDefault')")
  })
})

describe('阶段 4：前端索引决策、边界提示与部分成功反馈守卫', () => {
  const src = readFileSync(new URL('../client-src/index.js', import.meta.url), 'utf8')
  const pureSrc = readFileSync(new URL('../client-src/pure.js', import.meta.url), 'utf8')
  const catalog = src.slice(src.indexOf('dsh-i18n:begin'), src.indexOf('dsh-i18n:end'))
  const NEW_KEYS = [
    'msg.bridgeWarning',
    'status.worktreeBoundary',
    'status.worktreeBoundaryPaths',
    'status.worktreeInit',
    'status.worktreeInitPaths',
    'status.busyNotice',
    'status.incompleteNotice',
    'summary.batchReason.incomplete',
    'summary.batchReason.boundary',
    'summary.maintenance.incompleteHint',
    'summary.maintenance.boundaryHint',
    'summary.maintenance.busyHint',
    'summary.autoIndexOn',
    'summary.autoIndexOff',
  ]

  it('界面不再把 CLI 版本差或 worktreeMismatch 当重建；边界/不完整只展示不给错误动作', () => {
    expect(src).not.toContain('status.reasonBuiltWith')
    expect(src).not.toContain('status.reasonWorktree')
    expect(pureSrc).not.toContain('reasonBuiltWith')
    expect(pureSrc).not.toContain("'status.reasonWorktree'")
    expect(pureSrc).toContain("t('status.worktreeBoundaryPaths'")
    expect(pureSrc).toContain("t('status.incompleteNotice'")
    expect((src.match(/indexStatusNotice\(status, t\)/g) ?? []).length).toBeGreaterThanOrEqual(3)
    expect(src).not.toContain('statusBoundaryIssue')
    expect(src).not.toContain('statusStateNotice')
    expect(src).not.toContain('statusStaleReasons')
    expect(src).not.toContain("boundaryIssue === ''")
    expect(src).not.toContain("stateNotice === ''")
    // 边界问题禁用维护操作，incomplete 不进入重建主按钮/提示
    expect(src).toContain("decision === 'busy' || decision === 'boundary'")
    expect(src).toContain("decision === 'incomplete'")
    expect(src).toContain("decision === 'rebuild' ? 'reindex' : (decision === 'sync' ? 'sync' : '')")
    expect(src).not.toContain('索引可能过期')
  })

  it('bridgeWarning 在卡片 / 汇总维护 / 快速初始化成功时单独展示，不伪装失败也不丢', () => {
    expect((src.match(/bridgeWarningText\(data\)/g) ?? []).length).toBeGreaterThanOrEqual(5)
    expect(src).toContain("t('msg.bridgeWarning'")
    expect(src).toContain("ok ? jsx('p', { className: 'cg_ok', children: ok }) : null")
    expect(src).toContain("warning ? jsx('p', { className: 'cg_warn', children: warning }) : null")
    expect(src).toContain("result.kind === 'ok' && result.warning")
    expect(src).toContain('initMessage.ok === true && initMessage.warning')
    expect(src).toContain('Array.isArray(batch.warnings)')
    expect(src).toContain("(project.name || project.path) + ': ' + t('msg.bridgeWarning', { warning })")
    expect(src).not.toContain("project.name + ': ' + warning")
    expect(pureSrc).toContain('warnings: []')
    expect(pureSrc).toContain('result.warnings.push({ project, warning })')
  })

  it('自动 init 边界与索引策略文案中英齐全、占位符一致且真的接到界面', () => {
    for (const key of NEW_KEYS) {
      const pattern = new RegExp("'" + key.replace(/\./g, '\\.') + "': '", 'g')
      expect(catalog.match(pattern)?.length, key + ' 应有中英两条').toBe(2)
    }
    for (const key of [
      'msg.bridgeWarning',
      'status.worktreeBoundaryPaths',
      'status.worktreeInitPaths',
      'status.incompleteNotice',
      'status.staleWarning',
    ]) {
      const pattern = new RegExp("'" + key.replace(/\./g, '\\.') + "': '([^']*)'", 'g')
      const lines = [...catalog.matchAll(pattern)].map((match) => match[1])
      expect(lines.length, key + ' 应有中英两条').toBe(2)
      const placeholders = (text: string): string[] =>
        [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()
      expect(placeholders(lines[0]), key + ' 中英占位符应一致').toEqual(placeholders(lines[1]))
    }
    expect(src).toContain("data.autoIndex ? t('summary.autoIndexOn') : t('summary.autoIndexOff')")
    expect(catalog).toContain('自动初始化只作用于 Git 仓库 / worktree')
    expect(catalog).toContain('Automatic initialization applies only to Git repositories/worktrees')
    expect(catalog).toContain("'summary.autoIndexOn': '自动索引维护：开启")
    expect(catalog).toContain("'summary.autoIndexOn': 'Automatic index maintenance: on")
  })

  it('状态区唯一提示按 syncDecision 分派；busy 说明不落到 syncHint；批量警告套用已生效外层', () => {
    expect(src).toContain("const statusNotice = statusIsStructured ? indexStatusNotice(status, t) : ''")
    expect((src.match(/const notice = indexStatusNotice\(status, t\)/g) ?? []).length).toBe(2)
    expect(src).toMatch(/decision === 'busy'\s*\? t\('summary\.maintenance\.busyHint'\)/)
    expect(src).toContain("t('msg.bridgeWarning', { warning })")
    expect(catalog).toContain("'summary.batchReason.unindexed': '尚未建立索引'")
    expect(catalog).toContain("'summary.batchReason.unindexed': 'No index yet'")
    expect(catalog).not.toContain('索引已移除')
    expect(catalog).not.toContain('Index removed')
  })

  it('手动 init 提示落 Git 根（非 Git 保留当前目录），且未初始化+worktreeMismatch 指向正确工作树建独立索引', () => {
    expect(catalog).toContain('手动初始化在 Git 仓库 / worktree 的 Git 根创建索引，非 Git 目录落在当前目录')
    expect(catalog).toContain('初始化会往项目里写 .codegraph/（Git 仓库 / worktree 落在其 Git 根，非 Git 目录落在当前目录）')
    expect(catalog).toContain('Manual initialization creates the index at the Git root of a Git repository/worktree, or in the current directory for a non-Git directory.')
    expect(catalog).not.toContain('在本目录跑一次')
    expect(catalog).not.toContain('这个按钮在该目录跑一次')
    expect(catalog).toContain("'status.worktreeInitPaths': '⚠ 当前工作树 {worktree} 还没有自己的索引")
    expect(catalog).toContain('不会借用或删除工作树 {index} 的索引')
    expect(catalog).toContain('在 {worktree} 的 Git 根运行 codegraph init 创建独立索引')
    expect(catalog).toContain("'status.worktreeInit': '⚠ This worktree has no index of its own yet")
    expect(pureSrc).toContain("t('status.worktreeInitPaths'")
    expect(pureSrc).toContain("t('status.worktreeInit'")
    expect(pureSrc).toContain("t('status.busyNotice')")
  })
})

describe('项目回收站：列表状态合并与已移除条目过滤', () => {
  const ready = {
    kind: 'ready',
    projects: [{ path: '/a' }],
    trash: [{ path: '/old', name: 'old' }],
    effectivePath: '/a',
  }

  it('旧服务端缺 trash 时退回 []；已有回收站遇到缺字段响应时保留', () => {
    expect(mergeSummaryListState({ kind: 'loading' }, { projects: [{ path: '/a' }] })).toEqual({
      kind: 'ready', projects: [{ path: '/a' }], trash: [], effectivePath: '',
    })
    const next = mergeSummaryListState(ready, { projects: [{ path: '/a' }, { path: '/b' }] })
    expect(next?.projects).toHaveLength(2)
    expect(next?.trash).toEqual(ready.trash)
    expect(next?.effectivePath).toBe('/a')
  })

  it('remove / restore / purge 用响应里的 trash 更新，并保留原当前项目', () => {
    const responseTrash = [{ path: '/removed', name: 'removed', missing: false, removedAt: 5, reason: 'user' }]
    const next = mergeSummaryListState(ready, { projects: [], trash: responseTrash })
    expect(next?.trash).toEqual(responseTrash)
    expect(next?.projects).toEqual([])
    expect(next?.effectivePath).toBe('/a')
  })

  it('首次加载读 effectivePath / defaultPath；projects 不是数组时返回 null', () => {
    expect(mergeSummaryListState(null, { projects: [], effectivePath: '/x' })?.effectivePath).toBe('/x')
    expect(mergeSummaryListState({ kind: 'loading' }, { projects: [], defaultPath: '/y' })?.effectivePath).toBe('/y')
    expect(mergeSummaryListState(ready, { trash: [] })).toBeNull()
    expect(mergeSummaryListState(ready, null)).toBeNull()
    expect(mergeSummaryListState(ready, { projects: 'bad' })).toBeNull()
  })

  it('已移除条目按 name / path 过滤，空查询返回全部，非法输入安全', () => {
    const trash = [
      { path: '/work/alpha', name: 'Alpha' },
      { path: '/work/beta', name: 'Beta' },
      { path: '/work/gamma', displayName: 'Gamma Display' },
    ]
    expect(filterTrashEntries(trash, '')).toBe(trash)
    expect(filterTrashEntries(trash, '  ')).toBe(trash)
    expect(filterTrashEntries(trash, 'ALP')).toEqual([trash[0]])
    expect(filterTrashEntries(trash, '/work/b')).toEqual([trash[1]])
    expect(filterTrashEntries(trash, 'display')).toEqual([trash[2]])
    expect(filterTrashEntries(trash, 'nope')).toEqual([])
    expect(filterTrashEntries(undefined, 'a')).toEqual([])
    expect(filterTrashEntries('bad', 'a')).toEqual([])
  })
})
