import z from '@deepseek-ai/schemastery';
import { createOutputDecoder, definePlugin, dshHome, admitRoute, killProcessTree, plainConfig, readJsonBody, settingsEntryScope, spawnPortable, stripEmptyFlowSequenceRootLines, suppressAutoSettingsPage, writeFileAtomic, writeJson, registerLiteralSection, } from '@hyzyn/dsh-kit';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
/** 异步执行系统命令：**不能用 execFileSync**——它会阻塞事件循环 1~2 秒，
 *  把宿主里其它定时器（探测超时、测试超时）的节奏全打乱。 */
const execFileAsync = promisify(execFile);
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createBridge } from './bridge.js';
import { migrateLegacyManagedMcp } from './managed-mcp-migrate.js';
import { createCheckoutWatcher, resolveCheckoutGitDirs } from './checkout-watcher.js';
import { createWorktreeLifecycle } from './worktree-lifecycle.js';
import { canonicalPath, createIndexMaintenance, findGitWorktreeRoot, indexArgs, initArgs, pendingChangeCount, staleReasonsFromStatus, syncArgs, unlockArgs, uninitArgs, } from './index-maintenance.js';
export { findGitWorktreeRoot, indexArgs, initArgs, pendingChangeCount, staleReasonsFromStatus, syncArgs, unlockArgs, uninitArgs, };
import { whenEnvReady } from './env-gate.js';
import { shouldKillOrphanMcp } from './process-cleanup.js';
import { loadHostModule } from './host-deps.js';
/* ------------------------------------------------------------------ *
 * 常量与类型
 * ------------------------------------------------------------------ */
/** 请求体上限：卡片只发一个小 JSON，512KB 足够；kit 的默认值是 1MB，这里显式收紧。 */
const MAX_JSON_BODY_BYTES = 512 * 1024;
const MAX_BUFFER = 20 * 1024 * 1024;
/** 查询类命令的默认超时。 */
const DEFAULT_CLI_TIMEOUT_MS = 60_000;
/** 索引类命令的默认超时：全量重建在大仓库上远超查询档。 */
const DEFAULT_INDEX_TIMEOUT_MS = 600_000;
/**
 * CLI 可用性探测的**单次尝试**超时（毫秒）。
 *
 * 它不是用户可调的档位（CG65）：探测只决定要不要注入 systemPrompt 文案， ENOENT 这类
 * 确定性失败本来就在几百毫秒内返回，调大这个值救不了任何场景；而「宿主启动争抢把
 * 单次探测拖过 5s」（外部 issue：空闲实测 ~200ms 的命令在 60–80 个并发 spawn 下打穿
 * 5s）靠的是下面的**重试梯子**，不是把一次超时膨胀到更大的数——那是在猜一个猜不准
 * 的上界。也不复用 `cliTimeoutMs`：那是查询调用的档位，用户为排障把它调小会连带
 * 把探测重新变回「启动期必超时」。
 */
const CLI_PROBE_TIMEOUT_MS = 5_000;
/**
 * 探测超时（「不确定」失败）后的自动重试延迟（毫秒），梯子长度即重试次数上限（CG65）。
 *
 * 为什么只对超时重试：ENOENT / 非零退出是**确定性**失败，重试只会空转；超时则是
 * 「命令可能只是还没轮到 CPU」——等一会儿再探，空闲机器 200ms 的命令就能落地，
 * 公告随之注入，无需用户手动「重新探测」、更无需重启宿主。重试全程异步，不碰挂载路径。
 */
const PROBE_RETRY_DELAYS_MS = [10_000, 30_000];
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
export const Config = z.object({
    /** 关闭整个插件（不注册路由、不发布提示、不迁移也不写 profile）。默认开。 */
    enabled: z.boolean().default(true),
    /** bridge MCP 总开关。默认开；关闭时停止 bridge、不注册 root 代理，但旧行迁移仍执行。 */
    mcpIntegration: z.boolean().default(true).volatile(),
    /** GUI/API 当前项目路径；MCP 任何路径都不读取它。 */
    defaultPath: z.string().default('').volatile(),
    /** 是否向 agent 注入插件能力公告。默认开。 */
    announceToAgent: z.boolean().default(true).volatile(),
    /** 是否向 systemPrompt 注入 CodeGraph 使用指引。默认开。 */
    usageGuidance: z.boolean().default(true).volatile(),
    /**
     * 是否让 AI 给每个项目写一句「这个项目在做什么」（默认开）。
     *
     * 触发条件刻意窄：只有项目「正在开发」（索引后仍有改动）且距上次校准超过
     * `summaryIntervalHours` 才调模型——闲着的项目不会被反复生成。
     */
    summaryAi: z.boolean().default(true),
    /** 同一项目两次 AI 校准的最小间隔（小时，默认 24）。 */
    summaryIntervalHours: z.natural().default(24),
    /** codegraph CLI 命令，默认 `codegraph`。 */
    command: z.string().default('codegraph'),
    /** 查询类命令超时毫秒数，默认 60000。 */
    cliTimeoutMs: z.natural().default(DEFAULT_CLI_TIMEOUT_MS),
    /** 索引类命令超时毫秒数，默认 600000。 */
    indexTimeoutMs: z.natural().default(DEFAULT_INDEX_TIMEOUT_MS),
    /** 是否给 `codegraph index` 追加 `--force`。默认关。 */
    indexForce: z.boolean().default(false),
    /** bridge 自动 init / 过期重建。默认开；安装级非 volatile。 */
    autoIndex: z.boolean().default(true),
});
/**
 * 诊断包（ROADMAP P1-b）读 daemon 日志的上限：只取尾部若干字节再按行截断。
 * 不整份读——daemon 是常驻进程，日志会一直长，而诊断包里只需要「最近发生了什么」。
 */
const DIAGNOSTIC_LOG_TAIL_BYTES = 8 * 1024;
const DIAGNOSTIC_LOG_TAIL_LINES = 40;
/** 本包版本：诊断包第一行要能回答「你装的是哪个版本」（mcp 包同款读法）。 */
const PLUGIN_VERSION = (() => {
    try {
        const pkg = createRequire(import.meta.url)('../package.json');
        return typeof pkg.version === 'string' ? pkg.version : 'unknown';
    }
    catch {
        return 'unknown';
    }
})();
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
];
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
];
/** codegraph 工具的判定：MCP 命名空间 `mcp__<server>__<tool>`，server 为 codegraph。 */
const CODEGRAPH_TOOL = /^mcp__codegraph(_|__)/i;
/**
 * 纯函数：把一次工具调用归类。
 *
 * 判定顺序（每一步都有理由）：
 *   1. codegraph 优先——万一某个自定义工具名两头都沾，宁可记成 codegraph
 *      （少算分母＝对既有实现更保守）；
 *   2. 媒体 / web 类直接判 other，不参与分母；
 *   3. 其余按文件探索模式匹配。
 */
export function bucketToolCall(name) {
    if (typeof name !== 'string' || name.trim() === '')
        return 'other';
    const trimmed = name.trim();
    if (CODEGRAPH_TOOL.test(trimmed))
        return 'codegraph';
    if (NON_EXPLORATORY_PATTERNS.some((pattern) => pattern.test(trimmed)))
        return 'other';
    if (FILE_TOOL_PATTERNS.some((pattern) => pattern.test(trimmed)))
        return 'file';
    return 'other';
}
export const emptyCounts = () => ({ codegraph: 0, file: 0, discovery: 0, other: 0 });
/**
 * 发现类工具名：真正的「找东西」调用，窄口径采纳率的分母。
 * 与 `FILE_TOOL_PATTERNS` 的区别是这里**排除**了 `read` / `view` / `open`。
 */
const DISCOVERY_TOOL = /^(grep|grep_search|glob|glob_search|search|search_code|code_search|find|find_files|find_by_name|list_dir|list_directory|list_files)$/i;
/**
 * 纯函数：把一次工具调用折进表里，返回新的计数（不修改入参）。
 *
 * 为什么按键为「项目根」而不是会话 id：采纳率要回答的是「**这个仓库**里模型用不用
 * codegraph」，而同一个仓库可以有很多会话（换会话、开子 agent、重启宿主）。按会话
 * 分会把数据打散成一堆都不到 10 次的小样本，没有统计意义。项目根的解析口径与
 * 注入门禁、项目列表与采纳率完全一致（`resolveIndexedRoot` 命中祖先索引），所以
 * 「仪表说这个项目已索引」与「提示词确实注入了」永远同步。
 */
export function foldToolCall(table, name, projectKey) {
    const bucket = bucketToolCall(name);
    const current = table.get(projectKey) ?? emptyCounts();
    const isDiscovery = typeof name === 'string' && DISCOVERY_TOOL.test(name.trim());
    const next = {
        ...current,
        [bucket]: current[bucket] + 1,
        ...(bucket === 'file' && isDiscovery ? { discovery: current.discovery + 1 } : {}),
    };
    const out = new Map(table);
    out.set(projectKey, next);
    return out;
}
export function summarizeAdoption(project, counts, indexed) {
    const exploratory = counts.codegraph + counts.file;
    const discoveryTotal = counts.codegraph + counts.discovery;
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
    };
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
export function describeAdoption(summary) {
    if (summary.discoveryTotal === 0 && summary.file === 0) {
        return '本次宿主运行期间该项目还没有探索类工具调用（既没用 codegraph，也没用 grep/read 这类）';
    }
    const indexedNote = summary.indexed === false ? '（该项目未索引，这个数字不代表提示词效果）' : '';
    // 窄口径是主口径：`read` 占宽口径分母的绝大多数，用宽口径会得出「codegraph 没用」
    // 的错误结论（实测 2.2% vs 28.8%，见 docs/adoption-audit.md）。
    if (summary.discoveryTotal === 0) {
        return `采纳率：还没有发现类调用（codegraph ${summary.codegraph} 次 / 读取 ${summary.file} 次）${indexedNote}`;
    }
    const percent = Math.round((summary.discoveryRate ?? 0) * 100);
    // 宽口径只在与窄口径**不同**时才值得占字符：读取数为 0 时两个口径等价，
    // 再写一遍是纯噪音（诊断包与卡片都是按行读的）。
    const broadNote = summary.file === 0 ? '' : `（宽口径含读取共 ${summary.file} 次，${Math.round((summary.rate ?? 0) * 100)}%）`;
    const otherNote = summary.other === 0 ? '' : `（另 ${summary.other} 次其它工具）`;
    return `采纳率：codegraph ${summary.codegraph} 次 / 发现类 ${summary.discovery} 次 → ${percent}%${broadNote}${otherNote}${indexedNote}`;
}
const MCP_SERVER_NAME = 'codegraph';
/** @hyzyn/dsh-mcp 托管区块的识别子串（与其源码的 findIndex 逻辑一致）。 */
const DSH_MCP_BLOCK_KEY = 'dsh-mcp-config managed';
const DSH_MCP_BLOCK_END_KEY = 'end dsh-mcp-config managed';
/**
 * 本 profile 的 Cordis 补丁文件路径（CG70）：优先 `profileContext.patchPath`，
 * 拿不到时回落 `$DSH_HOME/cordis.patch.yml`（最小宿主 / 单测 / 老版本）。
 * 旧托管行迁移与诊断包摘录都针对这份文件；home 层作为独立参数传给迁移模块。
 */
const patchPath = (ctx) => {
    // 默认参数刻意不用 `ctx`：这个函数在模块级也被调用（快照 / 诊断包），那些路径
    // 拿不到 ctx，回落 home 层是唯一合理答案。
    const context = ctx;
    try {
        const profile = context?.get?.('profileContext');
        const candidate = profile?.patchPath;
        if (typeof candidate === 'string' && candidate.trim() !== '')
            return candidate;
    }
    catch {
        /* 服务形状不符：回落 home 层 */
    }
    return join(dshHome(), 'cordis.patch.yml');
};
/** codegraph 的索引目录名（与其 CLI 约定一致）。 */
const INDEX_DIR = '.codegraph';
/**
 * 索引库文件后缀：SQLite 主库 `codegraph.db`。它的附属文件是 `codegraph.db-wal`
 * 与 `codegraph.db-shm`——**不以 `.db` 结尾**，天然不会命中（旧注释写「三者都以此
 * 结尾」是错的，实测 `ls .codegraph` 可证，CG20）。按后缀而不是写死主库名匹配：
 * 索引库文件名可能随 CLI 版本变化。
 */
const INDEX_DB_SUFFIX = '.db';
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
export function locateIndex(path) {
    let current = path;
    for (;;) {
        let entries;
        try {
            entries = readdirSync(join(current, INDEX_DIR));
        }
        catch {
            entries = undefined;
        }
        if (entries !== undefined) {
            // 第一个 .codegraph/ 是 CLI 的停止点：有索引库 → 命中；没有 → 不是项目（家目录形状）
            if (entries.some((name) => name.endsWith(INDEX_DB_SUFFIX)))
                return { state: 'indexed', projectPath: current };
            return { state: 'not-a-project' };
        }
        // git 根是项目边界：根之上的索引属于另一个仓库，不该被本目录认领
        if (existsSync(join(current, '.git')))
            return { state: 'missing' };
        const parent = dirname(current);
        if (parent === current)
            return { state: 'missing' };
        current = parent;
    }
}
/** 只取状态的便捷形式（既有导出，保持签名不变）。 */
export function indexState(path) {
    return locateIndex(path).state;
}
/**
 * 命中已索引时返回项目根（可能向上跳了几级），否则 undefined。
 * 「设为默认项目」的祖先判定与 init/index 路由都用根：在子目录里操作不会把索引钉在半山腰（CG02）。
 */
export function resolveIndexedRoot(path) {
    const found = locateIndex(path);
    return found.state === 'indexed' ? found.projectPath : undefined;
}
/** 未索引时拼进状态 note 的原因描述（点名家目录这个最常见的坑）。 */
function indexProblem(state) {
    return state === 'not-a-project'
        ? '的 .codegraph/ 里没有索引库，不是 codegraph 项目（家目录最常见：~/.codegraph 是 CLI 自身的安装目录）'
        : '及其祖先（到 git 根为止）都没有 .codegraph/ 索引';
}
function probePath(path) {
    try {
        const stat = statSync(path);
        return { path, exists: true, isDirectory: stat.isDirectory() };
    }
    catch (error) {
        const code = error.code;
        // ENOENT 是「确实没有」，与权限等错误分开——这是排查时最常要区分的一对
        return code === 'ENOENT' ? { path, exists: false } : { path, exists: false, readError: error instanceof Error ? error.message : String(error) };
    }
}
/** 目录条目名（读不到给 undefined，由调用方带出原因）。 */
function listEntries(path) {
    try {
        return readdirSync(path);
    }
    catch {
        return undefined;
    }
}
/**
 * 读文件尾部：先 stat 再定位到尾部偏移读，避免把几 MB 的 daemon 日志整个读进内存。
 * 返回原始文本（由调用方按行截断），读不到时返回 undefined。
 */
function readTail(path, maxBytes) {
    let fd;
    try {
        const size = statSync(path).size;
        const start = Math.max(0, size - maxBytes);
        const length = size - start;
        if (length <= 0)
            return '';
        const buffer = Buffer.alloc(length);
        fd = openSync(path, 'r');
        readSync(fd, buffer, 0, length, start);
        return buffer.toString('utf8');
    }
    catch {
        return undefined;
    }
    finally {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            }
            catch {
                /* 关不上不阻塞诊断 */
            }
        }
    }
}
/**
 * 诊断包里摘出的补丁原文：**只摘 codegraph 相关的两个区块**，且按**键名**脱敏。
 *
 * 为什么不整份贴出来：`~/.dsh/cordis.patch.yml` 是**所有** MCP 服务器共用的文件，
 * 别家的行里可能有 `headers`（带 token）/ `env` 这类值。诊断包是要贴进 issue 或
 * 发给别人的，整份导出等于顺手把别人的凭据也发出去。
 *
 * 为什么不是「值一律替换」（第一版就是这么写的，真机跑一遍才发现）：那样会把
 * `serverName` / `cwd` / `command` / `id` 也糊成 `<redacted>`——而这几个恰恰是
 * 排查要看的东西（serverName 撞名、cwd 钉错目录、command 不在 PATH 全在这里）。
 * 改成**按白名单放行、其余一律脱敏**：白名单里的键名本身不可能承载凭据。
 *
 * 为什么保留原始行而不是 dump YAML：排查要看「有没有两个 serverName 行、标记行
 * 是否被手改过、缩进对不对」，重新 dump 会把这些痕迹洗掉。
 */
function renderPatchExcerpt(file = patchPath()) {
    const probe = probePath(file);
    if (!probe.exists)
        return ['(文件不存在)'];
    let text;
    try {
        text = readFileSync(file, 'utf8');
    }
    catch (error) {
        return ['(读不到: ' + (error instanceof Error ? error.message : String(error)) + ')'];
    }
    const lines = text.split('\n');
    const ranges = [
        { label: '本插件区块', range: findBlock(lines, 'dsh-codegraph mcp managed', 'end dsh-codegraph mcp managed') },
        { label: 'dsh-mcp 卡片区块', range: findBlock(lines, DSH_MCP_BLOCK_KEY, DSH_MCP_BLOCK_END_KEY) },
    ];
    const out = [];
    for (const { label, range } of ranges) {
        if (range === null) {
            out.push(`[${label}] 不存在`);
            continue;
        }
        out.push(`[${label}] 第 ${range.start + 1}–${range.end} 行（敏感键的值已脱敏）`);
        out.push(...redactPatchLines(lines.slice(range.start, range.end)));
    }
    return out;
}
/**
 * 放行的键名：这些值是我们排查时真正要看的，且键名本身不可能承载凭据。
 * 不在表里的键（含未来新增的）一律脱敏——**fail-closed**：宁可少看见一个值，
 * 也不能把别家服务器的 token 带进 issue。
 */
const PATCH_SAFE_KEYS = new Set([
    'id',
    'name',
    'servername',
    'transport',
    'command',
    'args',
    'cwd',
    'disabled',
    'enabled',
]);
/**
 * 键名命中这里 → 它的**整棵子树**都要脱敏（`env:` 下的每个变量、`headers:` 下的
 * 每个 header 都算）。`key` 单独列出来是因为 `apiKey` / `keyFile` 这类写法；
 * `url` 也列进去（URL 里常带 token 查询串）。
 */
const PATCH_SENSITIVE_KEY = /auth|header|token|secret|password|passwd|credential|cookie|key|env|url/i;
/** 一行的键名（`key:` / `- key:` 两种形状）；取不到时 undefined。 */
function patchLineKey(line) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#'))
        return undefined;
    const body = trimmed.startsWith('- ') ? trimmed.slice(2) : trimmed;
    const index = body.indexOf(':');
    if (index <= 0)
        return undefined;
    const key = body.slice(0, index).trim();
    return key === '' ? undefined : key;
}
/**
 * 按行脱敏，维护一个「缩进 → 是否敏感」的栈。三条规则：
 *
 *  1. **容器行**（`key:` 后面没有值）本身不判断白名单——`config:` 这种结构性键
 *     必然不在白名单里，若也按「未知即敏感」处理，整个子树会被糊掉（第一版就
 *     踩了这个：真机跑出来 `serverName` 也成了 `<redacted>`）。容器只在
 *     **键名命中敏感词**时污染整棵子树（`headers:` / `env:` / `tokens:`）。
 *  2. **叶子行**（`key: value`）走白名单：白名单键留值（`serverName` / `cwd` /
 *     `command`…），其余一律 `<redacted>`——**fail-closed**，将来新增的凭据字段
 *     默认是安全的。
 *  3. **裸序列项**（`- xxx`，没有键）在敏感子树里整条替换，否则原样（`args` 的
 *     `- serve` 要看得见）。
 */
function redactPatchLines(lines) {
    const out = [];
    /** [缩进宽度, 该子树是否敏感] */
    const stack = [];
    for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed === '' || trimmed.startsWith('#')) {
            out.push('  ' + line);
            continue;
        }
        const indent = line.length - line.trimStart().length;
        // 同级或更浅 = 离开之前的子树
        while (stack.length > 0 && stack[stack.length - 1][0] >= indent)
            stack.pop();
        const parentSensitive = stack.length > 0 ? stack[stack.length - 1][1] : false;
        const isItem = trimmed.startsWith('- ');
        const key = patchLineKey(line);
        const colon = line.indexOf(':', isItem ? line.indexOf('- ') + 2 : 0);
        const hasValue = colon !== -1 && line.slice(colon + 1).trim() !== '';
        const nameSensitive = key !== undefined && PATCH_SENSITIVE_KEY.test(key);
        if (!hasValue) {
            if (key !== undefined)
                stack.push([indent, parentSensitive || nameSensitive]);
            out.push('  ' + line);
            continue;
        }
        if (key === undefined) {
            out.push(parentSensitive ? '  - <redacted>' : '  ' + line);
            continue;
        }
        const keep = !parentSensitive && !nameSensitive && PATCH_SAFE_KEYS.has(key.toLowerCase());
        out.push(keep ? '  ' + line : '  ' + line.slice(0, colon + 1) + ' <redacted>');
    }
    return out;
}
/** 进程是否还活着（EPERM 也算活着——存在但无权发信号）。 */
function processAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        return error.code === 'EPERM';
    }
}
/**
 * 收集 daemon 线索：`~/.codegraph/daemon.pid`（全局）+ `~/.codegraph/daemons/*.json`（按项目）。
 *
 * 两个位置都要看：本机实测全局 `daemon.pid` 记着 pid 76609 而该进程已 ESRCH，同时
 * `daemons/bbb978…json` 里还有第二个实例（pid 58981，root = 本仓库）——只看一处会得出
 * 「没有 daemon」的错误结论。
 */
function collectDaemons(home) {
    const pidFile = probePath(join(home, 'daemon.pid'));
    const entries = [];
    const dir = join(home, 'daemons');
    const names = listEntries(dir);
    if (names !== undefined) {
        for (const name of names.sort()) {
            if (!name.endsWith('.json'))
                continue;
            const file = join(dir, name);
            try {
                const parsed = JSON.parse(readFileSync(file, 'utf8'));
                const pid = typeof parsed.pid === 'number' ? parsed.pid : undefined;
                entries.push({
                    file,
                    root: typeof parsed.root === 'string' ? parsed.root : undefined,
                    pid,
                    version: typeof parsed.version === 'string' ? parsed.version : undefined,
                    startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : undefined,
                    alive: pid === undefined ? undefined : processAlive(pid),
                });
            }
            catch (error) {
                entries.push({ file, error: error instanceof Error ? error.message : String(error) });
            }
        }
    }
    const tail = readTail(join(home, 'daemon.log'), DIAGNOSTIC_LOG_TAIL_BYTES);
    return {
        pidFile,
        entries,
        logTail: tail === undefined
            ? undefined
            : tail.trimEnd().split('\n').slice(-DIAGNOSTIC_LOG_TAIL_LINES),
    };
}
/**
 * 把 daemon 线索拍成纯文本（人读 + 贴 issue 用）。
 * 刻意不「美化」成一句话：排查者需要的是 pid / root / 存活与否的原文。
 */
function renderDaemons(home) {
    const info = collectDaemons(home);
    const lines = [`daemon.pid: ${info.pidFile.exists ? '存在' : '不存在'}`];
    if (info.pidFile.readError !== undefined)
        lines.push(`  ⚠ 读不到: ${info.pidFile.readError}`);
    if (info.pidFile.exists) {
        try {
            const parsed = JSON.parse(readFileSync(info.pidFile.path, 'utf8'));
            const pid = typeof parsed.pid === 'number' ? parsed.pid : undefined;
            lines.push(`  pid=${String(parsed.pid)} version=${String(parsed.version)} socketPath=${String(parsed.socketPath)}`);
            if (pid !== undefined)
                lines.push(`  pid ${pid} 现在${processAlive(pid) ? '存活' : '已不存在（ESRCH）——登记是陈旧的，坏锁常与此有关'}`);
        }
        catch (error) {
            lines.push(`  ⚠ 解析失败: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    if (info.entries.length === 0) {
        lines.push('daemons/: 没有登记项（或目录不存在）');
    }
    else {
        lines.push(`daemons/: ${info.entries.length} 个登记项`);
        for (const entry of info.entries) {
            if (entry.error !== undefined) {
                lines.push(`  - ${entry.file}: ⚠ ${entry.error}`);
                continue;
            }
            lines.push(`  - root=${entry.root ?? '(未记)'} pid=${entry.pid ?? '(未记)'} version=${entry.version ?? '(未记)'}`
                + (entry.alive === true ? ' · pid 存活' : entry.alive === false ? ' · pid 已不存在' : ''));
        }
    }
    if (info.logTail !== undefined) {
        lines.push(`daemon.log 尾 ${info.logTail.length} 行：`);
        for (const line of info.logTail)
            lines.push('  ' + line);
    }
    return lines;
}
/**
 * 找出一段由开始/结束标记包裹的区块。
 * 开始行必须含 startKey 且不含 endKey（本插件的结束标记行同样包含开始关键子，
 * 只剩结束标记时不能把它当块头）；缺结束标记时只截取开始行本身。
 */
function findBlock(lines, startKey, endKey) {
    const start = lines.findIndex((line) => line.includes(startKey) && !line.includes(endKey));
    if (start === -1)
        return null;
    const end = lines.findIndex((line, index) => index > start && line.includes(endKey));
    return {
        start,
        end: end === -1 ? start + 1 : end + 1,
        markerStart: lines[start],
        markerEnd: end === -1 ? '' : lines[end],
    };
}
/** 把迁移阻断结果翻译成给用户 / 卡片 / 诊断包的明确原因。 */
function migrationBlockedReason(result) {
    if (result.status === 'external-row') {
        const row = result.externalRow;
        const where = row === undefined
            ? result.patchFile
            : row.file + '（' + row.role + '）'
                + (row.id === undefined ? '' : ' id=' + row.id)
                + (row.cwd === undefined ? '' : ' cwd=' + row.cwd);
        return '补丁文件存在区块外的手工 codegraph 行：' + where
            + '；插件不会覆盖用户显式配置，请把该行移入 dsh-mcp 托管区块或删除后重试';
    }
    if (result.status === 'parse-error') {
        return '解析补丁文件失败：' + (result.error ?? result.patchFile);
    }
    if (result.status === 'write-error') {
        return '迁移旧托管行写入失败：' + (result.error ?? result.patchFile);
    }
    return undefined;
}
/* ------------------------------------------------------------------ *
 * 工具函数
 * ------------------------------------------------------------------ */
/**
 * 本插件统一的 JSON body 读取：上限 512KB（kit 默认 1MB，这里显式收紧）。
 * 准入门（kit.admitRoute：本机回环围栏 ∪ 非本机宿主鉴权）/ writeJson 直接用 kit 的共享实现。
 */
const readBody = (req) => readJsonBody(req, MAX_JSON_BODY_BYTES);
function queryString(url) {
    try {
        return new URL(url ?? '/', 'http://localhost').searchParams;
    }
    catch {
        return new URLSearchParams();
    }
}
/**
 * 超时限定的规范化：正整数原样；**0 表示不限时**（CG23——旧实现把 0 和垃圾值一起
 * 静默回落到默认，用户写 `cliTimeoutMs: 0` 想表达「不限」，得到的却是 60s 且无提示）；
 * 负数 / 小数 / NaN / Infinity / 非数字回落默认值。
 *
 * CG58：以前只判 `>= 0`，于是 `cliTimeoutMs: 0.5` 会被原样收下——setTimeout 把它当
 * 1ms，每一次 CLI 调用都立刻超时，而报错只会说「超时，请调大 cliTimeoutMs」，用户
 * 看着自己写的 0.5 完全不明白。毫秒级配置本来就只该是整数。
 */
function timeoutOr(value, fallback) {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback;
}
/**
 * 纯函数：把插件配置规范化成 CLI 调用参数。
 * `command` 去空白后为空则回落 `codegraph`；超时只认非负有限数（0 = 不限时）；
 * `indexForce` 只认严格的 `true`（避免 `"false"` 之类的字符串被当成真）。
 */
export function resolveCliConfig(config) {
    return {
        command: config?.command?.trim() || 'codegraph',
        cliTimeoutMs: timeoutOr(config?.cliTimeoutMs, DEFAULT_CLI_TIMEOUT_MS),
        indexTimeoutMs: timeoutOr(config?.indexTimeoutMs, DEFAULT_INDEX_TIMEOUT_MS),
        indexForce: config?.indexForce === true,
    };
}
/**
 * worktree 清理订阅与 bridge 生命周期（scheduled 释放上游 / removed 清理残留 / final 后
 * 恢复 bridge）是否允许装配。bridge 是唯一 MCP 模式，只跟两个总开关有关；
 * autoIndex 只约束自动初始化/重建与 HEAD 自动写盘，不约束 worktree removed 的残留索引清理。
 */
export function bridgeLifecycleAllowed(input) {
    return input.enabled !== false && input.mcpIntegration !== false;
}
/**
 * 阶段 3：checkout HEAD watcher 与 HEAD 变化后的自动 index/sync 是否允许运行。
 * 在 bridgeLifecycleAllowed 基础上额外要求 autoIndex !== false（autoIndex=false 时绝不
 * 自动 index / sync）。worktree removed 的残留索引清理属于清理动作，不受此门禁影响。
 */
export function checkoutWatcherAllowed(input) {
    return bridgeLifecycleAllowed(input) && input.autoIndex !== false;
}
/**
 * `codegraph files` 参数（P2）。只读：列索引里的文件结构。
 * `--json` 走结构化输出，卡片按行渲染；`--filter` / `--pattern` / `--max-depth`
 * 都是 CLI 自带的旋钮，透传即可（不替用户做取舍）。
 */
export function filesArgs(cwd, options = {}) {
    const args = ['files', '--json', '--path', cwd];
    if (options.filter !== undefined && options.filter !== '')
        args.push('--filter', options.filter);
    if (options.pattern !== undefined && options.pattern !== '')
        args.push('--pattern', options.pattern);
    if (options.maxDepth !== undefined)
        args.push('--max-depth', String(options.maxDepth));
    return args;
}
/**
 * 弱边阈值：`instance-method` / `exact-match` 的置信度 ≤0.7 表示这条边是索引**按名字猜**出来的。
 *
 * 判据来自 codegraph 1.6.0 的 `resolution/name-matcher.js`（`matchMethodCall` 的降级阶梯），
 * 以及本机 60k 节点索引上的实际分布：
 *
 * | resolvedBy / confidence | 来历 | 弱边 |
 * | --- | --- | --- |
 * | `instance-method` 0.9、`qualified-name` 0.85/0.95、`import` 0.9/0.95、`exact-match` 0.9 | 按接收者类型/导入精确解析，方法真的在仓库里 | 否 |
 * | `instance-method` 0.8 | 接收者首字母大写当类名 | 否（保守放行） |
 * | `instance-method` 0.65 | 全仓同名方法打分，接收者与类名词重叠 ≥2 分就绑 | **是** |
 * | `instance-method` 0.7 | 全仓只有这一个同名方法，直接绑、不验证 | **是** |
 * | `exact-match` 0.7 / 0.4 | 接收者被抽取端丢掉，只剩裸名满仓匹配 | **是** |
 * | `fuzzy` 0.5 | 模糊匹配 | **是** |
 * | 无 `confidence` | 结构边：接口→实现、`implements`、`imports`、合成边 | 否（砍掉它图当场就断） |
 * | `framework` 0.7 | 按框架约定推导，误报形态与按名打分不同 | 否（收紧它属于另一件事） |
 */
const WEAK_CONFIDENCE_MAX = 0.7;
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
export function isWeakEdge(metadata) {
    if (typeof metadata !== 'string' || metadata === '')
        return false;
    let parsed;
    try {
        parsed = JSON.parse(metadata);
    }
    catch {
        return false;
    }
    if (parsed === null || typeof parsed !== 'object')
        return false;
    const record = parsed;
    const confidence = typeof record.confidence === 'number' ? record.confidence : undefined;
    // 没有 confidence 的是结构边（接口→实现等）：它们是图能连起来的前提，不是猜测
    if (confidence === undefined)
        return false;
    const resolvedBy = typeof record.resolvedBy === 'string' ? record.resolvedBy : '';
    if (resolvedBy === 'fuzzy')
        return true;
    return (resolvedBy === 'instance-method' || resolvedBy === 'exact-match') && confidence <= WEAK_CONFIDENCE_MAX;
}
/**
 * `codegraph context` 参数（P2）：为一个任务话题组装上下文（相关符号 + 关系 + 代码块）。
 * 与 `explore` 的区别是它面向「一个任务」而不是「一个区域」。
 */
export function contextArgs(cwd, task, options = {}) {
    const args = ['context', '--path', cwd];
    if (options.maxNodes !== undefined)
        args.push('--max-nodes', String(options.maxNodes));
    return [...args, '--', task];
}
/**
 * `codegraph explore` 参数（P2）：旗舰子命令，与 MCP 的 `codegraph_explore` 同输出。
 * 卡片补它是因为**模型**那条路走 MCP、而人在卡片上此前够不着同一个能力。
 */
export function exploreArgs(cwd, query, options = {}) {
    const args = ['explore', '--path', cwd];
    if (options.maxFiles !== undefined)
        args.push('--max-files', String(options.maxFiles));
    return [...args, '--', query];
}
/* ------------------------------------------------------------------ *
 * CLI 调用（全平台统一的 spawn 运行器）
 *
 * npm / pnpm / 独立安装器给的 CLI 在 Windows 上往往只有 `.cmd` shim，没有真正的
 * `.exe`（codegraph 就是如此）。`spawn` 默认 `shell: false` 时既不匹配 `.cmd`，
 * Node 又因 CVE-2024-27980 加固拒绝执行它——于是 Windows 上每一次调用都固定失败成
 * `spawn codegraph ENOENT`，卡片整块不可用。转义规则与 `%COMSPEC% /d /s /c` 的
 * 启动方式在 `@hyzyn/dsh-kit` 的 windows-shim（`@hyzyn/dsh-mcp` 的「连接测试」踩的
 * 是同一个坑），本包保留四个同名导出，别让既有消费者断掉。
 *
 * 为什么**两个平台**都走 spawn + 自管超时，而不是 POSIX 继续用 execFile（CG05）：
 *   - execFile 的 timeout 只发一次 SIGTERM，CLI 忽略它就永久挂起；而 POSIX 上
 *     kit 的 killProcessTree 原先是 no-op，等于没有任何兜底——10 分钟的 index
 *     谁也杀不掉；
 *   - 关掉标签页 / 点「取消」时（res close / POST /cancel）必须有人去收进程树，
 *     execFile 没有这个挂点。
 * 统一后：POSIX 用 detached: true 让 CLI 当进程组长（kill(-pid) 整树收杀的前提），
 * 超时与取消都走「SIGTERM → KILL_GRACE_MS → SIGKILL」的升级链；两条平台的失败
 * 形状经 settleCliRun 归一，cliErrorMessage 的判定（timedOut）对两者一致。
 * ------------------------------------------------------------------ */
export { escapeArgument, escapeCommand, taskkillArgs, windowsCommandLine } from '@hyzyn/dsh-kit';
/** SIGTERM 之后给 CLI 的清理宽限（删锁文件 / flush 输出）；仍不退就整组 SIGKILL。 */
const KILL_GRACE_MS = 3_000;
/**
 * 一次 CLI 调用的超时错误。`timedOut` 是给 cliErrorMessage 的**显式**标记
 * （CG22：以前靠 killed/signal 反推，任何带信号的死法——包括被 OOM 杀掉——都会被
 * 报成「超时」，把排障引向 cliTimeoutMs）。killed/signal 保留只是兼容旧断言。
 */
function timeoutError(command, timeoutMs) {
    const error = new Error(`Command failed: ${command} (timeout after ${timeoutMs}ms)`);
    error.killed = true;
    error.signal = 'SIGTERM';
    error.timedOut = true;
    return error;
}
/**
 * 收尾判定（纯函数，便于覆盖「超时与 close 竞态」）。
 *
 * 为什么必须显式带 `timedOut`：超时时我们先置标志再收进程树，而被杀的子进程会先
 * 触发 `close`——不认这个标志的话，close 分支会抢先以「Command failed: …」结案，
 * `cliErrorMessage` 就认不出超时，卡片报的错也不会点名 `cliTimeoutMs` /
 * `indexTimeoutMs`（Windows CI 上实测到的就是这个）。反过来，**非**超时的信号死亡
 * （被用户 / OOM 杀掉）不会进这个分支，卡片也就不会谎报「超时」。
 */
export function settleCliRun(input) {
    if (input.timedOut)
        return { ok: false, error: timeoutError(input.command, input.timeoutMs) };
    if (input.code === 0)
        return { ok: true, stdout: input.stdout };
    return { ok: false, error: new Error(`Command failed: ${input.command} ${input.args.join(' ')}\n${input.stderr}`) };
}
/**
 * spawn + 自管超时/取消的执行器（全平台唯一路径，CG05）。
 *
 * POSIX 上 `detached: true` 让 CLI 成为进程组长：kit 的 killProcessTree 对 -pid 发
 * 信号时才能连它拉起的子孙（daemon 预热等）一起收；Windows 分支经 cmd.exe
 * （portableSpawnPlan 决定），taskkill /T 本就收整树。stdout 上限按 MAX_BUFFER 卡，
 * 超限杀树报错。cmd.exe 的报错按控制台代码页解码（两个流各持一个容错解码器）。
 */
function runViaSpawn(command, args, cwd, timeoutMs, cancel) {
    return new Promise((resolve, reject) => {
        /*
         * 中和被测仓库 `.git/config` 里的「命令执行」配置（2026-10-19 外部测评 issue #13 第 5 条）。
         *
         * 直接执行者是上游 CLI 里的 `git ls-files` / `git diff`；而 `.git/config` 是**仓库内容**
         * 的一部分（压缩包、共享目录、别人给的目录都能带），它有两处能在 `git status` 这类
         * 「看起来只读」的操作里执行命令：
         *
         *   - `core.fsmonitor`：git 会把它当**程序**调用；
         *   - `core.hooksPath`：指向别处的 hooks 目录，`post-index-change` 之类照跑。
         *
         * 本插件连「查看状态」这种只读按钮都会起 CLI，所以用户点一下就可能触发。用
         * `GIT_CONFIG_COUNT` 把这两项在**子进程环境**里覆盖成空值（git ≥ 2.31 支持该机制；
         * 更老的 git 忽略这些变量，行为与改动前一致，不会更糟）。
         *
         * 为什么只覆盖这两项、不覆盖 `filter.<driver>.clean`：那个键的名字由 `.gitattributes`
         * 决定，事先不知道要覆盖哪个；要收它得让上游 CLI 配合（或用不触发过滤器的读法）。
         * 这一层的射程到此为止，边界写进 README 的安全段。
         */
        const gitNeutralizers = {
            GIT_CONFIG_COUNT: '2',
            GIT_CONFIG_KEY_0: 'core.fsmonitor',
            GIT_CONFIG_VALUE_0: '',
            GIT_CONFIG_KEY_1: 'core.hooksPath',
            GIT_CONFIG_VALUE_1: '/dev/null',
        };
        const child = spawnPortable(command, args, {
            cwd,
            windowsHide: true,
            detached: true,
            // 用户环境照旧继承（CLI 需要 PATH / HOME / 代理等），只在上面的两项 git 配置上覆盖
            env: { ...process.env, ...gitNeutralizers },
        });
        let stdout = '';
        let stderr = '';
        /**
         * stdout 已收的**字节数**（CG60）。
         *
         * 为什么单独记：判定上限时用的是 `chunk.length`（Buffer 的字节数），而 `stdout.length`
         * 是 JS 字符串的**字符**数——中文 / emoji 一个字节能占 3–4 个字节，混着加会让上限
         * 系统性偏松（最多放到 4 倍）。MAX_BUFFER 是给「CLI 输出失控」兜底的护栏，护栏本身
         * 不该有 4 倍的误差。
         */
        let stdoutBytes = 0;
        /** stderr 已收的字节数（同一口径，CG60）。 */
        let stderrBytes = 0;
        let settled = false;
        let timedOut = false;
        // cmd.exe 自己的报错（`'codegraph' 不是内部或外部命令…`）按**控制台代码页**写管道，
        // 中文系统是 CP936；直接 `chunk.toString()` 会把它解成乱码。两条流各持一个解码器：
        // CLI 的 stdout 是 UTF-8、cmd.exe 的 stderr 是 OEM，互不影响。
        const stdoutDecoder = createOutputDecoder();
        const stderrDecoder = createOutputDecoder();
        const drainDecoders = () => {
            stdout += stdoutDecoder.flush();
            stderr += stderrDecoder.flush();
        };
        /** SIGTERM 后留一个清理窗口，仍不走就整组 SIGKILL（不加宽限的 SIGKILL 会留下 codegraph.lock）。 */
        const terminate = () => {
            // 本运行器经 spawnPortable({ detached: true }) 启动、子进程是组长——group: true
            // 才能连子孙一起收；非 detached 的消费者（如 dsh-mcp 的连接测试）保持默认单杀（CG36）
            void killProcessTree(child.pid, 'SIGTERM', { group: true }).finally(() => {
                const escalation = setTimeout(() => {
                    void killProcessTree(child.pid, 'SIGKILL', { group: true });
                }, KILL_GRACE_MS);
                // 补刀计时器不为结束中的调用拖住宿主退出
                escalation.unref?.();
            });
        };
        const finish = (outcome) => {
            if (settled)
                return;
            settled = true;
            if (timer !== undefined)
                clearTimeout(timer);
            cancel?.removeEventListener('abort', onAbort);
            if (outcome.ok)
                resolve(outcome.stdout);
            else
                reject(outcome.error);
        };
        const settle = (code) => {
            drainDecoders();
            return settleCliRun({ command, args, timeoutMs, timedOut, code, stdout, stderr });
        };
        const onAbort = () => {
            if (settled)
                return;
            terminate();
            const error = new Error('codegraph 命令已取消');
            error.cancelled = true;
            finish({ ok: false, error });
        };
        cancel?.addEventListener('abort', onAbort, { once: true });
        // timeoutMs 为 0 表示不限时（CG23）：不设计时器
        const timer = timeoutMs > 0
            ? setTimeout(() => {
                // 先置标志、再连进程树一起收：被杀的子进程会先触发 close，标志不到位就会被
                // close 分支抢先结案，超时形状丢失
                timedOut = true;
                terminate();
                finish(settle(null));
            }, timeoutMs)
            : undefined;
        child.stdout?.on('data', (chunk) => {
            if (settled)
                return;
            // 字节数判定（CG60）：不能拿字符串长度与 Buffer 长度相加
            stdoutBytes += chunk.length;
            if (stdoutBytes > MAX_BUFFER) {
                terminate();
                finish({ ok: false, error: new Error(`stdout maxBuffer exceeded (${MAX_BUFFER} bytes)`) });
                return;
            }
            stdout += stdoutDecoder.decode(chunk);
        });
        child.stderr?.on('data', (chunk) => {
            if (settled)
                return;
            // stderr 不参与结果、只用于报错文案，所以不做杀进程，只停止累积（同样按字节计）
            if (stderrBytes < MAX_BUFFER) {
                stderrBytes += chunk.length;
                stderr += stderrDecoder.decode(chunk);
            }
        });
        child.on('error', (error) => finish({ ok: false, error }));
        child.on('close', (code) => finish(settle(code)));
    });
}
/**
 * 运行 codegraph CLI，返回 stdout；失败时抛错。
 *
 * `cancel` 可选：路由把「请求断连（res close 且未写完）/ POST /cancel」转成 AbortSignal
 * 传进来（CG05/CG30）——关掉标签页不该留下 10 分钟跑不完的 index。
 */
async function runCodegraph(command, args, cwd, timeoutMs, cancel) {
    return runViaSpawn(command, args, cwd, timeoutMs, cancel);
}
/** 探测失败原因保留多长：够放下一整条 cmd.exe 报错，又不至于让路由响应无限大。 */
const CLI_PROBE_ERROR_MAX = 600;
/**
 * 探测 CLI 是否真的可执行（`<command> --version`）。
 *
 * 只用于 systemPrompt 门禁：`command` 指向的 CLI 不存在时，不该向模型宣告
 * 「本机已安装 Codegraph 插件 / 可以用 codegraph 工具」——那是让模型去撞必然
 * 失败的调用。确定性失败（ENOENT / 非零退出 / cmd.exe 报错）按不可用处理，且
 * 不影响卡片的其它功能（路由会把真实报错显示出来）。
 *
 * 超时**不**在此判死（CG65）：启动争抢能把空闲 200ms 的命令拖过任何单次超时
 * （外部 issue 实测），超时只说明「这次没探明白」——结果带 `inconclusive: true`
 * 回去，由调用方按重试梯子补探。
 *
 * 但**为什么失败**必须带出去：报告里那次排障之所以要翻注册表、比对进程环境，
 * 就是因为卡片只说「探测不到」，而 `spawn codegraph ENOENT` 这句话被打进黑洞。
 */
async function probeCli(command, timeoutMs = CLI_PROBE_TIMEOUT_MS) {
    const at = Date.now();
    try {
        await runCodegraph(command, ['--version'], process.cwd(), timeoutMs);
        return { ok: true, at };
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const timedOut = error?.timedOut === true;
        return timedOut
            ? { ok: false, error: message.slice(0, CLI_PROBE_ERROR_MAX), at, inconclusive: true }
            : { ok: false, error: message.slice(0, CLI_PROBE_ERROR_MAX), at };
    }
}
/**
 * 把 CLI 调用的错误翻成卡片上看得懂的文案。
 *
 * 超时用运行器置的 **timedOut 标记**判定（CG22）：以前按 killed/signal 反推——任何
 * 带信号的死法（CLI 被 OOM 杀掉、被用户杀掉）都会被报成「超时」，把排障引向
 * cliTimeoutMs / indexTimeoutMs。取消（res close / /cancel）单独一句，别让用户
 * 以为是失败。
 */
function cliErrorMessage(error, timeoutMs, timeoutHint) {
    const failure = error;
    if (failure?.cancelled === true)
        return 'codegraph 命令已取消';
    if (failure?.timedOut === true)
        return `codegraph 命令超时（>${timeoutMs}ms）：可用插件配置 ${timeoutHint} 调大`;
    return error instanceof Error ? error.message : String(error);
}
function tryParseJson(text) {
    try {
        return JSON.parse(text);
    }
    catch {
        return undefined;
    }
}
/**
 * 有界登记表：容量固定，避免长期运行无限增长。
 *
 * 200 而不是 50：宿主「工作区」会整列并进来（实测一个 profile 就有 38 个），
 * 50 条时工作区+会话一挤，最近没打开过的项目会被淘汰出列表、看起来像「凭空消失」。
 */
const REGISTRY_LIMIT = 200;
/**
 * 项目注册表的落盘位置（PS1「项目汇总」）。
 *
 * 放在 `<DSH_HOME>/storages/` 而不是插件自己的目录：宿主已经把「跨会话留存的小数据」
 * 收在这里，且跟着 `DSH_HOME` 走——用户整体迁移数据目录时这份清单一起搬，不用再补一份
 * 迁移逻辑。落盘的意义是「凡是用过 codegraph 的项目都还在列表里」：原来的内存实现
 * 宿主一重启就清空，用户每次开机都要重新把项目点一遍。
 */
function projectsStorePath() {
    return join(dshHome(), 'storages', 'codegraph-projects.json');
}
/**
 * 会话查询与 MCP 调用会频繁更新 `note()`，落盘做防抖：
 * {@link SAVE_DEBOUNCE_MS} 内的多次登记合成一次写，避免只读路由带上连续的同步 IO。
 */
const SAVE_DEBOUNCE_MS = 500;
/**
 * 项目登记表：内存态 + 落盘（每实例一份）。
 *
 * 边界处理：写满 {@link REGISTRY_LIMIT} 之后**淘汰最久未见的**。
 *
 * 列表每次读取时都要补登记默认项目，但不能把后台刷新算作最近使用。
 * 用户访问和 MCP 请求正常更新访问时间，保留首次来源。
 */
/**
 * 解析落盘里的一条 AI 描述。形状不符（旧版本没有它 / 手改坏了）一律返回 undefined——
 * 描述是锦上添花的数据，不能让一份坏记录连累整个注册表加载。
 */
function parseProjectSummary(raw) {
    if (typeof raw !== 'object' || raw === null)
        return undefined;
    const source = raw;
    if (typeof source.text !== 'string' || source.text.trim() === '')
        return undefined;
    const basis = (typeof source.basis === 'object' && source.basis !== null ? source.basis : {});
    const origin = source.source;
    return {
        text: source.text.trim(),
        at: typeof source.at === 'number' && Number.isFinite(source.at) ? source.at : Date.now(),
        model: typeof source.model === 'string' ? source.model : 'unknown',
        basis: {
            fileCount: typeof basis.fileCount === 'number' ? basis.fileCount : 0,
            lastIndexed: typeof basis.lastIndexed === 'string' ? basis.lastIndexed : '',
        },
        // 旧记录没有这个字段：一律当自动生成，自动校准会照常刷新它。
        source: origin === 'manual' ? 'manual' : 'ai',
    };
}
/** 顶层构建文件：用来判断每个子系统是什么技术栈（只认常见名，不做全盘扫描）。 */
const MANIFEST_FILES = new Set([
    'package.json', 'tsconfig.json', 'CMakeLists.txt', 'Makefile', 'meson.build',
    'pom.xml', 'build.gradle', 'build.gradle.kts',
    'pubspec.yaml', 'Cargo.toml', 'go.mod', 'requirements.txt', 'pyproject.toml',
    'app.json', 'project.config.json', // 微信小程序
    'composer.json', 'Gemfile',
]);
/** README 候选名（按优先级；只读第一份存在的）。 */
const README_CANDIDATES = ['README.md', 'Readme.md', 'readme.md', 'README.zh.md', 'README.txt', 'README'];
function safeReaddir(dir) {
    try {
        return readdirSync(dir);
    }
    catch {
        return [];
    }
}
function detectManifests(entries) {
    const hits = [];
    for (const name of entries) {
        if (MANIFEST_FILES.has(name))
            hits.push(name);
        else if (name.endsWith('.pro') || name.endsWith('.ioc') || name.endsWith('.sln'))
            hits.push(name);
        else if (/^startup_stm32.*\.s$/i.test(name))
            hits.push('startup_stm32*.s');
    }
    return [...new Set(hits)].slice(0, 8);
}
/**
 * 读项目的「外形事实」：顶层目录、构建文件、README 首段。
 *
 * 刻意**不递归**：只 stat 顶层条目（一个项目通常几十个），成本固定在毫秒级。
 * 递归扫会在大仓库上变成一次遍历几万文件，而这个描述是后台任务，不该占 IO。
 */
export function readProjectFacts(projectPath, name) {
    const entries = safeReaddir(projectPath);
    const dirs = [];
    const loose = [];
    for (const entry of entries) {
        try {
            if (statSync(join(projectPath, entry)).isDirectory())
                dirs.push(entry);
            else
                loose.push(entry);
        }
        catch {
            /* 权限不足 / 已被删：跳过这一个，不让整份事实失败 */
        }
    }
    const topDirs = dirs.slice(0, 14).map((dir) => ({
        name: dir,
        manifests: detectManifests(safeReaddir(join(projectPath, dir))),
    }));
    let readme = '';
    for (const candidate of README_CANDIDATES) {
        try {
            const full = join(projectPath, candidate);
            if (!existsSync(full))
                continue;
            // 300 字足够判断用途；截断避免把一份大 README 全塞进提示词（材料越长，
            // 推理型模型越容易把 maxTokens 全花在 thinking 上）。
            readme = readFileSync(full, 'utf8').replace(/^\uFEFF/, '').slice(0, 300).trim();
            break;
        }
        catch {
            /* 读不了就跳过 */
        }
    }
    return {
        path: projectPath,
        name,
        topDirs,
        looseFiles: loose.length,
        manifests: detectManifests(entries),
        readme,
    };
}
/**
 * 组装「让模型写一句项目描述」的提示词。
 *
 * 输出要求写死在 system 里而不是 user：模型对 system 的服从度更高，而这条约束
 * （一句话、≤60 字、不编造业务）是唯一影响可用性的东西。
 */
export function buildSummaryMessages(facts, status) {
    const languages = Array.isArray(status.languages) ? status.languages.map(String) : [];
    const lines = [
        '项目名：' + facts.name,
        '文件数：' + String(status.fileCount ?? 0) + '，定义数：' + String(status.nodeCount ?? 0)
            + '，关系数：' + String(status.edgeCount ?? 0),
        '语言分布：' + (languages.length > 0 ? languages.join('、') : '未知'),
        '顶层构建文件：' + (facts.manifests.length > 0 ? facts.manifests.join('、') : '无'),
        '顶层散落文件数：' + String(facts.looseFiles),
        '顶层目录（括号内是该目录里的构建文件）：',
        ...facts.topDirs.map((dir) => '  - ' + dir.name
            + (dir.manifests.length > 0 ? '（' + dir.manifests.join('、') + '）' : '')),
    ];
    if (facts.readme !== '') {
        lines.push('README 首段：', facts.readme);
    }
    return {
        system: [
            '你是一个项目识别助手。根据给定的工程事实，用一句简体中文说明「这个项目是做什么的」。',
            '硬性要求：',
            '1. 只输出那一句话，不要引号、不要前缀、不要解释。',
            '2. 不超过 60 个汉字。',
            '3. 判定顺序（严格按此顺序，不要跳级）：',
            '   a. README 若说明了用途 → 以它为准，简述用途；',
            '   b. 否则若能在目录里识别出多个带构建文件的子系统 → 说「由 A（技术栈）、B（技术栈）组成」；',
            '   c. 只有「没有构建文件、也没有 README、目录之间看不出主线」时，才说「这是一个混合工作区」。',
            '   **不要因为夹带 backup / scripts / dist / db-backup 这类辅助目录就判成混合工作区**——',
            '   它们不是子系统，不该主导整句话。',
            '4. 只依据给定事实，不要编造业务细节（例如不要凭目录名猜「治疗什么病」）。',
        ].join('\n'),
        user: lines.join('\n'),
    };
}
/**
 * 枚举系统里所有 `codegraph serve --mcp` 进程。
 *
 * 为什么要枚举而不是记 PID：子进程是 `dsh-mcp-client` 起的，插件拿不到它的 pid。
 * 插件热重载时若对方没把子进程收干净，唯一的补救就是按命令行找回它们。
 *
 * Windows 走 PowerShell CIM（`wmic` 在新系统上已被弃用），其它平台走 `ps`。
 * 任何一步失败都返回空数组——**清理失败不能连累插件启动**。
 */
async function listCodegraphMcpProcesses() {
    try {
        if (process.platform === 'win32') {
            const ps = 'Get-CimInstance Win32_Process | '
                + "Where-Object { $_.CommandLine -like '*codegraph*serve*--mcp*' } | "
                + 'Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress';
            const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
                encoding: 'utf8',
                timeout: 15000,
                windowsHide: true,
            });
            const out = String(stdout).trim();
            if (out === '')
                return [];
            const parsed = JSON.parse(out);
            const rows = Array.isArray(parsed) ? parsed : [parsed];
            return rows.map((row) => {
                const item = row;
                return {
                    pid: Number(item.ProcessId ?? 0),
                    ppid: Number(item.ParentProcessId ?? 0),
                    commandLine: typeof item.CommandLine === 'string' ? item.CommandLine : '',
                };
            }).filter((row) => row.pid > 0);
        }
        const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8', timeout: 15000 });
        const rows = [];
        for (const line of String(stdout).split('\n')) {
            const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
            if (match === null)
                continue;
            const commandLine = match[3];
            if (!commandLine.includes('codegraph') || !commandLine.includes('serve') || !commandLine.includes('--mcp'))
                continue;
            rows.push({ pid: Number(match[1]), ppid: Number(match[2]), commandLine });
        }
        return rows;
    }
    catch {
        return [];
    }
}
/** 进程是否还活着（`kill(pid, 0)` 只探测、不发信号）。 */
function isProcessAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch {
        return false;
    }
}
/**
 * 杀掉「父进程已消失」的 MCP **代理**进程，返回被杀的 PID。
 *
 * 判据只有一条：**父进程不存在**。活着的会话一定有一个活着的客户端进程当父；
 * 父没了就说明没有任何客户端能再连上它（stdio 管道另一端已断），它只是还在占内存。
 * 这条判据刻意保守——宁可漏杀，也不误杀正在被使用的进程。
 *
 * 注意：`serve --mcp --path <root>` 的 CodeGraph daemon 是 detached 启动的，ppid=1 是
 * 设计；它由 CodeGraph 自己按客户端数/空闲超时退出，不归这里清理（否则在测试或第二个
 * 宿主里会误杀正在服务的 daemon，见 process-cleanup.ts）。
 */
async function killOrphanMcpProcesses(log) {
    const killed = [];
    for (const proc of await listCodegraphMcpProcesses()) {
        if (!shouldKillOrphanMcp(proc, process.pid, isProcessAlive))
            continue;
        try {
            process.kill(proc.pid, 'SIGKILL');
            killed.push(proc.pid);
        }
        catch {
            /* 已被别人清掉 / 权限不足：都不该让清理流程中断 */
        }
    }
    if (killed.length > 0) {
        log('[dsh-codegraph] 清理孤儿 MCP 进程（父进程已退出）：' + killed.join(', '));
    }
    return killed;
}
function createProjectRegistry(storePath = projectsStorePath()) {
    const seen = new Map();
    /** 用户从名单移除过的路径；只在自动登记（onlyIfNew）时拦截，显式使用会解除。 */
    const removed = new Set();
    // 载入：文件不存在 / JSON 损坏 / 形状不符一律当空表，**不抛错**——注册表是展示用的
    // 辅助数据，一份坏文件不该让整个插件起不来（那会把用户锁在「插件加载失败」里）。
    if (storePath !== undefined) {
        try {
            if (existsSync(storePath)) {
                const raw = JSON.parse(readFileSync(storePath, 'utf8'));
                const rawRemoved = Array.isArray(raw?.removed)
                    ? (raw.removed)
                    : [];
                for (const value of rawRemoved) {
                    if (typeof value === 'string' && value.trim() !== '')
                        removed.add(value.trim());
                }
                const rows = Array.isArray(raw?.projects)
                    ? (raw.projects)
                    : [];
                for (const row of rows) {
                    if (typeof row !== 'object' || row === null)
                        continue;
                    const entry = row;
                    if (typeof entry.path !== 'string' || entry.path.trim() === '')
                        continue;
                    const at = typeof entry.lastSeenAt === 'number' && Number.isFinite(entry.lastSeenAt)
                        ? entry.lastSeenAt
                        : Date.now();
                    // 同一个路径既被移除又在旧记录里时，以移除标记为准，避免把自己带回来。
                    if (removed.has(entry.path))
                        continue;
                    seen.set(entry.path, {
                        at,
                        firstVia: typeof entry.via === 'string' && entry.via !== '' ? entry.via : '历史记录',
                        hidden: entry.hidden === true,
                        summary: parseProjectSummary(entry.summary),
                        ...(typeof entry.displayName === 'string' && entry.displayName.trim() !== ''
                            ? { displayName: entry.displayName.trim() }
                            : {}),
                    });
                }
            }
        }
        catch {
            seen.clear();
            removed.clear();
        }
    }
    let timer;
    const write = () => {
        if (storePath === undefined)
            return;
        try {
            mkdirSync(dirname(storePath), { recursive: true });
            const projects = [...seen.entries()]
                .sort((a, b) => b[1].at - a[1].at)
                .map(([path, info]) => ({
                path,
                via: info.firstVia,
                lastSeenAt: info.at,
                hidden: info.hidden,
                ...(info.summary === undefined ? {} : { summary: info.summary }),
                ...(info.displayName === undefined ? {} : { displayName: info.displayName }),
            }));
            writeFileAtomic(storePath, JSON.stringify({ version: 1, projects, removed: [...removed].sort() }, null, 2));
        }
        catch {
            // 落盘失败不影响内存态：下一次 note 会再试
        }
    };
    const scheduleSave = () => {
        if (storePath === undefined || timer !== undefined)
            return;
        timer = setTimeout(() => {
            timer = undefined;
            write();
        }, SAVE_DEBOUNCE_MS);
        timer.unref?.();
    };
    const note = (path, via, onlyIfNew = false) => {
        if (typeof path !== 'string')
            return;
        const trimmed = path.trim();
        if (trimmed === '')
            return;
        // 只登记已索引的**根**：会话 cwd 可能是 monorepo 子目录，归到根才与切换语义一致；
        // 未索引目录也记（用户会想知道「这个项目还没索引」），但键用原路径。
        const key = resolveIndexedRoot(trimmed) ?? trimmed;
        const existing = seen.get(key);
        // 用户删掉的记录不该被自动来源（宿主工作区 / 活跃会话 / GUI 当前项目）重新带回来；
        // 显式使用（MCP 调用、status 查询、重新设为当前项目）会解除 removed 并恢复登记。
        if (removed.has(key)) {
            if (onlyIfNew === true)
                return;
            removed.delete(key);
        }
        // 自动刷新列表不代表用户访问过每个工作区，也不应反复重写登记文件。
        if (onlyIfNew && existing !== undefined)
            return;
        // `hidden` / `summary` 是用户与 AI 的既有结果，note() 绝不能重置——否则用户隐藏过的
        // 项目会自己冒出来、已经写好的描述会在下次状态刷新时被抹掉。
        seen.set(key, {
            at: Date.now(),
            firstVia: existing?.firstVia ?? via,
            hidden: existing?.hidden === true,
            ...(existing?.summary === undefined ? {} : { summary: existing.summary }),
            ...(existing?.displayName === undefined ? {} : { displayName: existing.displayName }),
        });
        if (seen.size > REGISTRY_LIMIT) {
            // 淘汰最久未见的；至少保留一个，避免集合被清空
            const oldest = [...seen.entries()].sort((a, b) => a[1].at - b[1].at)[0];
            if (oldest !== undefined)
                seen.delete(oldest[0]);
        }
        scheduleSave();
    };
    const list = () => {
        const now = Date.now();
        const items = new Map();
        for (const [path, info] of [...seen]) {
            // MCP 在自动 init 之前就登记 projectPath。索引出现后把旧子目录键归到实际根，
            // 否则会有两行指向同一份索引，改名和隐藏还会查不到原来的记录。
            const root = resolveIndexedRoot(path);
            const key = root ?? path;
            let entry = seen.get(key) ?? info;
            if (key !== path) {
                entry = {
                    ...entry,
                    at: Math.max(entry.at, info.at),
                    displayName: entry.displayName ?? info.displayName,
                    hidden: entry.hidden || info.hidden,
                    summary: entry.summary?.source === 'manual' ? entry.summary : info.summary ?? entry.summary,
                };
                seen.delete(path);
                seen.set(key, entry);
                scheduleSave();
            }
            items.set(key, {
                path: key,
                name: entry.displayName ?? basename(key),
                displayName: entry.displayName,
                indexed: root !== undefined,
                seenAgoMs: Math.max(0, now - entry.at),
                via: entry.firstVia,
                hidden: entry.hidden,
                summary: entry.summary,
            });
        }
        return [...items.values()].sort((a, b) => Number(b.indexed) - Number(a.indexed) || a.seenAgoMs - b.seenAgoMs);
    };
    const flush = () => {
        if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
        }
        write();
    };
    const setHidden = (path, hidden) => {
        if (typeof path !== 'string')
            return false;
        const trimmed = path.trim();
        if (trimmed === '')
            return false;
        // 与 note() 同一套键归一化：前端拿到的可能是会话 cwd（monorepo 子目录），
        // 而注册表按索引根存。
        const key = resolveIndexedRoot(trimmed) ?? trimmed;
        const existing = seen.get(key);
        if (existing === undefined)
            return false;
        if (existing.hidden === hidden)
            return true;
        seen.set(key, { ...existing, hidden });
        scheduleSave();
        return true;
    };
    const remove = (path) => {
        if (typeof path !== 'string')
            return false;
        const trimmed = path.trim();
        if (trimmed === '')
            return false;
        const key = resolveIndexedRoot(trimmed) ?? trimmed;
        if (!seen.has(key))
            return false;
        seen.delete(key);
        removed.add(key);
        scheduleSave();
        return true;
    };
    const setSummary = (path, summary) => {
        if (typeof path !== 'string')
            return false;
        const trimmed = path.trim();
        if (trimmed === '')
            return false;
        const key = resolveIndexedRoot(trimmed) ?? trimmed;
        const existing = seen.get(key);
        if (existing === undefined)
            return false;
        seen.set(key, { ...existing, summary });
        scheduleSave();
        return true;
    };
    const setDisplayName = (path, displayName) => {
        if (typeof path !== 'string')
            return false;
        const trimmed = path.trim();
        if (trimmed === '')
            return false;
        const key = resolveIndexedRoot(trimmed) ?? trimmed;
        const existing = seen.get(key);
        if (existing === undefined)
            return false;
        seen.set(key, { ...existing, displayName });
        scheduleSave();
        return true;
    };
    return { note, list, flush, remove, setHidden, setSummary, setDisplayName };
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
function createMetricsCollector() {
    let table = new Map();
    const since = Date.now();
    const projectKeyFor = (session) => {
        const cwd = session?.header?.cwd;
        if (typeof cwd !== 'string' || cwd === '')
            return '(未知项目)';
        // 已索引 → 归到仓库根；未索引也要记（那些项目恰恰是「该 init」的候选）
        return resolveIndexedRoot(cwd) ?? cwd;
    };
    const access = {
        snapshot() {
            const projects = {};
            const summaries = [];
            // 分组合计：只对**有记录**的项目求和，并分别标记 indexed
            const buckets = { indexed: emptyCounts(), unindexed: emptyCounts() };
            for (const [project, counts] of table) {
                projects[project] = counts;
                const indexed = indexState(project) === 'indexed';
                summaries.push(summarizeAdoption(project, counts, indexed));
                const target = indexed ? buckets.indexed : buckets.unindexed;
                target.codegraph += counts.codegraph;
                target.file += counts.file;
                target.discovery += counts.discovery;
                target.other += counts.other;
            }
            // 调用多的排前面：卡片一眼看到最活跃的项目
            summaries.sort((a, b) => b.exploratory - a.exploratory || a.project.localeCompare(b.project));
            return {
                projects,
                summaries,
                grouped: {
                    // project 字段在分组视图里是标签而非真实路径
                    indexed: summarizeAdoption('（已索引项目）', buckets.indexed, true),
                    unindexed: summarizeAdoption('（未索引项目）', buckets.unindexed, false),
                },
                since,
            };
        },
    };
    return {
        access,
        attach(ctx) {
            ctx.on('session/event', (...args) => {
                const session = args[0];
                const event = args[1];
                if (event === null || typeof event !== 'object')
                    return;
                if (event.type !== 'tool/call')
                    return;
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
                const name = event.data?.name ?? event.name;
                // 没有可读名字的 tool/call 是**畸形事件**，直接丢弃而不是记进 other：
                // 它会凭空抬高分母（「其它工具」那一列）并让「探索次数」看起来更可信，
                // 而真实原因是事件载荷不对——宁可少记，不要记错。
                if (typeof name !== 'string' || name.trim() === '')
                    return;
                table = foldToolCall(table, name, projectKeyFor(session));
            });
        },
    };
}
/* ------------------------------------------------------------------ *
 * 路由
 * ------------------------------------------------------------------ */
/** query 的 limit 上限：CLI 对超大值会静默回空结果，这里钳住（CG10）。 */
const MAX_QUERY_LIMIT = 10_000;
/** `/diagnose` 用：把自动索引维护的最近失败 / 冷却 / 进行中状态渲染成可读段落。 */
function renderIndexMaintenanceStates(service) {
    const states = service.states();
    if (states.length === 0)
        return ['（本次宿主运行期间还没有自动维护失败、冷却或进行中记录）'];
    return states.flatMap((entry) => {
        const lines = [`根：${entry.root}${entry.inFlight === undefined ? '' : ` · 进行中：${entry.inFlight}`}`];
        if (entry.cooldownUntil !== undefined) {
            const seconds = Math.max(1, Math.ceil((entry.cooldownRemainingMs ?? 0) / 1000));
            lines.push(`  冷却：剩余 ${seconds} 秒（至 ${new Date(entry.cooldownUntil).toISOString()}）`);
        }
        if (entry.lastFailure !== undefined) {
            lines.push(`  最近失败：${new Date(entry.lastFailure.at).toISOString()} [${entry.lastFailure.action}] ${entry.lastFailure.path}`);
            lines.push(...entry.lastFailure.message.split('\n').map((line) => '    ' + line));
        }
        else {
            lines.push('  最近失败：无');
        }
        return lines;
    });
}
function makeRoutes(ctx, cli, defaultPath, 
/**
 * CLI 探测状态访问口（见 CliProbeAccess）：闭包读，因为探测是异步的、可能晚于路由
 * 注册；也可由卡片显式触发重探。
 */
cliProbe, 
/**
 * 本实例的生效设置访问口（CG25）：路由读**本实例**的 runtime，不再读模块级单例——
 * 「同名不同 id」的手写行能让两个实例并存，第二份挂载覆盖掉全局单例后，第一份的
 * 路由闭包就会拿错设置。
 */
runtime, 
/**
 * 采纳率收集器访问口（ROADMAP P1）。与 runtime 同理走闭包：collector 在 apply 里
 * 创建、可能晚于路由注册，且必须**每实例一份**（两个实例并存时不该共享计数）。
 */
metrics, 
/** 已索引项目登记表（P2 项目列表）：路由上报候选，`/projects` 读它。 */
projects, 
/**
 * 把宿主的「工作区」并进项目登记表：每个工作区都是用户**已经加过**的目录，
 * 项目列表不该再让他加第二次。路由每次打开时调一次（服务是内存缓存，
 * 新加的工作区不用重启就能看到）。
 */
syncWorkspaces, 
/** 单例 bridge、旧行迁移结果与阻断原因访问口。 */
bridgeRuntime, 
/**
 * 手动重新生成一个项目的 AI 描述（概览页「重新生成」按钮）。
 *
 * 由 apply 注入而不是直接读 `config`：路由与 llm 服务不在同一作用域，而且这份
 * 能力要等真正被调用时才去读宿主当前模型。
 */
generateSummary, 
/** 阶段 2：自动索引维护协调器（/diagnose、/default-path 读状态；手动 /init、/index 清冷却）。 */
indexMaintenance, 
/** 与协调器共用的桥接维护窗口（自动 init/rebuild 与手动 /init /index /sync /uninit 同一队列）。 */
withBridgeMaintenance, 
/**
 * 阶段 3：显式路径（/status、/default-path、/init 等）定位到 indexed root 时尝试挂
 * checkout HEAD watcher。门禁（enabled/mcpIntegration/autoIndex）与 pending 判定由
 * apply 注入的回调负责，未允许时是 no-op。
 */
watchIndexedRoot) {
    const guard = (req, res, method) => {
        const rejection = admitRoute(ctx, req);
        if (rejection !== undefined) {
            writeJson(res, rejection.status, { error: rejection.error });
            return false;
        }
        if (req.method !== method) {
            writeJson(res, 405, { error: 'method not allowed: ' + String(req.method) });
            return false;
        }
        return true;
    };
    /** 当前生效设置；runtime 还没建好时退回安全默认值。 */
    const currentSettings = () => runtime()?.current ?? {
        enabled: true,
        defaultPath: defaultPath || process.cwd(),
        mcpIntegration: true,
        announce: true,
        usage: true,
    };
    const currentBridge = () => bridgeRuntime().bridge.status();
    const currentMcpTools = () => {
        const current = currentSettings();
        const info = bridgeRuntime();
        return describeMcpToolState({
            enabled: current.enabled,
            mcpIntegration: current.mcpIntegration,
            blockedReason: info.blockedReason,
            bridge: info.bridge.status(),
        });
    };
    const migrationSnapshot = () => bridgeRuntime().migration;
    /**
     * GUI/API 当前项目：settings 里保存过的 defaultPath 优先，其次插件配置 / 进程 cwd。
     * 只作为 GUI 查询、项目列表与汇总的当前项目；MCP 任何路径都不读取它。
     */
    const currentDefaultPath = () => {
        const current = runtime()?.current.defaultPath.trim();
        return current !== undefined && current !== '' ? current : defaultPath || process.cwd();
    };
    const resolvePath = (params) => {
        const target = params.get('path')?.trim() || currentDefaultPath();
        // GUI 的只读查询/状态入口同样算「显式路径」：bridge 生效且条件满足时挂 HEAD watcher。
        watchIndexedRoot(target);
        return target;
    };
    /**
     * 最近一次 CLI 失败的原文（诊断包要用，ROADMAP P1-b）。
     *
     * 为什么记在内存而不是让用户去翻日志：失败发生在哪次点击、原文是什么，是排查的
     * 第一现场；宿主日志未必开着，卡片上的报错刷新一次就没了。这里只留最近一条，
     * 不设上限会长成泄漏；`at` / `kind` / `path` 三项就够定位。
     */
    let lastCliFailure;
    const rememberFailure = (kind, path, error) => {
        const message = cliErrorMessage(error, kind === 'index' ? cli.indexTimeoutMs : cli.cliTimeoutMs, kind === 'index' ? 'indexTimeoutMs' : 'cliTimeoutMs');
        lastCliFailure = { at: Date.now(), kind, path, error: message };
    };
    /** 查询类命令的失败响应：超时文案指向 cliTimeoutMs。 */
    const failCli = (res, cwd, error) => {
        rememberFailure('cli', cwd, error);
        writeJson(res, 500, { ok: false, error: cliErrorMessage(error, cli.cliTimeoutMs, 'cliTimeoutMs'), path: cwd });
    };
    /** 索引类命令的失败响应：超时文案指向 indexTimeoutMs。 */
    const failIndex = (res, cwd, error) => {
        rememberFailure('index', cwd, error);
        writeJson(res, 500, { ok: false, error: cliErrorMessage(error, cli.indexTimeoutMs, 'indexTimeoutMs'), path: cwd });
    };
    /**
     * 目标必须真是个目录——`init` 会往这里写 `.codegraph/`，不能凭字符串就开工。
     * 返回 undefined 表示通过；否则是给用户的 400 文案。与 default-path 的 POST 同一套判定。
     */
    const directoryError = (target) => {
        try {
            if (!existsSync(target))
                return '路径不存在: ' + target;
            if (!statSync(target).isDirectory())
                return '路径不是目录: ' + target;
            return undefined;
        }
        catch (error) {
            return '路径不可访问: ' + (error instanceof Error ? error.message : String(error));
        }
    };
    /**
     * 解析 limit / depth 这类「正整数」查询参数（CG10）。缺省返回 undefined（由调用方
     * 取默认）；给了但不是正整数时返回 400 文案——CLI 对 `-1` 与 `99999999999` 都回
     * exit 0 + []（静默空结果），必须在进 CLI 之前挡下。
     */
    const positiveIntParam = (raw, name) => {
        if (raw === undefined || raw === '')
            return {};
        const parsed = Number(raw);
        if (!Number.isInteger(parsed) || parsed < 1)
            return { error: `${name} 必须是正整数: ${raw}` };
        return { value: parsed };
    };
    /** 运行中的 CLI 调用登记表（cwd → 控制器）：POST /cancel 的靶子（CG05）。 */
    const activeRuns = new Map();
    /** 登记 / 注销一次可取消运行；注销时只摘自己的那一份（同 cwd 并发时后写者胜）。 */
    const trackRun = (cwd, controller) => {
        activeRuns.set(cwd, controller);
        return () => {
            if (activeRuns.get(cwd) === controller)
                activeRuns.delete(cwd);
        };
    };
    /**
     * 请求断连 → abort（CG30）：客户端没在等了，CLI 没理由继续跑完 10 分钟。
     *
     * 为什么挂在 **res 的 close** 上而不是 req 的 aborted——后者在 body 消费完之后
     * **不会触发**（真机 HTTP 实测：POST body 读完后客户端销毁连接，事件只有
     * `res:close` 且 `writableEnded=false`，`req 'aborted'` 从头到尾不来）。close 在
     * 正常完成时也会发，用 writableEnded 区分「没写完就断了」和「写完了才关」。
     */
    const abortOnDisconnect = (res, controller) => {
        const withOn = res;
        if (typeof withOn.on !== 'function')
            return;
        withOn.on('close', () => {
            const writableEnded = res.writableEnded;
            if (writableEnded !== true)
                controller.abort();
        });
    };
    const run = async (args, cwd, timeoutMs = cli.cliTimeoutMs, cancel) => {
        const output = await runCodegraph(cli.command, args, cwd, timeoutMs, cancel);
        return { ok: true, output, data: tryParseJson(output) };
    };
    const runJson = async (args, cwd) => {
        const output = await runCodegraph(cli.command, args, cwd, cli.cliTimeoutMs);
        const data = tryParseJson(output);
        if (data === undefined) {
            return { ok: true, output, data: { raw: output } };
        }
        return { ok: true, output, data };
    };
    /**
     * POST 路由的 body 门禁（CG01）：kit 的 readJsonBody 对畸形 / 超限 / 空 / 非对象
     * body 一律返回 undefined 且**不抛错**——不在这里 400 的话，「请求体没读出来」就
     * 长得像「用户没指定路径」，写操作会在默认项目上执行。
     */
    const readPostBody = async (req, res) => {
        const body = await readBody(req);
        if (body === undefined) {
            writeJson(res, 400, { error: 'invalid JSON body' });
            return undefined;
        }
        return body;
    };
    // 卡片和面板共用轻量快照。轮询只查磁盘上的索引标记，不为列表逐项启动 CLI。
    const listProjects = async (req, res) => {
        if (!guard(req, res, 'GET'))
            return;
        syncWorkspaces();
        const { defaultPath } = currentSettings();
        projects.note(defaultPath, 'GUI 当前项目', true);
        const items = projects.list();
        writeJson(res, 200, {
            ok: true,
            projects: items,
            indexedCount: items.filter((item) => item.indexed).length,
            effectivePath: currentDefaultPath(),
            defaultPath,
        });
    };
    return [
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/status',
            handler: async (req, res) => {
                if (!guard(req, res, 'GET'))
                    return;
                const params = queryString(req.url);
                const cwd = resolvePath(params);
                // 路径不存在时 CLI 会 exit 0 + initialized:false——「目录没了」长得像「没初始化」，
                // 卡片还会给出一个注定失败的「初始化索引」按钮。先在这里 400（CG10 同类）。
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                try {
                    const { output, data } = await runJson(['status', '--json', '--', cwd], cwd);
                    // 查过状态 = 用户正在关注这个项目 → 进项目列表（P2）
                    projects.note(cwd, 'status 查询');
                    watchIndexedRoot(cwd);
                    // CLI 会越过 .git 向上找库。子仓未初始化时，不能把父仓的统计或操作展示给它。
                    const status = data;
                    if (status?.initialized === true && typeof status.projectPath === 'string'
                        && canonicalPath(status.projectPath) !== canonicalPath(resolveIndexedRoot(cwd) ?? cwd)) {
                        const local = { initialized: false, projectPath: cwd, version: status.version, lastIndexed: null };
                        writeJson(res, 200, { ok: true, path: cwd, status: local, raw: JSON.stringify(local) });
                        return;
                    }
                    writeJson(res, 200, { ok: true, path: cwd, status: data, raw: output });
                }
                catch (error) {
                    failCli(res, cwd, error);
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/query',
            handler: async (req, res) => {
                if (!guard(req, res, 'GET'))
                    return;
                const params = queryString(req.url);
                const cwd = resolvePath(params);
                const q = params.get('q')?.trim() ?? '';
                if (!q) {
                    writeJson(res, 400, { error: '缺少 q 参数' });
                    return;
                }
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                const limitCheck = positiveIntParam(params.get('limit')?.trim(), 'limit');
                if (limitCheck.error !== undefined) {
                    writeJson(res, 400, { error: limitCheck.error });
                    return;
                }
                const limit = Math.min(limitCheck.value ?? 10, MAX_QUERY_LIMIT);
                // `-k/--kind`（P2 查询参数面板）：CLI 自带按节点类型过滤（function / class 等）。
                // 值不做白名单——CLI 对未知 kind 自己会处理（回空结果），插件不该硬编码类型表
                // （上游加新 kind 时这里不必跟着改）。
                const kind = params.get('kind')?.trim();
                if (kind !== undefined && kind !== '' && kind.startsWith('-')) {
                    writeJson(res, 400, { error: 'kind 不能以 - 开头: ' + kind });
                    return;
                }
                try {
                    // 位置参数前补 `--`（CG09）：`-abc` 会撞上 commander 的 unknown option、
                    // `-h` 更是 exit 0 + help 文本——卡片只能把它显示成「没有结果」
                    const args = ['query', '--json', '--path', cwd, '--limit', String(limit)];
                    if (kind !== undefined && kind !== '')
                        args.push('--kind', kind);
                    args.push('--', q);
                    const { output, data } = await runJson(args, cwd);
                    writeJson(res, 200, { ok: true, path: cwd, results: data, raw: output });
                }
                catch (error) {
                    failCli(res, cwd, error);
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/callers',
            handler: async (req, res) => {
                if (!guard(req, res, 'GET'))
                    return;
                const params = queryString(req.url);
                const cwd = resolvePath(params);
                const symbol = params.get('symbol')?.trim() ?? '';
                if (!symbol) {
                    writeJson(res, 400, { error: '缺少 symbol 参数' });
                    return;
                }
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                // `-l/--limit` 是 P2 补的旋钮（CLI 默认 20：大符号上默认值会把结果截断，
                // 而卡片此前无从知道被截了）
                const limitCheck = positiveIntParam(params.get('limit')?.trim(), 'limit');
                if (limitCheck.error !== undefined) {
                    writeJson(res, 400, { error: limitCheck.error });
                    return;
                }
                try {
                    // `--` 见 query 路由（CG09）
                    const args = ['callers', '--json', '--path', cwd];
                    if (limitCheck.value !== undefined)
                        args.push('--limit', String(Math.min(limitCheck.value, MAX_QUERY_LIMIT)));
                    args.push('--', symbol);
                    const { output, data } = await runJson(args, cwd);
                    writeJson(res, 200, { ok: true, path: cwd, symbol, callers: data, raw: output });
                }
                catch (error) {
                    failCli(res, cwd, error);
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/callees',
            handler: async (req, res) => {
                if (!guard(req, res, 'GET'))
                    return;
                const params = queryString(req.url);
                const cwd = resolvePath(params);
                const symbol = params.get('symbol')?.trim() ?? '';
                if (!symbol) {
                    writeJson(res, 400, { error: '缺少 symbol 参数' });
                    return;
                }
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                // 同 callers：`-l/--limit` 是 P2 补的旋钮
                const limitCheck = positiveIntParam(params.get('limit')?.trim(), 'limit');
                if (limitCheck.error !== undefined) {
                    writeJson(res, 400, { error: limitCheck.error });
                    return;
                }
                try {
                    const args = ['callees', '--json', '--path', cwd];
                    if (limitCheck.value !== undefined)
                        args.push('--limit', String(Math.min(limitCheck.value, MAX_QUERY_LIMIT)));
                    args.push('--', symbol);
                    const { output, data } = await runJson(args, cwd);
                    writeJson(res, 200, { ok: true, path: cwd, symbol, callees: data, raw: output });
                }
                catch (error) {
                    failCli(res, cwd, error);
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/impact',
            handler: async (req, res) => {
                if (!guard(req, res, 'GET'))
                    return;
                const params = queryString(req.url);
                const cwd = resolvePath(params);
                const symbol = params.get('symbol')?.trim() ?? '';
                if (!symbol) {
                    writeJson(res, 400, { error: '缺少 symbol 参数' });
                    return;
                }
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                // depth 只挡垃圾值（CG10），不做上限钳制：CLI 自己把 --depth 夹到 10（实测）
                const depthCheck = positiveIntParam(params.get('depth')?.trim(), 'depth');
                if (depthCheck.error !== undefined) {
                    writeJson(res, 400, { error: depthCheck.error });
                    return;
                }
                const depth = String(depthCheck.value ?? 2);
                try {
                    const { output, data } = await runJson(['impact', '--json', '--path', cwd, '--depth', depth, '--', symbol], cwd);
                    writeJson(res, 200, { ok: true, path: cwd, symbol, impact: data, raw: output });
                }
                catch (error) {
                    failCli(res, cwd, error);
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/node',
            handler: async (req, res) => {
                if (!guard(req, res, 'GET'))
                    return;
                const params = queryString(req.url);
                const cwd = resolvePath(params);
                const name = params.get('name')?.trim() ?? '';
                if (!name) {
                    writeJson(res, 400, { error: '缺少 name 参数' });
                    return;
                }
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                const file = params.get('file')?.trim();
                if (file !== undefined && file.startsWith('-')) {
                    // `--file -foo` 的值会被 commander 吃掉，同样会造成静默空结果（CG10 同类）
                    writeJson(res, 400, { error: 'file 不能以 - 开头: ' + file });
                    return;
                }
                const args = ['node', '--path', cwd];
                if (file)
                    args.push('--file', file);
                // 刻意**不带 --json**：CLI 的 node 子命令没有这个旗标（实测 `unknown option`，
                // 1.5.0 / 1.6.0 都是）——路由解析靠的是输出本身；这条约束由测试钉住（CG27）
                args.push('--', name);
                try {
                    const { output, data } = await run(args, cwd);
                    writeJson(res, 200, { ok: true, path: cwd, name, node: data ?? output, raw: output });
                }
                catch (error) {
                    writeJson(res, 500, { ok: false, error: cliErrorMessage(error, cli.cliTimeoutMs, 'cliTimeoutMs'), path: cwd, name });
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/sync',
            handler: async (req, res) => {
                if (!guard(req, res, 'POST'))
                    return;
                const body = await readPostBody(req, res);
                if (body === undefined)
                    return;
                const cwd = (typeof body.path === 'string' && body.path.trim()) || currentDefaultPath();
                // 可取消（CG05）：客户端断连（关标签页）或 POST /cancel 都会中止 CLI
                const controller = new AbortController();
                const untrack = trackRun(cwd, controller);
                abortOnDisconnect(res, controller);
                try {
                    // 手动维护（包括 sync）与自动 init/rebuild 共用桥接维护窗口，避免与上游
                    // writer lock 抢锁；bridge 未生效时窗口直接执行 work。
                    const { output } = await withBridgeMaintenance(() => {
                        // 等待维护窗口时，子仓索引可能已被移除；CLI sync 会继续向上找，不能写到父仓。
                        if (resolveIndexedRoot(cwd) === undefined && findGitWorktreeRoot(cwd) !== undefined) {
                            throw new Error('当前仓库没有可同步的索引，请先初始化');
                        }
                        return run(syncArgs(cwd), cwd, cli.indexTimeoutMs, controller.signal);
                    });
                    watchIndexedRoot(cwd);
                    writeJson(res, 200, { ok: true, path: cwd, output });
                }
                catch (error) {
                    failIndex(res, cwd, error);
                }
                finally {
                    untrack();
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/index',
            handler: async (req, res) => {
                if (!guard(req, res, 'POST'))
                    return;
                const body = await readPostBody(req, res);
                if (body === undefined)
                    return;
                const cwd = (typeof body.path === 'string' && body.path.trim()) || currentDefaultPath();
                const controller = new AbortController();
                const untrack = trackRun(cwd, controller);
                abortOnDisconnect(res, controller);
                // 用户手动重建：先清自动维护留下的失败冷却，成功后再清一次（含子目录解析到 root）。
                indexMaintenance.clearCooldown(cwd);
                try {
                    const { output } = await withBridgeMaintenance(() => run(indexArgs(cwd, cli.indexForce), cwd, cli.indexTimeoutMs, controller.signal));
                    indexMaintenance.clearCooldown(cwd);
                    watchIndexedRoot(cwd);
                    writeJson(res, 200, { ok: true, path: cwd, output });
                }
                catch (error) {
                    failIndex(res, cwd, error);
                }
                finally {
                    untrack();
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/unlock',
            handler: async (req, res) => {
                // 清陈旧锁（`codegraph unlock`）：一次被强杀的 index 会留下 `codegraph.lock`，
                // 之后**所有**索引操作都被它挡住，而卡片此前没有任何入口——用户只能去终端。
                // CLI 语义是幂等的（没锁时 exit 0 + "No stale lock files found"），所以这个
                // 按钮可以随便点。
                if (!guard(req, res, 'POST'))
                    return;
                const body = await readPostBody(req, res);
                if (body === undefined)
                    return;
                const cwd = (typeof body.path === 'string' && body.path.trim()) || currentDefaultPath();
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                try {
                    const { output } = await run(unlockArgs(cwd), cwd, cli.cliTimeoutMs);
                    writeJson(res, 200, { ok: true, path: cwd, output });
                }
                catch (error) {
                    failCli(res, cwd, error);
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/files',
            handler: async (req, res) => {
                // 索引里的文件结构（P2）。只读；三个过滤旋钮（filter/pattern/max-depth）都是
                // CLI 自带的，透传不替用户取舍。
                if (!guard(req, res, 'GET'))
                    return;
                const params = queryString(req.url);
                const cwd = resolvePath(params);
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                const maxDepthCheck = positiveIntParam(params.get('maxDepth')?.trim(), 'maxDepth');
                if (maxDepthCheck.error !== undefined) {
                    writeJson(res, 400, { error: maxDepthCheck.error });
                    return;
                }
                try {
                    const args = filesArgs(cwd, {
                        filter: params.get('filter')?.trim(),
                        pattern: params.get('pattern')?.trim(),
                        maxDepth: maxDepthCheck.value,
                    });
                    const { output, data } = await runJson(args, cwd);
                    writeJson(res, 200, { ok: true, path: cwd, files: data, raw: output });
                }
                catch (error) {
                    failCli(res, cwd, error);
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/explore',
            handler: async (req, res) => {
                // 旗舰子命令（P2）：与 MCP 的 codegraph_explore 同输出。模型走 MCP，
                // 人在卡片上此前够不着同一个能力。
                if (!guard(req, res, 'GET'))
                    return;
                const params = queryString(req.url);
                const cwd = resolvePath(params);
                const query = params.get('q')?.trim() ?? '';
                if (query === '') {
                    writeJson(res, 400, { error: '缺少 q 参数' });
                    return;
                }
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                const maxFilesCheck = positiveIntParam(params.get('maxFiles')?.trim(), 'maxFiles');
                if (maxFilesCheck.error !== undefined) {
                    writeJson(res, 400, { error: maxFilesCheck.error });
                    return;
                }
                try {
                    // explore 输出是 markdown（不是 JSON），所以走 run 而不是 runJson
                    const { output } = await run(exploreArgs(cwd, query, { maxFiles: maxFilesCheck.value }), cwd);
                    writeJson(res, 200, { ok: true, path: cwd, query, output });
                }
                catch (error) {
                    failCli(res, cwd, error);
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/context',
            handler: async (req, res) => {
                // 为一个**任务**组装上下文（P2）：与 explore 的区别是面向任务而非区域。
                // CLI 默认 markdown 输出，卡片直接渲染文本。
                if (!guard(req, res, 'GET'))
                    return;
                const params = queryString(req.url);
                const cwd = resolvePath(params);
                const task = params.get('q')?.trim() ?? '';
                if (task === '') {
                    writeJson(res, 400, { error: '缺少 q 参数' });
                    return;
                }
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                const maxNodesCheck = positiveIntParam(params.get('maxNodes')?.trim(), 'maxNodes');
                if (maxNodesCheck.error !== undefined) {
                    writeJson(res, 400, { error: maxNodesCheck.error });
                    return;
                }
                try {
                    const { output } = await run(contextArgs(cwd, task, { maxNodes: maxNodesCheck.value }), cwd);
                    writeJson(res, 200, { ok: true, path: cwd, task, output });
                }
                catch (error) {
                    failCli(res, cwd, error);
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/uninit',
            handler: async (req, res) => {
                // 删除 `.codegraph/`（P2）：与 init 反向，是本插件第二个**往用户项目里写**的动作。
                // 纪律与 init 同级：loopback + POST + 目标必须真是目录 + 目标必须真的有索引
                // （对没有索引的目录做 uninit 是无意义且容易误伤的）。
                //
                // CLI 侧一律 `-f`：实测不带 `-f` 时它会问 `Continue? (y/N)`，运行器没有 TTY、
                // 读到 EOF 就**中止且不删除**——确认这一步由卡片负责（两步确认），不能指望 CLI 问。
                if (!guard(req, res, 'POST'))
                    return;
                const body = await readPostBody(req, res);
                if (body === undefined)
                    return;
                const cwd = (typeof body.path === 'string' && body.path.trim()) || currentDefaultPath();
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                const found = locateIndex(cwd);
                if (found.state !== 'indexed') {
                    writeJson(res, 409, {
                        ok: false,
                        path: cwd,
                        error: `该目录${indexProblem(found.state)}，没有可撤销的索引`,
                    });
                    return;
                }
                // 撤销的是**索引所在的根**（CG02 同口径）：在 monorepo 子目录上点撤销，
                // 删掉的必须是仓库根那份索引，而不是凭空在子目录里找一个。
                const target = found.projectPath ?? cwd;
                const controller = new AbortController();
                // CG52：**两个键都登记**（请求里的路径 + 索引根）。CLI 的 cwd 用根，但卡片上的
                // 「取消」发的是它输入框里的那个路径（可能是 monorepo 子目录）——只登记根的话，
                // 用户在子目录上点取消会拿到 cancelled=0，而界面照样说「已发送取消请求」。
                // 其余索引类路由登记的就是请求路径，所以只有 uninit 有这个错位。
                const untrackRequested = trackRun(cwd, controller);
                const untrackTarget = target === cwd ? undefined : trackRun(target, controller);
                abortOnDisconnect(res, controller);
                try {
                    // uninit 删除索引，同样不能让 bridge 的唯一上游仍持有这个项目的 writer lock。
                    const { output } = await withBridgeMaintenance(() => run(uninitArgs(target), target, cli.indexTimeoutMs, controller.signal));
                    writeJson(res, 200, { ok: true, path: target, output, indexed: false });
                }
                catch (error) {
                    failIndex(res, target, error);
                }
                finally {
                    untrackRequested();
                    untrackTarget?.();
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/init',
            handler: async (req, res) => {
                // 这是本插件**唯一往用户项目里写东西**的入口（建 `.codegraph/`），所以：
                // loopback + POST 之外，还要先确认目标真是个目录——不能凭一个字符串就开工。
                if (!guard(req, res, 'POST'))
                    return;
                const body = await readPostBody(req, res);
                if (body === undefined)
                    return;
                const cwd = (typeof body.path === 'string' && body.path.trim()) || currentDefaultPath();
                const invalid = directoryError(cwd);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                // 已经初始化过就不重复 init（幂等靠 CLI 也能过，但让它明确走 index 更省事也更准）。
                // indexState 是祖先口径（CG02）：monorepo 子目录里点 init，命中的是仓库根那份
                // 索引——409 挡掉它，用户就不会在子目录里再建一份嵌套索引。
                if (indexState(cwd) === 'indexed') {
                    writeJson(res, 409, { ok: false, error: '该目录（或其祖先）已有索引；要重建请用「重建索引」', path: cwd });
                    return;
                }
                const controller = new AbortController();
                const untrack = trackRun(cwd, controller);
                abortOnDisconnect(res, controller);
                // 手动初始化：清掉自动 init 失败留下的冷却，并走同一维护窗口。
                indexMaintenance.clearCooldown(cwd);
                try {
                    const { output } = await withBridgeMaintenance(() => run(initArgs(cwd), cwd, cli.indexTimeoutMs, controller.signal));
                    indexMaintenance.clearCooldown(cwd);
                    watchIndexedRoot(cwd);
                    writeJson(res, 200, { ok: true, path: cwd, output, indexed: true });
                }
                catch (error) {
                    failIndex(res, cwd, error);
                }
                finally {
                    untrack();
                }
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/default-path',
            handler: async (req, res) => {
                const rejection = admitRoute(ctx, req);
                if (rejection !== undefined) {
                    writeJson(res, rejection.status, { error: rejection.error });
                    return;
                }
                const rt = runtime();
                if (req.method === 'GET') {
                    await bridgeRuntime().waitForMigration();
                    const current = currentSettings();
                    const effectivePath = currentDefaultPath();
                    const state = indexState(effectivePath);
                    if (state === 'indexed')
                        watchIndexedRoot(effectivePath);
                    const probe = cliProbe.get();
                    const bridge = currentBridge();
                    const info = bridgeRuntime();
                    writeJson(res, 200, {
                        ok: true,
                        defaultPath: current.defaultPath,
                        effectivePath,
                        indexed: state === 'indexed',
                        indexState: state,
                        cliAvailable: probe.available,
                        cliProbeError: probe.error,
                        cliProbeAt: probe.at,
                        command: cli.command,
                        autoIndex: indexMaintenance.autoIndex,
                        indexMaintenance: indexMaintenance.state(effectivePath),
                        announceToAgent: current.announce,
                        usageGuidance: current.usage,
                        mcpIntegration: current.mcpIntegration,
                        bridge,
                        mcpTools: currentMcpTools(),
                        migration: migrationSnapshot(),
                        ...(info.blockedReason === undefined ? {} : { blockedReason: info.blockedReason }),
                    });
                    return;
                }
                if (req.method !== 'POST') {
                    writeJson(res, 405, { error: 'method not allowed: ' + String(req.method) });
                    return;
                }
                const body = await readPostBody(req, res);
                if (body === undefined)
                    return;
                const path = typeof body.path === 'string' ? body.path.trim() : '';
                if (path === '') {
                    writeJson(res, 400, { error: '缺少 path 参数' });
                    return;
                }
                const invalid = directoryError(path);
                if (invalid !== undefined) {
                    writeJson(res, 400, { error: invalid });
                    return;
                }
                if (rt === undefined) {
                    writeJson(res, 500, { error: '插件尚未完成挂载' });
                    return;
                }
                let persisted = false;
                if (rt.scope !== undefined) {
                    try {
                        await rt.scope.update({ defaultPath: path });
                        persisted = true;
                    }
                    catch (error) {
                        writeJson(res, 500, { error: '保存默认项目路径失败: ' + (error instanceof Error ? error.message : String(error)) });
                        return;
                    }
                }
                // 只更新 GUI 当前项目：不触发迁移 / bridge 启停，也不要求目录已索引。
                rt.updateDefaultPath(path);
                // 用户明确选回一个之前移除过的项目：解除 removed 标记，让它重新出现在列表里。
                projects.note(path, 'GUI 当前项目');
                const current = currentSettings();
                const effectivePath = currentDefaultPath();
                const state = indexState(effectivePath);
                const info = bridgeRuntime();
                writeJson(res, 200, {
                    ok: true,
                    defaultPath: current.defaultPath,
                    effectivePath,
                    indexed: state === 'indexed',
                    indexState: state,
                    persisted,
                    announceToAgent: current.announce,
                    usageGuidance: current.usage,
                    mcpIntegration: current.mcpIntegration,
                    bridge: currentBridge(),
                    mcpTools: currentMcpTools(),
                    migration: migrationSnapshot(),
                    ...(info.blockedReason === undefined ? {} : { blockedReason: info.blockedReason }),
                });
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/settings',
            handler: async (req, res) => {
                if (!guard(req, res, 'POST'))
                    return;
                const body = await readPostBody(req, res);
                if (body === undefined)
                    return;
                // 白名单只有这三个 volatile 开关；defaultPath 走 /default-path，其余旧字段
                // 或任意未知键一律 400，不静默忽略。
                const writable = ['announceToAgent', 'usageGuidance', 'mcpIntegration'];
                const unknown = Object.keys(body).filter((key) => !writable.includes(key));
                if (unknown.length > 0) {
                    const hasWritable = writable.some((key) => body[key] !== undefined);
                    writeJson(res, 400, {
                        error: hasWritable
                            ? '不支持的设置字段: ' + unknown.join(', ')
                            : '缺少可写字段（仅支持 ' + writable.join(' / ') + '），不支持: ' + unknown.join(', '),
                    });
                    return;
                }
                const patch = {};
                for (const key of writable) {
                    const value = body[key];
                    if (value === undefined)
                        continue;
                    if (typeof value !== 'boolean') {
                        writeJson(res, 400, { error: key + ' 必须是布尔值' });
                        return;
                    }
                    patch[key] = value;
                }
                if (Object.keys(patch).length === 0) {
                    writeJson(res, 400, { error: '缺少可写字段（' + writable.join(' / ') + '）' });
                    return;
                }
                const rt = runtime();
                if (rt === undefined || rt.scope === undefined) {
                    writeJson(res, 500, { error: '插件尚未完成挂载' });
                    return;
                }
                try {
                    await rt.scope.update(patch);
                }
                catch (error) {
                    writeJson(res, 500, { error: '保存失败: ' + (error instanceof Error ? error.message : String(error)) });
                    return;
                }
                // 刷新 prompt 并走 refreshBridge（volatile 事件可能已经触发 sync，queue 会合并）。
                await rt.sync(rt.scope.get(), { force: true });
                const current = currentSettings();
                const info = bridgeRuntime();
                writeJson(res, 200, {
                    ok: true,
                    announceToAgent: current.announce,
                    usageGuidance: current.usage,
                    mcpIntegration: current.mcpIntegration,
                    defaultPath: current.defaultPath,
                    effectivePath: currentDefaultPath(),
                    cliAvailable: cliProbe.get().available,
                    cliProbeError: cliProbe.get().error,
                    cliProbeAt: cliProbe.get().at,
                    command: cli.command,
                    bridge: currentBridge(),
                    mcpTools: currentMcpTools(),
                    migration: migrationSnapshot(),
                    ...(info.blockedReason === undefined ? {} : { blockedReason: info.blockedReason }),
                });
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/cancel',
            handler: async (req, res) => {
                // 取消正在跑的 CLI 调用（CG05）：卡片在 sync / index / init 进行中提供「取消」
                // 按钮；关标签页的断连由 res close 兜底，这是显式入口。`{}` = 全部取消。
                //
                // CG53：body 走 readPostBody（畸形 / 超限 / 空 body 一律 400），与其余 POST 路由
                // 同一道门禁。此前它用裸 readBody 并把「body 没读出来」当成「没指定路径」——
                // 于是一个被截断的 `{path:"x"}` 会**升级**成「取消全部」，把别的项目正在跑的
                // 索引一起杀掉。CG01 立的规矩（畸形 body ≠ 没指定路径）在这里漏了一条。
                if (!guard(req, res, 'POST'))
                    return;
                const body = await readPostBody(req, res);
                if (body === undefined)
                    return;
                const target = typeof body.path === 'string' ? body.path.trim() : '';
                let cancelled = 0;
                // 同一个 controller 可能登记在多个键下（CG52 的 uninit：请求路径 + 索引根），
                // 按 controller 去重，`cancelled` 报的才是「取消了几个运行」而不是「命中几个键」。
                const aborted = new Set();
                for (const [cwd, controller] of [...activeRuns]) {
                    if (target !== '' && cwd !== target)
                        continue;
                    if (aborted.has(controller))
                        continue;
                    aborted.add(controller);
                    controller.abort();
                    cancelled += 1;
                }
                writeJson(res, 200, { ok: true, cancelled });
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/diagnose',
            handler: async (req, res) => {
                // 只读诊断包（ROADMAP P1-b）。刻意只认 GET：它读 daemon 日志、必要时补一次
                // `<command> --version` 探测，语义就是「看当前状态」——与 /reprobe 那种
                // 显式副作用入口分开。
                if (!guard(req, res, 'GET'))
                    return;
                const params = queryString(req.url);
                await bridgeRuntime().waitForMigration();
                const current = currentSettings();
                const target = params.get('path')?.trim() || currentDefaultPath();
                // 探测没落地时补一次：诊断包的核心价值就是「CLI 到底能不能跑」，给一个空字段
                // 等于让提问者再猜一轮。已探过就复用（不重复起进程，CG21）。
                if (cliProbe.get().available === undefined)
                    await cliProbe.reprobe();
                const probe = cliProbe.get();
                const found = locateIndex(target);
                if (found.state === 'indexed')
                    watchIndexedRoot(found.projectPath ?? target);
                const mcpFile = patchPath(ctx);
                const bridge = currentBridge();
                const info = bridgeRuntime();
                const migration = migrationSnapshot();
                const indexedDir = join(target, INDEX_DIR);
                const indexedProbe = probePath(indexedDir);
                const indexedEntries = indexedProbe.exists ? listEntries(indexedDir) : undefined;
                // codegraph CLI 自己的安装目录：`~/.codegraph`。刻意用 `os.homedir()` 而**不是**
                // 从 `dshHome()` 推回去——CLI 的安装位置只跟用户家目录有关。
                const codegraphHome = join(homedir(), '.codegraph');
                const migrationLines = [];
                if (migration === undefined) {
                    migrationLines.push('迁移结果：尚未执行');
                }
                else {
                    migrationLines.push('迁移：status=' + migration.status + ' changed=' + String(migration.changed));
                    if (migration.error !== undefined)
                        migrationLines.push('  错误：' + migration.error);
                    if (migration.externalRow !== undefined) {
                        const row = migration.externalRow;
                        migrationLines.push('  外部手工 codegraph 行：' + row.file + '（' + row.role + '）'
                            + (row.id === undefined ? '' : ' id=' + row.id)
                            + (row.cwd === undefined ? '' : ' cwd=' + row.cwd)
                            + (row.disabled === undefined ? '' : ' disabled=' + String(row.disabled)));
                    }
                    for (const file of migration.files) {
                        migrationLines.push('  文件 ' + file.role + '：' + file.file
                            + ' exists=' + String(file.exists) + ' changed=' + String(file.changed)
                            + ' 自有块=' + file.ownBlocksRemoved + ' 停用行=' + file.disabledRows
                            + ' 已停用=' + file.alreadyDisabledRows);
                    }
                    for (const warning of migration.warnings)
                        migrationLines.push('  警告：' + warning);
                }
                const lines = [
                    `@hyzyn/dsh-codegraph ${PLUGIN_VERSION} · node ${process.version} · ${process.platform} ${process.arch}`,
                    `时间：${new Date().toISOString()}`,
                    '',
                    `command：${cli.command}`,
                    `CLI 探测：${probe.available === true ? '可用' : probe.available === false ? '不可用' : '尚未探测'}`
                        + (probe.at !== undefined ? `（${new Date(probe.at).toISOString()}）` : ''),
                    ...(probe.error !== undefined && probe.error !== '' ? [`  实测原因：${probe.error}`] : []),
                    `超时：查询 ${cli.cliTimeoutMs === 0 ? '不限时' : cli.cliTimeoutMs + 'ms'}`
                        + ` / 索引 ${cli.indexTimeoutMs === 0 ? '不限时' : cli.indexTimeoutMs + 'ms'} · indexForce=${String(cli.indexForce)}`,
                    '',
                    `诊断目标路径：${target}`,
                    `  索引状态：${found.state}${found.projectPath !== undefined ? `（项目根 ${found.projectPath}）` : ''}`,
                    `  ${INDEX_DIR}/：${!indexedProbe.exists
                        ? '不存在'
                        : indexedEntries === undefined ? '存在但读不到条目' : indexedEntries.join(', ')}`,
                    `GUI 当前项目：${current.defaultPath}`,
                    `插件启用：${current.enabled ? '开' : '关'} · MCP 集成：${current.mcpIntegration ? '开' : '关'}`,
                    '',
                    `--- MCP bridge（${mcpFile}）---`,
                    `bridge：state=${bridge.state} registeredTools=${bridge.registeredTools} tools=${bridge.tools.length === 0 ? '(无)' : bridge.tools.join(', ')}`,
                    ...(bridge.neutralCwd === undefined ? [] : [`  neutralCwd：${bridge.neutralCwd}`]),
                    ...(bridge.startedAt === undefined ? [] : [`  startedAt：${new Date(bridge.startedAt).toISOString()}`]),
                    ...(bridge.error === undefined ? [] : [`  错误：${bridge.error}`]),
                    `阻断原因：${info.blockedReason ?? '(无)'}`,
                    ...migrationLines,
                    '',
                    `--- 补丁文件（${mcpFile}，只摘 codegraph 相关的两个区块，且已脱敏）---`,
                    ...renderPatchExcerpt(mcpFile),
                    '',
                    `--- codegraph 安装目录 / daemon（${codegraphHome}）---`,
                    `安装目录：${probePath(codegraphHome).exists ? '存在' : '不存在'}`,
                    ...renderDaemons(codegraphHome),
                    '',
                    '--- 自动索引维护（bridge beforeCall）---',
                    `autoIndex：${indexMaintenance.autoIndex ? '开' : '关'}`,
                    ...renderIndexMaintenanceStates(indexMaintenance),
                    '',
                    '--- 最近一次 CLI 失败 ---',
                    lastCliFailure === undefined
                        ? '（本次宿主运行期间没有失败记录）'
                        : `${new Date(lastCliFailure.at).toISOString()} [${lastCliFailure.kind}] ${lastCliFailure.path}\n  ${lastCliFailure.error}`,
                    '',
                    // 采纳率也进诊断包（P1）：报告「codegraph 好像没效果」时，第一个要分清的是
                    // 「模型根本没用它」还是「用了但结果不对」——这一节直接给出答案。
                    '--- 采纳率（本次宿主运行期间，target 路径所属项目）---',
                    (() => {
                        const snapshot = metrics().snapshot();
                        const key = resolveIndexedRoot(target) ?? target;
                        const counts = snapshot.projects[key];
                        if (counts === undefined)
                            return `（${key} 还没有工具调用记录）`;
                        return describeAdoption(summarizeAdoption(key, counts, indexState(key) === 'indexed'));
                    })(),
                    ...(() => {
                        // 其它项目也列一下（有调用才列），免得「主项目 0 次」被读成「完全没记录」
                        const others = metrics().snapshot().summaries.filter((row) => row.exploratory > 0 || row.other > 0);
                        const currentKey = resolveIndexedRoot(target) ?? target;
                        const rest = others.filter((row) => row.project !== currentKey);
                        if (rest.length === 0)
                            return [];
                        return ['其它有记录的项目：', ...rest.map((row) => '  ' + describeAdoption(row))];
                    })(),
                ];
                writeJson(res, 200, {
                    ok: true,
                    path: target,
                    /** 可整段复制（贴 issue / 发给自己存档）的纯文本。 */
                    report: lines.join('\n'),
                    bridge,
                    migration: migration ?? null,
                    ...(info.blockedReason === undefined ? {} : { blockedReason: info.blockedReason }),
                    autoIndex: indexMaintenance.autoIndex,
                    indexMaintenance: indexMaintenance.states(),
                });
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/metrics',
            handler: async (req, res) => {
                // 采纳率仪表（ROADMAP P1）。只读：统计由 session/event 订阅在内存里累积，
                // 这条路由只把当下的表拍成 JSON——刻意不做持久化（见 collector 的注释）。
                if (!guard(req, res, 'GET'))
                    return;
                const params = queryString(req.url);
                const collector = metrics();
                const requested = params.get('path')?.trim();
                const snapshot = collector.snapshot();
                // 不带 path = 全部项目（按探索次数排序）；带 path = 先按索引根归并（与注入门禁
                // 同口径），于是「卡片上看的那个项目」与「数字属于哪个项目」不会错位。
                if (requested !== undefined && requested !== '') {
                    const key = resolveIndexedRoot(requested) ?? requested;
                    const counts = snapshot.projects[key] ?? emptyCounts();
                    const summary = summarizeAdoption(key, counts, indexState(key) === 'indexed');
                    writeJson(res, 200, {
                        ok: true,
                        path: requested,
                        project: key,
                        summary,
                        text: describeAdoption(summary),
                        since: snapshot.since,
                    });
                    return;
                }
                writeJson(res, 200, { ok: true, summaries: snapshot.summaries, grouped: snapshot.grouped, since: snapshot.since });
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/telemetry',
            handler: async (req, res) => {
                // 只读地转达 CLI 自己的遥测状态（P2）。`init` / `index` 会触发上游的匿名用量统计，
                // 而卡片此前既不提示也不给开关——用户点了几十次重建索引，未必知道自己开了什么。
                //
                // 为什么只做**只读转达**而不是给一个开关：那是用户的全局偏好（存在
                // `~/.codegraph/telemetry.json`），由 CLI 自己的 `telemetry on|off` 管；插件替用户
                // 翻这个开关等于越权改别人的全局设置。这里只把「当前是什么」如实显示出来，
                // 再告诉用户去哪儿关。
                if (!guard(req, res, 'GET'))
                    return;
                try {
                    const { output } = await run(['telemetry', 'status'], process.cwd(), cli.cliTimeoutMs);
                    // 输出形如「Telemetry: enabled (your saved choice)」「Config: /path/telemetry.json」
                    const enabledMatch = output.match(/Telemetry:\s*(enabled|disabled)/i);
                    writeJson(res, 200, {
                        ok: true,
                        enabled: enabledMatch === null ? undefined : enabledMatch[1].toLowerCase() === 'enabled',
                        output,
                    });
                }
                catch (error) {
                    // 版本较旧没有 telemetry 子命令：如实回报，不猜
                    failCli(res, process.cwd(), error);
                }
            },
        },
        { kind: 'exact', path: '/api/dsh-codegraph/projects', handler: listProjects },
        { kind: 'exact', path: '/api/dsh-codegraph/summary/list', handler: listProjects },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/summary/visibility',
            handler: async (req, res) => {
                // PS1 列表项级「显示 / 隐藏」：只改可见性，不动注册记录与索引，所以随时可逆。
                // 隐藏过的项目仍会出现在 summary/list 里（带 hidden:true）——否则全局设置页
                // 就没有恢复入口了。
                if (!guard(req, res, 'POST'))
                    return;
                const body = await readPostBody(req, res);
                if (body === undefined)
                    return;
                const target = typeof body.path === 'string' ? body.path.trim() : '';
                if (target === '') {
                    writeJson(res, 400, { error: '缺少 path 参数' });
                    return;
                }
                if (typeof body.hidden !== 'boolean') {
                    writeJson(res, 400, { error: 'hidden 必须是布尔值' });
                    return;
                }
                if (!projects.setHidden(target, body.hidden)) {
                    writeJson(res, 404, { error: '这个项目还没被登记过: ' + target });
                    return;
                }
                writeJson(res, 200, { ok: true, path: target, hidden: body.hidden, projects: projects.list() });
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/summary/rename',
            handler: async (req, res) => {
                // 项目显示名。空字符串 = 恢复目录名；只影响**显示**，注册表的键始终是路径。
                if (!guard(req, res, 'POST'))
                    return;
                const body = await readPostBody(req, res);
                if (body === undefined)
                    return;
                const target = typeof body.path === 'string' ? body.path.trim() : '';
                if (target === '') {
                    writeJson(res, 400, { error: '缺少 path 参数' });
                    return;
                }
                const raw = typeof body.name === 'string' ? body.name.trim() : '';
                if (raw.length > 60) {
                    writeJson(res, 400, { error: '项目名不能超过 60 个字符' });
                    return;
                }
                if (!projects.setDisplayName(target, raw === '' ? undefined : raw)) {
                    writeJson(res, 404, { error: '这个项目还没被登记过: ' + target });
                    return;
                }
                writeJson(res, 200, { ok: true, path: target, name: raw, projects: projects.list() });
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/summary/remove',
            handler: async (req, res) => {
                // 从项目名单移除记录：只动注册表，不删目录、不删 .codegraph/。
                // 移除后自动来源不会把它带回来；显式使用（MCP / status / 重新设为当前项目）可恢复。
                if (!guard(req, res, 'POST'))
                    return;
                const body = await readPostBody(req, res);
                if (body === undefined)
                    return;
                const target = typeof body.path === 'string' ? body.path.trim() : '';
                if (target === '') {
                    writeJson(res, 400, { error: '缺少 path 参数' });
                    return;
                }
                if (!projects.remove(target)) {
                    writeJson(res, 404, { error: '这个项目还没被登记过: ' + target });
                    return;
                }
                writeJson(res, 200, { ok: true, path: target, projects: projects.list() });
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/summary/describe',
            handler: async (req, res) => {
                // 手动写「这个项目在做什么」。空字符串 = 清除，交回自动校准。
                // 手写的标记成 `source: 'manual'`，后台校准会跳过它——否则刚写的会被覆盖。
                if (!guard(req, res, 'POST'))
                    return;
                const body = await readPostBody(req, res);
                if (body === undefined)
                    return;
                const target = typeof body.path === 'string' ? body.path.trim() : '';
                if (target === '') {
                    writeJson(res, 400, { error: '缺少 path 参数' });
                    return;
                }
                const text = typeof body.text === 'string' ? body.text.trim() : '';
                if (text.length > 500) {
                    writeJson(res, 400, { error: '描述不能超过 500 个字符' });
                    return;
                }
                const ok = text === ''
                    ? projects.setSummary(target, undefined)
                    : projects.setSummary(target, {
                        text,
                        at: Date.now(),
                        model: 'manual',
                        basis: { fileCount: 0, lastIndexed: '' },
                        source: 'manual',
                    });
                if (!ok) {
                    writeJson(res, 404, { error: '这个项目还没被登记过: ' + target });
                    return;
                }
                writeJson(res, 200, { ok: true, path: target, text, projects: projects.list() });
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/summary/generate',
            handler: async (req, res) => {
                // 手动重新生成一个项目的 AI 描述（概览页的「重新生成」按钮）。
                // force：跳过「正在开发」与 24 小时间隔两道闸——用户点了就是明确要现在生成。
                if (!guard(req, res, 'POST'))
                    return;
                const body = await readPostBody(req, res);
                if (body === undefined)
                    return;
                const target = typeof body.path === 'string' ? body.path.trim() : '';
                if (target === '') {
                    writeJson(res, 400, { error: '缺少 path 参数' });
                    return;
                }
                const result = await generateSummary(target);
                if (!result.ok) {
                    writeJson(res, 502, { error: result.error });
                    return;
                }
                writeJson(res, 200, { ok: true, path: target, text: result.text, projects: projects.list() });
            },
        },
        {
            kind: 'exact',
            path: '/api/dsh-codegraph/reprobe',
            handler: async (req, res) => {
                // guard 已经把住 loopback + POST；重探会真的起一个子进程（<command> --version），
                // 所以这里刻意只认 POST，不让 GET 顺带触发副作用。
                if (!guard(req, res, 'POST'))
                    return;
                const result = await cliProbe.reprobe();
                writeJson(res, 200, {
                    ok: true,
                    cliAvailable: result.ok,
                    cliProbeError: result.error,
                    cliProbeAt: result.at,
                    command: cli.command,
                });
            },
        },
    ];
}
export function describeMcpToolState(input) {
    const { bridge, blockedReason, mcpIntegration, enabled } = input;
    if (enabled === false) {
        return {
            tools: 0,
            reason: '插件已停用（enabled=false），不会注册 mcp__codegraph__* 工具',
            nextStep: '在插件配置中启用插件后重新加载宿主',
        };
    }
    if (mcpIntegration === false) {
        return {
            tools: 0,
            reason: 'MCP 桥接已在设置中关闭（mcpIntegration=false），不会注册 root 代理工具',
            nextStep: '在卡片中开启 MCP 集成并保存设置',
        };
    }
    if (blockedReason !== undefined && blockedReason.trim() !== '') {
        return {
            tools: 0,
            reason: 'MCP 桥接被旧配置迁移阻断：' + blockedReason,
            nextStep: '按阻断原因处理补丁文件（区块外的手工 codegraph 行需移入 dsh-mcp 区块或删除；解析/写入失败先修复文件），然后重新保存设置以重试',
        };
    }
    const state = bridge?.state ?? 'stopped';
    const registered = bridge?.registeredTools ?? 0;
    const detail = bridge?.error === undefined || bridge.error === '' ? '' : '：' + bridge.error;
    if (state === 'ready') {
        if (registered > 0) {
            return {
                tools: registered,
                reason: `MCP bridge 已就绪：所有会话与子代理共享 1 条上游 MCP 连接，已注册 ${registered} 个稳定 root 代理工具；每次调用必须显式传绝对 projectPath`,
            };
        }
        return {
            tools: 0,
            reason: 'MCP bridge 已就绪，但上游没有暴露任何代理工具，mcp__codegraph__* 尚未注册',
            nextStep: '检查 codegraph CLI 与上游 MCP 服务器日志',
        };
    }
    if (state === 'starting' || state === 'restarting' || state === 'stopping') {
        const verb = state === 'starting' ? '启动' : state === 'restarting' ? '重启' : '停止';
        return {
            tools: 0,
            reason: `MCP bridge 正在${verb}上游 MCP 连接（state=${state}），root 代理工具暂不可用`,
            nextStep: '稍后刷新状态；若长时间不恢复，检查宿主日志',
        };
    }
    if (state === 'failed') {
        return {
            tools: 0,
            reason: `MCP bridge 启动或重启上游失败（state=failed）${detail}`,
            nextStep: '检查宿主日志中的 bridge 错误；修复后重新保存设置或重载插件以重试启动',
        };
    }
    return {
        tools: 0,
        reason: `MCP bridge 未启动（state=${state}）`,
        nextStep: '在卡片中开启 MCP 集成并保存设置，或重载插件',
    };
}
/* ------------------------------------------------------------------ *
 * 插件本体
 * ------------------------------------------------------------------ */
/**
 * 公告段（order 150）：**一句话**——让模型知道「本机有这个插件、用户提到这些词就把人
 * 引到卡片」。≤70 字符（`test/cli-route.test.ts` 有长度守卫）。
 *
 * 为什么只留一句：卡片有哪些按钮是 UI 细节，模型不执行它们、也不该替用户点（旧版把
 * 索引状态 / 搜索符号 / sync·重建 / 设为默认项目 四个功能列了一遍，327 字；上一版砍到
 * 157 字后仍然只是在背按钮名）。真正的可执行信息只有「引导用户打开 设置 → 插件配置 →
 * Codegraph 卡片」，功能清单留给卡片本身。
 *
 * 与 usage 段的分工：本段讲**卡片**（与索引无关），usage 段讲**工具**（只在已索引时
 * 才有意义）。所以两段的门禁刻意不对等，见 `refreshGuidance` 的注释。
 */
const CODEGRAPH_GUIDANCE = '本机装有 dsh-codegraph；用户提到代码图谱/索引/调用链时，引导他打开 设置 → 插件配置 → Codegraph 卡片';
/**
 * 使用指引段（order 151）：只保留**模型真要执行**的三条，≤600 字符（`test/cli-route.test.ts`
 * 有长度守卫）。
 *
 *  1. 何时用它：仓库根有 `.codegraph/` 索引库才算（CLI 自己的 `~/.codegraph` 安装目录
 *     不算——只看目录存在会把家目录判成已索引项目，于是模型去调一个必然报
 *     "No CodeGraph project is loaded" 的工具）；
 *  2. 两个入口：MCP 工具（`projectPath` 自愈）+ shell 兜底（`--path` 换项目）；
 *  3. 失败怎么办：没有索引就用常规搜索，**别替用户跑 `codegraph init`**（索引是用户的决定）。
 *
 * 工具自述（返回什么、一次调用搞定、不要重复 Read）已经在 MCP 工具描述里，这里不复述。
 * shell 兜底里的命令名按 `command` 配置渲染，不写死 `codegraph`（安装级旋钮）；`init`
 * 那句刻意保留字面 `codegraph init`——它指的是「上游那个动作」，与用户配的路径无关。
 *
 * 长度口径：正文（默认命令名下）**522 字符**，留出 78 个字符的余量给「`command` 被配成
 * 绝对路径」那一档（实测：82 字符的命令名组装出来 595，仍 ≤600），所以守卫可以直接断言
 * **组装后**的真实文本，而不是「归一掉命令名之后」的估算值。
 */
const codegraphUsageGuidance = (command) => `<!-- CODEGRAPH_START -->
## CodeGraph

In a repo with a \`.codegraph/\` index database at its root (the CLI's \`~/.codegraph\` install dir does not count), use it before grep/read to find or understand code:

- **MCP**: \`mcp__codegraph__codegraph_explore\`; if asked for \`projectPath\`, pass the absolute path.
- **Shell**: \`${command} explore "<symbols or question>"\`, \`--path <dir>\` for another project.
- No \`.codegraph/\`? use normal search; don't run \`codegraph init\` — indexing is the user's decision.
<!-- CODEGRAPH_END -->`;
const plugin = definePlugin({
    name: 'codegraph',
    inject: [],
    apply(ctx, rawConfig, tuning) {
        // settings 可写字段已标 volatile：schema 解析后 `config.<字段>` 是冻结引用
        // `{ get() }` 而不是值本身。先还原成纯数据，后续所有读取按普通值处理。
        const config = plainConfig((rawConfig ?? {}));
        if (config?.enabled === false) {
            // enabled=false 不注册路由、不发布提示、不迁移也不写 profile。
            console.log('[dsh-codegraph] disabled: 插件已停用（不注册路由 / 不发布提示 / 不迁移 / 不写 profile）');
            return;
        }
        const cli = resolveCliConfig(config);
        const command = cli.command;
        // 安装级默认值；settings 里存过同名键时以 settings 为准（见 resolveStored）。
        const announceDefault = config?.announceToAgent !== false;
        const usageDefault = config?.usageGuidance !== false;
        const mcpIntegrationDefault = config?.mcpIntegration !== false;
        const defaultPathDefault = config?.defaultPath?.trim() || process.cwd();
        // 阶段 2：自动 init / 过期重建安装级开关（默认开；false 时自动维护完全不写盘）。
        const autoIndex = config?.autoIndex !== false;
        /**
         * 本实例的生效设置（CG25）：不再是模块级单例。路由 / 快照经下面的访问口读取
         * **本实例**的 runtime——「同名不同 id」的手写行能让两个实例并存，共享单例时
         * 第二份挂载会覆盖它，第一份路由闭包读到的就是别人的设置。
         */
        let runtimeRef;
        const getRuntime = () => runtimeRef;
        /**
         * 采纳率收集器（ROADMAP P1）：每实例一份，挂在 ctx 上订阅 session/event。
         *
         * 订阅用 `ctx.on`（不是 `inject`）：`session/event` 是宿主的事件，随 ctx 的
         * effect 生命周期自动解绑，不需要额外 dispose。挂在这里而不是路由里，是因为
         * 事件从会话一开始就流，而路由可能直到用户打开卡片才被访问。
         */
        /**
     * 项目登记表（P2）：创建后立刻用活跃会话 seed 一次，之后由 /status、
         * /projects 持续补充。seed 用 `sessions.list()`（宿主公开服务，见 registry 注释
         * 里为什么不用 ~/.dsh/sessions 的内部格式）。
         */
        const projectRegistry = createProjectRegistry();
        /*
         * 宿主「工作区」（侧栏那一列）优先并入项目列表：那些目录是用户**已经加过**的，
         * 再让他到 codegraph 里选一次纯属重复劳动。服务是内存缓存（`list()` 同步返回），
         * 所以路由每次打开时重新同步一次即可——新加的工作区不用重启。
         */
        let workspacePaths = () => [];
        const syncWorkspaces = () => {
            for (const path of workspacePaths())
                projectRegistry.note(path, '宿主工作区', true);
        };
        ctx.inject(['workspaceRegistry'], (wsCtx) => {
            try {
                const registry = wsCtx.workspaceRegistry;
                workspacePaths = () => (registry?.list?.() ?? [])
                    .map((workspace) => workspace?.path)
                    .filter((path) => typeof path === 'string' && path.trim() !== '');
                syncWorkspaces();
            }
            catch (error) {
                // 服务形状随版本可能变：拿不到就少几个候选，不影响其余功能
                console.warn('[dsh-codegraph] 读取宿主工作区失败（项目列表仍会随会话增长）：'
                    + (error instanceof Error ? error.message : String(error)));
            }
        });
        ctx.inject(['sessions'], (sessionCtx) => {
            try {
                const sessions = sessionCtx.sessions;
                for (const session of sessions?.list?.() ?? []) {
                    const cwd = session?.header?.cwd;
                    // 启动 seed 是自动来源，不算一次显式使用：已有项目不刷新时间，被移除的记录也不复活。
                    if (typeof cwd === 'string')
                        projectRegistry.note(cwd, '活跃会话', true);
                }
            }
            catch (error) {
                // 服务形状随版本可能变：拿不到就少几个候选，不影响其余功能
                console.warn('[dsh-codegraph] 读取活跃会话以初始化项目列表失败（列表仍会随使用增长）：'
                    + (error instanceof Error ? error.message : String(error)));
            }
        });
        const metricsCollector = createMetricsCollector();
        try {
            metricsCollector.attach(ctx);
        }
        catch (error) {
            // 订阅失败不该让整个插件起不来：仪表是观测功能，缺了它其余部分照常工作。
            console.warn('[dsh-codegraph] 采纳率订阅失败（仪表不可用，其余功能不受影响）：'
                + (error instanceof Error ? error.message : String(error)));
        }
        /** bridge 需要读私有 scope（getAll）并向 root scope 注册稳定代理（register）。 */
        const readBridgeToolsService = () => {
            const context = ctx;
            try {
                const service = context.get?.('tools');
                return service !== undefined
                    && typeof service.getAll === 'function'
                    && typeof service.register === 'function'
                    ? service
                    : undefined;
            }
            catch {
                return undefined;
            }
        };
        /**
     * 可选依赖载入器（bridge 上游连接用）。
         *
         * **必须是宿主那一份**（不是「随便一份」）：`dsh-mcp-client` 的 serverName 占用、
         * 工具注册、scope 判定都经 `dsh-scope` 的 `kScope`，而那是**模块内局部 Symbol**。
         * 解析到第二份 dsh-scope 副本时，所有 `scopeOf()` 都返回 undefined，隔离会**静默
         * 退化成「都算根 scope」**。桌面版 DSH 的包在 app.asar 里，裸 import 会落到仓库旧
         * devDependency；`host-deps.ts` 显式解析宿主路径（DSH_INSTALL_DIR / resourcesPath /
         * argv）并 import 同一份文件 URL，保证与宿主 mcp-client 共用模块实例。宿主路径不可用
         * 时（纯 Node 开发/测试）才回退裸 import，并逐次告警一次。
         */
        const loadHostMcpClient = (() => {
            let warned = false;
            return async () => {
                try {
                    const loaded = await loadHostModule('@deepseek-ai/dsh-mcp-client', {
                        onWarn: (message) => {
                            if (warned)
                                return;
                            warned = true;
                            console.warn(message);
                        },
                    });
                    return loaded.module;
                }
                catch (error) {
                    console.warn('[dsh-codegraph] 载入 @deepseek-ai/dsh-mcp-client 失败（MCP bridge 不可用）：'
                        + (error instanceof Error ? error.message : String(error)));
                    return undefined;
                }
            };
        })();
        const loadHostScope = (() => {
            let warned = false;
            return async () => {
                try {
                    const loaded = await loadHostModule('@deepseek-ai/dsh-scope', {
                        onWarn: (message) => {
                            if (warned)
                                return;
                            warned = true;
                            console.warn(message);
                        },
                    });
                    return loaded.module;
                }
                catch (error) {
                    console.warn('[dsh-codegraph] 载入 @deepseek-ai/dsh-scope 失败（MCP bridge 不可用）：'
                        + (error instanceof Error ? error.message : String(error)));
                    return undefined;
                }
            };
        })();
        /**
         * 单例 MCP 桥接层（唯一模式）：一条没有默认项目的上游 + root scope 稳定代理工具。
         * 上游使用临时中性 cwd，不从会话 / 工作区推断 projectPath；每次调用必须显式传绝对
         * projectPath。旧托管行由 managed-mcp-migrate 迁移清理，bridge 不再写 profile 行。
         */
        // beforeCall 需要延迟取协调器：创建 bridge 时协调器还没构造，而协调器又要复用
        // withBridgeMaintenance（依赖 bridgeService）。闭包在首次调用时读取已赋值的变量。
        let indexMaintenance;
        // 阶段 3：checkout HEAD watcher 与 worktree/cleanup 生命周期只在 bridge 生效时装配；
        // 离开 bridge / 卸载时 dispose 并置空，避免影响其它模式。
        let checkoutWatcher;
        let worktreeLifecycle;
        let cleanupSubscriptionDispose;
        let activateBridgeLifecycle = () => { };
        let deactivateBridgeLifecycle = () => { };
        let watchIndexedRoot = () => { };
        /** 旧托管行迁移摘要（/default-path、/diagnose 读）与迁移阻断原因。 */
        let migration;
        let blockedReason;
        let migrationSettled = false;
        /** refreshGuidance 的延迟引用：bridge / 协调器 / 路由可能早于它构造。 */
        let refreshGuidanceNow = () => { };
        let refreshBridge = async () => { };
        /** env 等待的取消 / 过期代数：新设置到达时递增并取消旧等待，防止过期 start。 */
        let refreshGeneration = 0;
        let cancelEnvWait;
        let cancelToolsWait;
        let scheduledRefresh;
        let scheduledRefreshKey;
        let initialMigrationSettled = false;
        let resolveInitialMigration;
        const initialMigrationReady = new Promise((resolve) => { resolveInitialMigration = resolve; });
        const settleInitialMigration = () => {
            if (initialMigrationSettled)
                return;
            initialMigrationSettled = true;
            resolveInitialMigration?.();
        };
        const currentResolvedSettings = () => runtimeRef?.current ?? {
            enabled: true,
            defaultPath: defaultPathDefault,
            mcpIntegration: mcpIntegrationDefault,
            announce: announceDefault,
            usage: usageDefault,
        };
        /** 是否允许 worktree 清理订阅 / bridge 生命周期（enabled + mcpIntegration，且未被迁移阻断）。 */
        const bridgeLifecycleGate = () => {
            const current = currentResolvedSettings();
            return blockedReason === undefined && bridgeLifecycleAllowed({
                enabled: current.enabled,
                mcpIntegration: current.mcpIntegration,
            });
        };
        /** 是否允许 checkout HEAD watcher 与 HEAD 自动 index/sync（额外要求 autoIndex）；不控制 worktree removed 的残留索引清理。 */
        const watcherGate = () => {
            const current = currentResolvedSettings();
            return blockedReason === undefined && checkoutWatcherAllowed({
                enabled: current.enabled,
                mcpIntegration: current.mcpIntegration,
                autoIndex,
            });
        };
        const bridgeService = createBridge({
            hostContext: ctx,
            loadClient: loadHostMcpClient,
            loadScope: loadHostScope,
            getTools: readBridgeToolsService,
            serverName: MCP_SERVER_NAME,
            command,
            // 调用中出现过的显式 projectPath 进入 GUI 项目候选；这是登记，不用于路由。
            onProjectPath: (projectPath) => {
                try {
                    projectRegistry.note(projectPath, 'MCP 调用');
                }
                catch (error) {
                    console.warn('[dsh-codegraph] 登记 bridge MCP 调用的 projectPath 失败：'
                        + (error instanceof Error ? error.message : String(error)));
                }
            },
            onStateChange: () => { refreshGuidanceNow(); },
            beforeCall: async ({ projectPath }) => {
                // 阶段 3：pending 的 worktree 清理路径及其子路径快速失败，不重新打开该项目 DB。
                if (worktreeLifecycle !== undefined)
                    worktreeLifecycle.assertNotPending(projectPath);
                if (indexMaintenance === undefined)
                    return;
                const indexedRoot = await indexMaintenance.ensureReady(projectPath);
                // ensureReady 可能 await 较久；期间若有清理 scheduled，同样必须在进入上游前拦住。
                if (worktreeLifecycle !== undefined)
                    worktreeLifecycle.assertNotPending(projectPath);
                if (indexedRoot !== undefined
                    && watcherGate()
                    && checkoutWatcher !== undefined
                    && worktreeLifecycle?.isPendingPath(indexedRoot) !== true
                    && resolveCheckoutGitDirs(indexedRoot) !== undefined) {
                    checkoutWatcher.watch(indexedRoot);
                }
            },
            logger: { log: (message) => console.log(message), warn: (message) => console.warn(message) },
        });
        /**
         * 桥接维护窗口（阶段 2）：自动 init/rebuild 与手动 /init /index /sync /uninit 共用。
         * bridge 生效时上游持有 writer lock，窗口负责暂停新 MCP 调用、关闭上游、跑完再重开；
         * starting / restarting 时 runMaintenance 会排在生命周期队列后面，failed / stopped
         * 没有可释放的上游（也没有 writer lock），直接跑 CLI 即可。
         */
        const withBridgeMaintenance = async (work) => {
            const bridge = runtimeRef?.bridge ?? bridgeService;
            if (bridge === undefined)
                return work();
            const state = bridge.status().state;
            if (state === 'failed' || state === 'stopped')
                return work();
            return bridge.runMaintenance(work);
        };
        const runMaintenanceStatus = async (root) => {
            const output = await runCodegraph(command, ['status', '--json', '--', root], root, cli.cliTimeoutMs);
            try {
                return JSON.parse(output);
            }
            catch (error) {
                throw new Error('codegraph status --json 输出不是合法 JSON：'
                    + (error instanceof Error ? error.message : String(error)));
            }
        };
        const maintenanceCoordinator = createIndexMaintenance({
            autoIndex,
            locateIndex,
            resolveIndexedRoot,
            runStatus: runMaintenanceStatus,
            runInit: async (root) => {
                await runCodegraph(command, initArgs(root), root, cli.indexTimeoutMs);
            },
            runIndex: async (root) => {
                // 自动重建绝不带 --force：由 indexArgs(root, false) 把路径放在 -- 之后。
                await runCodegraph(command, indexArgs(root, false), root, cli.indexTimeoutMs);
            },
            runSync: async (root) => {
                await runCodegraph(command, syncArgs(root), root, cli.indexTimeoutMs);
            },
            maintenance: withBridgeMaintenance,
            // 阶段 3：grace 后及取得维护窗口后复检——watcher 门禁仍开、worktree 不在清理 pending，
            // 且目标仍是已索引 root（removed 清理掉 .codegraph 后不再对空壳跑 status/index）。
            canRunHeadMaintenance: (root) => watcherGate()
                && worktreeLifecycle?.isPendingPath(root) !== true
                && resolveIndexedRoot(root) !== undefined,
            // 自动维护的失败 / 冷却 / 进行中变化时，立即刷新 systemPrompt 的 usage 门禁。
            onStateChange: () => { refreshGuidanceNow(); },
            logger: { log: (message) => console.log(message), warn: (message) => console.warn(message) },
        });
        indexMaintenance = maintenanceCoordinator;
        /** 等待宿主 env 预注入就绪；新一代 refresh 可取消旧等待，过期回调不会 start。 */
        const waitForEnv = (generation) => new Promise((resolve) => {
            if (generation !== refreshGeneration) {
                resolve(false);
                return;
            }
            let settled = false;
            const finish = (value) => {
                if (settled)
                    return;
                settled = true;
                if (cancelEnvWait === cancel)
                    cancelEnvWait = undefined;
                resolve(value);
            };
            const cancel = () => { finish(false); };
            cancelEnvWait = cancel;
            whenEnvReady(ctx, () => {
                finish(generation === refreshGeneration);
            });
        });
        /**
         * 等待宿主 tools 服务就绪。bridge 启动时要往 root 注册代理工具、读 root 现有工具；
         * 插件 apply 与 dsh-tools apply 并发，settings/config 兜底往往先跑一步，直接 start
         * 会以「宿主 tools 服务不可用」失败且不再重试（真机重启时 bridge 因此永久不启动）。
         * 服务已就绪立即返回；否则挂一次 ctx.inject(['tools'])，就绪后再继续。
         */
        const waitForTools = (generation) => new Promise((resolve) => {
            if (generation !== refreshGeneration) {
                resolve(false);
                return;
            }
            if (readBridgeToolsService() !== undefined) {
                resolve(true);
                return;
            }
            console.log('[dsh-codegraph] bridge 等待宿主 tools 服务就绪');
            let settled = false;
            const finish = (value) => {
                if (settled)
                    return;
                settled = true;
                if (cancelToolsWait === cancel)
                    cancelToolsWait = undefined;
                resolve(value);
            };
            const cancel = () => { finish(false); };
            cancelToolsWait = cancel;
            try {
                const inject = ctx.inject;
                if (typeof inject !== 'function') {
                    console.warn('[dsh-codegraph] 宿主不提供 ctx.inject，无法等待 tools 服务；bridge 暂不启动');
                    finish(false);
                    return;
                }
                inject.call(ctx, ['tools'], () => { finish(generation === refreshGeneration); });
            }
            catch (error) {
                console.warn('[dsh-codegraph] 等待宿主 tools 服务失败：'
                    + (error instanceof Error ? error.message : String(error)));
                finish(false);
            }
        });
        /** 一轮 bridge 收敛：停用检查 → 旧行迁移 → 阻断判断 → mcpIntegration 门禁 → env / tools 等待 → start。 */
        const runBridgePass = async (generation) => {
            const current = currentResolvedSettings();
            if (current.enabled === false) {
                blockedReason = undefined;
                deactivateBridgeLifecycle();
                try {
                    await bridgeService.stop();
                }
                catch (error) {
                    console.warn('[dsh-codegraph] 停用插件时停止 bridge 失败：' + (error instanceof Error ? error.message : String(error)));
                }
                migrationSettled = true;
                settleInitialMigration();
                refreshGuidanceNow();
                return;
            }
            const patchFile = patchPath(ctx);
            const homeLayerFile = join(dshHome(), 'cordis.patch.yml');
            let summary;
            try {
                const result = await migrateLegacyManagedMcp({
                    patchFile,
                    homeLayerFile,
                    logger: { log: (message) => console.log(message), warn: (message) => console.warn(message) },
                });
                summary = {
                    status: result.status,
                    changed: result.changed,
                    patchFile: result.patchFile,
                    ...(result.homeLayerFile === undefined ? {} : { homeLayerFile: result.homeLayerFile }),
                    files: result.files,
                    ...(result.externalRow === undefined ? {} : { externalRow: result.externalRow }),
                    ...(result.error === undefined ? {} : { error: result.error }),
                    warnings: result.warnings,
                };
            }
            catch (error) {
                summary = {
                    status: 'write-error',
                    changed: false,
                    patchFile,
                    homeLayerFile,
                    files: [],
                    error: error instanceof Error ? error.message : String(error),
                    warnings: [],
                };
            }
            migration = summary;
            migrationSettled = true;
            settleInitialMigration();
            // 迁移 await 期间设置又变了：交给后续 pass，别用过期结果启停。
            if (generation !== refreshGeneration)
                return;
            if (summary.status === 'external-row' || summary.status === 'parse-error' || summary.status === 'write-error') {
                blockedReason = migrationBlockedReason(summary);
                deactivateBridgeLifecycle();
                try {
                    await bridgeService.stop();
                }
                catch (error) {
                    console.warn('[dsh-codegraph] 迁移阻断时停止 bridge 失败：' + (error instanceof Error ? error.message : String(error)));
                }
                refreshGuidanceNow();
                return;
            }
            blockedReason = undefined;
            // mcpIntegration=false：迁移照常执行（清理旧行），但不启动 bridge、不装配生命周期订阅。
            if (current.mcpIntegration === false) {
                deactivateBridgeLifecycle();
                try {
                    await bridgeService.stop();
                }
                catch (error) {
                    console.warn('[dsh-codegraph] 关闭 MCP 集成时停止 bridge 失败：' + (error instanceof Error ? error.message : String(error)));
                }
                refreshGuidanceNow();
                return;
            }
            // 只有迁移干净（或已迁移）且总开关允许时才装配 watcher / worktree 生命周期。
            activateBridgeLifecycle();
            refreshGuidanceNow();
            const envReady = await waitForEnv(generation);
            if (!envReady || generation !== refreshGeneration)
                return;
            const latest = currentResolvedSettings();
            if (latest.enabled === false || latest.mcpIntegration === false || blockedReason !== undefined)
                return;
            const toolsReady = await waitForTools(generation);
            if (!toolsReady || generation !== refreshGeneration)
                return;
            try {
                await bridgeService.start();
                if (generation !== refreshGeneration) {
                    // 启动途中设置又变了：先收掉这次过期启动，后续 pass 会按最新设置收敛。
                    await bridgeService.stop();
                    return;
                }
                console.log('[dsh-codegraph] MCP bridge 已启动（registeredTools=' + bridgeService.status().registeredTools + '）');
            }
            catch (error) {
                console.warn('[dsh-codegraph] MCP bridge 启动失败：' + (error instanceof Error ? error.message : String(error)));
            }
            refreshGuidanceNow();
        };
        /**
         * 串行、去重的 bridge 收敛入口：设置变化与 config fallback 都走这里。
         * 同一 (enabled, mcpIntegration) 键的在途 pass 直接复用；键变化时取消旧 env / tools 等待并把
         * 新 pass 链在后面，确保不会有并发迁移/启停，也不会有过期 env 回调启动 bridge。
         */
        refreshBridge = () => {
            const current = currentResolvedSettings();
            const key = (current.enabled === false ? '0' : '1') + ':' + (current.mcpIntegration === false ? '0' : '1');
            if (scheduledRefresh !== undefined && scheduledRefreshKey === key)
                return scheduledRefresh;
            const previous = scheduledRefresh;
            refreshGeneration += 1;
            const generation = refreshGeneration;
            cancelEnvWait?.();
            cancelEnvWait = undefined;
            cancelToolsWait?.();
            cancelToolsWait = undefined;
            const run = (async () => {
                if (previous !== undefined) {
                    try {
                        await previous;
                    }
                    catch {
                        /* 上一轮失败不影响下一轮收敛 */
                    }
                }
                if (generation !== refreshGeneration)
                    return;
                await runBridgePass(generation);
            })();
            scheduledRefresh = run;
            scheduledRefreshKey = key;
            void run.then(() => {
                if (scheduledRefresh === run) {
                    scheduledRefresh = undefined;
                    scheduledRefreshKey = undefined;
                }
            }, () => {
                if (scheduledRefresh === run) {
                    scheduledRefresh = undefined;
                    scheduledRefreshKey = undefined;
                }
            });
            return run;
        };
        /** 给 checkout watcher 的 HEAD 变化回调：只在允许且非 pending 时进入协调器。 */
        const handleCheckoutHeadChange = async (root) => {
            try {
                if (!watcherGate())
                    return;
                if (worktreeLifecycle?.isPendingPath(root) === true)
                    return;
                if (indexMaintenance === undefined)
                    return;
                await indexMaintenance.handleHeadChange(root);
            }
            catch {
                // 失败已由协调器记录日志与最近错误；这里只防止未处理的 rejection。
            }
        };
        activateBridgeLifecycle = () => {
            if (checkoutWatcher === undefined) {
                checkoutWatcher = createCheckoutWatcher({
                    onHeadChange: (root) => { void handleCheckoutHeadChange(root); },
                    // root 消失只回收 watcher（watcher 自己已移除）与协调器内存记录，不删索引/文件。
                    onVanished: (root) => { indexMaintenance?.forget(root); },
                    logger: { warn: (message) => console.warn(message) },
                });
            }
            if (worktreeLifecycle === undefined) {
                worktreeLifecycle = createWorktreeLifecycle({
                    bridge: bridgeService,
                    unwatchWithin: (path) => { checkoutWatcher?.unwatchWithin(path); },
                    forget: (path) => { indexMaintenance?.forget(path); },
                    isActive: () => bridgeLifecycleGate(),
                    // removed 清理属于 lifecycle 的清理动作，只跟 enabled/mcpIntegration/迁移阻断有关；
                    // autoIndex 只关闭自动 init/rebuild/HEAD 写盘，不能阻止已确认 removed 的残留清理。
                    canAutoWrite: () => bridgeLifecycleGate(),
                    logger: { log: (message) => console.log(message), warn: (message) => console.warn(message) },
                });
            }
            if (cleanupSubscriptionDispose === undefined) {
                const on = ctx.on;
                if (typeof on === 'function') {
                    try {
                        const dispose = on.call(ctx, 'worktree/cleanup', (...args) => {
                            // DSH 用同步 emit 且不 await 监听器；这里绝不 await 事件，也不阻塞 emit。
                            worktreeLifecycle?.handleEvent(args[0]);
                        });
                        cleanupSubscriptionDispose = typeof dispose === 'function' ? dispose : () => { };
                    }
                    catch (error) {
                        console.warn('[dsh-codegraph] 订阅 worktree/cleanup 失败（worktree 清理生命周期不可用）：'
                            + (error instanceof Error ? error.message : String(error)));
                    }
                }
            }
        };
        deactivateBridgeLifecycle = () => {
            const disposeSubscription = cleanupSubscriptionDispose;
            cleanupSubscriptionDispose = undefined;
            if (disposeSubscription !== undefined) {
                try {
                    disposeSubscription();
                }
                catch { /* 释放失败不阻塞 */ }
            }
            const lifecycle = worktreeLifecycle;
            worktreeLifecycle = undefined;
            if (lifecycle !== undefined) {
                try {
                    lifecycle.dispose();
                }
                catch { /* 释放失败不阻塞 */ }
            }
            const watcher = checkoutWatcher;
            checkoutWatcher = undefined;
            if (watcher !== undefined) {
                try {
                    watcher.dispose();
                }
                catch { /* 释放失败不阻塞 */ }
            }
        };
        watchIndexedRoot = (candidate) => {
            if (!watcherGate())
                return;
            if (checkoutWatcher === undefined)
                return;
            const root = resolveIndexedRoot(candidate);
            if (root === undefined)
                return;
            if (worktreeLifecycle?.isPendingPath(root) === true)
                return;
            if (resolveCheckoutGitDirs(root) === undefined)
                return;
            checkoutWatcher.watch(root);
        };
        // 插件卸载（HMR / 停用）时无论模式切换清理是否跑到，都回收 watcher 与清理订阅。
        ctx.effect(() => () => {
            deactivateBridgeLifecycle();
        }, 'dsh-codegraph: bridge checkout/worktree lifecycle');
        /**
         * 子进程生命周期兜底：**启动后 5 秒与插件卸载时清理孤儿 MCP 进程**，不让父进程已退出
         * 的 codegraph 子进程长期留在系统里。测试环境跳过系统进程扫描（依赖真实进程表），
         * 但仍保留 bridge.stop() 与项目注册表落盘两个卸载动作。
         */
        ctx.effect(() => {
            if (process.env.VITEST === 'true' || process.env.NODE_ENV === 'test') {
                return () => {
                    void bridgeService.stop().catch((error) => {
                        console.warn('[dsh-codegraph] 卸载时停止 bridge 失败：'
                            + (error instanceof Error ? error.message : String(error)));
                    });
                    projectRegistry.flush();
                };
            }
            const startupTimer = setTimeout(() => {
                void killOrphanMcpProcesses((message) => console.log(message)).catch(() => { });
            }, 5000);
            startupTimer.unref?.();
            return () => {
                projectRegistry.flush();
                // bridge 的 root 工具注册与唯一上游由 stop 释放；孤儿扫描是第二道兜底。
                void bridgeService.stop().catch((error) => {
                    console.warn('[dsh-codegraph] 卸载时停止 bridge 失败：'
                        + (error instanceof Error ? error.message : String(error)));
                });
                clearTimeout(startupTimer);
                const cleanupTimer = setTimeout(() => {
                    void killOrphanMcpProcesses((message) => console.log(message)).catch(() => { });
                }, 1500);
                cleanupTimer.unref?.();
            };
        });
        /* ================== AI 项目描述（概览页「这个项目在做什么」） ================== */
        const getHostService = (name) => {
            try {
                return ctx.get?.(name);
            }
            catch {
                return undefined;
            }
        };
        /**
         * 生成/刷新一个项目的 AI 描述。
         *
         * 三个刻意的边界：
         *   ① 只有「正在开发」（索引后仍有改动，或索引时间变了）才值得调模型——闲着的
         *      项目不烧 token，这也正是「项目正在开发的时候才校准」的落地方式；
         *   ② 同一项目两次生成至少间隔 `summaryIntervalHours`（默认 24h），`force` 可绕过；
         *   ③ 失败**不动旧描述**——把已经写好的那句清掉，比写一句差的更糟。
         */
        const generateProjectSummary = async (projectPath, options) => {
            const existing = projectRegistry.list().find((entry) => entry.path === projectPath);
            if (existing === undefined)
                return { ok: false, error: '项目还没登记' };
            if (!options.force && existing.summary !== undefined
                && Date.now() - existing.summary.at < options.intervalHours * 3600_000) {
                return { ok: false, error: '距上次校准不足 ' + options.intervalHours + ' 小时' };
            }
            let status;
            try {
                const output = await runCodegraph(cli.command, ['status', '--json', '--', projectPath], projectPath, cli.cliTimeoutMs);
                status = JSON.parse(output);
            }
            catch (error) {
                return { ok: false, error: '读取索引状态失败：' + (error instanceof Error ? error.message : String(error)) };
            }
            const pendingRaw = status.pendingChanges;
            const pending = typeof pendingRaw === 'object' && pendingRaw !== null
                ? pendingRaw
                : {};
            const pendingTotal = Number(pending.added ?? 0) + Number(pending.modified ?? 0) + Number(pending.removed ?? 0);
            const lastIndexed = String(status.lastIndexed ?? '');
            const indexMoved = existing.summary !== undefined
                && existing.summary.basis.lastIndexed !== ''
                && existing.summary.basis.lastIndexed !== lastIndexed;
            // 没有开发活动就不调模型（force 是用户手动点「重新生成」，必须放行）。
            if (!options.force && pendingTotal === 0 && !indexMoved) {
                return { ok: false, error: '项目最近没有开发活动' };
            }
            const facts = readProjectFacts(projectPath, existing.name);
            const prompt = buildSummaryMessages(facts, status);
            const llm = getHostService('llm');
            if (llm === undefined || typeof llm.stream !== 'function') {
                return { ok: false, error: '宿主没有 llm 服务' };
            }
            const selectionService = getHostService('agentDefaultModel');
            let selection = {};
            try {
                selection = (selectionService?.currentSelection?.() ?? {});
            }
            catch {
                selection = {};
            }
            const provider = typeof selection.provider === 'string' ? selection.provider : '';
            const model = typeof selection.model === 'string' ? selection.model : '';
            if (provider === '' || model === '') {
                return { ok: false, error: '拿不到宿主当前默认模型（agentDefaultModel）' };
            }
            let text = '';
            try {
                const stream = llm.stream({
                    provider,
                    model,
                    system: prompt.system,
                    messages: [{ role: 'user', content: [{ type: 'text', text: prompt.user }] }],
                    /*
                     * 预算给足 2000：主力模型可能是**推理型**，thinking 与正文共用 maxTokens。
                     * 实测 300 会把正文截成「由 dsh-plugin-k」；900 在「20 个目录 + 长 README」
                     * 的材料上仍会撞 max-tokens。材料这边同步砍到 14 个目录 / 300 字 README，
                     * 两头收紧才稳定。描述本身只几十字，多给的预算不会被浪费。
                     */
                    maxTokens: 2000,
                    temperature: 0,
                });
                for await (const raw of stream) {
                    const chunk = raw;
                    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
                        text += chunk.text;
                    }
                    else if (chunk.type === 'finish') {
                        const kind = chunk.reason?.kind;
                        // max-tokens 也是失败：半句话比没有更糟（用户会当成完整结论）。
                        if (kind === 'error' || kind === 'aborted' || kind === 'max-tokens') {
                            const reason = typeof chunk.failure?.message === 'string'
                                ? chunk.failure.message
                                : String(kind ?? '未知');
                            return { ok: false, error: '模型调用未正常结束：' + reason };
                        }
                    }
                }
            }
            catch (error) {
                return { ok: false, error: '模型调用异常：' + (error instanceof Error ? error.message : String(error)) };
            }
            // 清洗：压成一行、去掉模型爱加的引号，再截到 120 字（提示词说的是 60，模型偶尔会超）。
            const cleaned = text
                .replace(/[\r\n]+/g, ' ')
                .replace(/^[\s"'“”「」]+/, '')
                .replace(/[\s"'“”「」]+$/, '')
                .trim()
                .slice(0, 120);
            // 太短的一律当失败：实测出现过被截断成「由 dsh-plugin-k」的半句话，
            // 存进去会被当成完整结论展示。
            if (cleaned.length < 8) {
                return { ok: false, error: '模型返回的描述过短（' + cleaned.length + ' 字），已丢弃' };
            }
            projectRegistry.setSummary(projectPath, {
                text: cleaned,
                at: Date.now(),
                model: provider + '/' + model,
                basis: { fileCount: Number(status.fileCount ?? 0), lastIndexed },
                source: 'ai',
            });
            return { ok: true, text: cleaned };
        };
        /**
         * 后台校准：每 30 分钟挑**一个**「开发中且到期」的项目生成描述。
         *
         * 一次只做一个——多项目同时调模型会挤占用户自己的请求，而描述本来就不急着更新。
         * 定时器 unref，不让它拖住宿主退出。
         */
        ctx.effect(() => {
            const intervalMs = 30 * 60_000;
            const timer = setInterval(() => {
                void (async () => {
                    if (config.summaryAi === false)
                        return;
                    const hours = typeof config.summaryIntervalHours === 'number' && config.summaryIntervalHours > 0
                        ? config.summaryIntervalHours
                        : 24;
                    const now = Date.now();
                    const candidate = projectRegistry.list()
                        .filter((entry) => entry.hidden !== true && entry.indexed)
                        // 用户手改过的描述不再自动覆盖——那是他明确写下的内容。
                        .filter((entry) => entry.summary?.source !== 'manual')
                        .filter((entry) => entry.summary === undefined || now - entry.summary.at >= hours * 3600_000)
                        // 最近打开的优先：它更可能正是用户此刻在看的项目。
                        .sort((a, b) => a.seenAgoMs - b.seenAgoMs)[0];
                    if (candidate === undefined)
                        return;
                    const result = await generateProjectSummary(candidate.path, { force: false, intervalHours: hours });
                    // 「没有开发活动 / 还没到期」是常态，不打日志；其它错误才值得记。
                    if (!result.ok
                        && !result.error.includes('没有开发活动')
                        && !result.error.includes('不足')) {
                        console.warn('[dsh-codegraph] 生成项目描述失败（' + candidate.name + '）：' + result.error);
                    }
                })();
            }, intervalMs);
            timer.unref?.();
            return () => clearInterval(timer);
        });
        let promptApi;
        let announceDisposer;
        let usageDisposer;
        /**
         * 探测状态。刻意是**可重跑**的（不是挂载时锁存一个布尔）：CLI 是后来才装好 / 补丁里的
         * `command` 改成绝对路径之后，用户应当能就地恢复，而不必重启宿主。改的是这里，
         * 卡片那句「刷新本卡片重试」才第一次真的成立。
         */
        const cliProbeState = { available: undefined, error: undefined, at: undefined };
        /** 按需登记 / 撤销一个 section；wanted 与实际状态一致时不动作。 */
        const setSection = (disposer, wanted, register) => {
            if (wanted && disposer === undefined && promptApi !== undefined)
                return register(promptApi);
            if (!wanted && disposer !== undefined) {
                try {
                    disposer();
                }
                catch {
                    /* 撤销失败不阻塞：下次 refresh 还会看到旧引用 */
                }
                return undefined;
            }
            return disposer;
        };
        /** 按两套门禁刷新两段 section（幂等，可反复调用；门禁口径见上面那段注释）。 */
        const refreshGuidance = () => {
            if (promptApi === undefined)
                return;
            const resolved = runtimeRef?.current;
            const enabled = resolved?.enabled ?? true;
            const announce = enabled && (resolved?.announce ?? announceDefault);
            const usage = enabled && (resolved?.usage ?? usageDefault);
            const cliReady = cliProbeState.available === true;
            const bridgeReady = bridgeService.status().state === 'ready';
            announceDisposer = setSection(announceDisposer, announce, (api) => registerLiteralSection(api, { name: 'plugin:dsh-codegraph', order: 150, text: CODEGRAPH_GUIDANCE }));
            usageDisposer = setSection(usageDisposer, cliReady && usage && bridgeReady, (api) => registerLiteralSection(api, { name: 'plugin:dsh-codegraph:usage', order: 151, text: codegraphUsageGuidance(command) }));
        };
        refreshGuidanceNow = refreshGuidance;
        const disposePromptSections = () => {
            for (const dispose of [announceDisposer, usageDisposer]) {
                try {
                    dispose?.();
                }
                catch {
                    /* 卸载时释放失败不阻塞 */
                }
            }
            announceDisposer = undefined;
            usageDisposer = undefined;
        };
        /** 插件卸载 / 停用时的统一回收：取消 env / tools 等待、停 lifecycle、撤销提示、停 bridge。 */
        const shutdown = () => {
            refreshGeneration += 1;
            cancelEnvWait?.();
            cancelEnvWait = undefined;
            cancelToolsWait?.();
            cancelToolsWait = undefined;
            deactivateBridgeLifecycle();
            disposePromptSections();
            promptApi = undefined;
            settleInitialMigration();
            void bridgeService.stop().catch((error) => {
                console.warn('[dsh-codegraph] 卸载时停止 bridge 失败：'
                    + (error instanceof Error ? error.message : String(error)));
            });
        };
        ctx.effect(() => () => { shutdown(); }, 'dsh-codegraph: plugin lifecycle');
        let probeInFlight;
        /**
         * 探测调度（CG65）：超时是「没探明白」——available 落回 undefined（未落地态）
         * 并按重试梯子自动补探；确定性失败（ENOENT / 非零退出）立即判死，重试无意义。
         *
         * `explicit` 标记这次探测来自**人**（挂载 / 卡片「重新探测」）：显式探测作废
         * 待触发的重试计时器并把梯子归零；梯子自己的续跑（explicit=false）不归零，
         * 否则一次超时就永远探不完梯子。
         */
        const probeTimeoutMs = tuning?.probeTimeoutMs ?? CLI_PROBE_TIMEOUT_MS;
        const retryDelaysMs = tuning?.probeRetryDelaysMs ?? PROBE_RETRY_DELAYS_MS;
        let retryTimer;
        let retryIndex = 0;
        /** 跑一次探测、更新状态、同步两段 section；返回本次结果。 */
        const runProbe = async (explicit = true) => {
            // CG21：探测幂等，in-flight 时复用同一个 Promise——连点「重新探测」不该连起
            // 一串 `<command> --version` 子进程。
            if (probeInFlight !== undefined)
                return probeInFlight;
            if (explicit) {
                if (retryTimer !== undefined) {
                    clearTimeout(retryTimer);
                    retryTimer = undefined;
                }
                retryIndex = 0;
            }
            probeInFlight = (async () => {
                const result = await probeCli(command, probeTimeoutMs);
                cliProbeState.at = result.at;
                if (result.ok) {
                    cliProbeState.available = true;
                    cliProbeState.error = undefined;
                    retryIndex = 0;
                }
                else if (result.inconclusive === true && retryIndex < retryDelaysMs.length) {
                    // CG65：超时不判死——外部 issue 实测，空闲 200ms 的命令在宿主启动争抢
                    // （60–80 个并发 spawn）下能打穿任何单次超时；等一会儿再探通常就成了，
                    // 公告随之注入，无需用户手动重探、更无需重启。
                    cliProbeState.available = undefined;
                    cliProbeState.error = result.error;
                    const delay = retryDelaysMs[retryIndex];
                    retryIndex += 1;
                    console.warn(`[dsh-codegraph] \`${command} --version\` 探测超时（疑似宿主启动争抢）：${delay}ms 后自动重试（第 ${retryIndex}/${retryDelaysMs.length} 次）——卡片与 MCP bridge 不受影响`);
                    retryTimer = setTimeout(() => {
                        retryTimer = undefined;
                        void runProbe(false);
                    }, delay);
                    // 重试计时器不为退出中的宿主拖延进程关闭
                    retryTimer.unref?.();
                }
                else {
                    cliProbeState.available = false;
                    cliProbeState.error = result.error;
                    retryIndex = 0;
                    // 两种判死的文案分开（外部 issue 建议三）：超时穷尽与「命令不存在」的
                    // 排障方向完全不同——前者查机器负载，后者查 command 路径。
                    if (result.inconclusive === true) {
                        console.warn(`[dsh-codegraph] \`${command} --version\` 连续 ${retryDelaysMs.length + 1} 次探测超时（疑似宿主启动争抢或命令挂住）：按不可用跳过 systemPrompt 的使用指引（公告段不看 CLI，照常注入），稍后可在卡片「重新探测」—— ${result.error}`);
                    }
                    else {
                        console.warn(`[dsh-codegraph] \`${command} --version\` 不可用：跳过 systemPrompt 的使用指引（公告段照常注入；卡片与 MCP bridge 不受影响）—— ${result.error}`);
                    }
                }
                refreshGuidance();
                return result;
            })();
            try {
                return await probeInFlight;
            }
            finally {
                probeInFlight = undefined;
            }
        };
        void runProbe(true);
        // 重试计时器的卸载清理：插件 fiber 被丢弃（HMR / 停用）后，迟到的重试不该再起
        // `<command> --version` 子进程。effect 立即执行 setup，返回值登记为 fiber 级 disposer。
        ctx.effect(() => () => {
            if (retryTimer !== undefined) {
                clearTimeout(retryTimer);
                retryTimer = undefined;
            }
        }, 'dsh-codegraph: probe retry ladder');
        const routes = makeRoutes(ctx, cli, defaultPathDefault, {
            get: () => ({ available: cliProbeState.available, error: cliProbeState.error, at: cliProbeState.at }),
            reprobe: () => runProbe(true),
        }, getRuntime, () => metricsCollector.access, projectRegistry, syncWorkspaces, () => ({
            bridge: bridgeService,
            get migration() { return migration; },
            get blockedReason() { return blockedReason; },
            waitForMigration: () => initialMigrationReady,
        }), (path) => generateProjectSummary(path, {
            force: true,
            intervalHours: typeof config.summaryIntervalHours === 'number' && config.summaryIntervalHours > 0
                ? config.summaryIntervalHours
                : 24,
        }), maintenanceCoordinator, withBridgeMaintenance, (candidate) => { watchIndexedRoot(candidate); });
        ctx.inject(['webServer'], (webCtx) => {
            webCtx.effect(() => {
                const server = webCtx.webServer;
                const disposers = routes.map((route) => server.register(route));
                return () => {
                    for (const dispose of disposers) {
                        try {
                            dispose();
                        }
                        catch {
                            /* 释放失败不阻塞 */
                        }
                    }
                };
            }, 'dsh-codegraph: routes');
        });
        /** settings / config 兜底共用的解析：stored 优先，否则安装级配置默认值。 */
        const resolveStored = (stored) => ({
            enabled: typeof stored?.enabled === 'boolean' ? stored.enabled : config?.enabled !== false,
            defaultPath: (typeof stored?.defaultPath === 'string' && stored.defaultPath.trim() !== '')
                ? stored.defaultPath.trim()
                : defaultPathDefault,
            mcpIntegration: typeof stored?.mcpIntegration === 'boolean' ? stored.mcpIntegration : mcpIntegrationDefault,
            announce: typeof stored?.announceToAgent === 'boolean' ? stored.announceToAgent : announceDefault,
            usage: typeof stored?.usageGuidance === 'boolean' ? stored.usageGuidance : usageDefault,
        });
        /**
         * 应用一次设置解析值：更新 runtime.current、按最终门禁启停生命周期，并刷新 prompt。
         * 仅 defaultPath 变化时**不**调用 refreshBridge（GUI 当前项目与 MCP / 迁移无关）。
         */
        const syncRuntime = async (runtime, stored, options) => {
            if (runtimeRef !== runtime)
                return;
            const previous = runtime.current;
            const next = resolveStored(stored);
            runtime.current = next;
            refreshGuidanceNow();
            if (!bridgeLifecycleAllowed({ enabled: next.enabled, mcpIntegration: next.mcpIntegration })) {
                deactivateBridgeLifecycle();
            }
            else if (migrationSettled && blockedReason === undefined) {
                activateBridgeLifecycle();
            }
            // 只有会影响 prompt 或 bridge 的字段变化才需要重跑迁移/启停；defaultPath 只改
            // GUI 当前项目。初始挂载与用户显式保存设置（force）必须跑一轮，即使值未变。
            const bridgeRelevantChanged = previous.enabled !== next.enabled
                || previous.mcpIntegration !== next.mcpIntegration
                || previous.announce !== next.announce
                || previous.usage !== next.usage;
            if (options?.bridge === false || (options?.force !== true && !bridgeRelevantChanged))
                return;
            await refreshBridge();
        };
        const updateRuntimeDefaultPath = (runtime, path) => {
            if (runtimeRef !== runtime)
                return;
            runtime.current = { ...runtime.current, defaultPath: path };
            refreshGuidanceNow();
        };
        // settings：DSH ≥0.1.7 起存储就是本插件 entry 的 Config（可写字段是 volatile）。
        // scope.get() 给 resolved 值，onChanged 订阅 loader 的 volatile 更新；所有变化都走
        // syncRuntime → 串行 refreshBridge。旧字段（mcpScope 等）由 schema 忽略，不参与解析。
        ctx.inject(['settings'], (settingsCtx) => {
            settingsCtx.effect(() => {
                const scope = settingsEntryScope(settingsCtx, 'codegraph');
                // 服务形态不符（老宿主 / 最小宿主）时不装 scope，留给下面的 config 兜底 effect。
                if (scope === undefined)
                    return () => { };
                // 卡片是自定义页（plugins.row.config），别再让 DSH 为本 entry 自动生成一份。
                const offAutoPage = suppressAutoSettingsPage(settingsCtx, ctx);
                const runtime = {
                    scope,
                    current: resolveStored(scope.get()),
                    bridge: bridgeService,
                    sync: (stored, options) => syncRuntime(runtime, stored, options),
                    updateDefaultPath: (path) => updateRuntimeDefaultPath(runtime, path),
                };
                runtimeRef = runtime;
                void runtime.sync(scope.get(), { force: true });
                const off = scope.onChanged(() => { void runtime.sync(scope.get()); });
                return () => {
                    off();
                    offAutoPage();
                    if (runtimeRef === runtime)
                        runtimeRef = undefined;
                    deactivateBridgeLifecycle();
                    void bridgeService.stop().catch((error) => {
                        console.warn('[dsh-codegraph] 卸载时停止 bridge 失败：'
                            + (error instanceof Error ? error.message : String(error)));
                    });
                };
            }, 'dsh-codegraph: settings');
        });
        // settings 服务不可达时的兜底：用 config 构造同一份 runtime，迁移与 bridge 启停仍走
        // 同一个串行 refreshBridge，不再有第二套旧同步逻辑。
        ctx.effect(() => {
            if (runtimeRef !== undefined)
                return () => { };
            const runtime = {
                current: resolveStored(undefined),
                bridge: bridgeService,
                sync: (stored, options) => syncRuntime(runtime, stored, options),
                updateDefaultPath: (path) => updateRuntimeDefaultPath(runtime, path),
            };
            runtimeRef = runtime;
            void runtime.sync(undefined, { force: true });
            return () => {
                if (runtimeRef === runtime)
                    runtimeRef = undefined;
                deactivateBridgeLifecycle();
                void bridgeService.stop().catch((error) => {
                    console.warn('[dsh-codegraph] 卸载时停止 bridge 失败：'
                        + (error instanceof Error ? error.message : String(error)));
                });
            };
        }, 'dsh-codegraph: mcp fallback');
        ctx.inject(['systemPrompt'], (promptCtx) => {
            promptApi = promptCtx.systemPrompt;
            refreshGuidance();
            return () => {
                promptApi = undefined;
                disposePromptSections();
            };
        });
        console.log('[dsh-codegraph] mounted, command: ' + command);
    },
});
export const { name, inject, apply } = plugin;
