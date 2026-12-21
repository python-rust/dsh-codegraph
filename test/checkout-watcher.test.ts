/**
 * 阶段 3：checkout Git HEAD watcher 单测（纯函数 + 注入的 fs watch / resolveHead）
 * 与一个真实 Git 仓库/worktree 集成用例。不启动真实 DSH 宿主或 codegraph CLI。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { createCheckoutWatcher, resolveCheckoutGitDirs } from '../src/checkout-watcher.js'
import type { WatcherHandleLike } from '../src/checkout-watcher.js'

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-cg-checkout-watcher-'))

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true })
})

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out')
    await sleep(5)
  }
}

function makeGitRepo(prefix: string, withIndex = false): string {
  const dir = mkdtempSync(join(sandbox, prefix + '-'))
  mkdirSync(join(dir, '.git'), { recursive: true })
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  if (withIndex) {
    mkdirSync(join(dir, '.codegraph'), { recursive: true })
    writeFileSync(join(dir, '.codegraph', 'codegraph.db'), 'db')
  }
  return dir
}

/** 构造真实布局的 linked worktree（.git 文件相对指向 main/.git/worktrees/<name>）。 */
function makeLinkedWorktree(prefix: string, withIndex = false): { main: string; worktree: string; gitDir: string } {
  const main = makeGitRepo(prefix + '-main', true)
  const worktree = join(main, '.agents', 'worktrees', 'wt')
  mkdirSync(worktree, { recursive: true })
  const gitDir = join(main, '.git', 'worktrees', 'wt')
  mkdirSync(gitDir, { recursive: true })
  writeFileSync(join(worktree, '.git'), 'gitdir: ../../../.git/worktrees/wt\n')
  writeFileSync(join(gitDir, 'commondir'), '../..\n')
  if (withIndex) {
    mkdirSync(join(worktree, '.codegraph'), { recursive: true })
    writeFileSync(join(worktree, '.codegraph', 'codegraph.db'), 'wt-db')
  }
  return { main, worktree, gitDir }
}

interface FakeWatchCall {
  path: string
  recursive: boolean
  handle: {
    listeners: Map<string, Array<(...args: unknown[]) => void>>
    closed: boolean
  }
}

function createFakeFsWatch(options: { throwOn?: (path: string) => boolean } = {}) {
  const calls: FakeWatchCall[] = []
  const watch = (path: string, opts?: { recursive?: boolean }): WatcherHandleLike => {
    if (options.throwOn?.(path) === true) throw new Error('watch failed: ' + path)
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const call: FakeWatchCall = { path, recursive: opts?.recursive === true, handle: { listeners, closed: false } }
    calls.push(call)
    const handle: WatcherHandleLike = {
      on(event, listener) {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return handle
      },
      close() {
        call.handle.closed = true
      },
      unref() {},
    }
    return handle
  }
  const emit = (path: string, event = 'change'): void => {
    for (const call of calls) {
      if (call.path !== path || call.handle.closed) continue
      for (const listener of call.handle.listeners.get(event) ?? []) listener()
    }
  }
  const emitAll = (event = 'change'): void => {
    for (const call of calls) {
      if (call.handle.closed) continue
      for (const listener of call.handle.listeners.get(event) ?? []) listener()
    }
  }
  return {
    watch,
    calls,
    emit,
    emitAll,
    allClosed: () => calls.every((call) => call.handle.closed),
  }
}

describe('resolveCheckoutGitDirs（纯函数）', () => {
  it('普通仓库：.git 目录、commonDir 等于 gitDir、linked=false', () => {
    const repo = makeGitRepo('plain')
    expect(resolveCheckoutGitDirs(repo)).toEqual({
      root: realpathSync(repo),
      gitDir: realpathSync(join(repo, '.git')),
      commonDir: realpathSync(join(repo, '.git')),
      linked: false,
    })
  })

  it('linked worktree：解析 .git 文件中的相对 gitdir 与 commondir', () => {
    const { main, worktree, gitDir } = makeLinkedWorktree('wt')
    expect(resolveCheckoutGitDirs(worktree)).toEqual({
      root: realpathSync(worktree),
      gitDir: realpathSync(gitDir),
      commonDir: realpathSync(join(main, '.git')),
      linked: true,
    })
  })

  it('linked worktree：没有 commondir 时 commonDir = gitDir；绝对 gitdir 也可解析', () => {
    const main = makeGitRepo('abs-main')
    const wt = mkdtempSync(join(sandbox, 'abs-wt-'))
    const gitDir = join(main, '.git', 'worktrees', 'abs')
    mkdirSync(gitDir, { recursive: true })
    writeFileSync(join(wt, '.git'), 'gitdir: ' + join(gitDir) + '\n')
    const resolved = resolveCheckoutGitDirs(wt)
    expect(resolved).toEqual({
      root: realpathSync(wt),
      gitDir: realpathSync(gitDir),
      commonDir: realpathSync(gitDir),
      linked: true,
    })
  })

  it('.git 文件只认首行 gitdir:；相对路径相对 checkout 根解析', () => {
    const main = makeGitRepo('rel-main')
    const wt = join(main, 'nested', 'wt')
    mkdirSync(wt, { recursive: true })
    const gitDir = join(main, '.git', 'worktrees', 'rel')
    mkdirSync(gitDir, { recursive: true })
    writeFileSync(join(wt, '.git'), 'gitdir: ../../.git/worktrees/rel\r\nignored\n')
    const resolved = resolveCheckoutGitDirs(wt)
    expect(resolved?.linked).toBe(true)
    expect(resolved?.gitDir).toBe(realpathSync(gitDir))
  })

  it('无效输入与损坏 .git 返回 undefined（不抛错）', () => {
    const plain = mkdtempSync(join(sandbox, 'plain-no-git-'))
    expect(resolveCheckoutGitDirs(plain)).toBeUndefined()
    expect(resolveCheckoutGitDirs(join(sandbox, 'no-such-dir'))).toBeUndefined()
    expect(resolveCheckoutGitDirs('')).toBeUndefined()
    const broken = mkdtempSync(join(sandbox, 'broken-git-'))
    writeFileSync(join(broken, '.git'), 'not-a-gitdir\n')
    expect(resolveCheckoutGitDirs(broken)).toBeUndefined()
    writeFileSync(join(broken, '.git'), 'gitdir: ../does-not-exist\n')
    expect(resolveCheckoutGitDirs(broken)).toBeUndefined()
    writeFileSync(join(broken, '.git'), 'gitdir:   \n')
    expect(resolveCheckoutGitDirs(broken)).toBeUndefined()
    const filePath = join(plain, 'file.txt')
    writeFileSync(filePath, 'x')
    expect(resolveCheckoutGitDirs(filePath)).toBeUndefined()
  })
})

describe('createCheckoutWatcher', () => {
  it('watch 幂等、初始基线不回调、只有 HEAD commit 变化才回调', async () => {
    const repo = makeGitRepo('watch-basic')
    const root = realpathSync(repo)
    let head: string | null | undefined = 'aaa'
    const fake = createFakeFsWatch()
    const onHeadChange = vi.fn()
    const watcher = createCheckoutWatcher({
      fsWatch: fake.watch,
      resolveHead: () => head,
      debounceMs: 5,
      pollIntervalMs: 0,
      onHeadChange,
    })
    expect(watcher.watch(repo)).toBe(true)
    expect(watcher.watch(repo)).toBe(true)
    expect(watcher.watchedRoots()).toEqual([root])
    const watchedTargets = fake.calls.map((call) => call.path)
    expect(watchedTargets).toEqual(expect.arrayContaining([
      join(root, '.git', 'HEAD'),
      join(root, '.git', 'logs', 'HEAD'),
      join(root, '.git', 'logs'),
      join(root, '.git'),
      join(root, '.git', 'packed-refs'),
      join(root, '.git', 'refs'),
    ]))
    expect(fake.calls.find((call) => call.path === join(root, '.git', 'refs'))?.recursive).toBe(true)

    await watcher.checkNow(repo)
    expect(onHeadChange).not.toHaveBeenCalled()
    await watcher.checkNow(repo)
    expect(onHeadChange).not.toHaveBeenCalled()

    head = 'bbb'
    await watcher.checkNow(repo)
    expect(onHeadChange).toHaveBeenCalledTimes(1)
    expect(onHeadChange).toHaveBeenCalledWith(root, { previous: 'aaa', head: 'bbb' })

    // resolveHead 返回 undefined（瞬时不确定）时跳过本轮比较，不误报变化
    head = undefined
    await watcher.checkNow(repo)
    expect(onHeadChange).toHaveBeenCalledTimes(1)
    head = 'bbb'
    await watcher.checkNow(repo)
    expect(onHeadChange).toHaveBeenCalledTimes(1)

    head = null
    await watcher.checkNow(repo)
    expect(onHeadChange).toHaveBeenCalledTimes(2)
    expect(onHeadChange).toHaveBeenLastCalledWith(root, { previous: 'bbb', head: null })

    watcher.dispose()
    expect(fake.allClosed()).toBe(true)
    expect(watcher.watchedRoots()).toEqual([])
  })

  it('fs.watch 事件防抖合并；HEAD 未变时事件不触发回调', async () => {
    const repo = makeGitRepo('watch-debounce')
    const realRoot = realpathSync(repo)
    let head: string | null | undefined = 'c1'
    const fake = createFakeFsWatch()
    const onHeadChange = vi.fn()
    const watcher = createCheckoutWatcher({
      fsWatch: fake.watch,
      resolveHead: () => head,
      debounceMs: 20,
      pollIntervalMs: 0,
      onHeadChange,
    })
    watcher.watch(repo)
    await watcher.checkNow(repo)

    // 同一 HEAD 下连续事件（比如 checkout 改多个文件）不触发回调
    head = 'c1'
    fake.emit(join(realRoot, '.git', 'HEAD'))
    fake.emit(join(realRoot, '.git', 'logs', 'HEAD'))
    await sleep(50)
    expect(onHeadChange).not.toHaveBeenCalled()

    // 事件爆发在防抖窗口内合并为一次检查
    head = 'c2'
    fake.emit(join(realRoot, '.git', 'HEAD'))
    fake.emit(join(realRoot, '.git', 'logs', 'HEAD'))
    fake.emit(join(realRoot, '.git', 'logs', 'HEAD'), 'rename')
    await waitFor(() => onHeadChange.mock.calls.length > 0)
    await sleep(40)
    expect(onHeadChange).toHaveBeenCalledTimes(1)
    expect(onHeadChange).toHaveBeenCalledWith(realRoot, { previous: 'c1', head: 'c2' })

    watcher.dispose()
  })

  it('没有 fs 事件时靠轮询兜底发现 HEAD 变化；dispose 后轮询停止', async () => {
    const repo = makeGitRepo('watch-poll')
    let head: string | null | undefined = 'p1'
    const fake = createFakeFsWatch()
    const onHeadChange = vi.fn()
    const watcher = createCheckoutWatcher({
      fsWatch: fake.watch,
      resolveHead: () => head,
      debounceMs: 5,
      pollIntervalMs: 15,
      onHeadChange,
    })
    watcher.watch(repo)
    await watcher.checkNow(repo)
    head = 'p2'
    await waitFor(() => onHeadChange.mock.calls.length === 1)
    expect(onHeadChange).toHaveBeenCalledWith(realpathSync(repo), { previous: 'p1', head: 'p2' })

    watcher.dispose()
    head = 'p3'
    await sleep(70)
    expect(onHeadChange).toHaveBeenCalledTimes(1)
    expect(fake.allClosed()).toBe(true)
  })

  it('root / .git 消失触发 onVanished，回收 watcher 与 timer，不删除 .codegraph', async () => {
    const repo = makeGitRepo('watch-vanish', true)
    const root = realpathSync(repo)
    const fake = createFakeFsWatch()
    const onVanished = vi.fn()
    const onHeadChange = vi.fn()
    const watcher = createCheckoutWatcher({
      fsWatch: fake.watch,
      resolveHead: () => 'h1',
      debounceMs: 5,
      pollIntervalMs: 15,
      onHeadChange,
      onVanished,
    })
    watcher.watch(repo)
    await watcher.checkNow(repo)
    // 只删 .git（模拟 checkout 不再是有效 Git 根）：.codegraph 必须保留
    rmSync(join(repo, '.git'), { recursive: true, force: true })
    await watcher.checkNow(repo)
    expect(onVanished).toHaveBeenCalledTimes(1)
    expect(onVanished).toHaveBeenCalledWith(root)
    expect(watcher.watchedRoots()).toEqual([])
    expect(fake.allClosed()).toBe(true)
    expect(existsSync(join(repo, '.codegraph', 'codegraph.db'))).toBe(true)
    expect(onHeadChange).not.toHaveBeenCalled()
    await sleep(50)
    expect(onVanished).toHaveBeenCalledTimes(1)
  })

  it('整个 root 目录消失也触发 onVanished（通过轮询/检查）', async () => {
    const repo = makeGitRepo('watch-rm-root')
    const root = realpathSync(repo)
    const fake = createFakeFsWatch()
    const onVanished = vi.fn()
    const watcher = createCheckoutWatcher({
      fsWatch: fake.watch,
      resolveHead: () => 'h1',
      debounceMs: 5,
      pollIntervalMs: 15,
      onVanished,
    })
    watcher.watch(repo)
    await watcher.checkNow(repo)
    rmSync(repo, { recursive: true, force: true })
    await waitFor(() => onVanished.mock.calls.length > 0)
    expect(onVanished).toHaveBeenCalledWith(root)
    expect(watcher.watchedRoots()).toEqual([])
    watcher.dispose()
  })

  it('watch 遇到无法解析 .git 的路径返回 false 并回调 onVanished', () => {
    const plain = mkdtempSync(join(sandbox, 'not-git-'))
    const onVanished = vi.fn()
    const watcher = createCheckoutWatcher({ fsWatch: createFakeFsWatch().watch, onVanished })
    expect(watcher.watch(plain)).toBe(false)
    expect(onVanished).toHaveBeenCalledTimes(1)
    expect(watcher.watchedRoots()).toEqual([])
  })

  it('部分 fs.watch 目标失败只降级，不阻止 watcher 工作', async () => {
    const repo = makeGitRepo('watch-degrade')
    const realRoot = realpathSync(repo)
    const fake = createFakeFsWatch({ throwOn: (path) => path.endsWith('logs') || path.endsWith('HEAD') })
    let head = 'd1'
    const onHeadChange = vi.fn()
    const watcher = createCheckoutWatcher({
      fsWatch: fake.watch,
      resolveHead: () => head,
      debounceMs: 5,
      pollIntervalMs: 0,
      onHeadChange,
    })
    expect(watcher.watch(repo)).toBe(true)
    await watcher.checkNow(repo)
    head = 'd2'
    await watcher.checkNow(repo)
    expect(onHeadChange).toHaveBeenCalledWith(realRoot, { previous: 'd1', head: 'd2' })
    watcher.dispose()
  })

  it('unwatch / unwatchWithin 清理对应 watcher 与 fs 句柄', async () => {
    const { main, worktree } = makeLinkedWorktree('unwatch')
    const fake = createFakeFsWatch()
    const onHeadChange = vi.fn()
    const watcher = createCheckoutWatcher({
      fsWatch: fake.watch,
      resolveHead: () => 'same',
      debounceMs: 5,
      pollIntervalMs: 0,
      onHeadChange,
    })
    watcher.watch(main)
    const mainCalls = fake.calls.length
    watcher.watch(worktree)
    expect(watcher.watchedRoots().sort()).toEqual([realpathSync(main), realpathSync(worktree)].sort())

    watcher.unwatch(main)
    expect(watcher.watchedRoots()).toEqual([realpathSync(worktree)])
    // main 的句柄全部关闭；worktree 新挂的句柄仍打开（linked worktree 的 gitDir 在
    // 主仓 .git/worktrees 下，不能用路径前缀区分，按调用批次判断）
    expect(fake.calls.slice(0, mainCalls).every((call) => call.handle.closed)).toBe(true)
    expect(fake.calls.slice(mainCalls).some((call) => !call.handle.closed)).toBe(true)

    watcher.watch(main)
    watcher.unwatchWithin(main)
    expect(watcher.watchedRoots()).toEqual([])
    expect(fake.allClosed()).toBe(true)
    watcher.dispose()
  })

  it('unwatchWithin 在路径已不存在时也能匹配（realpath 最近存在祖先）', () => {
    const repo = makeGitRepo('unwatch-missing')
    const fake = createFakeFsWatch()
    const watcher = createCheckoutWatcher({ fsWatch: fake.watch, resolveHead: () => 'x', pollIntervalMs: 0 })
    watcher.watch(repo)
    expect(watcher.watchedRoots()).toEqual([realpathSync(repo)])
    rmSync(repo, { recursive: true, force: true })
    watcher.unwatchWithin(repo)
    expect(watcher.watchedRoots()).toEqual([])
    expect(fake.allClosed()).toBe(true)
  })
})

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'user.name=Watcher Test', '-c', 'user.email=watcher@example.com', ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim()
}

describe('真实 Git 仓库与 worktree（git 可用时）', () => {
  it.skipIf(!hasGit)('解析真实 linked worktree 的 gitDir / commondir，并跟随 commit 变化', async () => {
    const repo = mkdtempSync(join(sandbox, 'real-git-'))
    try {
      execFileSync('git', ['init', '-b', 'main', repo], { stdio: 'ignore' })
    } catch {
      execFileSync('git', ['init', repo], { stdio: 'ignore' })
    }
    git(repo, ['commit', '--allow-empty', '-m', 'init'])
    const worktree = join(repo, '.agents', 'worktrees', 'real-wt')
    git(repo, ['worktree', 'add', '-b', 'real-wt-branch', worktree])

    const resolved = resolveCheckoutGitDirs(worktree)
    expect(resolved?.linked).toBe(true)
    expect(resolved?.root).toBe(realpathSync(worktree))
    expect(resolved?.commonDir).toBe(realpathSync(join(repo, '.git')))
    expect(resolved?.gitDir.startsWith(realpathSync(join(repo, '.git', 'worktrees')))).toBe(true)

    const onHeadChange = vi.fn()
    const watcher = createCheckoutWatcher({
      debounceMs: 10,
      pollIntervalMs: 40,
      onHeadChange,
    })
    try {
      expect(watcher.watch(repo)).toBe(true)
      // 建立初始 HEAD 基线
      await watcher.checkNow(repo)
      expect(onHeadChange).not.toHaveBeenCalled()

      // 同 commit 下切换分支：commit 未变，不触发
      git(repo, ['branch', 'same-commit'])
      git(repo, ['checkout', 'same-commit'])
      await sleep(120)
      await watcher.checkNow(repo)
      expect(onHeadChange).not.toHaveBeenCalled()

      // 新 commit：HEAD 变化触发回调
      git(repo, ['commit', '--allow-empty', '-m', 'second'])
      await waitFor(() => onHeadChange.mock.calls.length === 1, 4000)
      expect(onHeadChange.mock.calls[0]?.[0]).toBe(realpathSync(repo))
      expect(onHeadChange.mock.calls[0]?.[1]?.previous).not.toBe(onHeadChange.mock.calls[0]?.[1]?.head)
    } finally {
      watcher.dispose()
      try {
        git(repo, ['worktree', 'remove', '--force', worktree])
      } catch {
        /* 清理尽力而为 */
      }
    }
  })
})
