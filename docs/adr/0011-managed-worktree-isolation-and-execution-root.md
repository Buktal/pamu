# ADR 0011 · 受管 Worktree 单一事实源、执行根目录与并发写隔离

- **Status**: Revised
- **Scope**: `core/runtime/src/worktrees/`、`core/runtime/src/workspace/`
- **Context**: 同一 Git 工作区需支持多线程并行写入互不冲突，并向文件/Git/PR/检查点/终端/分叉暴露统一物理根目录抽象。

## Decision & Invariants

- **SSOT 持久化**：`threads` 存 `worktree_path TEXT`（可空，归一化索引）与 `worktree_branch TEXT`（缓存最后分支名）；工作区重定位仅改 `worktree_path IS NULL` 线程。存在态、分支、HEAD、锁定态（含创建期 `--lock --reason pamu-create-<id>` 标记）与 `prunable` 以 `git worktree list --porcelain -z` 与受管布局为唯一事实源。基准引用写 `branch.<name>.pamu-merge-base`；创建任务与删除租约闸门仅驻内存（创建纳入退出屏障）。
- **可配置根与两级布局**：默认 `<home>/.pamu/worktrees`（无法解析主目录时回退 `<data_dir>/.pamu/worktrees`）；`settings.json` 维护基准目录 `worktreesDirectory`（固定拼接 `.pamu/worktrees` 后缀）与 `previousWorktreesDirectories`。受管判定须同时命中：任一受管根下精确两级 `<root>/<8-hex>/<repoName>`、`.git` 为文件且 `git-common-dir` 回指源仓库、出现于 `git worktree list --porcelain -z`。新建分支从所选起点（不 fetch、不切主目录）创建（默认 `pamu/<8-hex>`，碰撞降级 `pamu-<8-hex>`）。支持三态策略：主目录 / 新建 / 复用。
- **统一 `ExecutionRoot` 与独立运行**：全链路按后端校验的 `(workspaceId, worktreePath?)` 寻址（禁前端裸路径）。不同根与同根多线程均可自由并行运行与操作 Git，与 `GitService`、`CheckpointService` 共享单一 `GitLockCoordinator`（全局固定锁序 `common_dir -> worktree_add -> branch -> git_dir`，`checkpoint_capture` 独立不嵌套）：`worktree add` 与重建检出持共享 `read_common_dir`、仓库级 `lock_worktree_add`（串行化 `.git/worktrees` 变更）与分支级 `lock_branch`（并在 `.worktreeinclude` 复制前释放），`remove`/`prune`/创建回滚/重建预清理持排他 `write_common_dir`（绝不在持有 `read_common_dir` 时升级为写锁）。保留 `git worktree add` `120 s` 超时（取消/超时杀树解锁回滚目录与临时分支），支持 `create_cancellable(..., parent_cancel)` 消除取消注册竞态；终端全局保护水位见 ADR 0008。
- **源仓库几何抽象**：`SourceRepo` 统一以 `(checkout_root, git_dir, git_common_dir)` 描述源仓库，不假设 `git_common_dir` 名为 `.git` 或 `source_root == git_common_dir.parent()`，同时兼容标准仓库、Bare-repo 链接 Worktree 与 Submodule 工作区（`HEAD` 读取基于 `git_dir`）。
- **统一 `WorktreeBootstrapSummary`、`.worktreeinclude` 与受管 Setup PTY**：
  - 创建后按 `.worktreeinclude` 复制被忽略本地文件（边界校验，禁跟随 symlink），并以统一 `WorktreeBootstrapSummary` 汇总复制清单、跳过数量、文件数/字节数截断标记以及 `.pamu/worktree-setup.json` 钩子与结构化诊断（`SymlinkRejected`/`ConfigTooLarge`/`ReadFailed`/`InvalidJson`/`EmptyCommand`/`CommandTooLong`/`InvalidControlChars`）；该摘要直接随 `CreateManagedWorktreeResult`、`CreateThreadResult`、`ForkThreadResult` 与 `RebuildThreadWorktreeResult` 返回，淘汰前端轮询 `listWorktreeCreations`。
  - `.pamu/worktree-setup.json` 支持多行脚本（`\n`/`\r`/`\t`，最长 `8,192` 字符，拒 NUL 及其他控制字符）。由后端 `WorktreeSetupRunner` 从已校验 Worktree 根目录重新发现脚本（不接受 IPC 传入任意命令字符串），写入 `0600` 临时脚本文件（`TempPath`，启动前关闭写句柄防 Windows 文件锁，退出/取消/关闭后自动清理）并作为专用 `TerminalManager` PTY 会话的根进程执行（`agent_start_worktree_setup` / `agent_wait_worktree_setup`，经 `agent_terminal_stop` 中断），以 OS 进程退出码作为权威完成信号。工作区级 `auto_run_worktree_setup` 布尔偏好控制首次确认与后续自动运行，不以逐字符 SHA-256 摘要吊销，且不改动 `agent.sqlite3` 基线表结构。
  - 交互式 `WorktreeSetupRunner` 专用 PTY 与定时任务无头 Setup 执行路径复用同一共享环境变量组装辅助函数，统一注入 `PAMU_ROOT_PATH`（工作区主目录）、`PAMU_WORKTREE_PATH`（受管 Worktree 根目录）、`PAMU_BRANCH`（当前检出分支名，分离 HEAD 为空串）与 `PAMU_WORKTREE_BUCKET`（`<8-hex>` 桶标识）；本地 MCP 委派路径维持不执行 Setup 脚本的安全边界。
- **无损携带未提交改动分叉（两棵树临时隔离索引捕获）**：
  - `ForkThreadRequest` 支持可选 `carryUncommittedChanges`（仅作用于 `ForkThreadTarget::NewWorktree` 且起点须为源执行根目录当前 `HEAD`；若显式指定非当前 `HEAD` 起点则返回 `worktree_invalid_start_ref`）。
  - 分配新 Worktree 前先校验源执行根目录状态：存在进行中多步 Git 状态机（merge/rebase/cherry-pick/revert/bisect）或未合并冲突条目时返回 `fork_git_operation_in_progress`；存在脏子模块（相对父索引/HEAD 变动或含未提交/未跟踪改动，经 `--ignore-submodules=none` 校验）时返回 `fork_dirty_submodules_blocked`，零残留半成品目录。
  - 捕获与物化采用两阶段临时隔离索引原语，全过程零修改源执行根目录、源 `.git/index` 与 `git stash`：(1) 保留 mtime 复制源索引至临时 `GIT_INDEX_FILE`（缺失则以 `read-tree HEAD` 预热）并执行 `git write-tree` 捕获精确的 `staged_tree`；(2) 在同一临时索引执行 `git add -A` 并 `git write-tree` 捕获包含已暂存、未暂存与未跟踪文件（含任意二进制与文件权限，遵循 `.gitignore`）的 `working_tree`；(3) 新建受管 Worktree 全程通过临时空目录覆盖 `core.hooksPath` 禁用仓库钩子，经 `--no-checkout` 与 `GIT_LFS_SKIP_SMUDGE=1` 下的 `git read-tree --reset -u <working_tree>` 完成工作树物化（存在本地 `<git_common_dir>/lfs/objects` 时离线执行 `git lfs checkout` 还原已缓存对象，零远端下载且不破坏未拉取 LFS 指针），再以 `git read-tree --reset <staged_tree>` 将新 Worktree 索引精确还原为 `staged_tree` 以严格维持暂存与未暂存分离状态；任意阶段或原生分叉失败时原子回滚新 Worktree、目录桶与临时分支。
- **同步删除闸门、Windows 安全拆除与纯 Git 分支合入证明**：
  - 仅在途轮次或创建中拒删；不再因打开的终端会话报 `worktree_busy` 拒删，删除确认中告知受影响终端数并在拆除目录前自动关闭该 Worktree 绑定的全部终端（防止 Windows 句柄占用）。未提交改动（强制 `-c status.showUntrackedFiles=normal`）、锁定或子模块须二次确认强制丢弃。
  - Windows 不将含 NTFS junction 目录交 `git worktree remove`：先删业务文件、最后删 `.git`（失败回写 `.git` 保可重试，禁跟随 junction/symlink），再清 `git_common_dir` 元数据。
  - 默认保留本地分支（仅创建回滚删临时分支）；确认框可选清理已合并分支。`delete_merged_branch` 严禁删除任何 Worktree 检出中的分支，也不信任缓存 PR 状态，仅通过三阶段纯 Git 内容证明相对候选非分离目标引用（`pamu-merge-base`、主检出 `HEAD`、`origin/HEAD` 及其本地分支、`main`/`master`）判定合入：(1) `git merge-base --is-ancestor` → (2) `git cherry`（零 `+` 提交）→ (3) 隔离 `GIT_OBJECT_DIRECTORY`（挂载 `<git_common_dir>/objects` 为 alternate，零污染主对象库）下的 `git merge-tree --write-tree` 树等价校验；未删时结构化返回 `WorktreeBranchRetentionReason`（`checked_out_elsewhere`/`target_ref_unavailable`/`unmerged_commits`/`delete_failed`）。移除后线程保留为只读/缺失态，提供「从分支重建 Worktree」。

## Rejected & Trade-offs

- **Rejected**: 独立 `managed_worktrees` 登记表；跨工作区 `16 / 64` 硬拒收上限；跨 Worktree 切线程弹窗打断。
- **Trade-off**: 跨平台须在 Rust 封装层处理 Windows junction 与长路径差异。
