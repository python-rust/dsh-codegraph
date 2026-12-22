/** 登记表里的一项（给卡片用）。 */
export interface ProjectEntry {
    /** 索引所在的仓库根（不是会话 cwd——monorepo 子目录会归到根）。 */
    path: string;
    /** 目录名（`basename(path)`）：项目汇总左栏把它当显示名，省掉前端再切一次。 */
    name: string;
    /** 已索引 / 未索引（后者也列，但标出来，因为「一键切换」对它是无效操作）。 */
    indexed: boolean;
    /** 距上次使用的毫秒数；已索引的项目在前，两组内分别按最近使用排序。 */
    seenAgoMs: number;
    /**
     * 目录当前不存在（被删除、移动，或外接盘/网络盘暂时不可用）。
     *
     * 列表接口**不**因此报错——缺失只是列表项的一个属性：前端据此把它从主列表隐藏、
     * 不用它自动选中、也不为它发 `/status`；记录仍留在可见性面板里，等目录回来或用户移除。
     */
    missing: boolean;
    /** 最近一次是**怎么**被看到的（排障用，也解释它为何在列表里）。 */
    via: string;
    /**
     * 用户手动隐藏（PS1 列表项级开关）。
     *
     * 隐藏只影响**左栏是否列出**：注册记录、`seenAgoMs`、索引本身都不动——所以它是可逆的，
     * 在全局设置里能勾回来。不要把它实现成「从注册表删掉」：那样用户没有恢复入口，
     * 只能去删 `codegraph-projects.json`。
     */
    hidden: boolean;
    /** AI 写的「这个项目在做什么」；没有时前端退回规则句。 */
    summary?: ProjectSummary;
    /**
     * 用户自定义的项目名（维护页可改）。空 = 用目录名。
     *
     * 只影响**显示**：注册表的键始终是路径，所以改名不会让项目「换一个」，
     * 也不会影响索引、挂载与会话匹配。
     */
    displayName?: string;
}
/** AI 生成的项目描述（一句话）。 */
export interface ProjectSummary {
    /** 一句话，中文，≤ 60 字。 */
    text: string;
    /** 生成时刻（毫秒）。 */
    at: number;
    /** 生成用的模型，`provider/model` 形式（界面显示「由 X 生成」）；手改时为 `manual`。 */
    model: string;
    /**
     * 生成时依据的材料摘要（文件数 / 上次索引时间）——用来判断「这份描述是否已经过时」，
     * 也是排障时「它当时看到了什么」的唯一线索。
     */
    basis: {
        fileCount: number;
        lastIndexed: string;
    };
    /**
     * 来源：`ai` = 自动校准；`manual` = 用户手改。
     *
     * `manual` 会被自动校准**跳过**——否则用户刚写的那句话会在下一次后台生成时被覆盖掉，
     * 看起来就像「改了又变回去」。
     */
    source: 'ai' | 'manual';
}
export interface ProjectRegistryOptions {
    /** 判断路径是否属于系统临时目录；默认用 {@link isEphemeralPath}（测试可注入）。 */
    isEphemeral?: (path: string) => boolean;
}
export declare function createProjectRegistry(storePath?: string | undefined, options?: ProjectRegistryOptions): {
    /** 记一笔「这个目录被看到过」。非字符串 / 空串忽略。 */
    note(path: unknown, via: string, onlyIfNew?: boolean): void;
    /** 列出候选并刷新索引根及索引状态。 */
    list(): ProjectEntry[];
    /**
     * 从名单移除一条记录；返回是否命中。路径会记入 removed，自动来源（工作区 / 活跃会话 /
     * GUI 当前项目）不会把它带回来；显式使用（MCP 调用、status 查询、重新设为当前项目）可恢复。
     */
    remove(path: unknown): boolean;
    /** 把挂起的写入立刻落盘（插件卸载 / 宿主退出前调用）。 */
    flush(): void;
    /**
     * 设置某项的可见性；返回是否命中。
     *
     * 未登记的路径返回 false 且**不凭空造条目**——隐藏一个从没见过的目录没有意义，
     * 而静默插入一条会让用户下次在列表里看到一个来路不明的名字。
     */
    setHidden(path: unknown, hidden: boolean): boolean;
    /** 写入/更新一条 AI 描述；`undefined` 表示清空。返回是否命中。 */
    setSummary(path: unknown, summary: ProjectSummary | undefined): boolean;
    /** 设置自定义项目名；`undefined` = 恢复目录名。返回是否命中。 */
    setDisplayName(path: unknown, displayName: string | undefined): boolean;
};
