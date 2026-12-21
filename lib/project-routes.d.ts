/**
 * GUI 项目路由：/status、查询族、/sync /index /unlock /uninit /init 与 /cancel。
 *
 * 从 index.ts 抽出后保持原有响应、loopback 门禁与参数校验；项目解析统一走
 * project-resolution（只认有效 codegraph.db、在 .git 边界停止、拒绝借用父仓/主仓索引），
 * 写动作全部通过 operation-coordinator 的单写者队列，并在写前与取得窗口后重新核对
 * 同一 canonical 写入根。写成功但 bridge 重连失败时仍返回 ok:true，并把
 * bridge.status().recoveryError 作为可选 bridgeWarning 带出。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ReqLike, ResLike } from '@hyzyn/dsh-kit';
export type ProjectRoutesHandler = (req: ReqLike & AsyncIterable<Uint8Array>, res: ResLike) => Promise<void>;
export interface ProjectRoutesCli {
    command: string;
    cliTimeoutMs: number;
    indexTimeoutMs: number;
    indexForce: boolean;
}
/** 路由读取的最小设置形状；与运行期 ResolvedSettings 结构兼容。 */
export interface ProjectRoutesSettings {
    defaultPath: string;
}
export interface ProjectRoutesDeps {
    ctx: Context;
    cli: ProjectRoutesCli;
    defaultPath?: string;
    runtime: () => {
        current: ProjectRoutesSettings;
    } | undefined;
    projects: {
        note(path: unknown, via: string, onlyIfNew?: boolean): void;
    };
    /** 与自动维护共用的串行写者队列（createOperationCoordinator 实例）；/cancel 只通过路由登记表取消。 */
    operations: {
        run<T>(path: string, work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T>;
    };
    indexMaintenance: {
        clearCooldown(path: string): void;
        /** 写动作成功或失败后都要让状态缓存失效。 */
        invalidate(path: string): void;
    };
    watchIndexedRoot(candidate: string): void;
    /** uninit 成功后摘掉索引根的 checkout watcher；未提供时 no-op。 */
    unwatchIndexedRoot?(root: string): void;
    /** 把 CLI/索引失败同步给 /diagnose 的最近失败记录。 */
    recordFailure?(kind: 'cli' | 'index', path: string, error: unknown): void;
    /** 写成功后读取 bridge 状态，把 recoveryError 映射到 bridgeWarning。 */
    bridgeStatus?(): {
        recoveryError?: string;
    } | undefined;
}
/**
 * `codegraph files` 参数（P2）。只读：列索引里的文件结构。
 * `--json` 走结构化输出，卡片按行渲染；`--filter` / `--pattern` / `--max-depth`
 * 都是 CLI 自带的旋钮，透传即可（不替用户做取舍）。
 */
export declare function filesArgs(cwd: string, options?: {
    filter?: string;
    pattern?: string;
    maxDepth?: number;
}): string[];
/**
 * `codegraph context` 参数（P2）：为一个任务话题组装上下文（相关符号 + 关系 + 代码块）。
 * 与 `explore` 的区别是它面向「一个任务」而不是「一个区域」。
 */
export declare function contextArgs(cwd: string, task: string, options?: {
    maxNodes?: number;
}): string[];
/**
 * `codegraph explore` 参数（P2）：旗舰子命令，与 MCP 的 `codegraph_explore` 同输出。
 * 卡片补它是因为**模型**那条路走 MCP、而人在卡片上此前够不着同一个能力。
 */
export declare function exploreArgs(cwd: string, query: string, options?: {
    maxFiles?: number;
}): string[];
export declare function createProjectRoutes(deps: ProjectRoutesDeps): Array<{
    kind: 'exact';
    path: string;
    handler: ProjectRoutesHandler;
}>;
