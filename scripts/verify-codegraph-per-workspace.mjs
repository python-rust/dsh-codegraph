/**
 * per-workspace 共享 MCP 的真机集成验证（本地 fork 新增）。
 *
 * 与 verify-codegraph-agent-integration.mjs 同形：最小真实 Cordis 宿主 + 真

 * dsh-tools / dsh-agent / 真插件；不同点是把插件的 mcpScope 设为 per-workspace，
 * 然后验证：同索引根的父/子 agent 共享一个 MCP 连接、不同索引根各自一个连接、
 * 无索引不挂、最后一个引用释放时连接退出。
 *
 * 运行时依赖宿主安装的 0.3.0 版包（开发机上用 scripts/link-dsh-runtime.mjs 或指向
 * 已安装 DSH 的运行时链接；本机验证时临时指向解包的 0.3.0-rc.4 运行时）。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createLiveHarness, mountSessionDataIfPresent, mountToolRegistry, resolveRuntimeLoader, verifyRealPatchUnchanged } from './lib/live-harness.mjs'
import { listRegisteredTools } from './lib/tool-listing.mjs'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const harness = createLiveHarness({ prefix: 'cg-shared-scope-' })
const { workDir, isolatedHome } = harness
process.env.DSH_HOME = isolatedHome

const { loadRuntime } = resolveRuntimeLoader(repoRoot)

const results = []
const record = (name, ok, detail) => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '\n      ' + detail : ''}`)
}

async function waitFor(check, timeoutMs, stepMs = 200) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await check()) return true
    if (Date.now() > deadline) return false
    await new Promise((resolve) => setTimeout(resolve, stepMs))
  }
}

const makeProject = (root, name, indexed = true) => {
  const dir = join(root, name)
  if (indexed) {
    mkdirSync(join(dir, '.codegraph'), { recursive: true })
    writeFileSync(join(dir, '.codegraph', 'codegraph.db'), '')
  } else {
    mkdirSync(dir, { recursive: true })
  }
  return dir
}

const daemonPidFor = (cwd) => {
  try {
    const parsed = JSON.parse(readFileSync(join(cwd, '.codegraph', 'daemon.pid'), 'utf8'))
    return typeof parsed?.pid === 'number' ? String(parsed.pid) : undefined
  } catch {
    return undefined
  }
}

/** codegraph serve --mcp 客户端（按 cwd；排除 CLI 自己的 daemon）。 */
function mcpPidsFor(cwd) {
  const want = realpathSync(cwd)
  const daemonPid = daemonPidFor(cwd)
  try {
    const pids = execFileSync('pgrep', ['-f', 'serve.*--mcp'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
    return pids.filter((pid) => {
      if (pid === daemonPid) return false
      try {
        const line = execFileSync('lsof', ['-a', '-p', pid, '-d', 'cwd', '-Fn'], { encoding: 'utf8' })
          .split('\n').find((entry) => entry.startsWith('n'))
        return line !== undefined && line.slice(1) === want
      } catch {
        return false
      }
    })
  } catch {
    return []
  }
}

const agentTools = (ctx, agent) => listRegisteredTools(ctx.tools, agent)
  .filter((schema) => schema.name.startsWith('mcp__codegraph__'))

const projectA = makeProject(workDir, 'project-a')
const projectB = makeProject(workDir, 'project-b')
const projectBare = makeProject(workDir, 'project-bare', false)

let root
try {
  const { Context } = await loadRuntime('@deepseek-ai/cordis')
  const AgentPkg = await loadRuntime('@deepseek-ai/dsh-agent')
  const Projections = await loadRuntime('@deepseek-ai/dsh-session-projection')
  const Tools = await loadRuntime('@deepseek-ai/dsh-tools')
  const SystemPrompt = await loadRuntime('@deepseek-ai/dsh-system-prompt')
  const { createScope } = await loadRuntime('@deepseek-ai/dsh-scope')
  const plugin = await import(pathToFileURL(join(repoRoot, 'lib', 'index.js')).href)

  root = new Context()
  await root.plugin(SystemPrompt.SystemPrompt ?? SystemPrompt.default)
  await root.plugin(Tools.ToolRuntime ?? Tools.default, {})
  await mountToolRegistry(root, loadRuntime)
  await mountSessionDataIfPresent(root, loadRuntime)
  await root.plugin(Projections.SessionProjectionRegistry)
  await root.plugin(AgentPkg.AgentRegistry)
  await root.plugin(
    { name: 'codegraph', inject: plugin.inject, apply: plugin.apply, Config: plugin.Config },
    { mcpScope: 'per-workspace', defaultPath: projectA },
  )

  record('真插件在最小真实宿主里挂载成功（per-workspace）', root.tools !== undefined && root.agents !== undefined,
    `tools=${typeof root.tools} agents=${typeof root.agents}`)

  const makeAgent = (id, cwd) => {
    const agent = { id, session: { id, header: { cwd } } }
    agent.ctx = createScope(root, agent).ctx
    return agent
  }

  // 1. 同一工作区的两个 agent（父/子）共享连接与工具定义。
  const parent = makeAgent('shared-parent', projectA)
  const detachParent = root.agents.enter(parent, undefined)
  await root.agents.announce(parent, 'startup')
  const parentMounted = await waitFor(() => agentTools(root, parent).length > 0, 15_000)
  record('第一个 agent 创建后拿到 codegraph 工具', parentMounted,
    parentMounted ? `tools=${agentTools(root, parent).map((s) => s.name).join(',')}` : '等了 15s 仍没有工具')

  const parentPrompt = await root.systemPrompt.assemble({ scope: parent })
  const instructionSection = parentPrompt.sections.find((section) => section.name === 'mcp:codegraph')
  record('共享模式下 agent 仍拿到 codegraph 的 server instructions',
    typeof instructionSection?.text === 'string'
      && instructionSection.text.includes('codegraph_explore')
      && instructionSection.text.includes('Codegraph is a SQLite knowledge graph'),
    instructionSection === undefined
      ? 'systemPrompt 中没有 mcp:codegraph 段落'
      : `section=${instructionSection.name} chars=${String(instructionSection.text.length)}`)

  const child = makeAgent('shared-child', projectA)
  const detachChild = root.agents.enter(child, undefined)
  await root.agents.announce(child, 'startup')
  const childMounted = await waitFor(() => agentTools(root, child).length > 0, 15_000)
  record('同一工作区的第二个 agent（子代理）也拿到工具', childMounted,
    childMounted ? `tools=${agentTools(root, child).map((s) => s.name).join(',')}` : '等了 15s 仍没有工具')

  await waitFor(() => daemonPidFor(projectA) !== undefined, 10_000)
  await new Promise((resolve) => setTimeout(resolve, 500))
  const pidsA = mcpPidsFor(projectA)
  record('同工作区的两个 agent 共享一个 MCP 代理进程（不是两个）', pidsA.length === 1,
    `cwd=${projectA}: pids=${pidsA.join(',') || '(无)'}`)

  const defA1 = root.tools.get('mcp__codegraph__codegraph_explore', parent)
  const defA2 = root.tools.get('mcp__codegraph__codegraph_explore', child)
  record('两个 agent 解析到同一个工具定义对象（共享同一连接）',
    defA1 !== undefined && defA1 === defA2,
    `defA1===defA2: ${String(defA1 === defA2)}`)

  // 2. 不同工作区各自一个连接。
  const other = makeAgent('shared-other', projectB)
  const detachOther = root.agents.enter(other, undefined)
  await root.agents.announce(other, 'startup')
  const otherMounted = await waitFor(() => agentTools(root, other).length > 0, 15_000)
  await waitFor(() => daemonPidFor(projectB) !== undefined, 10_000)
  await new Promise((resolve) => setTimeout(resolve, 500))
  const pidsB = mcpPidsFor(projectB)
  const pidsAAfter = mcpPidsFor(projectA)
  record('不同工作区各自得到独立连接（A 仍 1 个、B 新增 1 个）',
    otherMounted && pidsB.length === 1 && pidsAAfter.length === 1,
    `A pids=${pidsAAfter.join(',') || '(无)'} · B pids=${pidsB.join(',') || '(无)'}`)
  const defB = root.tools.get('mcp__codegraph__codegraph_explore', other)
  record('不同工作区的工具定义不同（cwd 各自隔离）',
    defA1 !== undefined && defB !== undefined && defA1 !== defB,
    `defA===defB: ${String(defA1 === defB)}`)

  // 3. 全局层干净 + 无索引不挂。
  const globalNames = listRegisteredTools(root.tools, undefined).map((s) => s.name)
  record('全局层没有 mcp 工具（无关会话不会继承）', !globalNames.some((n) => n.startsWith('mcp__')),
    `global=[${globalNames.join(',')}]`)
  const bare = makeAgent('shared-bare', projectBare)
  const detachBare = root.agents.enter(bare, undefined)
  await root.agents.announce(bare, 'startup')
  await new Promise((resolve) => setTimeout(resolve, 2_000))
  record('无有效索引的 agent 不挂共享连接',
    agentTools(root, bare).length === 0 && mcpPidsFor(projectBare).length === 0,
    `tools=[${agentTools(root, bare).map((s) => s.name).join(',')}] pids=${mcpPidsFor(projectBare).join(',') || '(无)'}`)

  // 4. 引用计数：先退一个同工作区 agent，另一个仍可用；最后一个退出后进程消失。
  detachChild()
  const childGone = await waitFor(() => agentTools(root, child).length === 0, 10_000)
  const parentStill = await waitFor(() => agentTools(root, parent).length === 1, 2_000)
  record('退掉第二个 agent 后：它的工具消失，同工作区的父 agent 工具仍在',
    childGone && parentStill,
    `child tools=${String(agentTools(root, child).length)} · parent tools=${String(agentTools(root, parent).length)}`)
  record('父 agent 仍共享着原连接（A 进程仍为 1 个）', mcpPidsFor(projectA).length === 1,
    `pids=${mcpPidsFor(projectA).join(',') || '(无)'}`)

  detachParent()
  const parentGone = await waitFor(() => agentTools(root, parent).length === 0, 10_000)
  const proxyGone = await waitFor(() => mcpPidsFor(projectA).length === 0, 10_000)
  record('最后一个同工作区 agent 退出后，共享 MCP 代理进程退出',
    parentGone && proxyGone,
    `parent tools=${String(agentTools(root, parent).length)} · pids=${mcpPidsFor(projectA).join(',') || '(无)'}`)

  detachOther()
  detachBare()
  await new Promise((resolve) => setTimeout(resolve, 1_000))
} catch (error) {
  record('整体执行', false, error instanceof Error ? `${error.message}\n${error.stack ?? ''}`.slice(0, 900) : String(error))
} finally {
  for (const project of [projectA, projectB, projectBare]) {
    try {
      for (const pid of mcpPidsFor(project)) {
        try { process.kill(Number(pid), 'SIGTERM') } catch { /* 已退 */ }
      }
    } catch { /* 目录已删 */ }
  }
  const realPatchCheck = verifyRealPatchUnchanged(harness.patch)
  record('真实 DSH_HOME 的 cordis.patch.yml 未被改动', realPatchCheck.unchanged,
    realPatchCheck.unchanged
      ? `${realPatchCheck.path}（${realPatchCheck.bytes === undefined ? '不存在→仍不存在' : String(realPatchCheck.bytes) + ' 字节，逐字节一致'}）`
      : `被改动了！before=${realPatchCheck.before === undefined ? '(不存在)' : String(realPatchCheck.before.length) + 'B'} after=${realPatchCheck.bytes === undefined ? '(不存在)' : String(realPatchCheck.bytes) + 'B'}`)
  harness.cleanup()
}

const failed = results.filter((r) => !r.ok)
console.log(`\n# 结果：${String(results.length - failed.length)}/${String(results.length)} 通过`)
if (failed.length > 0) {
  console.error(`\n# 失败项：\n${failed.map((f) => `- ${f.name}: ${f.detail ?? ''}`).join('\n')}`)
  process.exit(1)
}
