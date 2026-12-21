import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** 顶层构建文件：用来判断每个子系统是什么技术栈（只认常见名，不做全盘扫描）。 */
const MANIFEST_FILES = new Set([
  'package.json', 'tsconfig.json', 'CMakeLists.txt', 'Makefile', 'meson.build',
  'pom.xml', 'build.gradle', 'build.gradle.kts',
  'pubspec.yaml', 'Cargo.toml', 'go.mod', 'requirements.txt', 'pyproject.toml',
  'app.json', 'project.config.json', // 微信小程序
  'composer.json', 'Gemfile',
])

/** README 候选名（按优先级；只读第一份存在的）。 */
const README_CANDIDATES = ['README.md', 'Readme.md', 'readme.md', 'README.zh.md', 'README.txt', 'README']

/** 一个项目「写给模型看」的事实快照。字段全部来自本地目录与 codegraph status。 */
export interface ProjectFacts {
  path: string
  name: string
  /** 顶层目录名 + 该目录里探测到的构建文件（判断子系统技术栈）。 */
  topDirs: Array<{ name: string; manifests: string[] }>
  /** 顶层散落文件数（不算子目录里的）——用来识别「杂物间」。 */
  looseFiles: number
  /** 顶层探测到的构建文件。 */
  manifests: string[]
  /** README 首段（已截断）。 */
  readme: string
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function detectManifests(entries: string[]): string[] {
  const hits: string[] = []
  for (const name of entries) {
    if (MANIFEST_FILES.has(name)) hits.push(name)
    else if (name.endsWith('.pro') || name.endsWith('.ioc') || name.endsWith('.sln')) hits.push(name)
    else if (/^startup_stm32.*\.s$/i.test(name)) hits.push('startup_stm32*.s')
  }
  return [...new Set(hits)].slice(0, 8)
}

/**
 * 读项目的「外形事实」：顶层目录、构建文件、README 首段。
 *
 * 刻意**不递归**：只 stat 顶层条目（一个项目通常几十个），成本固定在毫秒级。
 * 递归扫会在大仓库上变成一次遍历几万文件，而这个描述是后台任务，不该占 IO。
 */
export function readProjectFacts(projectPath: string, name: string): ProjectFacts {
  const entries = safeReaddir(projectPath)
  const dirs: string[] = []
  const loose: string[] = []
  for (const entry of entries) {
    try {
      if (statSync(join(projectPath, entry)).isDirectory()) dirs.push(entry)
      else loose.push(entry)
    } catch {
      /* 权限不足 / 已被删：跳过这一个，不让整份事实失败 */
    }
  }
  const topDirs = dirs.slice(0, 14).map((dir) => ({
    name: dir,
    manifests: detectManifests(safeReaddir(join(projectPath, dir))),
  }))
  let readme = ''
  for (const candidate of README_CANDIDATES) {
    try {
      const full = join(projectPath, candidate)
      if (!existsSync(full)) continue
      // 300 字足够判断用途；截断避免把一份大 README 全塞进提示词（材料越长，
      // 推理型模型越容易把 maxTokens 全花在 thinking 上）。
      readme = readFileSync(full, 'utf8').replace(/^\uFEFF/, '').slice(0, 300).trim()
      break
    } catch {
      /* 读不了就跳过 */
    }
  }
  return {
    path: projectPath,
    name,
    topDirs,
    looseFiles: loose.length,
    manifests: detectManifests(entries),
    readme,
  }
}

/**
 * 组装「让模型写一句项目描述」的提示词。
 *
 * 输出要求写死在 system 里而不是 user：模型对 system 的服从度更高，而这条约束
 * （一句话、≤60 字、不编造业务）是唯一影响可用性的东西。
 */
export function buildSummaryMessages(facts: ProjectFacts, status: {
  fileCount?: unknown
  nodeCount?: unknown
  edgeCount?: unknown
  languages?: unknown
}): { system: string; user: string } {
  const languages = Array.isArray(status.languages) ? status.languages.map(String) : []
  const lines = [
    '项目名：' + facts.name,
    '文件数：' + String(status.fileCount ?? 0) + '，定义数：' + String(status.nodeCount ?? 0)
      + '，关系数：' + String(status.edgeCount ?? 0),
    '语言分布：' + (languages.length > 0 ? languages.join('、') : '未知'),
    '顶层构建文件：' + (facts.manifests.length > 0 ? facts.manifests.join('、') : '无'),
    '顶层散落文件数：' + String(facts.looseFiles),
    '顶层目录（括号内是该目录里的构建文件）：',
    ...facts.topDirs.map((dir) => '  - ' + dir.name
      + (dir.manifests.length > 0 ? '（' + dir.manifests.join('、') + '）' : '')),
  ]
  if (facts.readme !== '') {
    lines.push('README 首段：', facts.readme)
  }
  return {
    system: [
      '你是一个项目识别助手。根据给定的工程事实，用一句简体中文说明「这个项目是做什么的」。',
      '硬性要求：',
      '1. 只输出那一句话，不要引号、不要前缀、不要解释。',
      '2. 不超过 60 个汉字。',
      '3. 判定顺序（严格按此顺序，不要跳级）：',
      '   a. README 若说明了用途 → 以它为准，简述用途；',
      '   b. 否则若能在目录里识别出多个带构建文件的子系统 → 说「由 A（技术栈）、B（技术栈）组成」；',
      '   c. 只有「没有构建文件、也没有 README、目录之间看不出主线」时，才说「这是一个混合工作区」。',
      '   **不要因为夹带 backup / scripts / dist / db-backup 这类辅助目录就判成混合工作区**——',
      '   它们不是子系统，不该主导整句话。',
      '4. 只依据给定事实，不要编造业务细节（例如不要凭目录名猜「治疗什么病」）。',
    ].join('\n'),
    user: lines.join('\n'),
  }
}
