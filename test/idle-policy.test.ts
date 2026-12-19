import { describe, expect, it } from 'vitest'

import {
  IDLE_RECYCLE_DEFAULT_MINUTES,
  IDLE_RECYCLE_MIN_MINUTES,
  effectiveIdleRecycleMinutes,
  idleReclaimDetail,
  isAgentWorking,
  scanIdleAgent,
} from '../src/idle-policy.js'

const MINUTE = 60_000

describe('空闲回收：只有停止工作的 agent 才计时', () => {
  it('一直 running 的会话不会被回收，即使空闲起点已经很久', () => {
    const decision = scanIdleAgent({
      working: true,
      idleSince: 1_000,
      now: 1_000 + 3 * 60 * MINUTE,
      thresholdMinutes: 5,
    })
    expect(decision).toEqual({ kind: 'working', idleSince: undefined })
  })

  it('停止工作后才开始计时：4 分 59 秒保留，满 5 分钟回收', () => {
    const idleAt = 1_000 + 2 * 60 * MINUTE
    const started = scanIdleAgent({ working: false, idleSince: undefined, now: idleAt, thresholdMinutes: 5 })
    expect(started).toEqual({ kind: 'started', idleSince: idleAt })

    const almost = scanIdleAgent({
      working: false,
      idleSince: started.idleSince,
      now: idleAt + 5 * MINUTE - 1,
      thresholdMinutes: 5,
    })
    expect(almost).toEqual({ kind: 'waiting', idleSince: idleAt })

    const due = scanIdleAgent({
      working: false,
      idleSince: started.idleSince,
      now: idleAt + 5 * MINUTE,
      thresholdMinutes: 5,
    })
    expect(due).toEqual({ kind: 'reclaim', idleSince: idleAt })
  })

  it('长会话中途持续工作：旧空闲起点被清掉，重新空闲后从 0 计时', () => {
    // 挂载时 idle 起算；随后工作 3 小时，再空闲。旧策略会在中途用「上次用工具」时间回收。
    const mountedAt = 0
    let state = scanIdleAgent({ working: false, idleSince: undefined, now: mountedAt, thresholdMinutes: 5 })
    expect(state.kind).toBe('started')
    const working = scanIdleAgent({
      working: true,
      idleSince: state.idleSince,
      now: mountedAt + 3 * 60 * MINUTE,
      thresholdMinutes: 5,
    })
    expect(working).toEqual({ kind: 'working', idleSince: undefined })
    const idleAgain = scanIdleAgent({
      working: false,
      idleSince: undefined,
      now: mountedAt + 3 * 60 * MINUTE,
      thresholdMinutes: 5,
    })
    expect(idleAgain).toEqual({ kind: 'started', idleSince: mountedAt + 3 * 60 * MINUTE })
    expect(scanIdleAgent({
      working: false,
      idleSince: idleAgain.idleSince,
      now: mountedAt + 3 * 60 * MINUTE + 4 * MINUTE,
      thresholdMinutes: 5,
    }).kind).toBe('waiting')
  })

  it('阈值 <= 0 时不回收（0 本来就是关闭）', () => {
    expect(scanIdleAgent({
      working: false,
      idleSince: 1_000,
      now: 1_000 + 60 * MINUTE,
      thresholdMinutes: 0,
    }).kind).toBe('waiting')
  })

  it('只把 running 当成工作；idle / 缺失状态都按空闲处理', () => {
    expect(isAgentWorking({ status: 'running' })).toBe(true)
    expect(isAgentWorking({ status: 'idle' })).toBe(false)
    expect(isAgentWorking({})).toBe(false)
    expect(isAgentWorking(undefined)).toBe(false)
  })
})

describe('空闲回收结果文案', () => {
  it('按实际路径区分工具代理保留与工具已注销', () => {
    expect(idleReclaimDetail({ reclaimed: true, toolsRetained: true })).toBe('工具代理保留')
    expect(idleReclaimDetail({ reclaimed: true, toolsRetained: false })).toBe('工具已注销')
    expect(idleReclaimDetail({ reclaimed: false, toolsRetained: false })).toBe('')
    expect(idleReclaimDetail({ reclaimed: false, toolsRetained: true })).toBe('')
  })
})

describe('空闲回收配置：下限 5 分钟', () => {
  it('0 关闭、低于下限夹到 5、合法值保留、未配置用默认 60', () => {
    expect(IDLE_RECYCLE_MIN_MINUTES).toBe(5)
    expect(IDLE_RECYCLE_DEFAULT_MINUTES).toBe(60)
    expect(effectiveIdleRecycleMinutes(0)).toBe(0)
    expect(effectiveIdleRecycleMinutes(1)).toBe(5)
    expect(effectiveIdleRecycleMinutes(5)).toBe(5)
    expect(effectiveIdleRecycleMinutes(30)).toBe(30)
    expect(effectiveIdleRecycleMinutes(7.9)).toBe(7)
    expect(effectiveIdleRecycleMinutes(undefined)).toBe(60)
    expect(effectiveIdleRecycleMinutes(Number.NaN)).toBe(60)
  })
})
