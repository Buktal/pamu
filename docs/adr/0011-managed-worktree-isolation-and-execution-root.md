# ADR 0011 · 受管 Worktree 单一事实源、执行根目录与并发写隔离

- **Status**: Revised
- **Scope**: `core/runtime/src/worktrees/`、`core/runtime/src/workspace/`
- **Context**: 同一 Git 工作区需支持多线程并行写入互不冲突，并向文件/Git/PR/检查点/终端/分叉暴露统一物理根目录抽象。

## Decision & Invariants

- **SSOT 持久化**：`threads` 存 `worktree_path TEXT`（可空，归一化索引）与 `worktree_branch TEXT`（缓存最后分支名）；工作区重定位仅改 `worktree_path IS NULL` 线程。存在态、分支、HEAD、锁定态（含创建期 `--lock --reason pamu-create-<id>` 标记）与 `prunable` 以 `git worktree list --porcelain -z` 与受管布局为唯一事实源。基准引用写 `branch.<name>.pamu-merge-base`；创建任务与删除租约闸门仅驻内存（创建纳入退出屏障）。
- **可配置根与两级布局**：默认 `<home>/.pamu/worktrees`（无法解析主目录时回退 `<data_dir>/.pamu/worktrees`）；`settings.json` 维护基准目录 `worktreesDirectory`（固定拼接 `.pamu/worktrees` 后缀）与 `previousWorktreesDirectories`。受管判定须同时命中：任一受管根下精确两级 `<root>/<8-hex>/<repoName>`、`.git` 为文件且 `git-common-dir` 回指源仓库、出现于 `git worktree list --porcelain -z`。新建分支从所选起点（不 fetch、不切主目录）创建（默认 `pamu/<8-hex>`，碰撞降级 `pamu-<8-hex>`）。支持三态策略：主目录 / 新建 / 复用。
- **统一 `ExecutionRoot` 与独立运行**：全链路按后端校验的 `(workspaceId, worktreePath?)` 寻址（禁前端裸路径）。不同根与同根多线程均可自由并行运行与操作 Git，跨 Worktree 共享仓库元数据（`add/remove/prune`/config）按 `git_common_dir` 串行锁。保留 `git worktree add` `120 s` 超时（取消/超时杀树解锁回滚目录与临时分支）；终端全局保护水位见 ADR 0008。
- **`.worktreeinclude` 与 Setup 钩子**：创建后按 `.worktreeinclude` 复制被忽略本地文件（边界校验，禁跟随 symlink）；Setup 钩子在内置终端透明执行（可中断），由工作区级 `auto_run_worktree_setup` 布尔偏好控制——首次触发时做一次性简单确认并提供「本工作区自动运行 Setup」勾选，开启后后续建 Worktree 直接自动执行，不以逐字符 SHA-256 摘要吊销。
- **同步删除闸门与 Windows 安全拆除**：
  - 仅在途轮次或创建中拒删；不再因打开的终端会话报 `worktree_busy` 拒删，删除确认中告知受影响终端数并在拆除目录前自动关闭该 Worktree 绑定的全部终端（防止 Windows 句柄占用）。未提交改动（强制 `-c status.showUntrackedFiles=normal`）、锁定或子模块须二次确认强制丢弃。
  - Windows 不将含 NTFS junction 目录交 `git worktree remove`：先删业务文件、最后删 `.git`（失败回写 `.git` 保可重试，禁跟随 junction/symlink），再清 `git_common_dir` 元数据。
  - 默认保留本地分支（仅创建回滚删临时分支）；确认框可选清理已合并分支。移除后线程保留为只读/缺失态，提供「从分支重建 Worktree」。

## Rejected & Trade-offs

- **Rejected**: 独立 `managed_worktrees` 登记表；跨工作区 `16 / 64` 硬拒收上限；跨 Worktree 切线程弹窗打断。
- **Trade-off**: 跨平台须在 Rust 封装层处理 Windows junction 与长路径差异。
