/**
 * CodeGraph 项目解析：索引根、Git 边界与索引身份的唯一定义处。
 *
 * 这里只做**纯文件系统提示**：stat（最多读一次 /proc/version 判断 WSL），绝不打开
 * codegraph.db，也不调用 SQLite。只读连接关闭文件描述符时仍可能释放本进程在该库上的
 * POSIX 锁（见上游 directory.ts），所以有效索引只按「已知文件名 codegraph.db + 至少一个
 * SQLite 文件头大小」判定；权威结论仍由 CLI status --json 给出，并用 assertStatusRoot 校验。
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
const DEFAULT_INDEX_DIR = '.codegraph';
/** WSL 在 Windows 盘符挂载上的独立索引目录（上游 codeGraphDirNameFor）。 */
const WSL_INDEX_DIR = '.codegraph-wsl';
/** 上游只认主库 codegraph.db；-wal/-shm、lessons.db 或其他 *.db 都不算索引。 */
const INDEX_DB_FILE = 'codegraph.db';
/** SQLite 文件头固定 100 字节；零字节或更短的文件不可能是有效库。 */
const SQLITE_HEADER_SIZE = 100;
/** 路径存在时取 realpath（macOS 的 /tmp → /private/tmp），不存在时回落 resolve。 */
export function canonicalPath(target) {
    try {
        return realpathSync(target);
    }
    catch {
        return resolve(target);
    }
}
/** 入口规范化：存在则 realpath；尚不存在时规范化最近存在的祖先再拼回后缀。 */
function canonicalEntryPath(target) {
    const resolved = resolve(target);
    try {
        return realpathSync(resolved);
    }
    catch {
        /* 继续找最近存在的祖先 */
    }
    let current = resolved;
    const suffix = [];
    for (;;) {
        const parent = dirname(current);
        if (parent === current)
            return resolved;
        suffix.push(basename(current));
        current = parent;
        try {
            const real = realpathSync(current);
            return join(real, ...suffix.reverse());
        }
        catch {
            /* 继续向上 */
        }
    }
}
/**
 * 找到 target 所属 Git 工作树：文件路径从所在目录开始，向上找最近的 `.git`
 * （文件或目录），不跳过 linked worktree 的 `.git` 文件，也不越到主仓根。
 * target 不存在或不在 Git 工作树里返回 undefined。入口按真实路径解析，符号链接不会
 * 把查找带到链接所在的词法父目录。
 */
export function findGitWorktree(target) {
    let start = canonicalEntryPath(target);
    try {
        if (statSync(start).isFile())
            start = dirname(start);
    }
    catch {
        return undefined;
    }
    let current = start;
    for (;;) {
        const marker = join(current, '.git');
        if (existsSync(marker)) {
            let linked = false;
            try {
                linked = statSync(marker).isFile();
            }
            catch {
                linked = false;
            }
            return { root: canonicalPath(current), linked };
        }
        const parent = dirname(current);
        if (parent === current)
            return undefined;
        current = parent;
    }
}
/** 只要 Git 工作树根（不区分是否 linked worktree）。 */
export function findGitWorktreeRoot(target) {
    return findGitWorktree(target)?.root;
}
let wslDetected;
/** 与上游 watch-policy 同口径；系统判定缓存一次，避免热路径反复读取 /proc/version。 */
function detectWsl() {
    if (wslDetected !== undefined)
        return wslDetected;
    let value = false;
    if (process.platform === 'linux') {
        if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) {
            value = true;
        }
        else {
            try {
                const version = readFileSync('/proc/version', 'utf8').toLowerCase();
                value = version.includes('microsoft') || version.includes('wsl');
            }
            catch {
                value = false;
            }
        }
    }
    wslDetected = value;
    return value;
}
function isWslWindowsDrive(projectRoot) {
    return /^\/mnt\/[a-z](\/|$)/i.test(projectRoot) && detectWsl();
}
/** 上游 codeGraphDirName：非空非法覆盖（`.`、含 `..`/分隔符、绝对路径）被忽略并回落 `.codegraph`。 */
function codegraphDirName() {
    const raw = process.env.CODEGRAPH_DIR?.trim();
    if (!raw)
        return DEFAULT_INDEX_DIR;
    const invalid = raw === '.'
        || raw.includes('..')
        || raw.includes('/')
        || raw.includes('\\')
        || isAbsolute(raw);
    return invalid ? DEFAULT_INDEX_DIR : raw;
}
/**
 * 与上游 codeGraphDirNameFor 同口径：CODEGRAPH_DIR 优先；WSL 的 /mnt/<盘符> 按三步选择；
 * 其余一律 `.codegraph`。始终返回确定的目录名，不把未知配置当作未初始化（否则会触发自动写盘）。
 */
function resolveIndexDirName(projectRoot) {
    if (process.env.CODEGRAPH_DIR?.trim() || !isWslWindowsDrive(projectRoot))
        return codegraphDirName();
    try {
        if (statSync(join(projectRoot, WSL_INDEX_DIR)).isDirectory())
            return WSL_INDEX_DIR;
    }
    catch {
        /* 不存在则走下一步 */
    }
    if (existsSync(join(projectRoot, DEFAULT_INDEX_DIR, INDEX_DB_FILE)))
        return DEFAULT_INDEX_DIR;
    return WSL_INDEX_DIR;
}
/**
 * 直接 stat 已知的 codegraph.db，不枚举目录项；按文件类型与 SQLite 文件头大小判定，且不打开内容。
 * 命中有效库只需一次 stat；无效/缺失时再 stat 索引目录本身以区分 missing 与 not-a-project。
 */
function probeIndexDirectory(directory) {
    const indexDir = join(directory, resolveIndexDirName(directory));
    try {
        const st = statSync(join(indexDir, INDEX_DB_FILE));
        if (st.isFile() && st.size >= SQLITE_HEADER_SIZE)
            return { indexed: true, hasIndexDir: true };
        return { indexed: false, hasIndexDir: true };
    }
    catch {
        /* 库不存在或无法 stat：继续确认索引目录是否存在 */
    }
    try {
        return { indexed: false, hasIndexDir: statSync(indexDir).isDirectory() };
    }
    catch {
        return { indexed: false, hasIndexDir: false };
    }
}
export function locateIndex(path) {
    let current = canonicalEntryPath(path);
    try {
        if (statSync(current).isFile())
            current = dirname(current);
    }
    catch {
        /* 路径不存在时沿用向上查找 */
    }
    let sawIndexDir = false;
    for (;;) {
        const probe = probeIndexDirectory(current);
        if (probe.indexed)
            return { state: 'indexed', projectPath: current };
        if (probe.hasIndexDir)
            sawIndexDir = true;
        if (existsSync(join(current, '.git'))) {
            return { state: sawIndexDir ? 'not-a-project' : 'missing' };
        }
        const parent = dirname(current);
        if (parent === current)
            return { state: sawIndexDir ? 'not-a-project' : 'missing' };
        current = parent;
    }
}
/** 只取状态的便捷形式（既有导出，保持签名不变）。 */
export function indexState(path) {
    return locateIndex(path).state;
}
/** 命中已索引时返回项目根（可能向上跳了几级），否则 undefined。 */
export function resolveIndexedRoot(path) {
    const found = locateIndex(path);
    return found.state === 'indexed' ? found.projectPath : undefined;
}
/**
 * 在 Git 根之上继续向上找已有的 CodeGraph 索引（有效 codegraph.db）。
 * 上游解析索引时不看 `.git`，这里专门回答「会不会越过边界借用父仓库索引」。
 */
export function ancestorIndexAboveGitRoot(gitRoot) {
    let current = dirname(canonicalEntryPath(gitRoot));
    for (;;) {
        if (probeIndexDirectory(current).indexed)
            return current;
        const parent = dirname(current);
        if (parent === current)
            return undefined;
        current = parent;
    }
}
function worktreeMismatchPresent(value) {
    return value !== undefined && value !== null && value !== false;
}
function describeWorktreeMismatch(value) {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        const record = value;
        if (typeof record.worktreeRoot === 'string' && typeof record.indexRoot === 'string') {
            return `（工作树 ${record.worktreeRoot}，索引根 ${record.indexRoot}）`;
        }
    }
    return '';
}
/**
 * 校验权威 CLI `status --json` 结果确实属于已确认的索引根 root。
 * 必须 initialized:true、projectPath 为非空绝对路径字符串且规范化后等于 root、且没有 worktreeMismatch
 * （顶层或 index 元数据中都算），否则抛出可直接展示给用户的错误，拒绝借父仓/跨 worktree 索引。
 */
export function assertStatusRoot(root, status) {
    const confirmedRoot = canonicalEntryPath(root);
    if (status === null || typeof status !== 'object' || Array.isArray(status)) {
        throw new Error(`CodeGraph status 返回了无法识别的结果，无法确认索引根：${confirmedRoot}`);
    }
    const record = status;
    if (record.initialized !== true) {
        throw new Error(`CodeGraph status 显示项目尚未初始化索引（期望索引根：${confirmedRoot}）；请先初始化索引后重试`);
    }
    const projectPath = record.projectPath;
    if (typeof projectPath !== 'string' || projectPath.trim() === '') {
        throw new Error(`CodeGraph status 缺少有效的 projectPath（期望索引根：${confirmedRoot}），无法确认索引归属`);
    }
    if (!isAbsolute(projectPath)) {
        throw new Error(`CodeGraph status 返回的 projectPath 不是绝对路径（${projectPath}）；无法确认索引根：${confirmedRoot}`);
    }
    const meta = record.index !== null && typeof record.index === 'object' && !Array.isArray(record.index)
        ? record.index
        : {};
    const mismatch = worktreeMismatchPresent(record.worktreeMismatch)
        ? record.worktreeMismatch
        : worktreeMismatchPresent(meta.worktreeMismatch) ? meta.worktreeMismatch : undefined;
    if (mismatch !== undefined) {
        throw new Error(`CodeGraph 索引与当前 Git 工作树不匹配（worktreeMismatch${describeWorktreeMismatch(mismatch)}）：`
            + `确认的索引根是 ${confirmedRoot}；拒绝借用其他工作树或父仓库的索引，请在当前工作树根重新初始化索引`);
    }
    const reportedRoot = canonicalEntryPath(projectPath);
    if (reportedRoot !== confirmedRoot) {
        throw new Error(`CodeGraph status 返回的 projectPath（${reportedRoot}）与确认的索引根（${confirmedRoot}）不一致；`
            + '拒绝借用父仓库或其他工作树的索引，请确认 projectPath 指向当前项目的索引根');
    }
}
/**
 * root 自身索引的稳定身份：索引库路径 + 文件身份（dev/inode/birthtime）。不包含 mtime/size，
 * 因此 WAL 写入或 checkpoint 等修改数据库内容不会让缓存反复失效；索引库被替换或根变化时
 * 身份随之变化。root 必须直接持有索引目录（调用方通常传 resolveIndexedRoot 的结果）；
 * 不是有效索引时返回 undefined。入口按真实路径规范化。
 */
export function projectIdentity(root) {
    const canonicalRoot = canonicalEntryPath(root);
    const dbPath = join(canonicalRoot, resolveIndexDirName(canonicalRoot), INDEX_DB_FILE);
    try {
        const st = statSync(dbPath, { bigint: true });
        if (!st.isFile() || st.size < BigInt(SQLITE_HEADER_SIZE))
            return undefined;
        return `${dbPath}|${st.dev}:${st.ino}:${st.birthtimeNs}`;
    }
    catch {
        return undefined;
    }
}
