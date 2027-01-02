# ADR 0011 · 受管 Worktree 单一事实源、执行根目录与并发写隔离

- **Status**: Revised
- **Scope**: `core/runtime/src/worktrees/`、`core/runtime/src/workspace/`
- **Context**: 同一 Git 工作区需支持多线程并行写入互不冲突，并向文件/Git/PR/检查点/终端/分叉暴露统一物理根目录抽象。

## Decision & Invariants

- **SSOT 持久化**：`threads` 存 `worktree_path TEXT`（可空，归一化索引）与 `worktree_branch TEXT`（缓存最后分支名）；工作区重定位仅改 `worktree_path IS NULL` 线程。存在态、分支、HEAD、锁定态（含创建期 `--lock --reason pamu-create-<id>` 标记）与 `prunable` 以 `git worktree list --porcelain -z` 与受管布局为唯一事实源。基准引用写 `branch.<name>.pamu-merge-base`；创建任务与删除租约闸门仅驻内存（创建纳入退出屏障）。
- **可配置根与两级布局**：默认 `<home>/.pamu/worktrees`（无法解析主目录时回退 `<data_dir>/.pamu/worktrees`）；`settings.json` 维护基准目录 `worktreesDirectory`（固定拼接 `.pamu/worktrees` 后缀）与 `previousWorktreesDirectories`。受管判定须同时命中：任一受管根下精确两级 `<root>/<8-hex>/<repoName>`、`.git` 为文件且 `git-common-dir` 回指源仓库、出现于 `git worktree list --porcelain -z`。新建分支从所选起点（不 fetch、不切主目录）创建（默认 `pamu/<8-hex>`，碰撞降级 `pamu-<8-hex>`）。支持三态策略：主目录 / 新建 / 复用。
- **统一 `ExecutionRoot` 与无死锁并发锁序**：全链路按后端校验的 `(workspaceId, worktreePath?)` 寻址（禁前端裸路径）。不同根与同根多线程均可自由并行运行与操作 Git，与 `GitService`、`CheckpointService` 共享单一 `GitLockCoordinator`，全仓严格执行无环全局锁序 `worktree_admin -> common_dir -> branch -> git_dir`（零反向加锁路径，`checkpoint_capture` 独立不嵌套）：
  - `worktree_admin`（仓库级互斥锁，由原 `worktree_add` 泛化）串行化 `.git/worktrees` 管理元数据变更（`worktree add`、`unlock`、`prune`、重建检出与创建回滚）；`write_common_dir` 仅限极短 `.git/config` 写入（如 `set_merge_base_config`），创建/删除/切换分支（`read_common_dir -> lock_branch -> lock_git_dir`）、`merge_back`、`remove`、`bulk_cleanup` 与 `prune` 均不再持长耗时排他 `write_common_dir`，彻底消除全仓写锁饥饿。
  - `worktree add` 与 `rebuild_thread_worktree` 统一在 `lock_worktree_admin -> read_common_dir -> lock_branch` 下携带 `--lock --reason pamu-create-<id>`、`120 s` 超时与取消杀树保护执行（并在 `.worktreeinclude` 复制前释放锁），支持 `create_cancellable(..., parent_cancel)` 消除取消注册竞态；终端全局保护水位见 ADR 0008。
- **源仓库几何抽象**：`SourceRepo` 统一以 `(checkout_root, git_dir, git_common_dir)` 描述源仓库，不假设 `git_common_dir` 名为 `.git` 或 `source_root == git_common_dir.parent()`，同时兼容标准仓库、Bare-repo 链接 Worktree 与 Submodule 工作区（`HEAD` 读取基于 `git_dir`）。
- **统一 `WorktreeBootstrapSummary`、`.worktreeinclude` 与受管 Setup PTY**：
  - 创建后按 `.worktreeinclude` 复制被忽略本地文件（边界校验，禁跟随 symlink），并以统一 `WorktreeBootstrapSummary` 汇总复制清单、跳过数量、文件数/字节数截断标记以及 `.pamu/worktree-setup.json` 钩子与结构化诊断（`SymlinkRejected`/`ConfigTooLarge`/`ReadFailed`/`InvalidJson`/`EmptyCommand`/`CommandTooLong`/`InvalidControlChars`）；该摘要直接随 `CreateManagedWorktreeResult`、`CreateThreadResult`、`ForkThreadResult` 与 `RebuildThreadWorktreeResult` 返回，淘汰前端轮询 `listWorktreeCreations`。
  - `.pamu/worktree-setup.json` 支持多行脚本（`\n`/`\r`/`\t`，最长 `8,192` 字符，拒 NUL 及其他控制字符）。由后端 `WorktreeSetupRunner` 从已校验 Worktree 根目录重新发现脚本（不接受 IPC 传入任意命令字符串），写入 `0600` 临时脚本文件（`TempPath`，启动前关闭写句柄防 Windows 文件锁，退出/取消/关闭后自动清理）并作为专用 `TerminalManager` PTY 会话的根进程执行（`agent_start_worktree_setup` / `agent_wait_worktree_setup`，经 `agent_terminal_stop` 中断），以 OS 进程退出码作为权威完成信号。工作区级 `auto_run_worktree_setup` 布尔偏好控制首次确认与后续自动运行，不以逐字符 SHA-256 摘要吊销。
- **同步删除闸门、Windows 安全拆除与纯 Git 分支合入证明**：
  - 仅在途轮次或创建中拒删；不再因打开的终端会话报 `worktree_busy` 拒删，删除确认中告知受影响终端数并在拆除目录前自动关闭该 Worktree 绑定的全部终端（防止 Windows 句柄占用）。未提交改动（强制 `-c status.showUntrackedFiles=normal`）、锁定或子模块须二次确认强制丢弃（绝不无确认自动删除含子模块的 Worktree）。
  - 删除与批量清理遵循五阶段锁纪律：① 锁外完成 `WorktreeRemovalGate` 租约/结算、安全校验与 `teardown_execution_root_handles()`（关终端、拆空闲 Provider 与停监听）→ ② 锁外将 `<wt>` 同卷原子重命名为 `<bucket>/.pamu-trash-<uuid>`（复用有界退避吸收 Windows 瞬时句柄占用；失败降级为锁外不跟随 junction/symlink 的 `.git`-last 直接拆除，失败回写 `.git` 保可重试）→ ③ 持共享 `read_common_dir` 执行三阶段纯 Git 分支合入证明 → ④ 极短持 `lock_worktree_admin -> read_common_dir -> lock_branch` 执行 `unlock + prune + OID 复核后 branch -D` → ⑤ 完全无锁在后台递归删除 `.pamu-trash-*` 与空 `<bucket>` 目录，并在启动期异步清扫全部受管根下的残留 `.pamu-trash-*` 目录。
  - 默认保留本地分支（仅创建回滚删临时分支）；确认框可选清理已合并分支。`delete_merged_branch` 严禁删除任何 Worktree 检出中的分支，也不信任缓存 PR 状态，仅通过三阶段纯 Git 内容证明相对候选非分离目标引用（`pamu-merge-base`、主检出 `HEAD`、`origin/HEAD` 及其本地分支、`main`/`master`）判定合入：(1) `git merge-base --is-ancestor` → (2) `git cherry`（零 `+` 提交）→ (3) 隔离 `GIT_OBJECT_DIRECTORY`（挂载 `<git_common_dir>/objects` 为 alternate，零污染主对象库）下的 `git merge-tree --write-tree` 树等价校验；未删时结构化返回 `WorktreeBranchRetentionReason`（`checked_out_elsewhere`/`target_ref_unavailable`/`unmerged_commits`/`delete_failed`）。移除后线程保留为只读/缺失态，提供「从分支重建 Worktree」。
- **本地合并回主分支（Merge-Back）与冲突交接**：
  - 主仓库占用校验采用工作区 `workspace_path` 归一化执行根目录键（兼容 Monorepo 子目录工作区）；`remove_after_merge == false` 时不抢占 Worktree 删除租约、不因 Worktree 活跃轮次阻断（仅持 `RemovalOperationGuard` 防并发拆除并校验主检出占用）。
  - 预检与主检出合并持 `read_common_dir -> [lock_branch] -> lock_git_dir(main)`（零 `write_common_dir`），合并成功后刷新 `repo_cache` 并广播 `GitChangedEvent`；进入合并后 Worktree 清理前必须先释放 `main_git_dir`、`branch` 与 `read_common_dir`，再按全局锁序进入上述无锁重命名与 `worktree_admin` 清理流程，彻底杜绝锁序反转死锁。
  - 本地 Git 低于 `2.38` 不支持 `git merge-tree --write-tree` 时，直接返回明确的 Git `>= 2.38` 版本要求错误（不在主工作树模拟临时合并与中止）；合并遇主检出被忽略/未跟踪文件覆盖冲突时返回清晰提示；前端冲突交接强制校验活跃线程位于主仓库根目录（`worktreePath === null`）并在提示中附带主仓库路径。

## Rejected & Trade-offs

- **Rejected**: 独立 `managed_worktrees` 登记表；跨工作区 `16 / 64` 硬拒收上限；跨 Worktree 切线程弹窗打断。
- **Trade-off**: 跨平台须在 Rust 封装层处理 Windows junction 与长路径差异。
