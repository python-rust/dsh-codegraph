/**
 * 阶段 3：每个 checkout 的轻量 Git HEAD watcher。
 *
 * 职责刻意收得很窄：解析该 checkout 的 per-worktree gitdir / commondir，用 fs.watch
 * 加低频轮询兜底观察 HEAD 相关文件，防抖后比较 HEAD commit，只在 commit 真的变化时
 * 通知调用方。它不读配置、不执行 CLI、不碰索引文件；过期判定与 sync / index 由
 * index.ts + indexMaintenance.handleHeadChange 在 bridge 维护窗口里完成。
 *
 * 关键事实（见 .trellis/tasks/12-21-bridge-stage-3/research/cli-behavior.md）：
 *   - linked worktree 的 .git 是文件（gitdir: <main>/.git/worktrees/<name>），它的
 *     gitDir 不落在 worktree 根内，commondir 文件再指回主仓 .git；不能把主仓 .git
 *     当成 worktree 的 gitDir。
 *   - 分支切换会同时改 gitDir/HEAD 与 reflog（logs/HEAD），分支引用在 commonDir/refs。
 *   - watcher 只负责「HEAD 真的变了」通知；root 消失时只回收 watcher/内存态并回调
 *     onVanished，不删除任何索引或文件。
 *   - 资源约束：同时最多保留 maxRoots 个 checkout（默认 8，按外部 watch 使用做 LRU），
 *     超过 idleTimeoutMs 未再被 watch 使用时自动关闭其 fs.watch 句柄与定时器并回调
 *     onEvicted；轮询只负责兜底发现 HEAD 变化，不刷新最近使用时间。
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync, watch as watchFs } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
const DEFAULT_DEBOUNCE_MS = 300;
const DEFAULT_POLL_INTERVAL_MS = 3000;
const DEFAULT_MAX_ROOTS = 8;
const DEFAULT_IDLE_TIMEOUT_MS = 600_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
function normalizeMs(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}
function normalizePositiveInt(value, fallback) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return fallback;
    const int = Math.floor(value);
    return int >= 1 ? int : fallback;
}
function unrefTimer(timer) {
    const candidate = timer;
    if (typeof candidate?.unref === 'function')
        candidate.unref.call(timer);
}
function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
}
/** 返回 resolve(path) 与尽量规范化（realpath 最近存在祖先）后的候选形式。 */
function pathForms(target) {
    const resolved = resolve(target);
    const forms = new Set([resolved]);
    let current = resolved;
    const suffix = [];
    for (;;) {
        try {
            const real = realpathSync(current);
            forms.add(suffix.length === 0 ? real : join(real, ...suffix.slice().reverse()));
            break;
        }
        catch {
            const parent = dirname(current);
            if (parent === current)
                break;
            suffix.push(basename(current));
            current = parent;
        }
    }
    return [...forms];
}
function isWithin(candidate, base) {
    if (candidate === base)
        return true;
    const prefix = base.endsWith(sep) ? base : base + sep;
    return candidate.startsWith(prefix);
}
/**
 * 解析 checkout 的 git 目录（纯函数，只做同步只读文件系统操作，可独立单测）。
 *
 * - `root/.git` 目录 → gitDir = root/.git，linked=false；
 * - `root/.git` 文件 → 读首行 `gitdir: <path>`，相对路径相对 root 解析，linked=true；
 * - `<gitDir>/commondir` 存在 → 读取并相对 gitDir 解析 commonDir，否则等于 gitDir。
 * root 不存在/不是目录、.git 无法解析或 gitDir 不存在时返回 undefined。
 */
export function resolveCheckoutGitDirs(root) {
    if (typeof root !== 'string' || root.trim() === '')
        return undefined;
    const absolute = resolve(root);
    let canonicalRoot;
    try {
        if (!statSync(absolute).isDirectory())
            return undefined;
        canonicalRoot = realpathSync(absolute);
    }
    catch {
        return undefined;
    }
    const marker = join(canonicalRoot, '.git');
    let markerStat;
    try {
        markerStat = statSync(marker);
    }
    catch {
        return undefined;
    }
    let gitDirRaw;
    let linked;
    if (markerStat.isDirectory()) {
        gitDirRaw = marker;
        linked = false;
    }
    else if (markerStat.isFile()) {
        let content;
        try {
            content = readFileSync(marker, 'utf8');
        }
        catch {
            return undefined;
        }
        const firstLine = (content.split(/\r?\n/, 1)[0] ?? '').trim();
        if (!firstLine.toLowerCase().startsWith('gitdir:'))
            return undefined;
        const value = firstLine.slice(firstLine.indexOf(':') + 1).trim();
        if (value === '')
            return undefined;
        gitDirRaw = isAbsolute(value) ? value : resolve(canonicalRoot, value);
        linked = true;
    }
    else {
        return undefined;
    }
    let gitDir;
    try {
        if (!statSync(gitDirRaw).isDirectory())
            return undefined;
        gitDir = realpathSync(gitDirRaw);
    }
    catch {
        return undefined;
    }
    let commonDir = gitDir;
    const commonDirMarker = join(gitDir, 'commondir');
    if (existsSync(commonDirMarker)) {
        try {
            const content = readFileSync(commonDirMarker, 'utf8');
            const line = (content.split(/\r?\n/, 1)[0] ?? '').trim();
            if (line !== '') {
                const candidate = isAbsolute(line) ? line : resolve(gitDir, line);
                if (statSync(candidate).isDirectory())
                    commonDir = realpathSync(candidate);
            }
        }
        catch {
            /* commondir 损坏时退回 gitDir；监听与轮询仍可用 */
        }
    }
    return { root: canonicalRoot, gitDir, commonDir, linked };
}
function defaultResolveHead(root) {
    return new Promise((resolvePromise) => {
        try {
            execFile('git', ['-C', root, 'rev-parse', '--verify', 'HEAD'], { timeout: 5000, maxBuffer: 64 * 1024, windowsHide: true }, (error, stdout, stderr) => {
                if (error === null) {
                    const text = String(stdout).trim();
                    resolvePromise(text === '' ? null : text);
                    return;
                }
                const detail = String(stderr ?? '');
                // 空仓库 / 还没有 commit 是合法状态；其它失败（超时、git 不可用、仓库损坏）
                // 返回 undefined 跳过本轮，避免把瞬时失败当成 HEAD 变 null。
                if (/Needed a single revision|unknown revision|ambiguous argument 'HEAD'|does not have any commits yet/i.test(detail)) {
                    resolvePromise(null);
                    return;
                }
                resolvePromise(undefined);
            });
        }
        catch {
            resolvePromise(undefined);
        }
    });
}
export function createCheckoutWatcher(deps = {}) {
    const debounceMs = normalizeMs(deps.debounceMs, DEFAULT_DEBOUNCE_MS);
    const pollIntervalMs = normalizeMs(deps.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS);
    const maxRoots = normalizePositiveInt(deps.maxRoots, DEFAULT_MAX_ROOTS);
    const idleTimeoutMs = normalizeMs(deps.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS);
    const now = deps.now ?? Date.now;
    const resolveDirs = deps.resolveGitDirs ?? resolveCheckoutGitDirs;
    const fsWatch = deps.fsWatch ?? ((path, options) => {
        const watcher = options?.recursive === true ? watchFs(path, { recursive: true }) : watchFs(path);
        return watcher;
    });
    const entries = new Map();
    let idleTimer;
    const warn = (message) => {
        try {
            deps.logger?.warn(message);
        }
        catch {
            /* logger 失败不影响 watcher */
        }
    };
    const notifyVanished = (root) => {
        try {
            deps.onVanished?.(root);
        }
        catch (error) {
            warn('[dsh-codegraph] checkout watcher 的 onVanished 回调失败：' + messageOf(error));
        }
    };
    const notifyEvicted = (root) => {
        try {
            deps.onEvicted?.(root);
        }
        catch (error) {
            warn('[dsh-codegraph] checkout watcher 的 onEvicted 回调失败：' + messageOf(error));
        }
    };
    const clearIdleTimer = () => {
        if (idleTimer !== undefined) {
            clearTimeout(idleTimer);
            idleTimer = undefined;
        }
    };
    const scheduleIdleSweep = () => {
        clearIdleTimer();
        if (idleTimeoutMs === 0 || entries.size === 0)
            return;
        const current = now();
        let earliest = Number.POSITIVE_INFINITY;
        for (const entry of entries.values()) {
            if (entry.closed)
                continue;
            earliest = Math.min(earliest, entry.lastUsed + idleTimeoutMs);
        }
        if (!Number.isFinite(earliest))
            return;
        const delay = Math.min(Math.max(1, earliest - current), MAX_TIMER_DELAY_MS);
        const timer = setTimeout(() => {
            if (idleTimer === timer)
                idleTimer = undefined;
            sweepIdle();
        }, delay);
        unrefTimer(timer);
        idleTimer = timer;
    };
    const closeEntry = (entry, reason) => {
        if (entry.closed)
            return;
        entry.closed = true;
        if (entry.debounceTimer !== undefined) {
            clearTimeout(entry.debounceTimer);
            entry.debounceTimer = undefined;
        }
        if (entry.pollTimer !== undefined) {
            clearInterval(entry.pollTimer);
            entry.pollTimer = undefined;
        }
        for (const handle of entry.handles.splice(0)) {
            try {
                handle.close();
            }
            catch {
                /* 关闭失败不阻塞 */
            }
        }
        if (entries.get(entry.root) === entry)
            entries.delete(entry.root);
        const queued = entry.queuedCheck;
        entry.queuedCheck = undefined;
        queued?.resolve();
        if (reason === 'vanished')
            notifyVanished(entry.root);
        else if (reason === 'evicted')
            notifyEvicted(entry.root);
        scheduleIdleSweep();
    };
    const sweepIdle = () => {
        if (idleTimeoutMs === 0 || entries.size === 0)
            return;
        const current = now();
        for (const entry of [...entries.values()]) {
            if (entry.closed)
                continue;
            if (current - entry.lastUsed >= idleTimeoutMs) {
                closeEntry(entry, 'evicted');
            }
        }
        scheduleIdleSweep();
    };
    const touchEntry = (entry) => {
        entry.lastUsed = now();
        // Map 插入顺序即 LRU 顺序（最久未使用在头部）；删除再插入把当前 root 移到最近使用端。
        if (entries.get(entry.root) === entry) {
            entries.delete(entry.root);
            entries.set(entry.root, entry);
        }
        scheduleIdleSweep();
    };
    const readHead = async (entry) => {
        const raw = deps.resolveHead !== undefined
            ? await deps.resolveHead(entry.root, entry.dirs)
            : await defaultResolveHead(entry.root);
        if (raw === undefined)
            return undefined;
        if (raw === null)
            return null;
        const text = String(raw).trim();
        return text === '' ? null : text;
    };
    const doCheck = async (entry) => {
        if (entry.closed)
            return;
        // 每次检查都重新确认 .git 仍然可解析：root 被删或 .git 消失时回收 watcher，
        // 但不删除任何索引/文件。
        let resolved;
        try {
            resolved = resolveDirs(entry.root);
        }
        catch (error) {
            warn('[dsh-codegraph] 解析 checkout git 目录失败（' + entry.root + '）：' + messageOf(error));
            return;
        }
        if (entry.closed)
            return;
        if (resolved === undefined) {
            closeEntry(entry, 'vanished');
            return;
        }
        let head;
        try {
            head = await readHead(entry);
        }
        catch (error) {
            if (!entry.closed)
                warn('[dsh-codegraph] 读取 checkout HEAD 失败（' + entry.root + '）：' + messageOf(error));
            return;
        }
        if (entry.closed)
            return;
        if (head === undefined)
            return;
        if (!entry.primed) {
            entry.primed = true;
            entry.lastHead = head;
            return;
        }
        if (head === entry.lastHead)
            return;
        const previous = entry.lastHead;
        entry.lastHead = head;
        try {
            deps.onHeadChange?.(entry.root, { previous, head });
        }
        catch (error) {
            warn('[dsh-codegraph] checkout HEAD 变化回调失败（' + entry.root + '）：' + messageOf(error));
        }
    };
    const drainChecks = async (entry) => {
        try {
            while (true) {
                const request = entry.queuedCheck;
                if (request === undefined)
                    break;
                entry.queuedCheck = undefined;
                if (!entry.closed) {
                    try {
                        await doCheck(entry);
                    }
                    catch (error) {
                        warn('[dsh-codegraph] checkout watcher 检查失败（' + entry.root + '）：' + messageOf(error));
                    }
                }
                request.resolve();
            }
        }
        finally {
            entry.checkRunning = false;
            if (entry.queuedCheck !== undefined) {
                entry.checkRunning = true;
                void drainChecks(entry).catch((error) => {
                    warn('[dsh-codegraph] checkout watcher 检查队列失败（' + entry.root + '）：' + messageOf(error));
                });
            }
        }
    };
    const enqueueCheck = (entry) => {
        if (entry.closed)
            return Promise.resolve();
        if (entry.queuedCheck === undefined) {
            let resolveQueued = () => { };
            const promise = new Promise((resolvePromise) => { resolveQueued = resolvePromise; });
            entry.queuedCheck = { promise, resolve: resolveQueued };
        }
        const request = entry.queuedCheck;
        if (!entry.checkRunning) {
            entry.checkRunning = true;
            void drainChecks(entry).catch((error) => {
                warn('[dsh-codegraph] checkout watcher 检查队列失败（' + entry.root + '）：' + messageOf(error));
            });
        }
        return request.promise;
    };
    const scheduleDebouncedCheck = (entry) => {
        if (entry.closed)
            return;
        if (entry.debounceTimer !== undefined)
            clearTimeout(entry.debounceTimer);
        const timer = setTimeout(() => {
            if (entry.debounceTimer === timer)
                entry.debounceTimer = undefined;
            void enqueueCheck(entry);
        }, debounceMs);
        unrefTimer(timer);
        entry.debounceTimer = timer;
    };
    const attachWatcher = (entry, target, recursive) => {
        if (entry.closed)
            return false;
        try {
            const handle = fsWatch(target, recursive === undefined ? undefined : { recursive });
            const trigger = () => scheduleDebouncedCheck(entry);
            if (typeof handle.on === 'function') {
                try {
                    handle.on('change', trigger);
                    handle.on('rename', trigger);
                    handle.on('error', () => {
                        try {
                            handle.close();
                        }
                        catch {
                            /* 降级到轮询 */
                        }
                    });
                }
                catch {
                    /* 注入句柄可能不支持事件；忽略，轮询仍兜底 */
                }
            }
            handle.unref?.();
            entry.handles.push(handle);
            return true;
        }
        catch {
            // 目录不存在/权限不足/平台不支持递归：只降级，不影响其它监听与轮询。
            return false;
        }
    };
    const attachWatchers = (entry) => {
        const { gitDir, commonDir } = entry.dirs;
        attachWatcher(entry, join(gitDir, 'HEAD'));
        attachWatcher(entry, join(gitDir, 'logs', 'HEAD'));
        attachWatcher(entry, join(gitDir, 'logs'));
        attachWatcher(entry, gitDir);
        attachWatcher(entry, join(commonDir, 'packed-refs'));
        if (!attachWatcher(entry, join(commonDir, 'refs'), true)) {
            attachWatcher(entry, join(commonDir, 'refs', 'heads'));
            attachWatcher(entry, join(commonDir, 'refs'));
        }
    };
    const watch = (root) => {
        if (typeof root !== 'string' || root.trim() === '')
            return false;
        let dirs;
        try {
            dirs = resolveDirs(root);
        }
        catch {
            dirs = undefined;
        }
        if (dirs === undefined) {
            const key = pathForms(root)[pathForms(root).length - 1] ?? resolve(root);
            notifyVanished(key);
            return false;
        }
        const existing = entries.get(dirs.root);
        if (existing !== undefined) {
            touchEntry(existing);
            return true;
        }
        // 新建前先清掉已过期 entry，再按 LRU 腾出名额（onEvicted 重入 watch 时下面的再查会复用）。
        sweepIdle();
        while (entries.size >= maxRoots) {
            const oldest = entries.values().next().value;
            if (oldest === undefined)
                break;
            closeEntry(oldest, 'evicted');
        }
        const raced = entries.get(dirs.root);
        if (raced !== undefined) {
            touchEntry(raced);
            return true;
        }
        const entry = {
            root: dirs.root,
            dirs,
            handles: [],
            lastHead: null,
            primed: false,
            lastUsed: now(),
            checkRunning: false,
            closed: false,
        };
        entries.set(dirs.root, entry);
        attachWatchers(entry);
        if (pollIntervalMs > 0) {
            const timer = setInterval(() => {
                void enqueueCheck(entry);
            }, pollIntervalMs);
            unrefTimer(timer);
            entry.pollTimer = timer;
        }
        scheduleIdleSweep();
        // 先建立基线：初始检查不触发 onHeadChange；后续 checkNow 会排在它后面。
        void enqueueCheck(entry);
        return true;
    };
    const unwatch = (root) => {
        if (typeof root !== 'string' || root.trim() === '')
            return;
        const key = pathForms(root)[0] ?? resolve(root);
        const candidates = new Set([key, ...pathForms(root)]);
        for (const [watchedRoot, entry] of [...entries]) {
            if (candidates.has(watchedRoot))
                closeEntry(entry, 'manual');
        }
    };
    const unwatchWithin = (path) => {
        if (typeof path !== 'string' || path.trim() === '')
            return;
        const forms = pathForms(path);
        for (const [watchedRoot, entry] of [...entries]) {
            if (forms.some((base) => isWithin(watchedRoot, base))) {
                closeEntry(entry, 'manual');
            }
        }
    };
    const dispose = () => {
        for (const entry of [...entries.values()])
            closeEntry(entry, 'manual');
        clearIdleTimer();
    };
    const checkNow = async (root) => {
        if (typeof root !== 'string' || root.trim() === '')
            return;
        const forms = pathForms(root);
        let entry;
        for (const [watchedRoot, candidate] of entries) {
            if (forms.includes(watchedRoot) || watchedRoot === resolve(root)) {
                entry = candidate;
                break;
            }
        }
        if (entry === undefined)
            return;
        if (entry.debounceTimer !== undefined) {
            clearTimeout(entry.debounceTimer);
            entry.debounceTimer = undefined;
        }
        await enqueueCheck(entry);
    };
    return {
        watch,
        unwatch,
        unwatchWithin,
        dispose,
        checkNow,
        watchedRoots() {
            return [...entries.keys()];
        },
    };
}
