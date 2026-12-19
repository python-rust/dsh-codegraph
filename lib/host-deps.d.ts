export interface HostRuntimeOptions {
    /** 默认 `process.env`。 */
    env?: Record<string, string | undefined>;
    /** 默认 `process.argv`。 */
    argv?: readonly string[];
    /** 默认 Electron 的 `process.resourcesPath`（纯 Node 下为 undefined）。 */
    resourcesPath?: string;
    /** 默认 `fs.existsSync`；测试可注入。 */
    exists?: (path: string) => boolean;
    /** 默认 `fs.readFileSync(path, 'utf8')`；测试可注入。 */
    readText?: (path: string) => string;
    /** 默认按 `process.versions.electron` 是否存在判断；测试可注入。 */
    electron?: boolean;
}
export type HostRuntimeSource = 'DSH_INSTALL_DIR' | 'electron-resources' | 'process.argv';
export interface HostRuntimeDir {
    /** 包含 `dsh` / `dsh-scope` / `dsh-mcp-client` 等包目录的 `@deepseek-ai` 目录。 */
    dir: string;
    source: HostRuntimeSource;
}
export interface HostModuleResolution {
    specifier: string;
    /** 解析到的入口文件绝对路径（Electron 下可位于 app.asar 内）。 */
    entry: string;
    /** 给动态 import 使用的 file URL。 */
    url: string;
    /** 所在宿主 `@deepseek-ai` 目录。 */
    hostDir: string;
    source: HostRuntimeSource;
}
export interface LoadHostModuleOptions extends HostRuntimeOptions {
    /** 宿主副本缺失、回退裸 import 时调用（应只用于告警）。 */
    onWarn?: (message: string) => void;
    /** 成功从宿主解析时调用（可用于一次性诊断日志）。 */
    onResolved?: (resolution: HostModuleResolution) => void;
    /** 默认 `url => import(url)`；测试可注入。 */
    importModule?: (url: string) => Promise<unknown>;
    /** 为 false 时禁止回退到裸 import（默认 true）。 */
    fallback?: boolean;
}
export interface LoadedHostModule {
    module: unknown;
    /** 从宿主解析成功时给出；走裸 import 回退时为 undefined。 */
    resolution?: HostModuleResolution;
}
/**
 * 探明一个包目录的入口状态；用于区分「布局里没有这个包」与「有包但不可用」。
 */
export type PackageEntryInspection = {
    status: 'found';
    entry: string;
} | {
    status: 'not-found';
} | {
    status: 'invalid';
    reason: string;
};
/**
 * 读取宿主包目录的 package.json 并解析入口文件。
 *
 * 包目录不存在 → not-found；包目录存在但 manifest/入口不可解析 → invalid。两者不能混为一谈：
 * 后者若回退到插件旧副本，会掩盖宿主升级后的布局变化。
 */
export declare function inspectPackageEntry(packageDir: string, exists?: (path: string) => boolean, readText?: (path: string) => string): PackageEntryInspection;
/**
 * 仅返回入口路径：not-found 返回 undefined；入口不可解析时直接抛错。
 * 需要平铺状态（不抛错）时使用 {@link inspectPackageEntry}。
 */
export declare function resolvePackageEntry(packageDir: string, exists?: (path: string) => boolean, readText?: (path: string) => string): string | undefined;
/** 只处理 `@deepseek-ai/<pkg>`；其它说明符交给调用方走普通 import。 */
export declare function packageNameOf(specifier: string): string | undefined;
/** 列出可能承载宿主 `@deepseek-ai/*` 包的目录（按优先级、去重）。 */
export declare function hostRuntimeDirs(options?: HostRuntimeOptions): HostRuntimeDir[];
/** 只做路径解析（不 import）；测试与诊断用。 */
export declare function resolveHostPackage(specifier: string, options?: HostRuntimeOptions): HostModuleResolution | undefined;
/**
 * 优先从宿主运行时载入 `@deepseek-ai/*` 模块；宿主副本不存在时回退到普通 `import(specifier)`。
 *
 * 从宿主路径解析到入口但 import 失败时会抛错（不静默回退到旧副本）。
 */
export declare function loadHostModule(specifier: string, options?: LoadHostModuleOptions): Promise<LoadedHostModule>;
