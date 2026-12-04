# CodeRecall

<p align="center">
  <strong>🧵 为 AI Agent 精心编织的代码库上下文引擎</strong>
</p>

<p align="center">
  <em>Semantic Code Retrieval for AI Agents — Hybrid Search • Graph Expansion • Token-Aware Packing</em>
</p>

> **致谢**：本项目基于 [hsingjui/ContextWeaver](https://github.com/hsingjui/ContextWeaver) 修改和扩展而来。衷心感谢原作者 [hsingjui](https://github.com/hsingjui) 的开创性工作与开源精神，为 CodeRecall 打下了坚实基础。我们将在此基础上持续演进，为 AI 辅助编码社区提供更完善的代码库上下文检索体验。

---

**CodeRecall** 是一个面向 AI 代码助手的语义检索引擎。它把代码库索引成可检索的语义上下文，并通过混合搜索（向量 + 词法）、上下文扩展和 Token 感知打包，把更完整、更相关的代码片段交给 LLM。

<p align="center">
  <img src="docs/architecture.png" alt="CodeRecall 架构概览" width="800" />
</p>

## ✨ 核心特性

- **混合检索**：向量召回理解语义，FTS 召回匹配函数名、类名等精确术语，并通过 RRF 融合。
- **AST 语义分片**：主包内置 JavaScript、Python、Go，其余 10 门语言插件（TypeScript、Kotlin、Java、Rust、C、C++、C#、PHP、Ruby、Swift）通过 `optionalDependencies` 随主包默认自动安装与加载；未安装或未支持语言自动回退为纯文本分片。
- **上下文扩展**：支持同文件邻居、面包屑补全、导入文件扩展，减少只命中孤立片段的问题。
- **Token 感知打包**：合并相邻片段，控制上下文预算，避免输出过散或过长。
- **CLI + MCP 双入口**：既能作为命令行工具独立检索，也能作为 MCP Server 接入 Claude、Codex 等客户端。
- **本地 Embedding**：可选用本机 CPU 模型做向量化。默认仍走远程 API；切换模型后，下一次索引会按向量空间自动重建。

## 📦 安装

### 环境要求

- Node.js >= 20 且 < 25（推荐 Node.js 22 LTS，Node 24 可用）
- npm >= 10

### 安装主包

```bash
npm install -g @alistar.max/coderecall
```

### 默认语言支持（开箱即用）

安装主包后，下列语言默认具备 AST 分片能力，无需再手动逐个安装语言插件：

- **主包内置**：JavaScript、Python、Go
- **默认可选插件（随主包自动安装加载）**：TypeScript、Kotlin、Java、Rust、C、C++、C#、PHP、Ruby、Swift

> 10 个语言插件通过主包的 `optionalDependencies` 自动安装与发现，保持独立包边界并按需惰性加载。其中 `tree-sitter-kotlin` 当前上游未提供预编译二进制，若用户本机缺少 C++ 编译工具，npm/pnpm 会自动跳过该可选包而不阻断主包安装，对应语言自动回退为纯文本分片（仍可正常索引与搜索）。
> 如在特殊隔离环境中需要单独补装某门语言，也可执行 `npm install -g @alistar.max/coderecall-lang-<lang>`。

## ⚙️ 初始化配置

```bash
coderecall init
# 或使用别名
cr init
```

初始化后编辑 `~/.coderecall/.env`，填写 6 个必需变量：

> **API Key 获取**：推荐到 [硅基流动（SiliconFlow）](https://cloud.siliconflow.cn/me/account/ak) 注册账户，完成实名认证 创建免费的 Key 就可以了。用量较大时可认证多个账户，每个账户创建一个Key，利用 `逗号分隔` 实现请求级轮转，避免触发频率限制。

```env
# Embedding API（必需）
EMBEDDINGS_API_KEYS=your-embedding-api-key
EMBEDDINGS_BASE_URL=https://api.siliconflow.cn/v1/embeddings
EMBEDDINGS_MODEL=BAAI/bge-m3

# Reranker API（必需）
RERANK_API_KEYS=your-reranker-api-key
RERANK_BASE_URL=https://api.siliconflow.cn/v1/rerank
RERANK_MODEL=BAAI/bge-reranker-v2-m3
```

其它可选变量（向量维度、本地模型、索引/限流档位、包含/忽略模式、多 Key 轮转、旧变量兼容等）详见 `docs/developer/developer-guide.md` 的"环境变量配置参考"小节。

本地向量化走 CPU，不替换现有远程配置。在 `~/.coderecall/.env` 里设置 `EMBEDDINGS_PROVIDER=local` 后执行：

```bash
coderecall model list
coderecall model install qwen3-embedding-0.6b
coderecall model use qwen3-embedding-0.6b
```

可选模型还有 `embeddinggemma-300m` 和 `jina-embeddings-v2-base-code`。Reranker 仍然使用远程 API。切换向量空间后，下一次索引会自动重建。

## 📖 使用方法

CodeRecall 提供两种使用方式，可根据你的 个人习惯 选择，推荐：Skill方式，更省 Token。

### 方式一：Skill 加载(✊推荐)

1. 将**整个** `skills/coderecall-search/` 目录（包含 `SKILL.md` 与 `scripts/coderecall-search.mjs`，不要只复制单个 `SKILL.md`）复制到用户目录的 `~/.claude/skills/` 或 `~/.codex/skills/` 下（其他工具类似 `skills` 目录即可）。

2. [可选] 在项目或全局 `CLAUDE.md` / `AGENTS.md` 中添加引导提示词：

```markdown
`coderecall-search` 是本地代码库语义检索的默认优先工具（通过 `scripts/coderecall-search.mjs` 守护脚本调用，内置 30 秒硬超时、超时自动转后台建索引与失败自动退化）：

**✅ 必须优先使用**：

- 探索性搜索，或**虽已知模块/包目录但不知道具体实现文件**（不要先用 `find` / `ls` 列目录盲猜）
- 用自然语言描述要找的逻辑（如「XX核心流程」「XX事件处理」「提示词拼装链路」）
- 需要跨文件、跨目录（含配置/资源模板）追踪调用链

**❌ 仅以下情况跳过**：

- 已知**单个精确文件路径**，可直接读取
- 只需精确字面量/符号匹配（用 `rg` / `grep` 更快）
- 任务本身就是要查看完整目录树
- 本会话该仓库已触发超时熔断或已确认工具不可用
```

### 方式二：MCP 集成(不推荐)

> ⚠️ **已知限制**：MCP 模式下为长驻进程，其 VectorStore/Indexer 按 `projectId` 缓存的资源无容量上限。若同一 MCP 进程持续服务多个不同仓库，缓存会随项目数单调增长，可能导致连接数和内存占用不可预测。详见 `docs/developer/cache-and-lock-refactor-design-2026-06-02.md`。
>
> 当前更推荐使用 **CLI 模式**（每次调用独立短生命周期进程，不存在此问题）。

在 MCP 客户端（Claude、Codex、OpenCode 等）中配置 CodeRecall 作为 MCP Server，获得 `codebase-retrieval` 工具的完整检索能力。

**Claude / OpenCode 配置：**

```json
{
  "mcpServers": {
    "@alistar.max/coderecall": {
      "command": "coderecall",
      "args": ["mcp"]
    }
  }
}
```

**Codex CLI 配置**（`~/.codex/config.toml`）：

```toml
[mcp_servers."@alistar.max/coderecall"]
type = "stdio"
command = "coderecall"
args = ["mcp"]
startup_timeout_sec = 20
tool_timeout_sec = 30
```

### Skill vs MCP：自动增量更新与选型说明

无论走 Skill / CLI 的 `coderecall search` 还是 MCP 的 `codebase-retrieval`，两者共用同一检索入口（`handleCodebaseRetrieval` → `ensureIndexed()`）：**每次检索前都会按文件 xxhash 自动执行增量索引**（首次完整建库，后续仅更新变更文件），日常开发无需每次手动提前更新。两者**均无后台文件监听（file watcher）或定时轮询更新**。

| 对比维度 | Skill（`coderecall-search.mjs`） | MCP（`coderecall mcp`） |
| :--- | :--- | :--- |
| **增量更新时机** | **每次检索前自动增量**（按 xxhash 识别变更） | **完全一致**：每次工具调用前自动增量 |
| **后台监听 / 定时更新** | 无 | **也无**（不会在写代码时静默更新） |
| **首次全量 / 大批量变更容错** | **更稳**：内置 30 秒硬超时，超时后自动在后台脱钩执行 `coderecall index` 并立即降级原生工具，不阻塞对话 | **易阻塞**：无自动切后台降级，大改动时会阻塞当前工具调用直到客户端超时 |
| **启动与上下文开销** | 按需触发，不常驻占用上下文；每次调用有数百毫秒子进程冷启动 | 进程常驻、无子进程冷启动，但工具 Schema 每轮常驻上下文 |

**何时建议手动跑一次 `coderecall index .` 预热？**
- **首次接入超大仓库**、**切换 Embedding 模型 / 向量空间**，或**切换分支一次变动数百上千个文件**时，建议先手动跑一次 `coderecall index .` 预热，避免首查等待或触发超时降级；
- 如果希望在提交代码、`git pull` 或切分支后自动在后台补齐索引（完全不阻塞日常 Git 操作），可按下面方式挂载异步 Git Hook。

### 可选：Git Hook 后台异步自动索引（不阻塞提交）

#### 方式一：复制提示词让 AI 助手自动配置（推荐）

直接复制下面这段提示词发给当前仓库里的 AI 编程助手（Claude Code / Codex / Cursor / Antigravity 等），它会自动适配你的仓库 Hook 目录、Node 环境（fnm/nvm/volta）与已有 Hook，安全完成配置：

```text
请帮我为当前 Git 仓库配置「CodeRecall 后台异步自动索引」Git Hooks（至少配置 post-commit，若安全可一并配置 post-merge 和 post-checkout），要求：

1. 先探测不破坏现有配置：
   - 先用 `git rev-parse --git-path hooks` 和 `git config --get core.hooksPath` 确认实际生效的 hooks 目录，以及是否已存在 `post-commit` / `post-merge` / `post-checkout`、`.husky/`、`lefthook.yml` 等。
   - 若检测到被 Git 跟踪的共享 Hook（如 `.husky/`、`.githooks/`），先停止并提醒我改配本地私有 hook 或确认后再改，不要直接修改入库文件；确保最终 `git status` 干净。
   - 若对应本地 hook 文件已存在，禁止覆盖原有逻辑，使用 `# >>> coderecall-auto-index >>>` 与 `# <<< coderecall-auto-index <<<` 标记幂等追加/更新，并保持原有 `exit` 行为不受破坏。

2. 自动解决 PATH 与 Node 环境问题（兼容 IDE/GUI 客户端提交）：
   - 探测本机 `coderecall` 绝对路径（`command -v coderecall`）及其依赖的 `node` 所在目录（兼容 fnm / nvm / volta / pnpm / Homebrew），将对应目录固化到 Hook 的 `PATH` 兜底中（仅在本机私有 hook 中生效），避免 VS Code / IntelliJ 等 GUI 客户端提交时因找不到 `coderecall` 或 `node` 而静默失败。
   - 若未来某环境未安装 `coderecall`，Hook 必须静默 `exit 0`，绝不能影响正常 `git commit`。

3. 绝对禁止阻塞提交流程：
   - 必须在后台彻底脱钩执行（断开 stdin/stdout/stderr）：
     `nohup "$CODERECALL_BIN" index "$REPO_ROOT" </dev/null >>"${HOME}/.coderecall/logs/git-hook.log" 2>&1 &`
   - Hook 脚本立即 `exit 0` 返回，不等待索引结束；`post-checkout` 仅在切换分支（`[ "${3:-0}" = "1" ]`）时触发，忽略单文件 `git checkout -- <file>`。

4. 校验与反馈：
   - 为 Hook 文件添加可执行权限（`chmod +x`），并用 `sh -n` 做语法检查。
   - 完成后只输出：生效的 Hook 文件路径、探测到的 `coderecall` / `node` 路径、`git status` 是否干净，以及后台日志查看命令（`tail -f ~/.coderecall/logs/git-hook.log`）。
```

#### 方式二：手动配置

在目标仓库根目录执行以下命令安装 `post-commit` Hook，每次提交完成后都会立即在后台异步触发 `coderecall index`：

```bash
cat <<'EOF' > .git/hooks/post-commit
#!/bin/sh
# 后台异步增量更新 CodeRecall 索引，绝不阻塞 git commit

# 如使用 IDE / GUI 客户端提交且找不到命令，可按需补充 PATH（例如 fnm / nvm / pnpm 路径）
# export PATH="$HOME/.local/share/pnpm:/opt/homebrew/bin:$PATH"

CODERECALL_BIN="$(command -v coderecall 2>/dev/null || true)"
[ -n "$CODERECALL_BIN" ] || exit 0

REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
LOG_DIR="${HOME}/.coderecall/logs"
mkdir -p "$LOG_DIR"

# 关键：关闭 stdin/stdout/stderr 文件描述符并脱钩到后台，
# 确保终端与 IDE Git 插件毫秒级返回，不等待索引完成
nohup "$CODERECALL_BIN" index "$REPO_ROOT" \
  </dev/null >>"$LOG_DIR/git-hook.log" 2>&1 &

exit 0
EOF
chmod +x .git/hooks/post-commit
```

如需在 `git pull` / `git merge` 或切换分支后同样自动触发，可一并挂载 `post-merge` 与 `post-checkout`：

```bash
# post-merge 可直接复用同款脚本
cp .git/hooks/post-commit .git/hooks/post-merge
chmod +x .git/hooks/post-merge

# post-checkout 建议仅在切换分支（$3 = 1）时触发，忽略单文件 checkout
{
  printf '#!/bin/sh\n[ "${3:-0}" = "1" ] || exit 0\n'
  tail -n +2 .git/hooks/post-commit
} > .git/hooks/post-checkout
chmod +x .git/hooks/post-checkout
```

**为什么不会阻塞或互相干扰？**
- **零阻塞返回**：通过 `nohup ... </dev/null >>... 2>&1 &` 彻底断开标准输入/输出/错误流，无论是命令行还是 VS Code / IntelliJ 等 GUI 客户端都能立即完成提交。
- **连续提交安全**：CodeRecall 内置按项目隔离的跨进程文件锁（`withLock`），短时间连续提交会安全串行增量更新，不会损坏 SQLite / LanceDB 索引。
- **本地私有、不影响团队**：`.git/hooks/` 不受 Git 版本控制；若环境未安装 `coderecall`，脚本直接 `exit 0` 跳过。
- **日志可观测**：后台增量日志追加写入 `~/.coderecall/logs/git-hook.log`，排查方便。


## 🖥️ CLI 使用

### 1) 查看版本

```bash
coderecall --version
cr --version
```

### 2) 初始化配置

```bash
coderecall init
```

该命令会创建 `~/.coderecall/.env`。如果文件已存在，不会覆盖现有配置。

### 3) 本地 Embedding 模型（可选）

默认仍使用远程 Embedding API。要改用本机 CPU 模型：

```bash
coderecall model list
coderecall model install qwen3-embedding-0.6b
coderecall model use qwen3-embedding-0.6b
coderecall model remove qwen3-embedding-0.6b --yes
```

可选模型还有 `embeddinggemma-300m` 和 `jina-embeddings-v2-base-code`。`model use` 会把 `EMBEDDINGS_PROVIDER=local` 写入 `~/.coderecall/.env`。Reranker 仍然走远程 API。换模型后不会立刻改索引，下一次 `index` 或搜索触发的自动索引会清掉旧向量并重建。

### 4) 索引代码库

```bash
# 索引当前目录
coderecall index .

# 强制重建当前目录索引
coderecall index . --force

# 索引指定项目
coderecall index /path/to/your/project --force
```

首次接入一个项目时，可直接执行 `coderecall search`，入口会自动触发首次全量索引。如果你想在终端里直观观察 Embedding 进度、429 限流和配置错误，也可以先手动跑一次 `--force`。

### 5) 本地搜索

```bash
# 最常用：纯语义搜索
coderecall search --information-request "登录鉴权流程在哪里实现"

# 仅搜索源码（排除 markdown/json/yaml/toml/xml 等非代码文件）
coderecall search --information-request "错误处理与重试策略" --source-code-only

# 仅在 100% 确定符号存在且需提权时，附加 --technical-terms
coderecall search \
  --information-request "登录鉴权流程在哪里实现" \
  --technical-terms "AuthService,login,token"
```

- `--information-request`：必填，自然语言描述代码功能/逻辑/行为。
- `--technical-terms`：可选，精确术语（逗号分隔）；**仅 100% 确定符号存在时使用，不确定请留空**。
- `--source-code-only` / `--include-languages` / `--exclude-languages`：按文件类别或语言过滤（`--include-languages` 与 `--exclude-languages` 不可有交集）。
- `--repo-path`：可选，指定目标仓库根目录（默认当前目录）。

### 6) 索引一致性检查

```bash
coderecall doctor /path/to/your/project
coderecall doctor /path/to/your/project --repair
```

`doctor` 用于检查向量索引和 FTS 索引是否一致。`--repair` 会删除 FTS 中没有对应向量记录的孤儿数据。

> `coderecall feedback`（检索反馈摘要）与 `coderecall tune`（离线调参）偏维护者/评测场景，详见 `docs/developer/developer-guide.md`。

## ✅ 测试流程

### 安装后冒烟

```bash
# 1) 确认 CLI 可执行
coderecall --version

# 2) 初始化并配置 API
coderecall init

# 3) [可选] 在目标仓库手动跑一次索引，便于直接在终端观察进度和限流
#    可跳过：下一步 search 会自动触发首次全量索引
cd /path/to/your/project
coderecall index . --force

# 4) 执行一次检索
coderecall search \
  --information-request "插件默认加载顺序在哪里定义" \
  | tee /tmp/coderecall-smoke.txt

# 5) 校验结果是否命中预期术语
rg "PluginLoader|DEFAULT_PLUGIN_CANDIDATES" /tmp/coderecall-smoke.txt
```

### 开发者测试

```bash
# 构建
pnpm build

# 当前主测试流程
pnpm test

# Benchmark / 自动调参回归
pnpm run test:benchmark

# 单元 + Benchmark 汇总
pnpm run test:unit:all

# MCP E2E 冒烟
pnpm run test:e2e:mcp

# Skill 守护脚本单测
node --test skills/coderecall-search/scripts/test_coderecall_search.mjs
```

如果在后台执行测试，建议给命令加超时，避免原生依赖安装、网络或 E2E 流程卡住：

```bash
timeout 60s pnpm test
```

macOS 默认没有 GNU `timeout` 时，可使用 `gtimeout`，或直接在任务运行器中配置 60s 超时。

## 🌍 多语言支持

CodeRecall 当前采用“主包内置 + 默认可选插件 + 纯文本回退”能力模型：

- 主包内置 AST：JavaScript、Python、Go
- 默认可选插件 AST（随主包 `optionalDependencies` 自动安装与加载）：TypeScript、Kotlin、Java、Rust、C#、C++、Ruby、C、PHP、Swift
- 跳过安装或未支持的语言：自动回退为纯文本分片，仍可索引、检索和返回上下文

| 语言 | 默认支持层级 | 插件包 | Import 解析 | 扩展名 |
|------|--------------|------------|-------------|--------|
| JavaScript | 主包内置 | 内置 | ✅ | `.js`, `.jsx`, `.mjs` |
| Python | 主包内置 | 内置 | ✅ | `.py` |
| Go | 主包内置 | 内置 | ✅ | `.go` |
| TypeScript | 默认插件（optional） | `@alistar.max/coderecall-lang-typescript` | ✅ | `.ts`, `.tsx` |
| Kotlin | 默认插件（optional） | `@alistar.max/coderecall-lang-kotlin` | ✅ | `.kt` |
| Java | 默认插件（optional） | `@alistar.max/coderecall-lang-java` | ✅ | `.java` |
| Rust | 默认插件（optional） | `@alistar.max/coderecall-lang-rust` | ✅ | `.rs` |
| C# | 默认插件（optional） | `@alistar.max/coderecall-lang-csharp` | ✅ | `.cs`, `.csx` |
| C++ | 默认插件（optional） | `@alistar.max/coderecall-lang-cpp` | ✅ | `.cpp`, `.cc`, `.cxx`, `.hpp` |
| Ruby | 默认插件（optional） | `@alistar.max/coderecall-lang-ruby` | ✅ | `.rb` |
| C | 默认插件（optional） | `@alistar.max/coderecall-lang-c` | ✅ | `.c`, `.h` |
| PHP | 默认插件（optional） | `@alistar.max/coderecall-lang-php` | ✅ | `.php` |
| Swift | 默认插件（optional） | `@alistar.max/coderecall-lang-swift` | ✅ | `.swift` |
| Dart | 纯文本回退 | 当前无语言包 | ✅ | `.dart` |

C# Import 解析支持 `using`、`using static`、`global using`、别名导入，并兼容 `global::` 与 `@` 标识符写法。

## ⚙️ 配置参考

默认仍需填写 Embedding / Reranker 各 3 个必需变量（见"初始化配置"小节）。改用本地 Embedding 时，Embedding API 可以不填，Reranker 仍然必需。其它可选变量、旧变量兼容、高级限流覆盖等详见 `docs/developer/developer-guide.md` 的"环境变量配置参考"小节。

## 🧱 技术文档

README 只保留安装、配置、CLI、MCP 和测试入口。更细的工程内容请看独立文档：

- 开发者指南：`docs/developer/developer-guide.md`
- 自建本地 GPU Embedding 服务（MLX / llama.cpp 与指令前缀配置）：`docs/developer/self-hosted-embedding.md`
- 发布流程：`docs/release/local-manual-release.md`

基础架构概览：

```text
索引: Crawler -> Processor -> SemanticSplitter -> Indexer -> VectorStore / SQLite
搜索: Query -> Vector + FTS Recall -> RRF Fusion -> Rerank -> GraphExpander -> ContextPacker
```

## 🐛 日志与调试

日志文件位于 `~/.coderecall/logs/app.YYYY-MM-DD.log`。

```bash
LOG_LEVEL=debug coderecall search --information-request "..."
```

## 📄 开源协议

本项目采用 MIT 许可证。

## 🙏 致谢

- [missdeer](https://github.com/hsingjui/) - 原项目作者
- [Tree-sitter](https://tree-sitter.github.io/tree-sitter/) - 高性能语法解析
- [LanceDB](https://lancedb.com/) - 嵌入式向量数据库
- [MCP](https://modelcontextprotocol.io/) - Model Context Protocol
- [SiliconFlow](https://siliconflow.cn/) - 推荐的 Embedding/Reranker API 服务
- [LINUX DO](https://linux.do/) 社区朋友们的支持与反馈。
---

<p align="center">
  <sub>Made with ❤️ for AI-assisted coding</sub>
</p>

[![Star History Chart](https://starchart.cc/CodingOX/CodeRecall.svg)](https://starchart.cc/CodingOX/CodeRecall)