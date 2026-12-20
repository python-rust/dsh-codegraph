import { configDefaults, defineConfig } from 'vitest/config'

/**
 * Windows 腿降并发：cli-route.test.ts 会真起子进程，2 核 runner 上并发过高会
 * 让 spawn 自身失败（见仓库历史记录）。CD 的 Windows 腿会先把该文件单独跑一遍，
 * 再用 DSH_SKIP_CLI_ROUTE=1 跑常规那一轮把它排掉。
 */
export function workerCap({ ci, platform }: { ci: string | undefined; platform: NodeJS.Platform }) {
  const inCi = ci !== undefined && ci !== ''
  return inCi && platform === 'win32' ? { maxWorkers: 2 } : {}
}

export function laneExclude({ skipCliRoute }: { skipCliRoute: string | undefined }) {
  return skipCliRoute === '1'
    ? [...configDefaults.exclude, '**/test/cli-route.test.ts']
    : undefined
}

const exclude = laneExclude({ skipCliRoute: process.env.DSH_SKIP_CLI_ROUTE })

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    globals: false,
    testTimeout: 20_000,
    hookTimeout: 60_000,
    ...workerCap({ ci: process.env.CI, platform: process.platform }),
    ...(exclude === undefined ? {} : { exclude }),
  },
})
