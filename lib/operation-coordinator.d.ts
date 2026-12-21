export type OperationBridgeState = 'stopped' | 'starting' | 'ready' | 'restarting' | 'stopping' | 'failed';
/** bridge 结构只需 status() 与 runMaintenance()；其余字段按需可选。 */
export interface OperationBridgeStatus {
    state: OperationBridgeState;
    /** failed 时仍有连接或旧上游关闭未确认：不得绕过维护窗口直接执行写操作。 */
    maintenanceBlocked?: boolean;
    /** 写成功但上游恢复/重连失败时的原因；由调用方映射为 bridgeWarning 等提示。 */
    recoveryError?: string;
    error?: string;
}
export interface OperationBridge {
    status(): OperationBridgeStatus;
    runMaintenance<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}
export interface OperationCoordinatorOptions {
    bridge: OperationBridge;
    /** 启动前与取得维护窗口后各调用一次；抛错则本次操作中止且不执行 work。 */
    assertAllowed?: (path: string) => void;
    /** bridge.status().recoveryError 变化时的通知（同一消息不重复触发）。 */
    onRecoveryFailure?: (message: string) => void;
}
export interface OperationCoordinator {
    /** 串行执行一次写/维护操作，返回 work 的原值（含写成功但重连失败的情况）。 */
    run<T>(path: string, work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T>;
    /** 取消排队/运行中的、属于该路径的操作。 */
    cancelWithin(path: string): void;
    /** 取消所有排队/运行中的操作（实例保持可用）。 */
    cancelAll(): void;
    /** 取消全部并等待运行中的操作 settle；之后拒绝新的 run。 */
    dispose(): Promise<void>;
}
export declare function createOperationCoordinator(options: OperationCoordinatorOptions): OperationCoordinator;
