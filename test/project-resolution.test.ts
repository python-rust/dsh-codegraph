/**
 * project-resolution 纯函数测试：只在隔离临时目录里造 Git/索引夹具，不启动真实 CLI、不打开
 * 任何 SQLite 库，也不触碰真实 HOME/DSH_HOME/用户索引。
 */
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  ancestorIndexAboveGitRoot,
  assertStatusRoot,
  canonicalPath,
  findGitWorktree,
  findGitWorktreeRoot,
  indexState,
  locateIndex,
  projectIdentity,
  resolveIndexedRoot,
} from '../src/project-resolution.js'

const POSIX = process.platform !== 'win32'
/** SQLite 文件头固定 100 字节；有效索引夹具至少这么大。 */
const DB_SIZE = 100
const sandbox = mkdtempSync(join(tmpdir(), 'dsh-cg-resolution-'))
const ENV_KEYS = ['HOME', 'DSH_HOME', 'CODEGRAPH_DIR', 'WSL_DISTRO_NAME', 'WSL_INTEROP'] as const
const originalEnv = new Map<string, string | undefined>()
let sequence = 0

beforeAll(() => {
  for (const key of ENV_KEYS) originalEnv.set(key, process.env[key])
  mkdirSync(join(sandbox, 'home'), { recursive: true })
  mkdirSync(join(sandbox, 'dsh-home'), { recursive: true })
  process.env.HOME = join(sandbox, 'home')
  process.env.DSH_HOME = join(sandbox, 'dsh-home')
})

afterEach(() => {
  for (const key of ['CODEGRAPH_DIR', 'WSL_DISTRO_NAME', 'WSL_INTEROP'] as const) {
    const original = originalEnv.get(key)
    if (original === undefined) delete process.env[key]
    else process.env[key] = original
  }
})

afterAll(() => {
  for (const key of ENV_KEYS) {
    const original = originalEnv.get(key)
    if (original === undefined) delete process.env[key]
    else process.env[key] = original
  }
  rmSync(sandbox, { recursive: true, force: true })
})

function freshDir(prefix: string): string {
  return mkdtempSync(join(sandbox, prefix))
}

function uniquePath(prefix: string): string {
  sequence += 1
  return join(sandbox, `${prefix}-${sequence}`)
}

function fakeSqliteBytes(size = DB_SIZE): Buffer {
  const bytes = Buffer.alloc(size)
  if (size >= 16) Buffer.from('SQLite format 3\u0000', 'latin1').copy(bytes)
  return bytes
}

function writeIndexDb(root: string, options: { dirName?: string; size?: number; content?: Buffer } = {}): string {
  const dir = join(root, options.dirName ?? '.codegraph')
  mkdirSync(dir, { recursive: true })
  const dbPath = join(dir, 'codegraph.db')
  writeFileSync(dbPath, options.content ?? fakeSqliteBytes(options.size ?? DB_SIZE))
  return dbPath
}

function makeGitRepo(prefix = 'git-'): string {
  const dir = freshDir(prefix)
  mkdirSync(join(dir, '.git'))
  return dir
}

function makeLinkedWorktree(main: string, relative = join('.agents', 'worktrees', 'wt')): string {
  const worktree = join(main, relative)
  mkdirSync(worktree, { recursive: true })
  writeFileSync(join(worktree, '.git'), 'gitdir: ../../.git/worktrees/wt\n')
  return worktree
}

function errorFrom(fn: () => void): Error {
  try {
    fn()
  } catch (error) {
    return error as Error
  }
  throw new Error('expected function to throw')
}

describe('canonicalPath 与 Git 工作树边界', () => {
  it('canonicalPath：已存在路径取 realpath，缺失路径回落 resolve', () => {
    const dir = freshDir('canon-')
    expect(canonicalPath(dir)).toBe(realpathSync(dir))
    const missing = join(dir, 'missing', 'leaf')
    expect(canonicalPath(missing)).toBe(resolve(missing))
  })

  it('findGitWorktree：根/子目录/文件路径/linked worktree/嵌套仓，不越到主仓', () => {
    const main = makeGitRepo('wt-main-')
    const sub = join(main, 'src', 'deep')
    mkdirSync(sub, { recursive: true })
    const file = join(sub, 'file.ts')
    writeFileSync(file, '')
    const realMain = realpathSync(main)
    expect(findGitWorktreeRoot(main)).toBe(realMain)
    expect(findGitWorktreeRoot(sub)).toBe(realMain)
    expect(findGitWorktreeRoot(file)).toBe(realMain)
    expect(findGitWorktree(main)).toEqual({ root: realMain, linked: false })

    const worktree = makeLinkedWorktree(main)
    const wtSub = join(worktree, 'src')
    mkdirSync(wtSub)
    expect(findGitWorktreeRoot(worktree)).toBe(realpathSync(worktree))
    expect(findGitWorktreeRoot(wtSub)).toBe(realpathSync(worktree))
    expect(findGitWorktreeRoot(worktree)).not.toBe(realMain)
    expect(findGitWorktree(worktree)).toEqual({ root: realpathSync(worktree), linked: true })

    const nested = join(main, 'vendor', 'nested')
    mkdirSync(join(nested, '.git'), { recursive: true })
    expect(findGitWorktreeRoot(nested)).toBe(realpathSync(nested))
    expect(findGitWorktree(nested)).toEqual({ root: realpathSync(nested), linked: false })

    const plain = freshDir('plain-')
    expect(findGitWorktreeRoot(plain)).toBeUndefined()
    expect(findGitWorktreeRoot(join(main, 'no-such-path'))).toBeUndefined()
  })

  it.runIf(POSIX)('链接路径：Git 工作树与子目录经符号链接解析到真实根', () => {
    const repo = makeGitRepo('git-sym-')
    const sub = join(repo, 'pkg')
    mkdirSync(sub)
    const linkRepo = uniquePath('link-repo')
    const linkSub = uniquePath('link-sub')
    symlinkSync(repo, linkRepo, 'dir')
    symlinkSync(sub, linkSub, 'dir')
    const realRepo = realpathSync(repo)
    expect(findGitWorktreeRoot(linkRepo)).toBe(realRepo)
    expect(findGitWorktreeRoot(linkSub)).toBe(realRepo)
    expect(findGitWorktree(linkRepo)).toEqual({ root: realRepo, linked: false })
  })
})

describe('索引识别：只认 codegraph.db 且不小于 SQLite 文件头', () => {
  it('有效索引（>=100 字节）覆盖 Git 根、子目录、文件路径与非 Git 显式索引', () => {
    const repo = makeGitRepo('idx-git-')
    writeIndexDb(repo)
    const realRepo = realpathSync(repo)
    expect(locateIndex(repo)).toEqual({ state: 'indexed', projectPath: realRepo })
    expect(indexState(repo)).toBe('indexed')
    expect(resolveIndexedRoot(repo)).toBe(realRepo)

    const nestedDir = join(repo, 'src', 'deep')
    mkdirSync(nestedDir, { recursive: true })
    const file = join(nestedDir, 'a.ts')
    writeFileSync(file, '')
    expect(locateIndex(nestedDir)).toEqual({ state: 'indexed', projectPath: realRepo })
    expect(locateIndex(file)).toEqual({ state: 'indexed', projectPath: realRepo })
    expect(locateIndex(join(repo, 'not-created-yet'))).toEqual({ state: 'indexed', projectPath: realRepo })

    const plain = freshDir('idx-plain-')
    writeIndexDb(plain)
    const realPlain = realpathSync(plain)
    const plainSub = join(plain, 'pkg')
    mkdirSync(plainSub)
    expect(locateIndex(plainSub)).toEqual({ state: 'indexed', projectPath: realPlain })
    expect(resolveIndexedRoot(plainSub)).toBe(realPlain)
  })

  it('空库、零字节、短于 100 字节、目录或仅 lessons.db/其他 *.db 都不算索引', () => {
    const repo = makeGitRepo('idx-bad-')
    mkdirSync(join(repo, '.codegraph'))
    expect(locateIndex(repo)).toEqual({ state: 'not-a-project' })
    expect(indexState(repo)).toBe('not-a-project')
    expect(resolveIndexedRoot(repo)).toBeUndefined()

    const indexDir = join(repo, '.codegraph')
    writeFileSync(join(indexDir, 'lessons.db'), fakeSqliteBytes(2048))
    writeFileSync(join(indexDir, 'other.db'), fakeSqliteBytes(2048))
    writeFileSync(join(indexDir, 'codegraph.lock'), '')
    expect(locateIndex(repo)).toEqual({ state: 'not-a-project' })

    const db = join(indexDir, 'codegraph.db')
    writeFileSync(db, Buffer.alloc(0))
    expect(indexState(repo)).toBe('not-a-project')
    writeFileSync(db, fakeSqliteBytes(16))
    expect(indexState(repo)).toBe('not-a-project')
    writeFileSync(db, fakeSqliteBytes(99))
    expect(indexState(repo)).toBe('not-a-project')
    expect(projectIdentity(repo)).toBeUndefined()

    rmSync(db)
    mkdirSync(db)
    expect(indexState(repo)).toBe('not-a-project')
    rmSync(db, { recursive: true })

    writeFileSync(join(indexDir, 'codegraph.db-wal'), fakeSqliteBytes(4096))
    writeFileSync(join(indexDir, 'codegraph.db-shm'), fakeSqliteBytes(4096))
    expect(locateIndex(repo)).toEqual({ state: 'not-a-project' })

    writeFileSync(db, fakeSqliteBytes(100))
    expect(locateIndex(repo)).toEqual({ state: 'indexed', projectPath: realpathSync(repo) })
  })

  it('空/无效 .codegraph 不截断向上查找；跨 .git 边界不借父仓索引', () => {
    const outer = makeGitRepo('outer-')
    writeIndexDb(outer)
    const realOuter = realpathSync(outer)
    const sub = join(outer, 'packages', 'child')
    mkdirSync(join(sub, '.codegraph'), { recursive: true })
    writeFileSync(join(sub, '.codegraph', 'lessons.db'), fakeSqliteBytes(200))
    const deep = join(sub, 'src')
    mkdirSync(deep)
    expect(locateIndex(deep)).toEqual({ state: 'indexed', projectPath: realOuter })

    const nested = join(outer, 'vendor', 'nested')
    mkdirSync(join(nested, '.git'), { recursive: true })
    mkdirSync(join(nested, 'src'))
    expect(locateIndex(nested)).toEqual({ state: 'missing' })
    expect(indexState(join(nested, 'src'))).toBe('missing')
    expect(resolveIndexedRoot(nested)).toBeUndefined()

    mkdirSync(join(nested, '.codegraph'))
    writeFileSync(join(nested, '.codegraph', 'lessons.db'), fakeSqliteBytes(200))
    writeFileSync(join(nested, '.codegraph', 'codegraph.db'), fakeSqliteBytes(99))
    expect(locateIndex(join(nested, 'src'))).toEqual({ state: 'not-a-project' })
    expect(resolveIndexedRoot(nested)).toBeUndefined()
  })

  it('linked worktree（.git 文件）不借用主仓索引，独立索引可解析', () => {
    const main = makeGitRepo('wt-index-main-')
    writeIndexDb(main)
    const worktree = makeLinkedWorktree(main)
    const wtSub = join(worktree, 'src')
    mkdirSync(wtSub)
    expect(locateIndex(worktree)).toEqual({ state: 'missing' })
    expect(locateIndex(wtSub)).toEqual({ state: 'missing' })
    expect(resolveIndexedRoot(worktree)).toBeUndefined()
    expect(findGitWorktree(worktree)).toEqual({ root: realpathSync(worktree), linked: true })

    writeIndexDb(worktree)
    expect(locateIndex(wtSub)).toEqual({ state: 'indexed', projectPath: realpathSync(worktree) })
    expect(locateIndex(wtSub)?.projectPath).not.toBe(realpathSync(main))
  })

  it('Git 根内独立子项目索引按自身根解析，不强制 indexRoot === gitRoot', () => {
    const repo = makeGitRepo('subidx-')
    writeIndexDb(repo)
    const pkg = join(repo, 'packages', 'a')
    const pkgSub = join(pkg, 'src')
    mkdirSync(pkgSub, { recursive: true })
    writeIndexDb(pkg)
    expect(locateIndex(pkgSub)).toEqual({ state: 'indexed', projectPath: realpathSync(pkg) })
    expect(resolveIndexedRoot(pkgSub)).toBe(realpathSync(pkg))
    expect(findGitWorktreeRoot(pkgSub)).toBe(realpathSync(repo))
    expect(locateIndex(repo)).toEqual({ state: 'indexed', projectPath: realpathSync(repo) })

    const sibling = join(repo, 'packages', 'b')
    mkdirSync(sibling)
    expect(locateIndex(sibling)).toEqual({ state: 'indexed', projectPath: realpathSync(repo) })
  })

  it.runIf(POSIX)('符号链接路径解析到真实索引根', () => {
    const repo = makeGitRepo('idx-sym-')
    writeIndexDb(repo)
    const sub = join(repo, 'pkg')
    mkdirSync(sub)
    const linkRepo = uniquePath('idx-link-repo')
    const linkSub = uniquePath('idx-link-sub')
    symlinkSync(repo, linkRepo, 'dir')
    symlinkSync(sub, linkSub, 'dir')
    expect(locateIndex(linkRepo)).toEqual({ state: 'indexed', projectPath: realpathSync(repo) })
    expect(locateIndex(linkSub)).toEqual({ state: 'indexed', projectPath: realpathSync(repo) })
    expect(findGitWorktreeRoot(linkSub)).toBe(realpathSync(repo))
  })

  it('根变化：子项目索引失效后回落 Git 根，根索引也失效后变成未索引', () => {
    const repo = makeGitRepo('root-change-')
    writeIndexDb(repo)
    const pkg = join(repo, 'pkg')
    mkdirSync(join(pkg, 'src'), { recursive: true })
    writeIndexDb(pkg)
    const sub = join(pkg, 'src')
    expect(locateIndex(sub)).toEqual({ state: 'indexed', projectPath: realpathSync(pkg) })

    writeFileSync(join(pkg, '.codegraph', 'codegraph.db'), Buffer.alloc(32))
    expect(locateIndex(sub)).toEqual({ state: 'indexed', projectPath: realpathSync(repo) })

    writeFileSync(join(repo, '.codegraph', 'codegraph.db'), Buffer.alloc(0))
    expect(locateIndex(sub)).toEqual({ state: 'not-a-project' })
    expect(resolveIndexedRoot(sub)).toBeUndefined()

    writeIndexDb(repo)
    expect(locateIndex(sub)).toEqual({ state: 'indexed', projectPath: realpathSync(repo) })
  })

  it('自定义 CODEGRAPH_DIR：合法单段名生效；空白/非法值按上游回落 .codegraph，不误判未索引', () => {
    const repo = makeGitRepo('custom-')
    writeIndexDb(repo)
    writeIndexDb(repo, { dirName: '.codegraph-win' })
    process.env.CODEGRAPH_DIR = '.codegraph-win'
    expect(locateIndex(repo)).toEqual({ state: 'indexed', projectPath: realpathSync(repo) })
    expect(projectIdentity(repo)).toContain(join(realpathSync(repo), '.codegraph-win', 'codegraph.db'))

    process.env.CODEGRAPH_DIR = '   '
    expect(locateIndex(repo)).toEqual({ state: 'indexed', projectPath: realpathSync(repo) })
    expect(projectIdentity(repo)).toContain(join(realpathSync(repo), '.codegraph', 'codegraph.db'))

    process.env.CODEGRAPH_DIR = '.codegraph-empty'
    mkdirSync(join(repo, '.codegraph-empty'))
    expect(locateIndex(repo)).toEqual({ state: 'not-a-project' })

    // 上游 codeGraphDirName 对非法值只警告并回落 .codegraph：必须与 CLI 一致，不能当作 missing 触发自动 init。
    for (const bad of ['..', '../outside', 'a/b', '/tmp/absolute', 'a\\b', '.']) {
      process.env.CODEGRAPH_DIR = bad
      expect(locateIndex(repo)).toEqual({ state: 'indexed', projectPath: realpathSync(repo) })
      expect(resolveIndexedRoot(repo)).toBe(realpathSync(repo))
      expect(projectIdentity(repo)).toContain(join(realpathSync(repo), '.codegraph', 'codegraph.db'))
    }

    // 非法覆盖不会被当成越界目录读取：外部目录有库，仍未索引的根仍返回 missing。
    const badRoot = makeGitRepo('custom-bad-')
    const escape = join(dirname(badRoot), 'escape-custom-outside')
    mkdirSync(escape)
    writeFileSync(join(escape, 'codegraph.db'), fakeSqliteBytes(200))
    process.env.CODEGRAPH_DIR = '../escape-custom-outside'
    expect(locateIndex(badRoot)).toEqual({ state: 'missing' })
    expect(resolveIndexedRoot(badRoot)).toBeUndefined()
    expect(projectIdentity(badRoot)).toBeUndefined()
  })

  it('假库分层：>=100 字节的非 SQLite 文件只是文件系统提示，权威 status 仍会拒绝', () => {
    const repo = makeGitRepo('fake-db-')
    mkdirSync(join(repo, '.codegraph'))
    writeFileSync(join(repo, '.codegraph', 'codegraph.db'), Buffer.alloc(100, 0x41))
    expect(locateIndex(repo)).toEqual({ state: 'indexed', projectPath: realpathSync(repo) })
    const error = errorFrom(() => assertStatusRoot(repo, { initialized: false, projectPath: repo }))
    expect(error.message).toMatch(/未初始化/)
  })
})

describe('assertStatusRoot：权威 CLI 状态必须属于确认根', () => {
  const root = mkdtempSync(join(sandbox, 'status-'))
  const realRoot = realpathSync(root)

  it('通过：initialized 为 true、projectPath 规范化等于 root、worktreeMismatch 为 null/false/缺失', () => {
    expect(() => assertStatusRoot(root, { initialized: true, projectPath: root })).not.toThrow()
    expect(() => assertStatusRoot(root, { initialized: true, projectPath: realRoot })).not.toThrow()
    expect(() => assertStatusRoot(root, { initialized: true, projectPath: `${realRoot}/.` })).not.toThrow()
    expect(() => assertStatusRoot(root, { initialized: true, projectPath: `${root}/`, worktreeMismatch: null })).not.toThrow()
    expect(() => assertStatusRoot(root, { initialized: true, projectPath: root, worktreeMismatch: false })).not.toThrow()
    expect(() => assertStatusRoot(realRoot, { initialized: true, projectPath: root })).not.toThrow()
  })

  it.runIf(POSIX)('通过：root 为指向真实目录的符号链接时按真实路径比较', () => {
    const link = uniquePath('status-link')
    symlinkSync(root, link, 'dir')
    expect(() => assertStatusRoot(link, { initialized: true, projectPath: realRoot })).not.toThrow()
  })

  it('拒绝：非对象、未初始化、projectPath 缺失/非字符串/为空/非绝对路径/与 root 不一致', () => {
    for (const bad of [null, undefined, 'ok', 42, []]) {
      expect(errorFrom(() => assertStatusRoot(root, bad)).message).toMatch(/无法识别/)
    }
    expect(errorFrom(() => assertStatusRoot(root, { initialized: false, projectPath: root })).message).toMatch(/未初始化/)
    expect(errorFrom(() => assertStatusRoot(root, { initialized: 'true', projectPath: root })).message).toMatch(/未初始化/)
    expect(errorFrom(() => assertStatusRoot(root, { initialized: true })).message).toMatch(/projectPath/)
    expect(errorFrom(() => assertStatusRoot(root, { initialized: true, projectPath: 123 })).message).toMatch(/projectPath/)
    expect(errorFrom(() => assertStatusRoot(root, { initialized: true, projectPath: '  ' })).message).toMatch(/projectPath/)
    expect(errorFrom(() => assertStatusRoot(root, { initialized: true, projectPath: 'relative/project' })).message).toMatch(/绝对路径/)
    expect(errorFrom(() => assertStatusRoot(root, { initialized: true, projectPath: 'project' })).message).toMatch(/绝对路径/)
    expect(errorFrom(() => assertStatusRoot(root, { initialized: true, projectPath: '.' })).message).toMatch(/绝对路径/)
    expect(errorFrom(() => assertStatusRoot(root, { initialized: true, projectPath: join(root, 'child') })).message).toMatch(/不一致/)
    expect(errorFrom(() => assertStatusRoot(root, { initialized: true, projectPath: dirname(root) })).message).toMatch(/不一致/)
  })

  it('拒绝：顶层或 index 元数据存在 worktreeMismatch，并给出可操作提示', () => {
    const mismatch = { worktreeRoot: join(root, 'worktree'), indexRoot: join(root, 'main') }
    const topLevel = errorFrom(() => assertStatusRoot(root, {
      initialized: true,
      projectPath: root,
      worktreeMismatch: mismatch,
    }))
    expect(topLevel.message).toMatch(/worktreeMismatch/)
    expect(topLevel.message).toContain(mismatch.worktreeRoot)
    expect(topLevel.message).toContain(mismatch.indexRoot)

    expect(errorFrom(() => assertStatusRoot(root, {
      initialized: true,
      projectPath: root,
      worktreeMismatch: true,
    })).message).toMatch(/worktreeMismatch/)
    expect(errorFrom(() => assertStatusRoot(root, {
      initialized: true,
      projectPath: root,
      index: { worktreeMismatch: mismatch },
    })).message).toMatch(/worktreeMismatch/)
    expect(errorFrom(() => assertStatusRoot(root, {
      initialized: true,
      projectPath: root,
      index: { worktreeMismatch: true },
    })).message).toMatch(/worktreeMismatch/)

    expect(errorFrom(() => assertStatusRoot(root, {
      initialized: true,
      projectPath: dirname(root),
      worktreeMismatch: mismatch,
    })).message).toMatch(/worktreeMismatch/)
  })
})

describe('projectIdentity：稳定索引身份', () => {
  it('未索引/短库/目录返回 undefined；有效库返回含路径与稳定身份的信息', () => {
    const repo = makeGitRepo('ident-')
    expect(projectIdentity(repo)).toBeUndefined()
    mkdirSync(join(repo, '.codegraph'))
    expect(projectIdentity(repo)).toBeUndefined()
    const db = join(repo, '.codegraph', 'codegraph.db')
    writeFileSync(db, fakeSqliteBytes(99))
    expect(projectIdentity(repo)).toBeUndefined()
    writeFileSync(db, fakeSqliteBytes(100))
    const identity = projectIdentity(repo)
    expect(typeof identity).toBe('string')
    expect(identity).toContain(realpathSync(db))
    const sub = join(repo, 'src')
    mkdirSync(sub)
    expect(projectIdentity(sub)).toBeUndefined()

    const plain = freshDir('ident-plain-')
    writeIndexDb(plain)
    expect(projectIdentity(plain)).toContain(realpathSync(join(plain, '.codegraph', 'codegraph.db')))
  })

  it('WAL/内容追加不改变身份；更换数据库文件后身份变化', () => {
    const repo = makeGitRepo('ident-stable-')
    const db = writeIndexDb(repo)
    const first = projectIdentity(repo)
    expect(first).toBeDefined()
    writeFileSync(join(repo, '.codegraph', 'codegraph.db-wal'), fakeSqliteBytes(4096))
    writeFileSync(join(repo, '.codegraph', 'codegraph.db-shm'), fakeSqliteBytes(4096))
    appendFileSync(db, Buffer.alloc(64))
    expect(projectIdentity(repo)).toBe(first)

    const replacement = join(repo, '.codegraph', 'replacement.tmp')
    writeFileSync(replacement, fakeSqliteBytes(200))
    renameSync(replacement, db)
    const second = projectIdentity(repo)
    expect(second).toBeDefined()
    expect(second).not.toBe(first)
  })

  it.runIf(POSIX)('符号链接根与真实根共享同一索引身份', () => {
    const repo = makeGitRepo('ident-sym-')
    const db = writeIndexDb(repo)
    const link = uniquePath('ident-link')
    symlinkSync(repo, link, 'dir')
    expect(projectIdentity(link)).toBe(projectIdentity(repo))
    expect(projectIdentity(link)).toContain(realpathSync(db))
  })
})

describe('ancestorIndexAboveGitRoot：检测可能被上游借用的父仓索引', () => {
  it('从 Git 根之上找最近有效索引，跳过空/无效索引库和其他 *.db', () => {
    const top = freshDir('anc-top-')
    writeIndexDb(top)
    const mid = join(top, 'a', 'b')
    mkdirSync(mid, { recursive: true })
    writeIndexDb(mid)
    const repo = join(mid, 'repo')
    mkdirSync(join(repo, '.git'), { recursive: true })
    writeIndexDb(repo)
    expect(ancestorIndexAboveGitRoot(repo)).toBe(realpathSync(mid))

    rmSync(join(mid, '.codegraph'), { recursive: true })
    mkdirSync(join(mid, '.codegraph'))
    writeFileSync(join(mid, '.codegraph', 'lessons.db'), fakeSqliteBytes(200))
    writeFileSync(join(mid, '.codegraph', 'other.db'), fakeSqliteBytes(200))
    writeFileSync(join(mid, '.codegraph', 'codegraph.db'), fakeSqliteBytes(99))
    expect(ancestorIndexAboveGitRoot(repo)).toBe(realpathSync(top))

    writeFileSync(join(top, '.codegraph', 'codegraph.db'), Buffer.alloc(0))
    expect(ancestorIndexAboveGitRoot(repo)).toBeUndefined()
  })
})
