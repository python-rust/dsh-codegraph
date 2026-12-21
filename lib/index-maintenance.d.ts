import type { IndexLookup } from './project-resolution.js';
export { ancestorIndexAboveGitRoot, canonicalPath, findGitWorktree, findGitWorktreeRoot, indexState, locateIndex, resolveIndexedRoot, } from './project-resolution.js';
export type { GitWorktreeInfo, IndexLookup, IndexState } from './project-resolution.js';
/** 旧名称兼容：locateIndex 的返回形状。 */
export type { IndexLookup as MaintenanceIndexLookup } from './project-resolution.js';
export { assessIndexStatus, cacheableAssessment, headWindowNeeded, indexStateOfStatus, pendingChangeCount, pendingRepairCount, staleReasonsFromStatus, worktreeMismatchFromStatus, worktreeMismatchSignal, } from './index-policy.js';
export type { IndexStatusAssessment, IndexStatusDecision } from './index-policy.js';
/**
 * `codegraph sync` 参数。`--` 之后的路径位在 commander 里按位置参数解析，
 * 因此路径带 `-` 开头也安全。
 */
export declare function syncArgs(cwd: string): string[];
/**
 * `codegraph index` 参数。`--force` 必须排在 `--` 之前（`--` 之后一律按位置参数
 * 处理）；顶层 help 把它藏起来了，但 `codegraph index --help` 里在。
 */
export declare function indexArgs(cwd: string, force: boolean): string[];
/**
 * `codegraph unlock` 参数：清掉挡住索引的陈旧锁文件。
 *
 * CLI 语义（1.6.0 实测）：没有锁时 exit 0 + "No stale lock files found"，有锁时删除
 * `codegraph.lock` 一类产物。**幂等**，所以卡片可以放心地把它当成一个普通按钮。
 */
export declare function unlockArgs(cwd: string): string[];
/**
 * `codegraph uninit` 参数（P2）：删除 `.codegraph/`。
 *
 * **必须带 `-f`**：实测不带 `-f` 时 CLI 会问 `Continue? (y/N)`，运行器没有 TTY、
 * 读到 EOF 就**中止且不删除**（安全但无效）。所以确认这一步由卡片负责（两步确认），
 * CLI 侧一律 `-f`。
 */
export declare function uninitArgs(cwd: string): string[];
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
export declare function initArgs(cwd: string): string[];
export type IndexMaintenanceAction = 'init' | 'index' | 'status' | 'sync';
export type IndexMaintenanceInFlight = 'init' | 'index' | 'sync' | 'head';
export interface IndexMaintenanceFailure {
    action: IndexMaintenanceAction;
    root: string;
    path: string;
    at: number;
    /** 可读错误正文（含动作、路径、CLI stderr 尾部），不含动态冷却倒计时。 */
    message: string;
    stderrTail?: string;
}
export interface IndexMaintenanceState {
    root: string;
    autoIndex: boolean;
    inFlight?: IndexMaintenanceInFlight;
    cooldownUntil?: number;
    cooldownRemainingMs?: number;
    lastFailure?: IndexMaintenanceFailure;
}
export interface IndexMaintenanceLogger {
    log(message: string): void;
    warn(message: string): void;
}
export interface IndexMaintenanceDeps {
    /** 安装级配置 autoIndex；false 时跳过自动 init/rebuild/自动 status（手动路由照常）。 */
    autoIndex: boolean;
    locateIndex: (path: string) => IndexLookup;
    resolveIndexedRoot: (path: string) => string | undefined;
    /** `status --json` 解析结果；CLI / JSON 错误应抛错，由协调器包装。 */
    runStatus: (root: string, signal?: AbortSignal) => Promise<unknown>;
    runInit: (root: string, signal?: AbortSignal) => Promise<void>;
    runIndex: (root: string, signal?: AbortSignal) => Promise<void>;
    /** HEAD 变化处理/维护窗口内使用（待修复引用与改动走增量 sync）。 */
    runSync: (root: string, signal?: AbortSignal) => Promise<void>;
    /** 与手动维护共用的串行窗口（index.ts 注入协调器 run(root, work, signal)）。 */
    maintenance: <T>(work: (signal?: AbortSignal) => Promise<T>, root: string, signal?: AbortSignal) => Promise<T>;
    now?: () => number;
    cooldownMs?: number;
    /** 成功校验缓存 TTL（默认 20s，落在 15–30s 区间）；0 关闭缓存。 */
    statusCacheTtlMs?: number;
    /** 成功校验缓存条目上限（默认 128，LRU）。 */
    statusCacheMaxEntries?: number;
    /** HEAD 变化后的 grace（让上游 1.6.7 自带的 checkout auto-sync 先完成），默认 1000ms；测试可设 0。 */
    headGraceMs?: number;
    /** 测试注入的等待（HEAD grace）；默认 setTimeout。 */
    sleep?: (ms: number) => Promise<void>;
    /**
     * HEAD 自动维护的运行门禁（阶段 3）：index.ts 传入「watcherGate 仍开且目标 worktree
     * 不在清理 pending」。在 grace 结束、进入维护窗口前、拿到维护窗口后各检查一次；
     * 返回 false 时静默跳过本轮（不写 lastFailure / 冷却）。
     */
    canRunHeadMaintenance?: (root: string) => boolean;
    logger?: IndexMaintenanceLogger;
    onStateChange?: () => void;
}
export interface IndexMaintenance {
    readonly autoIndex: boolean;
    /** 工具代理调用前的自动准备钩子；返回解析出的 indexed root（未索引且 autoIndex=false 时为 undefined）。 */
    ensureReady(projectPath: string, signal?: AbortSignal): Promise<string | undefined>;
    /** 手动 /init、/index 前清对应 root 的冷却（含从子目录 / 符号链接解析到 root）。 */
    clearCooldown(path: string): void;
    /** 清除 path 及其索引根/Git 根（含其下项目）的失败/冷却记录与校验缓存；不删除任何文件。 */
    forget(path: string): void;
    /**
     * 使成功校验缓存失效：传 path 清该路径/索引根/Git 根及子项；不传清全部。
     * 手动维护、清理事件、watcher 回收、bridge 状态变化与 HEAD 变化都应调用。
     */
    invalidate(path?: string): void;
    /**
     * checkout HEAD commit 变化后的自动维护：grace → 窗外只读预检 → 有明确
     * rebuild/sync 需求才入维护窗口并重读 status 确认。autoIndex=false 时只清缓存。
     */
    handleHeadChange(root: string): Promise<void>;
    /** 单个 root 的维护状态（失败 / 冷却 / 进行中），供 /diagnose、卡片与测试读取。 */
    state(root: string): IndexMaintenanceState;
    /** 所有有记录的 root 的状态。 */
    states(): IndexMaintenanceState[];
}
/**
 * 创建自动索引维护协调器。
 *
 * 单飞键：`init:<realpath root>` / `fresh:<realpath root>` / `head:<realpath root>`，
 * 同一路径的并发维护共享一个底层操作；每个等待者各自支持 AbortSignal，一个取消不会
 * 中断仍有需求者的操作，只有所有等待者都取消才中止底层信号。取消不写失败冷却。
 */
export declare function createIndexMaintenance(deps: IndexMaintenanceDeps): IndexMaintenance;
