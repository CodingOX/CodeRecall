# 自建本地 / 内网 GPU 向量化接入指南

CodeRecall 默认支持三种 Embedding 运行形态，通过 `~/.coderecall/.env` 自由切换，向量空间（`spaceId`）自动隔离不同模型与前缀：

1. **线上云端 API（默认）**：SiliconFlow / 任意 OpenAI 兼容服务（如 `BAAI/bge-m3`）。
2. **自建 GPU HTTP 服务（推荐高配本机 / 内网工作站）**：支持 Apple Silicon `MLX`、`llama.cpp`（`llama-server`）、`vLLM`、`Ollama` 等。
3. **内置 CPU 模型兜底**：`EMBEDDINGS_PROVIDER=local`（通过 `coderecall model install` / `use` 管理，纯 CPU ONNX，适合小项目离线应急）。

---

## CodeRecall 自建服务兼容配置项

| 环境变量 | 说明 | 示例 |
| :--- | :--- | :--- |
| `EMBEDDINGS_BASE_URL` | 当指向 `localhost` / `127.0.0.1` / `::1` 时**免填 API Key** | `http://127.0.0.1:18080/v1/embeddings` |
| `RERANK_BASE_URL` | 当指向本地回环地址时同样**免填 API Key** | `http://127.0.0.1:18082/v1/rerank` |
| `EMBEDDINGS_RATE_PROFILE` | 新增 `local` 档位（`maxConcurrency=4, maxRpm=0, maxTpm=0`，关闭云端 TPM 限流） | `local` |
| `EMBEDDINGS_BATCH_SIZE` | 单次 HTTP 请求携带文本数（默认 `20`，可按显存与连续批处理调至 `32`） | `20` |
| `EMBEDDINGS_QUERY_PREFIX` | 查询侧指令前缀；设 `auto` 时自动按模型名补全（支持 `Qwen3-Embedding`、`EmbeddingGemma`） | `auto` |
| `EMBEDDINGS_DOCUMENT_PREFIX` | 文档建索引侧前缀；非空时自动纳入 `spaceId` 防串库 | `""` |

---

## 方案 A：Apple Silicon 自建 MLX 服务（推荐 `Qwen3-Embedding-0.6B`）

仓库已内置轻量 OpenAI 兼容服务脚本 `scripts/local-server/mlx_embedding_server.py`。在 M3 Ultra 上实测 `Qwen3-Embedding-0.6B (8-bit)` 单条查询 P50 ~9ms，峰值显存仅 ~1.5 GB。

### 1. 创建隔离 Python 环境并安装依赖

```bash
mkdir -p ~/.coderecall/local-server
uv venv --python 3.12 ~/.coderecall/local-server/.venv
uv pip install --python ~/.coderecall/local-server/.venv/bin/python \
  mlx mlx-embeddings transformers tokenizers certifi numpy fastapi uvicorn
cp scripts/local-server/mlx_embedding_server.py ~/.coderecall/local-server/
cp scripts/local-server/mlx_rerank_server.py ~/.coderecall/local-server/
```

### 2. 启动服务（可传本地模型目录或 HF 仓库 ID）

```bash
# Embedding 服务（18080）
~/.coderecall/local-server/.venv/bin/python \
  ~/.coderecall/local-server/mlx_embedding_server.py \
  --model Qwen/Qwen3-Embedding-0.6B \
  --quantize 8bit \
  --host 127.0.0.1 \
  --port 18080

# （可选）全本地千问 Rerank 服务（18082）
~/.coderecall/local-server/.venv/bin/python \
  ~/.coderecall/local-server/mlx_rerank_server.py \
  --model Qwen/Qwen3-Reranker-0.6B \
  --quantize 8bit \
  --host 127.0.0.1 \
  --port 18082
```

> 可将上述命令分别写入 `~/Library/LaunchAgents/com.coderecall.mlx-embedding.plist` 与 `~/Library/LaunchAgents/com.coderecall.mlx-rerank.plist` 实现 macOS 开机自启。

### 3. 修改 `~/.coderecall/.env`

```env
EMBEDDINGS_BASE_URL=http://127.0.0.1:18080/v1/embeddings
EMBEDDINGS_MODEL=Qwen/Qwen3-Embedding-0.6B
EMBEDDINGS_DIMENSIONS=1024
EMBEDDINGS_RATE_PROFILE=local
EMBEDDINGS_BATCH_SIZE=20
EMBEDDINGS_QUERY_PREFIX=auto

# 可选本地 MLX Reranker（无需填 RERANK_API_KEYS）
RERANK_BASE_URL=http://127.0.0.1:18082/v1/rerank
RERANK_MODEL=Qwen/Qwen3-Reranker-0.6B
RERANK_TOP_N=10
```

> 若之前使用 `BAAI/bge-m3`，切换模型后 CodeRecall 会在下次 `coderecall index .` 时自动检测到向量空间变化并重建索引。

---

## 方案 B：跨平台 `llama.cpp` (`llama-server` + `bge-m3`)

适合希望继续沿用 `BAAI/bge-m3` 1024 维向量空间，或同步把 `bge-reranker-v2-m3` 本地化的场景（macOS / Linux / Windows GPU 通用）：

```bash
brew install llama.cpp

# 1. 启动 Embedding 服务（必须指定 --pooling cls 以对齐 bge-m3）
llama-server -m /path/to/bge-m3-Q8_0.gguf \
  --embeddings --pooling cls -ngl 99 -c 16384 -b 8192 -ub 8192 -np 4 \
  --host 127.0.0.1 --port 18081

# 2. （可选）再开一个端口托管本地 Reranker
llama-server -m /path/to/bge-reranker-v2-m3-Q8_0.gguf \
  --reranking -ngl 99 -c 8192 -np 2 \
  --host 127.0.0.1 --port 18082
```

对应 `~/.coderecall/.env`：

```env
EMBEDDINGS_BASE_URL=http://127.0.0.1:18081/v1/embeddings
EMBEDDINGS_MODEL=BAAI/bge-m3
EMBEDDINGS_DIMENSIONS=1024
EMBEDDINGS_RATE_PROFILE=local
EMBEDDINGS_BATCH_SIZE=32

# 可选本地 Reranker（无需填 RERANK_API_KEYS）
RERANK_BASE_URL=http://127.0.0.1:18082/v1/rerank
RERANK_MODEL=BAAI/bge-reranker-v2-m3
RERANK_TOP_N=10
```
