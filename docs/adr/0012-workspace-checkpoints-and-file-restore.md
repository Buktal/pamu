# 工作区检查点、隐藏 Git Ref 捕获与安全文件恢复

状态：已接受（衔接 ADR 0003、ADR 0006、ADR 0007 与 ADR 0011）

面向 `执行根目录`（工作区主目录或受管 Worktree）内可能写入的 Agent `轮次`，Pamu 须提供可验证的执行边界快照与预览后文件恢复能力，在用户原有未提交改动、Agent 本轮改动与外部后续改动三方共存时精准还原确认范围，并在恢复中断或进程崩溃时回到明确可处理状态。

因此确立以下五项跨层架构决策：

- **隐藏 Git Ref 零污染捕获与复用索引**：
  - 对可能写入的轮次（`ask`、`auto_edit`、`full_access`），在进入 Provider 执行前与轮次到达终态后，经隔离临时 `GIT_INDEX_FILE`、私有临时对象目录（`GIT_OBJECT_DIRECTORY` + `GIT_QUARANTINE_PATH` + `GIT_ALTERNATE_OBJECT_DIRECTORIES`）、持久化落盘配置（`core.fsync=objects,reference`，Windows/macOS 追加 `core.fsyncMethod=batch`，Windows 追加 `core.longpaths=true`）与固定提交身份（`Pamu Checkpoint <checkpoint@pamu.local>`）生成快照提交，仅发布至隐藏引用 `refs/pamu/checkpoints/<threadId>/<turnId>/{before,after}` 与 `refs/pamu/checkpoints/<threadId>/pre-restore/<txId>`，绝不触碰用户真实 Git index、`HEAD`、分支或 reflog；
  - 若 `git add -A` 遇未提交的无 `HEAD` 嵌套仓库，按有界预算（最多 **64 个**未跟踪目录 / **5 秒**）排除后重试；临时捕获索引按 `(gitCommonDir, scopeHash, executionRootHash)` 复用并校验转换配置与 `.gitattributes` 指纹，失配时全量重建；普通非 Git 目录诚实记录为 `non_git`，不做静默 `git init` 或磁盘占用不可控的全目录拷贝。
- **HEAD Reflog 归因过滤与检查点 Diff 查询**：
  - 计算 `before -> after` 变更清单时，若轮次期间 `HEAD` 发生移动（如 `git pull` / `rebase` / `checkout`），扫描最多 **512 条** `HEAD` reflog 与远端跟踪 reflog，区分本地自建提交与上游导入提交，仅保留本轮自写、工作树差异与合并冲突解决路径，剔除纯上游导入文件；零有效改动轮次立即回收临时隐藏 ref 并记录为 `empty`；
  - 只读 Diff 查询支持 `turn`（`before -> after`）与 `restore_preview`（当前工作区 -> `before`）两种模式，按 literal pathspec 分批执行。
- **逐文件外部修改冲突分级与精准工作树恢复**：
  - 恢复前须先经 `preview_checkpoint_restore` 按单轮（`turn`）或累计（`cumulative`）范围比对当前磁盘文件 blob hash、目标结束快照 `after` blob hash 与桌面宿主同步的编辑器未保存缓冲清单，逐文件分级为 `safe`（默认勾选）、`external_modified`（默认保留）、`unsaved_in_editor`（默认保留）与 `unavailable`（禁选）；
  - 恢复执行前须先取得目标 `执行根目录` 的 `写租约` 并登记工作区拆除闸门与退出/更新屏障；写盘前实时复核 TOCTOU，未显式确认覆盖冲突项一律以 `checkpoint_conflict_confirmation_required` 拒绝；写盘仅作用于用户确认子集（已存在文件经 `git restore --source=<before> --worktree -- <paths>` 且不带 `--staged`；新建文件经 `工作区路径边界` 校验后安全删除且不跟随符号链接或 NTFS junction），完整保留用户原有未提交改动与暂存区。
- **恢复事务持久化与崩溃重启对账**：
  - 在 `agent.sqlite3` 维护 `turn_checkpoints` 与 `checkpoint_restore_txs` 表及索引；恢复写盘前先捕获隐藏 `pre-restore` ref 并落库 `applying` 事务；写盘中途失败立即用 `pre-restore` 逆序回滚并记 `rolled_back`；
  - 若进程崩溃重启，`Store::open` 启动对账自动将遗留 `turn_checkpoints.status = 'capturing'` 结算为 `error`，将遗留 `checkpoint_restore_txs.status = 'applying'` 结算为 `interrupted` 并保留 `pre-restore` ref，供用户显式回退到恢复前状态或确认清除提示。
- **显形容量上界与批删回收策略**：
  - 执行前基线捕获超时 **5 秒**（`CHECKPOINT_BASELINE_TIMEOUT_MS = 5_000`），超时终止子进程树、记录 `skipped_timeout` 并放行 Provider 启动；
  - 单次 Git 捕获/恢复子进程超时 **30 秒**（`CHECKPOINT_GIT_OP_TIMEOUT_MS = 30_000`），超时终止子进程树并触发错误或 `pre-restore` 自动回滚；
  - 单线程检查点保留上限 **64 个**（`MAX_CHECKPOINTS_PER_THREAD = 64`），超出按最旧 FIFO 批删隐藏 ref 并将数据库记录标为 `pruned`；
  - 单仓库临时捕获索引缓存上限 **16 个**（`MAX_CAPTURE_INDEXES_PER_REPO = 16`）且空闲 **14 天**过期，捕获保存时按 LRU 与 TTL 自动清扫；
  - 单个检查点摘要文件清单上限 **500 项**（`MAX_CHECKPOINT_FILES_SUMMARY = 500`），超限截断摘要数组但保留完整统计计数与 Git tree 恢复能力；
  - 单次检查点 Diff 输出上限 **8 MiB**（`CHECKPOINT_DIFF_MAX_BYTES = 8 * 1024 * 1024`），超限按合法 UTF-8 边界截断并追加 `\n\n[truncated]`；
  - 删除线程或移除工作区时，经 `git update-ref --no-deref -z --stdin` 批量删除归属隐藏 ref 并清理对应临时捕获索引，确保零残留。

## 权衡与后果

- 以隐藏 Git ref 替代全目录副本或外部快照数据库，既复用 Git 内容寻址去重避免磁盘膨胀，又能覆盖外部 Agent CLI 与 Shell 命令的文件副作用，同时零污染用户的 `git status`、`git log` 与暂存区。
- 拒绝为非 Git 目录做静默 `git init` 或无忽略规则的全量目录拷贝，换取可预测的磁盘边界与对用户目录结构的零侵入；对非 Git 目录诚实展示 `non_git` 状态。
- 恢复仅作用于工作区文件而不修改线程对话历史或原生会话，使全部原生集成与通用 ACP Provider 具备一致的恢复语义，并可被线程分叉与编辑重发等流程直接复用。
