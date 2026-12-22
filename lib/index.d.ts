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
import { indexArgs, initArgs, pendingChangeCount, staleReasonsFromStatus, syncArgs, unlockArgs, uninitArgs } from './index-maintenance.js';
export { contextArgs, exploreArgs, filesArgs } from './project-routes.js';
export { findGitWorktreeRoot } from './project-resolution.js';
export { indexArgs, initArgs, pendingChangeCount, staleReasonsFromStatus, syncArgs, unlockArgs, uninitArgs, };
export { bucketToolCall, describeAdoption, emptyCounts, foldToolCall, summarizeAdoption } from './adoption.js';
export type { AdoptionCounts, AdoptionSummary, AdoptionTable, MetricsAccess, ToolCallBucket } from './adoption.js';
export type { ProjectEntry, ProjectSummary, RestoreResult, TrashEntry } from './project-registry.js';
export { buildSummaryMessages, readProjectFacts } from './project-summary.js';
export type { ProjectFacts } from './project-summary.js';
export { indexState, locateIndex, resolveIndexedRoot } from './project-resolution.js';
export type { IndexLookup, IndexState } from './project-resolution.js';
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
export { escapeArgument, escapeCommand, taskkillArgs, windowsCommandLine } from '@hyzyn/dsh-kit';
export type { CliRunOutcome } from './cli-process.js';
export { settleCliRun } from './cli-process.js';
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
/** 路由读取 bridge / 迁移状态的最小访问口（由 apply 闭包提供）。 */
export interface BridgeRuntimeInfo {
    bridge: BridgeService;
    migration?: MigrationSummary;
    blockedReason?: string;
    /** 首次迁移完成（成功/阻断/跳过）后 resolve；GET 状态接口可等待它。 */
    waitForMigration: () => Promise<void>;
    /** 观察信号：checkout watcher 当前保留的 root 数（确认新版接线已生效）。 */
    watchedRoots?: () => number;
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
