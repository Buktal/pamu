# Git 远端交付、PR 审查检查与关联线程

状态：已修订

## 背景

在本地 Git 闭环之上，Pamu 需提供受控推送核对、拉取请求创建与防重复、审查结论与分组 CI 检查聚合，以及 PR 与线程双向定位，同时严守「零自管远端凭据、复用用户原生 Git/SSH 与 `gh` CLI 登录态」。

## 决策

- **纯本地远端状态与推送解析**：`GitStatusSummary` 经 `git status --porcelain=v2 --branch -z` 与本地 refs/config 解析 `upstreamBranch`、`aheadCount`、`behindCount`、`defaultBranch`（优先 `refs/remotes/<primary>/HEAD`，回退 `main`/`master`）与 `remotes`，零网络阻塞；无上游时相对 `branch.<name>.pamu-merge-base` 或默认分支估算 `aheadCount`。`git_preview_push` 按 `branch.<name>.pushRemote` → `remote.pushDefault` → `branch.<name>.remote` → `origin` → 首远端解析目标远端，区分首次发布（`--set-upstream`）与追踪推送，防止误推至默认分支别名上游，返回脱敏推送 URL、默认分支警示与待推提交摘要。
- **受控推送与脱敏分类**：`git_push_branch` 清洗本地仓库选择环境变量并设 `LANGUAGE=C`；执行前须取执行根目录写租约并登记退出屏障（ADR 0017）；显式使用 `refs/heads/<expectedBranch>:refs/heads/<targetBranch>` 防止分支切换竞态，严禁 `--force` / `--force-with-lease`；默认分支推送须二次确认；支持 `git_cancel_push` 并回收进程树。所有输出与诊断先剔除 URL 内嵌 `user:pass@` 凭据，再映射稳定 `GitPushFailureKind`。
- **`PullRequestProvider` 与 `gh` CLI 集成**：1.0 聚焦 `GitHubCliProvider`（强制 `GH_PROMPT_DISABLED=1`，零自存 GitHub token）；非 GitHub 远端（GitLab / Gitea / Bitbucket / 自建托管）完整支持受控推送，PR 查询诚实返回 `unsupported_host` 并提供受控浏览器对比外链；GitLab（`glab`）与一键 Commit → Push → 创建 PR + AI 生成描述顺延 1.1。创建前先查目标分支开放 PR，命中返回 `opened_existing`；默认 Base 分支优先 `branch.<name>.pamu-merge-base`（ADR 0011），其次远端默认分支，拦截 `head == base`。CI 检查合并 `CheckRun` 与 `StatusContext`，按 `(workflowName, name)` 去重留最新重跑，归并为 `passing` / `failing` / `pending` / `none` 并按「需关注 → 进行中 → 已完成」分组排序。
- **标准件缓存、日期与关联存储**：PR 内存缓存用 `lru`，时间与 CI 历法字段用 `jiff`；失败按 **60 秒至 15 分钟**指数退避，推送成功、新建 PR 或手动刷新立即失效缓存，不启动无界常驻全仓库轮询。`agent.sqlite3` 的 `thread_pull_requests` 表记录 `created` / `discovered` / `linked` 双向关联（无冗余 `workspace_id` 列，经 `JOIN threads` 获取；`is_draft` 合并入 `state`：`open` / `draft` / `merged` / `closed`）。
- **显形上界**：
  - 待推提交预览上限 **50 条**（`GIT_PUSH_PREVIEW_MAX_COMMITS = 50`）：超限设 `commitsTruncated: true`，保留准确总 `aheadCount`。
  - `git push` 超时 **5 分钟**（`GIT_PUSH_TIMEOUT_MS = 300_000`），单流输出上限 **2 MiB**（`GIT_PUSH_MAX_OUTPUT_BYTES = 2 * 1024 * 1024`）。
  - `gh` CLI 全局并发上限 **4**（`GH_CLI_MAX_CONCURRENCY = 4`），单次超时 **30 秒**（`GH_CLI_TIMEOUT_MS = 30_000`）。
  - PR 内存缓存上限 **128 条**（`PR_CACHE_MAX_ENTRIES = 128`），冷却 **60 秒**（`PR_CACHE_TTL_MS = 60_000`）；无单线程 16 条 PR 绑定硬淘汰限制。
  - 在途推送与建 PR 计入 `RuntimeExitSummary.active_git_deliveries`。

## 权衡

- **收益**：免除 OAuth 应用密钥、Token 刷新与企业自签证书维护负担，权限模型与终端一致；保留 `PullRequestProvider` 与规范化 `(host, repository_key, pr_number)` 主键，便于 1.1 扩展。
- **代价**：GitHub PR 依赖本机安装并登录 `gh`；强推、变基、合并与行内评审写入仍交由终端或浏览器显式完成。
