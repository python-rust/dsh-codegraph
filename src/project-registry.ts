import { dshHome, writeFileAtomic } from '@hyzyn/dsh-kit'
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { resolveIndexedRoot } from './project-resolution.js'

/* ------------------------------------------------------------------ *
 * 已索引项目登记表（ROADMAP P2：项目列表 + 一键切换）
 *
 * 要解决的问题：一台 codegraph MCP 服务器同一时刻只挂一个项目，可选项目却散在
 * 用户硬盘各处——卡片此前只知道「当前默认项目」，用户想切到上周那个仓库只能手动
 * 敲绝对路径。
 *
 * **数据源只用「界内」的**，这是本模块最重要的设计约束：
 *
 *   - `sessions.list()`（宿主公开服务）：活跃会话的 `header.cwd` 是权威路径。
 *   - 本插件自己观察到的 cwd：bridge 调用的 projectPath、`/default-path` 的绑定、
 *     `/status` 查询过的路径。它们代表「用户正在这里工作」。
 *
 * **刻意不读 `~/.dsh/sessions/`**：那里确实有历史项目路径，但那是 DSH 的内部存储
 * 格式（会话桶名是路径编码、日志是多帧 zstd），插件去解析它会在 DSH 改格式时静默
 * 失效——实测按桶名解码 51 个目录，**一个都没解对**。宁可比用户记忆少几个项目，
 * 也不要一个「有时准有时不准」的列表。
 *
 * 每次列出候选时按 Git 边界重算索引根；未索引的目录仍保留在列表中。
 * ------------------------------------------------------------------ */

/** 登记表里的一项（给卡片用）。 */
export interface ProjectEntry {
  /** 索引所在的仓库根（不是会话 cwd——monorepo 子目录会归到根）。 */
  path: string
  /** 目录名（`basename(path)`）：项目汇总左栏把它当显示名，省掉前端再切一次。 */
  name: string
  /** 已索引 / 未索引（后者也列，但标出来，因为「一键切换」对它是无效操作）。 */
  indexed: boolean
  /** 距上次使用的毫秒数；已索引的项目在前，两组内分别按最近使用排序。 */
  seenAgoMs: number
  /**
   * 目录当前不存在（被删除、移动，或外接盘/网络盘暂时不可用）。
   *
   * 列表接口**不**因此报错——缺失只是列表项的一个属性：前端据此把它从主列表隐藏、
   * 不用它自动选中、也不为它发 `/status`；记录仍留在可见性面板里，等目录回来或用户移除。
   */
  missing: boolean
  /** 最近一次是**怎么**被看到的（排障用，也解释它为何在列表里）。 */
  via: string
  /**
   * 用户手动隐藏（PS1 列表项级开关）。
   *
   * 隐藏只影响**左栏是否列出**：注册记录、`seenAgoMs`、索引本身都不动——所以它是可逆的，
   * 在全局设置里能勾回来。不要把它实现成「从注册表删掉」：那样用户没有恢复入口，
   * 只能去删 `codegraph-projects.json`。
   */
  hidden: boolean
  /** AI 写的「这个项目在做什么」；没有时前端退回规则句。 */
  summary?: ProjectSummary
  /**
   * 用户自定义的项目名（维护页可改）。空 = 用目录名。
   *
   * 只影响**显示**：注册表的键始终是路径，所以改名不会让项目「换一个」，
   * 也不会影响索引、挂载与会话匹配。
   */
  displayName?: string
}

/** AI 生成的项目描述（一句话）。 */
export interface ProjectSummary {
  /** 一句话，中文，≤ 60 字。 */
  text: string
  /** 生成时刻（毫秒）。 */
  at: number
  /** 生成用的模型，`provider/model` 形式（界面显示「由 X 生成」）；手改时为 `manual`。 */
  model: string
  /**
   * 生成时依据的材料摘要（文件数 / 上次索引时间）——用来判断「这份描述是否已经过时」，
   * 也是排障时「它当时看到了什么」的唯一线索。
   */
  basis: { fileCount: number; lastIndexed: string }
  /**
   * 来源：`ai` = 自动校准；`manual` = 用户手改。
   *
   * `manual` 会被自动校准**跳过**——否则用户刚写的那句话会在下一次后台生成时被覆盖掉，
   * 看起来就像「改了又变回去」。
   */
  source: 'ai' | 'manual'
}

/**
 * 有界登记表：容量固定，避免长期运行无限增长。
 *
 * 200 而不是 50：宿主「工作区」会整列并进来（实测一个 profile 就有 38 个），
 * 50 条时工作区+会话一挤，最近没打开过的项目会被淘汰出列表、看起来像「凭空消失」。
 */
const REGISTRY_LIMIT = 200

/**
 * 系统临时目录根：落在这些目录下的路径生命周期由系统/测试决定，不是用户项目。
 *
 * 失效的临时项目记录在 list() 时直接清理，而不是像真实项目那样留着等「外接盘/网络盘
 * 回来」。macOS 的 /tmp → /private/tmp 与 os.tmpdir()（/var/folders/...）是两套根，
 * 两份都收，否则 /tmp 下的失效记录会漏网。
 */
const EPHEMERAL_ROOTS: string[] = (() => {
  const roots = new Set<string>()
  for (const candidate of [tmpdir(), '/tmp', '/private/tmp', '/var/tmp']) {
    if (typeof candidate !== 'string' || candidate.trim() === '') continue
    const resolved = resolve(candidate)
    roots.add(resolved)
    try {
      roots.add(realpathSync(resolved))
    } catch {
      // 根目录不存在（例如非 POSIX 平台上的 /tmp）：保留 resolve 后的形态即可
    }
  }
  return [...roots]
})()

function isEphemeralPath(target: string): boolean {
  const variants = new Set<string>([resolve(target)])
  try {
    variants.add(realpathSync(target))
  } catch {
    // 不存在的路径没有 realpath；raw/resolve 形态已经够与根比对
  }
  // 不存在的路径若写的是 /tmp/...，raw 形态能命中 /tmp 根；若写的是 /private/tmp/...，
  // raw 形态能命中 /private/tmp 根。路径存在时 realpath 也会补上别名形态。
  return [...variants].some((variant) => EPHEMERAL_ROOTS.some((root) => variant === root
    || variant.startsWith(root.endsWith(sep) ? root : root + sep)))
}

/**
 * 项目注册表的落盘位置（PS1「项目汇总」）。
 *
 * 放在 `<DSH_HOME>/storages/` 而不是插件自己的目录：宿主已经把「跨会话留存的小数据」
 * 收在这里，且跟着 `DSH_HOME` 走——用户整体迁移数据目录时这份清单一起搬，不用再补一份
 * 迁移逻辑。落盘的意义是「凡是用过 codegraph 的项目都还在列表里」：原来的内存实现
 * 宿主一重启就清空，用户每次开机都要重新把项目点一遍。
 */
function projectsStorePath(): string {
  return join(dshHome(), 'storages', 'codegraph-projects.json')
}

/**
 * 会话查询与 MCP 调用会频繁更新 `note()`，落盘做防抖：
 * {@link SAVE_DEBOUNCE_MS} 内的多次登记合成一次写，避免只读路由带上连续的同步 IO。
 */
const SAVE_DEBOUNCE_MS = 500

/**
 * 项目登记表：内存态 + 落盘（每实例一份）。
 *
 * 边界处理：写满 {@link REGISTRY_LIMIT} 之后**淘汰最久未见的**。
 *
 * 列表每次读取时都要补登记默认项目，但不能把后台刷新算作最近使用。
 * 用户访问和 MCP 请求正常更新访问时间，保留首次来源。
 */
/**
 * 解析落盘里的一条 AI 描述。形状不符（旧版本没有它 / 手改坏了）一律返回 undefined——
 * 描述是锦上添花的数据，不能让一份坏记录连累整个注册表加载。
 */
function parseProjectSummary(raw: unknown): ProjectSummary | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const source = raw as { text?: unknown; at?: unknown; model?: unknown; basis?: unknown }
  if (typeof source.text !== 'string' || source.text.trim() === '') return undefined
  const basis = (typeof source.basis === 'object' && source.basis !== null ? source.basis : {}) as {
    fileCount?: unknown
    lastIndexed?: unknown
  }
  const origin = (source as { source?: unknown }).source
  return {
    text: source.text.trim(),
    at: typeof source.at === 'number' && Number.isFinite(source.at) ? source.at : Date.now(),
    model: typeof source.model === 'string' ? source.model : 'unknown',
    basis: {
      fileCount: typeof basis.fileCount === 'number' ? basis.fileCount : 0,
      lastIndexed: typeof basis.lastIndexed === 'string' ? basis.lastIndexed : '',
    },
    // 旧记录没有这个字段：一律当自动生成，自动校准会照常刷新它。
    source: origin === 'manual' ? 'manual' : 'ai',
  }
}

export interface ProjectRegistryOptions {
  /** 判断路径是否属于系统临时目录；默认用 {@link isEphemeralPath}（测试可注入）。 */
  isEphemeral?: (path: string) => boolean
}

export function createProjectRegistry(
  storePath: string | undefined = projectsStorePath(),
  options: ProjectRegistryOptions = {},
): {
  /** 记一笔「这个目录被看到过」。非字符串 / 空串忽略。 */
  note(path: unknown, via: string, onlyIfNew?: boolean): void
  /** 列出候选并刷新索引根及索引状态。 */
  list(): ProjectEntry[]
  /**
   * 从名单移除一条记录；返回是否命中。路径会记入 removed，自动来源（工作区 / 活跃会话 /
   * GUI 当前项目）不会把它带回来；显式使用（MCP 调用、status 查询、重新设为当前项目）可恢复。
   */
  remove(path: unknown): boolean
  /** 把挂起的写入立刻落盘（插件卸载 / 宿主退出前调用）。 */
  flush(): void
  /**
   * 设置某项的可见性；返回是否命中。
   *
   * 未登记的路径返回 false 且**不凭空造条目**——隐藏一个从没见过的目录没有意义，
   * 而静默插入一条会让用户下次在列表里看到一个来路不明的名字。
   */
  setHidden(path: unknown, hidden: boolean): boolean
  /** 写入/更新一条 AI 描述；`undefined` 表示清空。返回是否命中。 */
  setSummary(path: unknown, summary: ProjectSummary | undefined): boolean
  /** 设置自定义项目名；`undefined` = 恢复目录名。返回是否命中。 */
  setDisplayName(path: unknown, displayName: string | undefined): boolean
} {
  const ephemeral = options.isEphemeral ?? isEphemeralPath
  const seen = new Map<string, {
    at: number
    firstVia: string
    hidden: boolean
    summary?: ProjectSummary
    displayName?: string
  }>()
  /** 用户从名单移除过的路径；只在自动登记（onlyIfNew）时拦截，显式使用会解除。 */
  const removed = new Set<string>()

  // 载入：文件不存在 / JSON 损坏 / 形状不符一律当空表，**不抛错**——注册表是展示用的
  // 辅助数据，一份坏文件不该让整个插件起不来（那会把用户锁在「插件加载失败」里）。
  if (storePath !== undefined) {
    try {
      if (existsSync(storePath)) {
        const raw: unknown = JSON.parse(readFileSync(storePath, 'utf8'))
        const rawRemoved: unknown[] = Array.isArray((raw as { removed?: unknown } | null)?.removed)
          ? ((raw as { removed: unknown[] }).removed)
          : []
        for (const value of rawRemoved) {
          if (typeof value === 'string' && value.trim() !== '') removed.add(value.trim())
        }
        const rows: unknown[] = Array.isArray((raw as { projects?: unknown } | null)?.projects)
          ? ((raw as { projects: unknown[] }).projects)
          : []
        for (const row of rows) {
          if (typeof row !== 'object' || row === null) continue
          const entry = row as {
            path?: unknown
            via?: unknown
            lastSeenAt?: unknown
            hidden?: unknown
            summary?: unknown
            displayName?: unknown
          }
          if (typeof entry.path !== 'string' || entry.path.trim() === '') continue
          const at = typeof entry.lastSeenAt === 'number' && Number.isFinite(entry.lastSeenAt)
            ? entry.lastSeenAt
            : Date.now()
          // 同一个路径既被移除又在旧记录里时，以移除标记为准，避免把自己带回来。
          if (removed.has(entry.path)) continue
          seen.set(entry.path, {
            at,
            firstVia: typeof entry.via === 'string' && entry.via !== '' ? entry.via : '历史记录',
            hidden: entry.hidden === true,
            summary: parseProjectSummary(entry.summary),
            ...(typeof entry.displayName === 'string' && entry.displayName.trim() !== ''
              ? { displayName: entry.displayName.trim() }
              : {}),
          })
        }
      }
    } catch {
      seen.clear()
      removed.clear()
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined

  const write = (): void => {
    if (storePath === undefined) return
    try {
      mkdirSync(dirname(storePath), { recursive: true })
      const projects = [...seen.entries()]
        .sort((a, b) => b[1].at - a[1].at)
        .map(([path, info]) => ({
          path,
          via: info.firstVia,
          lastSeenAt: info.at,
          hidden: info.hidden,
          ...(info.summary === undefined ? {} : { summary: info.summary }),
          ...(info.displayName === undefined ? {} : { displayName: info.displayName }),
        }))
      writeFileAtomic(storePath, JSON.stringify({ version: 1, projects, removed: [...removed].sort() }, null, 2))
    } catch {
      // 落盘失败不影响内存态：下一次 note 会再试
    }
  }

  const scheduleSave = (): void => {
    if (storePath === undefined || timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      write()
    }, SAVE_DEBOUNCE_MS)
    // 不拖住宿主退出：Node 定时器默认会 hold 事件循环
    ;(timer as { unref?: () => void }).unref?.()
  }

  const note = (path: unknown, via: string, onlyIfNew = false): void => {
    if (typeof path !== 'string') return
    const trimmed = path.trim()
    if (trimmed === '') return
    // 只登记已索引的**根**：会话 cwd 可能是 monorepo 子目录，归到根才与切换语义一致；
    // 未索引目录也记（用户会想知道「这个项目还没索引」），但键用原路径。
    const key = resolveIndexedRoot(trimmed) ?? trimmed
    const existing = seen.get(key)
    // 用户删掉的记录不该被自动来源（宿主工作区 / 活跃会话 / GUI 当前项目）重新带回来；
    // 显式使用（MCP 调用、status 查询、重新设为当前项目）会解除 removed 并恢复登记。
    if (removed.has(key)) {
      if (onlyIfNew === true) return
      removed.delete(key)
    }
    // 自动刷新列表不代表用户访问过每个工作区，也不应反复重写登记文件。
    if (onlyIfNew && existing !== undefined) return
    // `hidden` / `summary` 是用户与 AI 的既有结果，note() 绝不能重置——否则用户隐藏过的
    // 项目会自己冒出来、已经写好的描述会在下次状态刷新时被抹掉。
    seen.set(key, {
      at: Date.now(),
      firstVia: existing?.firstVia ?? via,
      hidden: existing?.hidden === true,
      ...(existing?.summary === undefined ? {} : { summary: existing.summary }),
      ...(existing?.displayName === undefined ? {} : { displayName: existing.displayName }),
    })
    if (seen.size > REGISTRY_LIMIT) {
      // 淘汰最久未见的；至少保留一个，避免集合被清空
      const oldest = [...seen.entries()].sort((a, b) => a[1].at - b[1].at)[0]
      if (oldest !== undefined) seen.delete(oldest[0])
    }
    scheduleSave()
  }

  const list = (): ProjectEntry[] => {
    const now = Date.now()
    const items = new Map<string, ProjectEntry>()
    for (const [path, info] of [...seen]) {
      // MCP 在自动 init 之前就登记 projectPath。索引出现后把旧子目录键归到实际根，
      // 否则会有两行指向同一份索引，改名和隐藏还会查不到原来的记录。
      const root = resolveIndexedRoot(path)
      const key = root ?? path
      let entry = seen.get(key) ?? info
      if (key !== path) {
        entry = {
          ...entry,
          at: Math.max(entry.at, info.at),
          displayName: entry.displayName ?? info.displayName,
          hidden: entry.hidden || info.hidden,
          summary: entry.summary?.source === 'manual' ? entry.summary : info.summary ?? entry.summary,
        }
        seen.delete(path)
        seen.set(key, entry)
        scheduleSave()
      }
      // 目录不存在的项目不是错误：记录它、让前端自动隐藏即可。系统临时目录下的失效
      // 记录不会再回来，直接清理并记入 removed，避免自动来源（工作区/会话）把它带回。
      if (!existsSync(key)) {
        if (ephemeral(key)) {
          seen.delete(key)
          removed.add(key)
          scheduleSave()
          continue
        }
        items.set(key, {
          path: key,
          name: entry.displayName ?? basename(key),
          displayName: entry.displayName,
          indexed: false,
          missing: true,
          seenAgoMs: Math.max(0, now - entry.at),
          via: entry.firstVia,
          hidden: entry.hidden,
          summary: entry.summary,
        })
        continue
      }
      items.set(key, {
        path: key,
        name: entry.displayName ?? basename(key),
        displayName: entry.displayName,
        indexed: root !== undefined,
        missing: false,
        seenAgoMs: Math.max(0, now - entry.at),
        via: entry.firstVia,
        hidden: entry.hidden,
        summary: entry.summary,
      })
    }
    return [...items.values()].sort((a, b) => Number(b.indexed) - Number(a.indexed) || a.seenAgoMs - b.seenAgoMs)
  }

  const flush = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    write()
  }

  const setHidden = (path: unknown, hidden: boolean): boolean => {
    if (typeof path !== 'string') return false
    const trimmed = path.trim()
    if (trimmed === '') return false
    // 与 note() 同一套键归一化：前端拿到的可能是会话 cwd（monorepo 子目录），
    // 而注册表按索引根存。
    const key = resolveIndexedRoot(trimmed) ?? trimmed
    const existing = seen.get(key)
    if (existing === undefined) return false
    if (existing.hidden === hidden) return true
    seen.set(key, { ...existing, hidden })
    scheduleSave()
    return true
  }

  const remove = (path: unknown): boolean => {
    if (typeof path !== 'string') return false
    const trimmed = path.trim()
    if (trimmed === '') return false
    const key = resolveIndexedRoot(trimmed) ?? trimmed
    if (!seen.has(key)) return false
    seen.delete(key)
    removed.add(key)
    scheduleSave()
    return true
  }

  const setSummary = (path: unknown, summary: ProjectSummary | undefined): boolean => {
    if (typeof path !== 'string') return false
    const trimmed = path.trim()
    if (trimmed === '') return false
    const key = resolveIndexedRoot(trimmed) ?? trimmed
    const existing = seen.get(key)
    if (existing === undefined) return false
    seen.set(key, { ...existing, summary })
    scheduleSave()
    return true
  }

  const setDisplayName = (path: unknown, displayName: string | undefined): boolean => {
    if (typeof path !== 'string') return false
    const trimmed = path.trim()
    if (trimmed === '') return false
    const key = resolveIndexedRoot(trimmed) ?? trimmed
    const existing = seen.get(key)
    if (existing === undefined) return false
    seen.set(key, { ...existing, displayName })
    scheduleSave()
    return true
  }

  return { note, list, flush, remove, setHidden, setSummary, setDisplayName }
}
