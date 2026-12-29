# ADR 0012 · 工作区检查点、隐藏 Git Ref 捕获与安全恢复

- **Status**: Revised
- **Scope**: `core/runtime/src/checkpoints/`
- **Context**: 可能写入的轮次需提供零污染前后快照与冲突分级恢复，兼顾用户原有未提交改动与外部后续改动共存场景。

## Decision & Invariants

- **隐藏 Ref 与临时 Index 预热**：对 `ask`/`auto_edit`/`full_access` 轮次，执行前后以临时隔离 `GIT_INDEX_FILE` 直写共享 `.git/objects`，发布 `refs/pamu/checkpoints/<threadId>/<turnId>/{before,after}` 及恢复保护 `refs/pamu/checkpoints/<threadId>/pre-restore/<txId>`（零改动回收并记 `empty`；非 Git 记 `non_git`）。每次临时复制 `.git/index` 预热（缺失回退 `read-tree HEAD`）保留 `stat-match` 加速；未提交无 `HEAD` 嵌套仓库按 `<= 64` 目录 / `5 s` 排除重试。
- **直接 Diff**：无 Reflog 归因；支持 `turn`（`before -> after`）与 `restore_preview`（当前工作区 -> `before`），按 literal pathspec 分批执行；轮次内 `HEAD` 变化诚实提示。
- **冲突分级与单次自动回滚**：`preview_checkpoint_restore`（`turn` / `cumulative`）比对磁盘 blob hash 与目标 `after` blob hash，分为 `safe`（默认选）、`external_modified`（默认留）、`unavailable`（禁选）。执行前取单执行根目录极短原子恢复锁 + 登记拆除/退出/更新屏障；仅本线程活跃轮次或恢复进行中阻断，若同执行根目录存在其他活跃线程仅在预览中给出非阻断风险提示。写盘前复核 TOCTOU，未确认冲突项一律拒绝。已存在文件执行 `git restore --source=<before> --worktree -- <paths>`（不带 `--staged`），新建文件经非逃逸路径边界安全删（严禁跟随越界 symlink/junction），保留原未提交改动与暂存区。写前抓 `pre-restore` ref，单次调用失败或超时即自动回滚并清保护引用。
- **公共 `GitCli` 与显形上界**：复用共享 `Arc<GitCli>` + `process-wrap`（防孤儿 `git` 锁 `.git/index.lock`）。基线超时 `5 s`（`skipped_timeout` 放行启动）；单次捕获/恢复 `30 s`；单线程保留 `64` 个（FIFO 批删并标 `pruned`）；摘要清单 `500` 项；Diff `8 MiB`（UTF-8 截断追加 `\n\n[truncated]`）；`turn_checkpoints` 采用纯 3NF 1:1 关联 `turn_id`（`REFERENCES turns(id) ON DELETE CASCADE`，无冗余 `workspace_id`/`thread_id` 列）并配稳态零行部分索引 `idx_turn_checkpoints_capturing`；删线程/移除工作区用 `git update-ref --no-deref -z --stdin` 批删隐藏 ref。

## Rejected & Trade-offs

- **Rejected**: 私有 `GIT_OBJECT_DIRECTORY`/`GIT_QUARANTINE_PATH`、`.git/` 持久化索引缓存、512 条 `HEAD` Reflog 归因、独立崩溃恢复事务表与开机横幅。
- **Trade-off**: 极端整机断电不提供跨重启恢复横幅，改由 Git 状态检查或检查点处理。
