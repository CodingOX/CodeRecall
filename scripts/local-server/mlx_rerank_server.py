#!/usr/bin/env python3
"""
Apple Silicon MLX Rerank HTTP 服务。

专为 M 系列芯片（Metal GPU + 统一内存）设计，适配 Qwen3-Reranker 等基于 Causal LM
输出 yes/no 概率的重排序模型，暴露兼容 `/v1/rerank`、`/v1/models` 与 `/health` 接口，
供 CodeRecall 等客户端零改码直连。
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Union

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

DEFAULT_INSTRUCTION = (
    "Given a code search query, retrieve relevant code snippets that answer the query"
)
PREFIX = (
    "<|im_start|>system\n"
    "Judge whether the Document meets the requirements based on the Query and the Instruct provided. "
    'Note that the answer can only be "yes" or "no".<|im_end|>\n'
    "<|im_start|>user\n"
)
SUFFIX = "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n"


class RerankRequest(BaseModel):
    model: str | None = None
    query: str
    documents: list[Union[str, dict[str, Any]]] = Field(default_factory=list)
    top_n: int | None = None
    return_documents: bool = False
    instruction: str | None = None


class ServerState:
    def __init__(self) -> None:
        self.model = None
        self.tokenizer = None
        self.hf_tokenizer = None
        self.head_weight: mx.array | None = None
        self.prefix_ids: list[int] = []
        self.suffix_ids: list[int] = []
        self.pad_token_id: int = 0
        self.model_path: str = ""
        self.served_model_name: str = ""
        self.quantize: str = "8bit"
        self.max_length: int = 8192
        self.sub_batch_size: int = 16
        self.default_instruction: str = DEFAULT_INSTRUCTION
        # Metal GPU 推理使用单锁串行保护，防止多并发请求抢占显存缓冲导致 OOM 或抖动
        self.gpu_lock = asyncio.Lock()


state = ServerState()


def _extract_doc_text(doc: Union[str, dict[str, Any]]) -> str:
    """兼容纯字符串与 `{text: ...}` 对象两种文档入参格式。"""
    if isinstance(doc, str):
        return doc
    if isinstance(doc, dict):
        text = doc.get("text")
        if isinstance(text, str):
            return text
    raise HTTPException(status_code=400, detail="documents 元素必须是字符串或包含 text 字段的对象")


def _extract_yes_no_head(
    resolved_path: Path,
    config: dict[str, Any],
    model: Any,
    token_false_id: int,
    token_true_id: int,
) -> mx.array:
    """
    在模型量化前提取未量化的 float32 二分类头权重（[no, yes] 两列）。

    必须在 nn.quantize() 之前提取，因为量化后 embed_tokens 会变为 QuantizedEmbedding，
    直接切片会拿到打包整型而非浮点向量。
    """
    if config.get("tie_word_embeddings", True):
        embed_w = model.model.embed_tokens.weight
        w_no = embed_w[token_false_id].astype(mx.float32)
        w_yes = embed_w[token_true_id].astype(mx.float32)
        return mx.stack([w_no, w_yes], axis=1)

    weight_files = sorted(resolved_path.glob("**/model*.safetensors"))
    if not weight_files:
        weight_files = sorted(resolved_path.glob("weight*.safetensors"))

    for wf in weight_files:
        weights = mx.load(str(wf))
        if "lm_head.weight" in weights:
            lm_w = weights["lm_head.weight"]
            w_no = lm_w[token_false_id].astype(mx.float32)
            w_yes = lm_w[token_true_id].astype(mx.float32)
            return mx.stack([w_no, w_yes], axis=1)

    raise RuntimeError(f"tie_word_embeddings=false 但未在 {resolved_path} 找到 lm_head.weight")


def _build_pair_token_ids(query: str, doc: str, instruction: str) -> list[int]:
    """拼接 Qwen3-Reranker 官方提示词，并只对中间主体截断以保证 suffix 完整保留。"""
    assert state.hf_tokenizer is not None
    body = f"<Instruct>: {instruction}\n<Query>: {query}\n<Document>: {doc}"
    max_body_len = max(1, state.max_length - len(state.prefix_ids) - len(state.suffix_ids))
    body_ids = state.hf_tokenizer.encode(
        body,
        add_special_tokens=False,
        truncation=True,
        max_length=max_body_len,
    )
    return state.prefix_ids + body_ids + state.suffix_ids


def _score_sub_batch(batch_seqs: list[list[int]]) -> list[float]:
    """对同一微批执行右填充、Qwen3Model 前向与 yes/no logit 差值 sigmoid 打分。"""
    assert state.model is not None and state.head_weight is not None
    bsz = len(batch_seqs)
    max_len = max(len(seq) for seq in batch_seqs)

    input_np = np.full((bsz, max_len), state.pad_token_id, dtype=np.int32)
    mask_np = np.zeros((bsz, max_len), dtype=np.int32)
    last_indices_np = np.empty(bsz, dtype=np.int32)

    for row, seq in enumerate(batch_seqs):
        seq_len = len(seq)
        input_np[row, :seq_len] = seq
        mask_np[row, :seq_len] = 1
        last_indices_np[row] = seq_len - 1

    input_ids = mx.array(input_np)
    attention_mask = mx.array(mask_np)
    last_indices = mx.array(last_indices_np)

    # 直接调用内层 Qwen3Model 获取未 L2 归一化的隐藏状态，再投影到 [no, yes] logits
    hidden = state.model.model(input_ids, attention_mask=attention_mask)
    last_hidden = hidden[mx.arange(bsz), last_indices].astype(mx.float32)
    logits_2 = last_hidden @ state.head_weight
    probs = mx.sigmoid(logits_2[:, 1] - logits_2[:, 0])
    mx.eval(probs)
    return [float(x) for x in probs.tolist()]


def _score_all_sync(query: str, documents: list[str], instruction: str) -> tuple[list[float], int]:
    """按序列长度分桶微批推理，还原原始顺序得分与总输入 token 数。"""
    if not documents:
        return [], 0

    tokenized = [
        (idx, _build_pair_token_ids(query, doc, instruction))
        for idx, doc in enumerate(documents)
    ]
    total_tokens = sum(len(ids) for _, ids in tokenized)

    # 按长度升序排列，减少同批右填充浪费的 Metal 计算量
    tokenized.sort(key=lambda item: len(item[1]))

    scores = [0.0] * len(documents)
    step = max(1, state.sub_batch_size)

    try:
        for start in range(0, len(tokenized), step):
            chunk = tokenized[start : start + step]
            batch_scores = _score_sub_batch([ids for _, ids in chunk])
            for (orig_idx, _), score in zip(chunk, batch_scores):
                scores[orig_idx] = score
        return scores, total_tokens
    finally:
        # 定期释放 Metal 中间缓冲池，防止长驻服务常驻内存缓步上涨
        mx.clear_cache()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    t0 = time.perf_counter()
    resolved_path = Path(mlx_utils.get_model_path(state.model_path))
    with open(resolved_path / "config.json", "r", encoding="utf-8") as f:
        config = json.load(f)

    model, tokenizer = mlx_utils.load(str(resolved_path))
    hf_tok = getattr(tokenizer, "_tokenizer", tokenizer)

    token_false_id = hf_tok.convert_tokens_to_ids("no")
    token_true_id = hf_tok.convert_tokens_to_ids("yes")
    unk_id = getattr(hf_tok, "unk_token_id", None)
    for tok_name, tok_id in (("no", token_false_id), ("yes", token_true_id)):
        if not isinstance(tok_id, int) or tok_id < 0 or (unk_id is not None and tok_id == unk_id):
            raise RuntimeError(f"Tokenizer 缺少有效 '{tok_name}' token ID: {tok_id}")

    head_weight = _extract_yes_no_head(
        resolved_path, config, model, token_false_id, token_true_id
    )

    if state.quantize == "8bit":
        nn.quantize(model, group_size=64, bits=8)
    mx.eval(model.parameters(), head_weight)

    state.model = model
    state.tokenizer = tokenizer
    state.hf_tokenizer = hf_tok
    state.head_weight = head_weight
    state.prefix_ids = hf_tok.encode(PREFIX, add_special_tokens=False)
    state.suffix_ids = hf_tok.encode(SUFFIX, add_special_tokens=False)
    if hf_tok.pad_token_id is not None:
        state.pad_token_id = int(hf_tok.pad_token_id)
    elif hf_tok.eos_token_id is not None:
        state.pad_token_id = int(hf_tok.eos_token_id)
    else:
        state.pad_token_id = 0

    # 启动时预热一次，提前完成 Metal 内核编译
    _score_all_sync("warmup query", ["warmup document"], state.default_instruction)
    elapsed = time.perf_counter() - t0
    print(
        f"[mlx-rerank] 模型已就绪: model={state.served_model_name} "
        f"quantize={state.quantize} max_length={state.max_length} load={elapsed:.2f}s",
        flush=True,
    )
    yield


app = FastAPI(title="CodeRecall MLX Rerank Server", lifespan=lifespan)


@app.get("/health")
def health():
    if state.model is None or state.head_weight is None:
        raise HTTPException(status_code=503, detail="model loading")
    return {
        "status": "ok",
        "model": state.served_model_name,
        "quantize": state.quantize,
        "max_length": state.max_length,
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


@app.post("/v1/rerank")
async def rerank(req: RerankRequest):
    if state.model is None or state.head_weight is None:
        raise HTTPException(status_code=503, detail="model loading")

    doc_texts = [_extract_doc_text(item) for item in req.documents]
    if len(doc_texts) == 0:
        return {
            "id": f"rerank-{uuid.uuid4().hex[:12]}",
            "model": req.model or state.served_model_name,
            "results": [],
            "meta": {"tokens": {"input_tokens": 0}},
        }

    instruction = req.instruction or state.default_instruction
    async with state.gpu_lock:
        scores, input_tokens = await asyncio.to_thread(
            _score_all_sync, req.query, doc_texts, instruction
        )

    ranked = sorted(enumerate(scores), key=lambda item: (-item[1], item[0]))
    if req.top_n is not None and req.top_n > 0:
        ranked = ranked[: req.top_n]

    results = []
    for idx, score in ranked:
        entry: dict[str, Any] = {
            "index": idx,
            "relevance_score": score,
        }
        if req.return_documents:
            entry["document"] = {"text": doc_texts[idx]}
        results.append(entry)

    return {
        "id": f"rerank-{uuid.uuid4().hex[:12]}",
        "model": req.model or state.served_model_name,
        "results": results,
        "meta": {"tokens": {"input_tokens": input_tokens}},
    }


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="CodeRecall Apple Silicon MLX Rerank 服务")
    parser.add_argument(
        "--model",
        default="Qwen/Qwen3-Reranker-0.6B",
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
    parser.add_argument("--port", type=int, default=18082, help="监听端口")
    parser.add_argument("--max-length", type=int, default=8192, help="单条最大 token 截断长度")
    parser.add_argument(
        "--sub-batch-size",
        type=int,
        default=16,
        help="GPU 单次前向微批大小（默认 16）",
    )
    parser.add_argument(
        "--instruction",
        default=DEFAULT_INSTRUCTION,
        help="默认 Rerank 检索指令（英文效果最佳）",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    state.model_path = args.model
    state.served_model_name = args.served_name or os.path.basename(args.model.rstrip("/"))
    state.quantize = args.quantize
    state.max_length = args.max_length
    state.sub_batch_size = args.sub_batch_size
    state.default_instruction = args.instruction

    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
