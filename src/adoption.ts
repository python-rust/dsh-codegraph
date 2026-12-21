/**
 * 采纳率统计（ROADMAP P1「采纳率仪表」）：工具归类、汇总与宿主内存采集器。
 *
 * 项目键与注入门禁、项目列表共用 ./project-resolution.js 的解析口径。
 */
import { indexState, resolveIndexedRoot } from './project-resolution.js'

/* ------------------------------------------------------------------ *
 * 采纳率统计（ROADMAP P1「采纳率仪表」）
 *
 * 要回答的问题只有一个：**模型到底有没有用 CodeGraph**。在此之前本插件
 * `inject: []`，一个事件都不接，于是「提示词收紧还是放松」「要不要做前置注入」
 * 全靠感觉——上游那份 benchmark 之所以敢下结论，就是因为它量过。
 *
 * 数据来源用宿主既有的 `session/event`（会话事件流，与 dsh-agent-instructions /
 * dsh-acp 等插件同一个订阅面，属于公开契约），只数 `tool/call`：
 *   - 命中 `mcp__codegraph__*` → 记 codegraph 侧；
 *   - 命中文件探索类工具（grep/glob/read/find…）→ 记 file 侧，作为分母。
 *
 * 为什么只数调用、不数结果、不数 token：这个仪表是**行为采纳率**，不是性能指标。
 * token / 耗时属于 dsh-session-stats 的职责（它已经在做），重复造一份只会两处漂移。
 *
 * 纯函数在前（`foldToolCall` / `summarizeAdoption`），订阅在后的好处：判定逻辑
 * 能直接进 vitest（仓库测试底座只收宿主半体），而不必起一个真会话来验证。
 * ------------------------------------------------------------------ */

/** 一次 tool/call 的归类结果：codegraph / 文件探索 / 其它（不计入分母）。 */
export type ToolCallBucket = 'codegraph' | 'file' | 'other'

/**
 * 文件探索类工具名（**保守**列表，只收「这件事本可以交给 codegraph_explore」的那几个）。
 *
 * 为什么不能把 bash 也算进来：模型用 bash 干的事大部分与代码探索无关（跑测试、
 * 装依赖、git 操作），把它计进分母会把采纳率系统性压低，得出「codegraph 没人用」
 * 的错误结论——而这种错误最难发现，因为数字看起来很正常。
 *
 * 命名按「后缀/子串匹配」处理（`read_file` / `file_read` / `readFile` 都算），
 * 因为各 harness 与自定义工具的命名并不统一。
 */
const FILE_TOOL_PATTERNS = [
  /(^|_)grep($|_)/i,
  /(^|_)glob($|_)/i,
  /find[_ ]?(file|files|by)/i,
  /^find$/i,
  /(^|_)(read|view|open)([_ ]?(file|files|source|code))?$/i,
  /(^|_)list[_ ]?(dir|directory|files)/i,
  /(^|_)search($|_)/i,
]

/**
 * 明确**不算**探索的：媒体 / 网络 / 文档读取，以及任何 web 类工具。
 *
 * 这条是拿真实历史会话量过之后补的：第一版只看「read / search」这些词根，于是
 * `read_image`（248 次）、`read_pdf`、`web_search`（19 次）全被算进了分母——
 * 读一张截图、搜一次网页，跟「本可以交给 codegraph 的代码探索」毫无关系。
 * 全机历史里这一个错误就把分母灌了 11%，把采纳率从 2.2% 压到 2.0%。
 * 判定顺序上它**先于** FILE_TOOL_PATTERNS：宁可漏收（少算分母），不要错收。
 */
const NON_EXPLORATORY_PATTERNS = [
  /web[_ ]?(search|fetch|browse|request)/i,
  /(^|_)(image|img|photo|screenshot)/i,
  /(^|_)(pdf|audio|video|media)/i,
  /^fetch/i,
]

/** codegraph 工具的判定：MCP 命名空间 `mcp__<server>__<tool>`，server 为 codegraph。 */
const CODEGRAPH_TOOL = /^mcp__codegraph(_|__)/i

/**
 * 纯函数：把一次工具调用归类。
 *
 * 判定顺序（每一步都有理由）：
 *   1. codegraph 优先——万一某个自定义工具名两头都沾，宁可记成 codegraph
 *      （少算分母＝对既有实现更保守）；
 *   2. 媒体 / web 类直接判 other，不参与分母；
 *   3. 其余按文件探索模式匹配。
 */
export function bucketToolCall(name: unknown): ToolCallBucket {
  if (typeof name !== 'string' || name.trim() === '') return 'other'
  const trimmed = name.trim()
  if (CODEGRAPH_TOOL.test(trimmed)) return 'codegraph'
  if (NON_EXPLORATORY_PATTERNS.some((pattern) => pattern.test(trimmed))) return 'other'
  if (FILE_TOOL_PATTERNS.some((pattern) => pattern.test(trimmed))) return 'file'
  return 'other'
}

/** 一个项目的采纳率计数：codegraph 调用数 / 文件探索调用数。 */
export interface AdoptionCounts {
  codegraph: number
  /** 宽口径分母：所有文件探索类调用（含 `read`）。 */
  file: number
  /**
   * 窄口径分母：**发现类**调用（grep / glob / search / find / list）。
   *
   * 为什么要单独记：`read` 在真实历史里占绝对的多数（实测 1956 次 vs grep 100 次），
   * 而它多半是「打开我已经知道要改的那个文件」——codegraph 替代的是**找东西**，
   * 不是读一个已知路径。把 read 算进分母等于要求它替代一个它本就不该替代的场景，
   * 采纳率会被永久压到个位数（实测宽口径 2.2% vs 窄口径 28.8%）。
   */
  discovery: number
  /** 其它工具调用（不计入采纳率，但能说明「这个会话到底在干什么」）。 */
  other: number
}

/** 按项目（会话 cwd 解析出的索引根）聚合的表。 */
export type AdoptionTable = Map<string, AdoptionCounts>

export const emptyCounts = (): AdoptionCounts => ({ codegraph: 0, file: 0, discovery: 0, other: 0 })

/**
 * 发现类工具名：真正的「找东西」调用，窄口径采纳率的分母。
 * 与 `FILE_TOOL_PATTERNS` 的区别是这里**排除**了 `read` / `view` / `open`。
 */
const DISCOVERY_TOOL = /^(grep|grep_search|glob|glob_search|search|search_code|code_search|find|find_files|find_by_name|list_dir|list_directory|list_files)$/i

/**
 * 纯函数：把一次工具调用折进表里，返回新的计数（不修改入参）。
 *
 * 为什么按键为「项目根」而不是会话 id：采纳率要回答的是「**这个仓库**里模型用不用
 * codegraph」，而同一个仓库可以有很多会话（换会话、开子 agent、重启宿主）。按会话
 * 分会把数据打散成一堆都不到 10 次的小样本，没有统计意义。项目根的解析口径与
 * 注入门禁、项目列表与采纳率完全一致（`resolveIndexedRoot` 命中祖先索引），所以
 * 「仪表说这个项目已索引」与「提示词确实注入了」永远同步。
 */
export function foldToolCall(
  table: AdoptionTable,
  name: unknown,
  projectKey: string,
): AdoptionTable {
  const bucket = bucketToolCall(name)
  const current = table.get(projectKey) ?? emptyCounts()
  const isDiscovery = typeof name === 'string' && DISCOVERY_TOOL.test(name.trim())
  const next: AdoptionCounts = {
    ...current,
    [bucket]: current[bucket] + 1,
    ...(bucket === 'file' && isDiscovery ? { discovery: current.discovery + 1 } : {}),
  }
  const out = new Map(table)
  out.set(projectKey, next)
  return out
}

/** 一个项目的采纳率摘要（给卡片与 `/metrics` 用）。 */
export interface AdoptionSummary {
  /** 项目键（已索引仓库根；拿不到索引时是会话 cwd）。 */
  project: string
  /** 该项目是否真是有效索引——决定这个项目的数字有没有意义。 */
  indexed: boolean
  codegraph: number
  file: number
  discovery: number
  other: number
  /** 宽口径分母（codegraph + 所有文件探索调用）。 */
  exploratory: number
  /** 窄口径分母（codegraph + 发现类调用）——**这个才是该看的数**。 */
  discoveryTotal: number
  /**
   * 宽口径采纳率：codegraph / exploratory。分母为 0 时 undefined，**不是 0**
   * （「一次都没探索」与「探索了但全用 grep」是两回事）。
   *
   * 注意它通常很低（实测 2.2%），因为 `read` 占了分母的绝大多数——**不要**用它
   * 下结论，用 `discoveryRate`。
   */
  rate?: number
  /** 窄口径采纳率：codegraph / discoveryTotal。实测 28.8%，这才是有效指标。 */
  discoveryRate?: number
}

export function summarizeAdoption(
  project: string,
  counts: AdoptionCounts,
  indexed: boolean,
): AdoptionSummary {
  const exploratory = counts.codegraph + counts.file
  const discoveryTotal = counts.codegraph + counts.discovery
  return {
    project,
    indexed,
    codegraph: counts.codegraph,
    file: counts.file,
    discovery: counts.discovery,
    other: counts.other,
    exploratory,
    discoveryTotal,
    rate: exploratory === 0 ? undefined : counts.codegraph / exploratory,
    discoveryRate: discoveryTotal === 0 ? undefined : counts.codegraph / discoveryTotal,
  }
}

/**
 * 把采纳率拍成一句人话（诊断包用）。
 *
 * CG55：注释此前写的是「卡片与诊断包共用，避免两处文案漂移」——**不成立**：卡片在
 * 浏览器半体，import 不到宿主半体的函数，它用的是 `client-src/pure.js` 的 `adoptionText`
 * （另一份实现）。两份各自有测试，措辞已经开始分叉（空态那句就不一样）。这里是宿主侧
 * 那份，改文案时请同时看 pure.js 的 adoptionText——`test/adoption.test.ts` 里有一条
 * 用例拿同一个 summary 比对两边的**百分比**，数字口径漂了会红，但文案措辞仍需人工同步。
 */
export function describeAdoption(summary: AdoptionSummary): string {
  if (summary.discoveryTotal === 0 && summary.file === 0) {
    return '本次宿主运行期间该项目还没有探索类工具调用（既没用 codegraph，也没用 grep/read 这类）'
  }
  const indexedNote = summary.indexed === false ? '（该项目未索引，这个数字不代表提示词效果）' : ''
  // 窄口径是主口径：`read` 占宽口径分母的绝大多数，用宽口径会得出「codegraph 没用」
  // 的错误结论（实测 2.2% vs 28.8%，见 docs/adoption-audit.md）。
  if (summary.discoveryTotal === 0) {
    return `采纳率：还没有发现类调用（codegraph ${summary.codegraph} 次 / 读取 ${summary.file} 次）${indexedNote}`
  }
  const percent = Math.round((summary.discoveryRate ?? 0) * 100)
  // 宽口径只在与窄口径**不同**时才值得占字符：读取数为 0 时两个口径等价，
  // 再写一遍是纯噪音（诊断包与卡片都是按行读的）。
  const broadNote = summary.file === 0 ? '' : `（宽口径含读取共 ${summary.file} 次，${Math.round((summary.rate ?? 0) * 100)}%）`
  const otherNote = summary.other === 0 ? '' : `（另 ${summary.other} 次其它工具）`
  return `采纳率：codegraph ${summary.codegraph} 次 / 发现类 ${summary.discovery} 次 → ${percent}%${broadNote}${otherNote}${indexedNote}`
}

/* ------------------------------------------------------------------ *
 * 采纳率收集器（有状态的那一半）
 * ------------------------------------------------------------------ */

/** 订阅 `session/event` 时要读的最小会话形状（只用到 cwd）。 */
export interface SessionLike {
  header?: { cwd?: unknown }
}

/** `/metrics` 访问口：路由只读快照。 */
export interface MetricsAccess {
  snapshot(): {
    projects: Record<string, AdoptionCounts>
    summaries: AdoptionSummary[]
    /**
     * 按「是否有效索引」分组的合计（实测结论：必须分组——未索引项目里模型本来
     * 就不该用它，混进来会把整体采纳率拉低且毫无意义。见 docs/adoption-audit.md）。
     */
    grouped: { indexed: AdoptionSummary; unindexed: AdoptionSummary }
    since: number
  }
}

/**
 * 创建采纳率收集器：订阅会话事件、按键归并。
 *
 * 三个刻意的设计取舍：
 *
 *  1. **只在内存里，不落盘**。这是「宿主本次运行」的行为观测，不是审计日志；
 *     落盘会带来隐私问题（工具名 + 项目路径），而它的用途只是回答「现在要不要调
 *     提示词」。宿主重启即归零是可接受的，`since` 会如实告诉卡片起点。
 *  2. **不订阅 `tool/result`**。只数调用次数，不关心成败——采纳率问的是「模型想不
 *     想用」，失败了也是想用（那是另一个问题，由诊断包回答）。
 *  3. **项目键 = 索引根**（`resolveIndexedRoot`），拿不到索引时才退回会话 cwd。
 *     与注入门禁同一口径，所以「仪表说这个项目已索引」与「提示词确实
 *     注入了」不会打架。
 *
 * 事件载荷的读取全部做了防御（`event?.type !== 'tool/call'` 直接 return，`name`
 * 交给 `bucketToolCall` 判空）：`session/event` 是宿主公开契约，但事件表的字段在
 * 版本间有过增补，读数时不该假设形状。
 */
export function createMetricsCollector(): {
  access: MetricsAccess
  attach(ctx: { on(name: string, listener: (...args: unknown[]) => unknown): unknown }): void
} {
  let table: AdoptionTable = new Map()
  const since = Date.now()

  const projectKeyFor = (session: unknown): string => {
    const cwd = (session as SessionLike | undefined)?.header?.cwd
    if (typeof cwd !== 'string' || cwd === '') return '(未知项目)'
    // 已索引 → 归到仓库根；未索引也要记（那些项目恰恰是「该 init」的候选）
    return resolveIndexedRoot(cwd) ?? cwd
  }

  const access: MetricsAccess = {
    snapshot() {
      const projects: Record<string, AdoptionCounts> = {}
      const summaries: AdoptionSummary[] = []
      // 分组合计：只对**有记录**的项目求和，并分别标记 indexed
      const buckets = { indexed: emptyCounts(), unindexed: emptyCounts() }
      for (const [project, counts] of table) {
        projects[project] = counts
        const indexed = indexState(project) === 'indexed'
        summaries.push(summarizeAdoption(project, counts, indexed))
        const target = indexed ? buckets.indexed : buckets.unindexed
        target.codegraph += counts.codegraph
        target.file += counts.file
        target.discovery += counts.discovery
        target.other += counts.other
      }
      // 调用多的排前面：卡片一眼看到最活跃的项目
      summaries.sort((a, b) => b.exploratory - a.exploratory || a.project.localeCompare(b.project))
      return {
        projects,
        summaries,
        grouped: {
          // project 字段在分组视图里是标签而非真实路径
          indexed: summarizeAdoption('（已索引项目）', buckets.indexed, true),
          unindexed: summarizeAdoption('（未索引项目）', buckets.unindexed, false),
        },
        since,
      }
    },
  }

  return {
    access,
    attach(ctx) {
      ctx.on('session/event', (...args: unknown[]) => {
        const session = args[0]
        const event = args[1] as
          | { type?: unknown; name?: unknown; data?: { name?: unknown } }
          | undefined
        if (event === null || typeof event !== 'object') return
        if (event.type !== 'tool/call') return
        /**
         * CG66：工具名在**信封的 `data` 里**，不在顶层：`session/event` 的第二个参数是
         * `SessionEvent` 信封 `{ type, seq, time, data }`，`tool/call` 的载荷
         * （`name` / `arguments` / `turn` / `step`）全在 `event.data` 下。同一订阅面的
         * 消费方都按这个层级读（`dsh-acp`：`event.data.turn`；`dsh-agent-instructions`
         * 只读顶层 `event.type`）。
         *
         * 曾经这里直读顶层 `event.name`——那是个**不存在的字段**，于是每一次真实
         * tool/call 都命中下面那条「畸形事件，宁可少记」的守卫被丢掉，仪表在本机上
         * 永远显示「还没有工具调用记录」。而 `type` **恰恰**在顶层，所以既不报错、
         * 也没有可疑数字：静默归零，最坏的一种错法。
         *
         * 顶层兜底（`?? event.name`）留着：宿主如果把载荷摊平送到这里，也该计上，
         * 而不是让同一个故障换个版本再静默一次。
         */
        const name = event.data?.name ?? event.name
        // 没有可读名字的 tool/call 是**畸形事件**，直接丢弃而不是记进 other：
        // 它会凭空抬高分母（「其它工具」那一列）并让「探索次数」看起来更可信，
        // 而真实原因是事件载荷不对——宁可少记，不要记错。
        if (typeof name !== 'string' || name.trim() === '') return
        table = foldToolCall(table, name, projectKeyFor(session))
      })
    },
  }
}
