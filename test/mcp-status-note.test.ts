/**
 * bridge-only 状态接口的前置条件与阻断文案：
 * enabled=false / mcpIntegration=false / 迁移阻断 / 阻断优先于 bridge ready。
 */
import { describe, expect, it } from 'vitest'
import { describeMcpToolState } from '../src/index.js'
import type { BridgeStatus } from '../src/bridge.js'

const ready: BridgeStatus = {
  state: 'ready',
  tools: ['codegraph_explore'],
  registeredTools: 1,
}

describe('MCP 工具状态：前置条件与迁移阻断', () => {
  it('enabled=false：tools=0，说明插件已停用', () => {
    const state = describeMcpToolState({ enabled: false, bridge: ready })
    expect(state.tools).toBe(0)
    expect(state.reason).toContain('enabled=false')
    expect(state.nextStep).toContain('启用插件')
  })

  it('mcpIntegration=false：tools=0，说明 MCP 桥接已关闭', () => {
    const state = describeMcpToolState({ mcpIntegration: false, bridge: ready })
    expect(state.tools).toBe(0)
    expect(state.reason).toContain('mcpIntegration=false')
    expect(state.nextStep).toContain('开启 MCP 集成')
  })

  it('迁移阻断原因优先于 bridge 状态（即使 bridge 前一刻还是 ready）', () => {
    const state = describeMcpToolState({
      bridge: ready,
      blockedReason: '补丁文件存在区块外的手工 codegraph 行：cordis.patch.yml（主文件）',
    })
    expect(state.tools).toBe(0)
    expect(state.reason).toContain('阻断')
    expect(state.reason).toContain('区块外')
    expect(String(state.nextStep)).toContain('补丁文件')
  })

  it('enabled=false 优先于 mcpIntegration=false 与阻断原因', () => {
    const state = describeMcpToolState({
      enabled: false,
      mcpIntegration: false,
      blockedReason: 'parse error',
      bridge: ready,
    })
    expect(state.tools).toBe(0)
    expect(state.reason).toContain('enabled=false')
  })

  it('mcpIntegration=false 优先于阻断原因', () => {
    const state = describeMcpToolState({ mcpIntegration: false, blockedReason: 'parse error', bridge: ready })
    expect(state.reason).toContain('mcpIntegration=false')
  })

  it('空字符串 / 未定义阻断原因不会误触发阻断文案', () => {
    const empty = describeMcpToolState({ bridge: ready, blockedReason: '   ' })
    expect(empty.tools).toBe(1)
    expect(empty.reason).not.toContain('阻断')
    const absent = describeMcpToolState({ bridge: ready })
    expect(absent.tools).toBe(1)
  })

  it('阻断时的下一步不引导切回旧模式或修托管行', () => {
    const state = describeMcpToolState({ blockedReason: '解析补丁文件失败：boom' })
    expect(String(state.nextStep)).not.toContain('managed')
    expect(String(state.nextStep)).not.toContain('托管行')
    expect(String(state.nextStep)).toContain('重新保存设置')
  })
})
