/**
 * 孤儿 MCP 清理的判定（纯函数，可单测）。
 *
 * CodeGraph 的索引 daemon 是 `serve --mcp --path <root>`（detached 启动，父进程为 1 是
 * 设计，不是孤儿）；它自带客户端计数和空闲超时，不能按父进程存活判孤儿。这里只把
 * 「没有 --path 的 stdio 代理」交给父进程判据，避免测试或第二个宿主启动时误杀活 daemon。
 */
export function isCodegraphDaemonCommand(commandLine: string): boolean {
  return /(?:^|\s)--path(?:\s|=)/.test(commandLine)
}

export function shouldKillOrphanMcp(
  proc: { pid: number; ppid: number; commandLine: string },
  selfPid: number,
  isAlive: (pid: number) => boolean,
): boolean {
  if (proc.pid <= 0 || proc.pid === selfPid) return false
  if (isCodegraphDaemonCommand(proc.commandLine)) return false
  return !isAlive(proc.ppid)
}
