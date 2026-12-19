import { describe, expect, it } from 'vitest'

import { isCodegraphDaemonCommand, shouldKillOrphanMcp } from '../src/process-cleanup.js'

describe('孤儿 MCP 清理：不能误杀 CodeGraph daemon', () => {
  it('识别带 --path 的 daemon 命令行', () => {
    expect(isCodegraphDaemonCommand('node .../codegraph.js serve --mcp --path /ws/a')).toBe(true)
    expect(isCodegraphDaemonCommand('node .../codegraph.js serve --mcp --path=/ws/a')).toBe(true)
    expect(isCodegraphDaemonCommand('node .../codegraph.js serve --mcp')).toBe(false)
  })

  it('ppid=1 的 daemon 不是孤儿：它按客户端数/空闲超时自己退出', () => {
    const daemon = {
      pid: 86037,
      ppid: 1,
      commandLine: 'node .../codegraph.js serve --mcp --path /Users/x/Desktop/projects/Desktop',
    }
    expect(shouldKillOrphanMcp(daemon, 999, () => false)).toBe(false)
  })

  it('只有父进程已消失的无 --path 代理才是孤儿', () => {
    const proxy = { pid: 86044, ppid: 56062, commandLine: 'node .../codegraph.js serve --mcp' }
    expect(shouldKillOrphanMcp(proxy, 999, () => true)).toBe(false)
    expect(shouldKillOrphanMcp(proxy, 999, () => false)).toBe(true)
    expect(shouldKillOrphanMcp({ ...proxy, pid: 999 }, 999, () => false)).toBe(false)
  })
})
