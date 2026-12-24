# ADR 0013 · Git 远端交付、PR 审查检查与关联线程

- **Status**: Revised
- **Scope**: `core/runtime/src/git/`、`core/runtime/src/git_delivery/`、`core/runtime/src/pull_requests/`
- **Context**: 远端交付须严守「零自管凭据、复用本机 Git/SSH 与 `gh` CLI」，覆盖受控推送、防重开 PR、CI 聚合与双向线程关联。

## Decision & Invariants

- **纯本地远端状态与推送解析**：`GitStatusSummary` 经 `git status --porcelain=v2 --branch -z` + 本地 refs/config 计算 `upstreamBranch`/`aheadCount`/`behindCount`/`defaultBranch`（优先 `refs/remotes/<primary>/HEAD`，回退 `main`/`master`）与 `remotes`，零网络阻塞；无上游时相对 `branch.<name>.pamu-merge-base` 或默认分支估算。`git_preview_push` 目标远端优先级：`branch.<name>.pushRemote` > `remote.pushDefault` > `branch.<name>.remote` > `origin` > 首远端；区分 `--set-upstream` 与追踪推送，返回脱敏 URL、默认分支警示与待推摘要。
- **受控推送**：`git_push_branch` 清洗仓库选择 env 并设 `LANGUAGE=C`；执行前取写租约并登记退出屏障（ADR 0017）；显式 `refs/heads/<expected>:refs/heads/<target>` 防切分支竞态；禁 `--force` 与 `--force-with-lease`；默认分支推送须二次确认；支持 `git_cancel_push` 回收进程树。输出剔除 URL `user:pass@` 后映射 `GitPushFailureKind`。
- **`PullRequestProvider` 与 `gh` CLI**：1.0 实现 `GitHubCliProvider`（`GH_PROMPT_DISABLED=1`，零自存 token）；非 GitHub 诚实返回 `unsupported_host` + 受控浏览器 Compare URL（GitLab `glab` 与一键 Commit→Push→PR 顺延 1.1）。创建前先查同分支开放 PR（命中返回 `opened_existing`）；默认 Base 优先 `pamu-merge-base` 再默认分支，拦截 `head == base`。CI 合并 `CheckRun` 与 `StatusContext`，按 `(workflowName, name)` 去重留最新，归为 `passing | failing | pending | none` 并按「需关注 → 进行中 → 已完成」分组。
- **缓存、时间与存储**：内存缓存用 `lru`（失败 `60 s`–`15 m` 指数退避，推送/建 PR/手刷即失效），时间与历法用 `jiff`。`thread_pull_requests` 存 `created`/`discovered`/`linked`（无冗余 `workspace_id`；`state` 含 `open | draft | merged | closed`）。
- **显形上界**：待推预览 `50` 条（`commitsTruncated: true`）；push 超时 `300 s` / 单流 `2 MiB`；`gh` 全局并发 `4` / 超时 `30 s`；PR 缓存 `128` 条 / TTL `60 s`；在途交付计入 `RuntimeExitSummary.active_git_deliveries`。

## Rejected & Trade-offs

- **Rejected**: 内置强推；自管 OAuth/PAT 凭据；常驻全仓库轮询；单线程 `16` 条 PR 硬淘汰。
- **Trade-off**: GitHub PR 依赖本机安装并登录 `gh`；强推/rebase/合并/行内评审交由终端或浏览器。
