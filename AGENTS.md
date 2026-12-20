# AGENTS.md

本仓库是 `@hyzyn/dsh-codegraph` 的独立单包仓库，从 `dsh-plugin-kit` monorepo 的
`packages/codegraph` 抽取而来，原该目录的 git 历史保留在提交历史中。文档正文与规则见：

| 想知道 | 读 |
|---|---|
| 插件功能、安装、配置、开发与真机脚本 | [README.md](README.md) · [README.en.md](README.en.md) |
| 缺陷编号与修复意图（CG01–CG73） | [DEFECTS.md](DEFECTS.md) |
| 路线图、逐档宿主实测证据 | [ROADMAP.md](ROADMAP.md) |
| 代码分层、测试与提交流程 | 本文件下方「开发约定」 |

## 环境与命令

需要 Node ≥ 22.19 与 pnpm 10（`.npmrc` 开了 `engine-strict`）。

```sh
pnpm install
pnpm typecheck          # tsc --noEmit + 客户端半体静态检查（scripts/client-lint.mjs）
pnpm build              # 编译 src/ → lib/，并构建 client-src/ → client.js
pnpm test               # vitest run（test/**/*.test.ts）
```

## 开发约定

- `lib/` 与 `client.js` 是入库的构建产物：改 `src/` 或 `client-src/` 后必须运行 `pnpm build` 并把产物一起提交。
- 改动后至少通过 `pnpm typecheck && pnpm build && pnpm test`；CI 会检查 build 后工作区无产物差异。
- 真机脚本（`pnpm agent-scope-smoke` / `agent-integration-smoke` / `per-workspace-smoke` /
  `indexforce-smoke` / `host-contract-smoke` / `client-ui-smoke` / `cg69-real-cordis-smoke`）需要本机安装
  DSH 与 codegraph CLI，并会写隔离的临时 DSH home；不要在真实 `~/.dsh` 上直接跑。
- 版本兼容范围调整涉及 `package.json` 的 `peerDependencies`、`dsh.engines.dsh` 与 README 兼容性一节，需同步修改。
- 删除/改名文件、改公开接口或发布行为、执行 `git commit` / `git push` 前先与维护者确认。
- 历史文档（README「续作上下文」、DEFECTS、ROADMAP）中仍可能提到原 monorepo 的脚本或路径；
  当前仓库实际提供的脚本以 `scripts/` 目录为准，仓库级守卫只保留与本插件相关的部分。
