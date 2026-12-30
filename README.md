# @hyzyn/dsh-codegraph

中文 | [English](README.en.md)

> 本仓库从 `dsh-plugin-kit` monorepo 的 `packages/codegraph` 抽取而来，保留该目录的 git 历史；历史文档中提到的 monorepo 级脚本、文档与旧 commit 哈希以原仓库为准。npm 上的同名包与本仓库分别维护；从本仓库安装请使用下面的 GitHub 地址。
>
> DSH 的「Codegraph」卡片：在 GUI 里展示代码图谱状态、索引维护、符号搜索、调用链与项目汇总，并通过插件宿主进程内的**单例 MCP bridge** 向所有会话与子代理提供 codegraph MCP 工具（每次调用显式传绝对 `projectPath`）。

## 特性

- **仅一种 MCP 模式：bridge**：插件宿主进程维护唯一一条 codegraph MCP 上游与一套宿主 root scope 的稳定代理工具，所有会话与子代理共享；每次调用必须显式传绝对 `projectPath`，不读取会话 cwd 或 GUI 的 `defaultPath`。旧 `managed` / `per-agent` / `per-workspace` 模式及配套配置已删除；升级迁移见下文。
- **代码索引能力**：`status` / `query` / `callers` / `callees` / `impact` / `node` / `sync` / `index` / `init` / `uninit` / `explore` / `context` / `files`。`status --json` 字段分区展示，符号下钻带行号的 verbatim 源码与 `callers` / `callees` / `impact` 三段关系；需要全量重建的过期信号只有 CLI 的 `reindexRecommended` 与提取器版本落后，卡片会把「重建索引」标成建议动作；单纯 CLI 软件版本不同不再建议或触发重建，`worktreeMismatch` 作为边界问题单独提示（需在正确的工作树重新初始化索引）。
- **自动索引维护（`autoIndex`，默认开）**：合法 MCP 调用前自动 init 未索引的 Git 项目 / linked worktree，过期时自动全量重建；无借用风险的已索引 root 的 `status` 校验按「规范化 root + 索引身份」缓存 20 秒（LRU 上限 128 条），命中缓存时不重复跑 `status`，只读检查不开维护窗口；按 checkout 监听 Git HEAD（最多同时 8 个，空闲 10 分钟回收），HEAD 变化后先在维护窗口外只读预检，只有明确的 `sync` / 重建需求才开窗；订阅 `worktree/cleanup` 生命周期并在 `removed` 时清理该 worktree 自己的 `.codegraph`。
- **索引两条路径、超时分两档**：`sync` 增量，`index [--force]` 全量重建走 `indexTimeoutMs`（默认 600000ms，CLI 命令 0 = 不设超时）；`status` / `query` / `callers` / `callees` / `impact` / `node` 走 `cliTimeoutMs`（默认 60000ms，CLI 命令 0 = 不设超时）；MCP 工具调用的 RPC 超时另见「配置」。超时与取消走「SIGTERM → 3s 清理窗口 → SIGKILL」的进程组升级链，POSIX 与 Windows 同一套语义；索引类操作进行中卡片有「取消」按钮，关闭页面也会中止 CLI。
- **索引判定**：只在索引目录（默认 `.codegraph/`）里认 `codegraph.db`，且必须是普通文件、不小于 100 字节（SQLite 文件头大小）；空 `.codegraph/`、`lessons.db`、`codegraph.db-wal/-shm`、零字节或过短的 `codegraph.db` 都不算索引。解析从目标目录向上进行，遇 `.git`（目录或文件）即停：monorepo 子目录里的会话归并到所属 Git 边界内的索引根，Git 根内已有独立子项目索引时按子项目自己的根解析；不借用父仓库或主仓索引。非 Git 目录保留显式索引行为但不自动 init。自定义 `CODEGRAPH_DIR` 与上游同口径：合法单段目录名生效，空白或非法值被忽略并回落 `.codegraph`；WSL 在 Windows 盘符挂载（`/mnt/<盘符>`）上按上游三步规则选择 `.codegraph-wsl` 或 `.codegraph`。只看目录存在会把 CLI 安装数据 `~/.codegraph` 误判成项目索引，本插件不这样做。
- **「CodeGraph」面板（左栏入口）**：已索引的项目排在未索引的项目前面，两组内按最近使用排序。左栏候选 = 宿主工作区 + 活跃会话目录 + 插件观察到的路径 + GUI 当前项目；右栏覆盖概览、结构、功能（内置规则的可下钻功能树）、构成、查询与维护；「这个项目在做什么」是面板里唯一的 AI 内容（`summaryAi`，默认开，24 小时内最多校准一次，可手改且手改后不再被自动校准覆盖）。
- **系统提示词两段**：公告段（`plugin:dsh-codegraph`，order 150，≤70 字符）与 usage 段（`plugin:dsh-codegraph:usage`，order 151，≤600 字符，CODEGRAPH_START 区块）；两段门禁不同，见「系统提示词」。
- **采纳率与诊断包**：从宿主 `session/event` 只读统计 `mcp__codegraph__*` 的采纳率；`/diagnose` 输出 CLI 探测、索引状态、GUI 当前项目、bridge 状态、迁移结果、脱敏补丁摘录、自动索引维护、最近一次 CLI 失败与采纳率。

## MCP 桥接（唯一模式）

MCP 只有 bridge 一种模式：由插件宿主进程维护**唯一一条** codegraph MCP 上游，并把它在宿主 root scope 上暴露为一套稳定的 `mcp__codegraph__*` 代理工具。所有会话与子代理共享这套工具。旧 `managed` / `per-agent` / `per-workspace` 模式、共享连接池与按需原生工具已删除。

### 运行时

- **没有默认项目的单一上游**：唯一上游由 DSH 官方 `McpClientHost` 托管——在私有 scope 上 `isolate("mcpClientHost")` 后 `validate` → `mount` → 等待 `ready`，消费官方状态句柄（`current` / `onChange` / `registers` / `closure`）与关闭结果（`closeConfirmed` / `cleanupError`）；连接建立后的断线由官方 mcp-client 自带的重连策略处理（默认从 0.5s 起指数退避、最多 10 次）。子进程以 `CODEGRAPH_NO_DAEMON=1` 运行在系统临时目录（创建时检查目录自身与所有祖先都不存在 `.codegraph/codegraph.db`）。子进程同时设置 `CODEGRAPH_CATCHUP_GATE_TIMEOUT_MS=0`，让项目冷启动后的首次 MCP 调用等待上游补同步完成再返回，而不是采用上游默认的 3 秒等待上限；等待仍受单次工具调用超时约束（见「配置」）。桥接层重写工具 schema：`projectPath` 必填，并改写上游「省略即使用默认项目」的说明；代理执行前再次校验——缺失、空串、相对路径一律拒绝，绝不读取会话 cwd 或 `defaultPath` 兜底。跨仓库调用是允许的，路径必须由调用方显式给出。
- **宿主 root scope 上的稳定代理工具**：上游工具只在私有 scope；桥接层把 `mcp__codegraph__*` 复制成 root 级代理定义，所以所有会话与子代理看到同一套工具。`start` 时注册、`stop` 时注销；上游重启与维护只替换内部连接，不注销 root 工具，维护窗口内到达的调用在门内排队。桥接层过滤掉不带 `projectPath` 的上游工具。当前上游（1.6.7）只暴露 `codegraph_explore`，`required` 含 `projectPath`。
- **explore 路径提示随 MCP 服务器说明注入**：`projectPath` 只选择索引根、不是目录过滤器；返回的文件路径不符合需求时，可把嵌套仓库 / worktree 目录作为 `projectPath`（它会在自己的根独立索引；自动初始化只在开启 `autoIndex` 时适用），或在 `query` 里写目标文件路径以 pin 住它。这段英文提示连同「只注入一次、比每次随结果返回更省 token」的说明一起追加在复制到宿主的 upstream server instructions 末尾，只随 system prompt 渲染；`codegraph_explore` 的返回文本不再追加任何提示。上游子模块与 CLI 不被改写。
- **上游 server instructions 复制**：私有 scope 里 mcp-client 渲染的 `mcp:codegraph` section 会被读取并复制到宿主 root 的同名 section（order 取 `MCP_SERVERS`，`maxChars: 32768` 按字符计，数值对齐 mcp-client 的 32768 字节预算；`interpolate: false`）。`openConnection` 成功后、`tools/change` 时、上游自动重连与维护重开上游后都会重读；文本函数实时读缓存；`stop()` 时注销。读取或注册失败只 warn，不阻塞工具挂载；没有 root systemPrompt 或 `MCP_SERVERS` 顺序时只 warn 一次；启动失败清理不会留下空 section。
- **官方状态映射与重连**：唯一上游按 DSH 官方 `McpClientHost` 的状态句柄驱动：`connected` → `ready`；`connecting` 或已连接后的 `reconnecting` → `restarting`（对外沿用原状态枚举，不出现假的 `ready`）；显式 `start` → `starting`、`stop` → `stopping`、维护窗口 → `restarting`。连接建立后的断线由官方 mcp-client 自带的重连策略重试；耗尽后官方报 `gave-up`，桥接层进入 `failed`，清空上游工具列表（`tools` 为空），root 代理工具保持注册但调用快速失败并提示恢复路径；`reconnect-disabled` 同样进入 `failed` 并提示重连被禁用；`unclosed-generation` 进入 `failed` 且设置维护阻断。永久不可用状态（`failed` / `stopped` / `stopping` 或关闭未确认）的调用在 `beforeCall` 之前就快速失败，不触发自动索引写入；维护窗口期间到达的调用仍可先执行 `beforeCall`，再在 gate 排队。`BridgeStatus` 另带可选的 `upstreamState`（官方状态原值）。工具调用失败沿用官方「未执行 / 可能已执行」语义，桥接层不自动重放可能已执行的写调用。
- **启动 / 重开的有界重试、关闭确认与恢复**：桥接层自身的启动与维护重开共用同一重试循环，默认最多 4 次尝试，失败后等待 1s / 2s / 4s；`stop()`（设置关闭、卸载也会走它）会立即取消等待。每次失败都清理半开连接与私有 scope；最终失败写入 `state='failed'` 与包含尝试次数、最后错误的 `error` / `recoveryError`。每次替换与停止都 await 官方关闭结果并检查 `closeConfirmed` / `cleanupError`，未确认时设置粘性维护阻断（`maintenanceBlocked=true`）：保留已挂载句柄，不替换上游、不执行写入，也不释放维护窗口，需修复后重载插件。已激活连接即使 `dispose()` 返回 `undefined` 也按关闭未确认处理；只有 ready 失败、尚未激活时的 `undefined` 才是已确认例外。重连耗尽或启动失败后，可通过显式 `restart` / `start`（或重新保存设置走一轮统一刷新、重载插件）恢复；旧连接关闭未确认时恢复同样被阻断。显式 `restart` 重开失败会直接抛错，而不是像写成功后的重开失败那样宽容返回已完成的结果。
- **写结果与重连结果分离**：维护窗口中的写操作（init / index / sync / uninit / unlock）成功但随后重开上游重试失败时，`runMaintenance` 返回写的原结果，同时 bridge 进入 `failed` 并记录 `error` / `recoveryError`；不会因重连失败重试写操作。对应写路由仍返回 `ok: true`，并带可选 `bridgeWarning`，卡片在成功提示下方单独显示警告。若写操作本身失败且重开也失败，优先抛写操作的错误，同时保留 bridge 失败状态。写成功且重开成功则恢复 `ready`。
- **维护窗口与单写者队列**：自动 init / 过期重建、HEAD 自动写与手动 `/init` / `/index` / `/sync` / `/uninit`（以及 `/unlock`）共用同一个单写者操作队列；写入时先等待在途 MCP 调用、关闭上游释放 writer lock、执行 CLI、再重开上游并放行排队调用（root 代理工具在维护期间保持注册）。只读检查（`status` 预检、查询）不占这个队列，也不开维护窗口。所有写操作都与 bridge 的 `start` / `stop` / `restart` 经同一个 bridge 生命周期队列串行，不再在 `stopped` / `failed` 时绕过；`stopped` 或未被阻断的 `failed` 没有上游可释放，由 bridge 在槽内直接执行 work、不重开上游；`failed` 且仍有连接或旧上游关闭未确认（`maintenanceBlocked`）时在入槽前拒绝写入，work 不会执行。排队或运行中的操作可被取消：排队取消立即放弃且不会留下迟到的写入，运行中取消会终止 CLI 子进程树（见下）；取消不写失败冷却。等待关闭旧上游期间收到取消时，不执行写入，会尝试重开上游再抛取消错误；重开失败则进入 `failed` 并记录 `recoveryError`。`stop` 入队导致 epoch 变化时不执行写入，交给 `stop` 清理。手动与自动维护互斥排队，`/init`、`/index` 会清对应 root 的自动维护冷却。
- **宿主依赖与回收**：需要宿主提供 `@deepseek-ai/dsh-mcp-client` 与 `@deepseek-ai/dsh-scope`；优先从运行中的宿主路径解析并动态 import（`src/host-deps.ts`），仅宿主运行时确实没有该包时回退裸 import 并警告一次，宿主包存在但解析/import 失败则直接报错。启动 bridge 前会等待 env 就绪服务（`dshEnvReady`，见 `src/env-gate.ts`；宿主没装 env 时不等）。卸载/HMR 时取消排队与运行中的写操作、停止 bridge（等待关闭确认；未确认时保持阻断状态，不替换上游）、撤销 watcher 与清理订阅、注销 root 工具与 `mcp:codegraph` section，并保留孤儿 codegraph 进程扫描兜底。

### 自动索引维护（autoIndex）

`autoIndex` 是安装级配置，默认 `true`。开启时，合法 MCP 调用进入上游前（`beforeCall`）与 HEAD 变化时会自动维护。已索引 root 的热路径在成功校验缓存命中时直接放行，不执行 `status`、不开维护窗口；缓存默认 20 秒，按规范化 root 与索引身份校验，且只对没有借用风险的普通 root 生效——位于 Git 工作树内但非工作树根的子项目、linked worktree，或 Git 根上方还有索引的 root 不读也不写成功缓存，每次调用都先跑权威 `status`。缓存过期或未命中时才读 `codegraph status --json`。真正写盘都在桥接维护窗口内进行：

- **自动 init（仅 Git）**：未索引且位于 Git 工作树内的显式 `projectPath`，在最近的工作树根（`gitRoot`）执行 `codegraph init --yes --local-only -- <root>`（CLI >= 1.6.3；不带 `-f` / `--force`）。空 `.codegraph/` 或没有有效 `codegraph.db` 的目录不算已索引；linked worktree（`.git` 是文件）在 worktree 根独立初始化；未初始化的嵌套 Git 仓库也在自己的根独立初始化，不碰父仓库索引。窗口取得后会再次确认目标仍是同一个 Git 工作树根且仍未索引，否则放弃写入。未初始化的 linked worktree，或上方存在父仓库索引的未索引嵌套仓库，在 `autoIndex=false` 时直接拒绝，不借用主仓 / 父仓库索引。非 Git 的未索引路径不自动写盘，返回包含下一步（手动 `codegraph init` 或确认 `projectPath`）的错误。init 完成后按自己的根复查 status，若仍有重建信号，会继续自动全量重建。
- **自动重建**：已索引 root 在缓存未命中时读 `codegraph status --json`，并核对返回的 `projectPath` 与确认的索引根一致、没有 `worktreeMismatch`。自动重建只由 `reindexRecommended` 或提取器版本落后（`builtWithExtractionVersion < currentExtractionVersion`）触发，CLI 软件版本不同不再触发；有重建需求时在维护窗口内复查仍过期才执行全量 `codegraph index -- <root>`，**绝不带 `--force`**；无重建需求不写盘。`worktreeMismatch` 按边界错误拒绝，不触发重建。`pendingChanges`（`{added,modified,removed}`）、`pendingRefs` 与 `filesNeedingReindex` 由增量 `sync` 修复；`busy`（`rebuildInProgress` / `index.state=indexing`）优先保守跳过；`partial` / `failed` 若同时带明确重建信号（`reindexRecommended` / 提取器落后）仍执行全量重建，否则跳过且不自动写盘（也不自动 sync）。`status` 校验失败或 CLI 返回的根越过当前 Git 边界时同样拒绝，不借用父仓库或主仓库索引。
- **串行、防抖与冷却**：同一 root 的 init / 重建 single-flight 共享一个 Promise，每个等待者各自的取消互不影响；只有全部等待者都取消时才中止底层操作，取消不写失败冷却，也不写成功校验缓存。CLI / 维护失败（含重建后仍有重建信号）写入 60s 冷却并抛可读错误（含动作、路径、CLI stderr 尾部与「可在 N 秒后重试或手动重建」），冷却期内不重复执行；边界错误与取消不写冷却；手动 `/init`、`/index` 会清对应 root 的冷却。成功但重建信号仍在也进入冷却，避免每次调用重复全量重建；只读检查成功后可缓存，busy/incomplete 等未确认安全的结果不缓存。
- **`autoIndex=false`**：关闭自动 init、过期重建与 HEAD 自动写（checkout HEAD watcher 也不装配），普通 root 的 MCP 调用前也不再跑 status 校验；但存在借用风险（linked worktree、位于 Git 工作树内但非工作树根的子项目，或 Git 根上方还有索引）的已索引 root 仍会先跑权威 `status` 确认当前根，确认不了即拒绝，且不使用 20 秒成功缓存、不触发自动写。手动 `/init` / `/index` / `/sync` / `/uninit` 照常。**它不关闭已装配的 worktree/cleanup 生命周期在 `removed` 时对残留 `.codegraph` 的清理。**`autoIndex` 不在 `/settings` 白名单，只能通过 profile 配置修改，可经 `GET /default-path` 与 `/diagnose` 读取。

### checkout HEAD watcher

- 按每个 checkout 解析 `.git` 目录或 `gitdir:` 文件、`commondir` 与 HEAD 相关文件（HEAD、`logs/HEAD`、`logs`、`gitDir`、`packed-refs`、`commonDir/refs`；递归不可用时降级）。`fs.watch` 事件防抖默认 300ms，低频轮询兜底默认 3s（unref）。
- 同时最多监听 8 个 checkout（按最近一次外部 `watch` 使用的 LRU）；超过 10 分钟未被使用会自动回收该 checkout 的全部 `fs.watch` 句柄、定时器和内存态（轮询只兜底发现 HEAD 变化，不刷新使用时间），并让该 root 的校验缓存失效；再次使用按需重建 watcher 并重新建立基线。显式 `unwatch` / `unwatchWithin` / dispose 不触发失效回调。
- watch 幂等；先建立基线，只有 HEAD commit 真的变化才回调；同一 commit 切换分支不触发，同一 HEAD 的 fs 事件或轮询不跑 CLI、不开维护窗口；`git rev-parse` 无 commit 是合法 `null`，其它瞬时失败跳过本轮；同一 root 只保留一个 watcher。root 或 `.git` 消失时只回收 watcher/内存态并回调 `onVanished`，**不删除任何索引或文件**。
- HEAD 变化后的自动维护（`autoIndex=true`）：立即让该 root 的校验缓存失效，先留 1s grace（等上游自带的 checkout auto-sync 先跑），然后在**维护窗口外**只读预检 status：只有明确的重建（`reindexRecommended` / 提取器版本落后）或 sync 需求（`pendingChanges > 0`、`pendingRefs` 或 `filesNeedingReindex`）才进入维护窗口；预检无写需求直接结束、不开窗。进入窗口后重读 status 确认：重建需求执行全量 `codegraph index -- <root>`（无 `--force`），sync 需求执行增量 `codegraph sync -- <root>`；`busy` 始终保守跳过，`partial` / `failed` 带明确重建信号时仍执行全量重建、否则跳过且不自动 sync，`worktreeMismatch` 或借根按边界错误拒绝、不写入。grace 结束、进入维护窗口前、取得维护窗口后都会复查 watcher 门禁、worktree pending 状态、目录仍存在与失败冷却，期间到达的 scheduled/removed 会跳过写盘；写后与失败后都让缓存失效。同 root single-flight；在途期间再次 HEAD 变化会合并成 dirty 标记，当前一轮结束后自动补跑一次（`forget` / removed 会清掉 dirty）。尊重既有的 60s 失败冷却，不绕过手动清冷却；HEAD 路径自身的 status/index/sync 失败只写 `lastFailure` 与 warn 日志、不写冷却，下一次 HEAD 变化可直接重试。`forget(path)` 清除 path / 子目录 / 符号链接对应的内存失败、冷却与缓存记录（不删文件）。

### worktree 清理生命周期

- 仅当 bridge 生命周期允许（`enabled && mcpIntegration`）时订阅宿主 `worktree/cleanup`；兼容 `{sessionId?, path, cleanup:{revision?, status}}` 与平铺形状，畸形事件 warn 并忽略。`scheduled` 立即登记 pending（阻断该路径及子路径的 `beforeCall`，抛「正在清理」错误）并启动共享窗口 timer（默认 30s；每个新 scheduled 都重置超时）；首个 scheduled 打开 `bridge.runMaintenance(work)`，工作等待 pending 全部进入终态；提前到达的 final、重复事件与迟到 final 都能收敛。窗口启动失败/被拒（bridge starting/failed 或队列拒绝）不会丢窗口：按 `windowRetryMs`（默认 1s，可注入）有界重试，后台 `start()` 成功/失败后也会补触发，30s 超时仍兜底。
- `removed` 清 pending、`unwatchWithin`、`forget`，并只递归删除该 worktree 的 `<path>/.codegraph`（拒绝根/home/非绝对路径、path 或 `.codegraph` 为符号链接、非目录；不跟随符号链接）。若清理窗口已存在但尚未取得维护窗口（上游可能仍开着），删除先排队、取得维护窗口后先执行；窗口 work 已开始（上游已关闭）时同步删除。窗口启动失败/重试不丢待删队列；bridge 不可用、超时或 dispose 时回退直接删除并告警记录。`retained` / `failed` 只清 pending、不删文件。
- 限制：`scheduled` 不能阻止 DSH 随后删除目录，removal 仍可能与窗口并发；没有清理窗口时（例如从未收到 scheduled，或 bridge 停止且窗口从未活动）`removed` 仍同步删除，可能与在途的自动索引 / HEAD 维护并发；缺 `sessionId` / `revision` 的扁平事件按 path+status fallback 键永久去重（真实 DSH 始终带这两项）。真实宿主 `worktree/cleanup` 事件时序未在本轮验证。

### 开关与门禁

- **`enabled`（安装级，默认开）**：`false` 时插件整体不工作——不注册路由、不注入提示词、不执行旧行迁移、不写 profile、不创建 bridge。
- **`mcpIntegration`（volatile，默认开）**：bridge 总开关。`false` 时停止 bridge、不注册 root 代理、不装配 worktree/cleanup 生命周期；**旧托管行迁移仍会执行**（清理自有区块、停用 dsh-mcp 区块内的 codegraph 行、检测外部手工行/解析错误并记录结果）。此时不启动 bridge，也不因外部手工行阻断 GUI；公告段仍按 `announceToAgent` 注入，usage 段因 bridge 非 ready 不注入。重新开启后按最新迁移结果决定是否启动 bridge。
- **`announceToAgent` / `usageGuidance`（volatile，默认开）**：控制两段 systemPrompt 的注入，实际门禁见「系统提示词」。
- **统一刷新**：运行期由 resolved settings 快照驱动（stored settings 覆盖 plugin config）；设置变化、初始挂载与显式保存设置都走同一个串行刷新队列（`sync` / `refreshBridge`），先刷新 prompt、同步生命周期装配，再按需跑迁移与 bridge 启停。仅 `defaultPath` 变化不触发迁移、不碰 MCP、不启停 bridge。
- **迁移阻断门禁**：迁移结果为 `external-row`、`parse-error` 或 `write-error` 时记录 `blockedReason`，不启动 bridge、不注册 root 代理，卡片/接口给出原因与下一步；用户修正补丁文件后重新保存设置（`POST /settings`）或重载插件可重跑迁移并恢复。
- **自动写盘门禁**：worktree/cleanup 订阅要求 bridge 生命周期允许；checkout HEAD watcher 与自动 init/rebuild 还要求 `autoIndex !== false`；迁移阻断期间不自动写盘。`worktree/cleanup` 的 `removed` 清理在生命周期已装配时不受 `autoIndex=false` 影响。
- 自动 init / 重建、HEAD 写与手动写操作在 bridge 维护阻断（`maintenanceBlocked`）期间都拒绝执行。

## 升级与迁移（bridge-only）

阶段 4 起 MCP 只有 bridge 模式，旧 `managed` / `per-agent` / `per-workspace` 模式、共享连接池、空闲回收、按需原生工具、`followSession`、`maxMcpProcesses` 与托管行写入链路已从源码、UI 与配置中删除。

- **旧 settings 键**：`mcpScope`、`followSession`、`maxMcpProcesses`、`idleRecycleMinutes`、旧 `autoReindex` 已从 Config schema 删除。Schemastery 对未知键保持宽松：profile / patch 里遗留的旧键会被忽略，**不阻断加载**，无需手工清理；但 `POST /settings` 白名单不含旧键，发送会返回 400。`enabled`、`command`、超时、`indexForce`、`summaryAi`、`summaryIntervalHours`、`autoIndex` 是安装级配置，从 profile 补丁的 `config` 覆盖。
- **启动时迁移旧托管行**（`enabled !== false` 时幂等执行，覆盖 profile 层补丁与 home 层 `DSH_HOME/cordis.patch.yml`）：
  1. 删除本插件旧自有托管区块（`# --- dsh-codegraph mcp managed ...` 到对应结束标记），其它内容逐字节保留；
  2. 把 `dsh-mcp` 托管区块内 `serverName=codegraph` 的行设为 `disabled: true`；保留注释、其它服务器行、未知字段、行顺序与 CRLF/尾换行；已经 `disabled: true` 的行不动，不重排其它服务器；
  3. 若补丁区块外存在手工 codegraph 行：**不修改任何文件**，返回 `external-row`，记录外部行文件、层级（profile/home）与 `id`/`cwd`，bridge 不启动；修正方式是把该行移入 dsh-mcp 托管区块或删除后重新保存设置/重载插件；
  4. 解析失败（`parse-error`）或写入失败（`write-error`，含 mtime+size CAS 复核发现并发修改）时不覆盖文件，bridge 不启动并给出原因；
  5. 无变化时不写盘；再次运行幂等（`clean` / `changed=false`）。写盘使用 mtime+size CAS 与原子写，保留原文件行尾与其它字节。
- **`mcpIntegration=false` 时仍迁移**：清理自有区块、停用 dsh-mcp 代码行、检测外部行/解析错误照常执行，只是不启动 bridge、不注册 root 代理、不装配生命周期；迁移结果仍可在 `/default-path`、`/diagnose` 中看到。
- **接口与 UI 清理**：旧路由 `POST /follow`、`GET /agents`、`/summary/processes`、`/summary/processes/close` 已删除（返回 404/405）；`/default-path`、`/projects`、`/summary/list`、`/diagnose` 不再返回 `mcpScope`、`effectiveMcpScope`、`mcpScopeReason`、`followSession`、`sessionPath`、`mcpOnDemand`、`maxMcpProcesses`、`idleRecycleMinutes`、`recommendedMaxMcpProcesses`、`host*`、托管行快照（`mcp` / `mcpRow` 等）与 agent/进程列表。设置卡片与项目汇总已删除模式开关、跟随、进程上限、空闲回收、进程表与按 agent 汇总等旧控件，保留 bridge 状态/错误、`mcpIntegration`、公告/usage 开关、GUI 当前项目选择、索引维护、诊断与项目汇总。
- **旧文档**：`docs/p0-plan.md` 是 per-agent 时代的设计记录，已由 bridge-only 取代，仅作历史存档。

## 配置

设置面在宿主里的位置随 DSH 版本变化，但始终是同一份表单。最终配置共 12 个字段：

| 字段 | 默认值 | 级别 | 说明 |
| --- | --- | --- | --- |
| `enabled` | `true` | 安装级 | 插件总开关；`false` 时不注册路由/提示、不迁移、不写 profile、不启动 bridge。 |
| `mcpIntegration` | `true` | volatile（settings 可写） | bridge 总开关；`false` 时停止 bridge、不注册 root 代理、不装配生命周期，但迁移仍执行。 |
| `defaultPath` | `''`（解析为 `process.cwd()`） | volatile（经 `/default-path` 写入） | **仅 GUI 当前项目**：项目列表/汇总选择与 CLI 路由缺省 `path`；MCP 任何路径都不读取它。 |
| `announceToAgent` | `true` | volatile（settings 可写） | 是否注入公告段。 |
| `usageGuidance` | `true` | volatile（settings 可写） | 是否允许注入 usage 段（实际还要求 CLI 可用且 bridge ready）。 |
| `summaryAi` | `true` | 安装级 | 是否让 AI 写项目描述（只有项目「正在开发」且距上次校准超过 `summaryIntervalHours` 才触发）。 |
| `summaryIntervalHours` | `24` | 安装级 | 同一项目两次 AI 校准的最小间隔（小时）。 |
| `command` | `'codegraph'` | 安装级 | codegraph CLI 命令（走 PATH）。 |
| `cliTimeoutMs` | `60000` | 安装级 | 查询类命令超时毫秒数；`0` = 不限时。 |
| `indexTimeoutMs` | `600000` | 安装级 | 索引类命令超时毫秒数；`0` = 不限时。 |
| `indexForce` | `false` | 安装级 | 给手动 `codegraph index` 追加 `--force`；自动重建永不追加。 |
| `autoIndex` | `true` | 安装级 | bridge 自动 init / 过期重建 / HEAD 自动写；`false` 不关闭已装配生命周期的 worktree `removed` 清理。 |

- settings 命名空间 `codegraph` 中保存的 `announceToAgent` / `usageGuidance` / `mcpIntegration` / `defaultPath` 优先于插件配置；`POST /settings` 只接受前三个布尔开关，`defaultPath` 通过 `POST /default-path` 写入。
- 安装级字段（`enabled`、`command`、`cliTimeoutMs`、`indexTimeoutMs`、`indexForce`、`summaryAi`、`summaryIntervalHours`、`autoIndex`）只读插件配置、不进 settings 命名空间；在 profile 补丁里按 id 覆盖，例如：

```yaml
- id: codegraph
  config:
    indexTimeoutMs: 1800000
    indexForce: true
    autoIndex: true
```

- 旧的 `mcpScope` / `followSession` / `maxMcpProcesses` / `idleRecycleMinutes` / `autoReindex` 键已删除并被忽略（不阻断加载）。
- 超时命中时卡片报错会直接点名对应配置项（`cliTimeoutMs` / `indexTimeoutMs`）。MCP 工具调用的单次 RPC 超时取 `indexTimeoutMs`：正值直接使用，默认 600000ms；配置为 `0` 时映射到宿主支持的最大正值（2147483647ms），不是无限等待。

## 系统提示词

安装且插件启用后最多注入两段 systemPrompt（字符上限见下）；bridge ready 时还会把上游 server instructions 复制为 `mcp:codegraph` section（见「MCP 桥接」）。

- `plugin:dsh-codegraph`（order 150，≤70 字符）：公告段——只说明本机装有 dsh-codegraph，用户提到代码图谱/索引/调用链时引导其打开 设置 → 插件配置 → Codegraph 卡片；不列卡片按钮。
- `plugin:dsh-codegraph:usage`（order 151，≤600 字符，CODEGRAPH_START 区块）：CodeGraph 使用指引——仓库根有 `.codegraph/` 索引库（CLI 自己的 `~/.codegraph` 安装目录不算）时优先于 grep/read 使用：MCP 入口 `mcp__codegraph__codegraph_explore`（`projectPath` 传绝对路径，并显示 `Auto-index: on/off`，取自 `autoIndex`）；shell 兜底 `${command} explore "<symbols or question>"`，`--path <dir>` 换项目；没有 `.codegraph/` 就用常规搜索，不要替用户运行 `codegraph init`。

两段门禁：

1. **启用与开关**：`enabled=false` 时两段都不存在。公告段要求 `enabled && announceToAgent`；usage 段要求 `enabled && usageGuidance` 且通过下面两道门禁。开关通过 `POST /settings` 写 settings（即时增删 section），也可用安装级配置 `announceToAgent: false` / `usageGuidance: false` 关闭。
2. **CLI 可用（仅 usage 段）**：挂载时探测 `<command> --version`，未落地或失败时 usage 不注入；公告段不受它影响。`POST /reprobe` 或卡片「重新探测」会重跑探测并即时刷新两段。
3. **bridge ready（仅 usage 段）**：只有 bridge `state === 'ready'`（root 代理工具已注册）时才注入 usage；`starting` / `restarting` / `failed` / `stopped` 或迁移阻断都会撤销 usage 段。**不再看 `defaultPath`、索引状态或会话**——bridge 调用必须显式传 `projectPath`，不存在「当前项目」。
4. 公告段不要求 CLI 或 bridge，只宣告插件卡片存在；`mcpIntegration=false` 时公告段仍照常按 `announceToAgent` 注入。

## 项目列表与汇总

`defaultPath` 只表示 **GUI 当前项目**，用于项目列表/汇总默认选择与 REST 路由的缺省 `path`，不参与任何 MCP 路径。

- `GET /default-path` 返回 GUI 当前项目（`defaultPath` / `effectivePath`）、索引状态、CLI 探测、`command`、`autoIndex`、`indexMaintenance`、三个开关、`bridge`、`mcpTools`、`migration`、`watchedRoots`（当前 checkout watcher 监听数）与可选 `blockedReason`；会等待首次迁移完成，但不等待 bridge 启动或 env 就绪。若当前项目已索引会按门禁装配 checkout watcher。
- `POST /default-path` 只读取 `path`（trim 后非空且必须是已存在目录；允许未索引目录；其它键忽略），更新 settings 的 `defaultPath` 与 GUI 当前项目内存值；**不触发迁移、不启停 bridge、不装配/撤销生命周期**。响应包含 `persisted` 与当前最小状态（不含 `cliAvailable` / `cliProbeAt` / `indexMaintenance` / `autoIndex` / `command`，但含 `watchedRoots`；需要完整元信息请再 `GET /default-path`）。
- `GET /projects` 与 `GET /summary/list` 返回相同形状 `{ ok, projects, indexedCount, effectivePath, defaultPath, trash }`；候选来自宿主工作区、活跃会话目录与插件观察到的路径（含 GUI 当前项目，`via` 标为「GUI 当前项目」），每次现算索引状态，monorepo 子目录归并到索引根。刻意不读 `~/.dsh/sessions/`（DSH 内部存储格式，改格式即静默失效），不运行 CLI 探测；`effectivePath` / `defaultPath` 永远只是 GUI 当前项目。`/summary/list` 用于汇总左栏，每条带目录名 `name`；`trash` 是已移除项目（见下）。
- 每条项目记录还带 `missing`（目录当前不存在）。缺失**不是**列表错误：`/projects` / `/summary/list` 仍返回 200，界面把缺失项从主列表自动隐藏（保留在「显示/全部」面板里），既不自动选中它也不为它发 `/status`。缺失起始时间会落盘：普通目录连续缺失 30 天后自动进入回收站（`reason: missing`）；系统临时目录（`os.tmpdir()`、`/tmp`、`/private/tmp`、`/var/tmp`）下的失效记录直接进入回收站（`reason: ephemeral`）；目录在 30 天内回来会清除缺失状态并恢复可选。
- 移除是软删除：记录进入回收站并保留自定义名称、摘要、隐藏状态等元数据，不删目录与 `.codegraph/`。移除后主区显示约 10 秒的「撤销」；「显示/全部」面板的「已移除（n）」视图可恢复（目录必须存在，否则 409）或两步确认彻底清除。回收站保留 30 天后只清元数据；`removed` 路径墓碑继续阻止工作区/会话/GUI 当前项目等自动来源回填，只有显式使用（MCP 调用、status 查询、重新设为当前项目）或恢复/撤销才会重新登记。
- 面板可见时每 8 秒刷新项目列表，窗口重新获得焦点时也会刷新。子仓库自动建好索引后，列表会把子目录归到子仓库根，选中项目的索引状态随之更新。点标题旁的刷新按钮可立即重读列表和当前项目状态。
- 「一键同步」逐个检查当前搜索结果中可见的已索引项目。只有文件发生增删改、引用待解析或文件符号待补全时，才会运行 `sync`，不会初始化或重建索引；索引未完整完成（`partial` / `failed`）或边界不一致时按跳过处理。可以中途停止，跳过和失败原因可在结果中展开；某项同步成功但桥接未恢复时仍计为已同步，并单独列出警告。
- CodeGraph 右栏页签：概览、结构、功能（下钻的功能树）、构成、查询（符号搜索 / 自然语言探索 / 上下文）、维护（初始化索引、同步、重建、解锁、删除、项目改名、原始 JSON；同步与重建可取消）。功能归类全部是写死在 `client-src/pure.js` 的规则（特征文件 + 目录 + 文件名，见 `moduleKindOf` / `FEATURE_SPEC` / `sideKindOf`），不调模型；第三方库、测试、一次性脚本、备份与临时目录、构建产物与静态资源默认折叠且不计入功能统计；模块类型看特征文件而不是目录名，漏归类的文件不会被藏起来，模块卡片上直接写「未归类 N」。项目描述是面板里唯一的 AI 内容（`summaryAi`，默认开），手改后不再被自动校准覆盖。索引状态区把 `worktreeMismatch` 当作边界问题展示（带工作树与索引根，维护按钮禁用、主按钮不指向重建）；`busy` 只显示状态提示、不自动写盘，`partial` / `failed` 只有带明确重建信号（`reindexRecommended` / 提取器落后）时才按重建需求展示并可由自动维护重建，否则只显示提示、不自动重建或同步。写操作成功但桥接未恢复时，成功提示下方会单独显示警告。

## CLI 面

卡片覆盖 `status` / `query` / `callers` / `callees` / `impact` / `node` / `sync` / `index` / `init`，并补齐：

- **`explore`**（与 MCP 的 `codegraph_explore` 同输出）、**`context`**（为一个任务组装上下文）、**`files`**（索引里的文件结构：语言 / 符号数 / 大小）。explore / context 的上限旋钮（`--max-files` / `--max-nodes`）在卡片与汇总面板上都能直接调，留空用 CLI 默认。
- **`uninit`**：删除 `.codegraph/`（与 `init` 反向，本卡片第二个破坏性动作，两步确认）。必须带 `-f`：不带时 CLI 会问 `Continue? (y/N)`，而运行器没有 TTY、读到 EOF 就中止且不删除。
- **`telemetry`**：只读转达上游匿名用量统计状态；刻意不给开关（那是用户的全局偏好，由 CLI 自己的 `telemetry on|off` 管）。
- **查询参数面板**：`query -k/--kind`（类型过滤）、`callers|callees -l/--limit`（CLI 默认 20，会截断大符号）。`kind` 用自由文本而不是下拉枚举：上游加新 kind 时插件不必跟着改，填错 CLI 自己回空结果。
- `init` 参数为 `init --yes --local-only -- <path>`（CLI >= 1.6.3）：`--yes` 跳过交互、`--local-only` 只写 `.codegraph/{codegraph.db,.gitignore}`（CLI 1.6.7 实测 `.gitignore` 内容为单行 `*`，不包含 `!.gitignore`），不碰任何源文件也不改项目根的 `.gitignore`，工作树保持干净；**不带 `-f` / `--force`**（CLI 用它兜住家目录 / 文件系统根这类误伤，插件不替用户绕过），不支持这组旗标的旧 CLI 会直接失败并回报原始 stderr。`index` 不会替你初始化：未初始化的目录跑 `index` / `sync` 会报 `CodeGraph not initialized in <path>` 与 `Run "codegraph init" first`，故卡片的「初始化索引」按钮走 `init`。`init` / `index` 会触发 CLI 自己的匿名用量统计（`codegraph telemetry off` 或 `CODEGRAPH_TELEMETRY=0` 可关），插件不改该偏好。

## API

所有路由都挂在 `/api/dsh-codegraph` 前缀下、精确匹配；成功响应含 `ok: true`，错误响应至少含 `error: string`（部分 CLI 失败还带 `ok: false` 与 `path`），以 HTTP 状态码为准。所有 CLI 查询/维护路由的 `path` 省略时使用 GUI 当前项目（`defaultPath`），该默认只用于 CLI 与卡片展示，绝不作为 MCP 路径。

| 路由 | 方法 | 说明 |
| --- | --- | --- |
| `/api/dsh-codegraph/status?path=` | GET | 索引状态（JSON）；未索引的 Git 仓 / 工作树若主仓或上方仓库有索引，不向 CLI 借库，直接返回本地未初始化状态；CLI 返回的索引根与解析结果不一致或带 `worktreeMismatch` 时同样回退本地未初始化状态 |
| `/api/dsh-codegraph/query?q=&path=&limit=` | GET | 搜索符号 |
| `/api/dsh-codegraph/callers?symbol=&path=` | GET | 查调用者（`limit` 可选） |
| `/api/dsh-codegraph/callees?symbol=&path=` | GET | 查被调用者（`limit` 可选） |
| `/api/dsh-codegraph/impact?symbol=&path=&depth=` | GET | 查影响面 |
| `/api/dsh-codegraph/node?name=&path=` | GET | 查符号/文件详情 |
| `/api/dsh-codegraph/sync` | POST | 增量同步 `{ path }`；写入根为解析到的索引根（本地无有效索引时 500 并提示先初始化）；走单写者队列 / 桥接维护窗口，与自动维护和 `/init` / `/index` / `/uninit` / `/unlock` 串行；排队及取得窗口后复核索引根未变；成功响应可带 `bridgeWarning` |
| `/api/dsh-codegraph/index` | POST | 全量重建 `{ path }`；要求已有本地有效索引（否则 500）；写入根为解析到的索引根；走单写者队列 / 桥接维护窗口并清对应 root 的自动维护冷却；按 `indexForce` 决定是否 `--force`；成功响应可带 `bridgeWarning` |
| `/api/dsh-codegraph/init` | POST | 在未初始化目录跑 `codegraph init --yes --local-only -- <path>`；Git 仓（含子目录）的写入根为 Git 工作树根，非 Git 目录为请求目录；走单写者队列 / 桥接维护窗口并清冷却；排队及取得窗口后复核写入根未变；有本地候选时入口与窗口各跑一次权威 `status`，仅确认目标未初始化或独立子仓回退祖先时修复；同一 Git 边界内已有有效索引（含祖先）回 409；成功响应可带 `bridgeWarning` |
| `/api/dsh-codegraph/default-path` | GET | GUI 当前项目与元信息：`defaultPath` / `effectivePath` / `indexed` / `indexState` / `cliAvailable` / `cliProbeError` / `cliProbeAt` / `command` / `autoIndex` / `indexMaintenance` / `announceToAgent` / `usageGuidance` / `mcpIntegration` / `bridge` / `mcpTools` / `migration` / `watchedRoots` / 可选 `blockedReason`；等待首次迁移，不等待 bridge 启动 |
| `/api/dsh-codegraph/default-path` | POST | 仅切换 GUI 当前项目 `{ path }`（已存在目录，允许未索引；其它键忽略）；不迁移、不启停 bridge；回 `defaultPath` / `effectivePath` / `indexed` / `indexState` / `persisted` / 三开关 / `bridge` / `mcpTools` / `migration`（首次迁移尚未完成时可省略）/ `watchedRoots` / 可选 `blockedReason` |
| `/api/dsh-codegraph/settings` | POST | 白名单仅 `announceToAgent` / `usageGuidance` / `mcpIntegration`（布尔）；其它键（含旧字段、`defaultPath`、`enabled`）400；成功后刷新 prompt 并走统一 bridge 刷新、等待本轮 sync；回三开关、GUI 当前项目、CLI 探测、`command`、`bridge`、`mcpTools`、`migration`、可选 `blockedReason` |
| `/api/dsh-codegraph/reprobe` | POST | 重跑一次 `<command> --version` 探测，回 `{ cliAvailable, cliProbeError, cliProbeAt, command }` 并同步 systemPrompt 门禁 |
| `/api/dsh-codegraph/files` | GET | 文件结构 `{ path, files, raw }`（`codegraph files --json`）；旋钮 `filter` / `pattern` / `maxDepth` |
| `/api/dsh-codegraph/explore` | GET | 探索 `{ path, query, output }`（`codegraph explore`，与 MCP 的 `codegraph_explore` 同输出，markdown）；旋钮 `maxFiles` |
| `/api/dsh-codegraph/context` | GET | 任务上下文 `{ path, task, output }`（`codegraph context`，markdown）；旋钮 `maxNodes` |
| `/api/dsh-codegraph/uninit` | POST | **删除 `.codegraph/`** `{ path }`（`codegraph uninit -f`）；写入根为解析到的索引根；走单写者队列 / 桥接维护窗口；未索引目录回 409；成功后摘掉该根 watcher 并清缓存；撤销的是索引所在的**根**；成功响应带 `indexed: false`，可带 `bridgeWarning` |
| `/api/dsh-codegraph/telemetry` | GET | 只读转达上游匿名用量统计状态 `{ enabled, output }` |
| `/api/dsh-codegraph/projects` | GET | 项目候选 `{ projects, indexedCount, effectivePath, defaultPath, trash }`；含宿主工作区、活跃会话、观察到的路径与 GUI 当前项目；每条现算索引态，目录不存在时带 `missing: true`（仍 200）；`trash` 为回收站元数据 |
| `/api/dsh-codegraph/summary/list` | GET | CodeGraph 左栏候选，响应形状与 `/projects` 相同（每条另带 `name`，并带 `trash`） |
| `/api/dsh-codegraph/summary/visibility` | POST | 项目显示/隐藏 `{ path, hidden }` |
| `/api/dsh-codegraph/summary/remove` | POST | 从项目列表移除记录 `{ path }`，软删除进回收站并保留元数据（不要求目录存在；不删除目录或 `.codegraph/`；自动来源不回填，显式使用、恢复或撤销会重新登记）；响应带 `projects` 与 `trash` |
| `/api/dsh-codegraph/summary/restore` | POST | 从回收站恢复项目 `{ path }`；目录必须仍存在，否则 409；成功还原自定义名与摘要并重新可见；响应带 `projects` 与 `trash` |
| `/api/dsh-codegraph/summary/purge` | POST | 彻底清除回收站元数据 `{ path }`；不删目录或索引，`removed` 墓碑保留，自动来源仍不会回填；响应带 `projects` 与 `trash` |
| `/api/dsh-codegraph/summary/rename` | POST | 项目自定义显示名 `{ path, name }`（≤60 字符；空串恢复目录名） |
| `/api/dsh-codegraph/summary/describe` | POST | 手写项目描述 `{ path, text }`（≤500 字符；空串交回自动校准） |
| `/api/dsh-codegraph/summary/generate` | POST | 手动重新生成项目描述 `{ path }` |
| `/api/dsh-codegraph/unlock` | POST | 清遮挡索引的陈旧锁 `{ path }`（`codegraph unlock`，没锁时 exit 0）；走单写者队列 / 桥接维护窗口；成功响应可带 `bridgeWarning` |
| `/api/dsh-codegraph/cancel` | POST | 取消本路由登记、正在排队或运行中的请求 `{ path? }`（`{}` = 全部登记请求；`path` 按请求路径及解析到的索引根 / Git 根匹配；畸形 body 回 400，不会升级为全部）；回 `{ ok, cancelled }`；关标签页断连也会自动中止对应调用，排队中的写入不会再执行。不按路径取消自动维护或其他非路由操作 |
| `/api/dsh-codegraph/diagnose` | GET | 诊断包 `{ path?, report, bridge, migration, blockedReason?, autoIndex, indexMaintenance }`；默认目标为 GUI 当前项目，等待首次迁移，CLI 尚未探测时补一次探测 |
| `/api/dsh-codegraph/metrics` | GET | 采纳率 `{ path? }`：不带 `path` 回 `{ summaries, grouped, since }`；带 `path` 回 `{ project, summary, text, since }` |

**bridge / mcpTools / migration 响应形状**

- `bridge`：`{ state, tools, registeredTools, neutralCwd?, error?, startedAt?, maintenanceBlocked?, recoveryError?, upstreamState? }`；`state` 沿用 `stopped` / `starting` / `ready` / `restarting` / `stopping` / `failed`，重连期对外报 `restarting`，不出现假的 `ready`；`tools` 是上游工具原名列表（重连耗尽后为空），`registeredTools` 是实际注册的 root 代理工具数；`upstreamState` 是官方 `McpConnectionStatus` 原值；`maintenanceBlocked` 表示 failed 时仍有挂载句柄或旧上游关闭未确认（禁止写入与替换）；`recoveryError` 是最近一次恢复失败原因（写路由据此带 `bridgeWarning`）。
- `mcpTools`：`{ tools, reason, nextStep? }`，`tools` 是会话可用的 `mcp__codegraph__*` 工具数（阻断/关闭时为 0），`reason` 可直接渲染，`nextStep` 是下一步建议。判定优先级：`enabled=false` → `mcpIntegration=false` → `blockedReason` → `bridge.state` / `registeredTools`；bridge ready 但未注册工具时报告「上游未暴露任何代理工具」，不写死工具数。
- `migration`（`MigrationSummary`）：`{ status, changed, patchFile, homeLayerFile?, files, externalRow?, error?, warnings }`；`status` 为 `clean` / `migrated` / `external-row` / `parse-error` / `write-error`（`/diagnose` 在迁移尚未执行时返回 `null`）。`files[]` 含每个处理目标的 `file` / `role`（`profile` | `home`）/ `exists` / `changed` / `ownBlocksRemoved` / `ownBlockLinesRemoved` / `dshMcpBlocks` / `codegraphRows` / `disabledRows` / `alreadyDisabledRows`。`blockedReason` 只在三类阻断时出现：`external-row`（`补丁文件存在区块外的手工 codegraph 行：…`）、`parse-error`（`解析补丁文件失败：…`）、`write-error`（`迁移旧托管行写入失败：…`）。

**语义与约束**

- **准入**：所有路由经 `admitRoute`（本机回环围栏 ∪ 非本机宿主鉴权；未登录 401、外部 Host 403；旧宿主没有 `connection` 服务时退回 loopback-only）与 `guard`（方法检查）。`/reprobe` 只认 POST，`/diagnose` 只认 GET（只读，但可能补跑一次探测）。
- **POST body**：畸形 / 超限（>512KB）/ 空 / 非对象 body 一律 400，不会被当成「没指定路径」而在 GUI 当前项目上执行写操作。
- **参数校验**：查询/状态路由要求路径真实存在且是目录（否则 400）；`--limit` / `--depth` 只收正整数（`limit` 上限 10000，`depth` 上限由 CLI 钳到 10）；`/init` 对同一 Git 边界内已有有效索引（含祖先）的目录回 409。`/index` / `/sync` 在本地没有有效索引（且不会借到别的索引）时回 500 并提示先初始化。
- **索引边界与查询目标**：查询类路由优先把解析到的索引根作为 CLI `--path`；Git 边界内没有自己的索引、且 CLI 会向父仓库或主仓借库时（含未初始化的 linked worktree）直接返回 500 错误，不启动 CLI。存在可借来源（linked worktree、Git 根上方还有索引、Git 根内的子项目索引，或非 Git 候选上方还有索引）时，即使本地解析出候选索引（仅按 `codegraph.db` 与 ≥100 字节判定）也会先跑一次权威 `status --json`，核对 `projectPath` 与无 `worktreeMismatch`；不符时返回 500（错误以「无法确认当前项目的独立索引」开头），不调用查询 CLI。无可借祖先时只做轻量解析。`/status` 会核对 CLI 返回的 `projectPath` 与无 `worktreeMismatch`，不匹配时按本地未初始化返回，不展示父仓或其他工作树的状态。
- **写入复核、取消与结果**：`/sync` / `/index` / `/uninit` 在排队前先确认写入根并记录其 canonical 路径与索引库身份（路径 + 稳定文件身份，WAL 追加不会使其失效）；取得串行槽 / 维护窗口后会重跑权威 `status --json` 核对索引根（失败回 500 `ok:false`），并复核目录、解析根与索引库身份；`/init` 以 Git 工作树根为写入根（非 Git 用请求目录）；只有在存在本地索引候选（`codegraph.db` ≥100 字节）时，入口与取得窗口后各跑一次权威 `status --json`：确认精确目标尚未初始化，或 CLI 把独立子仓目标回退到其祖先时，才允许在该子仓自己的根安全修复（绝不写祖先）；现有有效索引仍回 409，结果不明 / 非法 JSON / `worktreeMismatch` 拒绝。没有本地候选时不跑 status，窗口内只复核写入根未变且仍未出现索引。`/unlock` 在存在本地解析索引、linked worktree 或 Git 根上方可借索引时强制 status 确认，以解析到的索引根（无本地索引时为请求目录）为 `path` / 参数（确认不了回 500）；无这些借用风险时仍对请求目录走无锁幂等 unlock。目标变化、索引消失、请求取消或断连时中止且不执行 CLI。排队取消立即拒绝并从队列移除，运行中取消经 `AbortSignal` 终止 CLI 子进程树并等待其退出后才释放串行槽；取消不写失败冷却。写操作成功但桥接重开失败时仍返回 `ok: true` 与原结果，并带可选 `bridgeWarning`；写操作失败且重开也失败时优先返回写操作的错误。
- **`/diagnose` 报告**：纯文本，含插件/运行环境、`command` 与 CLI 探测原文、超时、诊断目标与索引状态、GUI 当前项目、插件启用与 MCP 集成、MCP bridge（state / registeredTools / tools / neutralCwd / startedAt / error）、阻断原因、迁移结果（status / changed / error / 外部手工行 / 各文件摘要 / 警告）、脱敏的补丁区块摘录（只摘 codegraph 相关的自有区块与 dsh-mcp 区块；按**键名**脱敏：`id` / `name` / `serverName` / `transport` / `command` / `args` / `cwd` / `disabled` / `enabled` 留值，其余 `<redacted>`，`headers` / `env` 等敏感键污染整棵子树，新增字段默认脱敏）、`~/.codegraph` 安装目录与 daemon、自动索引维护、最近一次 CLI 失败、以及采纳率。JSON 响应的 `bridge` 同 bridge 响应形状（含可选 `maintenanceBlocked` / `recoveryError` / `upstreamState`）。已删除旧托管行生效路径、模式、follow/会话上报段。
- **重试**：没有单独的 bridge 重试路由；重新保存三开关（`POST /settings`）走一轮统一刷新，或重载插件。重连耗尽（`gave-up`）后重新保存设置或重载可重建上游；旧连接关闭未确认（`maintenanceBlocked`）时需先修复环境再重载插件。迁移被阻断时先修正补丁文件，再重新保存设置重试。
- **已删除的旧路由与字段**：旧版 API 前缀下的 `/follow`、`/agents`、`/summary/processes`、`/summary/processes/close` 已删除（404/405）；旧响应字段 `mcpScope`、`effectiveMcpScope`、`mcpScopeReason`、`followSession`、`sessionPath`、`mcpOnDemand`、`maxMcpProcesses`、`idleRecycleMinutes`、`recommendedMaxMcpProcesses`、`host*`、`mcp` / `mcpRow` 等托管行快照与 agent/进程列表已移除。

## 采纳率仪表

卡片上那行「采纳率」回答的是**配置之外**的问题：配好了之后，模型到底买不买账。

- **数据来源**：宿主既有的 `session/event` 事件流（只数 `tool/call`，与 `dsh-agent-instructions` / `dsh-acp` 同一个公开订阅面）。不数 `tool/result`——采纳率问的是「模型想不想用」，失败了也是想用（那是另一个问题，由诊断包回答）。
- **分子/分母（窄口径是主口径）**：命中 `mcp__codegraph__*`；**窄口径**分母是「发现类」调用（`grep` / `glob` / `search` / `find` / `list_dir`），**宽口径**还含 `read` / `view` / `open`。两个都报：`read` 多半是「打开已知道要改的文件」，而 codegraph 替代的是「找东西」——把 `read` 算进主口径会把数字永久压在个位数。
- **`bash` / 媒体 / 网络类不计入分母**：跑测试、装依赖、git 与代码探索无关；`read_image` / `read_pdf` / `web_search` 同理。**实测数字、两个口径的取舍与对路线图的影响见 [docs/adoption-audit.md](./docs/adoption-audit.md)**。
- **分母为 0 显示「还没有探索类调用」而不是 0%**（「一次都没探索」与「探索了但全用 grep」是两回事）；**项目键 = 索引根**（`resolveIndexedRoot`，与索引解析、诊断同一口径），同一仓库的多个会话归并成一条。未索引项目也会记，但文案标明「这个数字不代表提示词效果」，`/metrics` 另给 `grouped.indexed` / `grouped.unindexed` 合计。
- **只在内存里，宿主重启即归零**，`since` 如实给出起点（观测值，不是审计日志；落盘会把工具名与项目路径长期留在磁盘上）。同一份数据也进诊断包（`/diagnose`）：报告「codegraph 好像没效果」时，第一个要分清的就是「模型根本没用」还是「用了但结果不对」。

## 兼容性（DSH / codegraph CLI）

- **DSH**：`^0.4.0-rc.1`——**仅支持 DSH >= 0.4**。`package.json` 的顶层 `engines.dsh`（DSH 版本校验的**唯一**依据，`manifestVersion 1` 的 `dsh.engines.dsh` 不被读取，仅作冗余声明保留）与 `peerDependencies` 的 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-mcp-client` / `@deepseek-ai/dsh-scope` 均声明该范围。0.3 及更早版本不再支持，代码里也不再保留面向它们的降级分支；兼容性声明以 `package.json` 为准。
- **codegraph CLI**：`>=1.6.3`（实测 1.6.7）。自动与手动 init 统一使用 `init --yes --local-only -- <path>`；`--yes` / `--local-only` 等旗标与版本相关，升级 CLI 后请重验。用到的主要子命令：`status` / `query` / `callers` / `callees` / `impact` / `node` / `sync` / `index` / `init` / `uninit` / `explore` / `context` / `files` / `unlock` / `telemetry`；`codegraph serve --mcp` 仍可用（顶层 help 不列，`codegraph serve --help` 有）。
- **真实宿主验证边界**：**真实 DSH 宿主行为未在本轮验证。** 阶段 4 按用户决定跳过真实宿主 smoke（未启动真实 DSH 宿主、未读写真实 `~/.dsh`、未新增 bridge 真机脚本）。因此以下真实宿主项仍未验证：root 代理工具对所有会话与子代理可见、root systemPrompt 含 `mcp:codegraph` instructions、上游断线后的真实自动重连与维护重开、真实 profile 升级与启动迁移时序、真实 `worktree/cleanup` 事件时序、卸载后无孤儿 codegraph MCP 子进程、3 秒同名工具冲突的真实行为，以及真实 `~/.dsh/cordis.patch.yml` 逐字节未变。核心行为由假 host / 假 CLI 单测、隔离临时 `DSH_HOME` 的迁移与生命周期测试覆盖；阶段 2/3 使用真实 codegraph CLI 1.6.7 与临时 Git 仓库 / linked worktree（隔离 HOME）验证了自动 init、过期重建、HEAD 变化同步与 worktree 清理，证据保存在工作区 Trellis 任务记录中（不随包分发）。本轮架构改造同样未运行真实宿主或真机脚本，新增的解析边界、操作队列与取消、watcher 回收、校验缓存与官方托管契约由假宿主 / 假 CLI 与隔离临时仓库测试覆盖。
- **操作系统**：Windows / macOS / Linux 按同一份代码走，CI 为三平台矩阵（`pnpm build` + `typecheck` + `test`）。
  - **Windows**：CLI 走 `%COMSPEC% /d /s /c` + cmd 转义（全局 npm / pnpm 安装只给 `.cmd` shim，`execFile` 直连会 `ENOENT`）；超时用 `taskkill /pid <pid> /T /F` 连 shim 里的孙进程一起收；补丁文件重写沿用原文件行尾（CRLF 文件不会写成混合行尾）。`dsh-mcp-client` 用官方 SDK 的 `StdioClientTransport`（依赖 `cross-spawn`），Windows 上 `.cmd` shim 由它自己解析，插件侧无需平台分支；上游 CLI 本身三平台 × x64/arm64 官方支持。中文（及其它非 UTF-8 代码页）Windows 上 CLI stderr 按控制台代码页输出，插件用 `@hyzyn/dsh-kit` 的容错解码器（UTF-8 优先，遇非法字节整体回落代码页）解，卡片上的报错是中文原文而不是乱码。
  - **PATH**：探测与调用都用插件配置的 `command`（默认 `codegraph`，走 PATH）。从 Dock / 开始菜单这类不继承 shell 环境的入口启动宿主时 PATH 里可能没有 CLI——此时 usage 段不注入（公告段照常）。**PATH 在宿主进程启动时读取**，所以两条修法：把 `command` 写成绝对路径（改 profile 补丁触发热重载并重新探测），或从新开的终端重启宿主；改完点卡片上的**重新探测**（`POST /reprobe`）即可就地确认，卡片会把探测失败的**实测原文**（`spawn codegraph ENOENT`、非零退出的 stderr、超时）显示出来。
  - **浏览器半体的 URL 形态**：当前 DSH 走 client-modules 的 combo 路由，单包直链 `/plugins/@hyzyn/dsh-codegraph/client.js` 已不再直接可用；浏览器只用 boot graph（`window.__DSH_BOOT__`）下发的 `/plugins/??<id>/client.js&rev=…`，插件侧无需改动。

## 安装到 DSH

需要 Node >= 22.19、pnpm 10（`.npmrc` 开启 `engine-strict`），以及 PATH 上可用的 codegraph CLI（>= 1.6.3）。

本仓库已提交 `lib/` 与 `client.js` 构建产物，可以直接从 GitHub 安装，不需要构建步骤，也不要求批准安装脚本。

### 在 DSH 应用里

1. 打开侧栏的 **插件** 页面。
2. 选择 **添加插件**。
3. 输入 `github:python-rust/dsh-codegraph` 并确认。
4. 安装后选择 **立即启用**；插件会注册 Codegraph 卡片与 `mcp__codegraph__*` 工具。

### 从命令行

安装到你启动 DSH 时使用的 profile：

```bash
dsh plugin --profile <profile> add github:python-rust/dsh-codegraph
```

官方桌面端请在应用内使用 **插件 → 添加插件**：`desktop` 是应用保留的 profile，命令行只用于 `web` 等其他 profile。

Git 安装是源码快照，不会自动跟随新提交；需要更新时重新安装同一地址（或附加 `#<commit>` 固定提交）。从本地 checkout 安装可以使用：

```bash
dsh plugin --profile <profile> add link:$(pwd)
```

## 开发

```bash
pnpm install
pnpm typecheck          # tsc --noEmit + scripts/client-lint.mjs
pnpm lint:client        # 只跑客户端静态检查
pnpm build              # 编译 src/ → lib/，并构建 client-src/ → client.js
pnpm test               # vitest run（test/**/*.test.ts）
pnpm indexforce-smoke   # package scripts 中唯一保留的真机脚本；本轮未运行
```

- **package scripts 中唯一保留的真机脚本**是 `pnpm indexforce-smoke`（`scripts/verify-codegraph-indexforce.mjs`）：需要本机安装 DSH，用隔离的临时 `DSH_HOME` 验证配置了 `indexForce` 时 `/index` 是否真的带 `--force` 起进程；**不要对真实 `~/.dsh` 直接运行**。旧模式的真机脚本已删除；本轮不新增 bridge 真机 smoke，阶段 4 未运行 `indexforce-smoke`，也不以真实宿主 smoke 作为验收门禁。另有一个未挂 package scripts 的手工 UI 巡检 helper `scripts/verify-client-ui.mjs`（需要真实宿主与 Chrome，仅手动运行；本轮未运行，不是验收门禁）。
- **改源码后必须运行 `pnpm typecheck && pnpm build && pnpm test`**，并把 `lib/` 与 `client.js` 构建产物一起提交；CI 的 artifact-diff 以逐字节一致为闸。浏览器半体源码在 `client-src/index.js`，`build` 经 `scripts/build-client.mjs` 产出包根的单文件 `client.js`（内联 `client-src/pure.js`，剥离 export，产物无 import）；`pure.js` 的纯逻辑可在 vitest 中直接测（`test/client-pure.test.ts`）。
- 单元测试使用假 host / 假 CLI 与临时目录，不启动真实 DSH、不碰真实 `~/.dsh`；迁移矩阵、bridge 官方托管状态与重试、自动索引维护与校验缓存、HEAD watcher 与资源回收、worktree 生命周期、项目解析边界、操作队列与取消、提示词门禁与路由守卫均有测试覆盖。
- 升级本机 DSH 之后，先重链再 typecheck——否则 `node_modules` 里的 `@deepseek-ai/*` 可能仍是旧副本，插件与宿主各持一份不同版本的库，兼容性问题会被掩盖（真机 smoke 前使用）：

```bash
node scripts/link-dsh-runtime.mjs     # 把 node_modules 的 @deepseek-ai/* 链到 dsh 运行时
```

- 中文为主，[README.en.md](README.en.md) 完整对应；**两版标题层级保持同步**（新增/调整标题时两边一起改）。
- 规划与缺陷记录（不随包分发，只在仓库里）：
  - [AGENTS.md](AGENTS.md)：开发约定与命令。
  - [DEFECTS.md](DEFECTS.md)：缺陷编号字典（`CG01`–`CG73`）与阶段 4 历史说明。
  - [ROADMAP.md](ROADMAP.md)：增强路线图与逐档实测证据。
  - [docs/p0-plan.md](docs/p0-plan.md)：per-agent scoped MCP 挂载的历史设计（已由 bridge-only 取代）。
  - [docs/adoption-audit.md](docs/adoption-audit.md)：采纳率实测与两个口径的取舍。
