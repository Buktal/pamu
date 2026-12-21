# 受管 Worktree 单一事实源、执行根目录寻址与并发写隔离

状态：已修订

## 背景

同一本地 Git 工作区需支持多线程并行写入而不互冲突，同时保持文件浏览、本地 Git、集成终端与退出屏障边界清晰，并为检查点、远端交付、初始化引导与线程分叉提供统一执行目录抽象。

## 决策

- **单一事实源持久化（无独立登记表）**：`threads` 表保存可空 `worktree_path TEXT`（归一化路径索引）与 `worktree_branch TEXT`（缓存最后已知分支名，随 Git 监听同步并支撑缺失重建），不建独立 `managed_worktrees` 登记表；工作区重定位仅更新 `worktree_path IS NULL` 的主目录线程。存在态、分支、HEAD、锁定态（含创建期 `--lock --reason pamu-create-<id>` 崩溃标记）与 `prunable` 缺失态以 `git worktree list --porcelain -z` 与受管布局校验为唯一事实源；基准引用写入 `branch.<name>.pamu-merge-base`；创建中任务与删除租约闸门仅驻 Runtime 内存（创建中任务纳入退出屏障）。
- **可配置受管根与两级布局**：默认受管根为 `<Pamu 用户数据目录>/worktrees`，`settings.json` 记录 `worktreesDirectory` 与 `previousWorktreesDirectories`（变更时自动追加旧目录）。布局固定为 `<worktreesRoot>/<8-hex>/<repoName>`。受管判定须同时满足：命中任一受管根下精确两级路径、`.git` 为文件且 `git-common-dir` 回指源仓库、出现在 `git worktree list --porcelain -z` 中（绝不管理或误删外部 worktree）。新建分支从所选起点引用（本地/远端分支或当前 `HEAD`，不 fetch、不切主目录分支）创建独立具名分支（默认 `pamu/<8-hex>`，ref 碰撞降级 `pamu-<8-hex>`，支持自定义）。支持三态建线程策略（主目录 / 新建受管 Worktree / 复用已有受管 Worktree）。
- **统一执行根目录与并发写租约**：`WorkspaceRoots`、后端服务与前端状态统一以经后端校验的 `(workspaceId, worktreePath?)` 解析执行根目录，禁止前端以裸路径绕过边界。不同执行根目录拥有独立 `identity_key` 与 `repo_root`，允许并行写入轮次与各自本地 Git 写操作；同执行根目录共享 ADR 0006 FIFO 写租约；跨 Worktree 共享仓库元数据（`worktree add/remove/prune` 与共享 config 写入）按 `git_common_dir` 串行加锁。不设跨工作区 `16 / 64` 硬拒收上限；保留 `git worktree add` **120 秒**超时（超时或取消经进程树回收并解锁回滚目录与新建分支）；终端按执行根目录隔离（每根 **4 个**活跃会话，全局 **8 个**）；同工作区跨 Worktree 切线程无弹窗打断（无未保存编辑缓冲与 16 标签配额）。
- **`.worktreeinclude` 与 Setup 钩子**：创建完成后依据 `.worktreeinclude` 在校验路径边界后自动复制必要被 `.gitignore` 忽略本地配置文件（如 `.env`）；支持在内置终端透明执行仓库声明的 Setup 初始化钩子（实时可见、可随时中断，不黑盒静默执行），执行前须通过 ADR 0015 SHA-256 声明摘要信任门禁首次确认。
- **同步删除闸门、Windows 拆除与可选分支清理**：
  - 存在在途/排队轮次、正在创建或活跃终端时直接拒删并指明占用项；存在未提交改动（含已暂存、未暂存与未跟踪，强制 `-c status.showUntrackedFiles=normal` 防配置绕过）或锁定/子模块时，非强制请求拒绝并返回结构化摘要，须二次确认强制丢弃。
  - Windows 不将含 NTFS junction 目录直接交给 `git worktree remove`：全部校验通过后先删业务文件、最后删 `.git`（失败时回写 `.git` 保持可重试，不跟随 junction 或符号链接），再从 `git_common_dir` 清理元数据。
  - 默认绝不删除本地 Git 分支（仅创建取消或失败回滚时删本次新建临时分支）；拆除确认界面提供可选勾选，允许按需清理已合并至基准分支的本地分支。移除后关联线程保留并进入只读/缺失态，提供「从分支重建 Worktree」恢复入口。

## 权衡

- **收益**：以 `git worktree list` 与 `threads.worktree_path` 为单一事实源，外部切分支、手动删目录或异常退出均不致状态长期漂移；短路径叠加可配置根目录与历史目录避开空间瓶颈与 Windows 长路径问题；默认解耦分支删除并补齐 `.worktreeinclude` 与透明 Setup 钩子，消除新建 Worktree 缺 `.env`/依赖的断层。
