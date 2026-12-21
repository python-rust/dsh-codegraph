/**
 * @hyzyn/dsh-codegraph — DSH Web GUI 的 Codegraph 集成插件（宿主半体）。
 *
 * 机制：本插件在宿主进程里调用 `codegraph` CLI，把索引状态、符号搜索、
 * 调用链、影响面等能力暴露成 /api/dsh-codegraph/* 路由；浏览器半体
 * （./client）把这些路由渲染成插件配置里的「Codegraph」卡片。
 *
 * 与 MCP 的关系：MCP 让模型直接调用 codegraph_explore；本插件补上 Web GUI、人工操作
 * （sync/index）和 systemPrompt 自动提示。MCP 只有唯一模式：单例 bridge（一条中性 cwd
 * 上游 + root scope 稳定代理工具，调用必须显式传绝对 projectPath）。旧托管行/挂载模式
 * 已删除；启动时只迁移并停用旧托管行，不再向 profile 写 MCP 行。
 */
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import type { BridgeService, BridgeStatus } from './bridge.js';
import type { ExternalCodegraphRowInfo, FileMigrationSummary, MigrationStatus } from './managed-mcp-migrate.js';
import { findGitWorktreeRoot, indexArgs, initArgs, pendingChangeCount, staleReasonsFromStatus, syncArgs, unlockArgs, uninitArgs } from './index-maintenance.js';
export { findGitWorktreeRoot, indexArgs, initArgs, pendingChangeCount, staleReasonsFromStatus, syncArgs, unlockArgs, uninitArgs, };
export interface Config {
    /** 关闭整个插件（不注册路由、不发布提示、不迁移也不写 profile）。默认开。 */
    enabled?: boolean;
    /** bridge MCP 总开关。默认开；关闭时停止 bridge、不注册 root 代理，但旧行迁移仍执行。 */
    mcpIntegration?: boolean;
    /** GUI/API 当前项目路径（项目列表 / 汇总选择）；MCP 任何路径都不读取它。默认 `process.cwd()`。 */
    defaultPath?: string;
    /** 是否向 agent 注入插件能力公告。默认开。 */
    announceToAgent?: boolean;
    /** 是否向 systemPrompt 注入 CodeGraph 使用指引（CODEGRAPH_START 区块）。默认开。 */
    usageGuidance?: boolean;
    /** codegraph CLI 命令，默认 `codegraph`。 */
    command?: string;
    /** 是否让 AI 写项目描述（默认开）。 */
    summaryAi?: boolean;
    /** 同一项目两次 AI 校准的最小间隔（小时，默认 24）。 */
    summaryIntervalHours?: number;
    /**
     * 查询类命令（status/query/callers/callees/impact/node）的超时毫秒数。
     * 默认 60000。超大仓库上 `status` 的首次数也会变慢，可按需调大。
     * `0` 表示不限时（CG23：以前 0 会被静默回落成 60s）；负数 / NaN 仍回落默认值。
     */
    cliTimeoutMs?: number;
    /**
     * 索引类命令（sync / index）的超时毫秒数，默认 600000（10 分钟）。
     * 单独一档是因为 `codegraph index` 全量重建在大仓库上必然超过查询档的 60s。
     * `0` 表示不限时；超时后进程整树被收（SIGTERM，3s 后升级 SIGKILL，CG05）。
     */
    indexTimeoutMs?: number;
    /**
     * 是否给 `codegraph index` 追加 `--force`。默认关。
     * CLI 拒绝把家目录 / 文件系统根当项目索引，显式 `--force` 才继续。
     */
    indexForce?: boolean;
    /**
     * bridge 自动索引维护（阶段 2，安装级非 volatile 配置）。默认**开**：
     *   - 显式 projectPath 指向未索引的 Git 仓库 / linked worktree 时自动执行
     *     `codegraph init --yes --local-only -- <root>`；
     *   - 已索引 root 出现过期信号时自动全量 `codegraph index -- <root>`（不带 --force）。
     * 关闭后自动 init/rebuild 不写盘（手动 /init、/index 等入口照常）。
     */
    autoIndex?: boolean;
}
/**
 * 运行时 Config schema——DSH ≥0.1.7 起它**同时就是本插件的 settings 存储**：
 * `settings.describe()` 读的就是它解析出的值，`settings.update(entryId, patch)` 把
 * 用户在卡片上的改动合并进当前 profile 的 patch 用户层。
 *
 * 标 `.volatile()` 的字段是「卡片可改、且要求不重挂插件即生效」的那些：settings
 * 只允许写 volatile 路径，而 loader 对 volatile-only 变更会原地更新配置引用并发
 * `loader/volatile-update`（插件自己订阅重读，见 @hyzyn/dsh-kit 的 settingsEntryScope）。
 * 安装级旋钮（command / 超时 / indexForce / summaryAi / summaryIntervalHours / autoIndex / enabled）刻意保持非 volatile：
 * 它们只在挂载时生效，改动应走一次正常重挂。
 * 旧字段（`mcpScope` / `followSession` / `maxMcpProcesses` / `idleRecycleMinutes` /
 * `autoReindex`）已从 schema 删除；Schemastery 对未知键保持宽松，profile 里的旧键会被
 * 忽略而不阻断加载。
 */
export declare const Config: z;
/** 一次 tool/call 的归类结果：codegraph / 文件探索 / 其它（不计入分母）。 */
export type ToolCallBucket = 'codegraph' | 'file' | 'other';
/**
 * 纯函数：把一次工具调用归类。
 *
 * 判定顺序（每一步都有理由）：
 *   1. codegraph 优先——万一某个自定义工具名两头都沾，宁可记成 codegraph
 *      （少算分母＝对既有实现更保守）；
 *   2. 媒体 / web 类直接判 other，不参与分母；
 *   3. 其余按文件探索模式匹配。
 */
export declare function bucketToolCall(name: unknown): ToolCallBucket;
/** 一个项目的采纳率计数：codegraph 调用数 / 文件探索调用数。 */
export interface AdoptionCounts {
    codegraph: number;
    /** 宽口径分母：所有文件探索类调用（含 `read`）。 */
    file: number;
    /**
     * 窄口径分母：**发现类**调用（grep / glob / search / find / list）。
     *
     * 为什么要单独记：`read` 在真实历史里占绝对的多数（实测 1956 次 vs grep 100 次），
     * 而它多半是「打开我已经知道要改的那个文件」——codegraph 替代的是**找东西**，
     * 不是读一个已知路径。把 read 算进分母等于要求它替代一个它本就不该替代的场景，
     * 采纳率会被永久压到个位数（实测宽口径 2.2% vs 窄口径 28.8%）。
     */
    discovery: number;
    /** 其它工具调用（不计入采纳率，但能说明「这个会话到底在干什么」）。 */
    other: number;
}
/** 按项目（会话 cwd 解析出的索引根）聚合的表。 */
export type AdoptionTable = Map<string, AdoptionCounts>;
export declare const emptyCounts: () => AdoptionCounts;
/**
 * 纯函数：把一次工具调用折进表里，返回新的计数（不修改入参）。
 *
 * 为什么按键为「项目根」而不是会话 id：采纳率要回答的是「**这个仓库**里模型用不用
 * codegraph」，而同一个仓库可以有很多会话（换会话、开子 agent、重启宿主）。按会话
 * 分会把数据打散成一堆都不到 10 次的小样本，没有统计意义。项目根的解析口径与
 * 注入门禁、项目列表与采纳率完全一致（`resolveIndexedRoot` 命中祖先索引），所以
 * 「仪表说这个项目已索引」与「提示词确实注入了」永远同步。
 */
export declare function foldToolCall(table: AdoptionTable, name: unknown, projectKey: string): AdoptionTable;
/** 一个项目的采纳率摘要（给卡片与 `/metrics` 用）。 */
export interface AdoptionSummary {
    /** 项目键（已索引仓库根；拿不到索引时是会话 cwd）。 */
    project: string;
    /** 该项目是否真是有效索引——决定这个项目的数字有没有意义。 */
    indexed: boolean;
    codegraph: number;
    file: number;
    discovery: number;
    other: number;
    /** 宽口径分母（codegraph + 所有文件探索调用）。 */
    exploratory: number;
    /** 窄口径分母（codegraph + 发现类调用）——**这个才是该看的数**。 */
    discoveryTotal: number;
    /**
     * 宽口径采纳率：codegraph / exploratory。分母为 0 时 undefined，**不是 0**
     * （「一次都没探索」与「探索了但全用 grep」是两回事）。
     *
     * 注意它通常很低（实测 2.2%），因为 `read` 占了分母的绝大多数——**不要**用它
     * 下结论，用 `discoveryRate`。
     */
    rate?: number;
    /** 窄口径采纳率：codegraph / discoveryTotal。实测 28.8%，这才是有效指标。 */
    discoveryRate?: number;
}
export declare function summarizeAdoption(project: string, counts: AdoptionCounts, indexed: boolean): AdoptionSummary;
/**
 * 把采纳率拍成一句人话（诊断包用）。
 *
 * CG55：注释此前写的是「卡片与诊断包共用，避免两处文案漂移」——**不成立**：卡片在
 * 浏览器半体，import 不到宿主半体的函数，它用的是 `client-src/pure.js` 的 `adoptionText`
 * （另一份实现）。两份各自有测试，措辞已经开始分叉（空态那句就不一样）。这里是宿主侧
 * 那份，改文案时请同时看 pure.js 的 adoptionText——`test/adoption.test.ts` 里有一条
 * 用例拿同一个 summary 比对两边的**百分比**，数字口径漂了会红，但文案措辞仍需人工同步。
 */
export declare function describeAdoption(summary: AdoptionSummary): string;
/**
 * 目标目录的索引状态：
 *   - `indexed`：本目录或某个祖先（到 git 根为止）有带索引库的 `.codegraph/`；
 *   - `missing`：一路上（到 git 根 / 文件系统根为止）连 `.codegraph/` 都没有；
 *   - `not-a-project`：路上第一个 `.codegraph/` 存在却没有索引库——最典型的就是
 *     **家目录**（`~/.codegraph` 是 codegraph CLI 的安装目录）。
 */
export type IndexState = 'indexed' | 'missing' | 'not-a-project';
/** locateIndex 的结果：状态 + 命中的项目根（只有 indexed 才有）。 */
export interface IndexLookup {
    state: IndexState;
    /** 持有 .codegraph/ 索引库的目录（可能是 path 本身，也可能是祖先）。 */
    projectPath?: string;
}
/**
 * 判定项目索引，并把命中根一起带出来（CG02）。
 *
 * 两件事都不能只看「本目录有没有 `.codegraph/`」：
 *
 * 1. **向上解析**：CLI 自己从 `--path` 向上找 `.codegraph/`（`codegraph status --json
 *    -- packages/codegraph` 实测返回 `projectPath=<仓库根>`、`initialized:true`）。旧的
 *    只看本目录实现让 monorepo 子目录里的会话永远判定「未索引」：旧版本会永久回落、
 *    「设为默认项目」回 400 还诱导用户在子目录里再 init 一份嵌套索引、卡片同一屏先说
 *    「已索引」又说「不是有效索引」。现在与 CLI 同口径：从 path 向上走到**git 根为止**
 *    （没有 .git 就走到文件系统根），命中第一个带索引库的 `.codegraph/` 即 indexed，
 *    根就是那个目录。CLI 从项目根向上找得到，从子目录向上也找得到，两边等价。
 * 2. **不能把家目录算成项目**：codegraph CLI 的安装目录就是 `~/.codegraph`（`current ->
 *    versions/<v>`、`bundles/`、`codegraph.lock`，没有任何 .db）。按目录存在判会把
 *    MCP 的 cwd 钉在家目录上并报告一切正常，而 `codegraph status --json -- ~` 实际
 *    返回 `initialized:false`。所以一路向上遇到第一个 `.codegraph/`（不管有没有库）
 *    就停——它是 CLI 的停止点：有库 → indexed；没库 → not-a-project。
 *
 * 读目录失败（权限等）按「此处没有」处理继续向上——宁可不动现有 cwd，也不把好配置改坏。
 */
export declare function locateIndex(path: string): IndexLookup;
/** 只取状态的便捷形式（既有导出，保持签名不变）。 */
export declare function indexState(path: string): IndexState;
/**
 * 命中已索引时返回项目根（可能向上跳了几级），否则 undefined。
 * 「设为默认项目」的祖先判定与 init/index 路由都用根：在子目录里操作不会把索引钉在半山腰（CG02）。
 */
export declare function resolveIndexedRoot(path: string): string | undefined;
/** 旧托管行迁移结果摘要（/default-path、/diagnose 对外 DTO）。 */
export interface MigrationSummary {
    status: MigrationStatus;
    changed: boolean;
    patchFile: string;
    homeLayerFile?: string;
    files: FileMigrationSummary[];
    externalRow?: ExternalCodegraphRowInfo;
    error?: string;
    warnings: string[];
}
/** 解析后的 CLI 旋钮：超时 / 命令 / index 的 --force。 */
export interface CliResolved {
    command: string;
    cliTimeoutMs: number;
    indexTimeoutMs: number;
    indexForce: boolean;
}
/**
 * 纯函数：把插件配置规范化成 CLI 调用参数。
 * `command` 去空白后为空则回落 `codegraph`；超时只认非负有限数（0 = 不限时）；
 * `indexForce` 只认严格的 `true`（避免 `"false"` 之类的字符串被当成真）。
 */
export declare function resolveCliConfig(config?: Config): CliResolved;
/**
 * worktree 清理订阅与 bridge 生命周期（scheduled 释放上游 / removed 清理残留 / final 后
 * 恢复 bridge）是否允许装配。bridge 是唯一 MCP 模式，只跟两个总开关有关；
 * autoIndex 只约束自动初始化/重建与 HEAD 自动写盘，不约束 worktree removed 的残留索引清理。
 */
export declare function bridgeLifecycleAllowed(input: {
    enabled?: boolean;
    mcpIntegration?: boolean;
}): boolean;
/**
 * 阶段 3：checkout HEAD watcher 与 HEAD 变化后的自动 index/sync 是否允许运行。
 * 在 bridgeLifecycleAllowed 基础上额外要求 autoIndex !== false（autoIndex=false 时绝不
 * 自动 index / sync）。worktree removed 的残留索引清理属于清理动作，不受此门禁影响。
 */
export declare function checkoutWatcherAllowed(input: {
    enabled?: boolean;
    mcpIntegration?: boolean;
    autoIndex?: boolean;
}): boolean;
/**
 * `codegraph files` 参数（P2）。只读：列索引里的文件结构。
 * `--json` 走结构化输出，卡片按行渲染；`--filter` / `--pattern` / `--max-depth`
 * 都是 CLI 自带的旋钮，透传即可（不替用户做取舍）。
 */
export declare function filesArgs(cwd: string, options?: {
    filter?: string;
    pattern?: string;
    maxDepth?: number;
}): string[];
/**
 * 这条索引边是不是「按名字猜」的（弱边）。
 *
 * 用途：需要区分「精确解析出来的依赖」与「索引兜底猜出来的同名绑定」时用（例如
 * 反向依赖/影响面的可信度标注）。判据只读 `edges.metadata` 里的 `confidence` /
 * `resolvedBy`，随索引版本走、不需要维护方法名表——实测按名字表判两头都不准：
 * 漏掉 `selectOne`，又误伤 0.9 精确解析的同名调用。
 *
 * 解析不出来（老索引没这字段、JSON 坏了）一律当**强边**：宁可漏标，也不能把真依赖
 * 说成猜的——那会让用户白白去核对一次。
 */
export declare function isWeakEdge(metadata: string | null | undefined): boolean;
/**
 * `codegraph context` 参数（P2）：为一个任务话题组装上下文（相关符号 + 关系 + 代码块）。
 * 与 `explore` 的区别是它面向「一个任务」而不是「一个区域」。
 */
export declare function contextArgs(cwd: string, task: string, options?: {
    maxNodes?: number;
}): string[];
/**
 * `codegraph explore` 参数（P2）：旗舰子命令，与 MCP 的 `codegraph_explore` 同输出。
 * 卡片补它是因为**模型**那条路走 MCP、而人在卡片上此前够不着同一个能力。
 */
export declare function exploreArgs(cwd: string, query: string, options?: {
    maxFiles?: number;
}): string[];
export { escapeArgument, escapeCommand, taskkillArgs, windowsCommandLine } from '@hyzyn/dsh-kit';
/** 一次调用的结局：成功带 stdout，失败带错误。 */
export type CliRunOutcome = {
    ok: true;
    stdout: string;
} | {
    ok: false;
    error: Error;
};
/**
 * 收尾判定（纯函数，便于覆盖「超时与 close 竞态」）。
 *
 * 为什么必须显式带 `timedOut`：超时时我们先置标志再收进程树，而被杀的子进程会先
 * 触发 `close`——不认这个标志的话，close 分支会抢先以「Command failed: …」结案，
 * `cliErrorMessage` 就认不出超时，卡片报的错也不会点名 `cliTimeoutMs` /
 * `indexTimeoutMs`（Windows CI 上实测到的就是这个）。反过来，**非**超时的信号死亡
 * （被用户 / OOM 杀掉）不会进这个分支，卡片也就不会谎报「超时」。
 */
export declare function settleCliRun(input: {
    command: string;
    args: string[];
    timeoutMs: number;
    timedOut: boolean;
    code: number | null;
    stdout: string;
    stderr: string;
}): CliRunOutcome;
/** CLI 探测结果：只判真假的实现会丢掉 ENOENT / 非零退出 / 超时的区别，卡片只能猜原因。 */
export interface CliProbeResult {
    ok: boolean;
    /** 失败原因原文（已截断）；ok 时为 undefined。 */
    error?: string;
    /** 本次探测的时刻（epoch ms）：卡片据此显示「上次探测」，也让「重新探测」有可见反馈。 */
    at: number;
    /**
     * `true` = 超时这类「**没探明白**」的失败：命令可能只是还没轮到 CPU（宿主启动争抢，
     * CG65），调用方应留在「探测未落地」态并按重试梯子补探，而不是判死。
     * 缺省 = 确定性失败（ENOENT / cmd.exe 报错 / 非零退出），重试无意义，按不可用处理。
     * 判据是运行器置的 `timedOut` 显式标记（CG22），不做报错文案匹配——平台无关。
     */
    inconclusive?: boolean;
}
/**
 * 路由侧对探测状态的访问口。
 *
 * 为什么是「可重跑的探测」而不是一个 `() => boolean`：探测结果原先在插件挂载时锁存，
 * 于是卡片上「刷新本卡片重试」这句指引**在服务端不可能生效**——刷新只是再读一次同一个
 * 缓存，用户会一直刷到怀疑人生。显式给一个 reprobe 入口，语义比在 GET 里偷偷重探清楚
 * （GET 不该有副作用：重探会顺带增删 systemPrompt section）。
 */
export interface CliProbeAccess {
    /**
     * 当前结果：available 为 undefined 表示还没探测完（JSON 里会整个字段消失）——
     * CG65 起这也覆盖「超时后的重试窗口」：超时不判死，状态退回未落地直到梯子
     * 补探出结论。false 只来自确定性失败，或梯子穷尽后按不可用收敛。
     */
    get(): {
        available: boolean | undefined;
        error: string | undefined;
        at: number | undefined;
    };
    /** 立刻重跑一次探测，并把结果同步给 systemPrompt 门禁。 */
    reprobe(): Promise<CliProbeResult>;
}
/**
 * 探测调度的注入口（CG65）：只供测试把单次超时 / 重试延迟调小到可断言的量级，
 * 生产走 `CLI_PROBE_TIMEOUT_MS` / `PROBE_RETRY_DELAYS_MS` 默认值。刻意**不进
 * Config**——它们不是用户档位，理由见那两个常量上的注释。
 */
export interface ProbeTuning {
    /** 单次探测的超时毫秒数。 */
    probeTimeoutMs?: number;
    /** 超时后的自动重试延迟（毫秒）序列；长度即重试次数上限。 */
    probeRetryDelaysMs?: number[];
}
/** 登记表里的一项（给卡片用）。 */
export interface ProjectEntry {
    /** 索引所在的仓库根（不是会话 cwd——monorepo 子目录会归到根）。 */
    path: string;
    /** 目录名（`basename(path)`）：项目汇总左栏把它当显示名，省掉前端再切一次。 */
    name: string;
    /** 已索引 / 未索引（后者也列，但标出来，因为「一键切换」对它是无效操作）。 */
    indexed: boolean;
    /** 多久之前见过它（毫秒）——列表按这个排序，「最近用过的」在最上面。 */
    seenAgoMs: number;
    /** 最近一次是**怎么**被看到的（排障用，也解释它为何在列表里）。 */
    via: string;
    /**
     * 用户手动隐藏（PS1 列表项级开关）。
     *
     * 隐藏只影响**左栏是否列出**：注册记录、`seenAgoMs`、索引本身都不动——所以它是可逆的，
     * 在全局设置里能勾回来。不要把它实现成「从注册表删掉」：那样用户没有恢复入口，
     * 只能去删 `codegraph-projects.json`。
     */
    hidden: boolean;
    /** AI 写的「这个项目在做什么」；没有时前端退回规则句。 */
    summary?: ProjectSummary;
    /**
     * 用户自定义的项目名（维护页可改）。空 = 用目录名。
     *
     * 只影响**显示**：注册表的键始终是路径，所以改名不会让项目「换一个」，
     * 也不会影响索引、挂载与会话匹配。
     */
    displayName?: string;
}
/** AI 生成的项目描述（一句话）。 */
export interface ProjectSummary {
    /** 一句话，中文，≤ 60 字。 */
    text: string;
    /** 生成时刻（毫秒）。 */
    at: number;
    /** 生成用的模型，`provider/model` 形式（界面显示「由 X 生成」）；手改时为 `manual`。 */
    model: string;
    /**
     * 生成时依据的材料摘要（文件数 / 上次索引时间）——用来判断「这份描述是否已经过时」，
     * 也是排障时「它当时看到了什么」的唯一线索。
     */
    basis: {
        fileCount: number;
        lastIndexed: string;
    };
    /**
     * 来源：`ai` = 自动校准；`manual` = 用户手改。
     *
     * `manual` 会被自动校准**跳过**——否则用户刚写的那句话会在下一次后台生成时被覆盖掉，
     * 看起来就像「改了又变回去」。
     */
    source: 'ai' | 'manual';
}
/** 一个项目「写给模型看」的事实快照。字段全部来自本地目录与 codegraph status。 */
export interface ProjectFacts {
    path: string;
    name: string;
    /** 顶层目录名 + 该目录里探测到的构建文件（判断子系统技术栈）。 */
    topDirs: Array<{
        name: string;
        manifests: string[];
    }>;
    /** 顶层散落文件数（不算子目录里的）——用来识别「杂物间」。 */
    looseFiles: number;
    /** 顶层探测到的构建文件。 */
    manifests: string[];
    /** README 首段（已截断）。 */
    readme: string;
}
/**
 * 读项目的「外形事实」：顶层目录、构建文件、README 首段。
 *
 * 刻意**不递归**：只 stat 顶层条目（一个项目通常几十个），成本固定在毫秒级。
 * 递归扫会在大仓库上变成一次遍历几万文件，而这个描述是后台任务，不该占 IO。
 */
export declare function readProjectFacts(projectPath: string, name: string): ProjectFacts;
/**
 * 组装「让模型写一句项目描述」的提示词。
 *
 * 输出要求写死在 system 里而不是 user：模型对 system 的服从度更高，而这条约束
 * （一句话、≤60 字、不编造业务）是唯一影响可用性的东西。
 */
export declare function buildSummaryMessages(facts: ProjectFacts, status: {
    fileCount?: unknown;
    nodeCount?: unknown;
    edgeCount?: unknown;
    languages?: unknown;
}): {
    system: string;
    user: string;
};
/** `/metrics` 访问口：路由只读快照。 */
export interface MetricsAccess {
    snapshot(): {
        projects: Record<string, AdoptionCounts>;
        summaries: AdoptionSummary[];
        /**
         * 按「是否有效索引」分组的合计（实测结论：必须分组——未索引项目里模型本来
         * 就不该用它，混进来会把整体采纳率拉低且毫无意义。见 docs/adoption-audit.md）。
         */
        grouped: {
            indexed: AdoptionSummary;
            unindexed: AdoptionSummary;
        };
        since: number;
    };
}
/** 路由读取 bridge / 迁移状态的最小访问口（由 apply 闭包提供）。 */
export interface BridgeRuntimeInfo {
    bridge: BridgeService;
    migration?: MigrationSummary;
    blockedReason?: string;
    /** 首次迁移完成（成功/阻断/跳过）后 resolve；GET 状态接口可等待它。 */
    waitForMigration: () => Promise<void>;
}
/** 「这个会话能拿到几个 codegraph 工具」的如实回答（bridge-only）。 */
export interface McpToolState {
    /** 一个会话能拿到的 `mcp__codegraph__*` 工具数。 */
    tools: number;
    /** 一句话解释为什么是这个数（卡片直接渲染，不用再拼）。 */
    reason: string;
    /** 拿不到工具时的下一步（有工具时缺省）。 */
    nextStep?: string;
}
export interface DescribeMcpToolStateInput {
    /** bridge 状态快照（state / registeredTools / error）。 */
    bridge?: BridgeStatus;
    /** 旧托管行迁移阻断原因（external-row / parse-error / write-error）。 */
    blockedReason?: string;
    /** bridge 总开关（settings: mcpIntegration）。 */
    mcpIntegration?: boolean;
    /** 插件总开关（config: enabled）。 */
    enabled?: boolean;
}
export declare function describeMcpToolState(input: DescribeMcpToolStateInput): McpToolState;
export declare const name: string, inject: string[] | undefined, apply: (ctx: Context, config?: Config | undefined) => void;
