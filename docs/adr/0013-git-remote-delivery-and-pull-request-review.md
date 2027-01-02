# ADR 0013 · Git 远端交付、PR 审查检查与关联线程

- **Status**: Revised
- **Scope**: `core/runtime/src/git/`、`core/runtime/src/git_delivery/`、`core/runtime/src/pull_requests/`
- **Context**: 远端交付须严守「零自管凭据、复用本机 Git/SSH 与 `gh` CLI」，覆盖受控推送、防重开 PR、CI 聚合与双向线程关联。

## Decision & Invariants

- **纯本地远端状态与推送解析**：`GitStatusSummary` 经 `git status --porcelain=v2 --branch -z` + 本地 refs/config 计算 `upstreamBranch`/`aheadCount`/`behindCount`/`defaultBranch`（优先 `refs/remotes/<primary>/HEAD`，回退 `main`/`master`）与 `remotes`，零网络阻塞；无上游时相对 `branch.<name>.pamu-merge-base` 或默认分支估算。`git_preview_push` 目标远端优先级：`branch.<name>.pushRemote` > `remote.pushDefault` > `branch.<name>.remote` > `origin` > 首远端；区分 `--set-upstream` 与追踪推送，保留非默认/非基准的异名上游分支映射并防误推默认或基准上游，返回脱敏 URL、默认分支警示与待推摘要。SSH 远端未知主机别名经短超时 `ssh -G`（`1 s` 超时、有界 LRU `64` 条缓存）解析真实主机名并支持回退折叠；浏览器 Compare URL 的路径分支段按 `/` 分段编码（保留路径分隔符，查询参数保持完整编码）。
- **受控远端同步与推送**：用户主动触发的 `git_push_branch`、`git_fetch`、`git_pull` 统一走异步远端交付原语——保留本机交互式 Git/SSH 凭据环境与 UTF-8 Hook 字符集（仅设 `LANGUAGE=C` + `LC_MESSAGES=C` 并移除 `LC_ALL`）、登记退出与 Worktree 拆除屏障（ADR 0017）、支持 `operation_id` 协同取消与进程树回收、脱敏 `user:pass@` 后映射结构化错误码。`fetch` 无锁执行；`pull` 先校验无进行中 Git 操作与非分离 HEAD，再分两阶段执行（无锁可取消 `fetch --prune` → 短持 `git_dir` 锁按 `GitPullStrategy: ff_only | merge | rebase` 整合本地并输出结构化 `diverged` / `conflict` 状态），前端在 `diverged` 时提供 Merge / Rebase 策略选择直连既有后端策略并同步冲突状态与冲突交接。推送用显式 `refs/heads/<expected>:refs/heads/<target>` 防切分支竞态；禁 `--force` 与 `--force-with-lease`；默认分支推送须二次确认；推送弹窗支持在途后台化不锁死界面。
- **`PullRequestProvider` 与 `gh` CLI**：1.0 实现 `GitHubCliProvider`（`GH_PROMPT_DISABLED=1`，零自存 token）；显式分离 `push_remote` 与 `pr_target_remote`（支持 Fork 跨仓 `<head_owner>:<head_branch>` 创建与弹窗选择目标远端）；同仓与跨仓查询均始终填充目标 `head_owner` 与跨仓标志并在 `gh` 拉取字段与内存缓存键中纳入 `isCrossRepository`，彻底杜绝外部 Fork 同名分支 PR 劫持本地同仓分支关联；拉取请求弹窗跳转推送时保留草稿，并在分支未推送或领先远端（`aheadCount > 0`）时均支持一键「推送并创建 PR」（区别于顺延 1.1 的一键 Commit→Push→PR）；非 GitHub 诚实返回 `unsupported_host` + 受控浏览器 Compare URL（GitLab `glab` 顺延 1.1）。创建前先查同分支开放 PR（命中返回 `opened_existing`）；默认 Base 优先 `pamu-merge-base` 再默认分支，拦截 `head == base`。CI 合并 `CheckRun` 与 `StatusContext`，按 `(workflowName, name)` 去重留最新，归为 `passing | failing | pending | none` 并按「需关注 → 进行中 → 已完成」分组。
- **缓存、时间与存储**：内存缓存用 `lru`（键含 `(host, repository_key, head_owner, is_cross_repository, branch)`；常规远端与网络失败按 `60 s`–`15 m` 指数退避，本机平台 CLI 未登录 `GhUnauthenticated` 与未安装 `GhNotInstalled` 改用固定 `10 s` 短 TTL `PR_CLI_UNAVAILABLE_TTL_MS` 且不进入指数退避，推送/建 PR/手刷按 `(host, repository_key, branch)` 全量失效），时间与历法用 `jiff`。`thread_pull_requests` 存 `created`/`discovered`/`linked`（无冗余 `workspace_id`；`state` 含 `open | draft | merged | closed`）。
- **无状态 AI 提交说明与 PR 草稿生成**：`core/runtime/src/text_generation/`（`TextGenerationService`）按 `request_id` 登记 `CancellationToken` 与 `MAX_CONCURRENT_TEXT_GENERATIONS = 4` 并发槽，采集排除锁文件噪音的有界 `--stat` / diff / commit log / 仓库 PR 模板上下文，调用已配置实例的 `ProviderAdapter::generate_text` 返回结构化提交说明或 PR 标题/正文；生成期间文本框保持可编辑且用户任意编辑立即取消在途生成，关闭弹窗或点击取消立即中止进程树，失败绝不覆盖用户已有草稿。
- **显形上界**：待推预览 `50` 条（`commitsTruncated: true`）；push 超时 `300 s` / `fetch` 与 `pull` 远端同步超时 `120 s` / 单流 `2 MiB`；`ssh -G` 别名解析超时 `1 s` / 缓存 `64` 条；`gh` 全局并发 `4` / 超时 `30 s`；PR 缓存 `128` 条 / 成功 TTL `60 s` / `GhUnauthenticated` 与 `GhNotInstalled` 固定短 TTL `10 s`；在途推送、远端同步与建 PR 均计入 `RuntimeExitSummary.active_git_deliveries`。

## Rejected & Trade-offs

- **Rejected**: 内置强推；自管 OAuth/PAT 凭据；常驻全仓库轮询；单线程 `16` 条 PR 硬淘汰。
- **Trade-off**: GitHub PR 依赖本机安装并登录 `gh`；强推/rebase/合并/行内评审交由终端或浏览器。
