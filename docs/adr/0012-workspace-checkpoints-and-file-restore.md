# ADR 0012 · 工作区检查点、隐藏 Git Ref 捕获与安全恢复

- **Status**: Revised
- **Scope**: `core/runtime/src/checkpoints/`
- **Context**: 可能写入的轮次需提供零污染前后快照与冲突分级恢复，兼顾用户原有未提交改动与外部后续改动共存场景。

## Decision & Invariants

- **隐藏 Ref、临时 Index 预热与异步后置屏障**：对 `ask`/`auto_edit`/`full_access` 轮次，执行前后以临时隔离 `GIT_INDEX_FILE` 直写共享 `.git/objects`，发布 `refs/pamu/checkpoints/<threadId>/<turnId>/{before,after}` 及恢复保护 `refs/pamu/checkpoints/<threadId>/pre-restore/<txId>`（零改动回收并记 `empty`；非 Git 记 `non_git`）。每次临时复制 `.git/index` 预热（缺失回退 `read-tree HEAD`）保留 `stat-match` 加速；未提交无 `HEAD` 嵌套仓库按 `<= 64` 目录 / `5 s` 排除重试。仅在隐藏 ref 发布与批量删除（`update-ref`）处保留 `core.fsync=reference` 与 `core.hooksPath=/dev/null`，移除 `git add`/`write-tree`/`commit-tree` 的逐对象 `core.fsync=objects`/`fsyncMethod=fsync` 以消除 Windows NTFS 逐文件刷盘阻塞。后置 `after` 捕获在 `TurnFinished` 结算并释放轮次/UI/追问队列后异步执行（受 Runtime `task_tracker`/`shutdown_token` 追踪与退出回收），并在同线程下一轮 `capture_before`、`preview_checkpoint_restore`、`restore_checkpoint` 及 `delete_thread` 入口设置每线程串行屏障等待或取消在途 `after`。
- **直接 Diff**：无 Reflog 归因；支持 `turn`（`before -> after`）与 `restore_preview`（当前工作区 -> `before`），按 literal pathspec 分批执行；轮次内 `HEAD` 变化诚实提示。
- **冲突分级与单次自动回滚**：`preview_checkpoint_restore`（`turn` / `cumulative`）比对磁盘 blob hash——先判定磁盘是否已与目标 `before` 一致（若一致则归为 `already_at_baseline` 默认不选），再比对目标 `after` 分为 `safe`（默认选）、`external_modified`（默认留）、`unavailable`（禁选）。`CheckpointStatus::Restored` 为信息性已恢复标记（不锁死再次预览与重复恢复）。执行前取单执行根目录极短原子恢复锁 + 登记拆除/退出/更新屏障；仅本线程活跃轮次或恢复进行中阻断，活跃恢复窗口期内同步拦截指向同一 `execution_root_key` 的新 `send_turn` 提交（`CheckpointError::RestoreBlocked`），若同执行根目录存在其他活跃线程仅在预览中给出非阻断风险提示；支持与会话分叉/截断联动的统一回退流程（`code_only` / `chat_only` / `code_and_chat`）。写盘前复核 TOCTOU，未确认冲突项一律拒绝。已存在文件执行 `git restore --source=<before> --worktree -- <paths>`（不带 `--staged`），新建文件经非逃逸路径边界安全删（严禁跟随越界 symlink/junction），保留原未提交改动与暂存区。写前抓 `pre-restore` ref，单次调用失败或超时即自动回滚并清保护引用。
- **公共 `GitCli`、串行捕获与显形上界**：复用共享 `Arc<GitCli>`、`GitLockCoordinator`（以独立于 `GitService` `git_dir` 写锁的 `checkpoint_capture` 锁层级按 `git_dir` 串行化快照捕获，依赖隔离临时 `GIT_INDEX_FILE`、隐藏 ref 与 `GitCli` 有限 `.lock` 重试避免本地 Git 写锁阻塞轮次启动或捕获阻塞 `stage`/`commit`，同时将 `capture_before` 的等锁与捕获总耗时一并约束在 `5 s` `baseline_timeout` 内，并记录 `concurrentSiblingTurn: bool` 诚实标注并发编辑期快照）与 `process-wrap`（防孤儿 `git` 锁 `.git/index.lock`）。基线超时 `5 s`（`skipped_timeout` 放行启动）；连续超时进入 `60 s -> 120 s -> 300 s` 冷却退避，冷却期内直接跳过；到期后由下一轮 `capture_before` 直接以单飞方式尝试恢复捕获（成功或 `non_git` 重置退避，再次超时升级至下一退避阶梯，取消或非超时错误经 `DirectRecoveryGuard` 释放单飞占坑而不升级阶梯）。单次捕获/恢复 `30 s`；单线程保留 `64` 个（FIFO 批删并标 `pruned`）；摘要清单 `500` 项；Diff `8 MiB`（UTF-8 截断追加 `\n\n[truncated]`）；`turn_checkpoints` 采用纯 3NF 1:1 关联 `turn_id`（`REFERENCES turns(id) ON DELETE CASCADE`，无冗余 `workspace_id`/`thread_id` 列，含 `concurrent_sibling_turn` 标记）并配稳态零行部分索引 `idx_turn_checkpoints_capturing`；删线程/移除工作区用 `git update-ref --no-deref -z --stdin` 批删隐藏 ref。

## Rejected & Trade-offs

- **Rejected**: 私有 `GIT_OBJECT_DIRECTORY`/`GIT_QUARANTINE_PATH`、`.git/` 持久化索引缓存、512 条 `HEAD` Reflog 归因、独立崩溃恢复事务表与开机横幅。
- **Trade-off**: 极端整机断电不提供跨重启恢复横幅，改由 Git 状态检查或检查点处理。
