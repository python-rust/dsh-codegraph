/**
 * @hyzyn/dsh-codegraph — 宿主路由的集成测试（无网络、无真实 codegraph CLI）。
 *
 * 用临时 stub 脚本冒充 `codegraph`：它把收到的 argv 原样打成 JSON 行，于是可以
 * 断言路由真的把 `--force` 放在 `--` 之前、sync/index 走的是索引档超时、查询类
 * 走查询档超时。超时用例用「睡 10 秒的 stub + 300ms 超时」触发，断言报错点名了
 * 对应的配置项——这条链路（execFile timeout → killed/SIGTERM → 文案）以前完全没
 * 有覆盖，而它正是「大仓库重建索引」唯一会撞上的失败路径。
 *
 * 隔离：apply() 的兜底 effect 会读写 `$DSH_HOME/cordis.patch.yml`，因此整个文件把
 * DSH_HOME 指到临时目录，并且默认项目路径指向一个没有 `.codegraph/` 的目录——
 * 决策矩阵在这种输入下 changed=false，不会写任何文件。
 *
 * 平台：stub 在 POSIX 上是带 shebang 的可执行脚本；Windows 上没有可执行位、
 * 也不能直接 exec 脚本，所以复刻 npm / pnpm 的 `.cmd` shim 形状（node + %*），
 * 顺带覆盖 runCodegraph 的 cmd.exe 分支——此前整个文件在 Windows 上跳过，
 * 而 Windows 恰好是这条链路唯一出过 ENOENT 的平台。
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// 只取 rmStubDir：本文件**自己**有 writeStubCli（带按名缓存与 writeStubCliAt），
// 从 helper 再导一个同名函数会把它覆盖掉（实测：52 条用例全红）。
import { rmStubDir } from './stub-cli.js'
import { apply, describeMcpToolState, isWeakEdge, staleReasonsFromStatus } from '../src/index.js'
import type { ProbeTuning } from '../src/index.js'
import { createOperationCoordinator } from '../src/operation-coordinator.js'
import { createProjectRoutes } from '../src/project-routes.js'
import type { ProjectRoutesDeps } from '../src/project-routes.js'

// 路由集成测试用可控的 bridge 假实现：真实 bridge 依赖宿主 mcp-client/scope，测试里
// 永远起不来；假实现暴露 status/onStateChange，让 prompt 门禁与 /default-path 可断言。
const bridgeMock = vi.hoisted(() => {
  interface MockStatus {
    state: string
    tools: string[]
    registeredTools: number
    error?: string
    recoveryError?: string
    maintenanceBlocked?: boolean
  }
  const state: {
    status: MockStatus
    starts: number
    stops: number
    startError: Error | undefined
    /** 下一次 runMaintenance 收尾后模拟重连失败，把状态置为 failed + recoveryError。 */
    recoveryAfterMaintenance: string | undefined
    onStateChange: (() => void) | undefined
    beforeCall: ((call: unknown) => Promise<void>) | undefined
    onProjectPath: ((projectPath: string) => void) | undefined
  } = {
    status: { state: 'ready', tools: ['codegraph_explore'], registeredTools: 1 },
    starts: 0,
    stops: 0,
    startError: undefined,
    recoveryAfterMaintenance: undefined,
    onStateChange: undefined,
    beforeCall: undefined,
    onProjectPath: undefined,
  }
  return state
})

vi.mock('../src/bridge.js', () => ({
  createBridge: (deps: {
    onStateChange?: () => void
    beforeCall?: (call: unknown) => Promise<void>
    onProjectPath?: (projectPath: string) => void
  }) => {
    bridgeMock.status = { state: 'ready', tools: ['codegraph_explore'], registeredTools: 1 }
    bridgeMock.starts = 0
    bridgeMock.stops = 0
    bridgeMock.startError = undefined
    bridgeMock.recoveryAfterMaintenance = undefined
    bridgeMock.onStateChange = deps.onStateChange
    bridgeMock.beforeCall = deps.beforeCall
    bridgeMock.onProjectPath = deps.onProjectPath
    return {
      async start(): Promise<void> {
        bridgeMock.starts += 1
        if (bridgeMock.startError !== undefined) {
          bridgeMock.status = { state: 'failed', tools: [], registeredTools: 0, error: bridgeMock.startError.message }
          bridgeMock.onStateChange?.()
          throw bridgeMock.startError
        }
        bridgeMock.status = { ...bridgeMock.status, state: 'ready' }
        bridgeMock.onStateChange?.()
      },
      async stop(): Promise<void> {
        bridgeMock.stops += 1
        bridgeMock.status = { state: 'stopped', tools: [], registeredTools: 0 }
        bridgeMock.onStateChange?.()
      },
      async restart(): Promise<void> {},
      async runMaintenance<T>(work: (signal?: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
        const value = await work(signal)
        // 写成功但 MCP 重连失败：写结果仍原样返回，由 status().recoveryError 暴露。
        if (bridgeMock.recoveryAfterMaintenance !== undefined) {
          bridgeMock.status = {
            ...bridgeMock.status,
            state: 'failed',
            tools: [],
            registeredTools: 0,
            recoveryError: bridgeMock.recoveryAfterMaintenance,
          }
          bridgeMock.onStateChange?.()
        }
        return value
      },
      status: () => bridgeMock.status,
    }
  },
}))

/** 直接改假 bridge 状态并触发 onStateChange（模拟 ready / failed / starting 等）。 */
function setBridgeState(partial: {
  state?: string
  tools?: string[]
  registeredTools?: number
  error?: string
  recoveryError?: string
  maintenanceBlocked?: boolean
}): void {
  bridgeMock.status = { ...bridgeMock.status, ...partial }
  bridgeMock.onStateChange?.()
}

const POSIX = process.platform !== 'win32'
const sandbox = mkdtempSync(join(tmpdir(), 'dsh-cg-route-'))
const dshHome = join(sandbox, 'dsh-home')
const project = join(sandbox, 'project')
const originalDshHome = process.env.DSH_HOME

// init 路由的夹具只剩一个普通文件（用来撞「路径不是目录」）：init 的目标目录一律
// 由用例自己现造——stub init 会真的写 `.codegraph/`，共享目录会让用例之间互相污染
// （详见「init：走 init --yes --local-only -- <path>」那条的注释）。sandbox 随 afterAll 一起回收。
const someFile = join(sandbox, 'a-file.txt')

/**
 * 造一个**已索引**项目目录（`.codegraph/` 里有索引库）。
 *
 * P1-a 之后 usage 段还受「生效路径是否真是有效索引」这道门禁，所以凡是要断言
 * 「两段都注入」的用例，生效路径都必须落在这样的目录上；反过来，未索引目录
 * 只该拿到公告段——那正是新增的门禁用例要钉的行为。
 */
/**
 * 写一个真实的 SQLite 文件头规模（≥100 字节）的 codegraph.db。
 * 统一解析不打开 DB、只认 codegraph.db 名称与 SQLite 文件头大小；空文件或短于文件头
 * 的占位库必须被视为非索引，测试夹具有效索引时也要按真实形状造。
 */
function writeIndexDatabase(dir: string): void {
  mkdirSync(join(dir, '.codegraph'), { recursive: true })
  writeFileSync(join(dir, '.codegraph', 'codegraph.db'), Buffer.concat([Buffer.from('SQLite format 3\0', 'binary'), Buffer.alloc(84)]))
}

function indexedProject(name: string): string {
  const dir = mkdtempSync(join(sandbox, name))
  writeIndexDatabase(dir)
  // 统一解析返回 realpath 规范化的索引根（macOS 的 /var → /private/var）。
  return realpathSync(dir)
}

beforeAll(() => {
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(project, { recursive: true })
  writeFileSync(someFile, 'not a directory\n')
  process.env.DSH_HOME = dshHome
})

afterAll(() => {
  if (originalDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalDshHome
  try {
    rmStubDir(sandbox)
  } catch (error) {
    // Windows：execFile 的超时只能杀掉直接子进程（cmd.exe），shim 里那个被挂住的
    // node 孙进程会多活几秒，并且在超时期间把本目录当 cwd——Windows 不允许删除
    // 正在被进程用作 cwd 的目录。临时目录留给系统回收，别让清理失败掩盖测试结果。
    if (POSIX) throw error
  }
})

/**
 * 写一个可执行的 stub CLI：把 argv 回显成 JSON 行，或挂住等到被杀。
 *
 * 同名的 stub 只写一次（按名字缓存路径）：每个用例 mount 时都会异步起一次
 * `<command> --version` 探测，而 Windows 上正在被 cmd.exe 打开的文件无法重写——
 * 反复重写同一个 `.cmd` 会偶发 `EBUSY: resource busy or locked`（三平台矩阵上实测到）。
 * 同名 stub 的内容本来就是固定的，缓存路径即可，顺带少写盘。
 */
const stubPaths = new Map<string, string>()

function stubCli(name: string, body: string): string {
  const cached = stubPaths.get(name)
  if (cached !== undefined) return cached
  const built = writeStubCli(name, body)
  stubPaths.set(name, built)
  return built
}

function writeStubCli(name: string, body: string): string {
  if (!POSIX) {
    // Windows：.cmd shim 的形状与 npm / pnpm 全局 bin 一致（node + %*），
    // 正是 runCodegraph 需要经 cmd.exe 才能跑起来的那种命令。
    writeFileSync(join(sandbox, `${name}.js`), `${body}\n`)
    const shim = join(sandbox, `${name}.cmd`)
    writeFileSync(shim, `@echo off\r\nnode "%~dp0${name}.js" %*\r\n`)
    return shim
  }
  const file = join(sandbox, `${name}.mjs`)
  writeFileSync(file, `#!/usr/bin/env node\n${body}\n`)
  chmodSync(file, 0o755)
  return file
}

/**
 * 把 stub CLI 写到**指定的**路径（不按名字推导，也不进按名缓存）。
 *
 * 用于「CLI 在插件挂载之后才出现」的用例：那个路径必须先不存在、之后才被创建，
 * 所以不能走 `stubCli` 的按名缓存。平台差异与 `writeStubCli` 保持一致。
 */
function writeStubCliAt(file: string, body: string): void {
  if (!POSIX) {
    // Windows：`.cmd` shim 与 npm / pnpm 全局 bin 同形（node + %*）
    const base = file.replace(/\.cmd$/i, '')
    writeFileSync(`${base}.js`, `${body}\n`)
    writeFileSync(file, `@echo off\r\nnode "%~dp0${base.split(/[\\/]/).pop()}.js" %*\r\n`)
    return
  }
  writeFileSync(file, `#!/usr/bin/env node\n${body}\n`)
  chmodSync(file, 0o755)
}

// 对齐真实 CLI：status 返回合法 projectPath（路由写前/有借用风险的读前会核对）。
const STATUS_JSON_LINE = "console.log(JSON.stringify({ initialized: true, projectPath: args[args.length - 1], version: '1.6.0', lastIndexed: '2026-12-21T00:00:00.000Z', index: { reindexRecommended: false, builtWithVersion: '1.6.0', builtWithExtractionVersion: 25, currentExtractionVersion: 25, state: 'complete' } }))"
const echoCli = () => stubCli('echo-cli', [
  'const args = process.argv.slice(2)',
  "if (args[0] === 'status') {",
  '  ' + STATUS_JSON_LINE,
  '} else {',
  '  console.log(JSON.stringify(args))',
  '}',
].join('\n'))
const statusSleepCli = () => stubCli('status-sleep-cli', [
  'const args = process.argv.slice(2)',
  "if (args[0] === 'status') {",
  '  ' + STATUS_JSON_LINE,
  '} else { setTimeout(() => {}, 10_000) }',
].join('\n'))
/**
 * 冒充 `codegraph init`：真的把 `<target>/.codegraph/codegraph.db` 建出来。
 *
 * 需要它是因为「init 之后 MCP 托管行该出现」这条断言依赖 indexState 真的翻转，而 indexState
 * 判定的是 `.codegraph/` 里有没有索引库——光回显 argv 的 stub 翻不过去。
 *
 * 两种模块形态各来一份：POSIX 上 stub 是 `.mjs`（ESM，没有 `require`），Windows 上是不带
 * `type: module` 的 `.js`（CJS，没有顶层 `import`）。这是 `writeStubCli` 的平台差异决定的。
 */
const INIT_STUB_BODY = [
  'const args = process.argv.slice(2)',
  "if (args[0] === 'init') {",
  '  const target = args[args.length - 1]',
  "  fs.mkdirSync(path.join(target, '.codegraph'), { recursive: true })",
  "  fs.writeFileSync(path.join(target, '.codegraph', 'codegraph.db'), Buffer.concat([Buffer.from('SQLite format 3\\0', 'binary'), Buffer.alloc(84)]))",
  '}',
  'console.log(JSON.stringify(args))',
]
const initCli = () =>
  stubCli('init-cli', POSIX
    ? ["import fs from 'node:fs'", "import path from 'node:path'", ...INIT_STUB_BODY].join('\n')
    : ["const fs = require('node:fs');", "const path = require('node:path');", ...INIT_STUB_BODY].join('\n'))
const sleepCli = () => stubCli('sleep-cli', 'setTimeout(() => {}, 3_000)')

/**
 * 冒充「启动争抢下的 codegraph」（CG65）：被调起的前 `succeedOnAttempt - 1` 次都
 * 挂住（探到超时、被运行器收树），到第 `succeedOnAttempt` 次立刻成功——模拟
 * 「机器忙完之后命令本来就能跑」。尝试次数落进计数文件，测试据此断言**梯子真的
 * 补探了几次**，而不是只看最终成败。
 *
 * 计数文件按 stub 名隔离：`stubCli` 按名缓存、同名内容固定，而计数路径嵌在内容里，
 * 所以每个新场景都要起一个新名字。
 */
function flakyCli(name: string, succeedOnAttempt: number): string {
  const counter = JSON.stringify(join(sandbox, `${name}.attempts`))
  const body = [
    POSIX ? "import fs from 'node:fs'" : "const fs = require('node:fs');",
    `const counter = ${counter}`,
    'let n = 0',
    'try { n = Number.parseInt(fs.readFileSync(counter, "utf8"), 10) || 0 } catch {}',
    'n += 1',
    'fs.writeFileSync(counter, String(n))',
    `if (n < ${succeedOnAttempt}) setTimeout(() => {}, 9_000)`,
    'else console.log("1.0.0")',
  ]
  return stubCli(name, body.join('\n'))
}

interface CapturedRoute {
  kind: string
  path: string
  handler: (req: unknown, res: unknown) => unknown
}

interface FakeReqInit {
  method?: string
  url?: string
  body?: unknown
  /** 原样发送的请求体（用于畸形 / 非 JSON 对象的 body，CG01）。 */
  rawBody?: string
  remoteAddress?: string
  host?: string
}

function fakeReq(init: FakeReqInit = {}): unknown {
  const payload = init.rawBody !== undefined
    ? Buffer.from(init.rawBody)
    : init.body === undefined ? undefined : Buffer.from(JSON.stringify(init.body))
  return {
    method: init.method ?? 'GET',
    url: init.url ?? '/',
    headers: { host: init.host ?? '127.0.0.1:3082' },
    socket: { remoteAddress: init.remoteAddress ?? '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      if (payload !== undefined) yield payload
    },
  }
}

function fakeRes(onEvent?: (event: string, listener: () => void) => void): { readonly status: number | undefined; readonly body: Record<string, unknown> | undefined; res: unknown } {
  const state: { status?: number; body?: Record<string, unknown> } = {}
  return {
    get status() {
      return state.status
    },
    get body() {
      return state.body
    },
    res: {
      writeHead(status: number) {
        state.status = status
      },
      end(body?: string) {
        state.body = body === undefined ? undefined : (JSON.parse(body) as Record<string, unknown>)
        // 真实 ServerResponse 在 end() 后置位；CG30 的断连判定读的就是它
        ;(state as { writableEnded?: boolean }).writableEnded = true
      },
      on(event: string, listener: () => void) {
        onEvent?.(event, listener)
      },
      get writableEnded() {
        return (state as { writableEnded?: boolean }).writableEnded === true
      },
    },
  }
}

/** 假宿主上下文：提供 webServer / settings / workspaceRegistry；systemPrompt 故意不给（验证提示段被跳过）。 */
function mountRoutes(
  command: string,
  extra: Record<string, unknown> = {},
  /** 假宿主的工作区目录：模拟侧栏里用户已经加过的那一列。 */
  workspaces: string[] = [],
): Map<string, CapturedRoute> {
  const routes = new Map<string, CapturedRoute>()
  const ctx = {
    inject(names: string[], callback: (sub: unknown) => void) {
      if (names.includes('workspaceRegistry')) {
        // 0.4：工作区不再自带目录，目录挂在它拥有的 environment 上（environments.get(mainDirectory)）。
        const environments = new Map(workspaces.map((path, index) => [
          'env-' + String(index),
          { id: 'env-' + String(index), resources: [{ kind: 'dir', path }] },
        ]))
        callback({
          workspaceRegistry: {
            list: () => [...environments.keys()].map((id) => ({ id, defaultEnvironmentId: id })),
            environments: { get: (id: unknown) => environments.get(String(id)) },
          },
        })
      }
      if (names.includes('settings')) {
        // 0.4 的 base 组合恒有 dsh-settings：插件不再有"无 settings"的 config 兜底启动路径。
        callback({
          effect: (fn: () => unknown) => fn(),
          on: () => () => {},
          settings: {
            describe: () => [{ ns: 'codegraph', value: {} }],
            update: async () => {},
            configure: () => () => {},
          },
        })
      }
      if (!names.includes('webServer')) return
      callback({
        effect: (fn: () => unknown) => fn(),
        on: () => () => {},
        webServer: {
          register(route: CapturedRoute) {
            routes.set(route.path, route)
            return () => {}
          },
        },
      })
    },
    effect(fn: () => unknown) {
      fn()
    },
  }
  type ApplyArgs = Parameters<typeof apply>
  apply(ctx as unknown as ApplyArgs[0], {
    command,
    defaultPath: project,
    announceToAgent: false,
    usageGuidance: false,
    ...extra,
  } as ApplyArgs[1])
  return routes
}

async function call(
  routes: Map<string, CapturedRoute>,
  path: string,
  init: FakeReqInit = {},
): Promise<{ readonly status: number | undefined; readonly body: Record<string, unknown> | undefined }> {
  const route = routes.get(path)
  expect(route, `未注册路由 ${path}`).toBeDefined()
  const capture = fakeRes()
  await route?.handler(fakeReq(init), capture.res)
  /*
   * 500 一律把响应体打出来——**判据一字不变**，只是失败时多一行 stderr。
   *
   * 为什么放在这里而不是逐条用例：本文件在 Windows CI 上有一条**未定性**的间歇红
   * （见 ROADMAP.md §「cli-route.test.ts 在 Windows 上的负载敏感」）——干净 stub 的正常路径
   * 偶发拿到 500（约 148ms，**不是超时**），而 500 的成因只有两种可能，**两者的区别只写在
   * 响应体里**：spawn 的 `error` 事件，或子进程非零退出（`settleCliRun` 会把 stderr 原文拼进
   * error）。此前只有 unlock 那一条用例加了这行诊断，所以 2026-10-17  CG27 再红时日志里
   * 什么都没留下、仍然定不了性。放进 `call()` 等于**每条走路由的断言都自带现场**。
   *
   * 预期内的 7 处 500 断言也会各多打一行（它们紧接着自己断言 body，冗余但无害）。
   */
  if (capture.status === 500) console.error(`${path} 500 响应体：` + JSON.stringify(capture.body))
  return capture
}

describe('宿主路由（stub CLI）', () => {
  it('index：indexForce 打开时 --force 排在 -- 之前并透传到 CLI', async () => {
    const dir = indexedProject('index-force-on-')
    const routes = mountRoutes(echoCli(), { indexForce: true })
    const capture = await call(routes, '/api/dsh-codegraph/index', { method: 'POST', body: { path: dir } })
    expect(capture.status).toBe(200)
    expect(String(capture.body?.output)).toContain(JSON.stringify(['index', '--force', '--', dir]))
  })

  it('index：indexForce 关闭时不带 --force', async () => {
    const dir = indexedProject('index-force-off-')
    const routes = mountRoutes(echoCli())
    const capture = await call(routes, '/api/dsh-codegraph/index', { method: 'POST', body: { path: dir } })
    expect(capture.status).toBe(200)
    expect(String(capture.body?.output)).toContain(JSON.stringify(['index', '--', dir]))
  })

  it('写成功但 MCP 重连失败：apply 接线返回 200 ok:true 并带 bridgeWarning', async () => {
    const dir = indexedProject('write-bridge-warning-')
    const routes = mountRoutes(echoCli())
    bridgeMock.recoveryAfterMaintenance = 'upstream reconnect failed: boom'
    try {
      const capture = await call(routes, '/api/dsh-codegraph/index', { method: 'POST', body: { path: dir } })
      expect(capture.status).toBe(200)
      expect(capture.body?.ok).toBe(true)
      expect(capture.body?.indexed).toBeUndefined()
      expect(capture.body?.bridgeWarning).toBe('upstream reconnect failed: boom')
      expect(String(capture.body?.output)).toContain(JSON.stringify(['index', '--', dir]))
    } finally {
      bridgeMock.recoveryAfterMaintenance = undefined
    }
  })

  it('sync：走 `sync -- <path>`', async () => {
    const dir = indexedProject('sync-argv-')
    const routes = mountRoutes(echoCli())
    const capture = await call(routes, '/api/dsh-codegraph/sync', { method: 'POST', body: { path: dir } })
    expect(capture.status).toBe(200)
    expect(String(capture.body?.output)).toContain(JSON.stringify(['sync', '--', dir]))
  })

  it('init：走 `init --yes --local-only -- <path>`，不带 -f / --force', async () => {
    // 阶段 2 起统一带 `--yes --local-only`（CLI >= 1.6.3）：非交互、只写
    // `.codegraph/{codegraph.db,.gitignore}` 且工作树保持干净；旧 CLI 会直接报
    // unknown option 并把原始 stderr 带回来，不静默回退旧参数。
    // `-f` / `--force` 不能加：它们绕开 CLI 对「家目录 / 文件系统根」的误伤保护。
    //
    // 目标目录**每次现造**，不用共享的 emptyDir：stub init 会真的写下
    // `.codegraph/codegraph.db`（那条副作用正是「init 之后托管行该出现」用例要的），
    // 于是 emptyDir 在第一次 init 之后就不再是空目录——任何复用它跑第二遍的路径
    // （重跑本文件、或另一个进程在这个临时树里跑过同样的用例）都会拿到 409，
    // 表现为「偶发失败」。自造目录让这条用例不再依赖执行顺序与残留状态。
    const fresh = mkdtempSync(join(sandbox, 'init-fresh-'))
    const routes = mountRoutes(echoCli())
    const capture = await call(routes, '/api/dsh-codegraph/init', { method: 'POST', body: { path: fresh } })
    expect(capture.status).toBe(200)
    expect(String(capture.body?.output)).toContain(JSON.stringify(['init', '--yes', '--local-only', '--', fresh]))
    // 断言要**解析 argv 再逐项比对**，不能在整串输出上做子串否定：
    // `mkdtempSync` 的后缀是随机的，`argv.not.toContain('-y')` 会被路径里偶然出现的
    // `-y`（实测撞到 `…/dsh-cg-route-yoKvfJ/…`）判红——一个「十次里红一次」的假失败，
    // 每次红在不同机器/不同运行上，看起来像产品 bug。同理 `-f` 会被 `-force` 之类命中。
    const argv = JSON.parse(String(capture.body?.output)) as string[]
    expect(argv[0]).toBe('init')
    expect(argv.at(-1)).toBe(fresh)
    // `--` 是位置参数终止符，不是选项；要排除的是 `-f` / `--force` 这类真选项
    expect(argv.filter((a) => a === '-f' || a === '--force')).toEqual([])
    expect(argv).toEqual(['init', '--yes', '--local-only', '--', fresh])
  })

  it('init：已初始化过的目录不重复 init（409），提示改用重建索引', async () => {
    // 同样自造：409 的判定读的是目标目录的索引态，用共享夹具会与上一条互相污染
    const already = mkdtempSync(join(sandbox, 'init-already-'))
    writeIndexDatabase(already)
    const routes = mountRoutes(echoCli())
    const capture = await call(routes, '/api/dsh-codegraph/init', { method: 'POST', body: { path: already } })
    expect(capture.status).toBe(409)
    expect(String(capture.body?.error)).toContain('重建索引')
  })

  it('init：路径不存在/不是目录时 400，不把字符串直接丢给 CLI', async () => {
    // 这是本插件唯一往用户项目里写东西的入口，不能凭一个字符串就开工
    const routes = mountRoutes(echoCli())
    const missing = await call(routes, '/api/dsh-codegraph/init', { method: 'POST', body: { path: join(sandbox, 'no-such-dir') } })
    expect(missing.status).toBe(400)
    expect(String(missing.body?.error)).toContain('路径不存在')

    const notDir = await call(routes, '/api/dsh-codegraph/init', { method: 'POST', body: { path: someFile } })
    expect(notDir.status).toBe(400)
    expect(String(notDir.body?.error)).toContain('路径不是目录')
  })

  it('init：只认 POST + 回环来源', async () => {
    const routes = mountRoutes(echoCli())
    expect((await call(routes, '/api/dsh-codegraph/init')).status).toBe(405)
    expect((await call(routes, '/api/dsh-codegraph/init', { method: 'POST', remoteAddress: '10.0.0.9' })).status).toBe(403)
  })

  it('init 成功后不再重算/写入 MCP 托管行（bridge-only：profile 不出现 codegraph 行）', async () => {
    const target = join(sandbox, 'fresh-project')
    mkdirSync(target, { recursive: true })
    const mount = mountFull(initCli(), { defaultPath: target })
    const patchFile = join(dshHome, 'cordis.patch.yml')
    rmSync(patchFile, { force: true })
    const capture = await call(mount.routes, '/api/dsh-codegraph/init', { method: 'POST', body: { path: target } })
    expect(capture.status).toBe(200)
    expect(capture.body?.indexed).toBe(true)
    const written = existsSync(patchFile) ? readFileSync(patchFile, 'utf8') : ''
    expect(written).not.toContain('serverName: codegraph')
    expect(written).not.toContain('dsh-codegraph mcp managed')
  })

  it('查询类超时：报错点名 cliTimeoutMs', async () => {
    const routes = mountRoutes(sleepCli(), { cliTimeoutMs: 300 })
    const capture = await call(routes, '/api/dsh-codegraph/status', {
      url: `/api/dsh-codegraph/status?path=${encodeURIComponent(project)}`,
    })
    expect(capture.status).toBe(500)
    expect(String(capture.body?.error)).toContain('cliTimeoutMs')
  })

  it('索引类超时：报错点名 indexTimeoutMs（查询档不影响它）', async () => {
    const dir = indexedProject('index-timeout-')
    const routes = mountRoutes(statusSleepCli(), { cliTimeoutMs: 300, indexTimeoutMs: 300 })
    const capture = await call(routes, '/api/dsh-codegraph/index', { method: 'POST', body: { path: dir } })
    expect(capture.status).toBe(500)
    expect(String(capture.body?.error)).toContain('indexTimeoutMs')
  })

  it('非回环来源 / 非本机 Host 一律 403', async () => {
    const routes = mountRoutes(echoCli())
    const byAddress = await call(routes, '/api/dsh-codegraph/status', { remoteAddress: '10.0.0.7' })
    expect(byAddress.status).toBe(403)
    const byHost = await call(routes, '/api/dsh-codegraph/status', { host: 'evil.example.com' })
    expect(byHost.status).toBe(403)
  })

  it('方法不符 405', async () => {
    const routes = mountRoutes(echoCli())
    const wrongMethod = await call(routes, '/api/dsh-codegraph/status', { method: 'POST', body: {} })
    expect(wrongMethod.status).toBe(405)
  })
})

/* ------------------------------------------------------------------ *
 * 提示词注入门禁的测试脚手架
 *
 * 假上下文照抄真实 cordis 的形状：`on` 挂在 ctx 自身。0.4 的 settings 是
 * `SettingsForms`（describe / update / configure），插件经 kit 的 settingsEntryScope
 * 订阅 `loader/volatile-update`（loader 检出 volatile-only 变更后发的事件）；这里把
 * 这个服务与事件一起假掉，`dispatch` 模拟「外部改了本 entry 的 profile 配置」。
 * ------------------------------------------------------------------ */

interface FakeSection {
  name: string
  order?: number
  text: string
}

interface FullMount {
  routes: Map<string, CapturedRoute>
  sections: Map<string, FakeSection>
  settingsStore: Record<string, unknown>
  updates: Record<string, unknown>[]
  /** 子 fiber 里被吞掉的异常（真实 cordis 也会吞，但要能断言「没有异常」）。 */
  errors: unknown[]
  /** 模拟「外部改了本 entry 的 profile 配置」：写进 store 再发 volatile 事件。 */
  dispatch: (ns: string, next: Record<string, unknown>) => void
}

function mountFull(command: string, extra: Record<string, unknown> = {}, tuning?: ProbeTuning): FullMount {
  const routes = new Map<string, CapturedRoute>()
  const sections = new Map<string, FakeSection>()
  const settingsStore: Record<string, unknown> = {}
  const updates: Record<string, unknown>[] = []
  const listeners: Array<() => void> = []
  const errors: unknown[] = []

  const on = (name: string, listener: (...args: unknown[]) => void): (() => void) => {
    if (name !== 'loader/volatile-update') return () => {}
    const entry = listener as () => void
    listeners.push(entry)
    return () => {
      const index = listeners.indexOf(entry)
      if (index !== -1) listeners.splice(index, 1)
    }
  }
  /** loader 检出 volatile-only 变更后发的事件；测试里同步发，省掉真实 loader 的异步。 */
  const emitVolatile = (): void => {
    for (const listener of [...listeners]) listener()
  }
  const settings = {
    describe: () => [{ ns: 'codegraph', value: { ...settingsStore } }],
    update: async (ns: string, patch: Record<string, unknown>) => {
      if (ns !== 'codegraph') throw new Error('未知的 entry: ' + ns)
      updates.push(patch)
      Object.assign(settingsStore, patch)
      emitVolatile()
    },
    configure: () => () => {},
  }
  const systemPrompt = {
    section(section: FakeSection) {
      sections.set(section.name, section)
      return () => sections.delete(section.name)
    },
  }

  const base = { events: { on }, on, effect: (fn: () => unknown) => fn() }
  const ctx = {
    ...base,
    inject(names: string[], callback: (sub: unknown) => void) {
      const sub: Record<string, unknown> = { ...base }
      if (names.includes('webServer')) {
        sub.webServer = {
          register(route: CapturedRoute) {
            routes.set(route.path, route)
            return () => {}
          },
        }
      }
      if (names.includes('settings')) sub.settings = settings
      if (names.includes('systemPrompt')) sub.systemPrompt = systemPrompt
      try {
        callback(sub)
      } catch (error) {
        // 真实 cordis：插件体抛错只让该子 fiber 失败（并写日志），父插件继续。
        errors.push(error)
      }
    },
  }

  type ApplyArgs = Parameters<typeof apply>
  apply(ctx as unknown as ApplyArgs[0], { command, defaultPath: project, ...extra } as ApplyArgs[1], tuning)
  return {
    routes,
    sections,
    settingsStore,
    updates,
    errors,
    dispatch: (_ns, next) => {
      Object.assign(settingsStore, next)
      emitVolatile()
    },
  }
}

/** 等异步 CLI 探测落地（探测是 execFile，几十毫秒量级）。 */
async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const start = Date.now()
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error('等待条件超时')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const missingCli = () => join(sandbox, 'no-such-codegraph-cli')

describe('systemPrompt 注入门禁（CLI 探测 + settings 开关 + 索引门禁）', () => {
  /** 生效路径落在已索引项目上：两段都该注入。 */
  const indexedDefault = () => indexedProject('gate-indexed-')

  it('CLI 可用且生效路径已索引：注入公告与使用指引两段，且没有子 fiber 异常', async () => {
    const mount = mountFull(echoCli(), { defaultPath: indexedDefault() })
    await waitFor(() => mount.sections.size === 2)
    expect(mount.errors).toEqual([])
    expect([...mount.sections.keys()].sort()).toEqual(['plugin:dsh-codegraph', 'plugin:dsh-codegraph:usage'])
    expect(mount.sections.get('plugin:dsh-codegraph')?.order).toBe(150)
    expect(mount.sections.get('plugin:dsh-codegraph:usage')?.order).toBe(151)
  })

  it('使用指引的触发条件与宿主同口径，shell 兜底用配置里的命令名', async () => {
    const command = echoCli()
    const mount = mountFull(command, { defaultPath: indexedDefault() })
    await waitFor(() => mount.sections.size === 2)
    const usage = mount.sections.get('plugin:dsh-codegraph:usage')?.text ?? ''
    // 触发条件必须落下「有索引库」这层（上游原话只写 directory exists at the repo
    // root，与 indexState 的判定不一致，会把家目录里 CLI 自己的安装目录算成项目索引）。
    expect(usage).toContain('index database')
    expect(usage).not.toContain('directory exists at the repo root')
    // 家目录陷阱要在文案里点破：~/.codegraph 是 CLI 自己的安装目录
    expect(usage).toContain('install dir does not count')
    // 两个 surface 与两条路径的参数名都要在：MCP projectPath / CLI --path
    expect(usage).toContain(`${command} explore`)
    expect(usage).toContain('projectPath')
    expect(usage).toContain('--path')
    expect(usage).toContain('codegraph init')
    expect(usage).not.toContain('(always works)')
  })

  it('bridge ready 且 CLI 可用：注入公告与使用指引两段（不再看默认路径索引）', async () => {
    const mount = mountFull(echoCli(), { defaultPath: mkdtempSync(join(sandbox, 'gate-unindexed-')) })
    await waitFor(() => mount.sections.size === 2)
    expect(mount.errors).toEqual([])
    expect([...mount.sections.keys()].sort()).toEqual(['plugin:dsh-codegraph', 'plugin:dsh-codegraph:usage'])
    expect(mount.sections.get('plugin:dsh-codegraph')?.order).toBe(150)
    expect(mount.sections.get('plugin:dsh-codegraph:usage')?.order).toBe(151)
  })

  it('bridge failed / starting / restarting / stopped：usage 段撤销，ready 后恢复', async () => {
    const mount = mountFull(echoCli(), { defaultPath: indexedProject('gate-bridge-') })
    await waitFor(() => mount.sections.size === 2)
    for (const state of ['failed', 'starting', 'restarting', 'stopped'] as const) {
      setBridgeState({ state, tools: [], registeredTools: 0, error: state === 'failed' ? 'upstream down' : undefined })
      await waitFor(() => mount.sections.size === 1)
      expect([...mount.sections.keys()], state + ' 应只保留公告段').toEqual(['plugin:dsh-codegraph'])
    }
    setBridgeState({ state: 'ready', tools: ['codegraph_explore'], registeredTools: 1 })
    await waitFor(() => mount.sections.size === 2)
    expect([...mount.sections.keys()].sort()).toEqual(['plugin:dsh-codegraph', 'plugin:dsh-codegraph:usage'])
  })

  it('bridge ready 但 usageGuidance=false：只注入公告段', async () => {
    const mount = mountFull(echoCli(), { defaultPath: indexedProject('gate-usage-off-'), usageGuidance: false })
    await waitFor(() => mount.sections.size === 1)
    expect([...mount.sections.keys()]).toEqual(['plugin:dsh-codegraph'])
  })


  it('CLI 不可用：公告段照常注入（它讲的是卡片），usage 段不注入', async () => {
    const mount = mountFull(missingCli())
    // 探测未落地时 JSON 里没有 cliAvailable（区分「还没探测完」与「确认不可用」）
    const first = await call(mount.routes, '/api/dsh-codegraph/default-path')
    expect(first.body?.cliAvailable).toBeUndefined()
    let cliAvailable: unknown
    await waitFor(async () => {
      cliAvailable = (await call(mount.routes, '/api/dsh-codegraph/default-path')).body?.cliAvailable
      return cliAvailable === false
    })
    expect(cliAvailable).toBe(false)
    // 探测失败时卡片要报出被探测的命令名，便于让用户把 command 改成绝对路径
    const withCommand = await call(mount.routes, '/api/dsh-codegraph/default-path')
    expect(withCommand.body?.command).toBe(missingCli())
    // T2：公告段**不跟** CLI 探测走——卡片路由是无条件注册的（插件装着、卡片就能用），
    // 模型必须知道它存在；usage 段才需要「CLI 跑得起来」这个前提。
    expect([...mount.sections.keys()]).toEqual(['plugin:dsh-codegraph'])
  })

  it('探测失败带出实测原因：命令不存在时是「找不到命令」的实测原文，不是泛泛一句「探测不到」', async () => {
    // 报告 #3（外部真机缺陷报告的序号，**不是本包台账的编号**）：probeCli 原先把 error 直接丢掉，于是卡片只能猜原因，
    // 用户与作者都分不清「没装 / 装错 / 超时」。
    //
    // 「命令不存在」的实测原文是**平台相关**的（真机实测，见脚本
    // scripts/windows/verify-windows-e2e.mjs 的 D3 段）：
    //   - POSIX：execFile 直接给 `spawn … ENOENT`；
    //   - Windows：命令经 cmd.exe（见 runViaWindowsShim），找不到命令是 **cmd.exe
    //     自己的报错**——中文区「不是内部或外部命令」，英文区「is not recognized as
    //     an internal or external command」，两者都不含 ENOENT。
    // 所以不能硬编码 ENOENT；两边共同的可断言点是「原因里带出了被探测的命令名」。
    const mount = mountFull(missingCli())
    await waitFor(async () => (await call(mount.routes, '/api/dsh-codegraph/default-path')).body?.cliAvailable === false)
    const capture = await call(mount.routes, '/api/dsh-codegraph/default-path')
    const detail = String(capture.body?.cliProbeError ?? '')
    expect(detail).not.toBe('')
    expect(detail).toContain('no-such-codegraph-cli')
    if (POSIX) expect(detail).toContain('ENOENT')
    else expect(detail).toMatch(/不是内部或外部命令|is not recognized as an internal or external command/)
    // 实测时刻要带出去：卡片据此显示「上次探测」，也让「重新探测」有可见反馈
    expect(typeof capture.body?.cliProbeAt).toBe('number')
  })

  it('非零退出的失败原因与 ENOENT 可区分（不是同一句文案）', async () => {
    const failing = stubCli('exit-cli', 'console.error("boom: not a codegraph CLI"); process.exit(3)')
    const mount = mountFull(failing)
    await waitFor(async () => (await call(mount.routes, '/api/dsh-codegraph/default-path')).body?.cliAvailable === false)
    const capture = await call(mount.routes, '/api/dsh-codegraph/default-path')
    const detail = String(capture.body?.cliProbeError ?? '')
    expect(detail).toContain('boom: not a codegraph CLI')
    expect(detail).not.toContain('ENOENT')
  })

  it('重新探测：CLI 在挂载之后才出现时，无需重启宿主即可恢复（报告 #1 的复现步骤）', async () => {
    // 报告 #1 的确定性复现：挂载时 command 指向一个还不存在的绝对路径，
    // 之后把 CLI 补上——原实现里 cliAvailable 是挂载时锁存的布尔，任何刷新都读同一个
    // 缓存，用户会陷在「按提示刷新 → 永远不恢复」里。POST /reprobe 是那个出口。
    const late = join(sandbox, POSIX ? 'late-cli.mjs' : 'late-cli.cmd')
    const indexed = indexedProject('gate-late-')
    const mount = mountFull(late, { defaultPath: indexed })
    await waitFor(async () => (await call(mount.routes, '/api/dsh-codegraph/default-path')).body?.cliAvailable === false)
    // T2：CLI 还没装好时公告段照样在（它讲卡片），usage 段才被 CLI 门禁挡住。
    expect([...mount.sections.keys()]).toEqual(['plugin:dsh-codegraph'])

    // 只把 CLI 文件补上：不动补丁、不重启宿主
    writeStubCliAt(late, 'console.log("9.9.9")')

    const reprobed = await call(mount.routes, '/api/dsh-codegraph/reprobe', { method: 'POST' })
    expect(reprobed.status).toBe(200)
    expect(reprobed.body?.cliAvailable).toBe(true)
    expect(reprobed.body?.cliProbeError).toBeUndefined()

    // 探测结果要真的推到 systemPrompt 门禁上，而不是只回给卡片。
    // 生效路径是已索引目录，所以两段都该出现。
    const after = await call(mount.routes, '/api/dsh-codegraph/default-path')
    expect(after.body?.cliAvailable).toBe(true)
    await waitFor(() => mount.sections.size === 2)
    expect([...mount.sections.keys()].sort()).toEqual(['plugin:dsh-codegraph', 'plugin:dsh-codegraph:usage'])
  })

  it('重新探测：仍然不可用时如实回报，且 GET 不允许触发（有副作用）', async () => {
    const mount = mountFull(missingCli())
    await waitFor(async () => (await call(mount.routes, '/api/dsh-codegraph/default-path')).body?.cliAvailable === false)
    const again = await call(mount.routes, '/api/dsh-codegraph/reprobe', { method: 'POST' })
    expect(again.body?.cliAvailable).toBe(false)
    // 同样不能硬编码 ENOENT：Windows 上走 cmd.exe，「找不到命令」是 cmd 自己的原文
    expect(String(again.body?.cliProbeError ?? '')).toContain('no-such-codegraph-cli')
    // 重探会真的起一个子进程，所以只认 POST
    const viaGet = await call(mount.routes, '/api/dsh-codegraph/reprobe')
    expect(viaGet.status).toBe(405)
    // 非回环来源一律拒绝
    const remote = await call(mount.routes, '/api/dsh-codegraph/reprobe', { method: 'POST', remoteAddress: '10.0.0.9' })
    expect(remote.status).toBe(403)
  })

  it('CG65：探测超时不再判死——按重试梯子自动补探，成功后公告照常注入（外部 issue 的启动争抢场景）', async () => {
    // 外部 issue：空闲 ~200ms 的命令在宿主启动争抢（60–80 个并发 spawn）下打穿 5s，
    // 原实现把超时当「不可用」判死 → 公告与使用指引整个会话不注入、只能手动重探。
    // stub 复刻该场景：前两次挂住（探到超时）、第三次立刻成功——梯子 [80,80]ms 应在
    // 无人工干预的情况下把公告救回来。
    //
    // ## `probeTimeoutMs` 为什么从 600 提到 3000（2026-10-03 修间歇红）
    //
    // 600ms 是在赌一条**墙钟**性质：「第 3 次那个『立刻成功』的子进程能在 600ms 内起来」。
    // 实测（本机，6 份全量套件并发 + 2 个忙循环）第 3 次尝试的耗时 **54ms（空载）→ 559ms
    // （重负载）**，已经贴到 600ms 的判定线上：一旦它超时，梯子就按「连续 3 次超时」收敛成
    // `available = false`，公告**永远不注入**，下面那条 `waitFor(… true, 15_000)` 便必然耗尽
    // 预算（实测 6 份里 3 份红、每次 15s 超时，栈指向本用例）。
    //
    // 提到 3000ms 之后，「成功那一次」有 5 倍余量，而**被验的语义一字未变**：
    // 前两次仍会挂满 9s 必然超时（`flakyCli` 里 `setTimeout(()=>{}, 9000)`），梯子照样要补探两次；
    // 3000 只放宽「单次探测允许多慢」，不放宽「超时了该怎么走」。
    // 另一条同族用例（梯子穷尽 → 收敛成 false，第 736 行断言 `timeout after 600ms` 文案）
    // **保持 600 不动**——它刻意要三次都超时，正是要验那个数字进文案。
    const cli = flakyCli('flaky-recover-cli', 3)
    const mount = mountFull(cli, {}, { probeTimeoutMs: 3000, probeRetryDelaysMs: [80, 80] })
    // 首次探测必然还在路上（单次超时 3000ms）：JSON 里不得出现 cliAvailable=false——
    // 超时只是「还没探明白」，不是「确认不可用」（复用 undefined=未落地的既有契约）
    const pending = await call(mount.routes, '/api/dsh-codegraph/default-path')
    expect(pending.body?.cliAvailable).toBeUndefined()
    await waitFor(async () => (await call(mount.routes, '/api/dsh-codegraph/default-path')).body?.cliAvailable === true, 15_000)
    // 计数 = 3：证明前两次真的超时了、是梯子补探成功的，而不是首探就过
    expect(readFileSync(join(sandbox, 'flaky-recover-cli.attempts'), 'utf8')).toBe('3')
    // 成功后 error 清空；bridge ready + CLI 可用 → 两段都注入
    const done = await call(mount.routes, '/api/dsh-codegraph/default-path')
    expect(done.body?.cliProbeError).toBeUndefined()
    await waitFor(() => mount.sections.size === 2)
    expect([...mount.sections.keys()].sort()).toEqual(['plugin:dsh-codegraph', 'plugin:dsh-codegraph:usage'])
  })

  it('CG65：确定性失败（命令不存在）不进梯子——判死后不再起子进程', async () => {
    // 梯子只救「没探明白」的超时；ENOENT 是确定的答案，重试只会空转、徒增 spawn。
    const mount = mountFull(missingCli(), {}, { probeRetryDelaysMs: [80, 80] })
    await waitFor(async () => (await call(mount.routes, '/api/dsh-codegraph/default-path')).body?.cliAvailable === false)
    const first = await call(mount.routes, '/api/dsh-codegraph/default-path')
    // 等过整个梯子窗口（2 次 × 80ms 加裕量）：at 不变 = 没有任何重试跑过
    await new Promise((resolve) => setTimeout(resolve, 400))
    const second = await call(mount.routes, '/api/dsh-codegraph/default-path')
    expect(second.body?.cliAvailable).toBe(false)
    expect(second.body?.cliProbeAt).toBe(first.body?.cliProbeAt)
  })

  it('CG65：梯子穷尽仍超时 → 按不可用收敛，原因点明 timeout 而不是含糊的「不可用」', async () => {
    // 三次（首探 + 2 次补探）全是超时死：收敛成 false 是必须的——卡片不能永远
    // 停在「探测中」；但原因要能和「命令不存在」区分开，排障方向才不会带偏。
    const mount = mountFull(sleepCli(), {}, { probeTimeoutMs: 600, probeRetryDelaysMs: [80, 80] })
    await waitFor(async () => (await call(mount.routes, '/api/dsh-codegraph/default-path')).body?.cliAvailable === false, 15_000)
    const done = await call(mount.routes, '/api/dsh-codegraph/default-path')
    expect(String(done.body?.cliProbeError ?? '')).toContain('timeout after 600ms')
    // T2：探测判死只撤 usage 段；公告段与 CLI 无关，仍然注入。
    expect([...mount.sections.keys()]).toEqual(['plugin:dsh-codegraph'])
  })

  it('安装级开关关闭：对应段落不注入', async () => {
    const indexed = indexedDefault()
    const onlyUsage = mountFull(echoCli(), { defaultPath: indexed, announceToAgent: false })
    await waitFor(() => onlyUsage.sections.size === 1)
    expect([...onlyUsage.sections.keys()]).toEqual(['plugin:dsh-codegraph:usage'])

    const onlyAnnounce = mountFull(echoCli(), { defaultPath: indexed, usageGuidance: false })
    await waitFor(() => onlyAnnounce.sections.size === 1)
    expect([...onlyAnnounce.sections.keys()]).toEqual(['plugin:dsh-codegraph'])

    const none = mountFull(echoCli(), { defaultPath: indexed, announceToAgent: false, usageGuidance: false })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(none.sections.size).toBe(0)
  })

  it('settings/updated 订阅真的生效：外部写入收紧开关即撤销段落', async () => {
    const mount = mountFull(echoCli(), { defaultPath: indexedDefault() })
    await waitFor(() => mount.sections.size === 2)
    mount.dispatch('codegraph', { usageGuidance: false })
    await waitFor(() => mount.sections.size === 1)
    expect([...mount.sections.keys()]).toEqual(['plugin:dsh-codegraph'])
  })

  it('卡片改开关：POST /settings 持久化并即时生效', async () => {
    const mount = mountFull(echoCli(), { defaultPath: indexedDefault() })
    await waitFor(() => mount.sections.size === 2)
    const capture = await call(mount.routes, '/api/dsh-codegraph/settings', {
      method: 'POST',
      body: { announceToAgent: false, usageGuidance: true },
    })
    expect(capture.status).toBe(200)
    expect(capture.body?.announceToAgent).toBe(false)
    expect(mount.updates).toEqual([{ announceToAgent: false, usageGuidance: true }])
    await waitFor(() => mount.sections.size === 1)
    expect([...mount.sections.keys()]).toEqual(['plugin:dsh-codegraph:usage'])
  })

  it('POST /settings 只收布尔字段', async () => {
    const mount = mountFull(echoCli())
    const bad = await call(mount.routes, '/api/dsh-codegraph/settings', { method: 'POST', body: { announceToAgent: 'yes' } })
    expect(bad.status).toBe(400)
    const empty = await call(mount.routes, '/api/dsh-codegraph/settings', { method: 'POST', body: { defaultPath: '/tmp' } })
    expect(empty.status).toBe(400)
    expect(empty.body?.error).toContain('缺少可写字段')
  })
})

/**
 * 披露面收口（T3 / T4）的长度与内容守卫。
 *
 * 为什么要有守卫：这两段是**每一步请求都带**的上下文，长了就是长期摊在 token 账上的
 * 成本，短了又不能丢掉模型真要执行的信息。没有守卫的话下一次「顺手补一句」就会漂回去
 * ——上一版公告段就是这么从 327 字涨到 157 字还留着一串按钮名的。
 *
 * 数字口径：`text.length` 是**组装后**的真实字符数（含 HTML 注释标记与换行，中文按 1
 * 个字符算），与任务里「874 → ≤600」的测量口径一致。
 */
describe('披露面守卫：公告段 ≤70 / 使用指引段 ≤600，且不背卡片按钮名', () => {
  const indexed = () => indexedProject('guard-disclosure-')

  it('公告段 ≤70 字符，且不含「sync / 重建索引 / 设为默认项目」这类按钮名', async () => {
    const mount = mountFull(echoCli(), { defaultPath: indexed() })
    await waitFor(() => mount.sections.size === 2)
    const announce = mount.sections.get('plugin:dsh-codegraph')?.text ?? ''
    expect(announce.length, `公告段 ${announce.length} 字符（上限 70）`).toBeLessThanOrEqual(70)
    // 可执行信息只剩「引导用户打开卡片」，其余都是 UI 细节
    expect(announce).toContain('dsh-codegraph')
    expect(announce).toContain('Codegraph')
    for (const button of ['sync', '重建索引', '设为默认项目', '搜索符号', '索引状态']) {
      expect(announce, `公告段不该背卡片按钮名：${button}`).not.toContain(button)
    }
  })

  it('使用指引段 ≤600 字符：on/off 两分支都保留 CLI 名、MCP 名、--path 与别 init', async () => {
    const commandOn = echoCli()
    const onMount = mountFull(commandOn, { defaultPath: indexed() })
    await waitFor(() => onMount.sections.size === 2)
    const usageOn = onMount.sections.get('plugin:dsh-codegraph:usage')?.text ?? ''
    expect(usageOn.length, `使用指引段(on) ${usageOn.length} 字符（上限 600）`).toBeLessThanOrEqual(600)
    // ① 何时用它：`.codegraph/` 里要有索引库（CLI 自己的安装目录不算）
    expect(usageOn).toContain('.codegraph/')
    // ② 两个入口：MCP 工具 + shell 兜底，`--path` 换项目；CLI 名按配置渲染
    expect(usageOn).toContain('mcp__codegraph__codegraph_explore')
    expect(usageOn).toContain('--path')
    expect(usageOn).toContain(commandOn)
    expect(usageOn).toContain('codegraph init')
    // ③ 失败怎么办：没有索引就用常规搜索，且**别**替用户跑 init
    expect(usageOn).toContain("don't run")
    // autoIndex=on：Git 未索引由 bridge 在 Git 根初始化，非 Git 走常规搜索
    expect(usageOn).toContain('Auto-index: on.')
    expect(usageOn).toContain('bridge initializes at the Git root')
    expect(usageOn).not.toContain('Auto-index: off.')

    const commandOff = echoCli()
    const offMount = mountFull(commandOff, { defaultPath: indexed(), autoIndex: false })
    await waitFor(() => offMount.sections.size === 2)
    const usageOff = offMount.sections.get('plugin:dsh-codegraph:usage')?.text ?? ''
    expect(usageOff.length, `使用指引段(off) ${usageOff.length} 字符（上限 600）`).toBeLessThanOrEqual(600)
    expect(usageOff).toContain('.codegraph/')
    expect(usageOff).toContain('mcp__codegraph__codegraph_explore')
    expect(usageOff).toContain('--path')
    expect(usageOff).toContain(commandOff)
    expect(usageOff).toContain('codegraph init')
    expect(usageOff).toContain("don't run")
    expect(usageOff).toContain('Auto-index: off.')
    expect(usageOff).toContain('No `.codegraph/` index? Use normal search')
    expect(usageOff).not.toContain('Auto-index: on.')
    expect(usageOff).not.toContain('bridge initializes at the Git root')
  })
})

describe('T6：状态接口如实回答「有没有工具」（bridge-only）', () => {
  it('bridge ready：/default-path 返回完整 bridge/mcpTools/migration，不再有旧托管字段', async () => {
    const mount = mountFull(echoCli())
    const capture = await call(mount.routes, '/api/dsh-codegraph/default-path')
    expect(capture.status).toBe(200)
    expect(capture.body?.bridge).toMatchObject({ state: 'ready', registeredTools: 1 })
    const tools = capture.body?.mcpTools as { tools?: number; reason?: string; nextStep?: string } | undefined
    expect(tools?.tools).toBe(1)
    expect(tools?.nextStep).toBeUndefined()
    expect(String(tools?.reason)).toContain('MCP bridge')
    expect(capture.body?.migration).toMatchObject({ status: expect.any(String), changed: expect.any(Boolean) })
    for (const key of ['mcpScope', 'effectiveMcpScope', 'mcpScopeReason', 'followSession', 'sessionPath', 'mcpOnDemand', 'maxMcpProcesses', 'idleRecycleMinutes', 'recommendedMaxMcpProcesses', 'agentMounts', 'sharedConnections', 'mcp', 'manageEnabled']) {
      expect(capture.body, key + ' 不应再出现').not.toHaveProperty(key)
    }
  })

  it('bridge failed：mcpTools.tools=0，reason 带错误、nextStep 指向日志/重试', async () => {
    const mount = mountFull(echoCli())
    setBridgeState({ state: 'failed', tools: [], registeredTools: 0, error: 'upstream down' })
    const capture = await call(mount.routes, '/api/dsh-codegraph/default-path')
    expect(capture.body?.bridge).toMatchObject({ state: 'failed', registeredTools: 0, error: 'upstream down' })
    const tools = capture.body?.mcpTools as { tools?: number; reason?: string; nextStep?: string } | undefined
    expect(tools?.tools).toBe(0)
    expect(String(tools?.reason)).toContain('upstream down')
    expect(String(tools?.nextStep)).toContain('日志')
  })

  it('mcpIntegration=false：POST /settings 停止 bridge，mcpTools 说明已关闭', async () => {
    const mount = mountFull(echoCli())
    await waitFor(() => bridgeMock.starts >= 1)
    const capture = await call(mount.routes, '/api/dsh-codegraph/settings', { method: 'POST', body: { mcpIntegration: false } })
    expect(capture.status).toBe(200)
    expect(capture.body?.mcpIntegration).toBe(false)
    expect(bridgeMock.stops).toBeGreaterThan(0)
    const tools = capture.body?.mcpTools as { tools?: number; reason?: string } | undefined
    expect(tools?.tools).toBe(0)
    expect(String(tools?.reason)).toContain('mcpIntegration=false')
  })
})

describe('GUI 当前项目（/default-path）与旧 /follow 删除', () => {
  it('GET 只回 GUI 当前项目与 bridge 状态字段，旧字段缺席', async () => {
    const mount = mountFull(echoCli(), { defaultPath: project })
    const capture = await call(mount.routes, '/api/dsh-codegraph/default-path')
    expect(capture.status).toBe(200)
    expect(capture.body).toMatchObject({
      ok: true,
      defaultPath: project,
      effectivePath: project,
      mcpIntegration: true,
      autoIndex: true,
      announceToAgent: true,
      usageGuidance: true,
    })
    expect(capture.body).toHaveProperty('bridge')
    expect(capture.body).toHaveProperty('mcpTools')
    expect(capture.body).toHaveProperty('migration')
    for (const key of ['followSession', 'sessionPath', 'effectiveMcpScope', 'mcpScope', 'agentMounts', 'sharedConnections']) {
      expect(capture.body).not.toHaveProperty(key)
    }
  })

  it('POST 接受未索引目录且不触发 bridge 启停/迁移', async () => {
    const mount = mountFull(echoCli())
    const initial = await call(mount.routes, '/api/dsh-codegraph/default-path')
    expect(initial.status).toBe(200)
    await waitFor(() => bridgeMock.starts >= 1)
    const startsBefore = bridgeMock.starts
    const stopsBefore = bridgeMock.stops
    const fresh = mkdtempSync(join(sandbox, 'default-path-fresh-'))
    const capture = await call(mount.routes, '/api/dsh-codegraph/default-path', { method: 'POST', body: { path: fresh } })
    expect(capture.status).toBe(200)
    expect(capture.body?.defaultPath).toBe(fresh)
    expect(capture.body?.effectivePath).toBe(fresh)
    expect(capture.body?.indexed).toBe(false)
    expect(capture.body?.persisted).toBe(true)
    expect(mount.updates.at(-1)).toMatchObject({ defaultPath: fresh })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(bridgeMock.starts).toBe(startsBefore)
    expect(bridgeMock.stops).toBe(stopsBefore)
  })

  it('POST 目录不存在/不是目录 400，空 path 400', async () => {
    const mount = mountFull(echoCli())
    const missing = await call(mount.routes, '/api/dsh-codegraph/default-path', { method: 'POST', body: { path: join(sandbox, 'no-such-default-') } })
    expect(missing.status).toBe(400)
    expect(String(missing.body?.error)).toContain('路径不存在')
    const notDir = await call(mount.routes, '/api/dsh-codegraph/default-path', { method: 'POST', body: { path: someFile } })
    expect(notDir.status).toBe(400)
    expect(String(notDir.body?.error)).toContain('路径不是目录')
    const empty = await call(mount.routes, '/api/dsh-codegraph/default-path', { method: 'POST', body: { path: '  ' } })
    expect(empty.status).toBe(400)
  })

  it('POST 只更新 defaultPath，不重置其他 settings 键', async () => {
    const mount = mountFull(echoCli())
    await waitFor(() => mount.sections.size === 2)
    const set = await call(mount.routes, '/api/dsh-codegraph/settings', {
      method: 'POST',
      body: { mcpIntegration: true, announceToAgent: false, usageGuidance: false },
    })
    expect(set.status).toBe(200)
    const fresh = indexedProject('default-path-preserve-')
    const pinned = await call(mount.routes, '/api/dsh-codegraph/default-path', { method: 'POST', body: { path: fresh } })
    expect(pinned.status).toBe(200)
    expect(pinned.body?.defaultPath).toBe(fresh)
    expect(pinned.body?.announceToAgent).toBe(false)
    expect(pinned.body?.usageGuidance).toBe(false)
    expect(pinned.body?.mcpIntegration).toBe(true)
    const after = await call(mount.routes, '/api/dsh-codegraph/default-path')
    expect(after.body?.announceToAgent).toBe(false)
    expect(after.body?.usageGuidance).toBe(false)
    expect(after.body?.mcpIntegration).toBe(true)
  })

  it('旧路由 /follow、/agents、/summary/processes、/summary/processes/close 已删除', () => {
    const routes = mountRoutes(echoCli())
    for (const path of ['/api/dsh-codegraph/follow', '/api/dsh-codegraph/agents', '/api/dsh-codegraph/summary/processes', '/api/dsh-codegraph/summary/processes/close']) {
      expect(routes.get(path), path + ' 应已删除').toBeUndefined()
    }
  })
})


/* ------------------------------------------------------------------ *
 * 0.4.2 修复回归（CG01 / CG02 / CG05 / CG07 / CG09 / CG10 / CG25 / CG27）
 * ------------------------------------------------------------------ */

describe('CG01：POST body 畸形/非对象一律 400，不再静默改用默认项目', () => {
  it('sync / index / init / default-path / settings 都拒收', async () => {
    const routes = mountRoutes(echoCli())
    for (const route of ['sync', 'index', 'init', 'default-path', 'settings']) {
      const malformed = await call(routes, `/api/dsh-codegraph/${route}`, { method: 'POST', rawBody: '{oops' })
      expect(malformed.status, route).toBe(400)
      expect(String(malformed.body?.error)).toContain('invalid JSON body')
      const array = await call(routes, `/api/dsh-codegraph/${route}`, { method: 'POST', rawBody: '[1,2]' })
      expect(array.status, route).toBe(400)
    }
  })

  it('空对象仍是合法的「用户没指定路径」——走默认项目', async () => {
    const dir = indexedProject('cg01-default-sync-')
    const routes = mountRoutes(echoCli(), { defaultPath: dir })
    const capture = await call(routes, '/api/dsh-codegraph/sync', { method: 'POST', body: {} })
    expect(capture.status).toBe(200)
    expect(String(capture.body?.output)).toContain(JSON.stringify(['sync', '--', dir]))
  })
})

describe('CG02：路由层的祖先口径', () => {
  /** 造一个已索引的「仓库」与其子目录。 */
  function repoWithSub(): { root: string; sub: string } {
    const root = mkdtempSync(join(sandbox, 'cg02-root-'))
    writeIndexDatabase(root)
    const sub = join(root, 'packages', 'app')
    mkdirSync(sub, { recursive: true })
    return { root, sub }
  }

  it('「设为默认项目」只按传入路径保存 GUI 当前项目，不做索引根归一化', async () => {
    const { root, sub } = repoWithSub()
    const mount = mountFull(echoCli(), { defaultPath: project })
    const capture = await call(mount.routes, '/api/dsh-codegraph/default-path', { method: 'POST', body: { path: sub } })
    expect(capture.status).toBe(200)
    expect(capture.body?.defaultPath).toBe(sub)
    expect(capture.body?.effectivePath).toBe(sub)
    expect(capture.body?.indexed).toBe(true)
    expect(mount.updates.at(-1)).toMatchObject({ defaultPath: sub })
    expect(root).not.toBe(sub)
  })

  it('/default-path 的 GET 只把 GUI 当前项目当查询/汇总目标，不触发 MCP 或跟随', async () => {
    const { root, sub } = repoWithSub()
    const mount = mountFull(echoCli(), { defaultPath: sub })
    const capture = await call(mount.routes, '/api/dsh-codegraph/default-path')
    expect(capture.status).toBe(200)
    expect(capture.body?.defaultPath).toBe(sub)
    expect(capture.body?.effectivePath).toBe(sub)
    expect(capture.body?.indexed).toBe(true)
    expect(capture.body?.sessionPath).toBeUndefined()
    expect(root).not.toBe(sub)
  })

  it('子目录里点「初始化索引」→ 409（祖先已有索引，不再诱导嵌套 init）', async () => {
    const { sub } = repoWithSub()
    const routes = mountRoutes(echoCli())
    const capture = await call(routes, '/api/dsh-codegraph/init', { method: 'POST', body: { path: sub } })
    expect(capture.status).toBe(409)
    expect(String(capture.body?.error)).toContain('祖先')
  })
})

describe('CG05：超时/取消的兜底', () => {
  it('请求断连（res close 且未写完）会中止正在跑的索引命令（CG30）', async () => {
    const dir = indexedProject('cg30-disconnect-')
    const routes = mountRoutes(statusSleepCli(), { indexTimeoutMs: 10_000 })
    let fireClose: (() => void) | undefined
    const capture = fakeRes((event, listener) => {
      if (event === 'close') fireClose = listener
    })
    const pending = routes.get('/api/dsh-codegraph/index')!.handler(
      fakeReq({ method: 'POST', body: { path: dir } }),
      capture.res,
    )
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(fireClose, '路由应在 res 上注册 close 监听').toBeTypeOf('function')
    fireClose?.()
    await pending
    expect(capture.status).toBe(500)
    expect(String(capture.body?.error)).toContain('已取消')
  })

  it('POST /cancel 能取消登记中的索引命令；空表时 cancelled=0', async () => {
    const dir = indexedProject('cg05-cancel-')
    const routes = mountRoutes(statusSleepCli(), { indexTimeoutMs: 10_000 })
    const capture = fakeRes()
    const pending = routes.get('/api/dsh-codegraph/index')!.handler(fakeReq({ method: 'POST', body: { path: dir } }), capture.res)
    await new Promise((resolve) => setTimeout(resolve, 80))
    const cancel = await call(routes, '/api/dsh-codegraph/cancel', { method: 'POST', body: { path: dir } })
    expect(cancel.status).toBe(200)
    expect(cancel.body?.cancelled).toBe(1)
    await pending
    expect(capture.status).toBe(500)
    expect(String(capture.body?.error)).toContain('已取消')
    const again = await call(routes, '/api/dsh-codegraph/cancel', { method: 'POST', body: { path: dir } })
    expect(again.body?.cancelled).toBe(0)
  })

  it('CG52：uninit 在子目录发起时，按「卡片发的那个路径」也能取消（且只算一次）', async () => {
    // uninit 的 CLI cwd 用**索引根**（CG02），但卡片「取消」发的是它输入框里的路径——
    // 只登记根的话，用户在 monorepo 子目录上点取消会拿到 cancelled=0，界面却照样说
    // 「已发送取消请求」。所以两个键都登记；`cancelled` 再按 controller 去重。
    const root = indexedProject('cg52-root-')
    const sub = join(root, 'packages', 'sub')
    mkdirSync(sub, { recursive: true })
    const routes = mountRoutes(statusSleepCli(), { indexTimeoutMs: 10_000 })

    const capture = fakeRes()
    const pending = routes.get('/api/dsh-codegraph/uninit')!.handler(fakeReq({ method: 'POST', body: { path: sub } }), capture.res)
    await new Promise((resolve) => setTimeout(resolve, 80))
    const bySubdir = await call(routes, '/api/dsh-codegraph/cancel', { method: 'POST', body: { path: sub } })
    expect(bySubdir.status).toBe(200)
    expect(bySubdir.body?.cancelled).toBe(1)
    await pending
    expect(String(capture.body?.error)).toContain('已取消')

    // 不带 path（= 全部）：同一次运行登记在两个键下，只能算 1 次
    const capture2 = fakeRes()
    const pending2 = routes.get('/api/dsh-codegraph/uninit')!.handler(fakeReq({ method: 'POST', body: { path: sub } }), capture2.res)
    await new Promise((resolve) => setTimeout(resolve, 80))
    const all = await call(routes, '/api/dsh-codegraph/cancel', { method: 'POST', body: {} })
    expect(all.body?.cancelled).toBe(1)
    await pending2
  })

  it('CG53：/cancel 的畸形 body 回 400，且**没有**顺手取消任何运行', async () => {
    // 以前 /cancel 用裸 readBody，把「body 没读出来」当成「没指定 path」→ 一个被截断的
    // `{path:"x"}` 会**升级**成「取消全部」，把别的项目正在跑的索引一起杀掉。
    const dir = indexedProject('cg53-bad-body-')
    const routes = mountRoutes(statusSleepCli(), { indexTimeoutMs: 10_000 })
    const capture = fakeRes()
    const pending = routes.get('/api/dsh-codegraph/index')!.handler(fakeReq({ method: 'POST', body: { path: dir } }), capture.res)
    await new Promise((resolve) => setTimeout(resolve, 80))
    const bad = await call(routes, '/api/dsh-codegraph/cancel', { method: 'POST', rawBody: '{"path":' })
    expect(bad.status).toBe(400)
    expect(String(bad.body?.error)).toContain('invalid JSON body')
    // 运行还在（证明 400 那一步没有把全部杀掉）：合法 body 才取消
    const ok = await call(routes, '/api/dsh-codegraph/cancel', { method: 'POST', body: { path: dir } })
    expect(ok.body?.cancelled).toBe(1)
    await pending
    expect(String(capture.body?.error)).toContain('已取消')
  })

  it('CG53：`{}`（合法 JSON、未指定 path）仍然 = 取消全部', async () => {
    const dir = indexedProject('cg53-cancel-all-')
    const routes = mountRoutes(statusSleepCli(), { indexTimeoutMs: 10_000 })
    const capture = fakeRes()
    const pending = routes.get('/api/dsh-codegraph/index')!.handler(fakeReq({ method: 'POST', body: { path: dir } }), capture.res)
    await new Promise((resolve) => setTimeout(resolve, 80))
    const all = await call(routes, '/api/dsh-codegraph/cancel', { method: 'POST', body: {} })
    expect(all.status).toBe(200)
    expect(all.body?.cancelled).toBe(1)
    await pending
  })

  it('CG54：探测尚未落地时 /diagnose 会补一次探测，报告给出确定结论', async () => {
    // `--version` 故意慢：让「挂载期探测仍在途」这个窗口稳定可复现。
    // 补探测之前，报告里会是 `CLI 探测：尚未探测`——正是注释说「给一个空字段等于让
    // 提问者再猜一轮」要避免的那种状态（README 也一直写着「它可能补跑一次探测」）。
    const slowProbe = stubCli('cg54-slow-cli', 'setTimeout(() => { console.log("1.6.0") }, 700)')
    const routes = mountRoutes(slowProbe, { announceToAgent: false, usageGuidance: false })
    const capture = await call(routes, '/api/dsh-codegraph/diagnose', {
      method: 'GET',
      url: '/api/dsh-codegraph/diagnose?path=' + encodeURIComponent(project),
    })
    expect(capture.status).toBe(200)
    const report = String(capture.body?.report)
    expect(report, '补探测之后不该再是「尚未探测」').not.toContain('尚未探测')
    expect(report).toContain('CLI 探测：可用')
  })
})

describe('CG09/CG10：查询族路由的 argv 与参数校验', () => {
  it('位置参数前带 -- 终止符；node 刻意不带 --json（CG27 钉住）', async () => {
    const routes = mountRoutes(echoCli())
    const pathParam = `path=${encodeURIComponent(project)}`
    const query = await call(routes, '/api/dsh-codegraph/query', { url: `/api/dsh-codegraph/query?q=-abc&${pathParam}` })
    expect(query.status).toBe(200)
    expect(String(query.body?.raw)).toContain(JSON.stringify(['query', '--json', '--path', project, '--limit', '10', '--', '-abc']))
    const callers = await call(routes, '/api/dsh-codegraph/callers', { url: `/api/dsh-codegraph/callers?symbol=-h&${pathParam}` })
    expect(String(callers.body?.raw)).toContain(JSON.stringify(['callers', '--json', '--path', project, '--', '-h']))
    const callees = await call(routes, '/api/dsh-codegraph/callees', { url: `/api/dsh-codegraph/callees?symbol=-h&${pathParam}` })
    expect(String(callees.body?.raw)).toContain(JSON.stringify(['callees', '--json', '--path', project, '--', '-h']))
    const impact = await call(routes, '/api/dsh-codegraph/impact', { url: `/api/dsh-codegraph/impact?symbol=x&depth=3&${pathParam}` })
    expect(String(impact.body?.raw)).toContain(JSON.stringify(['impact', '--json', '--path', project, '--depth', '3', '--', 'x']))
    const node = await call(routes, '/api/dsh-codegraph/node', { url: `/api/dsh-codegraph/node?name=y&${pathParam}` })
    expect(String(node.body?.raw)).toContain(JSON.stringify(['node', '--path', project, '--', 'y']))
    expect(String(node.body?.raw)).not.toContain('--json')
  })

  it('limit/depth 非法值 400；limit 上限钳到 10000', async () => {
    const routes = mountRoutes(echoCli())
    const pathParam = `path=${encodeURIComponent(project)}`
    for (const bad of ['-1', '0', 'abc']) {
      expect((await call(routes, '/api/dsh-codegraph/query', { url: `/api/dsh-codegraph/query?q=x&limit=${bad}&${pathParam}` })).status).toBe(400)
      expect((await call(routes, '/api/dsh-codegraph/impact', { url: `/api/dsh-codegraph/impact?symbol=x&depth=${bad}&${pathParam}` })).status).toBe(400)
    }
    // depth 不做上限钳制（CLI 自己夹到 10，实测）；limit 钳住，避免 99999999999 的静默空结果
    const huge = await call(routes, '/api/dsh-codegraph/query', { url: `/api/dsh-codegraph/query?q=x&limit=99999999999&${pathParam}` })
    expect(huge.status).toBe(200)
    expect(String(huge.body?.raw)).toContain('"--limit","10000"')
  })

  it('路径不存在 → 400（CLI 对不存在的路径会静默回空结果）', async () => {
    const routes = mountRoutes(echoCli())
    const missing = `path=${encodeURIComponent(join(sandbox, 'no-such-dir-cg10'))}`
    for (const route of ['status', 'query?q=x', 'callers?symbol=x', 'callees?symbol=x', 'impact?symbol=x', 'node?name=x']) {
      const sep = route.includes('?') ? '&' : '?'
      const capture = await call(routes, `/api/dsh-codegraph/${route.split('?')[0]}`, { url: `/api/dsh-codegraph/${route}${sep}${missing}` })
      expect(capture.status, route).toBe(400)
      expect(String(capture.body?.error)).toContain('路径不存在')
    }
  })
})

describe('CG25：并存实例（同名不同 id）的设置互不串台', () => {
  it('第二份实例写 settings，第一份实例的路由读到的是自己的值', async () => {
    const first = mountFull(echoCli())
    const second = mountFull(echoCli())
    await call(second.routes, '/api/dsh-codegraph/settings', { method: 'POST', body: { usageGuidance: false } })
    const firstState = await call(first.routes, '/api/dsh-codegraph/default-path')
    expect(firstState.body?.usageGuidance).toBe(true)
    const secondState = await call(second.routes, '/api/dsh-codegraph/default-path')
    expect(secondState.body?.usageGuidance).toBe(false)
  })
})

describe('CG27：query/callers/callees/impact/node 的三态覆盖', () => {
  it('缺参 400 / 正常 200', async () => {
    const routes = mountRoutes(echoCli())
    expect((await call(routes, '/api/dsh-codegraph/query')).status).toBe(400)
    expect((await call(routes, '/api/dsh-codegraph/callers')).status).toBe(400)
    expect((await call(routes, '/api/dsh-codegraph/callees')).status).toBe(400)
    expect((await call(routes, '/api/dsh-codegraph/impact')).status).toBe(400)
    expect((await call(routes, '/api/dsh-codegraph/node')).status).toBe(400)
    const pathParam = `path=${encodeURIComponent(project)}`
    for (const route of ['query?q=ok', 'callers?symbol=ok', 'callees?symbol=ok', 'impact?symbol=ok', 'node?name=ok']) {
      const capture = await call(routes, `/api/dsh-codegraph/${route.split('?')[0]}`, { url: `/api/dsh-codegraph/${route}&${pathParam}` })
      expect(capture.status, route).toBe(200)
    }
  })

  it('CLI 非零退出 → 500 且 stderr 原文可见', async () => {
    const failing = stubCli('exit-cli-cg27', 'console.error("boom-cg27"); process.exit(3)')
    const routes = mountRoutes(failing)
    const capture = await call(routes, '/api/dsh-codegraph/query', { url: `/api/dsh-codegraph/query?q=x&path=${encodeURIComponent(project)}` })
    expect(capture.status).toBe(500)
    expect(String(capture.body?.error)).toContain('boom-cg27')
  })

  it('node 的 file 参数以 - 开头 → 400（commander 会把它当值吃掉）', async () => {
    const routes = mountRoutes(echoCli())
    const capture = await call(routes, '/api/dsh-codegraph/node', { url: `/api/dsh-codegraph/node?name=x&file=-weird&path=${encodeURIComponent(project)}` })
    expect(capture.status).toBe(400)
    expect(String(capture.body?.error)).toContain('file 不能以 - 开头')
  })
})

/* ------------------------------------------------------------------ *
 * P1-b：诊断包（GET /diagnose）
 *
 * 这个路由的价值全在「原文」上——CLI 探测失败的实测原因、补丁区块的形状、
 * daemon 登记的 pid 与版本、最近一次 CLI 失败。所以测的重点是「该有的段落都在、
 * 该带的原因都带出来了」，外加两条纪律：**只认 GET + 回环**，以及**补丁值必须脱敏**
 * （它会被贴进 issue，而同一份文件里还有别的 MCP 服务器的 token）。
 * ------------------------------------------------------------------ */

describe('P1-b：诊断包（GET /diagnose）', () => {
  it('汇总各段落：版本/平台、探测原文、索引状态、MCP bridge、迁移、daemon、最近失败', async () => {
    const indexed = indexedProject('diagnose-indexed-')
    const mount = mountFull(echoCli(), { defaultPath: indexed })
    await waitFor(async () => (await call(mount.routes, '/api/dsh-codegraph/default-path')).body?.cliAvailable === true)

    const capture = await call(mount.routes, '/api/dsh-codegraph/diagnose', {
      url: `/api/dsh-codegraph/diagnose?path=${encodeURIComponent(indexed)}`,
    })
    expect(capture.status).toBe(200)
    const report = String(capture.body?.report ?? '')
    expect(report).not.toBe('')
    // 首行要能回答「你装的是哪个版本 / 什么平台」
    expect(report).toContain('@hyzyn/dsh-codegraph')
    expect(report).toContain(process.platform)
    // CLI 与索引
    expect(report).toContain('CLI 探测：可用')
    expect(report).toContain(echoCli())
    expect(report).toContain(`索引状态：indexed`)
    // bridge / 迁移 / 补丁区块（不再有旧托管行报告）
    expect(report).toContain('MCP bridge')
    expect(report).toContain('迁移：status=')
    expect(report).toContain('阻断原因：')
    expect(report).not.toContain('托管行')
    expect(report).toContain('cordis.patch.yml')
    expect(capture.body?.bridge).toMatchObject({ state: 'ready', registeredTools: 1 })
    expect(capture.body?.migration).toMatchObject({ status: expect.any(String) })
    expect(capture.body).not.toHaveProperty('blockedReason')
    // daemon 段落：本机 sandbox 里没有 ~/.codegraph，要如实说「不存在」而不是省略
    expect(report).toContain('daemon')
    // 没有失败记录时也要给出这句，而不是空着（空着会被读成「没这一项」）
    expect(report).toContain('没有失败记录')
    // 路径是原文，不做「友好化」裁剪
    expect(report).toContain(indexed)
  })

  it('探测不可用时带出实测原文（含被探测的命令名）', async () => {
    const mount = mountFull(missingCli())
    await waitFor(async () => (await call(mount.routes, '/api/dsh-codegraph/default-path')).body?.cliAvailable === false)
    const capture = await call(mount.routes, '/api/dsh-codegraph/diagnose')
    const report = String(capture.body?.report ?? '')
    expect(report).toContain('CLI 探测：不可用')
    expect(report).toContain('实测原因：')
    expect(report).toContain('no-such-codegraph-cli')
  })

  it('最近一次 CLI 失败被记进诊断包（含 kind 与路径）', async () => {
    const failing = stubCli('exit-cli-diagnose', 'console.error("diag-boom"); process.exit(4)')
    const mount = mountFull(failing)
    const failed = await call(mount.routes, '/api/dsh-codegraph/query', {
      url: `/api/dsh-codegraph/query?q=x&path=${encodeURIComponent(project)}`,
    })
    expect(failed.status).toBe(500)

    const capture = await call(mount.routes, '/api/dsh-codegraph/diagnose')
    const report = String(capture.body?.report ?? '')
    expect(report).toContain('最近一次 CLI 失败')
    expect(report).toContain('diag-boom')
    expect(report).toContain('[cli]')
    expect(report).toContain(project)
  })

  it('补丁区块按【键名】脱敏：要看的键留值，凭据键的值连子树一起抹掉', async () => {
    // 写一份带别家服务器凭据的补丁。诊断包会被贴进 issue，同一份文件里的 token
    // 绝不能跟着出去；但 serverName / cwd / command 这些**正是排查要看的东西**，
    // 一并不许糊掉（第一版按「值一律替换」写，真机跑一遍才发现没法排障）。
    const secret = 'sk-live-DO-NOT-LEAK-abcdef'
    const envSecret = 'top-secret-env-value'
    writeFileSync(join(dshHome, 'cordis.patch.yml'), [
      '# --- dsh-mcp-config managed (auto-generated; do not edit) ---',
      '- insert:',
      '    - id: other-mcp',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: other',
      '        transport: stdio',
      '        command: /usr/local/bin/other',
      '        cwd: /Users/someone/project',
      '        url: https://example.test/mcp?token=' + secret,
      '        headers:',
      `          authorization: Bearer ${secret}`,
      '          x-trace: plain-value',
      '        env:',
      `          OTHER_API_KEY: ${envSecret}`,
      '        args:',
      '          - serve',
      '          - --mcp',
      '# --- end dsh-mcp-config managed ---',
      '',
    ].join('\n'))
    try {
      const mount = mountFull(echoCli())
      await waitFor(async () => (await call(mount.routes, '/api/dsh-codegraph/default-path')).body?.cliAvailable === true)
      const capture = await call(mount.routes, '/api/dsh-codegraph/diagnose')
      const report = String(capture.body?.report ?? '')

      // 形状与可排查的键：看得到
      expect(report).toContain('dsh-mcp 卡片区块')
      expect(report).toContain('serverName: other')
      expect(report).toContain('command: /usr/local/bin/other')
      expect(report).toContain('cwd: /Users/someone/project')
      expect(report).toContain('- serve')
      // 凭据：一个字节都不能漏——含 url 的查询串、headers 值、env 值
      expect(report).not.toContain(secret)
      expect(report).not.toContain(envSecret)
      expect(report).not.toContain('plain-value')
      expect(report).toContain('<redacted>')
      // 键名本身不是凭据，且「配了哪些 header / 哪些环境变量」正是排查要看的，
      // 所以名字留下、值抹掉（与 `env` dump 的惯例一致）
      expect(report).toContain('headers:')
      expect(report).toContain('authorization:')
      expect(report).toContain('env:')
      expect(report).toContain('OTHER_API_KEY:')
    } finally {
      rmSync(join(dshHome, 'cordis.patch.yml'), { force: true })
    }
  })

  it('daemon 段落：登记、陈旧 pid 判定、日志只取尾部', async () => {
    // 真机实测的形状（本机 ~/.codegraph）：`daemon.pid` 记的 pid 早已 ESRCH，而
    // `daemons/<hash>.json` 里还留着按项目的第二个实例——「一次被强杀的 index
    // 留下的坏锁」就长这样，所以这两条都要能看见。
    //
    // 日志用 5 万行：确认读的是**尾部**（只取最后 N 行），而不是把整份读进来。
    const fakeHome = mkdtempSync(join(sandbox, 'fake-home-'))
    const codegraphHome = join(fakeHome, '.codegraph')
    mkdirSync(join(codegraphHome, 'daemons'), { recursive: true })
    const deadPid = 2147483646 // 不可能存在的 pid
    writeFileSync(join(codegraphHome, 'daemon.pid'), JSON.stringify({ pid: deadPid, version: '1.5.0', socketPath: join(codegraphHome, 'daemon.sock') }))
    writeFileSync(join(codegraphHome, 'daemons', 'aaa.json'), JSON.stringify({ root: '/repo-x', pid: process.pid, version: '1.6.0' }))
    writeFileSync(join(codegraphHome, 'daemons', 'bbb.json'), JSON.stringify({ root: '/repo-y', pid: deadPid, version: '1.6.0' }))
    const logLines = Array.from({ length: 50000 }, (_, i) => `log line ${i}`)
    writeFileSync(join(codegraphHome, 'daemon.log'), logLines.join('\n'))

    const originalHome = process.env.HOME
    const originalUserProfile = process.env.USERPROFILE
    process.env.HOME = fakeHome
    // Windows：`os.homedir()` 读 **USERPROFILE**，根本不看 HOME。只设 HOME 的话这条
    // 用例在 windows-latest 上会去读**真实**的 ~/.codegraph，于是「daemon.pid: 存在」
    // 之类的断言全错（v0.1.41 的 CI 实测：本文件唯一一条 Windows 失败）。
    process.env.USERPROFILE = fakeHome
    try {
      const mount = mountFull(echoCli())
      await waitFor(async () => (await call(mount.routes, '/api/dsh-codegraph/default-path')).body?.cliAvailable === true)
      const capture = await call(mount.routes, '/api/dsh-codegraph/diagnose')
      const report = String(capture.body?.report ?? '')
      expect(report).toContain('daemon.pid: 存在')
      expect(report).toContain(`pid ${deadPid} 现在已不存在`)
      expect(report).toContain('daemons/: 2 个登记项')
      expect(report).toContain('root=/repo-x')
      expect(report).toContain('root=/repo-y')
      // 尾部 40 行：最后一行在、第一行不在
      expect(report).toContain('log line 49999')
      expect(report).not.toContain('log line 0\n')
      expect(report).not.toContain('log line 10000')
    } finally {
      if (originalHome === undefined) delete process.env.HOME
      else process.env.HOME = originalHome
      if (originalUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = originalUserProfile
    }
  })

  it('只认 GET + 回环来源', async () => {
    const routes = mountRoutes(echoCli())
    expect((await call(routes, '/api/dsh-codegraph/diagnose', { method: 'POST' })).status).toBe(405)
    const remote = await call(routes, '/api/dsh-codegraph/diagnose', { remoteAddress: '10.0.0.9' })
    expect(remote.status).toBe(403)
  })
})

/* ------------------------------------------------------------------ *
 * 项目注册表：宿主工作区自动同步
 *
 * 侧栏的「工作区」是用户已经加过的目录，项目列表不该再让他加第二次。判据一条：
 * 工作区里没有会话的目录，打开列表时也要在，来源标「宿主工作区」。
 * ------------------------------------------------------------------ */

describe('项目列表：宿主工作区自动同步', () => {
  it('工作区目录即使没有会话，也直接出现在列表里', async () => {
    const workspace = join(sandbox, 'workspace-a')
    mkdirSync(workspace, { recursive: true })
    const routes = mountRoutes(echoCli(), {}, [workspace])
    const capture = await call(routes, '/api/dsh-codegraph/summary/list')
    expect(capture.status).toBe(200)
    const list = (capture.body?.projects as Array<{ path: string, via: string }> | undefined) ?? []
    expect(list.find((item) => item.path === workspace)?.via).toBe('宿主工作区')
  })

  it('从列表移除工作区项目后，下一次自动同步不会再把它带回来', async () => {
    const workspace = join(sandbox, 'workspace-remove')
    mkdirSync(workspace, { recursive: true })
    const routes = mountRoutes(echoCli(), {}, [workspace])
    const listPaths = async () => {
      const capture = await call(routes, '/api/dsh-codegraph/summary/list')
      return ((capture.body?.projects as Array<{ path: string }> | undefined) ?? []).map((item) => item.path)
    }
    expect(await listPaths()).toContain(workspace)
    const removed = await call(routes, '/api/dsh-codegraph/summary/remove', {
      method: 'POST',
      body: { path: workspace },
    })
    expect(removed.status).toBe(200)
    expect(await listPaths()).not.toContain(workspace)
  })
})

/* ------------------------------------------------------------------ *
 * P1「索引生命周期」：解锁 + 过期信号（含自动重建的判定核心）
 * ------------------------------------------------------------------ */

describe('P1 索引生命周期：unlock 与过期信号', () => {
  it('unlock：走 `unlock -- <path>`，且目标必须真是目录', async () => {
    const routes = mountRoutes(echoCli())
    const ok = await call(routes, '/api/dsh-codegraph/unlock', { method: 'POST', body: { path: project } })
    expect(ok.status).toBe(200)
    expect(String(ok.body?.output)).toContain(JSON.stringify(['unlock', '--', project]))

    const missing = await call(routes, '/api/dsh-codegraph/unlock', { method: 'POST', body: { path: join(sandbox, 'no-such-unlock') } })
    expect(missing.status).toBe(400)
    expect(String(missing.body?.error)).toContain('路径不存在')
  })

  it('unlock：只认 POST + 回环，CLI 失败如实回报', async () => {
    const routes = mountRoutes(echoCli())
    expect((await call(routes, '/api/dsh-codegraph/unlock')).status).toBe(405)
    expect((await call(routes, '/api/dsh-codegraph/unlock', { method: 'POST', remoteAddress: '10.0.0.9' })).status).toBe(403)

    const failing = stubCli('unlock-fail-cli', 'console.error("lock is held by pid 123"); process.exit(2)')
    const bad = mountRoutes(failing)
    const capture = await call(bad, '/api/dsh-codegraph/unlock', { method: 'POST', body: { path: project } })
    expect(capture.status).toBe(500)
    expect(String(capture.body?.error)).toContain('lock is held by pid 123')
  })

  it('unlock：也接受不存在的锁（CLI 幂等，exit 0）', async () => {
    // 实测 codegraph 1.6.0：没锁时输出 "No stale lock files found" 且 exit 0
    const idle = stubCli('unlock-idle-cli', 'console.log("No stale lock files found — nothing to do")')
    const routes = mountRoutes(idle)
    const capture = await call(routes, '/api/dsh-codegraph/unlock', { method: 'POST', body: { path: project } })
    // 只在失败时打响应体（ROADMAP「测试稳定性：cli-route.test.ts 在 Windows 上的负载敏感」那条）：
    // 500 是 `run()` 失败的统称，原因（spawn 的 error 还是子进程非零退出）全在这一行体里，
    // 不打印的话下次再红还是只有「expected 500 to be 200」——
    // 这条用例的 stub 只 console.log、必然 exit 0，出现 500 就一定有话说。
    if (capture.status !== 200) console.error('unlock-idle 非 200，响应体：' + JSON.stringify(capture.body))
    expect(capture.status).toBe(200)
    expect(String(capture.body?.output)).toContain('No stale lock files')
  })
})

describe('P1 索引生命周期：staleReasonsFromStatus（自动重建的判定核心）', () => {
  it('只认 reindexRecommended 与提取器版本落后（CLI 版本差与 worktreeMismatch 不再触发重建）', () => {
    // 真实 status --json 的形状（本机 codegraph 1.6.0 实测）
    expect(staleReasonsFromStatus({
      initialized: true,
      version: '1.6.0',
      reindexRecommended: true,
      worktreeMismatch: true,
      index: {
        builtWithVersion: '1.1.1',
        builtWithExtractionVersion: 24,
        currentExtractionVersion: 25,
        reindexRecommended: true,
      },
    })).toEqual([
      'CLI 建议重建索引（reindexRecommended）',
      '索引的提取器版本 24 已落后于当前的 25',
    ])
    // 嵌套在 index.* 下的 reindexRecommended 同样要读到；仅 CLI 版本不同不算重建理由
    expect(staleReasonsFromStatus({
      version: '1.6.0',
      index: { reindexRecommended: true, builtWithVersion: '1.1.1' },
    })).toEqual(['CLI 建议重建索引（reindexRecommended）'])
    // worktreeMismatch 是边界问题（assertStatusRoot 拒绝），不混入自动重建原因
    expect(staleReasonsFromStatus({ initialized: true, version: '1.6.0', worktreeMismatch: { worktreeRoot: '/w', indexRoot: '/m' } })).toEqual([])
  })

  it('新鲜的索引：零信号（重建完的真实形状）', () => {
    // 这也是自动重建「做完就不再触发」的判据——写完重建后 status 长这样
    expect(staleReasonsFromStatus({
      initialized: true,
      version: '1.6.0',
      lastIndexed: '2026-09-22T05:28:00.708Z',
      index: {
        builtWithVersion: '1.6.0',
        builtWithExtractionVersion: 25,
        currentExtractionVersion: 25,
        reindexRecommended: false,
        state: 'complete',
      },
    })).toEqual([])
  })

  it('畸形 / 缺字段输入不抛错', () => {
    for (const bad of [null, undefined, 'nope', 42, {}, { index: 'not-an-object' }, { version: '1.6.0' }]) {
      expect(() => staleReasonsFromStatus(bad)).not.toThrow()
    }
    expect(staleReasonsFromStatus({})).toEqual([])
    // 版本相同不算过期（避免把「同版本」误报成需要重建）
    expect(staleReasonsFromStatus({ version: '1.6.0', index: { builtWithVersion: '1.6.0' } })).toEqual([])
    // 提取器版本相等也不算
    expect(staleReasonsFromStatus({ index: { builtWithExtractionVersion: 25, currentExtractionVersion: 25 } })).toEqual([])
  })
})

/** 边的 metadata 形态（取自真实索引：解析器把置信度与解析策略写进 edges.metadata） */
const EDGE_STRONG = '{"confidence":0.9,"resolvedBy":"import"}'
const EDGE_WEAK_UPDATE = '{"confidence":0.65,"resolvedBy":"instance-method"}'
const EDGE_WEAK_GET = '{"confidence":0.7,"resolvedBy":"exact-match"}'

describe('弱边判定（isWeakEdge）：看边的解析置信度，不看方法名', () => {
  it('instance-method / exact-match ≤0.7 与 fuzzy 算猜测；结构边、精确解析、framework 放行', () => {
    // 没有 confidence 的是结构边（接口→实现、implements、合成边）——图能连起来靠它，不是猜测
    expect(isWeakEdge(null)).toBe(false)
    expect(isWeakEdge('')).toBe(false)
    expect(isWeakEdge('{"synthesizedBy":"jsx-render","via":"X"}')).toBe(false)
    // 精确解析：按接收者类型/导入解析，方法真的在仓库里
    expect(isWeakEdge('{"confidence":0.9,"resolvedBy":"instance-method"}')).toBe(false)
    expect(isWeakEdge('{"confidence":0.85,"resolvedBy":"qualified-name"}')).toBe(false)
    expect(isWeakEdge('{"confidence":0.8,"resolvedBy":"instance-method"}')).toBe(false)
    // 按名字猜：全仓同名打分 0.65 / 唯一同名直接绑 0.7 / 裸名满仓匹配 0.7、0.4 / 模糊 0.5
    expect(isWeakEdge(EDGE_WEAK_UPDATE)).toBe(true)
    expect(isWeakEdge('{"confidence":0.7,"resolvedBy":"instance-method"}')).toBe(true)
    expect(isWeakEdge(EDGE_WEAK_GET)).toBe(true)
    expect(isWeakEdge('{"confidence":0.4,"resolvedBy":"exact-match"}')).toBe(true)
    expect(isWeakEdge('{"confidence":0.5,"resolvedBy":"fuzzy"}')).toBe(true)
    // framework 是框架约定推导（误报形态与按名打分不同）：刻意放行，收紧它属于另一件事
    expect(isWeakEdge('{"confidence":0.7,"resolvedBy":"framework"}')).toBe(false)
    // 脏数据不炸、也不误伤：解析不出来一律当强边（宁可漏标，不把真依赖说成猜的）
    expect(isWeakEdge('not json')).toBe(false)
    expect(isWeakEdge('null')).toBe(false)
    expect(isWeakEdge('{"confidence":"0.4"}')).toBe(false)
  })
})

/* ------------------------------------------------------------------ *
 * 统一项目解析 / 写前复核 / 队列取消 / bridgeWarning（独立路由工厂契约）
 * ------------------------------------------------------------------ */

interface DirectCallLog {
  clearCooldown: string[]
  invalidate: string[]
  watch: string[]
  unwatch: string[]
  failure: Array<{ kind: string; path: string; error: unknown }>
  notes: unknown[]
}

function mountDirectRoutes(
  command: string,
  options: {
    defaultPath?: string
    bridgeStatus?: Record<string, unknown>
    bridgeStatusHook?: () => { recoveryError?: string } | undefined
    assertAllowed?: (path: string) => void
  } = {},
) {
  const calls: DirectCallLog = { clearCooldown: [], invalidate: [], watch: [], unwatch: [], failure: [], notes: [] }
  const bridgeState = {
    status: { state: 'ready', tools: ['codegraph_explore'], registeredTools: 1, ...(options.bridgeStatus ?? {}) } as Record<string, unknown>,
  }
  const bridge = {
    status: () => bridgeState.status,
    async runMaintenance<T>(work: (signal?: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
      return work(signal)
    },
  }
  const operations = createOperationCoordinator({
    bridge: bridge as never,
    assertAllowed: options.assertAllowed,
  })
  const deps: ProjectRoutesDeps = {
    ctx: {} as never,
    cli: { command, cliTimeoutMs: 5_000, indexTimeoutMs: 5_000, indexForce: false },
    defaultPath: options.defaultPath ?? project,
    runtime: () => ({ current: { defaultPath: options.defaultPath ?? project } }),
    projects: { note: (path) => { calls.notes.push(path) } },
    operations,
    indexMaintenance: {
      clearCooldown: (path) => { calls.clearCooldown.push(path) },
      invalidate: (path) => { calls.invalidate.push(path) },
    },
    watchIndexedRoot: (candidate) => { calls.watch.push(candidate) },
    unwatchIndexedRoot: (root) => { calls.unwatch.push(root) },
    recordFailure: (kind, path, error) => { calls.failure.push({ kind, path, error }) },
    bridgeStatus: options.bridgeStatusHook ?? (() => bridgeState.status as { recoveryError?: string }),
  }
  const routes = new Map<string, CapturedRoute>()
  for (const route of createProjectRoutes(deps)) routes.set(route.path, route as unknown as CapturedRoute)
  return { routes, calls, operations, bridgeState }
}

/** 可阻塞的 stub：status 回对齐 projectPath 的真实形状；写命令含 blocker 时等 release。 */
function writeBlockingStub(name: string, blocker: string, logFile: string, releaseFile: string): string {
  const body = [
    // Windows 使用 CJS：require 必须以分号结尾，否则正文首行的 \`(async …\` 会被
    // ASI 解析成 \`require(...)(...)\`（2026-12-30 Windows CI 的 9 条失败）。
    POSIX ? "import fs from 'node:fs'" : "const fs = require('node:fs');",
    '(async () => {',
    '  const args = process.argv.slice(2)',
    `  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n')`,
    "  if (args[0] === 'status') {",
    '    ' + STATUS_JSON_LINE,
    '    return',
    '  }',
    `  if (args[0] !== 'status' && args.includes(${JSON.stringify(blocker)})) {`,
    '    const start = Date.now()',
    `    while (!fs.existsSync(${JSON.stringify(releaseFile)}) && Date.now() - start < 8000) {`,
    '      await new Promise((resolve) => setTimeout(resolve, 20))',
    '    }',
    '  }',
    '  console.log(JSON.stringify(args))',
    '})().catch((error) => { console.error(error); process.exit(1) })',
  ].join('\n')
  return writeStubCli(name, body)
}

function readLoggedArgs(logFile: string): string[][] {
  if (!existsSync(logFile)) return []
  const raw = readFileSync(logFile, 'utf8').trim()
  if (raw === '') return []
  return raw.split('\n').map((line) => JSON.parse(line) as string[])
}

/** 只取真实写命令（跳过路由写前/读前权威校验的 status）。 */
function readLoggedWriteArgs(logFile: string): string[][] {
  return readLoggedArgs(logFile).filter((args) => args[0] !== 'status')
}
/** 记录所有 argv 的 stub；status 用给定 JS 片段回包（对齐真实 CLI 语义）。 */
function loggedStatusCli(name: string, logFile: string, statusBody: string): string {
  return stubCli(name, [
    POSIX ? "import fs from 'node:fs'" : "const fs = require('node:fs');",
    'const args = process.argv.slice(2)',
    `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n')`,
    "if (args[0] === 'status') {",
    '  ' + statusBody,
    '} else {',
    '  console.log(JSON.stringify(args))',
    '}',
  ].join('\n'))
}

describe('统一项目解析：不借父仓、init 落 Git 根、假库与 linked worktree', () => {
  it('未初始化子仓且父仓有库：读查询/状态/写路由拒绝借父仓，init 落子仓 Git 根', async () => {
    const parent = realpathSync(mkdtempSync(join(sandbox, 'borrow-parent-')))
    mkdirSync(join(parent, '.git'))
    writeIndexDatabase(parent)
    const nested = join(parent, 'packages', 'sub')
    mkdirSync(join(nested, '.git'), { recursive: true })
    const deep = join(nested, 'src')
    mkdirSync(deep, { recursive: true })
    const logFile = join(sandbox, 'borrow-calls.log')
    const release = join(sandbox, 'borrow-release')
    const stub = writeBlockingStub('borrow-stub', '__never__', logFile, release)
    const h = mountDirectRoutes(stub)
    const param = `path=${encodeURIComponent(deep)}`
    for (const route of ['query?q=x', 'callers?symbol=x', 'callees?symbol=x', 'impact?symbol=x', 'node?name=x', 'files', 'explore?q=x', 'context?q=x']) {
      const sep = route.includes('?') ? '&' : '?'
      const out = await call(h.routes, `/api/dsh-codegraph/${route.split('?')[0]}`, { url: `/api/dsh-codegraph/${route}${sep}${param}` })
      expect(out.status, route).toBe(500)
      expect(String(out.body?.error), route).toMatch(/拒绝借用父仓库索引|没有自己的 CodeGraph 索引/)
    }
    // 状态：不启动 CLI（会借父仓），按本地未初始化返回，不展示父仓统计
    const status = await call(h.routes, '/api/dsh-codegraph/status', { url: `/api/dsh-codegraph/status?${param}` })
    expect(status.status).toBe(200)
    expect((status.body?.status as Record<string, unknown>).initialized).toBe(false)
    expect((status.body?.status as Record<string, unknown>).projectPath).toBe(deep)
    for (const route of ['sync', 'index']) {
      const out = await call(h.routes, `/api/dsh-codegraph/${route}`, { method: 'POST', body: { path: deep } })
      expect(out.status, route).toBe(500)
      expect(String(out.body?.error), route).toContain('没有可')
    }
    const uninit = await call(h.routes, '/api/dsh-codegraph/uninit', { method: 'POST', body: { path: deep } })
    expect(uninit.status).toBe(409)
    expect(String(uninit.body?.error)).toContain('没有可撤销的索引')
    // 以上读/写预检都不应拉起 CLI
    expect(readLoggedArgs(logFile)).toEqual([])
    // 手动 init 落到子仓自己的 Git 根（不是请求子目录，也不是父仓）
    const init = await call(h.routes, '/api/dsh-codegraph/init', { method: 'POST', body: { path: deep } })
    expect(init.status).toBe(200)
    expect(init.body?.path).toBe(nested)
    expect(init.body?.indexed).toBe(true)
    expect(readLoggedArgs(logFile)).toEqual([['init', '--yes', '--local-only', '--', nested]])
    expect(h.calls.watch).toContain(nested)
    expect(h.calls.invalidate).toContain(deep)
  })

  it('linked worktree 无自有索引：读查询/状态不借主仓，init 落 worktree 根', async () => {
    const worktree = realpathSync(mkdtempSync(join(sandbox, 'linked-wt-')))
    writeFileSync(join(worktree, '.git'), 'gitdir: /somewhere/else\n')
    const h = mountDirectRoutes(echoCli())
    const query = await call(h.routes, '/api/dsh-codegraph/query', {
      url: `/api/dsh-codegraph/query?q=x&path=${encodeURIComponent(worktree)}`,
    })
    expect(query.status).toBe(500)
    expect(String(query.body?.error)).toContain('拒绝借用主仓库')
    const status = await call(h.routes, '/api/dsh-codegraph/status', {
      url: `/api/dsh-codegraph/status?path=${encodeURIComponent(worktree)}`,
    })
    expect(status.status).toBe(200)
    expect((status.body?.status as Record<string, unknown>).initialized).toBe(false)
    const init = await call(h.routes, '/api/dsh-codegraph/init', { method: 'POST', body: { path: worktree } })
    expect(init.status).toBe(200)
    expect(init.body?.path).toBe(worktree)
    expect(String(init.body?.output)).toContain(JSON.stringify(['init', '--yes', '--local-only', '--', worktree]))
  })

  it('假库（零字节/短于 SQLite 文件头）：status 不采信 CLI initialized:true，写路由拒绝', async () => {
    const fake = realpathSync(mkdtempSync(join(sandbox, 'fake-db-')))
    mkdirSync(join(fake, '.codegraph'), { recursive: true })
    writeFileSync(join(fake, '.codegraph', 'codegraph.db'), Buffer.alloc(40))
    const logFile = join(sandbox, 'fake-status.log')
    const stub = writeStubCli('fake-status-cli', [
      POSIX ? "import fs from 'node:fs'" : "const fs = require('node:fs');",
      'const args = process.argv.slice(2)',
      `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n')`,
      "if (args[0] === 'status') { console.log(JSON.stringify({ initialized: true, projectPath: args[args.length - 1], version: '1.6.0', lastIndexed: null })) }",
      'else console.log(JSON.stringify(args))',
    ].join('\n'))
    const h = mountDirectRoutes(stub)
    const status = await call(h.routes, '/api/dsh-codegraph/status', { url: `/api/dsh-codegraph/status?path=${encodeURIComponent(fake)}` })
    expect(status.status).toBe(200)
    const local = status.body?.status as Record<string, unknown>
    expect(local.initialized).toBe(false)
    expect(local.projectPath).toBe(fake)
    expect(String(status.body?.raw)).toContain('\"initialized\":false')
    const index = await call(h.routes, '/api/dsh-codegraph/index', { method: 'POST', body: { path: fake } })
    expect(index.status).toBe(500)
    expect(String(index.body?.error)).toContain('没有可重建的索引')
    const uninit = await call(h.routes, '/api/dsh-codegraph/uninit', { method: 'POST', body: { path: fake } })
    expect(uninit.status).toBe(409)
    expect(String(uninit.body?.error)).toContain('没有可撤销的索引')
    // 假库上的写预检与 uninit 都在解析阶段拒绝，不再启动 CLI（只有 /status 那一次）
    expect(readLoggedArgs(logFile)).toHaveLength(1)
    expect(h.calls.invalidate).toContain(fake)
  })

  it('status 校验：CLI projectPath 不符或 worktreeMismatch 时回本地未初始化并保留边界信息', async () => {
    const dir = realpathSync(mkdtempSync(join(sandbox, 'status-mismatch-')))
    writeIndexDatabase(dir)
    const stub = stubCli('status-mismatch-cli', [
      POSIX ? "import fs from 'node:fs'" : "const fs = require('node:fs');",
      'const args = process.argv.slice(2)',
      "console.log(JSON.stringify({ initialized: true, projectPath: '/somewhere/else', version: '1.6.0', worktreeMismatch: { worktreeRoot: '/a', indexRoot: '/b' } }))",
    ].join('\n'))
    const h = mountDirectRoutes(stub)
    const status = await call(h.routes, '/api/dsh-codegraph/status', {
      url: `/api/dsh-codegraph/status?path=${encodeURIComponent(dir)}`,
    })
    expect(status.status).toBe(200)
    const local = status.body?.status as Record<string, unknown>
    expect(local.initialized).toBe(false)
    expect(local.projectPath).toBe(dir)
    expect(local.worktreeMismatch).toEqual({ worktreeRoot: '/a', indexRoot: '/b' })
    expect(String(status.body?.raw)).not.toContain('/somewhere/else')
  })
})

describe('写队列契约：排队取消不幽灵写、目标变化中止、bridgeWarning 与关闭未确认阻断', () => {
  it('排队中的写操作被 /cancel 立即放弃，不执行 CLI、不影响运行中的前一个操作', async () => {
    const blocker = indexedProject('queue-blocker-')
    const target = indexedProject('queue-target-')
    const logFile = join(sandbox, 'queue-cancel.log')
    const release = join(sandbox, 'queue-cancel.release')
    const stub = writeBlockingStub('queue-cancel-stub', blocker, logFile, release)
    const h = mountDirectRoutes(stub)
    const first = call(h.routes, '/api/dsh-codegraph/index', { method: 'POST', body: { path: blocker } })
    await waitFor(() => readLoggedWriteArgs(logFile).length > 0)
    const second = call(h.routes, '/api/dsh-codegraph/index', { method: 'POST', body: { path: target } })
    await new Promise((resolve) => setTimeout(resolve, 100))
    const cancel = await call(h.routes, '/api/dsh-codegraph/cancel', { method: 'POST', body: { path: target } })
    expect(cancel.status).toBe(200)
    expect(cancel.body?.cancelled).toBe(1)
    const secondOut = await second
    expect(secondOut.status).toBe(500)
    expect(String(secondOut.body?.error)).toContain('已取消')
    writeFileSync(release, 'go')
    const firstOut = await first
    expect(firstOut.status).toBe(200)
    expect(readLoggedWriteArgs(logFile)).toEqual([['index', '--', blocker]])
  })

  it('排队期间子项目索引消失（解析根变化）：取得窗口后复核中止，不执行 CLI', async () => {
    const blocker = indexedProject('target-blocker-')
    const repo = realpathSync(mkdtempSync(join(sandbox, 'target-repo-')))
    mkdirSync(join(repo, '.git'), { recursive: true })
    writeIndexDatabase(repo)
    const sub = join(repo, 'packages', 'sub')
    mkdirSync(sub, { recursive: true })
    writeIndexDatabase(sub)
    const logFile = join(sandbox, 'target-change.log')
    const release = join(sandbox, 'target-change.release')
    const stub = writeBlockingStub('target-change-stub', blocker, logFile, release)
    const h = mountDirectRoutes(stub)
    const first = call(h.routes, '/api/dsh-codegraph/index', { method: 'POST', body: { path: blocker } })
    await waitFor(() => readLoggedWriteArgs(logFile).length > 0)
    const second = call(h.routes, '/api/dsh-codegraph/sync', { method: 'POST', body: { path: sub } })
    await new Promise((resolve) => setTimeout(resolve, 100))
    // 子项目自己的索引在排队中消失：解析根退回同一 Git 边界内的 repo 根
    rmSync(join(sub, '.codegraph'), { recursive: true, force: true })
    writeFileSync(release, 'go')
    const firstOut = await first
    expect(firstOut.status).toBe(200)
    const secondOut = await second
    expect(secondOut.status).toBe(500)
    expect(String(secondOut.body?.error)).toContain('写入目标已变化')
    expect(String(secondOut.body?.error)).toContain(repo)
    expect(readLoggedWriteArgs(logFile)).toEqual([['index', '--', blocker]])
  })

  it('写成功但 bridge 重连失败：仍返回 ok:true 原写结果并带 bridgeWarning（init/uninit 同形）', async () => {
    const dir = indexedProject('bridge-warning-')
    const h = mountDirectRoutes(echoCli(), { bridgeStatusHook: () => ({ recoveryError: 'upstream reconnect failed: boom' }) })
    const index = await call(h.routes, '/api/dsh-codegraph/index', { method: 'POST', body: { path: dir } })
    expect(index.status).toBe(200)
    expect(index.body?.ok).toBe(true)
    expect(index.body?.bridgeWarning).toBe('upstream reconnect failed: boom')
    expect(String(index.body?.output)).toContain(JSON.stringify(['index', '--', dir]))
    expect(h.calls.invalidate).toContain(dir)
    const uninitDir = indexedProject('bridge-warning-uninit-')
    const uninit = await call(h.routes, '/api/dsh-codegraph/uninit', { method: 'POST', body: { path: uninitDir } })
    expect(uninit.status).toBe(200)
    expect(uninit.body?.ok).toBe(true)
    expect(uninit.body?.indexed).toBe(false)
    expect(uninit.body?.bridgeWarning).toBe('upstream reconnect failed: boom')
    expect(h.calls.unwatch).toContain(uninitDir)
    expect(h.calls.invalidate).toContain(uninitDir)
  })

  it('failed 且关闭未确认（maintenanceBlocked）：写路由拒绝直跑 CLI', async () => {
    const dir = indexedProject('bridge-blocked-')
    const logFile = join(sandbox, 'blocked-write.log')
    const release = join(sandbox, 'blocked-write.release')
    const stub = writeBlockingStub('blocked-write-stub', '__never__', logFile, release)
    const h = mountDirectRoutes(stub, {
      bridgeStatus: { state: 'failed', tools: [], registeredTools: 0, maintenanceBlocked: true, recoveryError: 'old closure unconfirmed' },
    })
    const out = await call(h.routes, '/api/dsh-codegraph/index', { method: 'POST', body: { path: dir } })
    expect(out.status).toBe(500)
    expect(String(out.body?.error)).toContain('maintenance is unavailable')
    expect(String(out.body?.error)).toContain('old closure unconfirmed')
    expect(readLoggedArgs(logFile)).toEqual([])
    expect(h.calls.invalidate).toContain(dir)
  })

  it('排队中请求断连：立即放弃排队写，不产生幽灵写', async () => {
    const blocker = indexedProject('disconnect-blocker-')
    const target = indexedProject('disconnect-target-')
    const logFile = join(sandbox, 'disconnect-queue.log')
    const release = join(sandbox, 'disconnect-queue.release')
    const stub = writeBlockingStub('disconnect-queue-stub', blocker, logFile, release)
    const h = mountDirectRoutes(stub)
    const first = call(h.routes, '/api/dsh-codegraph/index', { method: 'POST', body: { path: blocker } })
    await waitFor(() => readLoggedWriteArgs(logFile).length > 0)
    let fireClose: (() => void) | undefined
    const capture = fakeRes((event, listener) => {
      if (event === 'close') fireClose = listener
    })
    const pending = h.routes.get('/api/dsh-codegraph/index')!.handler(
      fakeReq({ method: 'POST', body: { path: target } }),
      capture.res,
    )
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(fireClose).toBeTypeOf('function')
    fireClose?.()
    await pending
    expect(capture.status).toBe(500)
    expect(String(capture.body?.error)).toContain('已取消')
    writeFileSync(release, 'go')
    expect((await first).status).toBe(200)
    expect(readLoggedWriteArgs(logFile)).toEqual([['index', '--', blocker]])
  })

  it('排队期间目标变化（子目录新出现嵌套 Git 仓）：init 复核中止，不落任何写', async () => {
    const blocker = indexedProject('init-change-blocker-')
    const outer = realpathSync(mkdtempSync(join(sandbox, 'init-change-outer-')))
    mkdirSync(join(outer, '.git'))
    const sub = join(outer, 'sub')
    mkdirSync(sub)
    const logFile = join(sandbox, 'init-change.log')
    const release = join(sandbox, 'init-change.release')
    const stub = writeBlockingStub('init-change-stub', blocker, logFile, release)
    const h = mountDirectRoutes(stub)
    const first = call(h.routes, '/api/dsh-codegraph/index', { method: 'POST', body: { path: blocker } })
    await waitFor(() => readLoggedWriteArgs(logFile).length > 0)
    const second = call(h.routes, '/api/dsh-codegraph/init', { method: 'POST', body: { path: sub } })
    await new Promise((resolve) => setTimeout(resolve, 100))
    // 排队期间子目录变成自己的嵌套 Git 仓：init 目标从 outer 变为 sub
    mkdirSync(join(sub, '.git'))
    writeFileSync(release, 'go')
    expect((await first).status).toBe(200)
    const secondOut = await second
    expect(secondOut.status).toBe(500)
    expect(String(secondOut.body?.error)).toContain('写入目标已变化')
    expect(readLoggedWriteArgs(logFile)).toEqual([['index', '--', blocker]])
  })
})

describe('权威索引校验与取消边界', () => {
  it('≥100 字节无 schema 假库：写路由在窗口内被 status 拒绝，不执行写命令', async () => {
    const fake = realpathSync(mkdtempSync(join(sandbox, 'fake-schema-')))
    mkdirSync(join(fake, '.codegraph'), { recursive: true })
    writeFileSync(join(fake, '.codegraph', 'codegraph.db'), Buffer.alloc(256, 0x41))
    const logFile = join(sandbox, 'fake-schema.log')
    const stub = loggedStatusCli('fake-schema-cli', logFile, "console.log(JSON.stringify({ initialized: false, projectPath: args[args.length - 1], version: '1.6.0' }))")
    const h = mountDirectRoutes(stub)
    for (const route of ['sync', 'index', 'uninit']) {
      const out = await call(h.routes, `/api/dsh-codegraph/${route}`, { method: 'POST', body: { path: fake } })
      expect(out.status, route).toBe(500)
      expect(String(out.body?.error), route).toContain('尚未初始化')
    }
    expect(readLoggedWriteArgs(logFile)).toEqual([])
    expect(readLoggedArgs(logFile).filter((args) => args[0] === 'status')).toHaveLength(3)
    expect(h.calls.invalidate).toContain(fake)
  })

  it('status 缺字段/projectPath 不符/worktreeMismatch/非法 JSON：写入口全部拒绝', async () => {
    const dir = indexedProject('status-authority-')
    const cases: Array<[string, string, RegExp]> = [
      ['missing-fields', "console.log(JSON.stringify({ initialized: true }))", /projectPath/],
      ['wrong-root', "console.log(JSON.stringify({ initialized: true, projectPath: '/somewhere/else', version: '1.6.0' }))", /projectPath/],
      ['mismatch', "console.log(JSON.stringify({ initialized: true, projectPath: args[args.length - 1], version: '1.6.0', worktreeMismatch: { worktreeRoot: '/a', indexRoot: '/b' } }))", /worktreeMismatch/],
      ['bad-json', "console.log('not json')", /不是合法 JSON/],
    ]
    for (const [name, statusBody, pattern] of cases) {
      const logFile = join(sandbox, `status-authority-${name}.log`)
      const stub = loggedStatusCli(`status-authority-${name}`, logFile, statusBody)
      const h = mountDirectRoutes(stub)
      const out = await call(h.routes, '/api/dsh-codegraph/index', { method: 'POST', body: { path: dir } })
      expect(out.status, name).toBe(500)
      expect(String(out.body?.error), name).toMatch(pattern)
      expect(readLoggedWriteArgs(logFile), name).toEqual([])
    }
  })

  it('同路径换库：排队期间替换 codegraph.db，写前身份复核拒绝', async () => {
    const blocker = indexedProject('identity-blocker-')
    const target = indexedProject('identity-target-')
    const logFile = join(sandbox, 'identity-swap.log')
    const release = join(sandbox, 'identity-swap.release')
    const stub = writeBlockingStub('identity-swap-stub', blocker, logFile, release)
    const h = mountDirectRoutes(stub)
    const first = call(h.routes, '/api/dsh-codegraph/index', { method: 'POST', body: { path: blocker } })
    await waitFor(() => readLoggedWriteArgs(logFile).length > 0)
    const second = call(h.routes, '/api/dsh-codegraph/index', { method: 'POST', body: { path: target } })
    await new Promise((resolve) => setTimeout(resolve, 100))
    const replacement = join(sandbox, 'identity-replacement.db')
    writeFileSync(replacement, Buffer.concat([Buffer.from('SQLite format 3' + String.fromCharCode(0), 'binary'), Buffer.alloc(84)]))
    renameSync(replacement, join(target, '.codegraph', 'codegraph.db'))
    writeFileSync(release, 'go')
    expect((await first).status).toBe(200)
    const secondOut = await second
    expect(secondOut.status).toBe(500)
    expect(String(secondOut.body?.error)).toContain('写入目标已变化')
    expect(String(secondOut.body?.error)).toContain('索引库已被替换')
    expect(readLoggedWriteArgs(logFile)).toEqual([['index', '--', blocker]])
  })

  it('可借祖先的读：子项目与 linked worktree 全部读路由先跑权威 status，不匹配即拒绝', async () => {
    const repo = realpathSync(mkdtempSync(join(sandbox, 'read-borrow-')))
    mkdirSync(join(repo, '.git'))
    writeIndexDatabase(repo)
    const sub = join(repo, 'packages', 'sub')
    mkdirSync(sub, { recursive: true })
    writeIndexDatabase(sub)
    const logFile = join(sandbox, 'read-borrow.log')
    const stub = loggedStatusCli('read-borrow-cli', logFile, "console.log(JSON.stringify({ initialized: true, projectPath: '/somewhere/else', version: '1.6.0' }))")
    const h = mountDirectRoutes(stub)
    const routes = ['query?q=x', 'callers?symbol=x', 'callees?symbol=x', 'impact?symbol=x', 'node?name=x', 'files', 'explore?q=x', 'context?q=x']
    for (const route of routes) {
      const sep = route.includes('?') ? '&' : '?'
      const out = await call(h.routes, `/api/dsh-codegraph/${route.split('?')[0]}`, {
        url: `/api/dsh-codegraph/${route}${sep}path=${encodeURIComponent(sub)}`,
      })
      expect(out.status, route).toBe(500)
      expect(String(out.body?.error), route).toContain('无法确认当前项目的独立索引')
      expect(String(out.body?.error), route).toContain('projectPath')
    }
    expect(readLoggedWriteArgs(logFile)).toEqual([])
    expect(readLoggedArgs(logFile).filter((args) => args[0] === 'status')).toHaveLength(routes.length)

    const worktree = realpathSync(mkdtempSync(join(sandbox, 'read-linked-')))
    writeFileSync(join(worktree, '.git'), 'gitdir: /somewhere/else\n')
    writeIndexDatabase(worktree)
    const wtLog = join(sandbox, 'read-linked.log')
    const wtStub = loggedStatusCli('read-linked-cli', wtLog, "console.log(JSON.stringify({ initialized: true, projectPath: args[args.length - 1], version: '1.6.0', worktreeMismatch: { worktreeRoot: '/a', indexRoot: '/b' } }))")
    const wt = mountDirectRoutes(wtStub)
    const wtOut = await call(wt.routes, '/api/dsh-codegraph/query', {
      url: `/api/dsh-codegraph/query?q=x&path=${encodeURIComponent(worktree)}`,
    })
    expect(wtOut.status).toBe(500)
    expect(String(wtOut.body?.error)).toContain('无法确认当前项目的独立索引')
    expect(String(wtOut.body?.error)).toContain('worktreeMismatch')
    expect(readLoggedWriteArgs(wtLog)).toEqual([])
  })

  it('可借祖先的读：status 对齐 projectPath 后放行；无可借祖先的 Git 根不跑 status', async () => {
    const repo = realpathSync(mkdtempSync(join(sandbox, 'read-light-')))
    mkdirSync(join(repo, '.git'))
    writeIndexDatabase(repo)
    const sub = join(repo, 'packages', 'sub')
    mkdirSync(sub, { recursive: true })
    writeIndexDatabase(sub)
    const subLog = join(sandbox, 'read-sub.log')
    const subHarness = mountDirectRoutes(loggedStatusCli('read-sub-cli', subLog, STATUS_JSON_LINE))
    const subOut = await call(subHarness.routes, '/api/dsh-codegraph/query', {
      url: `/api/dsh-codegraph/query?q=x&path=${encodeURIComponent(sub)}`,
    })
    expect(subOut.status).toBe(200)
    expect(readLoggedWriteArgs(subLog)).toEqual([['query', '--json', '--path', sub, '--limit', '10', '--', 'x']])
    expect(readLoggedArgs(subLog).filter((args) => args[0] === 'status')).toHaveLength(1)

    const rootLog = join(sandbox, 'read-root.log')
    const rootHarness = mountDirectRoutes(loggedStatusCli('read-root-cli', rootLog, STATUS_JSON_LINE))
    const rootOut = await call(rootHarness.routes, '/api/dsh-codegraph/query', {
      url: `/api/dsh-codegraph/query?q=x&path=${encodeURIComponent(repo)}`,
    })
    expect(rootOut.status).toBe(200)
    expect(readLoggedArgs(rootLog).filter((args) => args[0] === 'status')).toHaveLength(0)
    expect(readLoggedWriteArgs(rootLog)).toEqual([['query', '--json', '--path', repo, '--limit', '10', '--', 'x']])
  })

  it('unlock 在祖先可借时强制 status 确认并对齐索引根；不确认拒绝；无索引保留幂等', async () => {
    const root = indexedProject('unlock-ancestor-root-')
    const sub = join(root, 'packages', 'app')
    mkdirSync(sub, { recursive: true })
    const okLog = join(sandbox, 'unlock-ancestor-ok.log')
    const ok = mountDirectRoutes(loggedStatusCli('unlock-ancestor-ok', okLog, STATUS_JSON_LINE))
    const out = await call(ok.routes, '/api/dsh-codegraph/unlock', { method: 'POST', body: { path: sub } })
    expect(out.status).toBe(200)
    expect(out.body?.path).toBe(root)
    expect(readLoggedWriteArgs(okLog)).toEqual([['unlock', '--', root]])
    expect(readLoggedArgs(okLog).filter((args) => args[0] === 'status')).toHaveLength(1)

    const deniedLog = join(sandbox, 'unlock-ancestor-denied.log')
    const denied = mountDirectRoutes(loggedStatusCli('unlock-ancestor-denied', deniedLog, "console.log(JSON.stringify({ initialized: false, projectPath: args[args.length - 1], version: '1.6.0' }))"))
    const deniedOut = await call(denied.routes, '/api/dsh-codegraph/unlock', { method: 'POST', body: { path: sub } })
    expect(deniedOut.status).toBe(500)
    expect(String(deniedOut.body?.error)).toContain('尚未初始化')
    expect(readLoggedWriteArgs(deniedLog)).toEqual([])

    const plain = realpathSync(mkdtempSync(join(sandbox, 'unlock-plain-')))
    const plainLog = join(sandbox, 'unlock-plain.log')
    const plainHarness = mountDirectRoutes(loggedStatusCli('unlock-plain', plainLog, "console.log('should-not-run')"))
    const plainOut = await call(plainHarness.routes, '/api/dsh-codegraph/unlock', { method: 'POST', body: { path: plain } })
    expect(plainOut.status).toBe(200)
    expect(readLoggedWriteArgs(plainLog)).toEqual([['unlock', '--', plain]])
    expect(readLoggedArgs(plainLog).filter((args) => args[0] === 'status')).toHaveLength(0)
  })

  it('unlock 在 Git 边界外有父仓索引时同样拒绝借用，不执行 unlock', async () => {
    const parent = realpathSync(mkdtempSync(join(sandbox, 'unlock-parent-')))
    mkdirSync(join(parent, '.git'))
    writeIndexDatabase(parent)
    const nested = join(parent, 'nested')
    mkdirSync(join(nested, '.git'), { recursive: true })
    const logFile = join(sandbox, 'unlock-parent.log')
    const statusBody = "console.log(JSON.stringify({ initialized: true, projectPath: " + JSON.stringify(parent) + ", version: '1.6.0' }))"
    const h = mountDirectRoutes(loggedStatusCli('unlock-parent-cli', logFile, statusBody))
    const out = await call(h.routes, '/api/dsh-codegraph/unlock', { method: 'POST', body: { path: nested } })
    expect(out.status).toBe(500)
    expect(String(out.body?.error)).toContain('projectPath')
    expect(readLoggedWriteArgs(logFile)).toEqual([])
  })

  it('unlock 排队期间 .git 边界之上新出现可借索引：窗口复核拒绝，不执行 unlock', async () => {
    const blocker = indexedProject('unlock-queue-blocker-')
    const parent = realpathSync(mkdtempSync(join(sandbox, 'unlock-queue-parent-')))
    const repo = join(parent, 'repo')
    mkdirSync(join(repo, '.git'), { recursive: true })
    const logFile = join(sandbox, 'unlock-queue.log')
    const release = join(sandbox, 'unlock-queue.release')
    const stub = writeBlockingStub('unlock-queue-stub', blocker, logFile, release)
    const h = mountDirectRoutes(stub)
    const first = call(h.routes, '/api/dsh-codegraph/index', { method: 'POST', body: { path: blocker } })
    await waitFor(() => readLoggedWriteArgs(logFile).length > 0)
    const second = call(h.routes, '/api/dsh-codegraph/unlock', { method: 'POST', body: { path: repo } })
    await new Promise((resolve) => setTimeout(resolve, 100))
    // 排队期间 Git 根上级新出现有效索引（resolveIndexedRoot 止步 .git，看不到它）
    writeIndexDatabase(parent)
    writeFileSync(release, 'go')
    expect((await first).status).toBe(200)
    const secondOut = await second
    expect(secondOut.status).toBe(500)
    expect(String(secondOut.body?.error)).toContain('写入目标已变化')
    expect(String(secondOut.body?.error)).toContain('可出现借用的索引')
    expect(readLoggedWriteArgs(logFile)).toEqual([['index', '--', blocker]])
  })

  it('unlock 无可借索引的未索引 Git 根：不跑 status，保留既有幂等 unlock', async () => {
    const cleanParent = realpathSync(mkdtempSync(join(sandbox, 'unlock-clean-parent-')))
    const cleanRepo = join(cleanParent, 'repo')
    mkdirSync(join(cleanRepo, '.git'), { recursive: true })
    const cleanLog = join(sandbox, 'unlock-clean.log')
    const clean = mountDirectRoutes(loggedStatusCli('unlock-clean-cli', cleanLog, "console.log('should-not-run')"))
    const out = await call(clean.routes, '/api/dsh-codegraph/unlock', { method: 'POST', body: { path: cleanRepo } })
    expect(out.status).toBe(200)
    expect(readLoggedWriteArgs(cleanLog)).toEqual([['unlock', '--', cleanRepo]])
    expect(readLoggedArgs(cleanLog).filter((args) => args[0] === 'status')).toHaveLength(0)
  })

  it('/cancel 只取消路由登记的请求，不误取消同路径自动维护', async () => {
    const dir = indexedProject('cancel-scope-')
    const h = mountDirectRoutes(echoCli())
    let autoStarted!: () => void
    const started = new Promise<void>((resolve) => { autoStarted = resolve })
    let releaseAuto!: () => void
    const gate = new Promise<void>((resolve) => { releaseAuto = resolve })
    let autoAborted = false
    const auto = h.operations.run(dir, async (signal) => {
      signal.addEventListener('abort', () => { autoAborted = true })
      autoStarted()
      await gate
      return 'auto-done'
    })
    await started
    const capture = fakeRes()
    const pending = h.routes.get('/api/dsh-codegraph/index')!.handler(
      fakeReq({ method: 'POST', body: { path: dir } }),
      capture.res,
    )
    await new Promise((resolve) => setTimeout(resolve, 150))
    const cancel = await call(h.routes, '/api/dsh-codegraph/cancel', { method: 'POST', body: { path: dir } })
    expect(cancel.body?.cancelled).toBe(1)
    await pending
    expect(capture.status).toBe(500)
    expect(String(capture.body?.error)).toContain('已取消')
    expect(autoAborted).toBe(false)
    releaseAuto()
    await expect(auto).resolves.toBe('auto-done')
  })
})

describe('手工修复可疑库与非 Git 读借根风险', () => {
  it('≥100B 无 schema 假库：权威 status initialized:false 才允许手工安全 init；独立子仓回退可修复，窗口内变正库/结果不明均拒绝', async () => {
    const direct = realpathSync(mkdtempSync(join(sandbox, 'init-repair-direct-')))
    mkdirSync(join(direct, '.codegraph'), { recursive: true })
    writeFileSync(join(direct, '.codegraph', 'codegraph.db'), Buffer.alloc(256, 0x41))
    const directLog = join(sandbox, 'init-repair-direct.log')
    const directHarness = mountDirectRoutes(loggedStatusCli(
      'init-repair-direct-cli',
      directLog,
      "console.log(JSON.stringify({ initialized: false, projectPath: args[args.length - 1], version: '1.6.0' }))",
    ))
    const directInit = await call(directHarness.routes, '/api/dsh-codegraph/init', { method: 'POST', body: { path: direct } })
    expect(directInit.status).toBe(200)
    expect(directInit.body?.path).toBe(direct)
    expect(directInit.body?.indexed).toBe(true)
    expect(readLoggedArgs(directLog).filter((args) => args[0] === 'status')).toHaveLength(2)
    expect(readLoggedWriteArgs(directLog)).toEqual([['init', '--yes', '--local-only', '--', direct]])
    expect(directHarness.calls.watch).toContain(direct)

    // 子仓被 CLI 回退到其祖先，但目标是独立 Git 根：允许在子仓自己的根修复，绝不写父仓。
    const parent = realpathSync(mkdtempSync(join(sandbox, 'init-repair-parent-')))
    mkdirSync(join(parent, '.git'))
    writeIndexDatabase(parent)
    const nested = join(parent, 'nested')
    mkdirSync(join(nested, '.git'), { recursive: true })
    mkdirSync(join(nested, '.codegraph'), { recursive: true })
    writeFileSync(join(nested, '.codegraph', 'codegraph.db'), Buffer.alloc(256, 0x41))
    const nestedLog = join(sandbox, 'init-repair-nested.log')
    const nestedStatus = "console.log(JSON.stringify({ initialized: true, projectPath: " + JSON.stringify(parent) + ", version: '1.6.0' }))"
    const nestedHarness = mountDirectRoutes(loggedStatusCli('init-repair-nested-cli', nestedLog, nestedStatus))
    const nestedInit = await call(nestedHarness.routes, '/api/dsh-codegraph/init', { method: 'POST', body: { path: nested } })
    expect(nestedInit.status).toBe(200)
    expect(nestedInit.body?.path).toBe(nested)
    expect(readLoggedWriteArgs(nestedLog)).toEqual([['init', '--yes', '--local-only', '--', nested]])
    expect(nestedHarness.calls.watch).toContain(nested)
    expect(nestedHarness.calls.watch).not.toContain(parent)

    // 仍是有效库/结果不明的 status 一律拒绝，不执行 init。
    const rejected: Array<[string, string, RegExp]> = [
      ['missing-path', "console.log(JSON.stringify({ initialized: false, version: '1.6.0' }))", /projectPath/],
      ['bad-json', "console.log('not json')", /不是合法 JSON/],
      ['ambiguous', "console.log(JSON.stringify({ initialized: true, projectPath: '/somewhere/else', version: '1.6.0' }))", /projectPath/],
    ]
    for (const [name, statusBody, pattern] of rejected) {
      const dir = realpathSync(mkdtempSync(join(sandbox, 'init-repair-' + name + '-')))
      mkdirSync(join(dir, '.codegraph'), { recursive: true })
      writeFileSync(join(dir, '.codegraph', 'codegraph.db'), Buffer.alloc(256, 0x41))
      const logFile = join(sandbox, 'init-repair-' + name + '.log')
      const harness = mountDirectRoutes(loggedStatusCli('init-repair-' + name + '-cli', logFile, statusBody))
      const out = await call(harness.routes, '/api/dsh-codegraph/init', { method: 'POST', body: { path: dir } })
      expect(out.status, name).toBe(500)
      expect(String(out.body?.error), name).toMatch(pattern)
      expect(readLoggedWriteArgs(logFile), name).toEqual([])
      expect(harness.calls.watch, name).toEqual([])
    }

    // 排队窗口内假库被换成有效库（status 变为 initialized:true）：写前复核返回 409，不执行 init。
    const blocker = indexedProject('init-repair-blocker-')
    const queued = realpathSync(mkdtempSync(join(sandbox, 'init-repair-queued-')))
    mkdirSync(join(queued, '.codegraph'), { recursive: true })
    writeFileSync(join(queued, '.codegraph', 'codegraph.db'), Buffer.alloc(256, 0x41))
    const modeFile = join(sandbox, 'init-repair-window.mode')
    writeFileSync(modeFile, 'uninitialized')
    const queueLog = join(sandbox, 'init-repair-window.log')
    const release = join(sandbox, 'init-repair-window.release')
    const queueStub = writeStubCli('init-repair-window-cli', [
      POSIX ? "import fs from 'node:fs'" : "const fs = require('node:fs');",
      '(async () => {',
      '  const args = process.argv.slice(2)',
      `  fs.appendFileSync(${JSON.stringify(queueLog)}, JSON.stringify(args) + String.fromCharCode(10))`,
      "  if (args[0] === 'status') {",
      '    const target = args[args.length - 1]',
      `    if (target === ${JSON.stringify(queued)}) {`,
      `      if (fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim() === 'valid') console.log(JSON.stringify({ initialized: true, projectPath: target, version: '1.6.0' }))`,
      "      else console.log(JSON.stringify({ initialized: false, projectPath: target, version: '1.6.0' }))",
      '    } else {',
      '      ' + STATUS_JSON_LINE,
      '    }',
      '    return',
      '  }',
      `  if (args.includes(${JSON.stringify(blocker)})) {`,
      '    const start = Date.now()',
      `    while (!fs.existsSync(${JSON.stringify(release)}) && Date.now() - start < 8000) {`,
      '      await new Promise((resolve) => setTimeout(resolve, 20))',
      '    }',
      '  }',
      '  console.log(JSON.stringify(args))',
      '})().catch((error) => { console.error(error); process.exit(1) })',
    ].join('\n'))
    const queueHarness = mountDirectRoutes(queueStub)
    const first = call(queueHarness.routes, '/api/dsh-codegraph/index', { method: 'POST', body: { path: blocker } })
    await waitFor(() => readLoggedWriteArgs(queueLog).length > 0)
    const second = call(queueHarness.routes, '/api/dsh-codegraph/init', { method: 'POST', body: { path: queued } })
    await waitFor(() => readLoggedArgs(queueLog).some((args) => args[0] === 'status' && args.at(-1) === queued))
    await new Promise((resolve) => setTimeout(resolve, 100))
    writeFileSync(modeFile, 'valid')
    writeFileSync(release, 'go')
    expect((await first).status).toBe(200)
    const secondOut = await second
    expect(secondOut.status).toBe(409)
    expect(String(secondOut.body?.error)).toContain('已有索引')
    expect(readLoggedWriteArgs(queueLog)).toEqual([['index', '--', blocker]])
    expect(queueHarness.calls.watch).not.toContain(queued)
  })

  it('非 Git 自身有候选但更高层也有索引：读路由同样先跑权威 status，CLI 借根时拒绝', async () => {
    const parent = realpathSync(mkdtempSync(join(sandbox, 'read-nongit-parent-')))
    writeIndexDatabase(parent)
    const child = join(parent, 'child')
    mkdirSync(child)
    writeIndexDatabase(child)
    const logFile = join(sandbox, 'read-nongit.log')
    const borrowedStatus = "console.log(JSON.stringify({ initialized: true, projectPath: " + JSON.stringify(parent) + ", version: '1.6.0' }))"
    const h = mountDirectRoutes(loggedStatusCli('read-nongit-cli', logFile, borrowedStatus))
    const routes = ['query?q=x', 'callers?symbol=x', 'callees?symbol=x', 'impact?symbol=x', 'node?name=x', 'files', 'explore?q=x', 'context?q=x']
    for (const route of routes) {
      const sep = route.includes('?') ? '&' : '?'
      const out = await call(h.routes, '/api/dsh-codegraph/' + route.split('?')[0], {
        url: '/api/dsh-codegraph/' + route + sep + 'path=' + encodeURIComponent(child),
      })
      expect(out.status, route).toBe(500)
      expect(String(out.body?.error), route).toContain('无法确认当前项目的独立索引')
      expect(String(out.body?.error), route).toContain('projectPath')
    }
    expect(readLoggedWriteArgs(logFile)).toEqual([])
    expect(readLoggedArgs(logFile).filter((args) => args[0] === 'status')).toHaveLength(routes.length)

    const alignedLog = join(sandbox, 'read-nongit-aligned.log')
    const aligned = mountDirectRoutes(loggedStatusCli('read-nongit-aligned-cli', alignedLog, STATUS_JSON_LINE))
    const ok = await call(aligned.routes, '/api/dsh-codegraph/query', {
      url: '/api/dsh-codegraph/query?q=x&path=' + encodeURIComponent(child),
    })
    expect(ok.status).toBe(200)
    expect(readLoggedArgs(alignedLog).filter((args) => args[0] === 'status')).toHaveLength(1)
    expect(readLoggedWriteArgs(alignedLog)).toEqual([['query', '--json', '--path', child, '--limit', '10', '--', 'x']])
  })
})

describe('未索引 Git 子目录的 unlock 协调路径', () => {
  it('真实接线：以 Git 根过协调队列，仍对原请求目录幂等 unlock 并保留路径响应', async () => {
    const repo = realpathSync(mkdtempSync(join(sandbox, 'unlock-sub-repo-')))
    mkdirSync(join(repo, '.git'))
    const sub = join(repo, 'packages', 'app')
    mkdirSync(sub, { recursive: true })
    const logFile = join(sandbox, 'unlock-sub.log')
    const routes = mountRoutes(loggedStatusCli('unlock-sub-cli', logFile, STATUS_JSON_LINE))
    const out = await call(routes, '/api/dsh-codegraph/unlock', { method: 'POST', body: { path: sub } })
    expect(out.status).toBe(200)
    expect(out.body?.path).toBe(sub)
    const calls = readLoggedArgs(logFile).filter((args) => args[0] === 'unlock' || args[0] === 'status')
    expect(calls).toEqual([['unlock', '--', sub]])
  })

  it('排队中的未索引 Git 子目录 unlock：/cancel 按用户路径生效，不执行解锁', async () => {
    const blocker = indexedProject('unlock-sub-blocker-')
    const repo = realpathSync(mkdtempSync(join(sandbox, 'unlock-sub-cancel-repo-')))
    mkdirSync(join(repo, '.git'))
    const sub = join(repo, 'src', 'app')
    mkdirSync(sub, { recursive: true })
    const logFile = join(sandbox, 'unlock-sub-cancel.log')
    const release = join(sandbox, 'unlock-sub-cancel.release')
    const stub = writeBlockingStub('unlock-sub-cancel-cli', blocker, logFile, release)
    const routes = mountRoutes(stub)
    const first = call(routes, '/api/dsh-codegraph/index', { method: 'POST', body: { path: blocker } })
    await waitFor(() => readLoggedArgs(logFile).some((args) => args[0] === 'index' && args.includes(blocker)))
    const second = call(routes, '/api/dsh-codegraph/unlock', { method: 'POST', body: { path: sub } })
    await new Promise((resolve) => setTimeout(resolve, 150))
    const cancel = await call(routes, '/api/dsh-codegraph/cancel', { method: 'POST', body: { path: sub } })
    expect(cancel.status).toBe(200)
    expect(cancel.body?.cancelled).toBe(1)
    const secondOut = await second
    expect(secondOut.status).toBe(500)
    expect(String(secondOut.body?.error)).toContain('已取消')
    writeFileSync(release, 'go')
    expect((await first).status).toBe(200)
    expect(readLoggedArgs(logFile).filter((args) => args[0] === 'unlock')).toEqual([])
    expect(readLoggedArgs(logFile).filter((args) => args[0] === 'index' && args.includes(blocker))).toEqual([['index', '--', blocker]])
  })
})
