#!/usr/bin/env python3
"""
Apple Silicon MLX OpenAI 兼容 Embedding HTTP 服务。

专为 M 系列芯片（Metal GPU + 统一内存）设计，暴露标准 `/v1/embeddings`、`/v1/models`
与 `/health` 接口，供 CodeRecall 等客户端零改码直连。
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import os
import struct
import time
from contextlib import asynccontextmanager
from typing import Literal, Union

# 规避部分 macOS Python 安装缺少系统 CA 证书导致的 HTTPS 校验失败
if not os.environ.get("SSL_CERT_FILE"):
    try:
        import certifi

        os.environ["SSL_CERT_FILE"] = certifi.where()
    except ImportError:
        pass

import mlx.core as mx
import mlx.nn as nn
import numpy as np
import uvicorn
from fastapi import FastAPI, HTTPException
from mlx_embeddings import utils as mlx_utils
from pydantic import BaseModel, Field


class EmbeddingRequest(BaseModel):
    model: str | None = None
    input: Union[str, list[str]]
    encoding_format: Literal["float", "base64"] = "float"


class ServerState:
    def __init__(self) -> None:
        self.model = None
        self.tokenizer = None
        self.model_path: str = ""
        self.served_model_name: str = ""
        self.quantize: str = "8bit"
        self.max_length: int = 8192
        self.sub_batch_size: int = 20
        self.dimensions: int = 1024
        # Metal GPU 推理使用单锁串行保护，防止多并发请求抢占显存缓冲导致 OOM 或抖动
        self.gpu_lock = asyncio.Lock()


state = ServerState()


def _encode_sub_batch(texts: list[str]) -> tuple[np.ndarray, int]:
    """在 Metal GPU 上执行单批向量推理并返回 float32 归一化向量与真实 token 数。"""
    hf_tok = getattr(state.tokenizer, "_tokenizer", state.tokenizer)
    encoded = hf_tok(
        texts,
        padding=True,
        truncation=True,
        max_length=state.max_length,
        return_tensors="np",
    )
    input_ids = mx.array(encoded["input_ids"])
    attention_mask = mx.array(encoded["attention_mask"])
    prompt_tokens = int(encoded["attention_mask"].sum())

    outputs = state.model(input_ids, attention_mask=attention_mask)
    embeds = outputs.text_embeds.astype(mx.float32)
    mx.eval(embeds)

    arr = np.array(embeds, dtype=np.float32)
    # 兜底 L2 归一化，确保所有模型返回单位向量
    norms = np.linalg.norm(arr, axis=1, keepdims=True)
    arr = arr / np.maximum(norms, 1e-12)
    return arr, prompt_tokens


def _encode_all_sync(texts: list[str]) -> tuple[np.ndarray, int]:
    """按长度分桶或定长切片在 GPU 上顺序完成推理，并在末尾释放 MLX 临时缓存。"""
    if not texts:
        return np.zeros((0, state.dimensions), dtype=np.float32), 0

    all_parts: list[np.ndarray] = []
    total_tokens = 0
    step = max(1, state.sub_batch_size)

    try:
        for start in range(0, len(texts), step):
            part, tok_cnt = _encode_sub_batch(texts[start : start + step])
            all_parts.append(part)
            total_tokens += tok_cnt
        return np.concatenate(all_parts, axis=0), total_tokens
    finally:
        # 定期释放 Metal 中间缓冲池，防止长驻服务常驻内存缓步上涨
        mx.clear_cache()


def _to_base64_f32(vec: np.ndarray) -> str:
    raw = struct.pack(f"<{len(vec)}f", *vec.tolist())
    return base64.b64encode(raw).decode("ascii")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    t0 = time.perf_counter()
    model, tokenizer = mlx_utils.load(state.model_path)
    if state.quantize == "8bit":
        nn.quantize(model, group_size=64, bits=8)
    mx.eval(model.parameters())
    state.model = model
    state.tokenizer = tokenizer

    # 预热一次并探测实际向量维度
    probe_vec, _ = _encode_all_sync(["warmup"])
    state.dimensions = int(probe_vec.shape[1])
    elapsed = time.perf_counter() - t0
    print(
        f"[mlx-embedding] 模型已就绪: model={state.served_model_name} "
        f"quantize={state.quantize} dims={state.dimensions} load={elapsed:.2f}s",
        flush=True,
    )
    yield


app = FastAPI(title="CodeRecall MLX Embedding Server", lifespan=lifespan)


@app.get("/health")
def health():
    if state.model is None:
        raise HTTPException(status_code=503, detail="model loading")
    return {
        "status": "ok",
        "model": state.served_model_name,
        "quantize": state.quantize,
        "dimensions": state.dimensions,
    }


@app.get("/v1/models")
def list_models():
    return {
        "object": "list",
        "data": [
            {
                "id": state.served_model_name,
                "object": "model",
                "owned_by": "local-mlx",
            }
        ],
    }


@app.post("/v1/embeddings")
async def create_embeddings(req: EmbeddingRequest):
    if state.model is None:
        raise HTTPException(status_code=503, detail="model loading")

    texts = [req.input] if isinstance(req.input, str) else list(req.input)
    if len(texts) == 0:
        return {
            "object": "list",
            "data": [],
            "model": req.model or state.served_model_name,
            "usage": {"prompt_tokens": 0, "total_tokens": 0},
        }

    async with state.gpu_lock:
        vectors, prompt_tokens = await asyncio.to_thread(_encode_all_sync, texts)

    if req.encoding_format == "base64":
        data = [
            {"object": "embedding", "index": idx, "embedding": _to_base64_f32(vectors[idx])}
            for idx in range(len(texts))
        ]
    else:
        data = [
            {"object": "embedding", "index": idx, "embedding": vectors[idx].tolist()}
            for idx in range(len(texts))
        ]

    return {
        "object": "list",
        "data": data,
        "model": req.model or state.served_model_name,
        "usage": {
            "prompt_tokens": prompt_tokens,
            "total_tokens": prompt_tokens,
        },
    }


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="CodeRecall Apple Silicon MLX Embedding 服务")
    parser.add_argument(
        "--model",
        default="Qwen/Qwen3-Embedding-0.6B",
        help="本地模型目录或 HuggingFace 仓库 ID",
    )
    parser.add_argument(
        "--served-name",
        default="",
        help="对外暴露的 model 名称（默认取目录名或仓库名）",
    )
    parser.add_argument(
        "--quantize",
        choices=["8bit", "none"],
        default="8bit",
        help="推理量化模式：8bit（省显存、更低延迟）或 none（原精度 BF16/FP16）",
    )
    parser.add_argument("--host", default="127.0.0.1", help="监听地址")
    parser.add_argument("--port", type=int, default=18080, help="监听端口")
    parser.add_argument("--max-length", type=int, default=8192, help="单条最大 token 截断长度")
    parser.add_argument(
        "--sub-batch-size",
        type=int,
        default=20,
        help="GPU 单次前向微批大小（默认 20，M 系列芯片缓存命中率最佳）",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    state.model_path = args.model
    state.served_model_name = args.served_name or os.path.basename(args.model.rstrip("/"))
    state.quantize = args.quantize
    state.max_length = args.max_length
    state.sub_batch_size = args.sub_batch_size

    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
