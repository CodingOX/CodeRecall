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
import heapq
import math
import os
import time
from contextlib import asynccontextmanager
from dataclasses import dataclass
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
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from mlx_embeddings import utils as mlx_utils
from mlx_embeddings.models.base import normalize_embeddings
from pydantic import BaseModel, Field


class EmbeddingRequest(BaseModel):
    model: str | None = None
    input: Union[str, list[str]]
    encoding_format: Literal["float", "base64"] = "float"


@dataclass
class _QueueEntry:
    """优先级队列等待节点：用 counted 标志保证队列计数严格守恒。"""

    priority: int
    seq: int
    is_high: bool
    future: asyncio.Future[None]
    counted: bool = True

    def __lt__(self, other: "_QueueEntry") -> bool:
        return (self.priority, self.seq) < (other.priority, other.seq)


class GpuPriorityScheduler:
    """
    有界优先级 GPU 调度器（背压 + 查询优先）。

    - 同一时刻仅允许 1 个请求持有 Metal GPU 推理权，防止显存抖动与 OOM。
    - 小批量查询（len(texts) <= high_priority_max_texts）享有高优先级，可直接插队到
      后台索引批次前面，并独享 high_priority_reserve 预留排队名额，避免被后台索引饿死。
    - 普通批次超出 max_queue_size 时立即返回 False，由 HTTP 层秒返 429 触发客户端降速。
    """

    def __init__(
        self,
        max_queue_size: int = 4,
        high_priority_reserve: int = 2,
    ) -> None:
        self.max_queue_size = max(0, max_queue_size)
        self.high_priority_reserve = max(1, high_priority_reserve)
        self._running = False
        self._seq = 0
        self._waiters: list[_QueueEntry] = []
        self._queued_normal = 0
        self._queued_high = 0
        self.rejected_total = 0
        self.cancelled_total = 0

    @property
    def in_flight(self) -> int:
        return (1 if self._running else 0) + self._queued_normal + self._queued_high

    @property
    def queued(self) -> int:
        return self._queued_normal + self._queued_high

    def _decrement_queue(self, entry: _QueueEntry) -> None:
        if not entry.counted:
            return
        entry.counted = False
        if entry.is_high:
            self._queued_high = max(0, self._queued_high - 1)
        else:
            self._queued_normal = max(0, self._queued_normal - 1)

    async def acquire(self, is_high_priority: bool) -> bool:
        """尝试获取 GPU 推理权；队列满时立即返回 False（非阻塞背压）。"""
        if not self._running:
            self._running = True
            return True

        if is_high_priority:
            # 高优先级查询允许使用独立预留槽位，即使后台索引队列已满也不被拒
            if (
                self._queued_high >= self.high_priority_reserve
                and self._queued_normal + self._queued_high >= self.max_queue_size
            ):
                self.rejected_total += 1
                return False
        else:
            if self._queued_normal >= self.max_queue_size:
                self.rejected_total += 1
                return False

        loop = asyncio.get_running_loop()
        self._seq += 1
        entry = _QueueEntry(
            priority=0 if is_high_priority else 1,
            seq=self._seq,
            is_high=is_high_priority,
            future=loop.create_future(),
        )
        heapq.heappush(self._waiters, entry)
        if is_high_priority:
            self._queued_high += 1
        else:
            self._queued_normal += 1

        try:
            await entry.future
            return True
        except BaseException:
            if entry.future.done() and not entry.future.cancelled():
                # 唤醒与取消并发竞态：GPU 权已移交，必须归还给下一个等待者
                self.release()
            else:
                entry.future.cancel()
                self._decrement_queue(entry)
                self.cancelled_total += 1
            raise

    def release(self) -> None:
        """释放 GPU 推理权并唤醒堆顶最高优先级的有效等待者。"""
        while self._waiters:
            entry = heapq.heappop(self._waiters)
            self._decrement_queue(entry)
            if entry.future.cancelled() or entry.future.done():
                continue
            entry.future.set_result(None)
            self._running = True
            return
        self._running = False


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
        self.use_qwen3_fast_forward: bool = False
        self.max_queue_size: int = 4
        self.retry_after_seconds: int = 2
        self.high_priority_max_texts: int = 4
        # Metal GPU 有界优先级调度器：串行保护 + 队列上限背压 + 查询优先插队
        self.scheduler = GpuPriorityScheduler(max_queue_size=self.max_queue_size)


state = ServerState()


def _supports_qwen3_fast_forward(model, hf_tok) -> bool:
    """探测当前模型与分词器是否满足 Qwen3 原生因果 GQA 快速前向条件。"""
    if getattr(model, "model_type", None) != "qwen3":
        return False
    if getattr(hf_tok, "padding_side", "right") != "right":
        return False
    inner = getattr(model, "model", None)
    layers = getattr(inner, "layers", None)
    if inner is None or not layers:
        return False
    layer0 = layers[0]
    attn = getattr(layer0, "self_attn", None)
    return all(
        hasattr(obj, attr)
        for obj, attr in (
            (inner, "embed_tokens"),
            (inner, "norm"),
            (layer0, "input_layernorm"),
            (layer0, "post_attention_layernorm"),
            (layer0, "mlp"),
            (attn, "q_norm"),
            (attn, "k_norm"),
            (attn, "rotary_emb"),
            (attn, "q_proj"),
            (attn, "k_proj"),
            (attn, "v_proj"),
            (attn, "o_proj"),
        )
    )


def _qwen3_fast_forward(model, input_ids: mx.array, attention_mask: mx.array) -> mx.array:
    """Right-padded Qwen3 快速前向：跳过 4D 掩码构造与 KV 复制，直调原生因果 GQA。"""
    h = model.model.embed_tokens(input_ids)
    for layer in model.model.layers:
        residual = h
        x = layer.input_layernorm(h)
        attn = layer.self_attn
        bsz, q_len, _ = x.shape
        q = attn.q_proj(x).reshape(bsz, q_len, attn.num_heads, attn.head_dim).transpose(0, 2, 1, 3)
        k = (
            attn.k_proj(x)
            .reshape(bsz, q_len, attn.num_key_value_heads, attn.head_dim)
            .transpose(0, 2, 1, 3)
        )
        v = (
            attn.v_proj(x)
            .reshape(bsz, q_len, attn.num_key_value_heads, attn.head_dim)
            .transpose(0, 2, 1, 3)
        )
        q = attn.rotary_emb(attn.q_norm(q))
        k = attn.rotary_emb(attn.k_norm(k))
        attn_out = mx.fast.scaled_dot_product_attention(
            q, k, v, scale=1.0 / math.sqrt(attn.head_dim), mask="causal"
        )
        h = residual + attn.o_proj(
            attn_out.transpose(0, 2, 1, 3).reshape(bsz, q_len, attn.num_heads * attn.head_dim)
        )
        h = h + layer.mlp(layer.post_attention_layernorm(h))

    h = model.model.norm(h)
    seq_lens = mx.maximum(attention_mask.sum(axis=1) - 1, 0)
    pooled = h[mx.arange(h.shape[0]), seq_lens]
    return normalize_embeddings(pooled).astype(mx.float32)


def _run_model_batch(ids_np: np.ndarray, mask_np: np.ndarray) -> np.ndarray:
    """在 Metal GPU 上执行前向推理并返回 L2 归一化 float32 向量。"""
    input_ids = mx.array(ids_np)
    attention_mask = mx.array(mask_np)
    if state.use_qwen3_fast_forward:
        embeds = _qwen3_fast_forward(state.model, input_ids, attention_mask)
    else:
        outputs = state.model(input_ids, attention_mask=attention_mask)
        embeds = outputs.text_embeds.astype(mx.float32)
    mx.eval(embeds)

    arr = np.array(embeds, dtype=np.float32)
    # 兜底 L2 归一化，确保所有模型返回单位向量
    norms = np.linalg.norm(arr, axis=1, keepdims=True)
    return arr / np.maximum(norms, 1e-12)


def _prepare_sub_batches(
    texts: list[str],
) -> tuple[list[tuple[list[int] | None, np.ndarray, np.ndarray]], int]:
    """在 CPU 侧完成分词、按长度排序与紧致 padding 组批，不占用 GPU 锁。"""
    hf_tok = getattr(state.tokenizer, "_tokenizer", state.tokenizer)
    step = max(1, state.sub_batch_size)

    if len(texts) <= step:
        encoded = hf_tok(
            texts,
            padding=True,
            truncation=True,
            max_length=state.max_length,
            return_tensors="np",
        )
        prompt_tokens = int(encoded["attention_mask"].sum())
        return [(None, encoded["input_ids"], encoded["attention_mask"])], prompt_tokens

    raw_ids = hf_tok(
        texts,
        padding=False,
        truncation=True,
        max_length=state.max_length,
    )["input_ids"]
    order = sorted(range(len(texts)), key=lambda i: len(raw_ids[i]))
    pad_id = hf_tok.pad_token_id if hf_tok.pad_token_id is not None else 0
    left_pad = getattr(hf_tok, "padding_side", "right") == "left"

    prepared: list[tuple[list[int] | None, np.ndarray, np.ndarray]] = []
    total_tokens = 0

    for start in range(0, len(order), step):
        b_idxs = order[start : start + step]
        max_len = max(1, max(len(raw_ids[i]) for i in b_idxs))
        ids_np = np.full((len(b_idxs), max_len), pad_id, dtype=np.int32)
        mask_np = np.zeros((len(b_idxs), max_len), dtype=np.int32)
        for row, orig_idx in enumerate(b_idxs):
            seq = raw_ids[orig_idx]
            seq_len = len(seq)
            if seq_len == 0:
                continue
            if left_pad:
                ids_np[row, max_len - seq_len :] = seq
                mask_np[row, max_len - seq_len :] = 1
            else:
                ids_np[row, :seq_len] = seq
                mask_np[row, :seq_len] = 1

        total_tokens += int(mask_np.sum())
        prepared.append((b_idxs, ids_np, mask_np))

    return prepared, total_tokens


def _run_prepared_batches(
    prepared: list[tuple[list[int] | None, np.ndarray, np.ndarray]],
    total_count: int,
) -> np.ndarray:
    """在 Metal GPU 锁内顺序执行预处理好的微批推理，并按原始顺序还原输出。"""
    try:
        if len(prepared) == 1 and prepared[0][0] is None:
            return _run_model_batch(prepared[0][1], prepared[0][2])

        out = np.empty((total_count, state.dimensions), dtype=np.float32)
        for b_idxs, ids_np, mask_np in prepared:
            part = _run_model_batch(ids_np, mask_np)
            if b_idxs is None:
                return part
            out[b_idxs] = part
        return out
    finally:
        if not hasattr(mx, "set_cache_limit"):
            mx.clear_cache()


async def _run_prepared_batches_cancellable(
    prepared: list[tuple[list[int] | None, np.ndarray, np.ndarray]],
    total_count: int,
    request: Request,
) -> np.ndarray | None:
    """
    在 Metal GPU 锁内逐微批执行推理；每批前后检查客户端是否已断连。

    客户端若已超时断开则返回 None，立即释放 GPU 槽位止损，避免为已作废请求空烧算力。
    """
    try:
        if len(prepared) == 1 and prepared[0][0] is None:
            if await request.is_disconnected():
                return None
            return await asyncio.to_thread(_run_model_batch, prepared[0][1], prepared[0][2])

        out = np.empty((total_count, state.dimensions), dtype=np.float32)
        for b_idxs, ids_np, mask_np in prepared:
            if await request.is_disconnected():
                return None
            part = await asyncio.to_thread(_run_model_batch, ids_np, mask_np)
            if b_idxs is None:
                return part
            out[b_idxs] = part
        return out
    finally:
        if not hasattr(mx, "set_cache_limit"):
            mx.clear_cache()


def _encode_all_sync(texts: list[str]) -> tuple[np.ndarray, int]:
    """同步完成预处理与 GPU 推理（供预热阶段使用）。"""
    if not texts:
        return np.zeros((0, state.dimensions), dtype=np.float32), 0
    prepared, total_tokens = _prepare_sub_batches(texts)
    return _run_prepared_batches(prepared, len(texts)), total_tokens


def _to_base64_f32(vec: np.ndarray) -> str:
    raw = np.ascontiguousarray(vec, dtype="<f4").tobytes()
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
    hf_tok = getattr(tokenizer, "_tokenizer", tokenizer)
    state.use_qwen3_fast_forward = _supports_qwen3_fast_forward(model, hf_tok)
    if hasattr(mx, "set_cache_limit"):
        # 上限控制代替每次请求 clear_cache，兼顾吞吐与常驻内存上限
        mx.set_cache_limit(1024 * 1024 * 1024)

    # 预热一次并探测实际向量维度
    probe_vec, _ = _encode_all_sync(["warmup"])
    state.dimensions = int(probe_vec.shape[1])
    elapsed = time.perf_counter() - t0
    print(
        f"[mlx-embedding] 模型已就绪: model={state.served_model_name} "
        f"quantize={state.quantize} dims={state.dimensions} "
        f"fast_qwen3={state.use_qwen3_fast_forward} "
        f"max_queue={state.max_queue_size} load={elapsed:.2f}s",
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
        "in_flight": state.scheduler.in_flight,
        "queued": state.scheduler.queued,
        "max_queue_size": state.scheduler.max_queue_size,
        "rejected_total": state.scheduler.rejected_total,
        "cancelled_total": state.scheduler.cancelled_total,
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
async def create_embeddings(req: EmbeddingRequest, request: Request):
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

    is_high_priority = len(texts) <= state.high_priority_max_texts

    # 先过有界背压队列，队列已满时立即 429 拒收（不浪费 CPU 做分词与 padding）
    acquired = await state.scheduler.acquire(is_high_priority=is_high_priority)
    if not acquired:
        return JSONResponse(
            status_code=429,
            headers={"Retry-After": str(state.retry_after_seconds)},
            content={
                "error": {
                    "message": (
                        f"server busy: embedding queue full "
                        f"(queued={state.scheduler.queued}, max={state.scheduler.max_queue_size})"
                    ),
                    "type": "rate_limit_error",
                    "code": "queue_full",
                }
            },
        )

    try:
        # 排队期间若客户端已超时断开，直接丢弃释放 GPU 槽位
        if await request.is_disconnected():
            state.scheduler.cancelled_total += 1
            return JSONResponse(
                status_code=499,
                content={"error": {"message": "client disconnected before inference"}},
            )

        # 已拿到执行权后再执行分词与逐微批推理，微批间隙支持断连即时止损
        prepared, prompt_tokens = await asyncio.to_thread(_prepare_sub_batches, texts)
        vectors = await _run_prepared_batches_cancellable(prepared, len(texts), request)
        if vectors is None:
            state.scheduler.cancelled_total += 1
            return JSONResponse(
                status_code=499,
                content={"error": {"message": "client disconnected during inference"}},
            )
    finally:
        state.scheduler.release()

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
    parser.add_argument(
        "--max-queue-size",
        type=int,
        default=4,
        help="GPU 等待队列最大深度（默认 4，超限立即返回 HTTP 429 背压）",
    )
    parser.add_argument(
        "--retry-after",
        type=int,
        default=2,
        help="触发 429 背压时返回的 Retry-After 秒数（默认 2）",
    )
    parser.add_argument(
        "--high-priority-max-texts",
        type=int,
        default=4,
        help="单次请求文本条数不超过此阈值时走高优先级通道，优先于后台索引（默认 4）",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    state.model_path = args.model
    state.served_model_name = args.served_name or os.path.basename(args.model.rstrip("/"))
    state.quantize = args.quantize
    state.max_length = args.max_length
    state.sub_batch_size = args.sub_batch_size
    state.max_queue_size = max(0, args.max_queue_size)
    state.retry_after_seconds = max(1, args.retry_after)
    state.high_priority_max_texts = max(1, args.high_priority_max_texts)
    state.scheduler = GpuPriorityScheduler(max_queue_size=state.max_queue_size)

    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
