# 工作区检查点、隐藏 Git Ref 捕获与安全文件恢复

状态：已修订

## 背景

面向执行根目录内可能写入的 Agent 轮次，需提供可验证快照与预览后文件恢复，在用户原有未提交改动、Agent 本轮改动与外部后续改动共存时精准还原确认范围，同时避免私有对象库、持久化索引缓存、崩溃恢复事务表与 Reflog 归因的过度复杂度。

## 决策

- **隐藏 Git Ref 捕获与轻量索引预热**：对 `ask`、`auto_edit`、`full_access` 轮次，在执行前与终态后于临时目录以隔离 `GIT_INDEX_FILE` 直写共享 `.git/objects`（`update-ref` 前天然悬空对象，由 Git 自然回收，无私有 `GIT_OBJECT_DIRECTORY` / `GIT_QUARANTINE_PATH` 与硬链发布层），仅发布 `refs/pamu/checkpoints/<threadId>/<turnId>/{before,after}` 与恢复前保护引用 `refs/pamu/checkpoints/<threadId>/pre-restore/<txId>`，不触碰真实 index、`HEAD`、分支或 reflog。每次捕获临时复制 `.git/index` 预热（不存在则回退 `read-tree HEAD`），保留 `stat-match` 加速，无 `.git/` 持久化缓存目录与指纹/LRU 状态机。遇未提交无 `HEAD` 嵌套仓库按有界预算（≤ **64 个**未跟踪目录 / **5 秒**）排除后重试；非 Git 目录诚实记录为 `non_git`。
- **取消 Reflog 归因与直接 Diff**：写租约（ADR 0006）已阻断同目录并发写入，不维护 512 条 `HEAD` Reflog 归因。轮次期间 `HEAD` 若变化则诚实提示并按 `before -> after` 呈现真实树差异；零有效改动轮次立即回收隐藏 ref 并记 `empty`。只读 Diff 支持 `turn`（`before -> after`）与 `restore_preview`（当前工作区 -> `before`），按 literal pathspec 分批执行。
- **冲突分级与单次调用恢复回滚**：经 `preview_checkpoint_restore` 按单轮（`turn`）或累计（`cumulative`）范围比对当前磁盘 blob hash 与目标 `after` blob hash，逐文件分为 `safe`（默认勾选）、`external_modified`（默认保留）与 `unavailable`（禁选）（无 `unsaved_in_editor`）。执行前须取目标执行根目录写租约并登记拆除闸门与退出/更新屏障；写盘前实时复核 TOCTOU，未确认覆盖冲突项一律拒绝。仅作用于确认子集（已存在文件 `git restore --source=<before> --worktree -- <paths>` 且不带 `--staged`；新建文件经工作区路径边界校验安全删除且不跟随符号链接或 NTFS junction），完整保留原有未提交改动与暂存区。无独立恢复崩溃事务表、开机崩溃对账链与中断横幅；写盘前捕获 `pre-restore` 隐藏 ref，单次调用失败或超时即自动回滚并清理临时保护引用。
- **统一公共 Git 执行器**：全部检查点 Git 子进程接入 `git` 模块公共执行器与进程树托管原语，防止超时孤儿 `git` 锁死 `.git/index.lock`。
- **显形上界与清理**：
  - 执行前基线超时 **5 秒**（`CHECKPOINT_BASELINE_TIMEOUT_MS = 5_000`）：超时杀树、记 `skipped_timeout` 并放行 Provider 启动。
  - 单次 Git 捕获/恢复超时 **30 秒**（`CHECKPOINT_GIT_OP_TIMEOUT_MS = 30_000`）：超时杀树并报错或 `pre-restore` 回滚。
  - 单线程保留上限 **64 个**（`MAX_CHECKPOINTS_PER_THREAD = 64`）：FIFO 批删隐藏 ref 并标 `pruned`。
  - 摘要清单上限 **500 项**（`MAX_CHECKPOINT_FILES_SUMMARY = 500`）：截断摘要数组但保留完整统计与 Git tree 恢复能力。
  - 单次 Diff 上限 **8 MiB**（`CHECKPOINT_DIFF_MAX_BYTES = 8 * 1024 * 1024`）：按合法 UTF-8 截断并追加 `\n\n[truncated]`。
  - `turn_checkpoints` 不设冗余 `workspace_id` 列（经 `thread_id` 关联 `threads`）。删线程或移除工作区经 `git update-ref --no-deref -z --stdin` 批量删除隐藏 ref。

## 权衡

- **收益**：收敛为轻量 Git 快照内核，消除 `.git/` 缓存目录触发的文件监听噪声与超时子进程孤儿锁死缺陷。
- **代价**：恢复写盘为本地十余毫秒原子期操作，极端整机断电不再提供跨重启中断恢复横幅，改由用户通过 Git 状态检查或检查点处理。
