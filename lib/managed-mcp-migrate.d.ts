/** 旧自有托管区块标记（一行匹配）。 */
export declare const OWN_BLOCK_START = "# --- dsh-codegraph mcp managed (auto-generated; do not edit) ---";
export declare const OWN_BLOCK_END = "# --- end dsh-codegraph mcp managed ---";
/** dsh-mcp 卡片托管区块标记（一行匹配）。 */
export declare const DSH_MCP_BLOCK_START = "# --- dsh-mcp-config managed (auto-generated; do not edit) ---";
export declare const DSH_MCP_BLOCK_END = "# --- end dsh-mcp-config managed ---";
export interface MigrationLogger {
    log(message: string): void;
    warn(message: string): void;
}
export interface FileStamp {
    mtimeMs: number;
    size: number;
    mode: number;
}
export interface MigrationIo {
    stat(file: string): FileStamp | undefined;
    read(file: string): string;
    write(file: string, text: string, mode: number): void;
}
export interface ExternalCodegraphRow {
    id?: string;
    cwd?: string;
    disabled?: boolean;
}
export interface ExternalCodegraphRowInfo extends ExternalCodegraphRow {
    file: string;
    role: 'profile' | 'home';
}
export interface FileContentSummary {
    /** 删除的本插件自有托管区块数量。 */
    ownBlocksRemoved: number;
    /** 删除的自有托管区块行数（含首尾标记）。 */
    ownBlockLinesRemoved: number;
    /** 扫描到的 dsh-mcp 托管区块数量。 */
    dshMcpBlocks: number;
    /** dsh-mcp 区块里的 codegraph row 总数。 */
    codegraphRows: number;
    /** 本次新设置 disabled: true 的 row 数。 */
    disabledRows: number;
    /** 本来就已 disabled: true 的 row 数。 */
    alreadyDisabledRows: number;
}
export interface FileMigrationSummary extends FileContentSummary {
    file: string;
    role: 'profile' | 'home';
    exists: boolean;
    /** 本次调用是否真的改写了该文件。 */
    changed: boolean;
}
export type PatchFileStatus = 'clean' | 'migrated' | 'external-row' | 'parse-error';
export type MigrationStatus = PatchFileStatus | 'write-error';
export interface PatchFileMigrationResult {
    status: PatchFileStatus;
    /** 成功时是新文本；出错或被外部行阻断时是原文本。 */
    text: string;
    changed: boolean;
    summary: FileContentSummary;
    externalRow?: ExternalCodegraphRow;
    error?: string;
    warnings: string[];
}
export interface MigrateLegacyManagedMcpInput {
    patchFile: string;
    /** 与 patchFile 不同路径时的 home 层补丁文件；相同路径只处理一次。 */
    homeLayerFile?: string;
    logger?: Partial<MigrationLogger>;
    /** 测试注入；默认使用真实 fs 与 writeFileAtomic。 */
    io?: Partial<MigrationIo>;
    /** CAS 冲突时的最大尝试次数（默认 5）。 */
    maxAttempts?: number;
    /** 重试前等待毫秒数（默认 0）。 */
    retryDelayMs?: number;
}
export interface MigrateLegacyManagedMcpResult {
    status: MigrationStatus;
    changed: boolean;
    patchFile: string;
    /** 仅当传入且与 patchFile 路径不同时出现。 */
    homeLayerFile?: string;
    files: FileMigrationSummary[];
    externalRow?: ExternalCodegraphRowInfo;
    error?: string;
    warnings: string[];
}
export declare const defaultMigrationIo: MigrationIo;
export declare function migratePatchFileText(text: string): PatchFileMigrationResult;
export declare function migrateLegacyManagedMcp(input: MigrateLegacyManagedMcpInput): Promise<MigrateLegacyManagedMcpResult>;
