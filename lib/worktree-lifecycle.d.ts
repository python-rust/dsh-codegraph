/**
 * 阶段 3：DSH worktree 清理生命周期（worktree/cleanup 事件）。
 *
 * DSH 0.3.0-rc.4 的 worktree/cleanup 事件形状（dsh-experimental-worktree）：
 *   { sessionId?, path, cleanup: { revision, status } }
 * status ∈ { scheduled, removed, retained, failed }。DSH 用同步 emit，不 await 监听器；
 * scheduled 之后的 worktree removal 与插件关闭上游是并发的——插件只能在收到 scheduled
 * 后尽快登记 pending（阻断该路径的 MCP preflight）并启动共享维护窗口关闭唯一上游，不能
 * 声称「先于 emit 同步阻塞」。因此本文档与错误文案不做这种承诺。
 *
 * 语义（见 .trellis/tasks/12-21-bridge-stage-3/design.md §3）：
 *   - scheduled：登记 pending（路径及子路径的 MCP preflight 快速失败）并启动一个共享的
 *     bridge 维护窗口；窗口保持上游关闭直到所有 pending 收到 final 或超时（默认 30s）。
 *     并发清理共享同一个窗口；final 早于窗口开始也会立刻完成清理，窗口启动后看到
 *     pending 为空会立即返回。每次新的 scheduled 都重置清理超时计时器，后到的 pending
 *     不会因前一个 pending 的 deadline 被提前清掉。
 *   - 维护窗口启动失败/被拒（bridge starting/failed 或队列拒绝）不会丢窗口：只要仍有
 *     pending 或待删项、窗口未活动且 bridge 可能恢复，就按 windowRetryMs（默认 1s）有界重试
 *     launchWindow；后台 start() 成功/失败后也会重新触发。30s 超时仍兜底。
 *   - removed：清 pending → unwatchWithin → forget；删除该 worktree 内残留的
 *     `.codegraph/`（仅 DSH confirmed removed 后的唯一自动删除动作）。若清理窗口已存在但
 *     还没真正取得维护窗口（work 尚未开始），删除排进待删队列，由窗口 work 在取得维护窗口
 *     （上游已关闭）后先执行；窗口 work 已开始或根本没有清理窗口时同步删除。没有清理窗口
 *     的同步删除仍可能与 stage 2 / HEAD 的在途维护并发，这是已知限制（见 README）。
 *   - 窗口启动失败/重试不丢失待删队列；若 bridge 不可用、超时或 dispose，队列回退为直接
 *     删除并告警记录限制。
 *   - retained / failed：清 pending，不删除任何文件，也不停止 watcher。
 *   - final 后若 bridge state=failed 且仍被允许，后台 start() 恢复；超时清 pending、
 *     记录错误并让窗口返回以恢复上游；迟到 final 仍按事件语义处理。
 *   - 重复事件按 sessionId + revision（缺失时 path + status）去重，状态维度参与 key，
 *     所以同一 attempt 的 scheduled 与 removed 各自只处理一次。真实 DSH 0.3.0-rc.4 的
 *     worktree/cleanup 始终带 sessionId 与全局递增的 revision；缺字段的 fallback 键只
 *     按 path+status 永久去重，同一路径第二次清理会被当作重复事件忽略（已知限制）。
 */
import { rmSync } from 'node:fs';
export type WorktreeCleanupStatus = 'scheduled' | 'removed' | 'retained' | 'failed';
export interface WorktreeCleanupEvent {
    sessionId?: string;
    /** 规范化（resolve）后的绝对路径。 */
    path: string;
    status: WorktreeCleanupStatus;
    revision?: string;
}
export interface WorktreeLifecycleBridgeLike {
    status(): {
        state: string;
    };
    runMaintenance<T>(work: () => Promise<T>): Promise<T>;
    start(): Promise<void>;
}
export interface WorktreeLifecycleLogger {
    log(message: string): void;
    warn(message: string): void;
}
export interface WorktreeIndexRemoval {
    removed: boolean;
    reason?: string;
    error?: string;
}
export interface WorktreeLifecycleError {
    kind: 'timeout' | 'window' | 'delete';
    path?: string;
    message: string;
}
export interface WorktreeLifecycleDeps {
    /** 单例 bridge；也可传 getter（运行期取当前值）。 */
    bridge?: WorktreeLifecycleBridgeLike | (() => WorktreeLifecycleBridgeLike | undefined);
    /** 停止 path 及子路径的 checkout watcher。 */
    unwatchWithin: (path: string) => void;
    /** 清除 path 对应的自动维护失败/冷却内存记录（不删文件）。 */
    forget: (path: string) => void;
    /** final 后是否允许自动 start bridge（bridge 仍生效且开关允许）。缺省允许。 */
    isActive?: () => boolean;
    /** 清理窗口等待 final 的超时，默认 30_000ms；测试可缩短。 */
    cleanupTimeoutMs?: number;
    /** 维护窗口无法立即启动/被拒绝后的重试间隔，默认 1_000ms；测试可缩短。 */
    windowRetryMs?: number;
    /** 测试注入的 .codegraph 删除（默认 removeResidualIndexDir + 本机 homedir）。 */
    removeIndexDir?: (path: string) => WorktreeIndexRemoval;
    /**
     * 删除残留 .codegraph/（仅 DSH confirmed removed 的清理动作）是否允许。缺省允许；
     * 插件按 bridgeLifecycleGate（enabled + mcpIntegration + 无迁移阻断）传入。autoIndex
     * 只关闭自动 init/rebuild/HEAD 写盘，不在此门禁内。关闭时仍处理 pending/窗口，只跳过删除。
     */
    canAutoWrite?: () => boolean;
    logger?: WorktreeLifecycleLogger;
    /** 超时 / 窗口失败 / 删除失败的通知钩子（测试与诊断用）。 */
    onError?: (error: WorktreeLifecycleError) => void;
}
export interface WorktreeLifecycleState {
    pending: string[];
    /** 等待清理窗口取得维护窗口后再删除的 removed 路径。 */
    pendingDeletes: string[];
    windowActive: boolean;
    /** 当前窗口的 work 是否已真正开始（bridge 已关闭上游、取得维护串行权）。 */
    windowWorkStarted: boolean;
    lastError?: string;
}
export interface WorktreeLifecycle {
    /** 处理一个 worktree/cleanup 事件；畸形/重复事件只 warn/忽略，永不抛错。 */
    handleEvent(raw: unknown): void;
    /** 该路径（或其子路径）是否有正在清理的 worktree。 */
    isPendingPath(path: string): boolean;
    /** 命中 pending 时抛「worktree 正在清理」错误；否则返回。 */
    assertNotPending(path: string): void;
    pendingPaths(): string[];
    /** 离开 bridge / 卸载：清 pending、清定时器、唤醒共享窗口等待者，之后忽略事件。 */
    dispose(): void;
    state(): WorktreeLifecycleState;
}
/**
 * 安全删除单个 worktree 根下直接子目录 `.codegraph/`（唯一的自动删除动作）。
 *
 * 拒绝：非绝对路径、文件系统根、当前用户 home（含 realpath 比较）、path 本身是符号
 * 链接/不是目录、`.codegraph` 本身是符号链接或不是目录。只删 `path/.codegraph`
 * 这一层目录，不扫描/删除其它位置，也不删除 worktree 目录本身；`rmSync` 不跟随目录
 * 内部符号链接。
 */
export declare function removeResidualIndexDir(path: string, options?: {
    homedir?: () => string;
    rm?: typeof rmSync;
}): WorktreeIndexRemoval;
export declare function createWorktreeLifecycle(deps: WorktreeLifecycleDeps): WorktreeLifecycle;
