import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'

/*
 * 真机脚本的**安全守卫**（L1）：
 * 它们不许污染用户真实的 ~/.dsh。
 *
 * 实测过的 bug（CG45）：verify 脚本起被测宿主时继承真实 DSH_HOME，而插件会按
 * dshHome() 把 codegraph 托管行写进 $DSH_HOME/cordis.patch.yml——指向的却是脚本的
 * **临时项目目录**。脚本结束即 rmSync 那个目录，于是用户真实配置里留下一行指向不存在
 * 路径的托管行。这不是「可能」，是实测：去掉隔离后跑一次，~/.dsh/cordis.patch.yml
 * 从 427B 变 447B、cwd 被写成 /var/folders/.../cg-host-contract-xxx/project。
 *
 * 为什么用「读源码断言」而不是跑脚本：跑真机脚本要装 DSH、起宿主、写工作区外路径，
 * 进不了 CI；而「传隔离 DSH_HOME、断言真实文件未变」是纯静态的，源码里看得见。
 * 真正的执行验证由脚本自身的收尾断言完成（它跑起来时会自证）。
 *
 * 隔离引导（临时目录 / 隔离 home / profile 播种 / 补丁比对 / 运行时同源解析）只有
 * 一份，住在 [`scripts/lib/live-harness.mjs`](../scripts/lib/live-harness.mjs)；
 * harness 自身的性质由这里钉住。
 *
 * 阶段 4（2026-12-21）：旧 managed / per-agent / per-workspace 模式与旧契约的真机脚本全部删除
 * （agent-scope / agent-integration / per-workspace / cg69-real-cordis / check-per-agent /
 * host-contract / client-ui）；用户决定跳过真实宿主 bridge smoke，也不新增 bridge 真机脚本。
 * 唯一保留的真机脚本是 `scripts/verify-codegraph-indexforce.mjs`，守卫集中在它和共享 harness 上。
 */
const HARNESS_URL = new URL('../scripts/lib/live-harness.mjs', import.meta.url)
const HARNESS = readFileSync(HARNESS_URL, 'utf8')
/** 读一个真机脚本的源码。 */
const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')
const PKG = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

describe('CG45：indexforce 真机脚本走 harness 的隔离 env，并自证真实配置未变', () => {
  const scriptSrc = src('../scripts/verify-codegraph-indexforce.mjs')

  it('守卫目标真实存在（脚本与共享 harness 不要静默落空）', () => {
    expect(existsSync(new URL('../scripts/verify-codegraph-indexforce.mjs', import.meta.url))).toBe(true)
    expect(HARNESS.length).toBeGreaterThan(0)
  })

  it('spawn 被测宿主时经 harness 显式传入隔离的 DSH_HOME', () => {
    // spawn 的 env 必须覆盖 DSH_HOME（否则继承真实值 → 写真实补丁）；
    // 覆盖逻辑本身在 harness 的 hostEnv 里，所以两处都要钉
    expect(scriptSrc, 'spawn 未走 harness.hostEnv()').toMatch(/env:\s*harness\.hostEnv\(/)
    expect(HARNESS, 'harness.hostEnv 必须显式覆盖 DSH_HOME').toMatch(/DSH_HOME:\s*isolatedHome/)
  })

  it('把被测 profile 拷进隔离目录（而不是让 DSH 写真实 profiles）', () => {
    // 为什么是拷贝而不是软链：软链下 DSH 仍会往 ~/.dsh/profiles/<p>/cordis.yml 写，
    // 实测在只读沙箱里直接 EPERM；整份拷贝几十 KB，既彻底又不受权限影响。
    expect(scriptSrc).toContain('harness.syncProfile()')
    expect(scriptSrc, '临时目录前缀必须保持本脚本原有的那个').toContain("prefix: 'cg-force-'")
    // 目标先 rm 再拷：往已存在的目标上拷会让残留符号链接指回源树、cpSync 直接崩（CG48）
    expect(HARNESS, '拷 profile 前应先清空目标（CG48）').toMatch(/rmSync\(profileDir[\s\S]*?cpSync\(join\(home, 'profiles', profile\)/)
  })

  it('收尾断言真实补丁逐字节未变（把承诺变成检查）', () => {
    expect(scriptSrc).toMatch(/verifyRealPatchUnchanged\(harness\.patch\)/)
    expect(scriptSrc, '缺少「未改动」自证').toMatch(/未被改动|逐字节/)
    expect(HARNESS, 'harness 必须真的比对前后').toMatch(/unchanged:\s*after === snapshot\.before/)
    expect(scriptSrc, '缺少临时目录清理').toContain('harness.cleanup()')
  })

  it('从 dsh-mcp-client 所在层解析其余运行时包（保证只加载一份 dsh-scope）', () => {
    // kScope 是模块内局部 Symbol：第二份 dsh-scope 副本会让 scopeOf() 全返回
    // undefined，隔离静默失效。这条断言守住「同源解析」这个前提。
    expect(HARNESS, 'harness 应实现同源解析').toContain('mcpClientPath')
    expect(HARNESS, '应基于 mcp-client 的路径上溯解析').toMatch(/runtimeScopeDir/)
  })
})

describe('阶段 4 收口：旧模式/旧契约真机脚本已删除，package.json 不再接线', () => {
  const REMOVED_FILES = [
    'verify-codegraph-agent-scope.mjs',
    'verify-codegraph-agent-integration.mjs',
    'verify-codegraph-per-workspace.mjs',
    'verify-cg69-real-cordis.mjs',
    'check-codegraph-per-agent.mjs',
    'verify-codegraph-host-contract.mjs',
    'verify-codegraph-client-ui.mjs',
  ]
  const REMOVED_SCRIPTS = [
    'agent-scope-smoke',
    'agent-integration-smoke',
    'per-workspace-smoke',
    'cg69-real-cordis-smoke',
    'host-contract-smoke',
    'client-ui-smoke',
  ]

  it('旧真机脚本文件不存在', () => {
    for (const file of REMOVED_FILES) {
      expect(existsSync(new URL(`../scripts/${file}`, import.meta.url)), `${file} 应在阶段 4 删除`).toBe(false)
    }
  })

  it('scripts 不再包含旧 smoke，只保留 indexforce-smoke', () => {
    for (const name of REMOVED_SCRIPTS) {
      expect(PKG.scripts?.[name], `${name} 应从 package.json scripts 删除`).toBeUndefined()
    }
    expect(PKG.scripts?.['indexforce-smoke']).toBe('node scripts/verify-codegraph-indexforce.mjs')
    expect(existsSync(new URL('../scripts/verify-codegraph-indexforce.mjs', import.meta.url))).toBe(true)
  })
})
