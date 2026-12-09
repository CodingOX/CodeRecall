# CodeRecall

<p align="center">
  <strong>🧵 为 AI Agent 精心编织的代码库上下文引擎</strong>
</p>

<p align="center">
  <em>Semantic Code Retrieval for AI Agents — Hybrid Search • Graph Expansion • Token-Aware Packing</em>
</p>

AI 助手只靠 `grep` / `ls` 盲查代码库时，容易读偏文件、漏掉跨文件调用链并浪费大量 Token。**CodeRecall** 在本地构建 AST 语义索引，通过「**向量 + 词法混合召回 → 重排过滤 → 调用关系扩展 → Token 感知打包**」，一步交付精炼、完整且可追溯的代码上下文。

<p align="center">
  <img src="docs/architecture.png" alt="CodeRecall 架构概览" width="840" />
</p>

> **致谢**：本项目基于 [hsingjui/ContextWeaver](https://github.com/hsingjui/ContextWeaver) 修改和扩展而来。衷心感谢原作者 [hsingjui](https://github.com/hsingjui) 的开创性工作与开源精神，为 CodeRecall 打下了坚实基础。我们将在此基础上持续演进，为 AI 辅助编码社区提供更完善的代码库上下文检索体验。

---

## ✨ 为什么选择 CodeRecall

- **懂语义也懂精确符号**：向量召回理解自然语言意图，SQLite FTS5 精确匹配函数名与标识符，经 RRF 融合、Rerank 与 Smart TopK 剔除低分噪音。
- **不只命中孤立几行**：通过三阶段上下文扩展（同文件邻居 E1、面包屑结构 E2、跨文件 Import 依赖 E3）自动补齐关联代码，并在 Token 预算内合并相邻片段。
- **13 门语言开箱即用**：主包内置 JavaScript、Python、Go，其余 10 门语言插件（TypeScript、Kotlin、Java、Rust、C、C++、C#、PHP、Ruby、Swift）通过 `optionalDependencies` 随主包自动安装与加载；未支持语言自动回退纯文本分片。
- **自动增量，平时零维护**：基于 `xxhash` 检测文件变更，每次检索前按需增量更新，也支持挂载异步 Git Hook 在提交或切分支后后台静默刷新。
- **接入灵活，隐私可控**：支持云端免费起步与 Qwen3 效果进阶，也支持 Apple Silicon MLX / `llama.cpp` 自建本地 GPU 全本地不出网闭环，并提供内置 CPU 模型离线兜底。

## 🚀 3 分钟快速上手

### 第 1 步：安装

**环境要求**：Node.js >= 20 且 < 25（推荐 Node.js 22 LTS，Node 24 可用）、npm >= 10。

```bash
npm install -g @alistar.max/coderecall
coderecall --version   # 或使用别名 cr --version
```

> 13 门语言默认随主包开箱即用（详见文末「[🌍 多语言支持](#-多语言支持)」）。其中 `tree-sitter-kotlin` 当前上游未提供预编译二进制，若本机缺少 C++ 编译工具，npm/pnpm 会自动跳过该可选包而不阻断主包安装，Kotlin 自动回退为纯文本分片；特殊隔离环境可单独补装 `@alistar.max/coderecall-lang-<lang>`。

### 第 2 步：初始化与模型配置

```bash
coderecall init
# 或使用别名
cr init
```

执行后会生成 `~/.coderecall/.env`（若已存在则不覆盖）。根据你的代码隐私要求与硬件条件选择一种接入方案：

| 方案 | 适用场景 | 推荐模型 | 数据去向 | 费用 / 前提 |
| :--- | :--- | :--- | :--- | :--- |
| **云端 API（默认免费起步）** | 快速体验、零成本上手 | `BAAI/bge-m3` + `BAAI/bge-reranker-v2-m3` | 切片外发云端 | `init` 默认模板，免费额度起步 |
| **云端 API（进阶更佳）** | 追求更强代码语义检索效果 | `Qwen/Qwen3-Embedding-0.6B` + `Qwen/Qwen3-Reranker-0.6B` | 切片外发云端 | 极低按量计费（新用户赠金可用） |
| **自建本地 GPU 服务** | Apple Silicon / 独显、私有代码零外泄 | `Qwen/Qwen3-Embedding-0.6B` + `Qwen/Qwen3-Reranker-0.6B`（MLX）或 `bge-m3`（`llama.cpp`） | **全本地 / 内网不出网** | 零 API 费用，本机回环免填 Key |
| **内置 CPU 模型** | 无 GPU 且小仓库纯离线兜底 | `qwen3-embedding-0.6b`（ONNX） | 索引本地，重排视配置 | Reranker 仍需远程或自建服务 |

#### 方案一：云端 API（默认免费起步）

> [!WARNING]
> **代码隐私与合规风险提示**：使用云端 Embedding / Reranker API 时，代码库切片（源码片段、文件路径与注释）以及检索查询都会发送至第三方 API 服务商，存在被第三方记录日志、存储留存、收集甚至泄露的风险。
> - **开源项目 / 非敏感个人代码**：可使用云端 API（请自行确认服务商的隐私与数据留存条款），并注意通过 `IGNORE_PATTERNS` 排除自定义敏感文件（默认已排除 `.env` / `.env.*`）。
> - **公司私有仓库 / 商业核心代码 / 合规敏感项目**：**强烈建议采用下方「方案二：自建本地 GPU 服务」同时本地化 Embedding 与 Reranker**，确保代码 100% 不出本机或内网。

前往 [硅基流动（SiliconFlow）](https://cloud.siliconflow.cn/me/account/ak) 注册账户并完成实名认证后即可创建免费 API Key；用量较大时可用英文逗号 `,` 分隔多个 Key 实现请求级轮转，避免触发频率限制。

在 `~/.coderecall/.env` 中写入默认免费配置（与 `coderecall init` 生成的模板一致）：

```env
# Embedding API（免费起步默认模型）
EMBEDDINGS_API_KEYS=your-embedding-api-key
EMBEDDINGS_BASE_URL=https://api.siliconflow.cn/v1/embeddings
EMBEDDINGS_MODEL=BAAI/bge-m3
EMBEDDINGS_DIMENSIONS=1024

# Reranker API（免费起步默认模型）
RERANK_API_KEYS=your-reranker-api-key
RERANK_BASE_URL=https://api.siliconflow.cn/v1/rerank
RERANK_MODEL=BAAI/bge-reranker-v2-m3
```

**效果进阶：升级至 Qwen3 系列（检索效果通常更好）**

`Qwen3-Embedding` 与 `Qwen3-Reranker` 原生支持 **32K 上下文**（`bge-m3` 为 8K），在代码语义理解与中英双语检索上通常明显优于上一代 BGE-M3。硅基流动上 Qwen3 系列为极低价按量计费（新用户赠送额度通常即可覆盖大量日常索引与检索），将上述模型配置替换为以下内容即可启用：

```env
EMBEDDINGS_API_KEYS=your-embedding-api-key
EMBEDDINGS_BASE_URL=https://api.siliconflow.cn/v1/embeddings
EMBEDDINGS_MODEL=Qwen/Qwen3-Embedding-0.6B
EMBEDDINGS_QUERY_PREFIX=auto

RERANK_API_KEYS=your-reranker-api-key
RERANK_BASE_URL=https://api.siliconflow.cn/v1/rerank
RERANK_MODEL=Qwen/Qwen3-Reranker-0.6B
```

升级 Qwen3 时注意两点：

1. **务必保留 `EMBEDDINGS_QUERY_PREFIX=auto`**：Qwen3-Embedding 是指令感知模型，开启 `auto` 后会自动注入代码检索指令前缀以发挥最佳召回精度（未配置时默认为空）。
2. **进阶 4B / 8B 维度对齐**：`0.6B` 原生即 `1024` 维，无需修改维度；若改用 `Qwen/Qwen3-Embedding-4B` 或 `8B`（可搭配同档位 `Qwen3-Reranker`），由于远程接口返回模型原生维度，**必须**同步设置 `EMBEDDINGS_DIMENSIONS=2560`（4B）或 `EMBEDDINGS_DIMENSIONS=4096`（8B）。切换模型后，下一次索引会自动重建。

#### 方案二：自建本地 GPU 服务（推荐私有仓库，全本地不出网）

- **Apple Silicon（MLX）**：仓库内置轻量 OpenAI 兼容服务脚本 [`scripts/local-server/mlx_embedding_server.py`](scripts/local-server/mlx_embedding_server.py) 与 [`scripts/local-server/mlx_rerank_server.py`](scripts/local-server/mlx_rerank_server.py)，推荐部署 `Qwen/Qwen3-Embedding-0.6B` + `Qwen/Qwen3-Reranker-0.6B`；指向 `127.0.0.1` / `localhost` 等回环地址时免填 API Key，搭配 `EMBEDDINGS_RATE_PROFILE=local`、`EMBEDDINGS_MAX_CONCURRENCY=2`、`EMBEDDINGS_BATCH_SIZE=64` 与 `EMBEDDINGS_QUERY_PREFIX=auto` 即可实现全本地零费用闭环。服务端内置有界背压队列、查询高优插队与断连止损，配合客户端 `Retry-After` 精准退避及跨仓 `local-index.lock` 串行保护，兼顾高吞吐与前台检索低延迟。
- **跨平台通用 GPU（`llama.cpp`）**：macOS / Linux / Windows 可通过 `llama-server` 托管 `bge-m3` 与 `bge-reranker-v2-m3`。

详细部署步骤与 `LaunchAgents` 自启配置见 [自建本地 GPU 服务指南](docs/developer/self-hosted-embedding.md)。

#### 方案三：内置 CPU 模型（纯离线兜底）

无 GPU 且仅处理小规模仓库时，可设置 `EMBEDDINGS_PROVIDER=local` 启用内置 ONNX CPU 模型（默认 `qwen3-embedding-0.6b`，注意本地模型 ID 为小写无 `Qwen/` 前缀；可选 `embeddinggemma-300m`、`jina-embeddings-v2-base-code`）。注意：**内置 CPU 模式仅将 Embedding 留在本地**；若 Reranker 仍指向云端 API，搜索时初筛命中的候选代码片段依然会发往云端。若要求全链路代码不出网，请采用方案二同时本地化 Embedding 与 Reranker。具体命令见下方「[内置 CPU 模型管理](#内置-cpu-模型管理)」。

其它可选变量（向量维度、索引/限流档位、包含/忽略模式、多 Key 轮转等）详见 [开发者指南](docs/developer/developer-guide.md) 的「环境变量配置参考」小节。

### 第 3 步：立刻试一次搜索

进入任意代码仓库根目录，直接发起语义检索：

```bash
coderecall search --information-request "登录鉴权流程在哪里实现"
```

首次检索会自动触发全量索引，后续每次检索都会按文件 `xxhash` 自动增量同步变更。如果你想在终端里直观观察索引进度、限流或排查配置错误，也可以先手动执行一次 `coderecall index .`。

### 第 4 步：接入 AI 编程助手（Skill 方式）

通过 Skill 接入是最轻量、最稳定的方式：按需调用，不常驻占用对话上下文，且内置守护脚本提供 **30 秒硬超时**——首次建库超时后会自动脱钩转入后台继续建索引，并立即退化回原生检索工具，不阻塞日常对话。

1. 将**整个** `skills/coderecall-search/` 目录（包含 `SKILL.md` 与 `scripts/coderecall-search.mjs`，不要只复制单个 `SKILL.md`）复制到 `~/.claude/skills/` 或 `~/.codex/skills/` 下（其它 Agent 工具放到对应的 `skills` 目录即可）。
2. [可选] 在项目或全局 `CLAUDE.md` / `AGENTS.md` 中加入以下检索引导规则：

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

## 🖥️ 常用 CLI 命令

| 命令 | 作用 | 常用示例 |
| :--- | :--- | :--- |
| `coderecall init` | 生成 `~/.coderecall/.env` 配置模板 | `coderecall init`（别名 `cr init`） |
| `coderecall index` | 手动构建或重建代码库索引 | `coderecall index . --force` |
| `coderecall search` | 执行混合语义检索 | `coderecall search --information-request "..."` |
| `coderecall model` | 管理内置 CPU ONNX 模型 | `coderecall model list` |
| `coderecall doctor` | 检查并修复向量与 FTS 一致性 | `coderecall doctor . --repair` |

### 语义搜索与过滤

```bash
# 最常用：纯语义搜索
coderecall search --information-request "登录鉴权流程在哪里实现"

# 仅搜索源码（排除 markdown/json/yaml/toml/xml 等非代码文件）
coderecall search --information-request "错误处理与重试策略" --source-code-only

# 限定语言范围，或指定仓库根目录
coderecall search --information-request "数据库迁移逻辑" --include-languages "typescript,sql" --repo-path /path/to/repo

# 仅在 100% 确定符号存在且需提权时，附加 --technical-terms
coderecall search \
  --information-request "登录鉴权流程在哪里实现" \
  --technical-terms "AuthService,login,token"
```

- `--information-request`：必填，用自然语言描述代码功能、逻辑或行为。
- `--technical-terms`：可选，逗号分隔精确术语；**仅 100% 确定符号存在时使用，不确定请留空**。
- `--source-code-only` / `--include-languages` / `--exclude-languages`：按文件类别或语言过滤（`--include-languages` 与 `--exclude-languages` 不可有交集）。
- `--repo-path`：可选，指定目标仓库根目录（默认当前目录）。

### 索引构建与一致性检查

```bash
# 索引当前目录（或加 --force 强制重建）
coderecall index .
coderecall index /path/to/your/project --force

# 后台 Hook 合并模式：同仓已有索引运行时仅写 index.pending 补扫标记并立即退出
coderecall index . --coalesce

# 检查向量索引与 FTS 索引一致性，并清理孤儿记录
coderecall doctor /path/to/your/project
coderecall doctor /path/to/your/project --repair
```

> `coderecall feedback`（检索反馈摘要）与 `coderecall tune`（离线调参）偏维护者/评测场景，详见 [开发者指南](docs/developer/developer-guide.md)。

### 内置 CPU 模型管理

默认使用远程 Embedding API；具备 Apple Silicon 或独立显卡时建议优先采用 [自建本地 GPU 服务](docs/developer/self-hosted-embedding.md)。无 GPU 环境下要改用内置 CPU ONNX 模型可执行：

```bash
coderecall model list
coderecall model install qwen3-embedding-0.6b
coderecall model use qwen3-embedding-0.6b
coderecall model remove qwen3-embedding-0.6b --yes
```

可选内置模型包括 `qwen3-embedding-0.6b`（默认，1024 维）、`embeddinggemma-300m` 和 `jina-embeddings-v2-base-code`（注意与远程/MLX 模型名区分，内置 ID 为小写无 `Qwen/` 前缀）。`model use` 会将 `EMBEDDINGS_PROVIDER=local` 写入 `~/.coderecall/.env`，切换模型后将在下一次索引或检索时自动重建旧向量。

### 日志与调试

日志文件位于 `~/.coderecall/logs/app.YYYY-MM-DD.log`：

```bash
LOG_LEVEL=debug coderecall search --information-request "..."
```

## ⚡ 进阶：Git Hook 后台异步自动索引（不阻塞提交）

平时检索前会自动增量更新，但如果你的仓库改动频繁、希望在 `git commit` / `git pull` / 切分支后立刻在后台静默补齐索引（完全不阻塞 Git 操作），可按需展开以下任一方式配置：

<details>
<summary>方式一：复制提示词让 AI 助手自动配置（推荐）</summary>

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
   - 必须在后台彻底脱钩执行（断开 stdin/stdout/stderr），并开启 `--coalesce` 避免同仓短时间多次触发堆出重复进程：
     `nohup "$CODERECALL_BIN" index --coalesce "$REPO_ROOT" </dev/null >>"${HOME}/.coderecall/logs/git-hook.log" 2>&1 &`
   - Hook 脚本立即 `exit 0` 返回，不等待索引结束；`post-checkout` 仅在切换分支（`[ "${3:-0}" = "1" ]`）时触发，忽略单文件 `git checkout -- <file>`。

4. 校验与反馈：
   - 为 Hook 文件添加可执行权限（`chmod +x`），并用 `sh -n` 做语法检查。
   - 完成后只输出：生效的 Hook 文件路径、探测到的 `coderecall` / `node` 路径、`git status` 是否干净，以及后台日志查看命令（`tail -f ~/.coderecall/logs/git-hook.log`）。
```

</details>

<details>
<summary>方式二：手动配置（post-commit / post-merge / post-checkout）</summary>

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
# 启用 --coalesce 合并同仓重复触发，确保终端与 IDE Git 插件毫秒级返回
nohup "$CODERECALL_BIN" index --coalesce "$REPO_ROOT" \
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

</details>

**为什么不会阻塞或互相干扰？**
- **零阻塞返回**：通过 `nohup ... </dev/null >>... 2>&1 &` 彻底断开标准输入/输出/错误流，无论是命令行还是 VS Code / IntelliJ 等 GUI 客户端都能立即完成提交。
- **连续提交安全**：CodeRecall 内置按项目隔离的跨进程文件锁（`withLock`）、本地模型跨仓全局串行锁（`local-index.lock`）以及 `--coalesce` 合并触发机制，短时间连续提交或多仓并行拉取都会安全串行增量更新，不会损坏索引也不会打爆本机 GPU/CPU。
- **本地私有、不影响团队**：`.git/hooks/` 不受 Git 版本控制；若环境未安装 `coderecall`，脚本直接 `exit 0` 跳过。
- **日志可观测**：后台增量日志追加写入 `~/.coderecall/logs/git-hook.log`，排查方便。

## 🌍 多语言支持

CodeRecall 采用「主包内置 + 默认可选插件 + 纯文本回退」能力模型：

- **主包内置 AST**：JavaScript、Python、Go
- **默认可选插件 AST**（随主包 `optionalDependencies` 自动安装与加载）：TypeScript、Kotlin、Java、Rust、C#、C++、Ruby、C、PHP、Swift
- **跳过安装或未支持的语言**：自动回退为纯文本分片，仍可正常索引、检索与返回上下文

| 语言 | 默认支持层级 | 插件包 | Import 解析 | 扩展名 |
| :--- | :--- | :--- | :---: | :--- |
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

## 📚 更多文档与开发

- [架构设计详解](docs/architecture.md)：核心流水线、SemanticSplitter 与 GraphExpander 原理
- [自建本地 GPU 服务指南](docs/developer/self-hosted-embedding.md)：MLX / `llama.cpp` 本地部署与指令前缀配置
- [开发者指南](docs/developer/developer-guide.md)：完整环境变量参考、回归测试、离线 Benchmark 与自动调参
- [发布流程](docs/release/local-manual-release.md)：维护者本地手动发版说明

<details>
<summary>开发者常用测试与构建命令</summary>

```bash
# 构建
pnpm build

# 语言支持与运行时回归
pnpm test

# Benchmark / 自动调参回归
pnpm run test:benchmark

# 单元 + Benchmark 汇总
pnpm run test:unit:all

# Skill 守护脚本单测
node --test skills/coderecall-search/scripts/test_coderecall_search.mjs
```

后台执行测试建议加上超时保护（macOS 默认无 GNU `timeout` 时可使用 `gtimeout`）：

```bash
timeout 60s pnpm test
```

</details>

## 📄 开源协议

本项目采用 MIT 许可证。

## 🙏 致谢

- [missdeer](https://github.com/hsingjui/) - 原项目作者
- [Tree-sitter](https://tree-sitter.github.io/tree-sitter/) - 高性能语法解析
- [LanceDB](https://lancedb.com/) - 嵌入式向量数据库
- [SiliconFlow](https://siliconflow.cn/) - 推荐的 Embedding / Reranker API 服务
- [LINUX DO](https://linux.do/) 社区朋友们的支持与反馈

---

<p align="center">
  <sub>Made with ❤️ for AI-assisted coding</sub>
</p>
