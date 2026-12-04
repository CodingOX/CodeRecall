---
name: coderecall-search
description: >-
  本地代码库语义检索：按功能意图定位实现文件或追踪跨文件调用链的默认第一步——即使已知目标模块或目录，
  也优先语义搜索而非先用 find/ls 盲猜。仅在已知精确文件路径（直接读取）、精确字面量匹配（rg/grep）
  或熔断回退后跳过。不用于第三方库文档（用 find-docs）或实时网页搜索（用 anysearch）。
  Semantic code search for non-trivial local codebase exploration and cross-file call-chain tracing.
---

# CodeRecall 语义搜索

> **定位边界**：仅用于**当前本地代码库**的语义检索。查第三方库官方文档优先用 `find-docs`，查外部网页或实时信息用 `anysearch`。
>
> **统一调用入口**：所有检索必须通过 `<skill_dir>/scripts/coderecall-search.mjs` 执行（`<skill_dir>` 为本 `SKILL.md` 所在绝对目录），禁止裸跑 `coderecall search`。脚本内置 **30 秒硬超时**、**后台脱钩建索引（含同仓防重锁）**与**失败自动退化信号**。

## 核心原则

1. **先语义搜，不先靠 `find` / `ls` 盲猜**：即使已从文档或上下文得知目标模块/包目录，只要不知道具体实现文件或跨目录调用链，第一步就走守护脚本做语义定位。
   - **仅允许跳过**：① 已知单个精确文件路径（直接 Read）；② 仅需精确字面量/符号匹配（用 `rg` / `grep`）；③ 任务本身就是要查看完整目录树；④ 本会话该仓库已触发超时熔断或已确认工具不可用。
2. **直接搜索，不做前置探测**：不要先跑 `which coderecall`（Windows 下为 `Get-Command coderecall` / `where coderecall`）或 `coderecall doctor`；直接调用守护脚本，按退出码自动分流。
3. **自动退化，严禁阻塞主任务**：遇到超时、未安装、运行报错或空输出时，立即切回内置/原生工具（`rg` / `grep` / `find` / `Read`）完成主任务；**不要**主动切去修 CodeRecall 配置而打断主任务（仅在用户明确要求修复时排查）。

## 快速参考

将 `<skill_dir>` 替换为当前加载的 `SKILL.md` 所在目录（macOS / Linux / Windows 通用）：

```bash
# 最常用：纯语义搜索（默认 30s 硬超时，超时自动转后台 coderecall index）
node "<skill_dir>/scripts/coderecall-search.mjs" --information-request "How is the user authentication flow implemented"

# 仅搜索源码（排除 markdown/json/yaml/toml/xml 等非代码文件）
node "<skill_dir>/scripts/coderecall-search.mjs" --information-request "Error handling patterns" --source-code-only

# 限定语言 / 组合过滤
node "<skill_dir>/scripts/coderecall-search.mjs" --information-request "Database migration logic" --include-languages "typescript,sql"
node "<skill_dir>/scripts/coderecall-search.mjs" --information-request "Build pipeline entry points" --source-code-only --exclude-languages "shell,powershell"

# 明确需要更长等待时临时放宽超时（如 60s）
node "<skill_dir>/scripts/coderecall-search.mjs" --timeout 60 --information-request "Database migration logic"
```

### 退出码与分流动作（唯一真相源）

| 退出码 | 语义标记 | 含义 | Agent 必做动作 |
| :--- | :--- | :--- | :--- |
| `0` | 正常输出（空时带 `[CODERECALL_EMPTY]`） | 检索完成 | 基于命中片段继续追踪；若为空或明显无关，退化到内置/原生工具 |
| `124` | `[CODERECALL_TIMEOUT]` | 超时（默认 30s），脚本已终止搜索并在后台脱钩启动 `coderecall index` | 立即退化到内置/原生工具，一句话告知用户「已转后台建索引，改用原生检索继续」，**本会话该仓库不再重试** |
| `127` | `[CODERECALL_UNAVAILABLE]` | 未安装 `coderecall`（或无 `node`） | 立即自动退化到内置/原生工具，**本会话不再重试** |
| 其他非 0 | `[CODERECALL_FAILED]` | 未生效或运行报错（如缺 API Key，脚本**不会**误拉后台索引） | 立即自动退化到内置/原生工具继续主任务，本会话不再重试；必要时在回复末尾顺带一行提示原因 |

## CLI 参数与过滤规则

以下参数传给 `coderecall-search.mjs`（包装器专属参数外均原样透传给 `coderecall search`）：

| 参数 | 必填 | 说明 |
| :--- | :--- | :--- |
| `--information-request <text>` | 是 | 自然语言描述代码功能/逻辑/行为 |
| `--technical-terms <terms>` | 否 | 精准术语，逗号分隔；**仅 100% 确定符号存在且需提权时才填**（RRF 向量 0.6 / 词法 0.4），不确定一律留空 |
| `--source-code-only` | 否 | 排除 docs（markdown）与 config（json/yaml/toml/xml），仅搜源码 |
| `--include-languages <langs>` | 否 | 语言白名单，可与 `--source-code-only` 组合取交集 |
| `--exclude-languages <langs>` | 否 | 语言黑名单，可与 `--source-code-only` 组合，**不可与 `--include-languages` 有交集** |
| `--repo-path <path>` | 否 | 仓库根目录，默认当前目录（后台建索引同步使用该路径） |
| `--timeout <seconds>` | 否 | 包装器专属：外层硬超时秒数，默认 `30`（可用 `CODERECALL_SEARCH_TIMEOUT_SEC` 覆盖） |
| `--no-bg-index` | 否 | 包装器专属：超时后仅降级，不自动拉起后台 `coderecall index` |

### 文件分类一览

| 类别 | 扩展名 |
| :--- | :--- |
| `code` | ts, js, py, go, rust, java, kotlin, swift, c#, cpp, c, ruby, php, dart, lua, r, shell, powershell, sql, html, css, scss, sass, less, vue, svelte |
| `docs` | markdown |
| `config` | json, yaml, toml, xml |

> 索引平时无需手动维护：`coderecall search` 自动执行 `ensureIndexed()`（首次全量、后续增量）；超时时由守护脚本自动切后台续建。

## 常见错误

| 错误 | 正确 |
| :--- | :--- |
| 裸跑 `coderecall search` 或先跑 `which` / `doctor` 探测 | 直接走 `node "<skill_dir>/scripts/coderecall-search.mjs"` 按退出码分流 |
| 超时或报错后仍重试、或停下主任务去修配置 | 按退出码表立即退化到内置/原生工具，并遵守本会话熔断 |
| 已知模块/目录就先用 `find` / `ls` 盲猜 | 先用守护脚本语义定位，触发降级后再用 `rg` / `find` / `Read` |
| 猜测符号填入 `--technical-terms` 或白/黑名单语言重叠 | 不确定就留空；`--include-languages` 与 `--exclude-languages` 互斥 |

## 故障排查

**仅在用户明确要求修复或配置 CodeRecall 时执行，切勿在主任务中途擅自介入。**

- **环境变量缺失**：执行 `coderecall init` 生成 `~/.coderecall/.env`（Windows 为 `%USERPROFILE%\.coderecall\.env`）后请用户填入以下最小配置：
  ```env
  EMBEDDINGS_API_KEYS=sk-xxx
  EMBEDDINGS_BASE_URL=https://api.siliconflow.cn/v1/embeddings
  EMBEDDINGS_MODEL=BAAI/bge-m3
  RERANK_API_KEYS=sk-xxx
  RERANK_BASE_URL=https://api.siliconflow.cn/v1/rerank
  RERANK_MODEL=BAAI/bge-reranker-v2-m3
  ```
- **索引异常与健康检查**（仅日志出现 scan/写入/锁超时异常时介入）：
  ```bash
  coderecall index                         # 手动触发索引
  coderecall index . --force               # 强制重建
  coderecall doctor .                      # 审计向量索引与 FTS 一致性
  coderecall doctor . --repair             # 修复孤儿记录
  coderecall feedback . --days 7 --top 10  # 检索反馈摘要
  ```
