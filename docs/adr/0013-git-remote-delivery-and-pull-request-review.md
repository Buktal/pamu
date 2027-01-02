# ADR 0013 · Git 远端交付、多平台 PR/MR 审查检查与关联线程

- **Status**: Revised
- **Scope**: `core/runtime/src/git/`、`core/runtime/src/git_delivery/`、`core/runtime/src/pull_requests/`
- **Context**: 远端交付须严守「零自管凭据、复用本机 Git/SSH 与官方托管 CLI（`gh` / `glab`）」，覆盖受控推送、多平台路由与自建域名消歧、防重开 PR/MR、CI 与子流水线聚合、未解决审查讨论与失败日志拉取以及双向线程关联。

## Decision & Invariants

- **纯本地远端状态与推送解析**：`GitStatusSummary` 经 `git status --porcelain=v2 --branch -z` + 本地 refs/config 计算 `upstreamBranch`/`aheadCount`/`behindCount`/`defaultBranch`（优先 `refs/remotes/<primary>/HEAD`，回退 `main`/`master`）与 `remotes`，零网络阻塞；无上游时相对 `branch.<name>.pamu-merge-base` 或默认分支估算。HTTP/HTTPS 远端保留非默认端口（如 `host:8443`）以支持带端口自建实例，SSH 远端仅保留主机名。`git_preview_push` 目标远端优先级：`branch.<name>.pushRemote` > `remote.pushDefault` > `branch.<name>.remote` > `origin` > 首远端；区分 `--set-upstream` 与追踪推送，返回脱敏 URL、默认分支警示与待推摘要。
- **受控远端同步与推送**：用户主动触发的 `git_push_branch`、`git_fetch`、`git_pull` 统一走异步远端交付原语——保留本机交互式 Git/SSH 凭据环境、登记退出与 Worktree 拆除屏障（ADR 0017）、支持 `operation_id` 协同取消与进程树回收、脱敏 `user:pass@` 后映射结构化错误码。`fetch` 无锁执行；`pull` 先校验无进行中 Git 操作与非分离 HEAD，再分两阶段执行（无锁可取消 `fetch --prune` → 短持 `git_dir` 锁按 `GitPullStrategy: ff_only | merge | rebase` 整合本地并输出结构化 `diverged` / `conflict` 状态）。推送用显式 `refs/heads/<expected>:refs/heads/<target>` 防切分支竞态；禁 `--force` 与 `--force-with-lease`；默认分支推送须二次确认。
- **多平台路由与自建域名消歧**：`PullRequestService` 由单一实现重构为 `PullRequestProviderRegistry` 按宿主类型分派至 `GitHubCliProvider`（`github` / `github_enterprise`）与 `GitLabCliProvider`（`gitlab`），其余不支持平台（`gitea` / `bitbucket` / 未认领自定义域名）诚实返回 `unsupported_host` + 受控浏览器 Compare URL。对于 `parse_remote_repository` 静态归类为 `unknown` 的自建域名，经有界内存 LRU 宿主映射缓存（`PR_CACHE_MAX_ENTRIES = 128`，按规范化 `host[:port]` 键控，零改动 `agent.sqlite3` 既有基线表结构）与各已注册 Provider 鉴权探测协同确定 `forge_kind`；同时 `PullRequestSnapshot` 携带已解析 `forge_kind`，`PullRequestReviewThreadsRequest` 与 `PullRequestCheckLogRequest` 支持显式可选 `forge_kind` 参数（优先显式参数 → 静态推断 → 内存宿主缓存 → 探测回落），确保查看讨论线程与作业日志时不会在 GitHub Enterprise 与自建 GitLab 间歧义路由。
- **GitHub（`gh` CLI）与 GitLab（`glab` CLI）双实现**：
  - `GitHubCliProvider`（`GH_PROMPT_DISABLED=1`，零自存 token）：显式分离 `push_remote` 与 `pr_target_remote`（支持 Fork 跨仓 `<head_owner>:<head_branch>` 创建与 `headRepositoryOwner` 精准匹配防撞他人同名 PR，支持弹窗选择目标远端及保留草稿的「推送并创建 PR」）；GraphQL 分页拉取未解决审查线程与 GitHub Actions 作业/运行失败日志。
  - `GitLabCliProvider`（`GLAB_NO_PROMPT=1`、`GLAB_CHECK_UPDATE=false`，支持 `PAMU_GLAB_BINARY`，零自存 token）：① 鉴权探测按 `glab auth status` → `--all` 回退 → 自建域名 `--hostname <host>` 兼容新旧版本；② 带端口自建实例（`host:port`）改经 `GITLAB_HOST` 环境变量转发而绝不传 `--hostname`，对无端口主机主动清除外部 `GITLAB_HOST` 防串台；③ 经 URL 编码项目路径调用 `glab api projects/<encoded>/merge_requests`（通过 `0600` 临时 JSON 文件 `--input` 传参）完整支持多级嵌套子群组与跨 Fork MR（经 `target_project_id` 与 `Draft: ` 标题前缀），写操作绝不盲目重试，创建前先查同分支开放 MR（含 409 竞态回查返回 `opened_existing`）；④ 聚合 MR 状态、审批与审阅人结论、未解决可解决讨论线程（过滤系统记录与已解决线程）、有界展开子桥接流水线（`GITLAB_MAX_CHILD_PIPELINES = 20`，`GITLAB_PIPELINE_FETCH_CONCURRENCY = 4`，以已访问集防成环）与失败作业末尾日志（同源校验 `/-/jobs/<id>` 并支持跨项目下游作业，遵守 `16 KiB` / `200` 行上界）。
  - 统一规则：创建前先查同分支开放 PR/MR（命中返回 `opened_existing`）；默认 Base 优先 `pamu-merge-base` 再默认分支，拦截同仓 `head == base`。CI 检查统一按 `(workflowName, name)` 去重留最新，归为 `passing | failing | pending | none` 并按「需关注 → 进行中 → 已完成」分组。
- **缓存、时间与存储**：内存缓存用 `lru`（缓存条目同步保留已解析 `forge_kind`；失败 `60 s`–`15 m` 指数退避，推送/建 PR/MR/手刷即失效），时间与历法用 `jiff`。`thread_pull_requests` 保持既有 15 列 `STRICT` 结构不变，存 `created`/`discovered`/`linked`（`state` 含 `open | draft | merged | closed`）。
- **无状态 AI 提交说明与 PR/MR 草稿生成**：`core/runtime/src/text_generation/`（`TextGenerationService`）按 `request_id` 登记 `CancellationToken` 与 `MAX_CONCURRENT_TEXT_GENERATIONS = 4` 并发槽，采集排除锁文件噪音的有界 `--stat` / diff / commit log / 仓库 PR 模板上下文，调用已配置实例的 `ProviderAdapter::generate_text` 返回结构化提交说明或 PR/MR 标题/正文；关闭弹窗或点击取消立即中止进程树，失败绝不覆盖用户已有草稿。
- **显形上界**：待推预览 `50` 条（`commitsTruncated: true`）；push 超时 `300 s` / `fetch` 与 `pull` 远端同步超时 `120 s` / 单流 `2 MiB`；`gh` 与 `glab` 全局并发各 `4` / 单命令超时 `30 s` / 单流 `4 MiB`；GitLab 子桥接流水线展开上限 `20` 条 / 并发 `4`；未解决审查讨论上限 `50` 线程（单线程 `20` 条评论）；失败日志尾摘上限 `16 KiB` / `200` 行；PR/MR 与宿主路由内存缓存各 `128` 条 / 状态 TTL `60 s`；在途推送、远端同步与建 PR/MR 均计入 `RuntimeExitSummary.active_git_deliveries`。

## Rejected & Trade-offs

- **Rejected**: 内置强推；自管 OAuth/PAT 凭据；向 `agent.sqlite3` 新增必选表/列破坏 v1 基线；对非幂等 `POST merge_requests` / `gh pr create` 盲目重试；无界递归展开 GitLab 桥接流水线；常驻全仓库轮询；单线程 `16` 条 PR 硬淘汰。
- **Trade-off**: GitHub PR 依赖本机安装并登录 `gh`，GitLab MR 依赖本机安装并登录 `glab`；强推/rebase/合并/行内评审交由终端或浏览器；未覆盖的第三方托管平台继续提供受控 Compare 外链。
