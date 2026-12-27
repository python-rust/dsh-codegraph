/**
 * cli-process 回归：
 *   - settleCliRun 的纯函数判定（超时优先于 close、成功、非零退出）；
 *   - 真实子进程 stub：stdout/stderr、Git 隔离 env、取消/超时等 close 才结算、
 *     已中止信号不 spawn、取消错误形状（cancelled=true / name='AbortError'）；
 *   - 升级定时器在 close 后清理（组长退出后，组内忽略 SIGTERM 的子孙不会在 3s 后
 *     被残留的 SIGKILL 定时器误杀）。
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCodegraph, settleCliRun } from '../src/cli-process.js'
import { POSIX, rmStubDir, writeStubCli } from './stub-cli.js'

const dirs: string[] = []
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cli-process-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmStubDir(dir)
})

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout')
    await delay(20)
  }
}

describe('settleCliRun（超时与 close 的竞态）', () => {
  const base = { command: 'codegraph', args: ['index', '--', '/tmp/proj'], timeoutMs: 600000, code: null, stdout: '', stderr: '' }

  it('超时优先于 close：被杀的子进程先触发 close，也必须报超时形状', () => {
    const outcome = settleCliRun({ ...base, timedOut: true, code: 1, stderr: '' })
    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    expect((outcome.error as { killed?: boolean }).killed).toBe(true)
    expect((outcome.error as { signal?: string }).signal).toBe('SIGTERM')
    expect((outcome.error as { timedOut?: boolean }).timedOut).toBe(true)
    expect(outcome.error.message).toContain('timeout')
  })

  it('正常退出：返回 stdout', () => {
    expect(settleCliRun({ ...base, timedOut: false, code: 0, stdout: 'ok' })).toEqual({ ok: true, stdout: 'ok' })
  })

  it('非零退出：错误信息带上 stderr（与 execFile 一致）', () => {
    const outcome = settleCliRun({ ...base, timedOut: false, code: 1, stderr: 'boom' })
    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    expect(outcome.error.message).toContain('boom')
    expect((outcome.error as { killed?: boolean }).killed).toBeUndefined()
    expect((outcome.error as { timedOut?: boolean }).timedOut).toBeUndefined()
  })
})

describe('runCodegraph（真实子进程 stub）', () => {
  it('成功、非零退出与 Git 隔离环境变量', async () => {
    const dir = makeDir()
    const cli = writeStubCli(dir, 'cli', [
      "const mode = process.argv[2]",
      "if (mode === 'ok') { process.stdout.write('hello'); process.exit(0) }",
      "if (mode === 'fail') { process.stderr.write('boom'); process.exit(3) }",
      "if (mode === 'env') { process.stdout.write(JSON.stringify({ count: process.env.GIT_CONFIG_COUNT, k0: process.env.GIT_CONFIG_KEY_0, v0: process.env.GIT_CONFIG_VALUE_0, k1: process.env.GIT_CONFIG_KEY_1, v1: process.env.GIT_CONFIG_VALUE_1 })); process.exit(0) }",
    ].join('\n'))
    await expect(runCodegraph(cli, ['ok'], dir, 5000)).resolves.toBe('hello')
    await expect(runCodegraph(cli, ['fail'], dir, 5000)).rejects.toThrow(/boom/)
    const env = JSON.parse(await runCodegraph(cli, ['env'], dir, 5000)) as Record<string, string>
    expect(env).toEqual({
      count: '2',
      k0: 'core.fsmonitor',
      v0: '',
      k1: 'core.hooksPath',
      v1: '/dev/null',
    })
  })

  it('已中止的 signal 直接以取消错误拒绝，不启动子进程（无幽灵写）', async () => {
    const dir = makeDir()
    const marker = join(dir, 'ran.txt')
    const cli = writeStubCli(dir, 'cli', `fs.writeFileSync(${JSON.stringify(marker)}, 'ran')`)
    const controller = new AbortController()
    controller.abort()
    await expect(runCodegraph(cli, [], dir, 5000, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
      cancelled: true,
      message: 'codegraph 命令已取消',
    })
    await delay(100)
    expect(existsSync(marker)).toBe(false)
  })

  it('运行中取消：SIGTERM 终止子进程并以 AbortError/cancelled 拒绝', async () => {
    const dir = makeDir()
    const ready = join(dir, 'ready.txt')
    const cli = writeStubCli(dir, 'cli', [
      `fs.writeFileSync(${JSON.stringify(ready)}, 'ready')`,
      'setInterval(() => {}, 1000)',
    ].join('\n'))
    const controller = new AbortController()
    const running = runCodegraph(cli, [], dir, 0, controller.signal)
    await waitFor(() => existsSync(ready))
    controller.abort()
    await expect(running).rejects.toMatchObject({ name: 'AbortError', cancelled: true })
  })

  it('超时：杀进程树并以 timedOut/killed/signal 形状拒绝', async () => {
    const dir = makeDir()
    const cli = writeStubCli(dir, 'cli', 'setInterval(() => {}, 1000)')
    const started = Date.now()
    await expect(runCodegraph(cli, [], dir, 120)).rejects.toMatchObject({
      timedOut: true,
      killed: true,
      signal: 'SIGTERM',
    })
    expect(Date.now() - started).toBeGreaterThanOrEqual(100)
  })

  it.skipIf(!POSIX)('取消必须等子进程 close：捕获 SIGTERM 后延迟退出的 stub 在 close 前不拒绝', async () => {
    const dir = makeDir()
    const ready = join(dir, 'ready.txt')
    const exited = join(dir, 'exited.txt')
    const cli = writeStubCli(dir, 'cli', [
      `fs.writeFileSync(${JSON.stringify(ready)}, 'ready')`,
      "process.on('SIGTERM', () => {",
      `  setTimeout(() => { fs.writeFileSync(${JSON.stringify(exited)}, 'bye'); process.exit(0) }, 200)`,
      '})',
      'setInterval(() => {}, 1000)',
    ].join('\n'))
    const controller = new AbortController()
    const running = runCodegraph(cli, [], dir, 0, controller.signal)
    await waitFor(() => existsSync(ready))
    const abortedAt = Date.now()
    controller.abort()
    await expect(running).rejects.toMatchObject({ name: 'AbortError', cancelled: true })
    expect(Date.now() - abortedAt).toBeGreaterThanOrEqual(180)
    expect(existsSync(exited)).toBe(true)
  })

  it.skipIf(!POSIX)('超时必须等子进程 close：捕获 SIGTERM 后延迟退出的 stub 在 close 前不拒绝', async () => {
    const dir = makeDir()
    const ready = join(dir, 'ready.txt')
    const cli = writeStubCli(dir, 'cli', [
      'process.on(\'SIGTERM\', () => {',
      '  setTimeout(() => process.exit(0), 200)',
      '})',
      'setInterval(() => {}, 1000)',
      `fs.writeFileSync(${JSON.stringify(ready)}, 'ready')`,
    ].join('\n'))
    // 超时档必须大于子进程的**最坏启动时间**：stub 是新 tmpdir 里的新文件，首次冷启动
    // （ESM 编译 + FS 缓存未热）实测可到 0.6–1.2s。档位小于启动时间时 SIGTERM 会按默认
    // 行为直接杀掉子进程——ready 写不出来（waitFor 必然超时）、"延迟退出"也无从验证。
    const timeoutMs = 4_000
    const started = Date.now()
    // 立刻挂上 rejection 处理：后续 waitFor 若失败，超时拒绝也不会变成 unhandled rejection
    // （旧写法 `await expect(running).rejects` 在 waitFor 抛错后才挂 handler，就是这个坑）。
    let failure: unknown
    let resolvedUnexpectedly = false
    const settled = runCodegraph(cli, [], dir, timeoutMs).then(
      () => { resolvedUnexpectedly = true },
      (error: unknown) => { failure = error },
    )
    await waitFor(() => existsSync(ready), 15_000)
    await settled
    expect(resolvedUnexpectedly).toBe(false)
    expect(failure).toMatchObject({
      timedOut: true,
      killed: true,
      signal: 'SIGTERM',
    })
    // SIGTERM → stub 延迟 200ms 退出：结算必须发生在 close 之后，而非 SIGTERM 一到就拒绝。
    expect(Date.now() - started).toBeGreaterThanOrEqual(timeoutMs + 180)
  }, 30_000)

  it.skipIf(!POSIX)('stdout 超限后保留 maxBuffer 错误，且升级链未被后续 data 清掉（忽略 SIGTERM 的 stub 不会挂起）', async () => {
    const dir = makeDir()
    const cli = writeStubCli(dir, 'cli', [
      "process.on('SIGTERM', () => {})",
      "const chunk = Buffer.alloc(1024 * 1024, 'a')",
      'for (let i = 0; i < 21; i += 1) fs.writeSync(1, chunk)',
      'setInterval(() => {}, 1000)',
    ].join('\n'))
    const started = Date.now()
    let caught: Error | undefined
    try {
      await runCodegraph(cli, [], dir, 0)
    } catch (error) {
      caught = error as Error
    }
    expect(caught?.message).toContain('stdout maxBuffer exceeded')
    expect(Date.now() - started).toBeGreaterThanOrEqual(2500)
  }, 15_000)

  it.skipIf(!POSIX)('升级定时器在 close 后清理：3s 后不会残留 SIGKILL 误杀组内子孙', async () => {
    const dir = makeDir()
    const tick = join(dir, 'tick.txt')
    const ready = join(dir, 'ready.txt')
    const grandchild = join(dir, 'grandchild.mjs')
    writeFileSync(grandchild, [
      "import fs from 'node:fs'",
      'const tickFile = process.argv[2]',
      "process.on('SIGTERM', () => {})",
      'setInterval(() => fs.writeFileSync(tickFile, String(Date.now())), 50)',
      '',
    ].join('\n'))
    const cli = writeStubCli(dir, 'cli', [
      "const cp = await import('node:child_process')",
      `const child = cp.spawn(process.execPath, [${JSON.stringify(grandchild)}, ${JSON.stringify(tick)}], { stdio: 'ignore' })`,
      `fs.writeFileSync(${JSON.stringify(ready)}, String(child.pid))`,
      "process.on('SIGTERM', () => { setTimeout(() => process.exit(0), 50) })",
      'setInterval(() => {}, 1000)',
    ].join('\n'))
    let grandchildPid: number | undefined
    try {
      const controller = new AbortController()
      const running = runCodegraph(cli, [], dir, 0, controller.signal)
      await waitFor(() => existsSync(ready))
      grandchildPid = Number(readFileSync(ready, 'utf8'))
      // 等子进程装好 SIGTERM 处理器并开始写 tick 再取消，避免默认信号处理直接杀掉子孙
      await waitFor(() => existsSync(tick))
      controller.abort()
      await expect(running).rejects.toMatchObject({ name: 'AbortError', cancelled: true })
      // 组长退出、close 已到达；等过 KILL_GRACE_MS(3000) 之后组内子孙应仍存活并持续写 tick。
      await delay(2500)
      const before = readFileSync(tick, 'utf8')
      await delay(900)
      const after = readFileSync(tick, 'utf8')
      expect(after).not.toBe(before)
      expect(Date.now() - Number(after)).toBeLessThan(300)
    } finally {
      if (grandchildPid !== undefined) {
        try {
          process.kill(grandchildPid, 'SIGKILL')
        } catch {
          /* 已退出 */
        }
      }
    }
  }, 15_000)
})
