# 工作区文件边界、本机 Git CLI 协同与统一 CodeView 只读预览

状态：已修订（废除内置代码文件编辑与 CodeMirror 6，聚焦纯只读预览与外部 IDE 打开，引入 ripgrep 全文检索与统一防抖监听）

单机工作台提供文件树浏览、跨文件全文搜索、只读代码/Markdown/图片预览、Diff 查看与本地 Git 分支/暂存/提交闭环，须在路径安全边界、大文件性能、外部变更同步及并发写保护四个维度保持长期可维护性，同时将重编辑能力聚焦于用户的外部 IDE。

因此确立三项跨层架构决策：

- **单一 `工作区路径边界`、纯只读预览（退场内置文件编辑）与全文检索**：
  - 统一接入 ripgrep 官方 Rust 库（`ignore` + `grep-searcher`）替代手写 `.gitignore` 与硬编码目录扫描，在严格遵守 Rust 侧单一 `工作区路径边界`（`realpath` 归属校验、拦截绝对路径、路径穿越、越界或成环符号链接与 `.git` 元数据含 Windows NTFS 尾点/尾空格、ADS 与 `GIT~1` 短名）的前提下，统一承接 `@` 工作区引用、文件树懒加载、路径搜索与**跨文件代码正文全文检索（Grep）**（扫描 `.mcp.json`、`.env` 等配置点文件时显式配置 `.hidden(false)`）；
  - **废除内置代码文件编辑并保持纯只读浏览**：右侧面板定位为「文件树 + 全文检索 + 统一只读预览 + Git Diff」，**彻底移除内置代码文件编辑、CodeMirror 6 全家桶、后端 `write.rs` CAS 写与前端未保存缓冲状态链（`file-editor/`、`unsaved-guard/`、`unsaved_buffers` 跨层同步与 16 MiB 脏字节预算）**；单文件与单文件 Diff 只读预览统一执行 **8 MiB** 硬上界（流式限量读取，超限截取首 **256 KiB** 并提示经外部编辑器打开）；
  - **只读预览缓存边界**：全局保留至多 **64 个文件标签**，超限按 LRU 关闭最旧标签；缓存预览负载至多 **32 MiB**，超限按 LRU 回收非当前预览内容并在选择时重新读取；读取串行执行，待处理队列至多 **64 项**，关闭或淘汰标签时取消其待处理读取；不设置执行根目录级编辑标签配额；
  - 补齐**外部 IDE（VS Code / Cursor / Zed / JetBrains / 系统默认）一键打开**（记录偏好 `preferredExternalEditor`），以及在 SQLite `workspaces` 表持久化工作区级默认实例、模型与权限模式预设（`default_instance_id`、`default_model_id`、`default_permission_mode`）。
- **本机 `git` CLI 子进程协同与 `notify-debouncer-full` 统一监听**：
  - **受控进程调用**：不引入 `libgit2`/`gix` 等原生仓库库，全部 Git 读写统一经公共子进程执行器（受 `process-wrap` 与全仓禁裸 `Command::new` 门禁保护）调用本机 `git` CLI（继承用户 `.gitconfig`、hooks 与 linked worktree，清洗 `GIT_DIR`/`GIT_WORK_TREE` 并追加 `GIT_OPTIONAL_LOCKS=0`、`LANGUAGE=C`、`safe.bareRepository=explicit`、`core.longpaths=true` 与 `git diff` 护栏参数），并以 `tempfile` 与 `lru` 替代手写临时索引守卫与手写仓库 LRU 缓存；
  - **按文件暂存、子集提交与高频本地操作**：聚焦按文件暂存与取消暂存，混合暂存下 `stagedOnly` 子集提交通过临时 `GIT_INDEX_FILE` 精确提交；补齐高频本地 Git 操作（`discard`、`stash`、`fetch`、`pull`）；
  - **写租约互斥**：Git 只读查询随时放行；本地 Git 写操作按物理仓库串行并受 ADR 0006 `写租约` 互斥保护；
  - **统一共享防抖监听**：目录监听与 `.git` 元目录监听统一迁至成熟库 **`notify-debouncer-full`**（借助内置 `FileIdCache` 缝合 Windows 拆分重命名事件），在其外层统一包裹 **`MAX_WAIT_MS = 2000`** 防饥饿强制刷新上限（因 `notify-debouncer-full` 自身不带 `maxWait`），严格忽略 `worktrees/`、`objects/`、`logs/` 与 `*.lock`；**彻底删除 `watcher_identity.rs`（含手写 `unsafe` Win32 目录句柄 FFI）**，目录监听仅负责向界面发送刷新通知，安全边界统一由读取入口的 `工作区路径边界` 保障。
- **统一 `@pierre/diffs` `<CodeView>` 与 `highlights` 共享 Worker 池**：代码只读预览与文件 Diff 统一复用 `@pierre/diffs` `<CodeView>`（`type: "file"` / `type: "diff"`），启用 `preferredHighlighter: "highlights"` 与共享 `WorkerPoolManager`（2–6 线程，空闲 30 秒回收，`tokenizeMaxLineLength: 1_000`），并随包裁剪语言/主题子集以控制 Worker 体积；超过高行数阈值的单文件或 Diff 通过 `tokenizeMaxLength: 0` 关闭语法高亮并保留同一虚拟化视图，无需维护第二套手写 Diff 渲染器。

## 权衡与后果

- 退场内置代码文件编辑、卸载 CodeMirror 6 并拆除跨退出/更新/Worktree/检查点四模块的 `unsaved_buffers` 协同链后，全仓大幅减重并实现前端单一编辑器技术栈，代价是用户需修改源码或全局规则文件时通过外部 IDE 一键打开编辑保存（Pamu 监听自动刷新）。
- 采用 `ignore` + `grep-searcher` 与 `notify-debouncer-full`（配外层 `maxWait` 定时上限）替代手写目录遍历、`.gitignore` 解析与 Win32 目录身份 FFI，消除了伪刷新风暴、漏网忽略与冗余 `unsafe` 代码，并补齐跨文件全文搜索与高频本地 Git 操作。
