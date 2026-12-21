/**
 * bridge 状态文案回归（bridge-only）：describeMcpToolState 的 state / registeredTools / error
 * 映射与 nextStep 文案。托管行 / 多模式字段已删除，这里只测唯一 bridge 模式。
 */
import { describe, expect, it } from 'vitest'
import { describeMcpToolState } from '../src/index.js'
import type { BridgeStatus } from '../src/bridge.js'

const bridge = (over: Partial<BridgeStatus> = {}): BridgeStatus => ({
  state: 'ready',
  tools: ['codegraph_explore'],
  registeredTools: 1,
  ...over,
})

describe('bridge 状态文案', () => {
  it('ready 且有稳定代理工具：报告工具数并说明必须显式传 projectPath', () => {
    const state = describeMcpToolState({ bridge: bridge() })
    expect(state.tools).toBe(1)
    expect(state.reason).toContain('projectPath')
    expect(state.reason).toContain('MCP bridge')
    expect(state.nextStep).toBeUndefined()
  })

  it('starting / restarting / stopping 都没有工具并给出等待提示', () => {
    for (const [stateName, verb] of [['starting', '正在启动'], ['restarting', '正在重启'], ['stopping', '正在停止']] as const) {
      const state = describeMcpToolState({ bridge: bridge({ state: stateName, tools: [], registeredTools: 0 }) })
      expect(state.tools, stateName).toBe(0)
      expect(state.reason, stateName).toContain(verb)
      expect(state.nextStep, stateName).toBeDefined()
    }
  })

  it('failed 时把真实错误和下一步暴露出来', () => {
    const state = describeMcpToolState({
      bridge: bridge({ state: 'failed', tools: [], registeredTools: 0, error: 'upstream exploded' }),
    })
    expect(state.tools).toBe(0)
    expect(state.reason).toContain('upstream exploded')
    expect(state.reason).toContain('state=failed')
    expect(state.nextStep).toBeDefined()
  })

  it('failed 且关闭未确认（maintenanceBlocked）：说明阻断而不是催用户重新保存设置', () => {
    const state = describeMcpToolState({
      bridge: bridge({
        state: 'failed', tools: [], registeredTools: 0,
        error: 'upstream close unconfirmed', maintenanceBlocked: true, recoveryError: 'old close failed',
      }),
    })
    expect(state.tools).toBe(0)
    expect(state.reason).toContain('未确认')
    expect(state.reason).toContain('state=failed')
    expect(String(state.nextStep)).toContain('重载')
    expect(String(state.nextStep)).not.toContain('切回')
  })

  it('失联/重开失败：只在 recoveryError 存在时提恢复失败，不把可重连状态误报为启动失败', () => {
    const failed = describeMcpToolState({
      bridge: bridge({ state: 'failed', tools: [], registeredTools: 0, error: 'gave up', recoveryError: 'reopen timeout' }),
    })
    expect(failed.reason).toContain('失联')
    expect(failed.reason).toContain('reopen timeout')
    expect(failed.reason).not.toContain('启动失败')
    const plain = describeMcpToolState({
      bridge: bridge({ state: 'failed', tools: [], registeredTools: 0, error: 'boom' }),
    })
    expect(plain.reason).not.toContain('恢复失败')
    const reconnecting = describeMcpToolState({
      bridge: bridge({ state: 'restarting', tools: [], registeredTools: 0, upstreamState: 'reconnecting' }),
    })
    expect(reconnecting.tools).toBe(0)
    expect(reconnecting.reason).toContain('正在重启')
  })

  it('ready 但上游 0 个工具：tools=0 并提示检查上游，而不是说工具可用', () => {
    const state = describeMcpToolState({ bridge: bridge({ registeredTools: 0 }) })
    expect(state.tools).toBe(0)
    expect(state.reason).toContain('没有暴露任何代理工具')
    expect(state.nextStep).toBeDefined()
  })

  it('stopped（或缺少 bridge 快照）：tools=0，下一步提示开启 MCP 集成或重载', () => {
    const stopped = describeMcpToolState({ bridge: bridge({ state: 'stopped', tools: [], registeredTools: 0 }) })
    expect(stopped.tools).toBe(0)
    expect(stopped.reason).toContain('未启动')
    expect(stopped.nextStep).toContain('重载')
    const missing = describeMcpToolState({})
    expect(missing.tools).toBe(0)
    expect(missing.nextStep).toBeDefined()
  })

  it('所有状态的文案都不再提旧托管行 / 多模式切换', () => {
    const states: Array<Partial<BridgeStatus>> = [
      {},
      { state: 'starting', tools: [], registeredTools: 0 },
      { state: 'restarting', tools: [], registeredTools: 0 },
      { state: 'stopping', tools: [], registeredTools: 0 },
      { state: 'failed', tools: [], registeredTools: 0, error: 'boom' },
      { state: 'stopped', tools: [], registeredTools: 0 },
      { registeredTools: 0 },
    ]
    for (const over of states) {
      const result = describeMcpToolState({ bridge: bridge(over) })
      expect(result.reason, JSON.stringify(over)).not.toContain('托管行')
      expect(result.reason, JSON.stringify(over)).not.toContain('managed')
      expect(result.reason, JSON.stringify(over)).not.toContain('per-agent')
      expect(String(result.nextStep ?? ''), JSON.stringify(over)).not.toContain('切回')
    }
  })
})
