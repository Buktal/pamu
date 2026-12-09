# Git 远端交付、PR 审查检查与关联线程

状态：已接受（衔接 ADR 0003、ADR 0006、ADR 0007 与 ADR 0011）

在本地 Git Diff、暂存、分支与提交闭环之上，Pamu 提供受控远端推送核对、拉取请求（Pull Request）创建与防重复开启、审查结论与分组 CI 检查聚合，以及 PR 与线程双向定位能力，并严守「零自管远端凭据、完全复用用户原生 Git/SSH 与 `gh` CLI 登录态」原则。

因此确立以下五项跨层架构决策：

- **纯本地远端状态扩展与标准推送解析优先级**：只读 `GitStatusSummary` 经 `git status --porcelain=v2 --branch -z` 与本地 refs/config 解析 `upstreamBranch`、`aheadCount`、`behindCount`、`defaultBranch`（优先 `refs/remotes/<primary>/HEAD`，回退 `main`/`master`）与 `remotes`，全程零网络阻塞；无上游分支时相对 `branch.<name>.pamu-merge-base` 或默认分支估算 `aheadCount`。推送前核对（`git_preview_push`）严格按 Git 标准优先级 `branch.<name>.pushRemote` -> `remote.pushDefault` -> `branch.<name>.remote` -> `origin` -> 首远端解析目标远端，区分首次发布（`--set-upstream`）与追踪推送，防止将特性分支误推至默认分支别名上游，并返回脱敏推送 URL、默认分支警示与待推送提交摘要。
- **原生凭据复用、受控推送与 stderr 脱敏分类**：推送执行（`git_push_branch`）直接复用用户宿主原生 Git / SSH / credential helper（不自存 OAuth token 或密钥，仅清洗本地仓库选择环境变量并设 `LANGUAGE=C` 保证稳定错误解析）；执行前必须取得目标 `执行根目录` 的 `写租约` 并登记至退出屏障（ADR 0017）；推送命令显式使用 `refs/heads/<expectedBranch>:refs/heads/<targetBranch>` 防止分支切换竞态，严禁 `--force` / `--force-with-lease`；默认分支推送要求显式二次确认；支持用户取消（`git_cancel_push`）并按平台回收整棵子进程树。所有输出与错误诊断必须先剔除 URL 内嵌 `user:pass@` 凭据后再映射稳定 `GitPushFailureKind` 枚举，绝不泄露敏感凭据。
- **可扩展 `PullRequestProvider` 端口与 GitHub `gh` CLI 集成**：`core/runtime/src/pull_requests/` 以 `PullRequestProvider` 抽象托管平台差异，首期落地 `GitHubCliProvider`（经本机 `gh` CLI，强制 `GH_PROMPT_DISABLED=1`，零自存 GitHub token）；非 GitHub 远端（GitLab / Gitea / Bitbucket / 自建托管）完整支持受控 Git 推送，PR 查询诚实返回 `unsupported_host` 并提供受控浏览器对比外链。PR 创建前优先检查目标分支是否已存在开放 PR，命中直接返回 `opened_existing` 接续避免重复创建；默认 Base 分支优先继承 `branch.<name>.pamu-merge-base`（ADR 0011），其次远端默认分支，并拦截 `head == base`。CI 检查归并合并 `CheckRun` 与 `StatusContext`，按 `(workflowName, name)` 去重仅保留最新重跑，归并为 `passing` / `failing` / `pending` / `none` 并按「需关注 -> 进行中 -> 已完成」分组排序。
- **有界 PR 缓存退避与双向关联存储**：PR 查询在内存维护 LRU 缓存，读取失败按 **60 秒至 15 分钟**指数退避，推送成功、新建 PR 或用户手动刷新立即失效缓存，不启动无界常驻全仓库后台轮询。`agent.sqlite3` 维护 `thread_pull_requests` 表及索引，记录 PR 与线程的双向关联（`created` / `discovered` / `linked`），支持从 PR 反查并跳转至同仓库未删除关联线程。
- **显形容量与执行上界**：
  - 推送前待推提交预览上限 **50 条**（`GIT_PUSH_PREVIEW_MAX_COMMITS = 50`）：超限截断预览列表并设 `commitsTruncated: true`，同时保留准确总 `aheadCount`；
  - `git push` 单次超时 **5 分钟**（`GIT_PUSH_TIMEOUT_MS = 300_000`）与单流输出上限 **2 MiB**（`GIT_PUSH_MAX_OUTPUT_BYTES = 2 * 1024 * 1024`）：超时或取消回收整棵子进程树，输出超限截断并保留脱敏错误分类；
  - `gh` CLI 全局并发上限 **4**（`GH_CLI_MAX_CONCURRENCY = 4`）与单次超时 **30 秒**（`GH_CLI_TIMEOUT_MS = 30_000`）：超并发信号量排队等候，超时终止子进程树并按失败退避提示重试；
  - PR 内存缓存上限 **128 条**（`PR_CACHE_MAX_ENTRIES = 128`）与冷却 **60 秒**（`PR_CACHE_TTL_MS = 60_000`）：超 128 条按 LRU 淘汰，显式刷新绕过冷却；
  - 单线程关联 PR 上限 **16 条**（`MAX_PULL_REQUESTS_PER_THREAD = 16`）：新增超限时优先淘汰最旧的 `closed` / `merged` 记录，若 16 条全部处于 `open`（含 `draft`）则拒收并返回稳定失败码 `thread_pull_request_limit_reached`；
  - 在途交付退出屏障：推送与建 PR 期间均计入 `RuntimeExitSummary.active_git_deliveries`，退出或自动更新重启前拦截确认并可取消回收子进程树。

## 权衡与后果

- 复用用户本机 Git/SSH 与 `gh` CLI 登录态，避免了内置 OAuth 应用密钥、Token 刷新与企业自签证书维护负担，同时与开发者本地终端权限模型保持一致；代价是 GitHub PR 能力依赖本机已安装并登录 `gh`，界面须在缺失或未登录时给出明确排查指引与重试入口。
- 禁止内置 `--force` / `--force-with-lease` 推送及 PR 网页端合并/行内评审写入，将交付边界聚焦于高安全性的「核对推送 -> 创建/复用 PR -> 审查与检查观测 -> 关联线程定位」闭环，高风险变基与合并仍交由终端或浏览器显式完成。
- 保留 `PullRequestProvider` 抽象端口与规范化 `(host, repository_key, pr_number)` 存储主键，使后续接入其他托管平台无需改动 SQLite 表结构、IPC 契约或审查面板模型。
