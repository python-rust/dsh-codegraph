/**
 * bridge 模式的状态文案回归：root 代理工具在、上游失败/启动中、托管行空态自证。
 */
import { describe, expect, it } from 'vitest'
import { describeMcpToolState, withEmptyStateNote } from '../src/index.js'
import type { McpSyncStatus } from '../src/index.js'
import type { BridgeStatus } from '../src/bridge.js'

const status = (over: Partial<McpSyncStatus> = {}): McpSyncStatus => ({
  mode: 'none',
  indexed: false,
  indexState: 'none',
  ...over,
})

const bridge = (over: Partial<BridgeStatus> = {}): BridgeStatus => ({
  state: 'ready',
  tools: ['mcp__codegraph__codegraph_explore'],
  registeredTools: 1,
  ...over,
})

describe('bridge 模式状态文案', () => {
  it('稳定代理工具在时报告工具数并说明必须显式传 projectPath', () => {
    const state = describeMcpToolState({ status: status(), mode: 'bridge', mounts: 0, bridge: bridge() })
    expect(state.tools).toBe(1)
    expect(state.reason).toContain('projectPath')
    expect(state.reason).toContain('bridge')
    expect(state.nextStep).toBeUndefined()
  })

  it('上游启动中但没有代理工具时给出等待提示', () => {
    const state = describeMcpToolState({
      status: status(),
      mode: 'bridge',
      mounts: 0,
      bridge: bridge({ state: 'starting', tools: [], registeredTools: 0 }),
    })
    expect(state.tools).toBe(0)
    expect(state.reason).toContain('正在启动')
    expect(state.nextStep).toBeDefined()
  })

  it('bridge 失败时把真实错误和下一步暴露出来', () => {
    const state = describeMcpToolState({
      status: status(),
      mode: 'bridge',
      mounts: 0,
      bridge: bridge({ state: 'failed', tools: [], registeredTools: 0, error: 'upstream exploded' }),
    })
    expect(state.tools).toBe(0)
    expect(state.reason).toContain('upstream exploded')
    expect(state.nextStep).toBeDefined()
  })

  it('实战行被 bridge 挂起时，空托管行 note 说明原因而不是误导用户去修行', () => {
    const note = withEmptyStateNote(status(), {
      perAgent: false,
      perWorkspace: false,
      perBridge: true,
      manageEnabled: true,
      lines: [],
    })
    expect(note.note).toContain('bridge')
    expect(note.note).toContain('projectPath')
  })
})
