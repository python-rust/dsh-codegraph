/** 一个项目「写给模型看」的事实快照。字段全部来自本地目录与 codegraph status。 */
export interface ProjectFacts {
    path: string;
    name: string;
    /** 顶层目录名 + 该目录里探测到的构建文件（判断子系统技术栈）。 */
    topDirs: Array<{
        name: string;
        manifests: string[];
    }>;
    /** 顶层散落文件数（不算子目录里的）——用来识别「杂物间」。 */
    looseFiles: number;
    /** 顶层探测到的构建文件。 */
    manifests: string[];
    /** README 首段（已截断）。 */
    readme: string;
}
/**
 * 读项目的「外形事实」：顶层目录、构建文件、README 首段。
 *
 * 刻意**不递归**：只 stat 顶层条目（一个项目通常几十个），成本固定在毫秒级。
 * 递归扫会在大仓库上变成一次遍历几万文件，而这个描述是后台任务，不该占 IO。
 */
export declare function readProjectFacts(projectPath: string, name: string): ProjectFacts;
/**
 * 组装「让模型写一句项目描述」的提示词。
 *
 * 输出要求写死在 system 里而不是 user：模型对 system 的服从度更高，而这条约束
 * （一句话、≤60 字、不编造业务）是唯一影响可用性的东西。
 */
export declare function buildSummaryMessages(facts: ProjectFacts, status: {
    fileCount?: unknown;
    nodeCount?: unknown;
    edgeCount?: unknown;
    languages?: unknown;
}): {
    system: string;
    user: string;
};
