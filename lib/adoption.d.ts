/** 一次 tool/call 的归类结果：codegraph / 文件探索 / 其它（不计入分母）。 */
export type ToolCallBucket = 'codegraph' | 'file' | 'other';
/**
 * 纯函数：把一次工具调用归类。
 *
 * 判定顺序（每一步都有理由）：
 *   1. codegraph 优先——万一某个自定义工具名两头都沾，宁可记成 codegraph
 *      （少算分母＝对既有实现更保守）；
 *   2. 媒体 / web 类直接判 other，不参与分母；
 *   3. 其余按文件探索模式匹配。
 */
export declare function bucketToolCall(name: unknown): ToolCallBucket;
/** 一个项目的采纳率计数：codegraph 调用数 / 文件探索调用数。 */
export interface AdoptionCounts {
    codegraph: number;
    /** 宽口径分母：所有文件探索类调用（含 `read`）。 */
    file: number;
    /**
     * 窄口径分母：**发现类**调用（grep / glob / search / find / list）。
     *
     * 为什么要单独记：`read` 在真实历史里占绝对的多数（实测 1956 次 vs grep 100 次），
     * 而它多半是「打开我已经知道要改的那个文件」——codegraph 替代的是**找东西**，
     * 不是读一个已知路径。把 read 算进分母等于要求它替代一个它本就不该替代的场景，
     * 采纳率会被永久压到个位数（实测宽口径 2.2% vs 窄口径 28.8%）。
     */
    discovery: number;
    /** 其它工具调用（不计入采纳率，但能说明「这个会话到底在干什么」）。 */
    other: number;
}
/** 按项目（会话 cwd 解析出的索引根）聚合的表。 */
export type AdoptionTable = Map<string, AdoptionCounts>;
export declare const emptyCounts: () => AdoptionCounts;
/**
 * 纯函数：把一次工具调用折进表里，返回新的计数（不修改入参）。
 *
 * 为什么按键为「项目根」而不是会话 id：采纳率要回答的是「**这个仓库**里模型用不用
 * codegraph」，而同一个仓库可以有很多会话（换会话、开子 agent、重启宿主）。按会话
 * 分会把数据打散成一堆都不到 10 次的小样本，没有统计意义。项目根的解析口径与
 * 注入门禁、项目列表与采纳率完全一致（`resolveIndexedRoot` 命中祖先索引），所以
 * 「仪表说这个项目已索引」与「提示词确实注入了」永远同步。
 */
export declare function foldToolCall(table: AdoptionTable, name: unknown, projectKey: string): AdoptionTable;
/** 一个项目的采纳率摘要（给卡片与 `/metrics` 用）。 */
export interface AdoptionSummary {
    /** 项目键（已索引仓库根；拿不到索引时是会话 cwd）。 */
    project: string;
    /** 该项目是否真是有效索引——决定这个项目的数字有没有意义。 */
    indexed: boolean;
    codegraph: number;
    file: number;
    discovery: number;
    other: number;
    /** 宽口径分母（codegraph + 所有文件探索调用）。 */
    exploratory: number;
    /** 窄口径分母（codegraph + 发现类调用）——**这个才是该看的数**。 */
    discoveryTotal: number;
    /**
     * 宽口径采纳率：codegraph / exploratory。分母为 0 时 undefined，**不是 0**
     * （「一次都没探索」与「探索了但全用 grep」是两回事）。
     *
     * 注意它通常很低（实测 2.2%），因为 `read` 占了分母的绝大多数——**不要**用它
     * 下结论，用 `discoveryRate`。
     */
    rate?: number;
    /** 窄口径采纳率：codegraph / discoveryTotal。实测 28.8%，这才是有效指标。 */
    discoveryRate?: number;
}
export declare function summarizeAdoption(project: string, counts: AdoptionCounts, indexed: boolean): AdoptionSummary;
/**
 * 把采纳率拍成一句人话（诊断包用）。
 *
 * CG55：注释此前写的是「卡片与诊断包共用，避免两处文案漂移」——**不成立**：卡片在
 * 浏览器半体，import 不到宿主半体的函数，它用的是 `client-src/pure.js` 的 `adoptionText`
 * （另一份实现）。两份各自有测试，措辞已经开始分叉（空态那句就不一样）。这里是宿主侧
 * 那份，改文案时请同时看 pure.js 的 adoptionText——`test/adoption.test.ts` 里有一条
 * 用例拿同一个 summary 比对两边的**百分比**，数字口径漂了会红，但文案措辞仍需人工同步。
 */
export declare function describeAdoption(summary: AdoptionSummary): string;
/** 订阅 `session/event` 时要读的最小会话形状（只用到 cwd）。 */
export interface SessionLike {
    header?: {
        cwd?: unknown;
    };
}
/** `/metrics` 访问口：路由只读快照。 */
export interface MetricsAccess {
    snapshot(): {
        projects: Record<string, AdoptionCounts>;
        summaries: AdoptionSummary[];
        /**
         * 按「是否有效索引」分组的合计（实测结论：必须分组——未索引项目里模型本来
         * 就不该用它，混进来会把整体采纳率拉低且毫无意义。见 docs/adoption-audit.md）。
         */
        grouped: {
            indexed: AdoptionSummary;
            unindexed: AdoptionSummary;
        };
        since: number;
    };
}
/**
 * 创建采纳率收集器：订阅会话事件、按键归并。
 *
 * 三个刻意的设计取舍：
 *
 *  1. **只在内存里，不落盘**。这是「宿主本次运行」的行为观测，不是审计日志；
 *     落盘会带来隐私问题（工具名 + 项目路径），而它的用途只是回答「现在要不要调
 *     提示词」。宿主重启即归零是可接受的，`since` 会如实告诉卡片起点。
 *  2. **不订阅 `tool/result`**。只数调用次数，不关心成败——采纳率问的是「模型想不
 *     想用」，失败了也是想用（那是另一个问题，由诊断包回答）。
 *  3. **项目键 = 索引根**（`resolveIndexedRoot`），拿不到索引时才退回会话 cwd。
 *     与注入门禁同一口径，所以「仪表说这个项目已索引」与「提示词确实
 *     注入了」不会打架。
 *
 * 事件载荷的读取全部做了防御（`event?.type !== 'tool/call'` 直接 return，`name`
 * 交给 `bucketToolCall` 判空）：`session/event` 是宿主公开契约，但事件表的字段在
 * 版本间有过增补，读数时不该假设形状。
 */
export declare function createMetricsCollector(): {
    access: MetricsAccess;
    attach(ctx: {
        on(name: string, listener: (...args: unknown[]) => unknown): unknown;
    }): void;
};
