# 工作区文件边界、本机 Git CLI 协同与统一 CodeView 渲染

状态：已接受（衔接 ADR 0001、ADR 0003 与 ADR 0006）

单机工作台提供文件树浏览、文件编辑、只读代码预览、Diff 查看与本地 Git 分支/暂存/提交闭环，须在路径安全边界、大文件性能、外部变更同步及并发写保护四个维度保持长期可维护性。

因此确立三项跨层架构决策：

- **单一 `工作区路径边界` 与 8 MiB 只读预览硬上界**：
  - 所有本地文件访问（`@` 工作区引用、文件树目录懒加载、路径搜索、只读预览与文件编辑）统一收口至 Rust 侧单一路径校验模块，强制 `realpath` 归属当前执行根目录并拦截绝对路径、路径穿越、越界或成环符号链接与 `.git` 元数据（含 Windows NTFS 尾点/尾空格、ADS 与 `GIT~1` 短名）；
  - 单文件与单文件 Diff 预览统一执行 **8 MiB** 硬上界，采用流式限量读取与容忍截断尾字节的 UTF-8 / NUL 二进制判定；超过 8 MiB 时截取安全前段纯文本（首 **256 KiB**）并提示经系统默认应用打开，不引入 PDF/Office 重型预览依赖。
- **本机 `git` CLI 子进程执行与并发防护**：
  - **受控进程调用**：不引入 `libgit2`/`gix` 等原生仓库库，全部 Git 读写统一经子进程调用本机 `git` CLI，继承用户 `.gitconfig`、钩子与仓库格式（含 linked worktree），强制清理继承的 `GIT_DIR`/`GIT_WORK_TREE` 等环境变量，并追加 `GIT_OPTIONAL_LOCKS=0`、`LANGUAGE=C`、`safe.bareRepository=explicit`、`core.longpaths=true` 与防配置干扰的 `git diff` 护栏参数（`diff.suppressBlankEmpty=false`、`--no-ext-diff`、`--no-textconv`、`--src-prefix=a/`、`--dst-prefix=b/`）；
  - **按文件暂存与子集提交**：聚焦按文件暂存与取消暂存（不提供按区块暂存），混合暂存与未暂存改动下 `stagedOnly` 子集提交通过临时 `GIT_INDEX_FILE` 精确提交而不污染工作区或其余暂存项；
  - **写租约互斥**：Git 只读查询随时放行；本地 Git 写操作按物理仓库串行以防 `index.lock` 冲突，并与 ADR 0006 的 `写租约` 互斥，活跃 Agent 写入轮次期间拦截同执行根目录的本地 Git 写操作并明确提示；
  - **事件监听与懒加载**：外部变更同步由 Rust 侧 `notify` 监听 `git_dir` / `common_dir` 元目录（300 ms 防抖，忽略 `objects/`、`logs/`、`*.lock`），叠加窗口获焦、轮次终态与手动刷新；文件树按展开目录懒加载并仅监听已展开目录。
- **统一 `@pierre/diffs` `<CodeView>` 与 `highlights` WASM 词法引擎**：代码只读预览与文件 Diff 统一复用 `@pierre/diffs` `<CodeView>`（`type: "file"` / `type: "diff"`），启用 `preferredHighlighter: "highlights"` 与共享 `WorkerPoolManager`（2–6 线程，空闲 30 秒回收，`tokenizeMaxLineLength: 1_000`）；超过高行数阈值的单文件或 Diff 通过 `tokenizeMaxLength: 0` 关闭语法高亮并保留同一虚拟化视图，无需维护第二套手写 Diff 渲染器。

## 权衡与后果

- 相比引入 `libgit2` 嵌入式库，调用本机 `git` CLI 依赖用户系统已安装 `git`（缺失时降级为纯文件浏览并明确提示），但消除了 C-FFI 跨平台构建风险，且与用户终端内的 `git` 行为、hooks、换行符规则及 worktree 语义完全一致。
- 放弃按区块（Hunk）暂存并聚焦按文件暂存后，本地提交语义、后端命令面与前端 Diff 视图显著简化。
- 采用 `<CodeView>` + `highlights` 统一承接代码预览与 Diff，避免整文件同步比对与正则高亮导致的内存开销，降低长文件场景下的主线程阻塞。
