/**
 * 阶段 4：旧 managed MCP 行迁移（bridge-only 收口的前置清理）。
 *
 * 在 profile 与 home 两层 Cordis 补丁文件上做一次幂等迁移：
 *   - 删除本插件旧自有托管区块（标记见 OWN_BLOCK_START/END）；
 *   - 把 dsh-mcp 托管区块内所有 serverName=codegraph 的 row 设为 disabled: true；
 *   - 检测区块外的手工 codegraph 行，发现即阻断且不写任何文件。
 *
 * 行编辑刻意按字节保留其它内容（注释、空行、字段顺序、CRLF、尾换行）：补丁文件是
 * 用户和其它 MCP 插件共用的。写盘前用 mtime+size CAS 复核，避免覆盖并发修改。
 */
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import yaml from 'js-yaml';
import { jsYamlSchema, writeFileAtomic } from '@hyzyn/dsh-kit';
/** 旧自有托管区块标记（一行匹配）。 */
export const OWN_BLOCK_START = '# --- dsh-codegraph mcp managed (auto-generated; do not edit) ---';
export const OWN_BLOCK_END = '# --- end dsh-codegraph mcp managed ---';
/** dsh-mcp 卡片托管区块标记（一行匹配）。 */
export const DSH_MCP_BLOCK_START = '# --- dsh-mcp-config managed (auto-generated; do not edit) ---';
export const DSH_MCP_BLOCK_END = '# --- end dsh-mcp-config managed ---';
const DEFAULT_MAX_ATTEMPTS = 5;
const SERVER_NAME_LINE = /^(\s*)(?:serverName|'serverName'|"serverName")\s*:\s*(?:codegraph|'codegraph'|"codegraph")\s*(?:#.*)?$/;
const CONFIG_LINE = /^\s*(?:-\s+)?(?:config|'config'|"config")\s*:\s*(?:#.*)?$/;
// 只支持单行 flow config；多行 flow / 整行 flow 留给校验失败阻断，不冒险改字节。
const FLOW_CONFIG_LINE = /^\s*(?:-\s+)?(?:config|'config'|"config")\s*:\s*\{.*\bserverName\s*:\s*['"]?codegraph['"]?(?:\s*[,}]|$)/;
export const defaultMigrationIo = {
    stat(file) {
        try {
            const info = statSync(file);
            return { mtimeMs: info.mtimeMs, size: info.size, mode: info.mode };
        }
        catch (error) {
            if (error.code === 'ENOENT')
                return undefined;
            throw error;
        }
    },
    read(file) {
        return readFileSync(file, 'utf8');
    },
    write(file, text, mode) {
        writeFileAtomic(file, text, mode);
    },
};
function emptySummary() {
    return {
        ownBlocksRemoved: 0,
        ownBlockLinesRemoved: 0,
        dshMcpBlocks: 0,
        codegraphRows: 0,
        disabledRows: 0,
        alreadyDisabledRows: 0,
    };
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
function stripCr(line) {
    return line.endsWith('\r') ? line.slice(0, -1) : line;
}
function indentOf(line) {
    let count = 0;
    while (count < line.length && line[count] === ' ')
        count += 1;
    return count;
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isCodegraphPatchRow(row) {
    if (!isRecord(row))
        return false;
    const config = row.config;
    return isRecord(config) && config.serverName === 'codegraph';
}
function markerKind(rawLine) {
    // 只容忍行尾空白/CR（与 kit readManagedBlock、dsh-mcp 一致）；缩进的同名行可能
    // 是 YAML 多行标量里的内容，不能当区块边界。
    const line = rawLine.trimEnd();
    if (line === OWN_BLOCK_START)
        return 'own-start';
    if (line === OWN_BLOCK_END)
        return 'own-end';
    if (line === DSH_MCP_BLOCK_START)
        return 'dsh-mcp-start';
    if (line === DSH_MCP_BLOCK_END)
        return 'dsh-mcp-end';
    return null;
}
/** 严格按整行配对标记；嵌套、错配、缺结束或孤立结束都算结构损坏。 */
function scanBlocks(lines) {
    const ranges = [];
    let open = null;
    for (let index = 0; index < lines.length; index += 1) {
        const kind = markerKind(lines[index]);
        if (kind === null)
            continue;
        if (kind === 'own-start' || kind === 'dsh-mcp-start') {
            if (open !== null)
                return { ranges, error: `第 ${index + 1} 行出现嵌套或未闭合的托管区块标记` };
            open = { kind: kind === 'own-start' ? 'own' : 'dsh-mcp', start: index };
            continue;
        }
        const kindWithoutEnd = kind === 'own-end' ? 'own' : 'dsh-mcp';
        if (open === null)
            return { ranges, error: `第 ${index + 1} 行出现孤立的区块结束标记` };
        if (open.kind !== kindWithoutEnd) {
            return { ranges, error: `第 ${index + 1} 行的结束标记与第 ${open.start + 1} 行的开始标记不匹配` };
        }
        ranges.push({ kind: open.kind, start: open.start, end: index });
        open = null;
    }
    if (open !== null)
        return { ranges, error: `第 ${open.start + 1} 行的托管区块缺少结束标记` };
    return { ranges };
}
function inspectMcpBody(bodyText) {
    const bodyLines = bodyText.split('\n');
    if (bodyLines.every((line) => line.trim() === '' || line.trim().startsWith('#'))) {
        return { codegraphRows: 0, disabledRows: 0 };
    }
    let parsed;
    try {
        parsed = yaml.load(bodyText, { schema: jsYamlSchema });
    }
    catch (error) {
        return { codegraphRows: 0, disabledRows: 0, error: 'dsh-mcp 区块 YAML 解析失败: ' + errorMessage(error) };
    }
    if (parsed === undefined || parsed === null)
        return { codegraphRows: 0, disabledRows: 0 };
    if (!Array.isArray(parsed)) {
        return { codegraphRows: 0, disabledRows: 0, error: 'dsh-mcp 区块体不是 YAML 数组' };
    }
    let codegraphRows = 0;
    let disabledRows = 0;
    for (const entry of parsed) {
        if (!isRecord(entry))
            continue;
        const inserted = entry.insert;
        if (!Array.isArray(inserted))
            continue;
        for (const row of inserted) {
            if (!isCodegraphPatchRow(row))
                continue;
            codegraphRows += 1;
            if (row.disabled === true)
                disabledRows += 1;
        }
    }
    return { codegraphRows, disabledRows };
}
/** 解析区块外内容；非数组 / 语法错误都按解析失败处理（无法确认没有外部手工行时不写盘）。 */
function findExternalRow(outsideText) {
    let parsed;
    try {
        parsed = yaml.load(outsideText, { schema: jsYamlSchema });
    }
    catch (error) {
        return { error: '区块外内容 YAML 解析失败: ' + errorMessage(error) };
    }
    if (parsed === undefined || parsed === null)
        return {};
    if (!Array.isArray(parsed))
        return { error: '区块外内容不是 YAML 数组' };
    for (const entry of parsed) {
        if (!isRecord(entry))
            continue;
        const inserted = entry.insert;
        if (!Array.isArray(inserted))
            continue;
        for (const row of inserted) {
            if (!isCodegraphPatchRow(row))
                continue;
            const config = row.config;
            const found = { disabled: row.disabled === true };
            if (typeof row.id === 'string')
                found.id = row.id;
            if (typeof config.cwd === 'string')
                found.cwd = config.cwd;
            return { row: found };
        }
    }
    return {};
}
function findRowHeaderAbove(lines, fromIndex, rangeStart, keyIndent) {
    for (let index = fromIndex - 1; index > rangeStart; index -= 1) {
        const raw = stripCr(lines[index]);
        const trimmed = raw.trim();
        if (trimmed === '' || trimmed.startsWith('#'))
            continue;
        const dash = /^(\s*)-\s+/.exec(raw);
        if (dash !== null) {
            const prefixLength = dash[0].length;
            if (prefixLength === keyIndent)
                return index;
            if (prefixLength < keyIndent)
                return -1;
            continue;
        }
        if (indentOf(raw) < keyIndent)
            return -1;
    }
    return -1;
}
function findRowEnd(lines, rowStart, rowKeyIndent, rangeEnd) {
    for (let index = rowStart + 1; index < rangeEnd; index += 1) {
        const raw = stripCr(lines[index]);
        const trimmed = raw.trim();
        if (trimmed === '' || trimmed.startsWith('#'))
            continue;
        if (indentOf(raw) < rowKeyIndent)
            return index;
    }
    return rangeEnd;
}
function rowContextForServerLine(lines, serverIndex, range) {
    const serverIndent = indentOf(stripCr(lines[serverIndex]));
    let configLine = -1;
    for (let index = serverIndex - 1; index > range.start; index -= 1) {
        const raw = stripCr(lines[index]);
        const trimmed = raw.trim();
        if (trimmed === '' || trimmed.startsWith('#'))
            continue;
        if (indentOf(raw) >= serverIndent)
            continue;
        if (CONFIG_LINE.test(raw))
            configLine = index;
        break;
    }
    if (configLine === -1)
        return null;
    const configRaw = stripCr(lines[configLine]);
    const dashPrefix = /^(\s*)-\s+/.exec(configRaw);
    let rowStart;
    let rowKeyIndent;
    if (dashPrefix !== null && /^(\s*)-\s+(?:config|'config'|"config")\s*:/.test(configRaw)) {
        rowStart = configLine;
        rowKeyIndent = dashPrefix[0].length;
    }
    else {
        rowKeyIndent = indentOf(configRaw);
        const header = findRowHeaderAbove(lines, configLine, range.start, rowKeyIndent);
        if (header === -1)
            return null;
        rowStart = header;
    }
    if (serverIndent <= rowKeyIndent || serverIndex <= rowStart)
        return null;
    const rowEnd = findRowEnd(lines, rowStart, rowKeyIndent, range.end);
    if (serverIndex >= rowEnd)
        return null;
    return { rowStart, rowKeyIndent, rowEnd, eolLine: serverIndex };
}
function rowContextForFlowConfigLine(lines, configLine, range) {
    const raw = stripCr(lines[configLine]);
    const dashPrefix = /^(\s*)-\s+/.exec(raw);
    let rowStart;
    let rowKeyIndent;
    if (dashPrefix !== null && /^(\s*)-\s+(?:config|'config'|"config")\s*:/.test(raw)) {
        rowStart = configLine;
        rowKeyIndent = dashPrefix[0].length;
    }
    else {
        rowKeyIndent = indentOf(raw);
        const header = findRowHeaderAbove(lines, configLine, range.start, rowKeyIndent);
        if (header === -1)
            return null;
        rowStart = header;
    }
    const rowEnd = findRowEnd(lines, rowStart, rowKeyIndent, range.end);
    if (configLine < rowStart || configLine >= rowEnd)
        return null;
    return { rowStart, rowKeyIndent, rowEnd, eolLine: configLine };
}
function findRowDisabledLine(lines, context) {
    for (let index = context.rowStart; index < context.rowEnd; index += 1) {
        const rawLine = lines[index];
        const raw = stripCr(rawLine);
        let content;
        if (index === context.rowStart) {
            const dash = /^(\s*)-\s+/.exec(raw);
            if (dash === null)
                continue;
            content = raw.slice(dash[0].length);
        }
        else {
            const trimmed = raw.trim();
            if (trimmed === '' || trimmed.startsWith('#'))
                continue;
            const indent = indentOf(raw);
            if (indent < context.rowKeyIndent)
                break;
            if (indent !== context.rowKeyIndent)
                continue;
            content = raw.slice(indent);
        }
        if (/^(?:disabled|'disabled'|"disabled")\s*:/.test(content))
            return { index, rawLine };
    }
    return null;
}
/** 定位 YAML 注释起点（`#` 必须位于行首或跟在空白后）。 */
function commentStartOf(line) {
    for (let index = 0; index < line.length; index += 1) {
        if (line[index] === '#' && (index === 0 || /\s/.test(line[index - 1])))
            return index;
    }
    return -1;
}
function isTrueScalar(value) {
    return /^true$/i.test(value.trim());
}
function normalizeDisabledLine(rawWithCr) {
    const hasCr = rawWithCr.endsWith('\r');
    const line = hasCr ? rawWithCr.slice(0, -1) : rawWithCr;
    const commentAt = commentStartOf(line);
    const code = commentAt === -1 ? line : line.slice(0, commentAt);
    const comment = commentAt === -1 ? '' : line.slice(commentAt);
    const prefixMatch = /^(\s*(?:-\s+)?(?:disabled|'disabled'|"disabled")\s*:)/.exec(code);
    if (prefixMatch === null)
        return null;
    const prefix = prefixMatch[1];
    const after = code.slice(prefix.length);
    const leading = /^\s*/.exec(after)[0];
    const rest = after.slice(leading.length);
    const trailing = /\s*$/.exec(rest)[0];
    const value = rest.slice(0, rest.length - trailing.length);
    if (isTrueScalar(value))
        return { line: rawWithCr, already: true };
    let newLine = prefix + (leading === '' ? ' ' : leading) + 'true' + trailing;
    if (comment !== '') {
        if (!/\s$/.test(newLine))
            newLine += ' ';
        newLine += comment;
    }
    if (hasCr)
        newLine += '\r';
    return { line: newLine, already: false };
}
function findRowInsertAfter(lines, context) {
    for (let index = context.rowEnd - 1; index >= context.rowStart; index -= 1) {
        const raw = stripCr(lines[index]);
        const trimmed = raw.trim();
        if (trimmed === '')
            continue;
        if (trimmed.startsWith('#') && indentOf(raw) <= context.rowKeyIndent)
            continue;
        return index;
    }
    return context.rowStart;
}
function collectRangeLines(lines, from, toExclusive, replacements, insertions) {
    const out = [];
    for (let index = from; index < toExclusive; index += 1) {
        out.push(replacements.get(index) ?? lines[index]);
        const extra = insertions.get(index);
        if (extra !== undefined)
            out.push(...extra);
    }
    return out;
}
function failureResult(status, original, error) {
    return { status, text: original, changed: false, summary: emptySummary(), error, warnings: [] };
}
export function migratePatchFileText(text) {
    const original = text;
    const lines = text.split('\n');
    const scanned = scanBlocks(lines);
    if (scanned.error !== undefined)
        return failureResult('parse-error', original, scanned.error);
    const ownRanges = scanned.ranges.filter((range) => range.kind === 'own');
    const mcpRanges = scanned.ranges.filter((range) => range.kind === 'dsh-mcp');
    // 先解析所有 dsh-mcp 区块（目标区块自身的 YAML 损坏）。
    const expectedRows = new Map();
    let totalCodegraphRows = 0;
    for (const range of mcpRanges) {
        const bodyText = lines.slice(range.start + 1, range.end).join('\n');
        const inspected = inspectMcpBody(bodyText);
        if (inspected.error !== undefined)
            return failureResult('parse-error', original, inspected.error);
        expectedRows.set(range.start, inspected.codegraphRows);
        totalCodegraphRows += inspected.codegraphRows;
    }
    // 再检查区块外手工行：先整段摘掉两个目标区块，剩余内容按 YAML 解析（含行内 flow）。
    const outsideLines = [];
    const inBlock = new Set();
    for (const range of scanned.ranges) {
        for (let index = range.start; index <= range.end; index += 1)
            inBlock.add(index);
    }
    for (let index = 0; index < lines.length; index += 1) {
        if (!inBlock.has(index))
            outsideLines.push(lines[index]);
    }
    const external = findExternalRow(outsideLines.join('\n'));
    if (external.error !== undefined)
        return failureResult('parse-error', original, external.error);
    if (external.row !== undefined) {
        return { status: 'external-row', text: original, changed: false, summary: emptySummary(), externalRow: external.row, warnings: [] };
    }
    const replacements = new Map();
    const insertions = new Map();
    let disabledRows = 0;
    let alreadyDisabledRows = 0;
    for (const range of mcpRanges) {
        const expected = expectedRows.get(range.start) ?? 0;
        if (expected === 0)
            continue;
        const candidates = new Map();
        for (let index = range.start + 1; index < range.end; index += 1) {
            const raw = stripCr(lines[index]);
            if (SERVER_NAME_LINE.test(raw)) {
                const context = rowContextForServerLine(lines, index, range);
                if (context !== null)
                    candidates.set(context.rowStart, context);
            }
            else if (FLOW_CONFIG_LINE.test(raw)) {
                const context = rowContextForFlowConfigLine(lines, index, range);
                if (context !== null)
                    candidates.set(context.rowStart, context);
            }
        }
        if (candidates.size !== expected) {
            return failureResult('parse-error', original, `dsh-mcp 区块内存在无法定点停用的 codegraph 行（找到 ${candidates.size} 行，解析到 ${expected} 条）`);
        }
        for (const context of candidates.values()) {
            const disabledHit = findRowDisabledLine(lines, context);
            if (disabledHit !== null) {
                const normalized = normalizeDisabledLine(disabledHit.rawLine);
                if (normalized === null) {
                    return failureResult('parse-error', original, 'dsh-mcp 区块内 codegraph 行的 disabled 字段无法安全改写');
                }
                if (normalized.already) {
                    alreadyDisabledRows += 1;
                    continue;
                }
                replacements.set(disabledHit.index, normalized.line);
                disabledRows += 1;
            }
            else {
                const eol = lines[context.eolLine].endsWith('\r') ? '\r' : '';
                const inserted = ' '.repeat(context.rowKeyIndent) + 'disabled: true' + eol;
                const insertAfter = findRowInsertAfter(lines, context);
                const list = insertions.get(insertAfter) ?? [];
                list.push(inserted);
                insertions.set(insertAfter, list);
                disabledRows += 1;
            }
        }
        // 修改后的区块仍须是 YAML 数组，且所有 codegraph row 都真的 disabled: true。
        const editedBody = collectRangeLines(lines, range.start + 1, range.end, replacements, insertions);
        const checked = inspectMcpBody(editedBody.join('\n'));
        if (checked.error !== undefined)
            return failureResult('parse-error', original, checked.error);
        if (checked.codegraphRows !== expected || checked.disabledRows !== expected) {
            return failureResult('parse-error', original, 'dsh-mcp 区块停用后的校验失败：仍有 codegraph 行未 disabled: true');
        }
    }
    const summary = {
        ownBlocksRemoved: ownRanges.length,
        ownBlockLinesRemoved: ownRanges.reduce((total, range) => total + (range.end - range.start + 1), 0),
        dshMcpBlocks: mcpRanges.length,
        codegraphRows: totalCodegraphRows,
        disabledRows,
        alreadyDisabledRows,
    };
    const ownLineNumbers = new Set();
    for (const range of ownRanges) {
        for (let index = range.start; index <= range.end; index += 1)
            ownLineNumbers.add(index);
    }
    let outputLines = [];
    for (let index = 0; index < lines.length; index += 1) {
        if (ownLineNumbers.has(index))
            continue;
        outputLines.push(replacements.get(index) ?? lines[index]);
        const extra = insertions.get(index);
        if (extra !== undefined)
            outputLines.push(...extra);
    }
    let outputText = outputLines.join('\n');
    const changed = outputText !== original;
    if (!changed) {
        return { status: 'clean', text: original, changed: false, summary, warnings: [] };
    }
    let parsed;
    try {
        parsed = yaml.load(outputText, { schema: jsYamlSchema });
    }
    catch (error) {
        return failureResult('parse-error', original, '迁移后文件 YAML 校验失败: ' + errorMessage(error));
    }
    if (parsed === undefined || parsed === null) {
        // CG72：host 要求顶层是数组；删除唯一的自有区块后不能留下注释-only / 空文件。
        const crlf = lines.some((line) => line.endsWith('\r'));
        const hadTrailingNewline = original.endsWith('\n');
        if (hadTrailingNewline && outputLines.length > 0 && outputLines[outputLines.length - 1] === '')
            outputLines.pop();
        outputLines = [...outputLines, crlf && hadTrailingNewline ? '[]\r' : '[]'];
        if (hadTrailingNewline)
            outputLines.push('');
        outputText = outputLines.join('\n');
        try {
            parsed = yaml.load(outputText, { schema: jsYamlSchema });
        }
        catch (error) {
            return failureResult('parse-error', original, '迁移后文件 YAML 校验失败: ' + errorMessage(error));
        }
    }
    if (!Array.isArray(parsed)) {
        return failureResult('parse-error', original, '迁移后文件不是顶层 YAML 数组');
    }
    return { status: 'migrated', text: outputText, changed: true, summary, warnings: [] };
}
function normalizeAttempts(value) {
    if (value === undefined || !Number.isFinite(value))
        return DEFAULT_MAX_ATTEMPTS;
    const attempts = Math.floor(value);
    return attempts >= 1 ? attempts : DEFAULT_MAX_ATTEMPTS;
}
function sameStamp(a, b) {
    return a.mtimeMs === b.mtimeMs && a.size === b.size;
}
function sleep(ms) {
    return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}
function callLog(logger, message) {
    try {
        logger?.log?.(message);
    }
    catch {
        // logger 失败不应影响迁移
    }
}
function callWarn(logger, message) {
    try {
        logger?.warn?.(message);
    }
    catch {
        // 同上
    }
}
async function writeWithCas(preflight, io, maxAttempts, retryDelayMs, warnings, logger) {
    const file = preflight.target.file;
    let outcome = preflight.outcome;
    let before = preflight.stamp;
    let conflictWarned = false;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        if (attempt > 0) {
            let stamp;
            try {
                stamp = io.stat(file);
            }
            catch (error) {
                return { kind: 'write-error', error: `无法读取 ${file}: ${errorMessage(error)}` };
            }
            if (stamp === undefined) {
                if (attempt + 1 < maxAttempts) {
                    if (retryDelayMs > 0)
                        await sleep(retryDelayMs);
                    continue;
                }
                return { kind: 'write-error', error: `补丁文件在迁移期间被删除: ${file}` };
            }
            before = stamp;
            let text;
            try {
                text = io.read(file);
            }
            catch (error) {
                return { kind: 'write-error', error: `无法读取 ${file}: ${errorMessage(error)}` };
            }
            outcome = migratePatchFileText(text);
            if (outcome.status === 'parse-error') {
                return { kind: 'parse-error', error: `${file}: ${outcome.error ?? '解析失败'}`, outcome };
            }
            if (outcome.status === 'external-row') {
                return { kind: 'external-row', externalRow: outcome.externalRow ?? {}, outcome };
            }
            if (!outcome.changed)
                return { kind: 'unchanged', outcome };
        }
        let after;
        try {
            after = io.stat(file);
        }
        catch (error) {
            return { kind: 'write-error', error: `无法读取 ${file}: ${errorMessage(error)}` };
        }
        if (after === undefined) {
            if (attempt + 1 < maxAttempts) {
                if (retryDelayMs > 0)
                    await sleep(retryDelayMs);
                continue;
            }
            return { kind: 'write-error', error: `补丁文件在迁移期间被删除: ${file}` };
        }
        if (!sameStamp(before, after)) {
            if (attempt + 1 < maxAttempts) {
                if (!conflictWarned) {
                    conflictWarned = true;
                    warnings.push(`${file} 在迁移期间被并发修改，已重读重试`);
                    callWarn(logger, `[dsh-codegraph] ${file} 在迁移期间被并发修改，已重读重试`);
                }
                if (retryDelayMs > 0)
                    await sleep(retryDelayMs);
                continue;
            }
            return {
                kind: 'write-error',
                error: `补丁文件在迁移期间被并发修改，已重试 ${maxAttempts} 次: ${file}`,
            };
        }
        try {
            io.write(file, outcome.text, before.mode & 0o777);
        }
        catch (error) {
            return { kind: 'write-error', error: `写入 ${file} 失败: ${errorMessage(error)}`, outcome };
        }
        return { kind: 'written', outcome };
    }
    return { kind: 'write-error', error: `补丁文件在迁移期间被并发修改，已重试 ${maxAttempts} 次: ${file}` };
}
function summarizeFile(preflight, exists, outcome, changed) {
    const summary = outcome?.summary ?? emptySummary();
    return { file: preflight.target.file, role: preflight.target.role, exists, changed, ...summary };
}
export async function migrateLegacyManagedMcp(input) {
    const patchFile = input.patchFile;
    const distinctHome = input.homeLayerFile !== undefined && resolve(input.homeLayerFile) !== resolve(patchFile)
        ? input.homeLayerFile
        : undefined;
    const targets = [{ role: 'profile', file: patchFile }];
    if (distinctHome !== undefined)
        targets.push({ role: 'home', file: distinctHome });
    const common = {
        patchFile,
        ...(distinctHome !== undefined ? { homeLayerFile: distinctHome } : {}),
    };
    const io = {
        stat: input.io?.stat ?? defaultMigrationIo.stat,
        read: input.io?.read ?? defaultMigrationIo.read,
        write: input.io?.write ?? defaultMigrationIo.write,
    };
    const maxAttempts = normalizeAttempts(input.maxAttempts);
    const retryDelayMs = Math.max(0, input.retryDelayMs ?? 0);
    const warnings = [];
    const preflights = [];
    let parseFailure;
    let externalFailure;
    for (const target of targets) {
        let stamp;
        try {
            stamp = io.stat(target.file);
        }
        catch (error) {
            const message = `无法读取 ${target.file}: ${errorMessage(error)}`;
            preflights.push({ target, exists: false });
            parseFailure ??= { file: target.file, message };
            continue;
        }
        if (stamp === undefined) {
            preflights.push({ target, exists: false });
            continue;
        }
        let text;
        try {
            text = io.read(target.file);
        }
        catch (error) {
            const message = `无法读取 ${target.file}: ${errorMessage(error)}`;
            preflights.push({ target, exists: true });
            parseFailure ??= { file: target.file, message };
            continue;
        }
        const outcome = migratePatchFileText(text);
        if (outcome.status === 'parse-error') {
            preflights.push({ target, exists: true, stamp, text, outcome });
            parseFailure ??= { file: target.file, message: outcome.error ?? '解析失败' };
            continue;
        }
        if (outcome.status === 'external-row') {
            preflights.push({ target, exists: true, stamp, text, outcome });
            externalFailure ??= { preflight: preflights[preflights.length - 1], file: target.file, role: target.role, row: outcome.externalRow };
            continue;
        }
        preflights.push({ target, exists: true, stamp, text, outcome });
    }
    if (parseFailure !== undefined) {
        const message = parseFailure.message.includes(parseFailure.file)
            ? parseFailure.message
            : `${parseFailure.file}: ${parseFailure.message}`;
        callWarn(input.logger, `[dsh-codegraph] 迁移中止: ${message}`);
        return {
            status: 'parse-error',
            changed: false,
            ...common,
            files: preflights.map((preflight) => summarizeFile(preflight, preflight.exists, preflight.outcome, false)),
            error: message,
            warnings,
        };
    }
    if (externalFailure !== undefined) {
        const row = {
            file: externalFailure.file,
            role: externalFailure.role,
            ...(externalFailure.row ?? {}),
        };
        callWarn(input.logger, `[dsh-codegraph] 检测到区块外手工 codegraph 行，未写入任何文件: ${externalFailure.file}`);
        return {
            status: 'external-row',
            changed: false,
            ...common,
            files: preflights.map((preflight) => summarizeFile(preflight, preflight.exists, preflight.outcome, false)),
            externalRow: row,
            warnings,
        };
    }
    const files = [];
    let anyWritten = false;
    let writeError;
    let runtimeFailure;
    for (const preflight of preflights) {
        if (!preflight.exists || preflight.outcome === undefined) {
            files.push(summarizeFile(preflight, preflight.exists, preflight.outcome, false));
            continue;
        }
        if (writeError !== undefined || runtimeFailure !== undefined) {
            files.push(summarizeFile(preflight, true, preflight.outcome, false));
            continue;
        }
        if (!preflight.outcome.changed) {
            files.push(summarizeFile(preflight, true, preflight.outcome, false));
            continue;
        }
        const result = await writeWithCas(preflight, io, maxAttempts, retryDelayMs, warnings, input.logger);
        if (result.kind === 'written') {
            anyWritten = true;
            files.push(summarizeFile(preflight, true, result.outcome, true));
            const s = result.outcome.summary;
            callLog(input.logger, `[dsh-codegraph] 已迁移 ${preflight.target.file}：删除自有区块 ${s.ownBlocksRemoved} 个，停用 codegraph 行 ${s.disabledRows} 条`);
        }
        else if (result.kind === 'unchanged') {
            files.push(summarizeFile(preflight, true, result.outcome, false));
        }
        else if (result.kind === 'parse-error') {
            runtimeFailure = { status: 'parse-error', error: result.error, file: preflight.target.file };
            files.push(summarizeFile(preflight, true, result.outcome, false));
        }
        else if (result.kind === 'external-row') {
            runtimeFailure = {
                status: 'external-row',
                externalRow: result.externalRow,
                file: preflight.target.file,
                role: preflight.target.role,
            };
            files.push(summarizeFile(preflight, true, result.outcome, false));
        }
        else {
            writeError = result.error;
            files.push(summarizeFile(preflight, true, result.outcome, false));
        }
    }
    if (writeError !== undefined) {
        callWarn(input.logger, `[dsh-codegraph] 迁移写盘失败: ${writeError}`);
        return { status: 'write-error', changed: anyWritten, ...common, files, error: writeError, warnings };
    }
    if (runtimeFailure !== undefined) {
        if (runtimeFailure.status === 'external-row') {
            callWarn(input.logger, `[dsh-codegraph] 检测到区块外手工 codegraph 行: ${runtimeFailure.file}`);
            return {
                status: 'external-row',
                changed: anyWritten,
                ...common,
                files,
                externalRow: { file: runtimeFailure.file, role: runtimeFailure.role, ...runtimeFailure.externalRow },
                warnings,
            };
        }
        callWarn(input.logger, `[dsh-codegraph] 迁移中止: ${runtimeFailure.error}`);
        return { status: 'parse-error', changed: anyWritten, ...common, files, error: runtimeFailure.error, warnings };
    }
    if (anyWritten)
        return { status: 'migrated', changed: true, ...common, files, warnings };
    return { status: 'clean', changed: false, ...common, files, warnings };
}
//# sourceMappingURL=managed-mcp-migrate.js.map