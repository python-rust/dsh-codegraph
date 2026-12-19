/**
 * 从**运行中的 DSH 宿主**解析可选的 `@deepseek-ai/*` 共享依赖（dsh-mcp-client / dsh-scope）。
 *
 * 为什么不能只靠普通 `import('@deepseek-ai/dsh-scope')`：
 * 本插件以本地路径（profile `link:`）加载时，Node 的裸说明符解析从插件真实路径向上找
 * `node_modules`；桌面版 DSH 的包在 `app.asar` 里，不在插件祖先目录中，于是会落到
 * 仓库自己安装的旧版 devDependency 副本。`dsh-scope` 的 scope 身份是**模块内局部 Symbol**，
 * 两份副本各有一个 Symbol：mcp-client 用宿主那份，插件用旧那份时 `scopeOf()` 会静默返回
 * undefined，按 agent/工作区隔离退化成全局共享。这里改为显式解析宿主包的文件 URL 再
 * `import(fileUrl)`，保证与宿主 mcp-client 内部 import 的是同一个模块实例。
 *
 * 解析来源（按优先级）：
 *   1. `process.env.DSH_INSTALL_DIR`（典型为 `<...>/node_modules/@deepseek-ai/dsh`）的兄弟目录；
 *      注意：DSH 桌面宿主进程通常不把该变量放入 `process.env`（只注入 bash 执行环境），
 *      桌面实际命中下面的 resourcesPath / argv 候选；只有显式注入 env 的部署才会走这里。
 *   2. Electron 的 `process.resourcesPath`（`<...>/Resources/app.asar/dsh/node_modules/@deepseek-ai`）；
 *   3. `process.argv[1]`（宿主入口脚本）祖先链里的 `.../node_modules/@deepseek-ai`。
 *
 * 宿主运行时没有该包时才回退到普通裸 import（纯 Node 开发/测试环境），并打一条告警。
 * 如果宿主包目录存在但 package.json/入口无法解析，或入口找到了但 import 失败，直接报错，
 * 不再回退到旧副本——那会掩盖真正的宿主不兼容。
 *
 * asar 路径只在 Electron 运行时可用（普通 Node 的 fs 不认 asar）；纯 Node 下自动跳过 `.asar`
 * 候选，避免测试进程从继承的 `DSH_INSTALL_DIR` 误读不可访问路径。
 */
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const HOST_PACKAGE_PREFIX = '@deepseek-ai/'
const HOST_SCOPE_DIR = '@deepseek-ai'

export interface HostRuntimeOptions {
  /** 默认 `process.env`。 */
  env?: Record<string, string | undefined>
  /** 默认 `process.argv`。 */
  argv?: readonly string[]
  /** 默认 Electron 的 `process.resourcesPath`（纯 Node 下为 undefined）。 */
  resourcesPath?: string
  /** 默认 `fs.existsSync`；测试可注入。 */
  exists?: (path: string) => boolean
  /** 默认 `fs.readFileSync(path, 'utf8')`；测试可注入。 */
  readText?: (path: string) => string
  /** 默认按 `process.versions.electron` 是否存在判断；测试可注入。 */
  electron?: boolean
}

export type HostRuntimeSource = 'DSH_INSTALL_DIR' | 'electron-resources' | 'process.argv'

export interface HostRuntimeDir {
  /** 包含 `dsh` / `dsh-scope` / `dsh-mcp-client` 等包目录的 `@deepseek-ai` 目录。 */
  dir: string
  source: HostRuntimeSource
}

export interface HostModuleResolution {
  specifier: string
  /** 解析到的入口文件绝对路径（Electron 下可位于 app.asar 内）。 */
  entry: string
  /** 给动态 import 使用的 file URL。 */
  url: string
  /** 所在宿主 `@deepseek-ai` 目录。 */
  hostDir: string
  source: HostRuntimeSource
}

export interface LoadHostModuleOptions extends HostRuntimeOptions {
  /** 宿主副本缺失、回退裸 import 时调用（应只用于告警）。 */
  onWarn?: (message: string) => void
  /** 成功从宿主解析时调用（可用于一次性诊断日志）。 */
  onResolved?: (resolution: HostModuleResolution) => void
  /** 默认 `url => import(url)`；测试可注入。 */
  importModule?: (url: string) => Promise<unknown>
  /** 为 false 时禁止回退到裸 import（默认 true）。 */
  fallback?: boolean
}

export interface LoadedHostModule {
  module: unknown
  /** 从宿主解析成功时给出；走裸 import 回退时为 undefined。 */
  resolution?: HostModuleResolution
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isAsarPath(path: string): boolean {
  return path.split(/[\\/]+/).some((segment) => segment.toLowerCase().endsWith('.asar'))
}

const NODE_IMPORT_CONDITIONS = new Set(['node', 'import', 'default'])

/** 按 Node ESM 条件（node / import / default）从 exports 目标里选一个相对路径。 */
function pickExportsTarget(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    for (const item of value) {
      const picked = pickExportsTarget(item)
      if (picked !== undefined) return picked
    }
    return undefined
  }
  if (value === null || typeof value !== 'object') return undefined
  for (const [condition, target] of Object.entries(value as Record<string, unknown>)) {
    if (!NODE_IMPORT_CONDITIONS.has(condition)) continue
    const picked = pickExportsTarget(target)
    if (picked !== undefined) return picked
  }
  return undefined
}

/** 从 package.json 的 exports 根条件里取 ESM 入口（没有 exports 时退回 module / main / lib/index.js）。 */
function entryFromManifest(manifest: Record<string, unknown>): string | undefined {
  const exportsField = manifest.exports
  let relative: string | undefined
  if (typeof exportsField === 'string') {
    relative = exportsField
  } else if (exportsField !== null && typeof exportsField === 'object') {
    const record = exportsField as Record<string, unknown>
    const hasSubpaths = Object.keys(record).some((key) => key.startsWith('.'))
    relative = hasSubpaths ? pickExportsTarget(record['.']) : pickExportsTarget(record)
  }
  if (relative === undefined && typeof manifest.module === 'string') relative = manifest.module
  if (relative === undefined && typeof manifest.main === 'string') relative = manifest.main
  if (relative === undefined) relative = 'lib/index.js'
  return relative
}

/**
 * 探明一个包目录的入口状态；用于区分「布局里没有这个包」与「有包但不可用」。
 */
export type PackageEntryInspection =
  | { status: 'found'; entry: string }
  | { status: 'not-found' }
  | { status: 'invalid'; reason: string }

/**
 * 读取宿主包目录的 package.json 并解析入口文件。
 *
 * 包目录不存在 → not-found；包目录存在但 manifest/入口不可解析 → invalid。两者不能混为一谈：
 * 后者若回退到插件旧副本，会掩盖宿主升级后的布局变化。
 */
export function inspectPackageEntry(
  packageDir: string,
  exists: (path: string) => boolean = existsSync,
  readText: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): PackageEntryInspection {
  if (!exists(packageDir)) return { status: 'not-found' }
  const manifestPath = join(packageDir, 'package.json')
  if (!exists(manifestPath)) return { status: 'invalid', reason: '包目录存在但缺少 package.json' }
  let manifest: unknown
  try {
    manifest = JSON.parse(readText(manifestPath))
  } catch (error) {
    return { status: 'invalid', reason: 'package.json 无法解析：' + messageOf(error) }
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { status: 'invalid', reason: 'package.json 不是对象' }
  }
  const relative = entryFromManifest(manifest as Record<string, unknown>)
  if (relative === undefined || relative === '') return { status: 'invalid', reason: 'package.json 没有可用入口' }
  const entry = resolve(packageDir, relative)
  const prefix = packageDir.endsWith(sep) ? packageDir : packageDir + sep
  // 入口必须落在包目录内部：package.json 来自宿主，但没必要接受 ../ 越界。
  if (entry !== packageDir && !entry.startsWith(prefix)) {
    return { status: 'invalid', reason: '入口路径越出包目录：' + relative }
  }
  if (!exists(entry)) return { status: 'invalid', reason: '入口文件不存在：' + relative }
  return { status: 'found', entry }
}

/**
 * 仅返回入口路径：not-found 返回 undefined；入口不可解析时直接抛错。
 * 需要平铺状态（不抛错）时使用 {@link inspectPackageEntry}。
 */
export function resolvePackageEntry(
  packageDir: string,
  exists: (path: string) => boolean = existsSync,
  readText: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): string | undefined {
  const inspection = inspectPackageEntry(packageDir, exists, readText)
  if (inspection.status === 'invalid') {
    throw new Error('宿主包入口不可解析（' + packageDir + '）：' + inspection.reason)
  }
  return inspection.status === 'found' ? inspection.entry : undefined
}

/** 只处理 `@deepseek-ai/<pkg>`；其它说明符交给调用方走普通 import。 */
export function packageNameOf(specifier: string): string | undefined {
  if (!specifier.startsWith(HOST_PACKAGE_PREFIX)) return undefined
  const rest = specifier.slice(HOST_PACKAGE_PREFIX.length)
  const slash = rest.indexOf('/')
  const name = slash === -1 ? rest : rest.slice(0, slash)
  return name === '' ? undefined : name
}

/** 列出可能承载宿主 `@deepseek-ai/*` 包的目录（按优先级、去重）。 */
export function hostRuntimeDirs(options: HostRuntimeOptions = {}): HostRuntimeDir[] {
  const env = options.env ?? process.env
  const argv = options.argv ?? process.argv
  const electron = options.electron ?? process.versions.electron !== undefined
  const resourcesPath = options.resourcesPath
    ?? (typeof (process as { resourcesPath?: unknown }).resourcesPath === 'string'
      ? (process as { resourcesPath?: string }).resourcesPath
      : undefined)
  const candidates: HostRuntimeDir[] = []
  const add = (dir: string | undefined, source: HostRuntimeSource): void => {
    if (dir === undefined || dir === '') return
    const absolute = resolve(dir)
    if (!electron && isAsarPath(absolute)) return
    if (candidates.some((candidate) => candidate.dir === absolute)) return
    candidates.push({ dir: absolute, source })
  }

  const installDir = env.DSH_INSTALL_DIR
  if (typeof installDir === 'string' && installDir.trim() !== '') {
    const installPath = resolve(installDir)
    const parent = dirname(installPath)
    if (basename(parent) === HOST_SCOPE_DIR) add(parent, 'DSH_INSTALL_DIR')
    if (basename(installPath) === HOST_SCOPE_DIR) add(installPath, 'DSH_INSTALL_DIR')
    // 有的部署把 DSH_INSTALL_DIR 指向 dsh 包根（其下再有 node_modules/@deepseek-ai）。
    add(join(installPath, 'node_modules', HOST_SCOPE_DIR), 'DSH_INSTALL_DIR')
    // 兜底：即使父目录不是 @deepseek-ai（例如指向 .../dsh 根），也把它的兄弟目录作为候选；
    // 是否有效由后续 resolvePackageEntry 按包判断。
    add(parent, 'DSH_INSTALL_DIR')
  }

  if (typeof resourcesPath === 'string' && resourcesPath !== '') {
    add(join(resourcesPath, 'app.asar', 'dsh', 'node_modules', HOST_SCOPE_DIR), 'electron-resources')
    add(join(resourcesPath, 'app.asar.unpacked', 'dsh', 'node_modules', HOST_SCOPE_DIR), 'electron-resources')
    add(join(resourcesPath, 'dsh', 'node_modules', HOST_SCOPE_DIR), 'electron-resources')
  }

  // Electron 主进程 argv[1] 通常是 .../app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js。
  const script = argv[1]
  if (typeof script === 'string' && script !== '') {
    let current = dirname(resolve(script))
    for (let depth = 0; depth < 10; depth += 1) {
      if (basename(current) === HOST_SCOPE_DIR && basename(dirname(current)) === 'node_modules') {
        add(current, 'process.argv')
        break
      }
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }

  return candidates
}

interface HostPackageFailure {
  packageDir: string
  source: HostRuntimeSource
  reason: string
}

interface HostPackageLookup {
  resolution?: HostModuleResolution
  failures: HostPackageFailure[]
  /** 布局里没有这个包的候选目录（用于回退告警）。 */
  checked: string[]
}

/** 在所有宿主候选目录里查找一个包；入口不可解析的候选记为 failure，不当作未命中。 */
function lookupHostPackage(specifier: string, options: HostRuntimeOptions): HostPackageLookup {
  const packageName = packageNameOf(specifier)
  if (packageName === undefined) return { failures: [], checked: [] }
  const failures: HostPackageFailure[] = []
  const checked: string[] = []
  for (const candidate of hostRuntimeDirs(options)) {
    const packageDir = join(candidate.dir, packageName)
    const inspection = inspectPackageEntry(packageDir, options.exists, options.readText)
    if (inspection.status === 'not-found') {
      checked.push(candidate.dir + '（缺少 ' + packageName + '）')
      continue
    }
    if (inspection.status === 'invalid') {
      failures.push({ packageDir, source: candidate.source, reason: inspection.reason })
      continue
    }
    return {
      resolution: {
        specifier,
        entry: inspection.entry,
        url: pathToFileURL(inspection.entry).href,
        hostDir: candidate.dir,
        source: candidate.source,
      },
      failures,
      checked,
    }
  }
  return { failures, checked }
}

function hostPackageFailureMessage(specifier: string, failures: HostPackageFailure[]): string {
  const details = failures
    .map((failure) => failure.packageDir + '（来源 ' + failure.source + '）：' + failure.reason)
    .join('；')
  return '宿主运行时中存在 ' + specifier + ' 但入口不可解析（' + details + '）'
}

/** 只做路径解析（不 import）；测试与诊断用。 */
export function resolveHostPackage(
  specifier: string,
  options: HostRuntimeOptions = {},
): HostModuleResolution | undefined {
  const lookup = lookupHostPackage(specifier, options)
  if (lookup.resolution !== undefined) return lookup.resolution
  if (lookup.failures.length > 0) throw new Error(hostPackageFailureMessage(specifier, lookup.failures))
  return undefined
}

/**
 * 优先从宿主运行时载入 `@deepseek-ai/*` 模块；宿主副本不存在时回退到普通 `import(specifier)`。
 *
 * 从宿主路径解析到入口但 import 失败时会抛错（不静默回退到旧副本）。
 */
export async function loadHostModule(
  specifier: string,
  options: LoadHostModuleOptions = {},
): Promise<LoadedHostModule> {
  const importModule = options.importModule ?? ((url: string) => import(url))
  const isHostPackage = packageNameOf(specifier) !== undefined
  if (isHostPackage) {
    const lookup = lookupHostPackage(specifier, options)
    if (lookup.resolution !== undefined) {
      const resolution = lookup.resolution
      try {
        const module = await importModule(resolution.url)
        options.onResolved?.(resolution)
        return { module, resolution }
      } catch (error) {
        throw new Error(
          '从宿主运行时载入 ' + specifier + ' 失败（' + resolution.entry + '，来源 ' + resolution.source + '）：' + messageOf(error),
          { cause: error },
        )
      }
    }
    if (lookup.failures.length > 0) {
      throw new Error(hostPackageFailureMessage(specifier, lookup.failures) + '；拒绝回退到插件自身依赖解析')
    }
    const reason = hostRuntimeDirs(options).length === 0
      ? '未发现宿主运行时路径（DSH_INSTALL_DIR / app.asar / process.argv 均未命中）'
      : '宿主运行时中没有该包（已检查：' + lookup.checked.join('；') + '）'
    const warning = '[dsh-codegraph] ' + reason + '，回退到插件自身依赖解析 ' + specifier + '（副本可能不是宿主那一份）'
    options.onWarn?.(warning)
  }
  if (options.fallback === false) {
    throw new Error('无法从宿主运行时解析 ' + specifier + '，且已禁用回退')
  }
  try {
    const module = await importModule(specifier)
    return { module }
  } catch (error) {
    throw new Error('无法载入 ' + specifier + '（宿主运行时未命中，回退解析也失败）：' + messageOf(error), { cause: error })
  }
}
