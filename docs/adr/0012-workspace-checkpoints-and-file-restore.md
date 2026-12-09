# 工作区检查点、隐藏 Git Ref 捕获与安全文件恢复

状态：已修订（保留隐藏 Git Ref 与逐文件冲突预览恢复内核，进行根本性轻量化重写）

面向 `执行根目录`（工作区主目录或受管 Worktree）内可能写入的 Agent `轮次`，Pamu 须提供可验证的执行边界快照与预览后文件恢复能力，在用户原有未提交改动、Agent 本轮改动与外部后续改动三方共存时精准还原确认范围。为消除私有对象库、持久化索引缓存、崩溃恢复事务表与 Reflog 归因叠加导致的过度复杂性，确立以下五项根本性精简架构决策：

- **隐藏 Git Ref 零污染捕获与轻量索引预热**：
  - 对可能写入的轮次（`ask`、`auto_edit`、`full_access`），在进入 Provider 执行前与轮次到达终态后，在临时目录中以隔离 `GIT_INDEX_FILE` 直接写入目标仓库共享 `.git/objects`（在 `update-ref` 前天然为悬空对象模型，由 Git 自然回收，取消私有 `GIT_OBJECT_DIRECTORY` / `GIT_QUARANTINE_PATH` 与硬链发布层），仅生成并发布隐藏引用 `refs/pamu/checkpoints/<threadId>/<turnId>/{before,after}` 与恢复前安全引用 `refs/pamu/checkpoints/<threadId>/pre-restore/<txId>`，绝不触碰用户真实 Git index、`HEAD`、分支或 reflog；
  - 每次捕获时仅临时复制用户当前 `.git/index` 预热隔离索引（若不存在则回退 `read-tree HEAD`），以几十行无污染逻辑保留 `stat-match` 加速收益，取消 `.git/` 下持久化缓存目录及其指纹/LRU 状态机；若 `git add -A` 遇未提交的无 `HEAD` 嵌套仓库，按有界预算（最多 **64 个**未跟踪目录 / **5 秒**）排除后重试；普通非 Git 目录诚实记录为 `non_git`。
- **取消复杂 Reflog 归因与直接 Diff 比较**：
  - 因 `写租约`（ADR 0006）已阻断同执行根目录并发写入，取消 512 条 `HEAD` Reflog 归因引擎；若轮次期间 `HEAD` 自身发生变化，诚实提示 `HEAD` 已变更并基于 `before -> after` 呈现真实树差异；零有效改动轮次立即回收临时隐藏 ref 并记录为 `empty`；
  - 只读 Diff 查询支持 `turn`（`before -> after`）与 `restore_preview`（当前工作区 -> `before`）两种模式，按 literal pathspec 分批执行。
- **逐文件外部修改冲突分级与单次调用恢复回滚**：
  - 恢复前须先经 `preview_checkpoint_restore` 按单轮（`turn`）或累计（`cumulative`）范围比对当前磁盘文件 blob hash 与目标结束快照 `after` blob hash，逐文件分级为 `safe`（默认勾选）、`external_modified`（默认保留）与 `unavailable`（禁选）（因 ADR 0007 已废除内置代码文件编辑，彻底移除 `unsaved_in_editor` 分级与编辑器未保存缓冲同步）；
  - 恢复执行前须先取得目标 `执行根目录` 的 `写租约` 并登记工作区拆除闸门与退出/更新屏障；写盘前实时复核 TOCTOU，未显式确认覆盖冲突项一律拒绝；写盘仅作用于用户确认子集（已存在文件经 `git restore --source=<before> --worktree -- <paths>` 且不带 `--staged`；新建文件经 `工作区路径边界` 校验后安全删除且不跟随符号链接或 NTFS junction），完整保留用户原有未提交改动与暂存区；
  - 取消 `agent.sqlite3` 中独立的恢复崩溃事务表、开机崩溃对账链与前端中断横幅；恢复写盘前捕获 `pre-restore` 隐藏 ref，单次调用写盘中途失败或超时立即使用 `pre-restore` 自动回滚，完成后清理临时保护引用。
- **统一公共 Git 执行器与进程树回收**：
  - 废除检查点模块私有的重复 `std::process::Command` 执行器，所有检查点 Git 子进程统一接入 `git` 模块公共执行器与统一进程树托管原语，杜绝超时后遗留孤儿 `git` 子进程锁死 `.git/index.lock`。
- **显形容量上界与批删回收策略**：
  - 执行前基线捕获超时 **5 秒**（`CHECKPOINT_BASELINE_TIMEOUT_MS = 5_000`），超时终止子进程树、记录 `skipped_timeout` 并放行 Provider 启动；
  - 单次 Git 捕获/恢复子进程超时 **30 秒**（`CHECKPOINT_GIT_OP_TIMEOUT_MS = 30_000`），超时终止子进程树并触发错误或 `pre-restore` 自动回滚；
  - 单线程检查点保留上限 **64 个**（`MAX_CHECKPOINTS_PER_THREAD = 64`），超出按最旧 FIFO 批删隐藏 ref 并将数据库记录标为 `pruned`；
  - 单个检查点摘要文件清单上限 **500 项**（`MAX_CHECKPOINT_FILES_SUMMARY = 500`），超限截断摘要数组但保留完整统计计数与 Git tree 恢复能力；
  - 单次检查点 Diff 输出上限 **8 MiB**（`CHECKPOINT_DIFF_MAX_BYTES = 8 * 1024 * 1024`），超限按合法 UTF-8 边界截断并追加 `\n\n[truncated]`；
  - 1.0 单基线同步移除 `turn_checkpoints.workspace_id` 传递冗余列（统一经 `thread_id` 关联 `threads` 获取，消除工作区合并后数据漂移）；删除线程或移除工作区时，经 `git update-ref --no-deref -z --stdin` 批量删除归属隐藏 ref，确保零残留。

## 权衡与后果

- 放弃私有对象库、磁盘持久化索引缓存、512 条 Reflog 归因与跨重启 SQLite 恢复事务表后，检查点后端从三路叠加的过度工程收敛为清晰可维护的轻量 Git 快照内核，同时消除 `.git/` 缓存目录触发的文件监听噪声与超时子进程孤儿锁死缺陷。
- 恢复写盘为本地十余毫秒原子期操作，极端整机断电场景不再提供跨重启中断恢复横幅，改由用户通过工作区 Git 状态检查或重新审视检查点处理。
