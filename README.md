# @hyzyn/dsh-codegraph

中文 | [English](README.en.md)

> DSH 的「Codegraph」卡片：把代码图谱的状态、符号搜索、调用链搬进 GUI，并替你把 codegraph MCP 服务器的项目目录对齐好。

## 特性

- **`status --json` 字段分区呈现**：`initialized` / `version` / `projectPath` / `fileCount` / `nodeCount` / `edgeCount` / `lastIndexed` / `pendingChanges` / `languages` / `dbSizeBytes` 分区铺开，原始 JSON 收进 `<details>`；符号下钻输出带行号的 verbatim 源码 + `callers` / `callees` / `impact` 三段关系。CLI 的过期信号（`reindexRecommended` / `builtWithVersion` / 提取器版本差 / `worktreeMismatch`）会在面板上给出一行警告并把「重建索引」标成建议动作。
- **索引两条路径、超时分两档**：`sync -- <path>` 增量、`index [--force] -- <path>` 全量重建走 `indexTimeoutMs`（默认 600s，`0` = 不限时）；`status` / `query` / `callers` / `callees` / `impact` / `node` 走 `cliTimeoutMs`（默认 60s，`0` = 不限时）。超时与取消都走「SIGTERM → 3s 清理窗口 → SIGKILL」的进程组升级链，POSIX 与 Windows 同一套语义；索引类操作进行中卡片有「取消」按钮，关闭页面也会中止 CLI。
- **托管 MCP 服务器行**：dsh-mcp-client 不声明 MCP roots，`codegraph serve --mcp` 只从 `process.cwd()` 向上解析 `.codegraph/`；插件在 `~/.dsh/cordis.patch.yml` 维护 `@deepseek-ai/dsh-mcp-client` 行并写 `config.cwd`，改写经 watchUserPatches 热加载重建 MCP 连接。同一台服务器同一时刻只挂一个项目，其余项目用 `projectPath` 查询。
- **索引判定取 `.codegraph/*.db` 且与 CLI 同口径向上解析**：从目标目录向上（到 git 根为止）找第一个带索引库的 `.codegraph/`，命中根即项目根——monorepo 子目录里的会话不再被误判「未索引」。只看目录存在会把 codegraph CLI 自身的安装目录 `~/.codegraph` 判成项目索引，托管行随之落在未索引 cwd 上——实测该状态下 `codegraph_explore` 的 required 由 `["query"]` 变为 `["query","projectPath"]`。非真索引时不改写现有 cwd，卡片给出 `indexState` 与原因。
- **写入纪律**：对 `~/.dsh/cordis.patch.yml` 的每次写都带 mtime+size 盖章复核（dsh-mcp 同款 CAS，≤3 次重读）；复用 dsh-mcp 区块时只定点改 codegraph 行自己的 `cwd:` 一行，区块里的注释、其它服务器行、loader 合法的 override 条目逐字节保留；区块损坏时拒绝追加第二个区块（serverName 撞名会让 codegraph MCP 整体加载失败），把原因报给卡片。
- **托管行 cwd 跟随活动会话**：`followSession`（默认开）在会话切到有效索引项目时对齐托管行，否则回落到绑定路径；绑定路径由「设为默认项目」写入 settings 命名空间 `codegraph` 并把 `followSession` 置 false（显式指定优先于会话跟随）。会话上报失败会退避重试，不再一次抖动就永久失效。
- **三种 MCP 作用域模式（per-agent / per-workspace / bridge；后两者是本地 fork 新增）**（`mcpScope` 默认 `'per-agent'`；显式写 `'managed'` 即回滚到旧行为）：
  - **per-agent**：每个 agent 在自己的 Cordis scope 里挂一份独立的 `dsh-mcp-client`，`cwd` 固定为它会话目录解析出的索引根——多项目并行不再共享一个全局 cwd，也不再需要「写盘 → 热加载 → 重建连接」那条链；全局托管行会被**挂起**（`disabled: true`，切回 managed 自动恢复）。代价是每个已索引会话一个子进程（实测空 Node 基线约 40MB）。**会话目录没有可用索引时该 agent 不挂**（不回落默认项目）：家目录 / 无索引仓库里开的会话拿不到 `mcp__codegraph__*`，而不是拿到「某个别的项目」的上下文。
  - **per-workspace（本地 fork 新增）**：同一索引根下的所有会话与子代理**共享一个** `dsh-mcp-client`（一个 MCP 子进程），不同索引根各自连接；工具定义与 server instructions 复制进每个 agent 的 scope，`tools/change` 时增量刷新，最后一个 agent 离开时关闭连接。`maxMcpProcesses` 按工作区连接数计（自动 = 不限，0 = 按需）。详见下文「按工作区共享 MCP」。
  - **bridge（本地 fork 新增，第一阶段实验模式）**：插件宿主进程内的**单例桥接**——唯一一条没有默认项目的上游 MCP 连接，加一套注册在宿主 root scope 的稳定代理工具；所有会话与子代理共享它，每次调用必须显式传绝对 `projectPath`。不按 agent / 工作区挂连接，不读会话 cwd，也不会从工作区推断项目。详见下文「单例 MCP 桥接（bridge）」。
  per-agent / per-workspace 的前提与约束相同：前提不成立时（宿主没有 agent 事件面 / 区块外有手工 codegraph 行 / MCP 总开关关闭）仍**退回 managed 并在卡片上说明原因**，退回后行为与旧版一致。bridge 不依赖 agent 事件面（它的工具是 root 级的），但仍受 MCP 总开关与区块外手工行约束。**scoped / bridge 启动会等 env 的就绪服务**（`dshEnvReady`）：子进程继承宿主的 `scrubbedParentEnv()`，所以要等 env 的同步预注入完成；宿主没装 env 时不等（见 `src/env-gate.ts`）。挂载模式以**持续生效**为准：`agents` 服务迟到时插件会在服务到货时重新裁决并补挂（codegraph CG69）。机制实测与取舍见 [docs/p0-plan.md](./docs/p0-plan.md)。
- **一键初始化**：未初始化的目录有三个入口，都是两步确认——设置卡片、**「项目汇总」页头**（选中项目后**任何页签**都看得见，选完点两下即可）、汇总的「维护」页。跑的都是 `codegraph init`；`index` / `sync` 都要求项目先 init 过。
- **systemPrompt 分两段，门禁刻意不对等**：`plugin:dsh-codegraph`（order 150，≤70 字符：只说「本机有这个插件、提到就引导用户去开卡片」）与 `plugin:dsh-codegraph:usage`（order 151，≤600 字符：何时用 / 两个入口 / 失败怎么办）。公告段**只看** `announceToAgent` 开关——它讲的是卡片，而卡片路由无条件注册，所以 CLI 探测没落地或失败时它照常注入；usage 段要 `CLI 探测可用 && usageGuidance && 生效路径已索引` 三道全过。两个开关写 settings 命名空间后即时增删 section。

- **「项目汇总」面板（左栏入口）**：左侧栏「新会话」下方与「上下文洞察」「记忆系统」并列，把已索引的项目汇成一页可读摘要。右栏六个页签：概览（文件/定义/关系 + 「这个项目在做什么」+ 进程情况）、结构（目录聚合：树 / 热力）、**功能（可下钻的功能树：模块 → 功能域 → 子功能 → 文件）**（左栏候选 = 宿主侧栏的**工作区** + 有会话的目录 + 默认项目，打开时现并、不需要再手动加一次）、构成（符号类型色带）、查询（符号搜索 / 自然语言探索 / 上下文）、维护（初始化索引、同步、重建、解锁、删除、项目改名、原始 JSON；重建与同步可取消）。
  功能归类**全部是写死的规则**（特征文件 + 目录 + 文件名，见 `client-src/pure.js` 的 `moduleKindOf` / `FEATURE_SPEC` / `sideKindOf`），不调模型。第三方库、测试、一次性脚本、备份与临时目录默认折叠且不计入功能统计——实测 1726 个文件的项目里有 1382 个是 `miniprogram_npm` / 厂商 `Drivers` / `FreeRTOS`，不折叠的话「通讯」会被厂商库塞满。模块类型看**特征文件**而不是目录名（`app.json` / `pom.xml` / `APP/`+`Drivers/` / `mainwindow.cpp`），Keil 工程没有 `CMakeLists.txt` 也认得出固件。网页前端单独一类：构建配置（`vite.config.*` / `next.config.*` / `.umirc.ts`）或 umi 的 `config/config.ts` + `src/pages/` / `src/App.*`——注意判据只用**代码索引里看得到的文件**，`package.json`、`index.html` 这类不进索引，不能当依据。归类漏掉的文件不会被藏起来：模块卡片上直接写「未归类 N」，悬停卡片还能看到类型判定依据（命中的那个特征文件，见 `moduleKindEvidence`）。模块切分按**证据锚点**定起点（`src/App.*` 的模块是项目根而不是 `src`），容器下钻切出却没有任何证据的源码层子目录（典型是单个前端应用的 `src/views`、`src/api`）会并回已被判定类型的祖先模块；`packages/` 这类真容器下的子包不并。构建产物目录（`pack.*`、`.umi-production`、`docs-dist`）与服务端工程打包的 `resources/static` 静态资源同样折叠，不计入功能统计。
  「这个项目在做什么」是面板里唯一的 AI 内容（`summaryAi`，默认开），24 小时内最多校准一次，可手改且手改后不再被自动校准覆盖；关掉它其余页签照常可用。

**设置卡片与项目汇总是两个入口、各管一摊**（2026-12）：卡片只留**接线与诊断**——目标项目（含「设为默认项目」与 MCP 托管行）、索引状态（组头刷新）、诊断（重新探测 / 诊断包）、Agent 集成（跟随 / 公告 / 指引 / per-agent / per-workspace / bridge）；索引维护与符号查询搬到了「项目汇总」，卡片顶部留一行可点的说明。老宿主（没有 `sidebar.panellist` / `main` 槽）上汇总页挂不上，**卡片自动回到全量形态**，功能一点不少。

![Codegraph 控制台（设置卡片）：目标项目、8 格索引状态（组头刷新）、诊断、Agent 集成](https://cdn.jsdelivr.net/gh/hyzyn/dsh-plugin-kit@main/docs/dsh-plugin-kit-codegraph.png)

## 为什么要托管 MCP 的工作目录

DSH 的 MCP 客户端不声明 MCP roots，`codegraph serve --mcp` 只能从**进程工作目录**向上找 `.codegraph/`；
`dsh web` 常从家目录启动，这时 `mcp__codegraph__*` 一律回 `No CodeGraph project is loaded for this session.`。
本插件因此托管一行 codegraph MCP 服务器（`~/.dsh/cordis.patch.yml`，`codegraph serve --mcp`，cwd = 默认项目
路径）：默认项目变化即重写该行，watchUserPatches 热加载后挂到新项目。细则：

- 优先复用 `@hyzyn/dsh-mcp` 区块里已有的 codegraph 行（只补 cwd，其余字段含禁用状态不动），没有才写本插件自己的区块以避免 serverName 撞名；区块外的手工行只检测不碰。目标路径必须有**真索引**（`.codegraph/` 里有 `.db`）才托管：只看目录存在会把 CLI 安装数据 `~/.codegraph` 当项目索引，命中时**不改写现有 cwd、不凭空建行**，卡片提示「默认项目 X 不是有效索引」+ 一键修复。
- 多项目：一台服务器同时挂一个默认项目，其余用 `projectPath` 查询或回卡片切换。跟随语义：cwd = 跟随开启且会话目录是有效索引时取会话目录，否则取绑定路径；跟随由**浏览器半体**上报，故只在有 GUI 页面时生效。关闭用 `mcpIntegration: false`（撤销托管行）。完整机制见 [docs/p0-plan.md](./docs/p0-plan.md)。

## 按工作区共享 MCP（per-workspace）

`mcpScope: 'per-workspace'` 是本地 fork 新增的模式。它解决 per-agent 的一个实际问题：主会话和它开出的子代理、或同一工作区里的多个会话，各自挂一个 codegraph MCP 子进程，连接数与内存都按会话线性增长，而它们查的是同一份索引。

- **一个索引根一个连接**：插件用 `@deepseek-ai/dsh-scope` 的 `createScope` 建一个 agent 不可见的私有 scope，把 `dsh-mcp-client` 挂进去，`cwd` = 该工作区的索引根。同根的后续 agent 只增加引用，不新建连接；并发挂载共享同一个创建中的连接。最后一个 agent 离开（`agent/disposed`、空闲回收或切回 managed）时，连接才释放。
- **工具与说明复制到 agent scope**：私有 scope 里的 `mcp__codegraph__*` 工具定义被复制到每个 agent 自己的 tools 层（命名与原模式一致，全局工具不复制）；mcp-client 注册的 server instructions 也按同名 `mcp:codegraph` 段落复制进每个 agent 的 systemPrompt，因此「优先用 codegraph_explore 而不是直接 Read」那段说明不会因为共享连接而丢失。`tools/change`（mcp-client 同步工具表或重连）会触发增量刷新。
- **边界与失败**：挂载条件（会话目录有可用索引、CLI 可用、MCP 总开关开、没有区块外手工 codegraph 行、宿主有 agent 事件面）与 per-agent 相同。会话目录自身及祖先（到 git 根）都没有可用的 `.codegraph/` 索引时**不挂，也不会启动 codegraph MCP 进程**，且不回落默认项目（避免拿到别的项目上下文）；子目录会向上解析到所属索引根并共享该根连接。模式级前提不满足（宿主没有 agent 事件面、区块外有手工 codegraph 行）时整个模式退回 managed 并在卡片/汇总里说明原因。启动失败只记在该 agent 的台账与日志，不向 `agent/created` 抛错。`maxMcpProcesses` 按工作区连接数计：不填/填 -1（自动）= 不限，0 = 按需，N = 最多 N 个工作区连接。
- **项目汇总的计数口径**：per-workspace 下「进程情况」按共享连接计数，列出的行是挂载在该连接上的会话；释放单行只摘掉这个会话的挂载（最后一个会话释放时连接才退出），关闭共享连接则释放该工作区下的全部会话。per-agent 下仍按独立进程显示。
- **空闲回收看工作状态**：以 dsh-agent 的 `agent.status` 为准，`running` 时即使长时间没用 codegraph 也不回收；只有停止工作（`idle`）才从那一刻开始计时，空闲超过设定分钟数（最低 5，默认 60，0 = 关闭）后回收该会话的连接引用（最后一条引用释放时共享连接才退出）。per-workspace 会把该 agent 的工具定义换成惰性代理并保留 server instructions：空闲后首个回合工具表里仍有 `mcp__codegraph__*`，代理在首次调用（或收到唤醒时）自动重挂连接，从而避免「重挂晚于工具表组装」导致的首步工具缺失 / `is not a function`。per-agent 模式仍直接 detach（该窗口保留），空闲回收日志会按实际路径区分「工具代理保留」与「工具已注销」。被回收的会话下次被唤醒（用户消息、后台任务返回等）时自动重挂；挂载时会按当时的工作/空闲状态重建计时基准，不会刚挂上就回收。
- **当前边界**：只复制工具定义与 server instructions；mcp-client 在私有 scope 里注册的 MCP resources（若服务器提供）不会复制到 agent scope。服务器 instructions 读取失败不影响工具挂载，只少那段提示词。per-workspace 还要求宿主提供 `@deepseek-ai/dsh-scope`（DSH 0.3.0 自带）；宿主没有它时共享连接无法建立，只记日志并表现为该 agent 未挂载（不会退回 managed，可切回 per-agent / managed）。惰性代理复制工具定义元数据时，若宿主定义带 `projectContent` 闭包（MCP 图片/附件结果投影），该闭包仍绑定旧连接的投影表，重挂后图片结果可能无法投影；codegraph 当前工具只返回文本，不受影响，未来若返回图片需让代理把 `projectContent` 委托给当前真实定义。
- **宿主依赖解析**：`@deepseek-ai/dsh-mcp-client` 与 `@deepseek-ai/dsh-scope` 优先从运行中的宿主路径解析——`DSH_INSTALL_DIR` 的兄弟目录、Electron `process.resourcesPath` 下的 `app.asar/dsh/node_modules/@deepseek-ai`、或宿主入口 `process.argv[1]` 的祖先链——再以 `file://` URL 动态 import（`src/host-deps.ts`）。注意 DSH 桌面宿主进程的 `process.env` 默认没有 `DSH_INSTALL_DIR`（该变量只注入 bash 执行环境），桌面实际命中 `electron-resources` / `process.argv` 候选；`DSH_INSTALL_DIR` 适用于显式注入该环境变量的部署。这样桌面版 app.asar 安装下不会落到仓库旧 devDependency 副本，插件与宿主 mcp-client 共用同一份 `dsh-scope` 模块实例（该包的 scope 身份是模块级 Symbol）。只有宿主运行时里确实没有该包（纯 Node 开发/测试）时才回退裸 import 并打一次告警；若宿主包目录存在但 `package.json`/入口解析失败，或入口 import 失败，直接报错，不再回退旧副本。

## 单例 MCP 桥接（bridge，第一阶段）

`mcpScope: 'bridge'` 是本地 fork 新增的实验模式。它不再按会话或工作区复制 MCP 连接，而是由插件宿主进程维护**唯一一条** codegraph MCP 上游：

- **一个没有默认项目的上游**：`dsh-mcp-client` 挂在私有 scope 里，子进程以 `CODEGRAPH_NO_DAEMON=1` 运行在系统临时目录（创建时向上检查，没有可用 `.codegraph/` 就拒绝启动）。工具 schema 由桥接层重写：`projectPath` 必填，并改写掉上游「省略即使用默认项目」的说明。代理执行前再检查一次——缺失、空串、相对路径一律拒绝，且不读取会话 cwd 兜底。跨仓库调用是允许的，路径必须由调用方显式给出。
- **宿主 root scope 上的稳定代理工具**：上游工具只在私有 scope；桥接层把 `mcp__codegraph__*` 复制成 root 级代理定义，所以所有会话与子代理共享同一套工具。上游重启时只替换内部连接，不注销 root 工具；维护窗口里到达的调用在门内排队。
- **维护窗口**：全量 `index` 与 `uninit` 会先等待在途 MCP 调用、关闭上游（释放 writer lock）、执行 CLI，再重开上游并放行排队调用。`sync` 仍直接执行（上游持锁时也可用），分支切换后的增量同步由上游 watcher 负责。bridge 生效时旧的 `autoReindex` 后台路径会让位。
- **模式互斥与状态**：进入 bridge 会挂起全局托管行并回收 per-agent / per-workspace 的挂载；切出时注销 root 代理工具并释放上游。`/api/dsh-codegraph/default-path` 返回 `effectiveMcpScope: 'bridge'` 和 `bridge` 状态（上游 state、工具列表、已注册代理数）。调用中出现过的显式 `projectPath` 会登记到 GUI 项目候选（来源「MCP 调用」）；`onProjectPath` 只登记，不参与路由。
- **第一阶段边界**：默认模式仍是 `per-agent`；bridge 是显式 opt-in。尚未包含：未索引 Git 工作树的自动 `init --yes --local-only`、版本/索引格式过期时的自动全量重建、每个 checkout 的 Git HEAD watcher、DSH worktree 清理触发点，以及上游 MCP server instructions 的 root 复刻（当前只保证工具定义与参数约束）。bridge 启动失败不会自动重试；卡片会显示失败原因，切回 managed 再切回 bridge 可重试。旧三种模式与相关 UI/配置仍保留，将在后续阶段移除。完整的状态、验证、后续阶段与迁移说明见下文「bridge 第一阶段续作上下文」。
- **依赖**：与其他 scoped 模式相同，需要宿主提供 `@deepseek-ai/dsh-mcp-client` 与 `@deepseek-ai/dsh-scope`；不依赖 `agents` 事件面。`maxMcpProcesses` 不作用于 bridge（它始终只维护一个上游）。

## bridge 第一阶段续作上下文（2026-12-20）

> 给下一位接手者：以下记录截至 2026-12-20 的进展、决策、验证与后续阶段；没有另立正式阶段文档，以此节为准。本次提交只在本地 `feat/mcp-bridge` 分支上，尚未 push。

**分支与状态**

- 分支 `feat/mcp-bridge`，从 `feat/per-workspace-mcp` 的 `a203aab` 切出；`main` 在 `eccc499`；旧分支保留。截至本节的提交见 `git log -1`。
- 默认模式仍是 `per-agent`；bridge 是显式 opt-in。本阶段没有改用户的 DSH profile、没有自动启用 bridge；旧 `managed` / `per-agent` / `per-workspace` 的代码路径、UI 与配置都保留。
- 会话运行时：DSH 0.3.0-rc.4，codegraph CLI 1.6.7。`package.json` 的开发依赖里 `@deepseek-ai/dsh-mcp-client` 仍是 `^0.1.7-rc.2`；要跑真实宿主，先用 `scripts/link-dsh-runtime.mjs` 指向宿主中的 0.3.x 运行时，单测不能替代真机验证。

**实现地图**

- `src/bridge.ts`：桥接核心。单上游挂在私有 scope，创建中性临时 cwd（检查自己与所有祖先没有 `.codegraph/codegraph.db`），环境带 `CODEGRAPH_NO_DAEMON=1`；把私有 scope 中带 `projectPath` 的 `mcp__codegraph__*` 工具复制成宿主 root 代理，把 `projectPath` 改为 required 并改写说明；执行前再次校验非空绝对路径。`start` / `stop` / `restart` / `runMaintenance` 串行；root 工具只在 `start` / `stop` 时注册 / 注销，上游重启与维护不注销。
- `src/index.ts`：接入。`applyScopeMode` 进入 bridge 时回收 per-agent / per-workspace 挂载、挂起全局托管行并启动 bridge，离开时停止；`agent/created` 与 idle reattach 跳过 bridge；bridge 生效时禁用按需原生 `codegraph_explore` 和旧 `autoReindex`；手动全量 `/index` 与 `/uninit` 包在 `withBridgeMaintenance` 里；`/default-path`、`/settings` 与 `/status` 输出 bridge 状态；unload / cleanup effect 停止 bridge；合法调用中的 `projectPath` 登记到 GUI 项目候选。
- `src/scope.ts`：`McpScopeMode`、`MCP_SCOPE_MODES`、`normalizeMcpScope` 新增 `'bridge'`；`resolveScopeMode` 对 bridge 不要求 agent 事件面，但仍受 MCP 总开关与区块外手工行约束。`DEFAULT_MCP_SCOPE` 仍是 `'per-agent'`。
- `client-src/index.js` → `client.js`：设置卡片与项目汇总的 bridge 开关、生效 / 回退文案；bridge 下隐藏汇总里的 `maxMcpProcesses` / idle 回收控件。改 `client-src` 后必须重新构建。
- 回归：`test/bridge.test.ts`（13 个假 host 契约测试）、`test/bridge-status.test.ts`（4 个状态文案测试）、`test/agent-scope.test.ts`（模式解析新增项）。全部用假 host，不启动真实 DSH。
- `lib/` 与 `client.js` 是入库的构建产物。改 TS / `client-src` 后运行 `pnpm --filter @hyzyn/dsh-codegraph build`，并把产物一起提交；README 双语标题层级有 `scripts/check-readme-structure.mjs` 检查，新增标题要两边同步。

**必须保持的契约**

- 单一上游、中性 cwd、无默认项目；不读取会话 cwd、不自动注入或猜 `projectPath`。缺失 / 空串 / 相对路径在进入上游前报错；允许跨仓库的绝对路径。
- root 代理工具在 `start` 时注册、`stop` 时注销；重启和维护只替换内部连接，不注销 root 工具。维护期间到达的调用在 gate 里排队。维护先暂停并等待在途调用，再销毁上游、执行 CLI、重开上游，最后放行排队调用。
- 进入 bridge 会挂起全局托管行并回收旧 scoped 挂载；离开 bridge 会停止上游、注销 root 代理工具。当前上游（1.6.7，无默认项目）只列出 `codegraph_explore`，`required` 含 `projectPath`；桥接层过滤掉不带 `projectPath` 的工具。
- `start` 在注册 root 代理前，如果 root 里还有同名 `mcp__codegraph__*` 工具，最多等 3000ms 让其消失（通常是从 managed 切过来时旧托管行尚未卸载）；`BridgeDeps.conflictWaitMs` 只是测试注入点。该检测使用 `tools.getAll(undefined)`，依赖 DSH 0.3.0 接口与单测假设，尚未真宿主验证。
- `maxMcpProcesses` 不作用于 bridge（始终只有一条上游）。bridge 启动失败只记录日志并进入 `failed`，不会自动重试；切回 managed 再切回 bridge，或重载插件，才会重试。
- bridge 生效时 `sync` 仍直接执行（上游持锁时也可用）；全量 `index` 与 `uninit` 才走维护窗口。`init` 未包进维护窗口。

**已验证（2026-12-20）**

- `pnpm --filter @hyzyn/dsh-codegraph build` 通过；`pnpm -r typecheck`（含 client lint）通过。
- 从仓库根运行 `npx vitest run packages/codegraph/test --reporter=dot`：28 个文件、536 个测试全部通过。注意单测要从仓库根跑；在 `packages/codegraph` 里运行会找不到测试文件。
- `node scripts/check-i18n.mjs`、`check-readme-facts.mjs`、`check-readme-structure.mjs`、`check-doc-links.mjs` 通过。
- 真实 CLI 探测（codegraph 1.6.7、无默认项目、`CODEGRAPH_NO_DAEMON=1`）：上游 `tools/list` 只有 `codegraph_explore`，`required` 为 `["query","projectPath"]`，server instructions 长度 1147；说明桥接层只复制工具定义，不能算完整复制了上下文。
- 读上游源码确认 `CODEGRAPH_NO_DAEMON` 的 direct 模式仍启用文件 watcher；没有做真实分支切换验证。

**未验证与已知缺口（下一位先看这里）**

- **没有真实 DSH 宿主的 bridge 端到端结果**：root 工具是否真对所有会话可见、真实上游自动重连后 proxy 是否仍工作、`managed ↔ bridge` 切换时序、卸载后子进程是否收净，都还没测。现有 `scripts/verify-codegraph-*.mjs` 是旧模式的 harness，bridge 版尚未编写。
- 上游 MCP server instructions 尚未复制到 host root；目前只改工具 schema 与工具描述（`projectPath` 必填）。
- 此前实测：上游持有项目 writer lock 时 `codegraph index` 会因 writer lock 失败，`codegraph sync` 可以成功。后续自动化必须以这个实测为准，并继续复用维护窗口。
- 没有自动 `init --yes --local-only`、版本 / 索引格式过期时的自动全量重建、每个 checkout 的 Git HEAD watcher，也没有 DSH worktree 清理触发点。未索引的显式 `projectPath` 目前不会自动建索引，需要先用卡片或 CLI `init` / `index`。
- 阶段 2 开工前需要先定：自动 init 只对 Git 项目 / worktree，还是对任意显式目录也做（当前建议 Git-only，非 Git 目录先要求确认）。另外，此前调研到上游 codegraph 在 worktree 边界上有已知问题（issue #1236 / #3243 / #3561 / #3662；其找根逻辑不识别 worktree 边界），阶段 3 需要复验。
- `init` 没有走 bridge 维护窗口；如果上游已在某项目上持有 writer lock，`init` 的并发安全性要在阶段 2 重新确认。

**后续阶段（2026-12-20 讨论版本，尚未实现）**

1. **阶段 1.5（进入阶段 2 前的门）**：补真实 DSH 宿主 smoke（临时 profile 下 root 工具可见、真实自动重连、从现有模式切到 bridge 再切回、卸载后无孤儿进程）；补 server instructions 复制；决定并实现启动失败的有界重试；确认 3 秒同名冲突检测在真宿主中的行为。
2. **阶段 2（索引自动化）**：显式 `projectPath` 指向未索引 Git 项目 / worktree 时自动 `init --yes --local-only`；版本 / 索引格式 / 提取器过期时自动全量 `index`；自动维护与手动维护共用串行窗口；补失败提示与重复 init / rebuild 的防抖；分支切换后的增量 sync 继续交给上游 watcher。验收：新 clone / worktree 首次合法调用可用；切换分支后索引最新；维护时模型看不到工具消失，也不出现 writer lock 报错。
3. **阶段 3（checkout / worktree 生命周期）**：按 checkout 的 Git HEAD watcher；接入 DSH worktree 清理 / 会话释放，删除 worktree 时回收 `.codegraph` 与对应连接资源；处理多 worktree 的索引解析与隔离。
4. **阶段 4（收口）**：bridge 变为默认；迁移现有模式设置；删除 `managed` / `per-agent` / `per-workspace` 的代码路径、UI、配置，以及共享连接、`maxMcpProcesses`、idle recycle 等遗留机制；清理本文档中为兼容保留的说明。

**迁移到新目录 / 开新会话**

- 本次提交只在本地，尚未 push 到 origin；不要只从 origin clone，否则拿不到 `feat/mcp-bridge` 上的提交。请复制或移动**整个仓库根目录**（含 `.git`，以及 `packages/codegraph`、`packages/kit`、`scripts`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`），不要只拿 `packages/codegraph`。
- 新目录里先确认 `git branch --show-current` 为 `feat/mcp-bridge`、`git status` 干净；再 `pnpm install`（若 `node_modules` 不能随迁移复用），然后重跑上面的构建 / 类型检查 / 测试命令。
- 新会话继续开发时，不要改用户的 DSH profile 或自动把默认切到 bridge；真实宿主测试使用隔离的 DSH home / 临时 profile，并继续保留旧模式和默认值，直到阶段 4。

## CLI 面

卡片覆盖 `status` / `query` / `callers` / `callees` / `impact` / `node` / `sync` / `index` / `init`，并补齐：

- **`explore`**（与 MCP 的 `codegraph_explore` 同输出）、**`context`**（为一个**任务**组装上下文，与 explore 面向「区域」相对）、**`files`**（索引里的文件结构：语言 / 符号数 / 大小）。explore / context 的上限旋钮（`--max-files` / `--max-nodes`）在卡片与汇总面板上都能直接调，留空 = 用 CLI 默认。
- **`uninit`**：删除 `.codegraph/`（与 `init` 反向，本卡片第二个破坏性动作，两步确认）。**必须带 `-f`**：不带时 CLI 问 `Continue? (y/N)`，而运行器没有 TTY、读到 EOF 就中止且不删除。
- **`telemetry`**：只读转达上游匿名用量统计状态；**刻意不给开关**（那是用户的全局偏好，由 CLI 自己的 `telemetry on|off` 管）。
- **查询参数面板**：`query -k/--kind`（类型过滤）、`callers|callees -l/--limit`（CLI 默认 20，会截断大符号）。

`kind` 用**自由文本**而不是下拉枚举：上游加新 kind 时插件不必跟着改，填错 CLI 自己回空结果。

## 项目列表（一键切换）

一台 codegraph MCP 服务器同一时刻只挂一个项目，所以「换项目」是高频动作：`GET /projects` + 卡片上一排胶囊按钮解决它。
候选**只用界内的数据源**：宿主 `sessions.list()` 的活跃会话 `header.cwd` + 插件观察到的路径（`/follow` 上报、查过 `/status` 的目录、当前默认项目）；**刻意不读 `~/.dsh/sessions/`**（那是 DSH 的内部存储格式，改格式即静默失效）。每个候选现算 `locateIndex`：只有**真索引**才可切换，未索引的列出但**禁用**；按「最近见过」排序、容量 50 条，切换复用「设为默认项目」链路（持久化 `defaultPath` → 关闭跟随 → 热切换 MCP）。

## API

| 路由 | 方法 | 说明 |
| --- | --- | --- |
| `/api/dsh-codegraph/status?path=` | GET | 索引状态（JSON） |
| `/api/dsh-codegraph/query?q=&path=&limit=` | GET | 搜索符号 |
| `/api/dsh-codegraph/callers?symbol=&path=` | GET | 查调用者 |
| `/api/dsh-codegraph/callees?symbol=&path=` | GET | 查被调用者 |
| `/api/dsh-codegraph/impact?symbol=&path=&depth=` | GET | 查影响面 |
| `/api/dsh-codegraph/node?name=&path=` | GET | 查符号/文件详情 |
| `/api/dsh-codegraph/sync` | POST | 增量同步 `{ path }` |
| `/api/dsh-codegraph/index` | POST | 全量重建 `{ path }`（要求项目**已经初始化过**，见下） |
| `/api/dsh-codegraph/init` | POST | 在**未初始化**的目录跑一次 `codegraph init`（建 `.codegraph/` + 首次索引），成功后重算 MCP 托管行；已索引目录回 409 |
| `/api/dsh-codegraph/default-path` | GET | 绑定路径 `defaultPath` + 生效路径 `effectivePath` + `sessionPath` + `followSession` + 提示词开关 + `cliAvailable` / `cliProbeError` / `cliProbeAt` + MCP 托管状态 `mcp` + **`mcpTools`**（`{ tools, reason, nextStep? }`：这个会话到底有没有 `mcp__codegraph__*`——托管行在 ≠ 工具在，空占位 `- insert: []` 时给原因与下一步）（`indexState` 针对**生效路径**） |
| `/api/dsh-codegraph/follow` | POST | 上报活动会话目录 `{ path }`（空 = 无活动会话）；宿主据此对齐托管行 cwd，非索引目录自动回落 |
| `/api/dsh-codegraph/settings` | POST | 写开关 `{ announceToAgent?, usageGuidance?, mcpIntegration?, followSession? }`（布尔）与 `{ mcpScope? }`（`'managed'` / `'per-agent'` / `'per-workspace'` / `'bridge'`，非法值 400），即时生效 |
| `/api/dsh-codegraph/default-path` | POST | 设为默认项目 `{ path }`（需 `.codegraph/` 里有索引库），同步热切换 MCP |
| `/api/dsh-codegraph/reprobe` | POST | 重跑一次 `<command> --version` 探测，回 `{ cliAvailable, cliProbeError, cliProbeAt }` 并同步 systemPrompt 门禁 |
| `/api/dsh-codegraph/files` | GET | 文件结构 `{ path, files, raw }`（`codegraph files --json`）；旋钮 `filter` / `pattern` / `maxDepth` |
| `/api/dsh-codegraph/explore` | GET | 探索 `{ path, query, output }`（`codegraph explore`，与 MCP 的 `codegraph_explore` 同输出，markdown）；旋钮 `maxFiles` |
| `/api/dsh-codegraph/context` | GET | 任务上下文 `{ path, task, output }`（`codegraph context`，markdown）；旋钮 `maxNodes` |
| `/api/dsh-codegraph/uninit` | POST | **删除 `.codegraph/`** `{ path }`（`codegraph uninit -f`）；未索引目录回 409；撤销的是索引所在的**根** |
| `/api/dsh-codegraph/telemetry` | GET | 只读转达上游匿名用量统计状态 `{ enabled, output }` |
| `/api/dsh-codegraph/projects` | GET | 已见项目列表 `{ projects, indexedCount, effectivePath }`——候选来自活跃会话与插件观察到的 cwd（`/follow` 上报、查过 status 的路径、默认项目），每条现算索引态；monorepo 子目录归并到索引根 |
| `/api/dsh-codegraph/agents` | GET | scoped MCP 挂载台账 `{ mode, requested, effective, reason, fallback, mounted, live, connections, agents }`——每个 agent 挂没挂上、挂在哪个索引根、没挂的原因，以及实际活跃连接数（只读） |
| `/api/dsh-codegraph/unlock` | POST | 清挡住索引的陈旧锁 `{ path }`（`codegraph unlock`，幂等：没锁时 exit 0） |
| `/api/dsh-codegraph/cancel` | POST | 取消进行中的 CLI 调用 `{ path? }`（合法 JSON body：`{}` = 全部；畸形 body 回 400，不会升级成「取消全部」）；关标签页的断连也会自动中止对应调用 |
| `/api/dsh-codegraph/diagnose` | GET | 收集诊断包 `{ path?, report }`：`report` 是一段纯文本，含版本/平台、CLI 探测实测原文、索引状态、托管行与**脱敏后**的补丁区块原文、`~/.codegraph` 的 daemon 登记与日志尾、最近一次 CLI 失败、以及采纳率 |
| `/api/dsh-codegraph/metrics` | GET | 采纳率 `{ path? }`：不带 `path` 回全部项目 `{ summaries, since }`；带 `path` 回该项目 `{ project, summary, text, since }` |

`mcp` 是**盘上快照**（不推测下次写入）：`mode` / `cwd` / `disabled` / `indexed` / `cwdExists` + `note`。托管行为空的两种已知空态由 `note` 自证——空占位 `- insert: []` 且默认项目未索引时是「没有已索引的默认项目…设为默认项目后会自动写入」，scoped / bridge 模式生效时是「托管行已挂起（工具按 agent / 工作区 / 单例桥接提供）」；真有行在托管时不写 `note`（卡片上 cwd / disabled 已经说清状态，不让它每刷一次重复一遍）。

所有路由的准入 = 本机回环围栏 ∪ 非本机宿主会话（反代 / `--trusted-host` 凭 DSH 会话放行：未登录 401、外部 Host 403）；旧宿主没有 `connection` 服务时退回 loopback-only。`reprobe` 只认 POST：它会真的起一个子进程，不该由 GET 顺带触发。`diagnose` 只认 GET（只读），但它可能补跑一次探测，所以不会在写路径上被顺手调用。

诊断包的脱敏口径（`diagnose`）：`~/.dsh/cordis.patch.yml` 是所有 MCP 服务器共用的文件，别家的行里可能有 `headers` / `env` 这类凭据，所以**只摘 codegraph 相关的两个区块**（本插件区块 + dsh-mcp 卡片区块），并按**键名**处理——`id` / `name` / `serverName` / `transport` / `command` / `args` / `cwd` / `disabled` 留值（这些正是排查要看的东西），其余键一律 `<redacted>`，且 `headers:` / `env:` 这类敏感键会污染整棵子树（连 `authorization:` 的值一起抹掉，但键名保留）。新增字段默认脱敏（fail-closed）。

## 采纳率仪表

卡片上那行「采纳率」回答的是**配置之外**的问题：配好了之后，模型到底买不买账。

- **数据来源**：宿主既有的 `session/event` 事件流（只数 `tool/call`，与 `dsh-agent-instructions` / `dsh-acp` 同一个公开订阅面）。不数 `tool/result`——采纳率问的是「模型想不想用」，失败了也是想用（那是另一个问题，由诊断包回答）。
- **分子/分母（窄口径是主口径）**：命中 `mcp__codegraph__*`；**窄口径**分母是「发现类」调用（`grep` / `glob` / `search` / `find` / `list_dir`），**宽口径**还含 `read` / `view` / `open`。两个都报：`read` 多半是「打开已知道要改的文件」，而 codegraph 替代的是「找东西」——把 `read` 算进主口径会把数字永久压在个位数。
- **`bash` / 媒体 / 网络类不计入分母**：跑测试、装依赖、git 与代码探索无关；`read_image` / `read_pdf` / `web_search` 同理。**实测数字、两个口径的取舍与对路线图的影响见 [docs/adoption-audit.md](./docs/adoption-audit.md)**。
- **分母为 0 显示「还没有探索类调用」而不是 0%**（「一次都没探索」与「探索了但全用 grep」是两回事）；**项目键 = 索引根**（`resolveIndexedRoot`，与托管行 cwd、注入门禁同一口径），所以同一仓库的多个会话归并成一条。未索引项目也会记，但文案标明「这个数字不代表提示词效果」，`/metrics` 另给 `grouped.indexed` / `grouped.unindexed` 合计。
- **只在内存里，宿主重启即归零**，`since` 如实给出起点（观测值，不是审计日志；落盘会把工具名与项目路径长期留在磁盘上）。同一份数据也进诊断包（`/diagnose`）：报告「codegraph 好像没效果」时，第一个要分清的就是「模型根本没用」还是「用了但结果不对」。

请求语义（v0.4.2 起）：

- **POST 路由对畸形 / 超限 / 非对象的 body 一律 400**——不会把「请求体没读出来」当成「没指定路径」而在默认项目上执行写操作。`/cancel` 也在这道门禁内：`{}`（合法 JSON、未指定 path）才是「取消全部」，畸形 body 不会顺带把别的项目正在跑的索引杀掉。
- **路径必须真实存在且是目录**：`status` / `query` / `callers` / `callees` / `impact` / `node` 对不存在的路径回 400（CLI 对不存在的路径会 exit 0 + 空结果，静默得像「没有匹配」）；`--limit` / `--depth` 只收正整数（`limit` 上限 10000，`depth` 的上限由 CLI 自己钳到 10）。
- **祖先口径**：`/default-path` 的 POST 在 monorepo 子目录上会绑定**索引所在的仓库根**；对子目录调 `/init` 回 409（祖先已有索引，避免建出嵌套索引）；`/follow` 拒绝不存在目录的路径上报。

## 兼容性（DSH / codegraph CLI）

- **DSH**：支持二十二档——`0.1.7-rc.2`、`0.2.0-rc.1`、`0.2.0-rc.2`、`0.2.1-alpha.1`、`0.2.1-alpha.2`、`0.2.1-alpha.5`、`0.2.1-rc.1`、`0.2.1-rc.2`、`0.2.1-rc.3`、`0.2.1-rc.4`、`0.2.1-rc.5`、`0.2.2-alpha.3`、`0.2.2-rc.1`、`0.2.2-rc.2`、`0.2.2-rc.3`、`0.2.2-rc.4`、`0.2.2-rc.5`、`0.3.0-alpha.1`、`0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.3`、`0.3.0-rc.4`。其中 **`0.2.1-alpha.5` 与 `0.2.2-alpha.3` 是仅有的两档「带着真实宿主行为变化、且落在本仓使用面上」**（前者：判定器字段名、`engines.dsh` 的读法、凭据层级、macOS picker 四处；后者：**移除一个主题令牌**，三处侧栏 hover 已随档适配），`0.2.0-rc.1` 则是唯一需要补**范围边界**的那档；其余各档要么零差异、要么只是范围覆盖问题（`0.2.2-rc.5` 是最新一档：17963 个文件逐字节/归一化比对后，本仓 import 的宿主包 `lib/`、`dsh` CLI 的 `lib/`、槽目录、官方 bundle 清单与主题令牌 450 条全部相同；真实改动集中在**网页搜索的 provider 选择**（`dsh-web` 的 `WebSearchRequest` 多一个可选 `llmProvider`），而本仓对 `ctx.web` / `searchProvider` 全仓零引用，同样属**引用面零差异**；`0.2.2-rc.4` 则是本仓 import 的宿主包 `lib/` 逐字节相同、主题令牌 450 → 450 无需重建，唯一真实改动（`dsh-llm` 新增 `CONTENT_REFUSED` 错误码）落在本仓零导入的包上，也是**引用面零差异**；`0.2.2-rc.3` 则是本仓 import 的宿主包 `lib/` 逐字节相同、主题令牌 450 → 450 无需重建、新增的两条客户端槽本仓零注册，同样**零差异**；`0.2.2-rc.2` 则是宿主 API 面零改动但主题令牌 +36 的那档；`0.2.2-rc.1` 是逐文件比对的零差异）。
  - **逐档证据不在这里**：每档的验证方式、实测记录、API 面比对与「未跑」清单在 [ROADMAP § 已完成](./ROADMAP.md#已完成042-之后的工作树) 的「host cohort 逐档实测证据」——README 只留声明；同一事实两处全文是债（[docs/conventions.md](../../docs/conventions.md#文档分层)）。
  - **`0.1.6-alpha.2` / `0.1.5-rc.2` / `0.1.0-rc.7`（历史基线，已不支持）**：那些档位的 `settings` 服务还是旧的 `register(ns, schema)` API，0.1.7 线已换成 `SettingsForms`；本包 `peerDependencies` 下限 `^0.1.7-rc.2` 也会让新宿主拒绝加载到旧宿主上。旧档位的证据保留在 git 历史里，仅作参考。
  - `package.json` 声明 `peerDependencies: { "@deepseek-ai/dsh": "^0.1.7-rc.2 || ^0.2.0-rc.1 || ^0.2.0-rc.2 || ^0.2.1-alpha.1 || ^0.2.1-alpha.2 || ^0.2.1-alpha.5 || ^0.2.1-rc.1 || ^0.2.1-rc.2 || ^0.2.1-rc.3 || ^0.2.1-rc.4 || ^0.2.1-rc.5 || ^0.2.2-alpha.3 || ^0.2.2-rc.1 || ^0.2.2-rc.2 || ^0.2.2-rc.3 || ^0.2.2-rc.4 || ^0.2.2-rc.5 || ^0.3.0-alpha.1 || ^0.3.0-rc.1 || ^0.3.0-rc.2 || ^0.3.0-rc.3 || ^0.3.0-rc.4" }`（`peerDependenciesMeta` 标 `optional`，只压 pnpm 的 unmet-peer 噪音）。DSH 0.1.7-rc.1 起**安装前**与**启动时**都据此判定：不兼容时安装抛 `incompatible-version`、启动时该行整行 `disabled`（bundle 则整包 skip）。同时保留 `dsh.engines.dsh: ">=0.1.7-rc.2"` 作为**市场展示位**（宿主不读它；市场解析器只认单段，所以写最低档），peer 覆盖的最低档由 `scripts/check-dsh-peers.mjs` 校验一致。
  - **为什么用 peer 而不是 `engines.dsh`**：`dsh-app-boot` 只遍历 `peerDependencies` 里名为 `@deepseek-ai/dsh` 或以 `@deepseek-ai/dsh-` 开头的项，用 `semver.satisfies(runtime, range, { includePrerelease: true })` 判定。`engines.dsh` 仍然声明——宿主不读它，但插件市场 / 社区条目按它展示兼容性（解析器只认 `>=X.Y.Z[-预发布]`，写 `||` 会被判「无法验证」而 fail-closed），且与 peer 覆盖的最低档一致。
  - **为什么范围是多段**：预发布参与匹配，`^0.1.7-rc.2` = `>=0.1.7-rc.2 <0.2.0-0`——单段会把整条 0.2 线判死；后续段把适配过的档位逐档显式写出（本仓规则是「适配到哪一档就把哪一档写进范围，并留下实测证据」，`RELEASING.md` 的加档规则据此写明「零差异不是显式化的定义、只是常态」）。第十二段 `^0.2.2-alpha.3` 已被 `^0.2.1-rc.5` 覆盖（显式声明），但**不是零差异**——0.2.2 线首档新增 25 个宿主包、依赖集合 86 → 90，并移除了 `--dsw-specific-sidebar-nav-item-hover`（rss / search 的侧栏 hover 底色在 alpha.3 上会整条失效，三处已改用宿主侧栏自己用的 `--dsw-alias-interactive-bg-hover`；主题令牌快照 403 → 414）。命中任一段即放行，二十二档的 API 面都已逐文件比对。第十八段 `^0.3.0-alpha.1` 是**修边界**（`^0.2.2-rc.5` 展开为 `>=0.2.2-rc.5 <0.3.0-0`，不含它），而且**是一次真换档**：宿主 `dsh-tools` 把 `schemas()` 整个删掉、换成 `getAll()`，本仓 4 处消费已收敛到 `@hyzyn/dsh-kit` 的 `tools-compat` 双名回退（否则只读档工具裁剪 / MCP 按需加载 / 全局搜索的 MCP 通道会**静默失效**，单测还照样全绿）；执行器同时拆成 root registry（`dsh-tool-executor-native` → `dsh-tool-registry-native`）；主题令牌 450 → 453（+3 / 0 删除）、客户端槽 116 → 149（+35 / −2 / 0 改名，本仓注册的 6 条全部存活）；宿主自带的 Node 下限抬到 `^24.22.3 || >=26.13.1`（本仓开发下限仍是 22.19）。逐条证据见 `scripts/check-dsh-peers.mjs` 头部的第十八档条目与 ROADMAP 的同档条目。第十九段 `^0.3.0-rc.1` 是同一 0.3.0 线内的**显式声明、引用面零差异**档：alpha.1 → rc.1 逐文件比对后包集合一致、本仓 import 的宿主包 `lib/` 全部逐字节相同，唯一真实变化是客户端槽 149 → 150（新增 `conversation.session.panel.activity.item.actions`，本仓零注册）与官方 bundle 清单里 `dsh-cua-bundle` 的位置；主题令牌仍是 453，快照只换了版本元数据；第二十段 `^0.3.0-rc.2` 是同一 0.3.0 线内的**显式声明、引用面零差异**档：rc.1 → rc.2 逐文件比对后宿主包集合只少了随 CUA 内置化退休的 `dsh-cua-bundle`，本仓 import 的宿主运行代码 `lib/` 全部逐字节相同（`dsh-tools` / `dsh-session-projection` / `dsh-client-modules` / `dsh-base` 只改文档链接注释，`dsh-app-boot` 仅新增 CUA bundle 迁移且判定器逐字节相同，`dsh-client-ui-theme` 逐字节相同），客户端槽 150 → 151（新增 `plugins.item.control`，本仓注册的 6 条全存活），主题令牌仍是 453，CUA 内置化本仓零引用。第二十一段 `^0.3.0-rc.3` 是同一 0.3.0 线内的**显式声明、引用面零差异**档：rc.2 → rc.3 逐文件比对后宿主包集合一致（389 → 389）、`dsh` 依赖集合 98 → 98、`engines.node` 不变，`cordis` / `cordis-plugin-loader` / `schemastery` / `cosmokit` 等运行时依赖只抬补丁位且代码逐字节相同；本仓 import 的宿主包 `lib/`（含判定器 `dsh-app-boot`、`dsh-tools`、`dsh-mcp-client`、`dsh-user-approval`、`dsh-client-ui-theme`）全部逐字节相同，主题令牌仍 453；客户端槽 151 → 152（仅新增 `app-cast.overlay`，0 删除 / 0 改名，本仓注册的 6 条宿主槽全存活）。真实变化是 CUA（`ui-cua` 在 macOS / Windows 默认开启、内置 `computer-use` 技能默认提供、`app-cast` 覆盖层）、用户提问 / 审批倒计时（`dsh-user-questions` 新增 `watchTimeout` / `holdTimeout`、`autoReject`）与聊天预设（`dsh-tool-registry-native` 新增可选 `allow`、`dsh-working-directory-context` 新增 `required`，chat 预设只保留 `web_search` / `web_fetch` 并省略工作目录提示），本仓对这些接口与预设零引用。`0.3.0-rc.4` 同样是**显式声明、引用面零差异**档——rc.3 → rc.4 逐文件比对：389 个宿主包集合一致、`dsh` 依赖集合 98 → 98、`engines.node` 不变；378 个 `dsh-*` 宿主包统一从 `0.3.0-rc.3` 升到 `0.3.0-rc.4`，`cordis` / `cordis-plugin-loader` / `cordis-plugin-include` / `cordis-plugin-timer` / `schemastery` / `cosmokit` 保持原位，`cordis-plugin-group` 仅 npm 树（1.2.1）与 pnpm 树（1.2.0）解析差异、源码逐字节相同；本仓 import 的宿主包 `lib/`（含判定器 `dsh-app-boot`、`dsh-tools`、`dsh-mcp-client`、`dsh-user-approval`、`dsh-client-ui-theme`）全部逐字节相同，主题令牌仍 453；客户端槽声明无增删（165 → 165，本仓注册的 6 条宿主槽全存活）。真实 `lib/` 差异仅落在 2 个本仓引用面之外的包：`dsh-tool-bash` 把内置 `bash` 工具 `description` 从执行 / 回放 schema 的必填位移到模型参数包装层（执行与 `presentBashCall` 容忍省略），`dsh-client-ui-tool` 的 `terminal-card-model` 配合按 `meta.cwd` 识别无 description 的一次性 bash；本仓不注册 `bash` 工具、不 import `dsh-client-ui-tool`、不消费 `presentCall` / 工具参数 `required`，零引用，无需改插件代码。要临时放行别的组合，把豁免写进 profile 自己的 `compatibility.json`（`dsh plugin --profile <p> allow-version <pkg@ver> --dsh-version <ver> --accept-risk`），而不是随手往范围里加段——每加一段都必须是实测过、且 API 面比对过的 cohort。第十三段 `^0.2.2-rc.1` 是**零差异的显式声明**：宿主包集合与依赖集合（90 → 90）都不变，本仓 import 的 26 个宿主包、`dsh` CLI 的 `lib/`、槽目录全部逐字节相同，`lib/` 有差异的 4 个客户端包里只有版本串（`cordis` 4.0.6-alpha.2 → 4.1.0、`schemastery` 3.18.6-alpha.2 → 3.19.0 这类预发布转正的包 `lib/` 也逐字节相同）。第十四段 `^0.2.2-rc.2` 同样是**显式声明**（`>=0.2.2-rc.1 <0.3.0-0` 本来就含它），但它**不是零差异**：宿主 API 面确实一处未改——判定器 `plugin-compatibility.ts`、`defineTool`（`core/tools/src/schema.ts`）、`dsh-host-webserver` 的 `src/` 在两档之间 **diff 为空**，工具错误分类只是**纯增量**（新增 `ToolContextUnavailableError` 与审批拒绝的 `ApprovalError` 三元码，`errorInfo()` 的判据一字未动，`throw new Error` 的旧写法照旧被接受）；真正变的是**主题令牌表 414 → 450（+36 / 0 删除 / 0 改名）**，本仓在用的 45 个 `--dsw-*` 全部存活，快照已用 `0.2.2-rc.2` 宿主重新生成。另有一条**行为变化要记着**：`0.2.2-rc.2` 起插件客户端 bundle 加载失败**不再中止宿主启动**（`boot-client.ts` 的 `requiredClientEntryNames` 白名单只含内置包，插件侧降级为一次 `console.warn`），所以「页面能打开」不再能证明插件加载了——验收要看控制台与 `error` / `entryId`。第十五段 `^0.2.2-rc.3` 是**零差异的显式声明**（`>=0.2.2-rc.2 <0.3.0-0` 本来就含它，预发布之间不比大小）：逐文件比对 rc.2（桌面版 `app.asar` 里的 dsh 载荷）与本机 rc.3，**本仓 import 的宿主包 `lib/` 全部逐字节相同**（`cordis` / `dsh-app-boot` 判定器 / `dsh-tools` / `dsh-host-webserver` / `dsh-mcp-client` / `dsh-subprocess` / `dsh-subprocess-local` / `dsh-settings` / `dsh-storage` / `schemastery`）；真正有改动的只有 8 个包的 `src/`，且一处都不落在本仓引用面内——`dsh-client-ui-sidebar` / `-workspace` 的槽面**只增**（新增 `sidebar.session.action`（`hoc`）与 `workspace.picker` Factory + `workspace.picker.directoryFlow`，本仓只注册 `settings.kit.item` / `settings.plugin.item` / `sidebar.right.pane.tab` 三条，两档逐字节相同）、`dsh-client-ui-directory-picker-browse` / `-native` 把选择器补进第三个 directoryFlow 洞、`dsh-cordis-client-runner` 的槽目录同步新增两条（仍 0 删 0 改名）、`dsh-official-bundles` 新增官方 bundle `@deepseek-ai/dsh-deepseek-chat-import`、`dsh-session-log-export` 让不可读附件不再整体失败、`dsh-tool-cordis` 的 API 目录补文档；其余约 36 个 `client-ui-*` 的 `lib/client.js` 差异**只有 CSS Module 类名前缀**（构建期哈希换了种子，归一化后为空）。主题令牌 **450 → 450**，快照**不需要重建**（`--check` 逐字一致）。第十六段 `^0.2.2-rc.4` 是**引用面零差异的显式声明**（`>=0.2.2-rc.3 <0.3.0-0` 本来就含它，预发布之间不比大小）：逐文件比对 rc.3（桌面版 `app.asar` 载荷）与本机 rc.4，本仓 import 的宿主包 `lib/`、槽目录（`dsh-cordis-client-runner`）、`dsh-client-ui-slots` 与官方 bundle 清单全部逐字节相同；真实改动只有三处且都在引用面外——`dsh-llm` 错误码表新增 `CONTENT_REFUSED`（纯增量）与 `dsh-llm-deepseek` 的 `refusal(details)` 分支、`dsh-experimental-liveshare` 多注入一个 `workerNodeModeEnv`、`dsh-experimental-inspector` 的 DevTools 分块换版；其余差异归一化后只剩 CSS Module 类名前缀与 commit 串。主题令牌仍是 **450**。第十七段 `^0.2.2-rc.5` 同样是**引用面零差异的显式声明**（`>=0.2.2-rc.4 <0.3.0-0` 本来就含它，预发布之间不比大小）：两边都用 npm 装（rc.4 装到一次性临时目录、rc.5 取本机全局），各 339 个宿主包且集合完全一致，17963 个文件逐一比对（先归一化版本串、CSS Module 类名哈希与 `dsh-client-modules` 的 commit 串），有实质差异的只有 55 个文件、全在 6 个包的 web 搜索面上：`dsh-web` 的 `WebSearchRequest` 多一个可选 `llmProvider`（未显式配置搜索 provider 时按模型请求的路由选——DeepSeek 路由用旧版 Messages 搜索、其余用 Search API），`dsh-tool-web` / `dsh-web-search-deepseek` / `dsh-web-deepseek-api` / `dsh-client-ui-settings-web-search` 随之改文案与 `searchAutoHint`，`dsh-base/cordis.patch.yml` 删掉写死的 `searchProvider: deepseek-search-api`；`dsh-api-remotes/lib/client.js` 只差一处内嵌的 `sourceLocation` 行号（`152` → `174`），`dsh-tool-cordis` 的 API 目录差的是同一条 `WebSearchRequest` 声明。这些**一处都不在本仓引用面上**：`ctx.web` / `searchProvider` / `fetchProvider` / `dsh-web` 的搜索接缝全仓零引用。
- **codegraph CLI**：版本矩阵——`1.5.0`（macOS）与 `1.6.0`（Windows / macOS）实测过全链路；用到的子命令是 `status` / `query` / `callers` / `callees` / `impact` / `node` / `sync` / `index`，旗标逐个核对过。`codegraph serve --mcp` 仍可用（顶层 help 不列，`codegraph serve --help` 在），托管行无需改动。升级 CLI 后请重验：`-y` 这类旗标恰好是版本相关的（本插件刻意不带它，见下）。
- **浏览器半体的 URL 形态**：当前 DSH 走 client-modules 的 combo 路由，单包直链 `/plugins/@hyzyn/dsh-codegraph/client.js` 已不再直接可用；浏览器只用 boot graph（`window.__DSH_BOOT__`）下发的 `/plugins/??<id>/client.js&rev=…`，插件侧无需改动。
- **操作系统**：Windows / macOS / Linux 都按同一份代码走，CI 已是三平台矩阵（`pnpm -r build` + `typecheck` + `test`）。
  - **Windows**：CLI 走 `%COMSPEC% /d /s /c` + cmd 转义（npm / pnpm 全局安装只给 `.cmd` shim，`execFile` 直连会 `ENOENT`）；超时用 `taskkill /pid <pid> /T /F` **连 shim 里的孙进程一起收**（只杀 cmd.exe 的话大仓库 `index` 会继续跑完）；补丁文件重写沿用原文件行尾（CRLF 文件不会被写成混合行尾，重写也不改变行数）。
  - **`index` 不会替你初始化**：`codegraph index --help` 写着「same result as a fresh init」，但那说的是**全量重建的结果**等同于刚 init 完，不是「index 会初始化」。对没有 `.codegraph/` 的目录，`index` / `sync` 都会直接报 `CodeGraph not initialized in <path>` + `Run "codegraph init" first`。故卡片的「初始化索引」按钮走的是 `init`。
    - 参数固定为 `init -- <path>`：**不带 `-y`**（那是 CLI 1.6.0 才有的旗标，1.5.0 会 `error: unknown option '-y'`；不带也不会挂起，运行器无 TTY，两版实测都自己取默认值跑完）。**也不带 `-f`**（CLI 用它兜住「家目录 / 文件系统根」这类误伤，不该由插件替用户绕过）。这是本插件**唯一往用户项目里写东西**的动作：只在 `.codegraph/` 下建 `codegraph.db` 与一个自忽略的 `.gitignore`（内容 `*` + `!.gitignore`），**不碰任何源文件、也不改项目根的 `.gitignore`**；`uninit` 可整体撤销。卡片上是两步确认，且**绝不会自动触发**。
    - `init` / `index` 会触发 codegraph CLI 自己的匿名用量统计（`codegraph telemetry off` 或 `CODEGRAPH_TELEMETRY=0` 可关）。插件不改这个开关——那是用户的偏好。
  - **PATH**：探测与调用都用插件配置的 `command`（默认 `codegraph`，走 PATH）。从 Dock / 开始菜单这类不继承 shell 环境的入口启动宿主时，PATH 里可能没有 CLI——此时 usage 段不注入（公告段照常）、卡片点不出可用命令。**PATH 在宿主进程启动时读取**，所以两条修法：把 `command` 写成绝对路径（改 profile 补丁触发热重载并重新探测），或从新开的终端重启宿主；改完点卡片上的**重新探测**（`POST /reprobe`）即可就地确认，卡片会把探测失败的**实测原文**（`spawn codegraph ENOENT`、非零退出的 stderr、超时）显示出来，用来区分「没装 / 装错 / 命令不在 PATH」。
    - 中文（及其它非 UTF-8 代码页）Windows 上 stderr 按控制台代码页输出；插件用 `@hyzyn/dsh-kit` 的容错解码器（UTF-8 优先，遇非法字节整体回落代码页）解，卡片上的报错是中文原文而不是 `���`。
    - **MCP 行**：`dsh-mcp-client` 用官方 SDK 的 `StdioClientTransport`（SDK 依赖 `cross-spawn`），Windows 上 `.cmd` shim 由它自己解析，托管行无需平台分支。上游 CLI 本身三平台 × x64/arm64 官方支持（自带 Node 运行时）；本插件侧的索引判定只看 `.codegraph/` 下的 `*.db`，不写死库文件名。

## 开发

```bash
pnpm --filter @hyzyn/dsh-codegraph build
pnpm --filter @hyzyn/dsh-codegraph typecheck
pnpm test                                   # 仓库级 vitest（也可 vitest run packages/codegraph）
pnpm --filter @hyzyn/dsh-codegraph test     # 只跑本包（托管行决策矩阵 + CLI 旋钮 + 路由回归）
node packages/codegraph/scripts/preview-card.mjs        # 卡片预览 HTML → .preview/（--png 需普通终端）
node scripts/verify-codegraph-indexforce.mjs --profile test --port 3086    # 真机：indexForce 真的带 --force
node scripts/verify-codegraph-host-contract.mjs --profile test --port 3087 # 真机：宿主契约全绿（项数以输出为准）
#   旧宿主需加 --dsh-bin / --runtime-store；DSH 要写 ~/.dsh/profiles/…，沙箱只读时会被 EPERM 拦住
```

### per-agent 的三层验收

三层各测一件事，**缺一层就有一个真问题测不到**：

| 脚本 | 层次 | 测什么 |
| --- | --- | --- |
| `verify-codegraph-agent-scope.mjs` | 机制 | 最小 Cordis 根：scope 能挂 mcp-client、同名跨 scope 不冲突、全局层干净、释放只回收自己 |
| `verify-codegraph-host-contract.mjs` | 路由/开关 | 起真宿主：全部路由、`mcpScope` 切换、全局托管行挂起/恢复、真实补丁逐字节未变 |
| `verify-codegraph-per-workspace.mjs` | 共享挂载集成 | 真宿主 runtime + 真 agent 生命周期：同工作区的父/子 agent 共用一个 MCP 进程、不同工作区各自一个、工具定义与 server instructions 复制、引用计数回收 |
| `verify-codegraph-agent-integration.mjs` | **集成** | 挂**真插件**，用真 `AgentRegistry` 驱动一次真 `agent/created` → 断言工具落到**那个 agent**、无索引的 agent 不挂、`agent/disposed` 回收 |

第三层是补出来的：前两层全绿也**证明不了**「用户开会话时 MCP 真的挂上了」——机制脚本用假 agent，宿主脚本那个宿主里没有 agent 被创建。三个脚本都自造临时项目、自收子进程，并断言真实 `~/.dsh/cordis.patch.yml` 逐字节未变；后两个还给被测对象隔离 `DSH_HOME`（不隔离时插件当场去写用户真实配置，CG45）。

浏览器半体的源码在 `client-src/index.js`；`build` 经 `scripts/build-client.mjs` 产出包根的 `client.js`——删掉 index.js 对 `client-src/pure.js` 的 import、把 pure.js（纯逻辑，可在 vitest 里直接测，见 `test/client-pure.test.ts`）剥掉 `export` 后内联进 factory，产物仍是单文件无 import。CI 的 artifact-diff 以逐字节一致为闸，改源码后忘了重新 build 会直接红。

升级本机 DSH 之后，先重链再 typecheck——否则 `packages/*/node_modules/@deepseek-ai/*` 还是仓库
`.pnpm` 里那份旧副本，插件与宿主各持一份不同版本的库，兼容性问题会被掩盖：

```bash
node scripts/link-dsh-runtime.mjs     # 把 packages/* 的 @deepseek-ai/* 与 @hyzyn/dsh-kit 链到 dsh 运行时 / 本仓库 workspace
```

规划与缺陷记录（都不随包分发，只在仓库里，因此用绝对链接）：

- [DEFECTS.md](https://github.com/hyzyn/dsh-plugin-kit/blob/main/packages/codegraph/DEFECTS.md)：缺陷编号字典——`CG01`–`CG73` 的索引（症状 + 修复/设计意图）；逐条原文、验收记录与原始待办冻结在 git 历史里（见其 §4）。
- [ROADMAP.md](https://github.com/hyzyn/dsh-plugin-kit/blob/main/packages/codegraph/ROADMAP.md)：增强路线图——P0–P3 分档、代价、架构项（per-agent 挂载 / 采纳率仪表 / 诊断包）与开工顺序。
- [docs/p0-plan.md](https://github.com/hyzyn/dsh-plugin-kit/blob/main/packages/codegraph/docs/p0-plan.md)：per-agent scoped MCP 挂载的完整方案与实测（已完成项的设计文档，**移入包内 `docs/`**）。
- [docs/adoption-audit.md](https://github.com/hyzyn/dsh-plugin-kit/blob/main/packages/codegraph/docs/adoption-audit.md)：采纳率实测——从 177 个真实历史会话算出的数字、两个口径的取舍、以及对路线图的影响（**移入包内 `docs/`**）。

## 安装到 DSH

```bash
dsh plugin --profile web add link:$(pwd)
```

## 配置

设置面在宿主里的位置随 DSH 版本变，但**始终是同一份表单**——各代际的落点与四条注册契约的唯一归宿在
[conventions.md § 客户端设置面](../../docs/conventions.md#客户端设置面内联优先)。

```ts
export interface Config {
  /** 关闭整个插件。默认开。 */
  enabled?: boolean
  /** 是否向 agent 注入插件能力公告。默认开。 */
  announceToAgent?: boolean
  /** 是否向 systemPrompt 注入 CodeGraph 使用指引（CODEGRAPH_START 区块）。默认开。 */
  usageGuidance?: boolean
  /** codegraph CLI 命令，默认 `codegraph`。 */
  command?: string
  /** 默认项目路径，默认 `process.cwd()`。 */
  defaultPath?: string
  /** 是否托管 codegraph MCP 服务器行。默认开；关闭时撤销本插件写入的托管行。 */
  mcpIntegration?: boolean
  /** 托管行 cwd 是否跟随活动会话。默认开；「设为默认项目」会把它关掉。scoped 模式生效时本项无意义。 */
  followSession?: boolean
  /**
   * MCP 挂载模式，默认 `'per-agent'`。
   * - `'managed'`：一行托管 + 按会话热切换；那行建在根 scope 上，没有索引的会话也会继承它。
   * - `'per-agent'`：每个 agent 在自己的 scope 里挂一份 dsh-mcp-client，cwd = 它会话的索引根；
   *   **没有可用索引的会话不挂**（不回落）。
   * - `'per-workspace'`：同一个索引根下的所有会话与子代理共享一份 dsh-mcp-client，cwd = 该索引根；
   *   不同索引根各自连接，最后一个 agent 离开时释放。
   * - `'bridge'`：插件宿主进程内的单例桥接——唯一一条没有默认项目的上游 + 宿主 root 稳定
   *   代理工具；每次调用必须显式传绝对 projectPath，不按 agent / 工作区挂连接。
   * 前提不成立时退回 managed 并在卡片上说明原因（无 agent 事件面 / 区块外手工 codegraph 行 /
   * MCP 总开关关闭），不会静默退回。回滚就是显式写 `'managed'`。代价：每个已索引会话约 40MB。
   */
  mcpScope?: 'managed' | 'per-agent' | 'per-workspace' | 'bridge'
  /** 查询类命令（status/query/callers/callees/impact/node）超时毫秒数，默认 60000；0 = 不限时。 */
  cliTimeoutMs?: number
  /** 索引类命令（sync/index）超时毫秒数，默认 600000；0 = 不限时。 */
  indexTimeoutMs?: number
  /** 给 `codegraph index` 追加 `--force`（CLI 拒绝索引家目录/文件系统根时会用到）。默认关。 */
  indexForce?: boolean
  /**
   * 检测到索引过期时**自动重建**（`session/event` 首次 `user/message` 时检查，每项目每次宿主运行
   * 最多一次）。默认关。语义是重建而不是同步：实测 `codegraph sync` 对「提取器版本落后」会返回
   * `Already up to date` 且不清除信号。
   */
  autoReindex?: boolean
}
```

settings 命名空间 `codegraph` 里保存过的 `defaultPath` / `mcpIntegration` / `followSession` / `mcpScope` / `announceToAgent` / `usageGuidance` 优先于插件配置：「设为默认项目」写 `defaultPath` 并把 `followSession` 关掉，其余复选框与模式开关写其余项（`POST /api/dsh-codegraph/settings`）。

`command` / `cliTimeoutMs` / `indexTimeoutMs` / `indexForce` 是**安装级旋钮**，只读插件配置、不进 settings 命名空间。在 profile 的补丁里按 id 覆盖即可，例如：

```yaml
- id: codegraph
  config:
    indexTimeoutMs: 1800000
    indexForce: true
```

超时命中时卡片上的报错会直接点名对应配置项（`cliTimeoutMs` / `indexTimeoutMs`），不必去翻日志。

## 系统提示词

安装后自动向 systemPrompt 注入两段提示（合计最多约 220 token）：

- `plugin:dsh-codegraph`（order 150）：插件能力公告（中文，≤70 字符），只说「本机有这个插件、用户提到代码图谱/索引/调用链就引导他打开卡片」；卡片内部有哪些按钮是 UI 细节，不占模型上下文。
- `plugin:dsh-codegraph:usage`（order 151）：CodeGraph 使用指引（CODEGRAPH_START 区块，≤600 字符）。**DSH 的 MCP 客户端不读 `instructions`**，所以这块补的是上游 `CODEGRAPH_INSTRUCTIONS_BLOCK` 的定位，外加三条：**何时用它**（`.codegraph/` 里要有索引库）、**两个入口**（MCP 工具 + shell 兜底：命令名按 `command` 配置渲染、`--path` 换项目）、**失败怎么办**（没索引就用常规搜索，别替用户跑 `codegraph init`）。

两段门禁**刻意不对等**：

1. **开关**：卡片上的两个复选框写 settings 命名空间（`POST /api/dsh-codegraph/settings`），改完即时增删 section；也可以用安装级配置关掉（`announceToAgent: false` / `usageGuidance: false`）。两段都受它管。
2. **CLI 探测（仅 usage 段）**：挂载时跑一次 `<command> --version`，未落地或失败时 usage 段不注入（并 `console.warn`，带上失败原文）。**公告段不跟它走**：卡片路由无条件注册，探测没落地时把公告也吞掉，等于「卡片明明能用，模型却不知道它存在」。探测结果不是锁死的：卡片「重新探测」或 `POST /reprobe` 会重跑一次并即时刷新两段 section。
3. **索引门禁（仅 usage 段）**：生效路径（`effectivePath`）必须是**有效索引**才注入用法指引——判据与宿主 `indexState` 同口径，`.codegraph/` 目录存在不算。所以没有索引的仓库不会白白占掉那 600 字符，也不会诱导模型去调必然失败的工具；判据每次 `refreshGuidance` 现算。**公告段不设这道门禁**。
