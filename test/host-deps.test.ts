/**
 * 宿主依赖解析测试（本地 fork 新增）：用临时目录模拟 Desktop 的
 * `dsh/node_modules/@deepseek-ai/*` 布局，验证：
 *   - 从 DSH_INSTALL_DIR 解析到宿主副本并 import 成功；
 *   - 本插件解析的 dsh-scope 与宿主 dsh-mcp-client 内部 import 的是同一模块实例；
 *   - argv / resourcesPath 候选在纯 Node 下跳过 asar、在 Electron 下可用；
 *   - 宿主副本不存在时回退裸 import 并告警；
 *   - 宿主包目录存在但入口解析失败/import 失败时拒绝，不回退裸 import。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { hostRuntimeDirs, loadHostModule, resolveHostPackage, resolvePackageEntry } from '../src/host-deps.js'

const tempRoots: string[] = []

function makeTempHost(): { hostRoot: string; installDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'dsh-codegraph-host-deps-'))
  tempRoots.push(root)
  const hostRoot = join(root, 'dsh', 'node_modules', '@deepseek-ai')
  const installDir = join(hostRoot, 'dsh')
  mkdirSync(installDir, { recursive: true })
  const scopeDir = join(hostRoot, 'dsh-scope')
  mkdirSync(join(scopeDir, 'lib'), { recursive: true })
  writeFileSync(join(scopeDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-scope',
    version: '0.4.0-rc.1',
    type: 'module',
    exports: { '.': { types: './lib/types/index.d.ts', default: './lib/index.js' } },
  }))
  writeFileSync(join(scopeDir, 'lib', 'index.js'),
    "export const hostScopeToken = Symbol('host-scope');\nexport const createScope = () => hostScopeToken\n")
  const clientDir = join(hostRoot, 'dsh-mcp-client')
  mkdirSync(join(clientDir, 'lib'), { recursive: true })
  writeFileSync(join(clientDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-mcp-client',
    version: '0.4.0-rc.1',
    type: 'module',
    main: 'lib/index.js',
    exports: { '.': { types: './lib/types/index.d.ts', default: './lib/index.js' } },
  }))
  // 裸 import '@deepseek-ai/dsh-scope' 会从 clientDir/lib 向上找到 hostRoot 下的同名包；
  // 只有插件显式 import 的 scope 与它是同一文件 URL，下面的 === 才成立。
  writeFileSync(join(clientDir, 'lib', 'index.js'),
    "import { hostScopeToken } from '@deepseek-ai/dsh-scope'\nexport const usedScopeToken = hostScopeToken\nexport function apply() {}\n")
  return { hostRoot, installDir }
}

afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true })
})

describe('宿主依赖解析（host-deps）', () => {
  it('从 DSH_INSTALL_DIR 解析两个宿主包，且 dsh-mcp-client 与插件共用同一份 dsh-scope 实例', async () => {
    const { hostRoot, installDir } = makeTempHost()
    const options = {
      env: { DSH_INSTALL_DIR: installDir },
      argv: [] as string[],
      resourcesPath: undefined,
      electron: false,
    }
    const scope = await loadHostModule('@deepseek-ai/dsh-scope', options)
    const client = await loadHostModule('@deepseek-ai/dsh-mcp-client', options)
    expect(scope.resolution?.source).toBe('DSH_INSTALL_DIR')
    expect(scope.resolution?.hostDir).toBe(hostRoot)
    expect(scope.resolution?.entry).toBe(join(hostRoot, 'dsh-scope', 'lib', 'index.js'))
    expect(client.resolution?.entry).toBe(join(hostRoot, 'dsh-mcp-client', 'lib', 'index.js'))
    const scopeModule = scope.module as { hostScopeToken: symbol; createScope: () => symbol }
    const clientModule = client.module as { usedScopeToken: symbol }
    expect(clientModule.usedScopeToken).toBe(scopeModule.hostScopeToken)
    expect(scopeModule.createScope()).toBe(scopeModule.hostScopeToken)
  })

  it('DSH_INSTALL_DIR 指向 dsh 根目录时也能经 node_modules/@deepseek-ai 解析', () => {
    const { hostRoot } = makeTempHost()
    const dshRoot = join(hostRoot, '..', '..')
    const resolution = resolveHostPackage('@deepseek-ai/dsh-scope', {
      env: { DSH_INSTALL_DIR: dshRoot },
      argv: [] as string[],
      resourcesPath: undefined,
      electron: false,
    })
    expect(resolution?.entry).toBe(join(hostRoot, 'dsh-scope', 'lib', 'index.js'))
    expect(resolution?.source).toBe('DSH_INSTALL_DIR')
  })

  it('从宿主入口 argv 推导 // 从 Electron resourcesPath 推导 asar 目录，纯 Node 跳过 asar', () => {
    const argvPath = '/Applications/DSH.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js'
    // 用 POSIX 形态的夹具路径时，Windows 上 resolve 会落到当前盘；期望值按同一规则推导。
    const asarScopeDir = resolve('/Applications/DSH.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai')
    const electronDirs = hostRuntimeDirs({
      env: {},
      argv: ['/Applications/DSH.app/Contents/MacOS/DSH', argvPath],
      resourcesPath: undefined,
      electron: true,
    })
    expect(electronDirs).toContainEqual({
      dir: asarScopeDir,
      source: 'process.argv',
    })
    const resourcesDirs = hostRuntimeDirs({
      env: {},
      argv: [] as string[],
      resourcesPath: '/Applications/DSH.app/Contents/Resources',
      electron: true,
    })
    expect(resourcesDirs).toContainEqual({
      dir: asarScopeDir,
      source: 'electron-resources',
    })
    const plainNodeDirs = hostRuntimeDirs({
      env: {},
      argv: ['/usr/local/bin/node', argvPath],
      resourcesPath: '/Applications/DSH.app/Contents/Resources',
      electron: false,
    })
    expect(plainNodeDirs.some((candidate) => candidate.dir.split(/[\\/]/).some((segment) => segment.endsWith('.asar')))).toBe(false)
  })

  it('宿主路径没有该包时回退裸 import，并给出一次告警', async () => {
    const warnings: string[] = []
    const loaded = await loadHostModule('@deepseek-ai/dsh-scope', {
      env: {},
      argv: [] as string[],
      resourcesPath: undefined,
      electron: false,
      onWarn: (message) => warnings.push(message),
      importModule: async (specifier) => ({ fallbackSpecifier: specifier }),
    })
    expect(loaded.resolution).toBeUndefined()
    expect((loaded.module as { fallbackSpecifier: string }).fallbackSpecifier).toBe('@deepseek-ai/dsh-scope')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('回退到插件自身依赖解析')
  })

  it('宿主路径存在但入口文件缺失时解析抛错，不当作未命中', () => {
    const { installDir, hostRoot } = makeTempHost()
    const brokenDir = join(hostRoot, 'dsh-scope')
    rmSync(join(brokenDir, 'lib', 'index.js'))
    expect(() => resolveHostPackage('@deepseek-ai/dsh-scope', {
      env: { DSH_INSTALL_DIR: installDir },
      argv: [] as string[],
      resourcesPath: undefined,
      electron: false,
    })).toThrow(/入口不可解析.*入口文件不存在/)
    expect(() => resolvePackageEntry(brokenDir)).toThrow(/宿主包入口不可解析.*入口文件不存在/)
  })

  it('宿主命中但入口解析失败时 loadHostModule 拒绝，不调用回退 import', async () => {
    const { installDir, hostRoot } = makeTempHost()
    rmSync(join(hostRoot, 'dsh-scope', 'lib', 'index.js'))
    const imports: string[] = []
    const warnings: string[] = []
    await expect(loadHostModule('@deepseek-ai/dsh-scope', {
      env: { DSH_INSTALL_DIR: installDir },
      argv: [] as string[],
      resourcesPath: undefined,
      electron: false,
      onWarn: (message) => warnings.push(message),
      importModule: async (url) => { imports.push(url); return {} },
    })).rejects.toThrow(/拒绝回退到插件自身依赖解析/)
    expect(imports).toEqual([])
    expect(warnings).toEqual([])
  })

  it('宿主命中但 import 失败时直接拒绝，不回退裸 import', async () => {
    const { installDir, hostRoot } = makeTempHost()
    const imports: string[] = []
    const warnings: string[] = []
    await expect(loadHostModule('@deepseek-ai/dsh-scope', {
      env: { DSH_INSTALL_DIR: installDir },
      argv: [] as string[],
      resourcesPath: undefined,
      electron: false,
      onWarn: (message) => warnings.push(message),
      importModule: async (url) => { imports.push(url); throw new Error('host boom') },
    })).rejects.toThrow(/从宿主运行时载入 @deepseek-ai\/dsh-scope 失败/)
    expect(imports).toEqual([pathToFileURL(join(hostRoot, 'dsh-scope', 'lib', 'index.js')).href])
    expect(warnings).toEqual([])
  })

  it('宿主目录存在但没有该包时仍回退裸 import 并告警', async () => {
    const { installDir } = makeTempHost()
    const warnings: string[] = []
    const loaded = await loadHostModule('@deepseek-ai/dsh-not-there', {
      env: { DSH_INSTALL_DIR: installDir },
      argv: [] as string[],
      resourcesPath: undefined,
      electron: false,
      onWarn: (message) => warnings.push(message),
      importModule: async (specifier) => ({ fallbackSpecifier: specifier }),
    })
    expect(loaded.resolution).toBeUndefined()
    expect((loaded.module as { fallbackSpecifier: string }).fallbackSpecifier).toBe('@deepseek-ai/dsh-not-there')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('宿主运行时中没有该包')
  })
})
