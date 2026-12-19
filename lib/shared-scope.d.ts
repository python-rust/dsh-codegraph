import type { AgentMounter, AgentMounterDeps } from './scope.js';
/** 宿主 tools 服务给出的定义（只用到 name，其余原样转发给 register）。 */
export interface ToolDefinitionLike {
    name: string;
    execute?: (args: unknown, exec: unknown) => unknown;
    [key: string]: unknown;
}
export interface ToolRegistryLike {
    getAll(scope?: unknown): ToolDefinitionLike[];
}
/** 宿主 systemPrompt 服务里本模块用到的部分（共享说明的读取与注入）。 */
export interface SystemPromptLike {
    assemble?: (context?: {
        scope?: unknown;
    }) => Promise<{
        sections?: {
            name?: unknown;
            text?: unknown;
        }[];
    }>;
    section?: (section: Record<string, unknown>) => unknown;
    getSectionOrder?: (name: string) => number;
}
/** `@deepseek-ai/dsh-scope` 的 createScope 返回值里本模块使用的部分。 */
export interface ScopeHandleLike {
    ctx: unknown;
    dispose?: () => unknown;
    rawDispose?: () => unknown;
}
export interface ScopeModuleLike {
    createScope?: (ctx: unknown, key: unknown) => ScopeHandleLike;
}
export interface WorkspaceMounterDeps extends AgentMounterDeps {
    /** 插件自己的 Cordis context：createScope 的上级，也是连接生命周期的所有者。 */
    hostContext: unknown;
    /** 动态载入 `@deepseek-ai/dsh-scope`；宿主没有时返回 undefined。 */
    loadScope: () => Promise<unknown | undefined>;
    /** 当前宿主 tools 服务（闭包读，服务可能晚于插件 apply 才可用）。 */
    getTools: () => ToolRegistryLike | undefined;
}
/**
 * 创建按工作区共享的挂载器。
 */
export declare function createWorkspaceMounter(deps: WorkspaceMounterDeps): AgentMounter;
/**
 * 把 per-agent 与 per-workspace 两个挂载器合成对外唯一的 `AgentMounter`。
 *
 * 一次只会有一种 scoped 模式生效；同一个 agent 换模式时先停掉旧模式的挂载。
 * managed 模式保持旧行为：交给 per-agent 挂载器生成「当前模式是 managed」的未挂载记录。
 */
export declare function combineMounters(perAgent: AgentMounter, perWorkspace: AgentMounter): AgentMounter;
