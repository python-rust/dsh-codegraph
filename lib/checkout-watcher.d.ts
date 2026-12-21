export interface CheckoutGitDirs {
    /** realpath 规范化后的 checkout 根。 */
    root: string;
    /** 该 checkout 的私有 gitdir（普通仓库 root/.git；linked worktree 为 .git 文件指向处）。 */
    gitDir: string;
    /** 共享的 common gitdir（linked worktree 为 commondir 指向的主仓 .git）。 */
    commonDir: string;
    /** `.git` 是文件而不是目录。 */
    linked: boolean;
}
export interface WatcherHandleLike {
    on(event: string, listener: (...args: unknown[]) => void): unknown;
    close(): void;
    unref?(): void;
}
export interface CheckoutWatcherLogger {
    warn(message: string): void;
}
export interface CheckoutHeadChange {
    previous: string | null;
    head: string | null;
}
export interface CheckoutWatcherDeps {
    /**
     * 读取当前 HEAD commit。返回字符串、null（仓库还没有 commit）、undefined（这次读取
     * 不确定，跳过本轮比较，避免把瞬时 git 失败误判成 HEAD 变化）。默认执行只读的
     * `git -C <root> rev-parse --verify HEAD`。
     */
    resolveHead?: (root: string, dirs: CheckoutGitDirs) => string | null | undefined | Promise<string | null | undefined>;
    /** HEAD commit 真的变化时回调；只传 root 也能用（第二个参数带前后 commit）。 */
    onHeadChange?: (root: string, change: CheckoutHeadChange) => void;
    /** root 不再是有效 checkout（或 watch 时 .git 解析失败）时回调；只回收内存态。 */
    onVanished?: (root: string) => void;
    /** fs.watch 事件防抖，默认 300ms。 */
    debounceMs?: number;
    /** 低频轮询兜底，默认 3000ms；0 = 关闭轮询（测试可缩短/关闭）。 */
    pollIntervalMs?: number;
    /** 同时保留的 checkout 上限（LRU），默认 8；非正整数回退默认值。 */
    maxRoots?: number;
    /**
     * 空闲回收阈值，默认 600000ms；只由外部 watch 使用刷新最近使用时间，轮询不续租。
     * 超时后自动释放该 entry 的 fs.watch 句柄、定时器与内存态并回调 onEvicted；
     * 0 = 关闭空闲回收。
     */
    idleTimeoutMs?: number;
    /** 测试注入的当前时间（毫秒），默认 Date.now。 */
    now?: () => number;
    /**
     * LRU 或空闲回收时回调（参数为 canonical root）。目录/.git 消失仍走 onVanished，
     * 显式 unwatch/unwatchWithin/dispose 不回调；用于通知协调器失效缓存。
     */
    onEvicted?: (root: string) => void;
    fsWatch?: (path: string, options?: {
        recursive?: boolean;
    }) => WatcherHandleLike;
    /** 测试注入的 .git 解析（默认 resolveCheckoutGitDirs）。 */
    resolveGitDirs?: (root: string) => CheckoutGitDirs | undefined;
    logger?: CheckoutWatcherLogger;
}
export interface CheckoutWatcher {
    /** 为一个 checkout 启动 watcher；同一 root 幂等。.git 解析失败返回 false 并回调 onVanished。 */
    watch(root: string): boolean;
    unwatch(root: string): void;
    /** 停止 root 等于 path 或位于 path 之下的所有 watcher（worktree removed 时使用）。 */
    unwatchWithin(path: string): void;
    dispose(): void;
    /** 立即检查一次（绕过防抖），供测试与显式触发使用。 */
    checkNow(root: string): Promise<void>;
    watchedRoots(): string[];
}
/**
 * 解析 checkout 的 git 目录（纯函数，只做同步只读文件系统操作，可独立单测）。
 *
 * - `root/.git` 目录 → gitDir = root/.git，linked=false；
 * - `root/.git` 文件 → 读首行 `gitdir: <path>`，相对路径相对 root 解析，linked=true；
 * - `<gitDir>/commondir` 存在 → 读取并相对 gitDir 解析 commonDir，否则等于 gitDir。
 * root 不存在/不是目录、.git 无法解析或 gitDir 不存在时返回 undefined。
 */
export declare function resolveCheckoutGitDirs(root: string): CheckoutGitDirs | undefined;
export declare function createCheckoutWatcher(deps?: CheckoutWatcherDeps): CheckoutWatcher;
