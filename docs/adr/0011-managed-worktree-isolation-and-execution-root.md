# 受管 Worktree 单一事实源、执行根目录寻址与并发写隔离

状态：已修订（坚守单一事实源与本机 Git CLI，取消跨工作区 16/64 硬拒收，补齐 .worktreeinclude、受信任 Setup 钩子与可选已合并分支清理）

同一本地 Git `工作区` 内支持多线程并行写入而不发生文件写入冲突，须同时确保跨线程的文件浏览与编辑、本地 Git 操作、集成终端与退出屏障保持清晰边界，并为检查点、远端交付、初始化引导与线程分叉提供统一的执行目录抽象。

因此确立以下四项跨层架构决策：

- **单一事实源持久化（不建独立 Worktree 登记表）**：
  - `agent.sqlite3` 的 `threads` 表定义可空 `worktree_path TEXT`（附归一化路径索引，用于按路径反查关联线程）与 `worktree_branch TEXT`（缓存最后已知分支名，随 Git 监听同步并支撑缺失后重建），**不新建**独立的 `managed_worktrees` 登记表；工作区重定位仅更新 `worktree_path IS NULL` 的主目录线程，绝不误改 Worktree 线程路径；
  - Worktree 存在状态、分支、HEAD、锁定状态（含创建期 `--lock --reason pamu-create-<id>` 崩溃标记）与 `prunable` 缺失态统一以本机 `git worktree list --porcelain -z` 与受管目录布局校验为唯一事实源；基准引用写入 Git 原生配置 `branch.<name>.pamu-merge-base`；进行中的创建任务与删除租约闸门仅驻留 Rust Runtime 内存（由退出屏障拦截创建中任务）。
- **可配置受管根目录、短路径两级布局与独立具名分支**：
  - 默认受管根为 `<Pamu 用户数据目录>/worktrees`，在 `settings.json` 定义 `worktreesDirectory` 与 `previousWorktreesDirectories`（变更目录后自动追加旧目录以持续识别既有受管 Worktree）；
  - 目录布局采用 `<worktreesRoot>/<8-hex>/<repoName>` 两级结构（控制 Windows 路径长度、保留真实仓库目录名且不受分支重命名影响）；受管身份判定严格要求命中任一受管根下精确两级路径、`.git` 为文件且 `git-common-dir` 回指源仓库、同时出现在 `git worktree list --porcelain -z` 中，绝不管理或误删用户手动创建的外部 worktree；
  - 新建受管 Worktree 从所选起点引用（本地/远端分支或当前 `HEAD`，不触发网络 fetch 且不切换主目录分支）创建独立具名分支（默认 `pamu/<8-hex>`，遇父/子 ref 命名空间碰撞降级为 `pamu-<8-hex>`，支持自定义分支名）；同时原生支持三态建线程策略（主目录 / 新建受管 Worktree / 复用已有受管 Worktree）。
- **统一 `执行根目录` 寻址接缝、并发 `写租约` 与显形上界**：
  - 扩展 `WorkspaceRoots`、文件/Git/终端等后端服务与前端状态，以经后端归属校验的 `(workspaceId, worktreePath?)` 唯一解析 `执行根目录`（前端绝不以任意裸路径绕过 `工作区路径边界`）；
  - 不同 `执行根目录` 拥有独立物理目录 `identity_key` 与 `repo_root`，天然允许并行写入轮次与各自本地 Git 写操作；共享同一 `执行根目录` 的多线程（主目录或复用同一受管 Worktree）继续受 ADR 0006 FIFO `写租约` 串行保护；仅跨 Worktree 共享仓库元数据的操作（`worktree add/remove/prune` 与共享 config 写入）按 `git_common_dir` 串行加锁；
  - 显形执行上界与取消冗余容量拦截：废除每次列表与创建时全跨工作区扫描计数的 **16 / 64** 硬拒收上限（不替用户一刀切拦截创建）；保留单次 `git worktree add` 超时 **120 秒**（超时或取消经受管进程树回收并解锁回滚未完成目录与新建分支）；内置终端（每执行根目录 **4 个活跃终端会话**，全局 **8 个**）按 `执行根目录` 独立隔离（已取消内置文件编辑，不再维护未保存编辑缓冲与 16 标签配额），同工作区内跨 Worktree 切线程无弹窗打断。
- **`.worktreeinclude` 忽略文件复制与受信任 Setup 初始化钩子**：
  - 新建受管 Worktree 完成后，依据仓库内 `.worktreeinclude` 规则在严格校验 `工作区路径边界` 后自动复制必要的被 `.gitignore` 忽略本地配置文件（如 `.env`）；
  - 支持在新建受管 Worktree 后自动调起仓库声明的 Setup 初始化脚本钩子，**统一在工作区内置终端中透明执行**（可实时观察输出并随时中断，绝不黑盒后台静默执行），执行前须通过 ADR 0015 SHA-256 声明摘要信任门禁首次确认。
- **同步删除闸门、Windows 安全拆除与可选分支清理**：
  - 移除受管 Worktree 统一经 Runtime 同步删除闸门串行校验：存在在途/排队轮次、正在创建或活跃终端会话时直接拒删并指明占用项（已取消内置文件编辑，无需检查未保存编辑缓冲）；存在未提交改动（含已暂存、未暂存与未跟踪文件，强制 `-c status.showUntrackedFiles=normal` 防配置绕过）或锁定/子模块时，非强制请求拒绝并返回结构化改动摘要，须用户二次确认强制丢弃后方可执行；
  - Windows 平台不将含 NTFS junction 的目录直接交给 `git worktree remove`，而是在全部安全校验通过后先删除工作区业务文件、最后删除 `.git`（删除失败时回写 `.git` 保持可重试，绝不跟随 junction 或符号链接），再从 `git_common_dir` 执行元数据清理；
  - 移除受管 Worktree **默认绝不删除 Git 本地分支**（仅创建取消或失败回滚时删除本次新建的临时分支），同时在拆除确认界面提供显式可选勾选框，允许用户按需顺手清理已合并至基准分支的本地分支；移除后关联线程保留并进入只读/缺失态，提供显式「从分支重建 Worktree」恢复入口。

## 权衡与后果

- 放弃独立 `managed_worktrees` 登记表、改以 `git worktree list` 与 `threads.worktree_path` 为单一事实源后，用户经外部终端切换分支、手动删除目录或应用异常退出均不会造成 SQLite 与 Git 状态长期漂移，异常遗留可通过一次实时对账可靠发现。
- 采用 `<8-hex>/<repoName>` 短路径布局叠加可配置 `worktreesDirectory` 与历史目录列表，既避免了默认用户数据盘空间瓶颈与 Windows 路径超长问题，又使构建工具与分支重命名场景长期稳定。
- 默认将移除 Worktree 与删除 Git 分支彻底解耦并仅按用户显式勾选可选清理已合并分支，同时补齐 `.worktreeinclude` 与内置终端内受信任 Setup 脚本执行，消除新建 Worktree 后缺 `.env` 或缺依赖无法运行的高频断层。
