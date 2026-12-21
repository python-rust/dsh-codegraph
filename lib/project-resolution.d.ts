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
 * target 不存在或不在 Git 工作树里返回 undefined。入口按真实路径解析，符号链接不会
 * 把查找带到链接所在的词法父目录。
 */
export declare function findGitWorktree(target: string): GitWorktreeInfo | undefined;
/** 只要 Git 工作树根（不区分是否 linked worktree）。 */
export declare function findGitWorktreeRoot(target: string): string | undefined;
/**
 * 目标目录的索引状态：
 *   - `indexed`：本目录或祖先（到 Git 根为止）的有效 `.codegraph/codegraph.db`；
 *   - `missing`：到 Git 根 / 文件系统根为止都没有生效的索引目录；
 *   - `not-a-project`：见过索引目录（`.codegraph/` 或生效的自定义/WSL 目录），但没有有效库。
 *
 * 空 `.codegraph/`、仅 lessons.db、其他 *.db、零字节或短于 100 字节的 codegraph.db 都不算
 * 索引，继续在 Git 边界内向上找；遇到 `.git`（目录或文件）即停止，不借用父仓/主仓索引。
 * 非 Git 目录保留显式索引行为（向上到文件系统根），但不会被这里自动初始化。
 */
export type IndexState = 'indexed' | 'missing' | 'not-a-project';
/** locateIndex 的结果：状态 + 命中的项目根（只有 indexed 才有）。 */
export interface IndexLookup {
    state: IndexState;
    /** 持有有效 codegraph.db 的规范化目录（可能是 path 本身，也可能是祖先）。 */
    projectPath?: string;
}
export declare function locateIndex(path: string): IndexLookup;
/** 只取状态的便捷形式（既有导出，保持签名不变）。 */
export declare function indexState(path: string): IndexState;
/** 命中已索引时返回项目根（可能向上跳了几级），否则 undefined。 */
export declare function resolveIndexedRoot(path: string): string | undefined;
/**
 * 在 Git 根之上继续向上找已有的 CodeGraph 索引（有效 codegraph.db）。
 * 上游解析索引时不看 `.git`，这里专门回答「会不会越过边界借用父仓库索引」。
 */
export declare function ancestorIndexAboveGitRoot(gitRoot: string): string | undefined;
/**
 * 校验权威 CLI `status --json` 结果确实属于已确认的索引根 root。
 * 必须 initialized:true、projectPath 为非空绝对路径字符串且规范化后等于 root、且没有 worktreeMismatch
 * （顶层或 index 元数据中都算），否则抛出可直接展示给用户的错误，拒绝借父仓/跨 worktree 索引。
 */
export declare function assertStatusRoot(root: string, status: unknown): void;
/**
 * root 自身索引的稳定身份：索引库路径 + 文件身份（dev/inode/birthtime）。不包含 mtime/size，
 * 因此 WAL 写入或 checkpoint 等修改数据库内容不会让缓存反复失效；索引库被替换或根变化时
 * 身份随之变化。root 必须直接持有索引目录（调用方通常传 resolveIndexedRoot 的结果）；
 * 不是有效索引时返回 undefined。入口按真实路径规范化。
 */
export declare function projectIdentity(root: string): string | undefined;
