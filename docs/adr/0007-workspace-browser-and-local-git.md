# 工作区文件边界、本机 Git CLI 协同与统一 CodeView 只读预览

状态：已修订

## 背景

工作区文件浏览、全文搜索、只读预览、Diff 与本地 Git 闭环需在路径安全、大文件性能、监听防抖与并发写保护上长期可维护，同时将重代码编辑聚焦于用户外部 IDE。

## 决策

- **单一工作区路径边界与全文检索**：接入 ripgrep 官方 Rust 库（`ignore` + `grep-searcher`）替代手写 `.gitignore` 与目录扫描，统一承接 `@` 引用、文件树懒加载、路径搜索与跨文件全文检索（Grep）；扫描 `.mcp.json`、`.env` 等点文件显式设 `.hidden(false)`。边界由 Rust 执行 `realpath` 归属校验，拦截绝对路径、路径穿越、越界/成环符号链接与 `.git` 元数据（含 Windows NTFS 尾点/尾空格、ADS 与 `GIT~1` 短名）。
- **纯只读预览（无内置代码编辑）**：右侧面板聚焦「文件树 + 全文检索 + 只读预览 + Git Diff」，不设内置代码编辑器、CodeMirror 6、后端 CAS 写及前端未保存缓冲链。单文件与单文件 Diff 预览上限 **8 MiB**（流式限量读取，超限截取首 **256 KiB** 并提示经外部编辑器打开）。支持外部 IDE（VS Code / Cursor / Zed / JetBrains / 系统默认）一键打开并记录 `preferredExternalEditor`。SQLite `workspaces` 表持久化工作区默认预设（`default_instance_id`、`default_model_id`、`default_permission_mode`）。
- **只读预览缓存边界**：全局至多 **64 个文件标签**（LRU 关最旧），预览负载上限 **32 MiB**（LRU 回收非当前内容，选中重载）；读取串行执行，待处理队列上限 **64 项**（关闭或淘汰标签时取消对应读取）；不设执行根目录级编辑标签配额。
- **本机 `git` CLI 与统一防抖监听**：不引入 `libgit2`/`gix`，全部 Git 读写经公共子进程执行器（`process-wrap` 与禁裸 `Command::new` 门禁）调用本机 `git` CLI（继承 `.gitconfig`、hooks 与 linked worktree；清洗 `GIT_DIR`/`GIT_WORK_TREE`，追加 `GIT_OPTIONAL_LOCKS=0`、`LANGUAGE=C`、`safe.bareRepository=explicit`、`core.longpaths=true` 与 `git diff` 护栏），以 `tempfile` 与 `lru` 替代手写临时索引守卫与 LRU。支持按文件暂存/取消暂存、混合暂存 `stagedOnly` 子集提交（临时 `GIT_INDEX_FILE`）与 `discard`/`stash`/`fetch`/`pull`。Git 只读随时放行；写操作按物理仓库串行并受 ADR 0006 写租约互斥保护。目录与 `.git` 监听统一使用 `notify-debouncer-full`（`FileIdCache` 缝合 Windows 拆分重命名）并外包 `MAX_WAIT_MS = 2000` 防饥饿上限，忽略 `worktrees/`、`objects/`、`logs/`、`*.lock`；无手写 Win32 目录句柄 FFI，安全边界由读取入口保障。
- **统一 `@pierre/diffs` `<CodeView>`**：代码预览与 Diff 共用 `<CodeView>`（`type: "file"` / `type: "diff"`），启用 `preferredHighlighter: "highlights"` 与共享 `WorkerPoolManager`（2–6 线程、30 秒空闲回收、`tokenizeMaxLineLength: 1_000`）并裁剪语言/主题子集；超高行数设 `tokenizeMaxLength: 0` 关闭高亮并保留同一虚拟化视图。

## 权衡

- **收益**：退场内置编辑与 CodeMirror 6 大幅减重并实现单编辑器栈；标准库消除伪刷新风暴、漏网忽略与冗余 `unsafe` 代码，补齐全文检索与高频本地 Git。
- **代价**：修改源码或全局规则需跳转外部 IDE 编辑保存（保存后由文件监听自动刷新）。
