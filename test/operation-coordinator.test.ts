/**
 * operation-coordinator 回归（假 bridge + 真实子进程 stub）：
 *   - 所有写都经 bridge.runMaintenance 单写者串行（含 stopped/failed 无上游）；
 *   - failed 且 maintenanceBlocked 时明确拒绝且不执行 work；
 *   - 排队取消立即拒绝且永不执行（无幽灵写）；运行中取消传 signal 并等 work settle；
 *   - 同 root 重复请求逐个串行执行（不合并/不丢失）；
 *   - assertAllowed 启动前与取得窗口后各复核一次；
 *   - dispose 取消队列、等待运行中 settle、之后拒绝新请求；
 *   - 写成功但重连失败：返回 work 原值，recoveryError 交给 onRecoveryFailure；
 *   - 真实子进程：取消 CLII 后下一操作等子进程 close 才启动。
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createBridge } from '../src/bridge.js'
import { runCodegraph } from '../src/cli-process.js'
import { createOperationCoordinator } from '../src/operation-coordinator.js'
import type { OperationBridge, OperationBridgeStatus } from '../src/operation-coordinator.js'
import { POSIX, rmStubDir, writeStubCli } from './stub-cli.js'

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function makeBridge(initial: OperationBridgeStatus, runMaintenance?: OperationBridge['runMaintenance']) {
  let current: OperationBridgeStatus = { ...initial }
  const calls = {
    status: 0,
    maintenance: 0,
    maintenanceSignals: [] as Array<AbortSignal | undefined>,
  }
  const bridge: OperationBridge = {
    status: () => {
      calls.status += 1
      return { ...current }
    },
    runMaintenance: async <T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
      calls.maintenance += 1
      calls.maintenanceSignals.push(signal)
      return runMaintenance !== undefined ? runMaintenance(work, signal) : work()
    },
  }
  return {
    bridge,
    calls,
    setStatus: (next: OperationBridgeStatus) => { current = { ...next } },
  }
}

describe('operation-coordinator', () => {
  it('bridge stopped（无 MCP/无上游）时仍经 runMaintenance 单写者串行，返回 work 原值', async () => {
    const { bridge, calls } = makeBridge({ state: 'stopped' })
    const coordinator = createOperationCoordinator({ bridge })
    const events: string[] = []
    let active = 0
    let maxActive = 0
    const work = (tag: string) => async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      events.push('start:' + tag)
      await delay(10)
      events.push('end:' + tag)
      active -= 1
      return tag
    }
    const results = await Promise.all([
      coordinator.run('/repo/a', work('1')),
      coordinator.run('/repo/a', work('2')),
      coordinator.run('/repo/b', work('3')),
    ])
    expect(results).toEqual(['1', '2', '3'])
    expect(maxActive).toBe(1)
    expect(events).toEqual(['start:1', 'end:1', 'start:2', 'end:2', 'start:3', 'end:3'])
    expect(calls.maintenance).toBe(3)
    expect(calls.maintenanceSignals).toHaveLength(3)
    expect(calls.maintenanceSignals.every((signal) => signal instanceof AbortSignal)).toBe(true)
  })

  it('bridge failed 且未 maintenanceBlocked 时仍经 runMaintenance 串行（由 bridge 直接执行 work）', async () => {
    const { bridge, calls } = makeBridge({ state: 'failed', error: 'upstream down' })
    const coordinator = createOperationCoordinator({ bridge })
    let active = 0
    let maxActive = 0
    const work = async (tag: string) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await delay(10)
      active -= 1
      return tag
    }
    const results = await Promise.all([
      coordinator.run('/repo', () => work('a')),
      coordinator.run('/repo', () => work('b')),
    ])
    expect(results).toEqual(['a', 'b'])
    expect(maxActive).toBe(1)
    expect(calls.maintenance).toBe(2)
  })

  it('bridge failed 且 maintenanceBlocked（连接/关闭未确认）时拒绝执行写，不执行 work 与维护', async () => {
    const { bridge, calls } = makeBridge({
      state: 'failed',
      maintenanceBlocked: true,
      recoveryError: 'reopen failed',
      error: 'boom',
    })
    const messages: string[] = []
    const coordinator = createOperationCoordinator({ bridge, onRecoveryFailure: (m) => messages.push(m) })
    let workCalls = 0
    const work = async () => {
      workCalls += 1
      return 'x'
    }
    await expect(coordinator.run('/repo', work)).rejects.toThrow(
      'CodeGraph bridge maintenance is unavailable: upstream connection or closure is still unconfirmed: reopen failed',
    )
    await expect(coordinator.run('/repo', work)).rejects.toMatchObject({ name: 'Error' })
    expect(workCalls).toBe(0)
    expect(calls.maintenance).toBe(0)
    // 同一 recoveryError 不重复通知
    expect(messages).toEqual(['reopen failed'])
  })

  it('bridge ready 时通过 runMaintenance 串行执行，传 AbortSignal，同 root 重复都执行', async () => {
    const { bridge, calls } = makeBridge({ state: 'ready' })
    const coordinator = createOperationCoordinator({ bridge })
    const events: string[] = []
    const workSignals: AbortSignal[] = []
    const results = await Promise.all([
      coordinator.run('/repo', async (signal) => {
        workSignals.push(signal)
        events.push('start:1')
        await delay(10)
        events.push('end:1')
        return 1
      }),
      coordinator.run('/repo', async (signal) => {
        workSignals.push(signal)
        events.push('start:2')
        await delay(10)
        events.push('end:2')
        return 2
      }),
    ])
    expect(results).toEqual([1, 2])
    expect(events).toEqual(['start:1', 'end:1', 'start:2', 'end:2'])
    expect(calls.maintenance).toBe(2)
    expect(workSignals).toHaveLength(2)
    expect(workSignals.every((signal) => signal instanceof AbortSignal)).toBe(true)
    expect(calls.maintenanceSignals).toHaveLength(2)
    expect(calls.maintenanceSignals.every((signal) => signal instanceof AbortSignal)).toBe(true)
    expect(calls.maintenanceSignals[0]?.aborted).toBe(false)
  })

  it('排队取消：立即以 AbortError/cancelled 拒绝并移出队列，之后不出现幽灵写', async () => {
    const { bridge } = makeBridge({ state: 'ready' })
    const coordinator = createOperationCoordinator({ bridge })
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const events: string[] = []
    const p1 = coordinator.run('/active', async () => {
      events.push('run:1')
      await gate
      return 'one'
    })
    const p2 = coordinator.run('/repo', async () => {
      events.push('run:2')
      return 'two'
    })
    const p3 = coordinator.run('/other', async () => {
      events.push('run:3')
      return 'three'
    })
    expect(events).toEqual(['run:1'])
    const cancelled = p2.catch((error: unknown) => error)
    coordinator.cancelWithin('/repo')
    await expect(cancelled).resolves.toMatchObject({ name: 'AbortError', cancelled: true })
    expect(events).toEqual(['run:1'])
    release()
    expect(await p1).toBe('one')
    expect(await p3).toBe('three')
    expect(events).toEqual(['run:1', 'run:3'])
    await delay(10)
    expect(events).toEqual(['run:1', 'run:3'])
  })

  it('排队取消支持 caller signal 与 cancelAll；运行中取消等 work settle 且不按成功结算', async () => {
    const { bridge } = makeBridge({ state: 'stopped' })
    const coordinator = createOperationCoordinator({ bridge })
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const events: string[] = []
    const p1 = coordinator.run('/a', async () => {
      events.push('run:1')
      await gate
      return 'one'
    })
    const controller = new AbortController()
    const p2 = coordinator.run('/b', async () => {
      events.push('run:2')
      return 'two'
    }, controller.signal)
    const p3 = coordinator.run('/c', async () => {
      events.push('run:3')
      return 'three'
    })
    controller.abort()
    await expect(p2).rejects.toMatchObject({ name: 'AbortError', cancelled: true })
    const p4 = coordinator.run('/d', async () => {
      events.push('run:4')
      return 'four'
    })
    const settled = { value: false }
    p1.then(() => { settled.value = true }, () => { settled.value = true })
    coordinator.cancelAll()
    await expect(p3).rejects.toMatchObject({ name: 'AbortError', cancelled: true })
    await expect(p4).rejects.toMatchObject({ name: 'AbortError', cancelled: true })
    await delay(10)
    expect(settled.value).toBe(false)
    release()
    // 取消标志已置位：work 正常返回也不按成功结算
    await expect(p1).rejects.toMatchObject({ name: 'AbortError', cancelled: true })
    expect(events).toEqual(['run:1'])
    // cancelAll 后实例保持可用
    expect(await coordinator.run('/a', async () => 'again')).toBe('again')
  })

  it('运行中取消：signal 传给 work/runMaintenance，等 work settle 后才启动下一个操作', async () => {
    const { bridge, calls } = makeBridge({ state: 'ready' })
    const coordinator = createOperationCoordinator({ bridge })
    const events: string[] = []
    let abortSeen = false
    let finishWork: () => void = () => {}
    const p1 = coordinator.run('/repo', async (signal) => {
      events.push('start:1')
      signal.addEventListener('abort', () => {
        abortSeen = true
        events.push('abort:1')
      })
      await new Promise<void>((resolve) => { finishWork = resolve })
      events.push('end:1')
      return 'one'
    })
    const p2 = coordinator.run('/other', async () => {
      events.push('start:2')
      return 'two'
    })
    coordinator.cancelWithin('/repo')
    expect(abortSeen).toBe(true)
    await delay(5)
    expect(events).toEqual(['start:1', 'abort:1'])
    expect(calls.maintenanceSignals[0]?.aborted).toBe(true)
    finishWork()
    await expect(p1).rejects.toMatchObject({ name: 'AbortError', cancelled: true })
    expect(await p2).toBe('two')
    expect(events).toEqual(['start:1', 'abort:1', 'end:1', 'start:2'])
    expect(calls.maintenance).toBe(2)
  })

  it('caller signal 在运行中中止会传给 work，work 的错误原样返回', async () => {
    const { bridge } = makeBridge({ state: 'ready' })
    const coordinator = createOperationCoordinator({ bridge })
    const controller = new AbortController()
    let workSignal: AbortSignal | undefined
    const p = coordinator.run('/repo', async (signal) => {
      workSignal = signal
      await new Promise<void>((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('work aborted')))
      })
      return 'never'
    }, controller.signal)
    controller.abort()
    await expect(p).rejects.toThrow('work aborted')
    expect(workSignal?.aborted).toBe(true)
  })

  it('assertAllowed 启动前抛错：不进入维护窗口也不执行 work', async () => {
    const { bridge, calls } = makeBridge({ state: 'ready' })
    const checks: string[] = []
    const coordinator = createOperationCoordinator({
      bridge,
      assertAllowed: (path) => {
        checks.push(path)
        throw new Error('not allowed now')
      },
    })
    let workCalls = 0
    await expect(coordinator.run('/repo', async () => {
      workCalls += 1
      return 1
    })).rejects.toThrow('not allowed now')
    expect(workCalls).toBe(0)
    expect(calls.maintenance).toBe(0)
    expect(checks).toEqual(['/repo'])
  })

  it('assertAllowed 取得窗口后复核抛错：窗口已进入但 work 不执行', async () => {
    const { bridge, calls } = makeBridge({ state: 'ready' })
    let checks = 0
    const coordinator = createOperationCoordinator({
      bridge,
      assertAllowed: () => {
        checks += 1
        if (checks === 2) throw new Error('target changed')
      },
    })
    let workCalls = 0
    await expect(coordinator.run('/repo', async () => {
      workCalls += 1
      return 1
    })).rejects.toThrow('target changed')
    expect(checks).toBe(2)
    expect(workCalls).toBe(0)
    expect(calls.maintenance).toBe(1)
  })

  it('等待维护窗口期间取消：取得窗口后检查失败，work 不执行（无幽灵写）', async () => {
    let invokeWindowWork: (() => void) | undefined
    const bridge: OperationBridge = {
      status: () => ({ state: 'ready' }),
      runMaintenance: <T>(work: () => Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
        invokeWindowWork = () => { work().then(resolve, reject) }
      }),
    }
    const coordinator = createOperationCoordinator({ bridge })
    let workCalls = 0
    const p = coordinator.run('/repo', async () => {
      workCalls += 1
      return 'never'
    })
    coordinator.cancelAll()
    expect(invokeWindowWork).toBeTypeOf('function')
    invokeWindowWork?.()
    await expect(p).rejects.toMatchObject({ name: 'AbortError', cancelled: true })
    expect(workCalls).toBe(0)
  })

  it('dispose：拒绝排队、取消运行中、等待运行中 settle，之后拒绝新请求且幂等', async () => {
    const { bridge } = makeBridge({ state: 'ready' })
    const coordinator = createOperationCoordinator({ bridge })
    const events: string[] = []
    const p1 = coordinator.run('/a', async (signal) => {
      events.push('start:1')
      await new Promise<void>((_, reject) => {
        signal.addEventListener('abort', () => {
          events.push('abort:1')
          setTimeout(() => reject(new Error('work stopped after abort')), 30)
        })
      })
      return 'never'
    })
    const p2 = coordinator.run('/b', async () => {
      events.push('start:2')
      return 'two'
    })
    expect(events).toEqual(['start:1'])
    let disposeDone = false
    const disposing = coordinator.dispose().then(() => { disposeDone = true })
    await expect(p2).rejects.toMatchObject({ name: 'AbortError', cancelled: true })
    await delay(10)
    expect(disposeDone).toBe(false)
    await expect(p1).rejects.toThrow('work stopped after abort')
    await disposing
    expect(disposeDone).toBe(true)
    expect(events).toEqual(['start:1', 'abort:1'])
    await expect(coordinator.run('/c', async () => {
      events.push('start:3')
      return 'three'
    })).rejects.toMatchObject({ name: 'AbortError', cancelled: true })
    await coordinator.dispose()
    expect(events).toEqual(['start:1', 'abort:1'])
  })

  it('写成功但重连失败：保留 work 返回值，recoveryError 经 onRecoveryFailure 通知并去重', async () => {
    let status: OperationBridgeStatus = { state: 'ready' }
    let nextRecovery: string | undefined
    let maintenanceCalls = 0
    const bridge: OperationBridge = {
      status: () => ({ ...status }),
      runMaintenance: async <T>(work: () => Promise<T>): Promise<T> => {
        maintenanceCalls += 1
        const value = await work()
        if (nextRecovery !== undefined) {
          status = { state: 'failed', recoveryError: nextRecovery }
          nextRecovery = undefined
        }
        return value
      },
    }
    const messages: string[] = []
    const coordinator = createOperationCoordinator({ bridge, onRecoveryFailure: (m) => messages.push(m) })
    nextRecovery = 'reopen failed'
    expect(await coordinator.run('/repo', async () => 'written')).toBe('written')
    expect(messages).toEqual(['reopen failed'])
    expect(maintenanceCalls).toBe(1)
    // failed 且无 maintenanceBlocked：下一个操作仍经 runMaintenance（由 bridge 直接执行 work）
    let directWork = 0
    expect(await coordinator.run('/repo', async () => {
      directWork += 1
      return 'direct'
    })).toBe('direct')
    expect(directWork).toBe(1)
    expect(maintenanceCalls).toBe(2)
    expect(messages).toEqual(['reopen failed'])
    // 恢复后再次失败能再次通知（recoveryError 清空后重新计）
    status = { state: 'ready' }
    expect(await coordinator.run('/repo', async () => 'ok')).toBe('ok')
    expect(maintenanceCalls).toBe(3)
    expect(messages).toEqual(['reopen failed'])
    nextRecovery = 'second failure'
    expect(await coordinator.run('/repo', async () => 'written-again')).toBe('written-again')
    expect(maintenanceCalls).toBe(4)
    expect(messages).toEqual(['reopen failed', 'second failure'])
  })

  it('写成功但维护重开失败且 maintenanceBlocked：保留写结果，后续操作被拒绝', async () => {
    let status: OperationBridgeStatus = { state: 'ready' }
    const bridge: OperationBridge = {
      status: () => ({ ...status }),
      runMaintenance: async <T>(work: () => Promise<T>): Promise<T> => {
        const value = await work()
        status = { state: 'failed', maintenanceBlocked: true, recoveryError: 'closure unconfirmed' }
        return value
      },
    }
    const messages: string[] = []
    const coordinator = createOperationCoordinator({ bridge, onRecoveryFailure: (m) => messages.push(m) })
    expect(await coordinator.run('/repo', async () => 'written')).toBe('written')
    expect(messages).toEqual(['closure unconfirmed'])
    let workCalls = 0
    await expect(coordinator.run('/repo', async () => {
      workCalls += 1
      return 'x'
    })).rejects.toThrow('closure unconfirmed')
    expect(workCalls).toBe(0)
    expect(messages).toEqual(['closure unconfirmed'])
  })

  it('cancelWithin 按 canonical 根/子路径匹配，不误伤 foo/bar2 兄弟路径', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-ops-paths-'))
    try {
      const root = join(dir, 'repo')
      const bar = join(root, 'foo', 'bar')
      const bar2 = join(root, 'foo', 'bar2')
      mkdirSync(bar, { recursive: true })
      mkdirSync(bar2, { recursive: true })
      const { bridge } = makeBridge({ state: 'ready' })
      const coordinator = createOperationCoordinator({ bridge })
      let release: () => void = () => {}
      const gate = new Promise<void>((resolve) => { release = resolve })
      const events: string[] = []
      const hold = coordinator.run('/hold', async () => {
        events.push('hold:start')
        await gate
        events.push('hold:end')
        return 'held'
      })
      const qExact = coordinator.run(bar, async () => {
        events.push('exact')
        return 'exact'
      })
      const qDeep = coordinator.run(join(bar, 'deep'), async () => {
        events.push('deep')
        return 'deep'
      })
      const qSibling = coordinator.run(bar2, async () => {
        events.push('sibling')
        return 'sibling'
      })
      const qSiblingDeep = coordinator.run(join(bar2, 'child'), async () => {
        events.push('siblingChild')
        return 'siblingChild'
      })
      coordinator.cancelWithin(bar)
      await expect(qExact).rejects.toMatchObject({ name: 'AbortError', cancelled: true })
      await expect(qDeep).rejects.toMatchObject({ name: 'AbortError', cancelled: true })
      release()
      expect(await hold).toBe('held')
      expect(await qSibling).toBe('sibling')
      expect(await qSiblingDeep).toBe('siblingChild')
      expect(events).toEqual(['hold:start', 'hold:end', 'sibling', 'siblingChild'])

      // 用 realpath 形式的 scope 取消 root 下嵌套路径；root 之外的同级目录不受影响
      let release2: () => void = () => {}
      const gate2 = new Promise<void>((resolve) => { release2 = resolve })
      const hold2 = coordinator.run('/hold-2', async () => {
        await gate2
        return 'held2'
      })
      const qNested = coordinator.run(join(realpathSync(root), 'nested'), async () => {
        events.push('nested')
        return 'nested'
      })
      const qOutside = coordinator.run(join(dir, 'outside'), async () => {
        events.push('outside')
        return 'outside'
      })
      coordinator.cancelWithin(realpathSync(root))
      await expect(qNested).rejects.toMatchObject({ name: 'AbortError', cancelled: true })
      release2()
      expect(await hold2).toBe('held2')
      expect(await qOutside).toBe('outside')
      expect(events).toEqual(['hold:start', 'hold:end', 'sibling', 'siblingChild', 'outside'])
    } finally {
      rmStubDir(dir)
    }
  })

  it.skipIf(!POSIX)('cancelWithin 经符号链接传入的根与真实路径等价匹配', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-ops-link-'))
    try {
      const root = join(dir, 'repo')
      const bar = join(root, 'foo', 'bar')
      const bar2 = join(root, 'foo', 'bar2')
      mkdirSync(join(bar, 'deep'), { recursive: true })
      mkdirSync(bar2, { recursive: true })
      const link = join(dir, 'link')
      symlinkSync(root, link, 'dir')
      const { bridge } = makeBridge({ state: 'ready' })
      const coordinator = createOperationCoordinator({ bridge })
      let release: () => void = () => {}
      const gate = new Promise<void>((resolve) => { release = resolve })
      const events: string[] = []
      const hold = coordinator.run('/hold', async () => {
        await gate
        return 'held'
      })
      const qReal = coordinator.run(bar, async () => {
        events.push('real')
        return 'real'
      })
      const qViaLink = coordinator.run(join(link, 'foo', 'bar'), async () => {
        events.push('viaLink')
        return 'viaLink'
      })
      const qViaLinkDeep = coordinator.run(join(link, 'foo', 'bar', 'deep'), async () => {
        events.push('viaLinkDeep')
        return 'viaLinkDeep'
      })
      const qViaLinkSibling = coordinator.run(join(link, 'foo', 'bar2'), async () => {
        events.push('viaLinkSibling')
        return 'viaLinkSibling'
      })
      // 用符号链接形式的 scope 取消，应按 canonical 真实路径匹配 bar 及其子路径
      coordinator.cancelWithin(join(link, 'foo', 'bar'))
      await expect(qReal).rejects.toMatchObject({ name: 'AbortError', cancelled: true })
      await expect(qViaLink).rejects.toMatchObject({ name: 'AbortError', cancelled: true })
      await expect(qViaLinkDeep).rejects.toMatchObject({ name: 'AbortError', cancelled: true })
      release()
      expect(await hold).toBe('held')
      expect(await qViaLinkSibling).toBe('viaLinkSibling')
      expect(events).toEqual(['viaLinkSibling'])
    } finally {
      rmStubDir(dir)
    }
  })

  it('work 成功返回后仅在 MCP 重开阶段 abort：保留写结果，不伪装成取消', async () => {
    let reopenStarted: () => void = () => {}
    const reopenGate = new Promise<void>((resolve) => { reopenStarted = resolve })
    const bridge: OperationBridge = {
      status: () => ({ state: 'ready' }),
      runMaintenance: async <T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
        const value = await work()
        await new Promise<void>((_, reject) => {
          reopenStarted()
          const abortError = (): Error => {
            const error = new Error('reopen aborted') as Error & { cancelled?: boolean }
            error.name = 'AbortError'
            error.cancelled = true
            return error
          }
          if (signal?.aborted) {
            reject(abortError())
            return
          }
          signal?.addEventListener('abort', () => reject(abortError()), { once: true })
        })
        return value
      },
    }
    let workFinished = false
    const coordinator = createOperationCoordinator({ bridge })
    const p = coordinator.run('/repo', async () => {
      workFinished = true
      return 'written'
    })
    await reopenGate
    expect(workFinished).toBe(true)
    coordinator.cancelWithin('/repo')
    await expect(p).resolves.toBe('written')
  })

  it('work 成功返回后重开阶段 abort 且 bridge 返回原值：仍解析为写结果', async () => {
    let reopenStarted: () => void = () => {}
    const reopenGate = new Promise<void>((resolve) => { reopenStarted = resolve })
    const bridge: OperationBridge = {
      status: () => ({ state: 'ready' }),
      runMaintenance: async <T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
        const value = await work()
        await new Promise<void>((resolve) => {
          reopenStarted()
          if (signal?.aborted) {
            resolve()
            return
          }
          signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        return value
      },
    }
    const coordinator = createOperationCoordinator({ bridge })
    const p = coordinator.run('/repo', async () => 'written')
    await reopenGate
    coordinator.cancelWithin('/repo')
    await expect(p).resolves.toBe('written')
  })

  it('createBridge + coordinator：stopped 写入未结束时 bridge.start() 不启动宿主，写完后才启动', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-ops-bridge-'))
    const neutral = join(dir, 'neutral')
    mkdirSync(neutral, { recursive: true })
    try {
      let loadClientCalls = 0
      const rootTools = new Map<string, { name: string }>()
      const definitions = [{
        name: 'mcp__codegraph__codegraph_explore',
        description: 'explore',
        parameters: {
          type: 'object',
          properties: { query: { type: 'string' }, projectPath: { type: 'string' } },
          required: ['query'],
        },
        execute: async () => 'ok',
      }]
      const scopeDefs = new WeakMap<object, unknown[]>()
      class FakeHost {
        private readonly control: { __isolated?: string; __key?: object }
        constructor(ctx: unknown) {
          const control = ctx as { __isolated?: string; __key?: object } | undefined
          if (control?.__isolated !== 'mcpClientHost' || control.__key === undefined) {
            throw new Error('service "mcpClientHost" has been registered at <root>')
          }
          this.control = control
        }
        validate(input: unknown): unknown {
          return input
        }
        mount() {
          const key = this.control.__key as object
          scopeDefs.set(key, definitions)
          const upstream = { state: 'connected', toolCount: definitions.length, connectedAt: Date.now() }
          return {
            ready: Promise.resolve({
              current: () => upstream,
              onChange: () => () => {},
              registers: (definition: unknown) => definitions.includes(definition as (typeof definitions)[number]),
              closure: () => ({ closeConfirmed: true }),
            }),
            dispose: async () => {
              scopeDefs.set(key, [])
              return { closeConfirmed: true }
            },
          }
        }
      }
      const scopeModule = {
        createScope: (_ctx: unknown, key: object) => ({
          ctx: {
            isolate: (name: string) => ({ __isolated: name, __key: key }),
            systemPrompt: { assemble: async () => ({ sections: [] }) },
          },
          dispose: async () => {},
        }),
      }
      const tools = {
        getAll: (scope?: unknown) => scope === undefined
          ? [...rootTools.values()]
          : (scopeDefs.get(scope as object) ?? []),
        register: (definition: unknown) => {
          const tool = definition as { name: string }
          if (rootTools.has(tool.name)) throw new Error('duplicate tool: ' + tool.name)
          rootTools.set(tool.name, tool)
          return () => {
            if (rootTools.get(tool.name) === tool) rootTools.delete(tool.name)
          }
        },
      }
      const bridge = createBridge({
        hostContext: { on: () => () => {}, get: () => undefined },
        loadClient: async () => {
          loadClientCalls += 1
          return { McpClientHost: FakeHost }
        },
        loadScope: async () => scopeModule,
        getTools: () => tools,
        serverName: 'codegraph',
        command: 'codegraph',
        neutralCwd: neutral,
        conflictWaitMs: 0,
        retryDelaysMs: [],
        logger: { log() {}, warn() {} },
      })
      const coordinator = createOperationCoordinator({ bridge })
      let writeStarted: () => void = () => {}
      const started = new Promise<void>((resolve) => { writeStarted = resolve })
      let releaseWrite: () => void = () => {}
      const gate = new Promise<void>((resolve) => { releaseWrite = resolve })
      const write = coordinator.run('/repo', async () => {
        writeStarted()
        await gate
        return 'written'
      })
      await started
      expect(bridge.status().state).toBe('stopped')
      const starting = bridge.start()
      // 给 start 的缺省 enqueue/微任务足够时间运行：若写绕过 lifecycleTail，此时已调用 loadClient
      await delay(30)
      expect(loadClientCalls).toBe(0)
      expect(bridge.status().state).toBe('stopped')
      expect(rootTools.size).toBe(0)
      releaseWrite()
      await expect(write).resolves.toBe('written')
      await starting
      expect(loadClientCalls).toBe(1)
      expect(bridge.status().state).toBe('ready')
      expect(rootTools.has('mcp__codegraph__codegraph_explore')).toBe(true)
      await bridge.stop()
    } finally {
      rmStubDir(dir)
    }
  })

  it.skipIf(!POSIX)('真实子进程：取消运行中 CLI 后，下一个操作等子进程 close 才启动', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-ops-'))
    try {
      const ready = join(dir, 'ready.txt')
      const cli = writeStubCli(dir, 'cli', [
        "process.on('SIGTERM', () => { setTimeout(() => process.exit(0), 200) })",
        'setInterval(() => {}, 1000)',
        `fs.writeFileSync(${JSON.stringify(ready)}, 'ready')`,
      ].join('\n'))
      const { bridge, calls } = makeBridge({ state: 'ready' })
      const coordinator = createOperationCoordinator({ bridge })
      const events: string[] = []
      const p1 = coordinator.run('/repo', async (signal) => {
        events.push('start:1')
        try {
          return await runCodegraph(cli, [], dir, 0, signal)
        } finally {
          events.push('end:1')
        }
      })
      while (!existsSync(ready)) await delay(20)
      const p2 = coordinator.run('/other', async () => {
        events.push('start:2')
        return 'two'
      })
      const abortedAt = Date.now()
      coordinator.cancelWithin('/repo')
      await expect(p1).rejects.toMatchObject({ name: 'AbortError', cancelled: true })
      expect(await p2).toBe('two')
      expect(Date.now() - abortedAt).toBeGreaterThanOrEqual(180)
      expect(events).toEqual(['start:1', 'end:1', 'start:2'])
      expect(calls.maintenance).toBe(2)
    } finally {
      rmStubDir(dir)
    }
  })
})
