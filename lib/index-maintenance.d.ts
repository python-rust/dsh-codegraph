/** `locateIndex` 的最小结构形状：避免本模块反向依赖 index.ts（也便于独立单测）。 */
export interface MaintenanceIndexLookup {
    state: 'indexed' | 'missing' | 'not-a-project';
    projectPath?: string;
}
/** 路径存在时取 realpath（macOS 的 /tmp → /private/tmp），不存在时回落 resolve。 */
export declare function canonicalPath(target: string): string;
export interface GitWorktreeInfo {
    /** realpath 规范化后的工作树根。 */
    root: string;
    /** `.git` 是文件（linked worktree / submodule）而不是目录。 */
    linked: boolean;
}
/**
 * 找到 target 所属 Git 工作树：文件路径从所在目录开始，向上找最近的 `.git`
 * （文件或目录），不跳过 linked worktree 的 `.git` 文件，也不越到主仓根。
 * target 不存在或不在 Git 工作树里返回 undefined。
 */
export declare function findGitWorktree(target: string): GitWorktreeInfo | undefined;
/** 只要 Git 工作树根（不区分是否 linked worktree）。 */
export declare function findGitWorktreeRoot(target: string): string | undefined;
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
/**
 * 读 `status --json` 输出里的过期信号（宿主侧版本）。
 *
 * 为什么要在宿主侧也实现一遍：卡片那侧（`client-src/pure.js` 的 `staleReasons`）只负责
 * **显示**，而自动重建要在宿主里**决策**。两处必须同口径，否则会出现「卡片说还没过期、
 * 宿主偷偷重建」或者反过来。判定刻意保持极简：只看 CLI 自己给的字段。
 *
 * 实测（1.6.0）：`sync` 对「提取器版本落后」这类过期**返回 "Already up to date" 且
 * 不清除信号**——所以过期只能靠 `index` 重建修，不能靠 sync。这正是本函数存在的理由。
 * 实测（1.6.7）：`worktreeMismatch` 顶层是对象 `{worktreeRoot,indexRoot}` 或 `null`，
 * 只认 `=== true` 会漏信号，所以对象 / boolean 两种形状都要识别。
 */
export declare function staleReasonsFromStatus(status: unknown): string[];
/** `status.pendingChanges`（`{added,modified,removed}`）的总数；畸形输入按 0 处理。 */
export declare function pendingChangeCount(status: unknown): number;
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
    /** 安装级配置 autoIndex；false 时跳过自动 init/rebuild（手动路由照常）。 */
    autoIndex: boolean;
    locateIndex: (path: string) => MaintenanceIndexLookup;
    resolveIndexedRoot: (path: string) => string | undefined;
    /** `status --json` 解析结果；CLI / JSON 错误应抛错，由协调器包装。 */
    runStatus: (root: string) => Promise<unknown>;
    runInit: (root: string) => Promise<void>;
    runIndex: (root: string) => Promise<void>;
    /** 阶段 3 的 HEAD 变化处理在维护窗口内使用（有待处理改动时增量 sync）。 */
    runSync: (root: string) => Promise<void>;
    /** 与手动维护共用的串行窗口（index.ts 注入 withBridgeMaintenance）。 */
    maintenance: <T>(work: () => Promise<T>) => Promise<T>;
    now?: () => number;
    cooldownMs?: number;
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
    ensureReady(projectPath: string): Promise<string | undefined>;
    /** 手动 /init、/index 前清对应 root 的冷却（含从子目录 / 符号链接解析到 root）。 */
    clearCooldown(path: string): void;
    /** 清除 path 及其索引根/Git 根（含其下项目）的失败/冷却内存记录；不删除任何文件。 */
    forget(path: string): void;
    /**
     * checkout HEAD commit 变化后的自动维护：grace → 维护窗口内重读 status →
     * 过期全量 index / 有 pendingChanges 增量 sync / 否则跳过。autoIndex=false 时直接跳过。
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
 * 单飞键：`init:<realpath root>` / `fresh:<realpath root>`，同一路径的并发维护共享一个
 * Promise（等待者拿到与首个相同的成功/错误）。失败（含重建后仍过期）写入冷却，
 * 冷却期内同 root 的自动维护直接抛缓存错误；手动入口通过 clearCooldown 解除。
 */
export declare function createIndexMaintenance(deps: IndexMaintenanceDeps): IndexMaintenance;
