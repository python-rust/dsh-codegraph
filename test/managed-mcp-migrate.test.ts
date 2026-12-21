/**
 * 阶段 4：managed 旧 MCP 行迁移模块测试（纯函数矩阵 + 临时目录集成）。
 * 不启动真实 DSH 宿主、不读写真实 ~/.dsh、不运行 codegraph CLI。
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import yaml from 'js-yaml'
import { jsYamlSchema } from '@hyzyn/dsh-kit'
import {
  DSH_MCP_BLOCK_END,
  DSH_MCP_BLOCK_START,
  OWN_BLOCK_END,
  OWN_BLOCK_START,
  defaultMigrationIo,
  migrateLegacyManagedMcp,
  migratePatchFileText,
} from '../src/managed-mcp-migrate.js'
import type { MigrationIo } from '../src/managed-mcp-migrate.js'

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-cg-managed-migrate-'))
let sequence = 0

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true })
})

function writeCase(name: string, text: string, mode?: number): string {
  const file = join(sandbox, `${sequence++}-${name}`)
  writeFileSync(file, text)
  if (mode !== undefined) chmodSync(file, mode)
  return file
}

function casePath(name: string): string {
  return join(sandbox, `${sequence++}-${name}`)
}

function parsePatch(text: string): unknown {
  return yaml.load(text, { schema: jsYamlSchema })
}

function insertCodegraphRows(parsed: unknown): Record<string, unknown>[] {
  expect(Array.isArray(parsed)).toBe(true)
  const rows: Record<string, unknown>[] = []
  for (const entry of parsed as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue
    const inserted = (entry as { insert?: unknown }).insert
    if (!Array.isArray(inserted)) continue
    for (const row of inserted) {
      if (typeof row === 'object' && row !== null) rows.push(row as Record<string, unknown>)
    }
  }
  return rows
}

const OWN_BLOCK_LINES = [
  OWN_BLOCK_START,
  '- insert:',
  '    - id: mcp-codegraph-managed',
  "      name: '@deepseek-ai/dsh-mcp-client'",
  '      config:',
  '        serverName: codegraph',
  '        cwd: /tmp/old-project',
  OWN_BLOCK_END,
]

function rowLines(id: string, serverName: string, extraConfig: string[] = [], disabledLine?: string): string[] {
  return [
    `    - id: ${id}`,
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    `        serverName: ${serverName}`,
    ...extraConfig.map((line) => `        ${line}`),
    ...(disabledLine === undefined ? [] : [`      ${disabledLine}`]),
  ]
}

function dshBlockWith(rows: string[][], extra: string[] = []): string[] {
  return [DSH_MCP_BLOCK_START, '- insert:', ...rows.flat(), ...extra, DSH_MCP_BLOCK_END]
}

const ZERO_SUMMARY = {
  ownBlocksRemoved: 0,
  ownBlockLinesRemoved: 0,
  dshMcpBlocks: 0,
  codegraphRows: 0,
  disabledRows: 0,
  alreadyDisabledRows: 0,
}

describe('migratePatchFileText', () => {
  it('own 块 + dsh-mcp row：删自有块、停用 codegraph 行，其它内容逐字节保留', () => {
    const otherRow = rowLines('mcp-other', 'other', ['cwd: /other'])
    const cgRow = rowLines('mcp-cg', 'codegraph', ['cwd: /app'], 'disabled: false   # keep me')
    const cgRowExpected = rowLines('mcp-cg', 'codegraph', ['cwd: /app'], 'disabled: true   # keep me')
    const input = [
      '# profile layer',
      ...OWN_BLOCK_LINES,
      '',
      '# --- other server ---',
      ...dshBlockWith([otherRow, cgRow]),
      '',
    ].join('\n')
    const expected = [
      '# profile layer',
      '',
      '# --- other server ---',
      ...dshBlockWith([otherRow, cgRowExpected]),
      '',
    ].join('\n')

    const result = migratePatchFileText(input)
    expect(result.status).toBe('migrated')
    expect(result.changed).toBe(true)
    expect(result.text).toBe(expected)
    expect(result.summary).toEqual({
      ownBlocksRemoved: 1,
      ownBlockLinesRemoved: OWN_BLOCK_LINES.length,
      dshMcpBlocks: 1,
      codegraphRows: 1,
      disabledRows: 1,
      alreadyDisabledRows: 0,
    })
    const rows = insertCodegraphRows(parsePatch(result.text))
    expect(rows[0]?.config).toMatchObject({ serverName: 'other', cwd: '/other' })
    expect(rows[0]?.disabled).toBeUndefined()
    expect(rows[1]?.config).toMatchObject({ serverName: 'codegraph', cwd: '/app' })
    expect(rows[1]?.disabled).toBe(true)

    const again = migratePatchFileText(result.text)
    expect(again.status).toBe('clean')
    expect(again.changed).toBe(false)
    expect(again.text).toBe(result.text)
    expect(again.summary.disabledRows).toBe(0)
    expect(again.summary.alreadyDisabledRows).toBe(1)
  })

  it('仅 own 块：删除后保留注释与尾换行，并在没有 YAML 根时补 []', () => {
    const withComment = ['# my patch file', ...OWN_BLOCK_LINES, ''].join('\n')
    const withCommentResult = migratePatchFileText(withComment)
    expect(withCommentResult.status).toBe('migrated')
    expect(withCommentResult.text).toBe('# my patch file\n[]\n')
    expect(withCommentResult.summary.ownBlocksRemoved).toBe(1)
    expect(parsePatch(withCommentResult.text)).toEqual([])

    const onlyBlockTrailing = [...OWN_BLOCK_LINES, ''].join('\n')
    expect(migratePatchFileText(onlyBlockTrailing).text).toBe('[]\n')

    const onlyBlockNoTrailing = OWN_BLOCK_LINES.join('\n')
    const noTrailingResult = migratePatchFileText(onlyBlockNoTrailing)
    expect(noTrailingResult.status).toBe('migrated')
    expect(noTrailingResult.changed).toBe(true)
    expect(noTrailingResult.text).toBe('[]')

    const arrayRoot = ['[]', '', ...OWN_BLOCK_LINES, ''].join('\n')
    const arrayResult = migratePatchFileText(arrayRoot)
    expect(arrayResult.status).toBe('migrated')
    expect(arrayResult.text).toBe('[]\n\n')
    expect(arrayResult.text).not.toContain(OWN_BLOCK_START)
    expect(parsePatch(arrayResult.text)).toEqual([])
  })

  it('仅 dsh-mcp row：缺失 disabled 时在 row 内插入，保留其它 server 与字段顺序', () => {
    const row = rowLines('mcp-cg', 'codegraph', ['cwd: /x', 'args:', '  - serve', '  - --mcp'])
    const input = [...dshBlockWith([row]), ''].join('\n')
    const expected = [
      DSH_MCP_BLOCK_START,
      '- insert:',
      ...row,
      '      disabled: true',
      DSH_MCP_BLOCK_END,
      '',
    ].join('\n')

    const result = migratePatchFileText(input)
    expect(result.status).toBe('migrated')
    expect(result.changed).toBe(true)
    expect(result.text).toBe(expected)
    expect(result.summary).toMatchObject({ dshMcpBlocks: 1, codegraphRows: 1, disabledRows: 1, alreadyDisabledRows: 0 })
    const rows = insertCodegraphRows(parsePatch(result.text))
    expect(rows[0]?.disabled).toBe(true)
    expect(rows[0]?.config).toEqual({ serverName: 'codegraph', cwd: '/x', args: ['serve', '--mcp'] })

    const again = migratePatchFileText(result.text)
    expect(again.status).toBe('clean')
    expect(again.text).toBe(result.text)
  })

  it('已 disabled：row 级 disabled: true（带注释）保持原样', () => {
    const row = rowLines('mcp-cg', 'codegraph', ['cwd: /x'], 'disabled: true  # user disabled')
    const input = [...dshBlockWith([row]), ''].join('\n')
    const result = migratePatchFileText(input)
    expect(result.status).toBe('clean')
    expect(result.changed).toBe(false)
    expect(result.text).toBe(input)
    expect(result.summary).toMatchObject({ dshMcpBlocks: 1, codegraphRows: 1, disabledRows: 0, alreadyDisabledRows: 1 })
  })

  it('own 块清理 + 已 disabled 行：删块但不改已停用的 row', () => {
    const row = rowLines('mcp-cg', 'codegraph', ['cwd: /x'], 'disabled: true  # keep')
    const input = [OWN_BLOCK_START, ...OWN_BLOCK_LINES.slice(1), ...dshBlockWith([row]), ''].join('\n')
    const expected = [...dshBlockWith([row]), ''].join('\n')
    const result = migratePatchFileText(input)
    expect(result.status).toBe('migrated')
    expect(result.text).toBe(expected)
    expect(result.summary).toMatchObject({
      ownBlocksRemoved: 1,
      codegraphRows: 1,
      disabledRows: 0,
      alreadyDisabledRows: 1,
    })
  })

  it('disabled: false 行带注释：只改值，保留缩进、空格、注释与行尾', () => {
    const input = [...dshBlockWith([
      rowLines('mcp-cg', 'codegraph', ['cwd: /x'], 'disabled: false   # keep this note'),
    ]), ''].join('\n')
    const expected = [...dshBlockWith([
      rowLines('mcp-cg', 'codegraph', ['cwd: /x'], 'disabled: true   # keep this note'),
    ]), ''].join('\n')
    const result = migratePatchFileText(input)
    expect(result.status).toBe('migrated')
    expect(result.text).toBe(expected)
    expect(result.summary).toMatchObject({ disabledRows: 1, alreadyDisabledRows: 0 })
  })

  it('disabled 键在 row 内其它位置（config 之前）也能定位并保留注释', () => {
    const input = [
      DSH_MCP_BLOCK_START,
      '- insert:',
      '    - id: mcp-cg',
      '      disabled: false  # top comment',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: codegraph',
      '        cwd: /x',
      DSH_MCP_BLOCK_END,
      '',
    ].join('\n')
    const expected = input.replace('      disabled: false  # top comment', '      disabled: true  # top comment')
    const result = migratePatchFileText(input)
    expect(result.status).toBe('migrated')
    expect(result.text).toBe(expected)
    const rows = insertCodegraphRows(parsePatch(result.text))
    expect(rows[0]?.disabled).toBe(true)
  })

  it('多 codegraph row（跨多个 insert、含已 disabled 与其它 server）全部停用，其它行不动', () => {
    const row1 = rowLines('cg-1', 'codegraph', ['cwd: /one'], 'disabled: true  # old')
    const row2 = rowLines('other', 'other', ['cwd: /other'])
    const row3 = rowLines('cg-2', 'codegraph', ['cwd: /two'])
    const input = [
      DSH_MCP_BLOCK_START,
      '- insert:',
      ...row1,
      ...row2,
      '- insert:',
      ...row3,
      DSH_MCP_BLOCK_END,
      '',
    ].join('\n')
    const expected = [
      DSH_MCP_BLOCK_START,
      '- insert:',
      ...row1,
      ...row2,
      '- insert:',
      ...row3,
      '      disabled: true',
      DSH_MCP_BLOCK_END,
      '',
    ].join('\n')

    const result = migratePatchFileText(input)
    expect(result.status).toBe('migrated')
    expect(result.text).toBe(expected)
    expect(result.summary).toMatchObject({ dshMcpBlocks: 1, codegraphRows: 2, disabledRows: 1, alreadyDisabledRows: 1 })
    const rows = insertCodegraphRows(parsePatch(result.text))
    const codegraphRows = rows.filter((row) => (row.config as { serverName?: string }).serverName === 'codegraph')
    expect(codegraphRows).toHaveLength(2)
    expect(codegraphRows.every((row) => row.disabled === true)).toBe(true)
    const other = rows.find((row) => row.id === 'other')
    expect(other?.disabled).toBeUndefined()
  })

  it('旧 locateSuspendEdits 写在 config 内的 disabled 不阻止 row 级停用，原行与注释保留', () => {
    const row = [
      '    - id: mcp-cg',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: codegraph',
      '        cwd: /x',
      '        disabled: true  # dsh-codegraph: suspended',
    ]
    const input = [DSH_MCP_BLOCK_START, '- insert:', ...row, DSH_MCP_BLOCK_END, ''].join('\n')
    const expected = [
      DSH_MCP_BLOCK_START,
      '- insert:',
      ...row,
      '      disabled: true',
      DSH_MCP_BLOCK_END,
      '',
    ].join('\n')
    const result = migratePatchFileText(input)
    expect(result.status).toBe('migrated')
    expect(result.text).toBe(expected)
    expect(result.summary).toMatchObject({ codegraphRows: 1, disabledRows: 1, alreadyDisabledRows: 0 })
    const rows = insertCodegraphRows(parsePatch(result.text))
    expect(rows[0]?.disabled).toBe(true)
    expect((rows[0]?.config as { disabled?: boolean }).disabled).toBe(true)
  })

  it('单行 flow config 的 row 也能在 row 级停用', () => {
    const row = [
      '    - id: mcp-cg',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config: { serverName: codegraph, cwd: /flow }',
    ]
    const input = [DSH_MCP_BLOCK_START, '- insert:', ...row, DSH_MCP_BLOCK_END, ''].join('\n')
    const expected = [
      DSH_MCP_BLOCK_START,
      '- insert:',
      ...row,
      '      disabled: true',
      DSH_MCP_BLOCK_END,
      '',
    ].join('\n')
    const result = migratePatchFileText(input)
    expect(result.status).toBe('migrated')
    expect(result.text).toBe(expected)
    const rows = insertCodegraphRows(parsePatch(result.text))
    expect(rows[0]?.disabled).toBe(true)
    expect(rows[0]?.config).toEqual({ serverName: 'codegraph', cwd: '/flow' })
  })

  it('标记按整行匹配：多行标量里缩进的同名标记文本不会截断区块', () => {
    const input = [
      DSH_MCP_BLOCK_START,
      '- insert:',
      '    - id: mcp-cg',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: codegraph',
      '        cwd: /x',
      '        description: |',
      '          # --- end dsh-mcp-config managed ---',
      DSH_MCP_BLOCK_END,
      '',
    ].join('\n')
    const result = migratePatchFileText(input)
    expect(result.status).toBe('migrated')
    expect(result.text).toContain('          # --- end dsh-mcp-config managed ---')
    expect(result.text).toContain('      disabled: true')
    const rows = insertCodegraphRows(parsePatch(result.text))
    expect(rows[0]?.disabled).toBe(true)
  })

  it('CRLF：删除块、插入 disabled 与补 [] 都沿用 CRLF，不产生混合行尾', () => {
    const inputLines = [
      '# header',
      ...OWN_BLOCK_LINES,
      '',
      ...dshBlockWith([rowLines('mcp-cg', 'codegraph', ['cwd: /x'])]),
    ]
    const input = inputLines.join('\r\n') + '\r\n'
    const result = migratePatchFileText(input)
    expect(result.status).toBe('migrated')
    expect(result.text).not.toContain(OWN_BLOCK_START)
    expect(result.text).toContain('      disabled: true\r\n')
    expect(result.text.replace(/\r\n/g, '')).not.toContain('\n')
    const outputLines = result.text.split('\n')
    expect(outputLines[outputLines.length - 1]).toBe('')
    expect(outputLines.slice(0, -1).every((line) => line.endsWith('\r'))).toBe(true)
    expect(Array.isArray(parsePatch(result.text))).toBe(true)

    const again = migratePatchFileText(result.text)
    expect(again.status).toBe('clean')
    expect(again.changed).toBe(false)

    const ownOnlyCrlf = [...OWN_BLOCK_LINES].join('\r\n') + '\r\n'
    expect(migratePatchFileText(ownOnlyCrlf).text).toBe('[]\r\n')
  })

  it('无尾换行：不追加尾换行，删除块与插入 disabled 后仍是合法 YAML', () => {
    const input = [
      '# header',
      ...OWN_BLOCK_LINES,
      ...dshBlockWith([rowLines('mcp-cg', 'codegraph', ['cwd: /x'])]),
    ].join('\n')
    const result = migratePatchFileText(input)
    expect(result.status).toBe('migrated')
    expect(result.text.endsWith('\n')).toBe(false)
    expect(result.text).not.toContain(OWN_BLOCK_START)
    expect(result.text).toContain('      disabled: true')
    expect(Array.isArray(parsePatch(result.text))).toBe(true)
  })

  it('[] 空根单独存在时保持原样；注释-only 文件不追加任何块', () => {
    for (const input of ['[]', '[]\n', '# comment\n[]\n']) {
      const result = migratePatchFileText(input)
      expect(result.status).toBe('clean')
      expect(result.changed).toBe(false)
      expect(result.text).toBe(input)
      expect(result.summary).toEqual(ZERO_SUMMARY)
    }
    const commentsOnly = '# just comments\n'
    const commentsResult = migratePatchFileText(commentsOnly)
    expect(commentsResult.status).toBe('clean')
    expect(commentsResult.changed).toBe(false)
    expect(commentsResult.text).toBe(commentsOnly)
  })

  it('区块外手工 codegraph 行（块式 / 行内 flow）：返回 external-row 且不改文本', () => {
    const blockStyle = [
      '# profile',
      ...OWN_BLOCK_LINES,
      ...dshBlockWith([rowLines('mcp-cg', 'codegraph', ['cwd: /x'])]),
      '',
      '- insert:',
      ...rowLines('manual-cg', 'codegraph', ['cwd: /manual/project']),
      '',
    ].join('\n')
    const blockResult = migratePatchFileText(blockStyle)
    expect(blockResult.status).toBe('external-row')
    expect(blockResult.changed).toBe(false)
    expect(blockResult.text).toBe(blockStyle)
    expect(blockResult.summary).toEqual(ZERO_SUMMARY)
    expect(blockResult.externalRow).toEqual({ id: 'manual-cg', cwd: '/manual/project', disabled: false })
    expect(blockResult.error).toBeUndefined()

    const flowStyle = [
      '- insert: [{ id: "flow-cg", name: "@deepseek-ai/dsh-mcp-client", config: { serverName: codegraph, cwd: "/flow/cwd" } }]',
      ...dshBlockWith([rowLines('mcp-cg', 'codegraph', ['cwd: /x'])]),
      '',
    ].join('\n')
    const flowResult = migratePatchFileText(flowStyle)
    expect(flowResult.status).toBe('external-row')
    expect(flowResult.changed).toBe(false)
    expect(flowResult.text).toBe(flowStyle)
    expect(flowResult.externalRow).toEqual({ id: 'flow-cg', cwd: '/flow/cwd', disabled: false })

    const disabledExternal = [
      '- insert:',
      ...rowLines('manual-disabled', 'codegraph', ['cwd: /manual'], 'disabled: true'),
      '',
    ].join('\n')
    const disabledResult = migratePatchFileText(disabledExternal)
    expect(disabledResult.status).toBe('external-row')
    expect(disabledResult.externalRow).toEqual({ id: 'manual-disabled', cwd: '/manual', disabled: true })

    const otherOutside = [
      '- insert:',
      ...rowLines('outside-other', 'other', ['cwd: /o']),
      ...dshBlockWith([rowLines('mcp-cg', 'codegraph', ['cwd: /x'])]),
      '',
    ].join('\n')
    const otherResult = migratePatchFileText(otherOutside)
    expect(otherResult.status).toBe('migrated')
    expect(otherResult.text).toContain('    - id: outside-other')
    expect(otherResult.text).toContain('      disabled: true')
  })

  it('解析失败与区块不完整：返回 parse-error 且文本不变', () => {
    const cases: Array<{ name: string; input: string; error: RegExp }> = [
      {
        name: 'own 块缺结束标记',
        input: ['# c', OWN_BLOCK_START, '- insert:', '    - id: x', ''].join('\n'),
        error: /缺少结束标记/,
      },
      {
        name: '孤立结束标记',
        input: [OWN_BLOCK_END, ''].join('\n'),
        error: /孤立/,
      },
      {
        name: '嵌套 / 错配标记',
        input: [OWN_BLOCK_START, DSH_MCP_BLOCK_START, DSH_MCP_BLOCK_END, OWN_BLOCK_END, ''].join('\n'),
        error: /嵌套|未闭合/,
      },
      {
        name: 'dsh-mcp 区块 YAML 解析失败',
        input: [DSH_MCP_BLOCK_START, '- insert: [oops', DSH_MCP_BLOCK_END, ''].join('\n'),
        error: /dsh-mcp 区块 YAML 解析失败/,
      },
      {
        name: 'dsh-mcp 区块体不是数组',
        input: [DSH_MCP_BLOCK_START, 'id: x', DSH_MCP_BLOCK_END, ''].join('\n'),
        error: /不是 YAML 数组/,
      },
      {
        name: '区块外无关内容 YAML 解析失败',
        input: ['# c', ...OWN_BLOCK_LINES, '', '- insert: [broken', ''].join('\n'),
        error: /区块外内容 YAML 解析失败/,
      },
      {
        name: '区块外内容不是数组',
        input: ['key: value', '', ...dshBlockWith([rowLines('mcp-cg', 'codegraph', ['cwd: /x'])]), ''].join('\n'),
        error: /区块外内容不是 YAML 数组/,
      },
    ]
    for (const testCase of cases) {
      const result = migratePatchFileText(testCase.input)
      expect(result.status, testCase.name).toBe('parse-error')
      expect(result.changed, testCase.name).toBe(false)
      expect(result.text, testCase.name).toBe(testCase.input)
      expect(result.summary, testCase.name).toEqual(ZERO_SUMMARY)
      expect(result.error, testCase.name).toMatch(testCase.error)
    }
  })
})

describe('migrateLegacyManagedMcp', () => {
  it('profile 与 home 两层分别迁移、保留字节与权限并幂等（不重复写）', async () => {
    const profileRow = rowLines('mcp-cg', 'codegraph', ['cwd: /x'])
    const profileInput = [
      '# profile layer',
      ...OWN_BLOCK_LINES,
      '',
      ...dshBlockWith([profileRow, rowLines('mcp-other', 'other', ['cwd: /o'])]),
      '',
    ].join('\n')
    const expectedRows = rowLines('mcp-cg', 'codegraph', ['cwd: /x'])
    const expectedProfile = [
      '# profile layer',
      '',
      DSH_MCP_BLOCK_START,
      '- insert:',
      ...expectedRows,
      '      disabled: true',
      ...rowLines('mcp-other', 'other', ['cwd: /o']),
      DSH_MCP_BLOCK_END,
      '',
    ].join('\n')
    const homeInput = ['# home', ...OWN_BLOCK_LINES, ''].join('\n')
    const homeExpected = '# home\n[]\n'
    const profileFile = writeCase('profile.yml', profileInput, 0o640)
    const homeFile = writeCase('home.yml', homeInput, 0o600)

    const first = await migrateLegacyManagedMcp({ patchFile: profileFile, homeLayerFile: homeFile })
    expect(first.status).toBe('migrated')
    expect(first.changed).toBe(true)
    expect(first.patchFile).toBe(profileFile)
    expect(first.homeLayerFile).toBe(homeFile)
    expect(first.files.map((file) => [file.role, file.exists, file.changed])).toEqual([
      ['profile', true, true],
      ['home', true, true],
    ])
    expect(first.files[0]).toMatchObject({
      ownBlocksRemoved: 1,
      ownBlockLinesRemoved: OWN_BLOCK_LINES.length,
      dshMcpBlocks: 1,
      codegraphRows: 1,
      disabledRows: 1,
      alreadyDisabledRows: 0,
    })
    expect(first.files[1]).toMatchObject({
      ownBlocksRemoved: 1,
      ownBlockLinesRemoved: OWN_BLOCK_LINES.length,
      dshMcpBlocks: 0,
      codegraphRows: 0,
      disabledRows: 0,
      alreadyDisabledRows: 0,
    })
    expect(readFileSync(profileFile, 'utf8')).toBe(expectedProfile)
    expect(readFileSync(homeFile, 'utf8')).toBe(homeExpected)
    if (process.platform !== 'win32') {
      expect(statSync(profileFile).mode & 0o777).toBe(0o640)
      expect(statSync(homeFile).mode & 0o777).toBe(0o600)
    }

    const profileMtime = statSync(profileFile).mtimeMs
    const homeMtime = statSync(homeFile).mtimeMs
    const second = await migrateLegacyManagedMcp({ patchFile: profileFile, homeLayerFile: homeFile })
    expect(second.status).toBe('clean')
    expect(second.changed).toBe(false)
    expect(second.files.map((file) => file.changed)).toEqual([false, false])
    expect(readFileSync(profileFile, 'utf8')).toBe(expectedProfile)
    expect(readFileSync(homeFile, 'utf8')).toBe(homeExpected)
    expect(statSync(profileFile).mtimeMs).toBe(profileMtime)
    expect(statSync(homeFile).mtimeMs).toBe(homeMtime)
  })

  it('profile 无变化、仅 home 层旧块：只写 home，profile 的 mtime 不变', async () => {
    const profileText = '# profile\n[]\n'
    const profileFile = writeCase('profile-clean.yml', profileText)
    const homeFile = writeCase('home-own.yml', ['# home', ...OWN_BLOCK_LINES, ''].join('\n'))
    const old = new Date('2020-01-01T00:00:00Z')
    utimesSync(profileFile, old, old)
    const oldMtime = statSync(profileFile).mtimeMs

    const result = await migrateLegacyManagedMcp({ patchFile: profileFile, homeLayerFile: homeFile })
    expect(result.status).toBe('migrated')
    expect(result.changed).toBe(true)
    expect(result.files.map((file) => [file.role, file.changed])).toEqual([
      ['profile', false],
      ['home', true],
    ])
    expect(readFileSync(profileFile, 'utf8')).toBe(profileText)
    expect(statSync(profileFile).mtimeMs).toBe(oldMtime)
    expect(readFileSync(homeFile, 'utf8')).toBe('# home\n[]\n')
  })

  it('无变化不写盘：已是 [] / 已 disabled 的文件 mtime 保持不变', async () => {
    const cleanFile = writeCase('clean.yml', '# comment\n[]\n')
    const disabledInput = [...dshBlockWith([
      rowLines('mcp-cg', 'codegraph', ['cwd: /x'], 'disabled: true  # already'),
    ]), ''].join('\n')
    const disabledFile = writeCase('disabled.yml', disabledInput)
    const old = new Date('2021-02-03T04:05:06Z')
    utimesSync(cleanFile, old, old)
    utimesSync(disabledFile, old, old)
    const cleanMtime = statSync(cleanFile).mtimeMs
    const disabledMtime = statSync(disabledFile).mtimeMs

    const result = await migrateLegacyManagedMcp({ patchFile: cleanFile, homeLayerFile: disabledFile })
    expect(result.status).toBe('clean')
    expect(result.changed).toBe(false)
    expect(result.files.every((file) => !file.changed)).toBe(true)
    expect(readFileSync(cleanFile, 'utf8')).toBe('# comment\n[]\n')
    expect(readFileSync(disabledFile, 'utf8')).toBe(disabledInput)
    expect(statSync(cleanFile).mtimeMs).toBe(cleanMtime)
    expect(statSync(disabledFile).mtimeMs).toBe(disabledMtime)
  })

  it('外部手工行在 profile：profile 与 home 都不写（即使 home 有待清理旧块）', async () => {
    const profileInput = [
      '# profile',
      ...OWN_BLOCK_LINES,
      '',
      '- insert:',
      ...rowLines('manual-cg', 'codegraph', ['cwd: /manual/profile']),
      '',
    ].join('\n')
    const homeInput = ['# home', ...OWN_BLOCK_LINES, ''].join('\n')
    const profileFile = writeCase('external-profile.yml', profileInput)
    const homeFile = writeCase('external-home.yml', homeInput)

    const result = await migrateLegacyManagedMcp({ patchFile: profileFile, homeLayerFile: homeFile })
    expect(result.status).toBe('external-row')
    expect(result.changed).toBe(false)
    expect(result.externalRow).toEqual({
      file: profileFile,
      role: 'profile',
      id: 'manual-cg',
      cwd: '/manual/profile',
      disabled: false,
    })
    expect(readFileSync(profileFile, 'utf8')).toBe(profileInput)
    expect(readFileSync(homeFile, 'utf8')).toBe(homeInput)
    expect(result.files.every((file) => !file.changed)).toBe(true)
  })

  it('外部手工行在 home（行内 flow）：profile 与 home 都不写', async () => {
    const profileInput = [...dshBlockWith([rowLines('mcp-cg', 'codegraph', ['cwd: /x'])]), ''].join('\n')
    const homeInput = [
      '# home',
      ...OWN_BLOCK_LINES,
      '',
      '- insert: [{ id: "flow-cg", name: "@deepseek-ai/dsh-mcp-client", config: { serverName: codegraph, cwd: "/flow/manual" } }]',
      '',
    ].join('\n')
    const profileFile = writeCase('external2-profile.yml', profileInput)
    const homeFile = writeCase('external2-home.yml', homeInput)

    const result = await migrateLegacyManagedMcp({ patchFile: profileFile, homeLayerFile: homeFile })
    expect(result.status).toBe('external-row')
    expect(result.changed).toBe(false)
    expect(result.externalRow).toEqual({
      file: homeFile,
      role: 'home',
      id: 'flow-cg',
      cwd: '/flow/manual',
      disabled: false,
    })
    expect(readFileSync(profileFile, 'utf8')).toBe(profileInput)
    expect(readFileSync(homeFile, 'utf8')).toBe(homeInput)
  })

  it('home 层解析失败（own 缺 end）：两文件预检阻断，profile 也不写', async () => {
    const profileInput = [...dshBlockWith([rowLines('mcp-cg', 'codegraph', ['cwd: /x'])]), ''].join('\n')
    const homeInput = ['# home', OWN_BLOCK_START, '- insert:', '    - id: x', ''].join('\n')
    const profileFile = writeCase('preflight-profile.yml', profileInput)
    const homeFile = writeCase('preflight-home.yml', homeInput)

    const result = await migrateLegacyManagedMcp({ patchFile: profileFile, homeLayerFile: homeFile })
    expect(result.status).toBe('parse-error')
    expect(result.changed).toBe(false)
    expect(result.error).toContain(homeFile)
    expect(result.error).toMatch(/缺少结束标记/)
    expect(readFileSync(profileFile, 'utf8')).toBe(profileInput)
    expect(readFileSync(homeFile, 'utf8')).toBe(homeInput)
    expect(result.files.every((file) => !file.changed)).toBe(true)
  })

  it('home===profile（含解析到同一路径）：只处理一次、只写一次', async () => {
    const input = [
      '# same file',
      ...OWN_BLOCK_LINES,
      '',
      ...dshBlockWith([rowLines('mcp-cg', 'codegraph', ['cwd: /x'])]),
      '',
    ].join('\n')
    const file = writeCase('same.yml', input)
    let writes = 0
    const io: Partial<MigrationIo> = {
      write(target, text, mode) {
        writes += 1
        defaultMigrationIo.write(target, text, mode)
      },
    }
    const result = await migrateLegacyManagedMcp({ patchFile: file, homeLayerFile: file, io })
    expect(result.status).toBe('migrated')
    expect(result.changed).toBe(true)
    expect(result.homeLayerFile).toBeUndefined()
    expect(result.files).toHaveLength(1)
    expect(result.files[0]?.role).toBe('profile')
    expect(writes).toBe(1)
    const output = readFileSync(file, 'utf8')
    expect(output).not.toContain(OWN_BLOCK_START)
    expect((output.match(/disabled: true/g) ?? []).length).toBe(1)
    expect(result.files[0]).toMatchObject({ ownBlocksRemoved: 1, codegraphRows: 1, disabledRows: 1 })
  })

  it('CAS：写前 mtime+size 变化时重读重试并保留并发修改', async () => {
    const input = [
      '# profile',
      ...OWN_BLOCK_LINES,
      '',
      ...dshBlockWith([rowLines('mcp-cg', 'codegraph', ['cwd: /x'])]),
      '',
    ].join('\n')
    const file = writeCase('cas-retry.yml', input)
    let statCalls = 0
    let readCalls = 0
    let writes = 0
    const io: Partial<MigrationIo> = {
      stat(target) {
        statCalls += 1
        if (statCalls === 2) {
          writeFileSync(target, readFileSync(target, 'utf8') + '# concurrent edit\n')
        }
        return defaultMigrationIo.stat(target)
      },
      read(target) {
        readCalls += 1
        return defaultMigrationIo.read(target)
      },
      write(target, text, mode) {
        writes += 1
        defaultMigrationIo.write(target, text, mode)
      },
    }

    const result = await migrateLegacyManagedMcp({ patchFile: file, io })
    expect(result.status).toBe('migrated')
    expect(result.changed).toBe(true)
    expect(result.warnings.some((warning) => warning.includes('并发修改'))).toBe(true)
    expect(statCalls).toBe(4)
    expect(readCalls).toBe(2)
    expect(writes).toBe(1)
    const output = readFileSync(file, 'utf8')
    expect(output).toContain('# concurrent edit')
    expect(output).not.toContain(OWN_BLOCK_START)
    expect((output.match(/disabled: true/g) ?? []).length).toBe(1)
    expect(Array.isArray(parsePatch(output))).toBe(true)
  })

  it('CAS：持续并发变化有界重试（5 次）后返回 write-error 且不写入迁移结果', async () => {
    const input = [
      '# profile',
      ...OWN_BLOCK_LINES,
      '',
      ...dshBlockWith([rowLines('mcp-cg', 'codegraph', ['cwd: /x'])]),
      '',
    ].join('\n')
    const file = writeCase('cas-fail.yml', input)
    let statCalls = 0
    let readCalls = 0
    let writeCalls = 0
    const io: Partial<MigrationIo> = {
      stat(target) {
        statCalls += 1
        if (statCalls > 1) {
          writeFileSync(target, readFileSync(target, 'utf8') + `# concurrent ${statCalls}\n`)
        }
        return defaultMigrationIo.stat(target)
      },
      read(target) {
        readCalls += 1
        return defaultMigrationIo.read(target)
      },
      write(target, text, mode) {
        writeCalls += 1
        defaultMigrationIo.write(target, text, mode)
      },
    }

    const result = await migrateLegacyManagedMcp({ patchFile: file, io, maxAttempts: 5 })
    expect(result.status).toBe('write-error')
    expect(result.changed).toBe(false)
    expect(result.error).toMatch(/并发修改/)
    expect(result.error).toContain('5')
    expect(writeCalls).toBe(0)
    expect(readCalls).toBe(5)
    expect(statCalls).toBe(10)
    const content = readFileSync(file, 'utf8')
    expect(content).toContain(OWN_BLOCK_START)
    expect(content).not.toContain('disabled: true')
    expect(content).toContain('# concurrent 10')
    expect(result.files[0]?.changed).toBe(false)
  })

  it('写盘失败注入：返回 write-error，两文件内容都不变', async () => {
    const profileInput = [...dshBlockWith([rowLines('mcp-cg', 'codegraph', ['cwd: /x'])]), ''].join('\n')
    const homeInput = ['# home', ...OWN_BLOCK_LINES, ''].join('\n')
    const profileFile = writeCase('write-fail-profile.yml', profileInput)
    const homeFile = writeCase('write-fail-home.yml', homeInput)
    const attempted: string[] = []
    const wrappedIo: Partial<MigrationIo> = {
      write(target) {
        attempted.push(target)
        throw new Error('disk full')
      },
    }
    const result = await migrateLegacyManagedMcp({ patchFile: profileFile, homeLayerFile: homeFile, io: wrappedIo })
    expect(result.status).toBe('write-error')
    expect(result.changed).toBe(false)
    expect(result.error).toMatch(/disk full/)
    expect(attempted).toEqual([profileFile])
    expect(readFileSync(profileFile, 'utf8')).toBe(profileInput)
    expect(readFileSync(homeFile, 'utf8')).toBe(homeInput)
    expect(result.files.every((file) => !file.changed)).toBe(true)
  })

  it('缺失文件视为无需迁移：不创建文件；可单独迁移存在的 home 层', async () => {
    const missing = casePath('missing.yml')
    const emptyResult = await migrateLegacyManagedMcp({ patchFile: missing })
    expect(emptyResult.status).toBe('clean')
    expect(emptyResult.changed).toBe(false)
    expect(existsSync(missing)).toBe(false)
    expect(emptyResult.files).toEqual([
      {
        file: missing,
        role: 'profile',
        exists: false,
        changed: false,
        ...ZERO_SUMMARY,
      },
    ])

    const homeInput = ['# home', ...OWN_BLOCK_LINES, ''].join('\n')
    const homeFile = writeCase('home-only.yml', homeInput)
    const result = await migrateLegacyManagedMcp({ patchFile: missing, homeLayerFile: homeFile })
    expect(result.status).toBe('migrated')
    expect(result.changed).toBe(true)
    expect(existsSync(missing)).toBe(false)
    expect(readFileSync(homeFile, 'utf8')).toBe('# home\n[]\n')
    expect(result.files.map((file) => [file.role, file.exists, file.changed])).toEqual([
      ['profile', false, false],
      ['home', true, true],
    ])
  })

  it('logger：迁移记录 log，失败/阻断走 warn；logger 抛错不影响迁移', async () => {
    const input = [...dshBlockWith([rowLines('mcp-cg', 'codegraph', ['cwd: /x'])]), ''].join('\n')
    const file = writeCase('logger.yml', input)
    const log = vi.fn()
    const warn = vi.fn()
    const result = await migrateLegacyManagedMcp({ patchFile: file, logger: { log, warn } })
    expect(result.status).toBe('migrated')
    expect(log).toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()

    const brokenFile = writeCase('logger-broken.yml', ['# c', OWN_BLOCK_START, ''].join('\n'))
    const brokenWarn = vi.fn()
    const brokenResult = await migrateLegacyManagedMcp({ patchFile: brokenFile, logger: { warn: brokenWarn } })
    expect(brokenResult.status).toBe('parse-error')
    expect(brokenWarn).toHaveBeenCalled()

    const throwingInput = [...dshBlockWith([rowLines('mcp-cg', 'codegraph', ['cwd: /x'])]), ''].join('\n')
    const throwingFile = writeCase('logger-throw.yml', throwingInput)
    const throwingResult = await migrateLegacyManagedMcp({
      patchFile: throwingFile,
      logger: {
        log() {
          throw new Error('logger boom')
        },
        warn() {
          throw new Error('logger boom')
        },
      },
    })
    expect(throwingResult.status).toBe('migrated')
  })
})
;
