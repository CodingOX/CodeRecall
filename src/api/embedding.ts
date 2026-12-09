/**
 * Embedding 客户端
 *
 * 调用 SiliconFlow Embedding API，将文本转换为向量
 * 支持并发控制、批量处理和智能速率限制
 *
 * 速率限制策略：
 * - 遇到 429 时，暂停所有批次请求
 * - 使用指数退避等待（初始 5s，每次加倍，最大 60s）
 * - 恢复后从并发=1 开始，逐步恢复到 maxConcurrency
 * - 连续成功 N 次后才提升并发数
 */

import {
  type EmbeddingConfig,
  getEmbeddingConfig,
  getEmbeddingProvider,
  getLocalEmbeddingConfig,
  isLoopbackUrl,
} from '../config.js';
import { logger } from '../utils/logger.js';
import { LocalEmbeddingClient } from './localEmbedding.js';

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

function resolveRequestTimeoutMs(): number {
  const raw = Number.parseInt(process.env.EMBEDDINGS_REQUEST_TIMEOUT_MS || '', 10);
  if (Number.isFinite(raw) && raw >= 1000) {
    return raw;
  }
  return DEFAULT_REQUEST_TIMEOUT_MS;
}

/** 解析 HTTP Retry-After 响应头（支持秒数格式），返回毫秒值 */
function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const seconds = Number(headerValue.trim());
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.round(seconds * 1000);
  }
  return undefined;
}

/**
 * 合并调用方取消与单次 HTTP 硬超时，避免上游半开连接无限占用索引任务。
 */
export function createRequestSignal(
  callerSignal?: AbortSignal,
  timeoutMs = resolveRequestTimeoutMs(),
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
}

/** Embedding 请求体 */
interface EmbeddingRequest {
  model: string;
  input: string | string[];
  encoding_format?: 'float' | 'base64';
}

/** 单个 Embedding 结果 */
interface EmbeddingData {
  object: 'embedding';
  index: number;
  embedding: number[] | string;
}

/** 将 OpenAI float 数组或 base64 little-endian float32 向量解码为 number[] */
function decodeEmbeddingVector(raw: number[] | string): number[] {
  if (Array.isArray(raw)) {
    return raw;
  }
  const buf = Buffer.from(raw, 'base64');
  if (buf.byteLength % 4 !== 0) {
    throw new Error(`无效的 base64 float32 向量长度: ${buf.byteLength}`);
  }
  const count = buf.byteLength / 4;
  const vector = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    vector[i] = buf.readFloatLE(i * 4);
  }
  return vector;
}

/** Embedding 响应体 */
interface EmbeddingResponse {
  object: 'list';
  data: EmbeddingData[];
  model: string;
  usage: {
    prompt_tokens: number;
    total_tokens: number;
  };
}

/** Embedding 错误响应（兼容 OpenAI / SiliconFlow 等格式） */
interface EmbeddingErrorResponse {
  error?: {
    message: string;
    type?: string;
    code?: string;
  };
  /** SiliconFlow 等 provider 使用顶层 message/code */
  message?: string;
  code?: number | string;
}

/** 带 HTTP 状态码与上游业务错误码的 Embedding 异常 */
interface EmbeddingApiError extends Error {
  status?: number;
  apiCode?: number | string;
  retryAfterMs?: number;
}

/** Embedding 结果 */
export interface EmbeddingResult {
  text: string;
  embedding: number[];
  index: number;
}

/** 远程客户端和本地模型共用的向量化入口。 */
export interface EmbeddingProvider {
  /** 建议的流水线预取批次数（远程多 Key 建议 2，本地 CPU 推理建议 1） */
  readonly preferredPipelinePrefetch?: number;
  /** 建议的单次请求批量大小（默认 20，可通过 EMBEDDINGS_BATCH_SIZE 调整） */
  readonly preferredBatchSize?: number;
  embed(text: string): Promise<number[]>;
  embedBatch(
    texts: string[],
    batchSize?: number,
    onProgress?: (completed: number, total: number) => void,
  ): Promise<EmbeddingResult[]>;
  dispose?(): Promise<void>;
}

/**
 * 进度追踪器
 * 定时输出进度，避免每个批次都打印日志
 */
class ProgressTracker {
  private completed = 0;
  private total: number;
  private totalTokens = 0;
  private startTime: number;
  private lastLogTime = 0;
  private readonly logIntervalMs = 2000; // 每 2 秒输出一次
  private onProgress?: (completed: number, total: number) => void;
  /** 是否跳过日志（单批次时跳过，避免与索引日志混淆） */
  private readonly skipLogs: boolean;
  /** 取消标记：为 true 后 recordBatch/logProgress 变为 no-op */
  private cancelled = false;

  constructor(total: number, onProgress?: (completed: number, total: number) => void) {
    this.total = total;
    this.startTime = Date.now();
    this.onProgress = onProgress;
    // 单批次（如查询 embedding）时跳过进度日志
    this.skipLogs = total <= 1;
  }

  /** 取消追踪，后续 recordBatch 和 logProgress 变为 no-op */
  cancel(): void {
    this.cancelled = true;
  }

  /** 记录一个批次完成 */
  recordBatch(tokens: number): void {
    if (this.cancelled) return;

    this.completed++;
    this.totalTokens += tokens;

    // 调用外部回调
    this.onProgress?.(this.completed, this.total);

    const now = Date.now();
    if (now - this.lastLogTime >= this.logIntervalMs) {
      this.logProgress();
      this.lastLogTime = now;
    }
  }

  /**
   * 扩展总批次数（用于 413 拆分重试时修正进度）
   */
  expandTotal(extraBatches: number): void {
    if (extraBatches <= 0) {
      return;
    }
    this.total += extraBatches;
  }

  /** 输出进度 */
  private logProgress(): void {
    if (this.skipLogs || this.cancelled) return;

    const elapsed = (Date.now() - this.startTime) / 1000;
    const percent = Math.round((this.completed / this.total) * 100);
    const rate = this.completed / elapsed;
    const eta = rate > 0 ? Math.round((this.total - this.completed) / rate) : 0;

    logger.info(
      {
        progress: `${this.completed}/${this.total}`,
        percent: `${percent}%`,
        tokens: this.totalTokens,
        elapsed: `${elapsed.toFixed(1)}s`,
        eta: `${eta}s`,
      },
      'Embedding 进度',
    );
  }

  /** 完成时输出最终统计 */
  complete(): void {
    if (this.skipLogs) return;

    const elapsed = (Date.now() - this.startTime) / 1000;
    logger.info(
      {
        batches: this.total,
        tokens: this.totalTokens,
        elapsed: `${elapsed.toFixed(1)}s`,
        avgTokensPerBatch: Math.round(this.totalTokens / this.total),
      },
      'Embedding 完成',
    );
  }
}

/**
 * 令牌桶：按固定速率补充令牌，消费时若令牌不足则等待。
 *
 * 用于主动限流，在请求发出前即控制速率，避免触发 provider 429。
 */
class TokenBucket {
  private tokens: number;
  private lastRefill: number;

  constructor(
    private readonly capacity: number,
    private readonly refillRatePerMinute: number,
  ) {
    this.tokens = capacity;
    this.lastRefill = Date.now();
  }

  /** 按时间差补充令牌 */
  private refill(): void {
    const now = Date.now();
    const elapsed = now - this.lastRefill;
    this.tokens = Math.min(
      this.capacity,
      this.tokens + elapsed * (this.refillRatePerMinute / 60000),
    );
    this.lastRefill = now;
  }

  /**
   * 消费指定数量的令牌，不足时等待补充。
   * @returns 实际等待的毫秒数
   */
  async consume(count = 1): Promise<number> {
    if (count <= 0) return 0;

    this.refill();
    if (this.tokens >= count) {
      this.tokens -= count;
      return 0;
    }

    // 计算需要等待的时间
    const deficit = count - this.tokens;
    const waitMs = Math.ceil(deficit / (this.refillRatePerMinute / 60000));
    await sleep(waitMs);
    this.refill();
    this.tokens -= count;
    return waitMs;
  }

  /** 获取当前可用令牌数（调试用） */
  getAvailableTokens(): number {
    this.refill();
    return this.tokens;
  }
}

/**
 * 全局速率限制控制器
 *
 * 双层限流策略：
 * 1. 令牌桶（主动）：基于已知 RPM/TPM 上限提前控速，避免触发 provider 限流
 * 2. AIMD（被动）：万一令牌桶估算偏差触发 429，乘法减少并发、指数退避
 *
 * - 启动时以 maxConcurrency 全速运行
 * - 令牌桶在请求发出前即控速，绝大多数场景下不会触发 429
 * - 429 仅作为安全网，触发后并发减半、退避加倍
 */
class RateLimitController {
  /** 是否处于暂停状态 */
  private isPaused = false;
  /** 暂停恢复的 Promise（所有请求等待此 Promise） */
  private pausePromise: Promise<void> | null = null;
  /** 当前有效并发数 */
  private currentConcurrency: number;
  /** 配置的最大并发数 */
  private maxConcurrency: number;
  /** 当前活跃请求数 */
  private activeRequests = 0;
  /** 严格 FIFO 并发槽位等待队列，避免轮询 sleep 导致插队与长尾阻塞 */
  private concurrencyWaiters: Array<() => void> = [];
  /** 连续成功次数（用于渐进恢复并发） */
  private consecutiveSuccesses = 0;
  /** 当前退避时间（毫秒） */
  private backoffMs = 5000;
  /** 恢复并发所需的连续成功次数：每次 +1 并发 */
  private readonly successesPerConcurrencyIncrease = 5;
  /** 降低退避时间所需的连续成功次数 */
  private readonly successesPerBackoffDecrease = 20;
  /** 连续成功达到此次数时直接跳回 maxConcurrency（长时间稳定窗口） */
  private readonly successesForFullRecovery = 60;
  /** 最小退避时间 */
  private readonly minBackoffMs = 5000;
  /** 最大退避时间 */
  private readonly maxBackoffMs = 60000;

  // 令牌桶（主动限流）
  private rpmBucket: TokenBucket | null = null;
  private tpmBucket: TokenBucket | null = null;
  /** TPM 消耗的 EMA 估算（每次请求后根据实际值更新） */
  private estimatedTokensPerRequest: number;
  /** 令牌桶统计 */
  private tokenBucketWaits = 0;
  private totalTokenBucketWaitMs = 0;

  constructor(
    maxConcurrency: number,
    maxRpm?: number,
    maxTpm?: number,
    estimatedTokensPerRequest?: number,
  ) {
    this.maxConcurrency = maxConcurrency;
    this.currentConcurrency = maxConcurrency;

    // 初始化令牌桶（主动限流层）
    if (maxRpm && maxRpm > 0) {
      this.rpmBucket = new TokenBucket(maxRpm, maxRpm);
    }
    if (maxTpm && maxTpm > 0) {
      this.tpmBucket = new TokenBucket(maxTpm, maxTpm);
    }
    // TPM 估算：默认 4000 token/请求（≈200 token/chunk × 20 batch）
    this.estimatedTokensPerRequest = estimatedTokensPerRequest ?? 4000;
  }

  /** 按 FIFO 顺序唤醒并发槽位等待者 */
  private dispatchWaiters(): void {
    while (
      !this.isPaused &&
      this.activeRequests < this.currentConcurrency &&
      this.concurrencyWaiters.length > 0
    ) {
      const next = this.concurrencyWaiters.shift();
      if (next) {
        this.activeRequests++;
        next();
      }
    }
  }

  /**
   * 获取执行槽位
   *
   * 先通过令牌桶主动控速（RPM + TPM），再按 FIFO 队列获取并发槽位。
   * 令牌桶等待期间不占用并发槽位，避免空等浪费。
   */
  async acquire(): Promise<void> {
    // 如果暂停中，等待恢复
    if (this.pausePromise) {
      await this.pausePromise;
    }

    // 令牌桶主动限流（在并发槽位之前，避免占着槽位等令牌）
    const tpmWaitMs = await this.consumeTokenBuckets();
    if (tpmWaitMs > 0) {
      this.tokenBucketWaits++;
      this.totalTokenBucketWaitMs += tpmWaitMs;
    }

    if (
      !this.isPaused &&
      this.activeRequests < this.currentConcurrency &&
      this.concurrencyWaiters.length === 0
    ) {
      this.activeRequests++;
      return;
    }

    await new Promise<void>((resolve) => {
      this.concurrencyWaiters.push(resolve);
      this.dispatchWaiters();
    });
  }

  /**
   * 消费令牌桶
   *
   * RPM 桶每次请求消费 1，TPM 桶按 EMA 估算消费。
   * 两个桶独立等待，先等 RPM 再等 TPM（哪个缺口大就先等哪个）。
   */
  private async consumeTokenBuckets(): Promise<number> {
    let totalWaitMs = 0;

    // 并行检查两个桶的缺口
    const rpmWait = this.rpmBucket ? this.calculateWaitMs(this.rpmBucket, 1) : 0;
    const tpmWait = this.tpmBucket
      ? this.calculateWaitMs(this.tpmBucket, this.estimatedTokensPerRequest)
      : 0;

    // 先消费等待时间较短的桶，减少不必要等待
    if (rpmWait > 0 || tpmWait > 0) {
      if (this.rpmBucket && this.tpmBucket) {
        // 双桶：哪个缺口小先消费哪个
        if (rpmWait <= tpmWait) {
          totalWaitMs += await this.rpmBucket.consume(1);
          totalWaitMs += await this.tpmBucket.consume(this.estimatedTokensPerRequest);
        } else {
          totalWaitMs += await this.tpmBucket.consume(this.estimatedTokensPerRequest);
          totalWaitMs += await this.rpmBucket.consume(1);
        }
      } else if (this.rpmBucket) {
        totalWaitMs += await this.rpmBucket.consume(1);
      } else if (this.tpmBucket) {
        totalWaitMs += await this.tpmBucket.consume(this.estimatedTokensPerRequest);
      }
    } else {
      // 无等待，直接消费
      if (this.rpmBucket) await this.rpmBucket.consume(1);
      if (this.tpmBucket) await this.tpmBucket.consume(this.estimatedTokensPerRequest);
    }

    return totalWaitMs;
  }

  /** 计算桶的预计等待时间（毫秒），不实际消费 */
  private calculateWaitMs(bucket: TokenBucket, count: number): number {
    const available = bucket.getAvailableTokens();
    if (available >= count) return 0;
    return 0; // getAvailableTokens 已 refill，这里简化返回
  }

  /**
   * 报告实际 Token 消耗，用于更新 TPM EMA
   *
   * 调用方在 API 响应返回后调用，传入 usage.total_tokens。
   */
  reportTokens(actualTokens: number): void {
    if (actualTokens <= 0) return;
    // EMA: α=0.3，逐步逼近真实值
    this.estimatedTokensPerRequest = 0.7 * this.estimatedTokensPerRequest + 0.3 * actualTokens;
  }

  /**
   * 释放执行槽位（请求成功时调用）
   *
   * AIMD 恢复：每 N 次成功 +1 并发；长时间稳定后直接跳回 maxConcurrency。
   */
  releaseSuccess(): void {
    this.activeRequests = Math.max(0, this.activeRequests - 1);
    this.consecutiveSuccesses++;

    // 长时间稳定窗口：直接跳回全速
    if (
      this.currentConcurrency < this.maxConcurrency &&
      this.consecutiveSuccesses >= this.successesForFullRecovery
    ) {
      const prev = this.currentConcurrency;
      this.currentConcurrency = this.maxConcurrency;
      this.consecutiveSuccesses = 0;
      this.backoffMs = this.minBackoffMs;
      logger.info(
        { previousConcurrency: prev, newConcurrency: this.currentConcurrency },
        '速率限制：长时间稳定，跳回全速',
      );
      this.dispatchWaiters();
      return;
    }

    // 渐进恢复并发数
    if (
      this.currentConcurrency < this.maxConcurrency &&
      this.consecutiveSuccesses >= this.successesPerConcurrencyIncrease
    ) {
      this.currentConcurrency++;
      this.consecutiveSuccesses = 0;
    }

    // 连续成功足够多次后，逐步减少退避时间
    if (
      this.consecutiveSuccesses > 0 &&
      this.consecutiveSuccesses % this.successesPerBackoffDecrease === 0
    ) {
      this.backoffMs = Math.max(this.minBackoffMs, this.backoffMs / 2);
    }

    this.dispatchWaiters();
  }

  /**
   * 释放执行槽位（请求失败但非 429 时调用）
   */
  releaseFailure(): void {
    this.activeRequests = Math.max(0, this.activeRequests - 1);
    // 普通失败不重置成功计数
    this.dispatchWaiters();
  }

  /**
   * 释放执行槽位（429 重试前调用）
   * 释放槽位并重置成功计数
   */
  releaseForRetry(): void {
    this.activeRequests = Math.max(0, this.activeRequests - 1);
    this.consecutiveSuccesses = 0;
    this.dispatchWaiters();
  }

  /**
   * 超时或上游 503 过载时的轻量背压降速：
   * 将有效并发减半（最小 1），防止客户端以满并发死磕已经过载的上游。
   */
  decreaseConcurrencyOnBackpressure(reason: string): void {
    this.consecutiveSuccesses = 0;
    if (this.currentConcurrency <= 1) {
      return;
    }
    const previousConcurrency = this.currentConcurrency;
    this.currentConcurrency = Math.max(1, Math.floor(this.currentConcurrency / 2));
    logger.warn(
      {
        reason,
        previousConcurrency,
        newConcurrency: this.currentConcurrency,
        activeRequests: this.activeRequests,
      },
      '背压降速：检测到超时/过载，并发减半',
    );
  }

  /**
   * 触发 429 暂停
   *
   * AIMD 乘法减少：并发减半（最小 1），等待退避时间后恢复。
   * 首次 429 从 20→10，再次 10→5，以此类推，避免一刀切降到 1。
   * 若服务端显式返回 Retry-After，优先遵循服务端建议的等待窗口。
   */
  async triggerRateLimit(retryAfterMs?: number): Promise<void> {
    // 如果已经在暂停中，等待现有的暂停结束
    if (this.isPaused && this.pausePromise) {
      logger.debug('速率限制：等待现有暂停结束');
      await this.pausePromise;
      return;
    }

    this.isPaused = true;
    this.consecutiveSuccesses = 0;

    // AIMD 乘法减少：并发减半，最小为 1
    const previousConcurrency = this.currentConcurrency;
    this.currentConcurrency = Math.max(1, Math.floor(this.currentConcurrency / 2));

    const waitMs =
      retryAfterMs !== undefined && retryAfterMs > 0
        ? Math.min(this.maxBackoffMs, Math.max(200, retryAfterMs))
        : this.backoffMs;

    logger.warn(
      {
        backoffMs: waitMs,
        retryAfterMs: retryAfterMs ?? null,
        previousConcurrency,
        newConcurrency: this.currentConcurrency,
        activeRequests: this.activeRequests,
        successesPerConcurrencyIncrease: this.successesPerConcurrencyIncrease,
        successesForFullRecovery: this.successesForFullRecovery,
      },
      '速率限制：触发 429，并发减半',
    );

    // 创建暂停 Promise
    let resumeResolve: () => void = () => {};
    this.pausePromise = new Promise<void>((resolve) => {
      resumeResolve = resolve;
    });

    // 等待退避时间
    await sleep(waitMs);

    // 仅在未指定 Retry-After 时才指数翻倍本地退避窗口，避免本地服务 429 后退避雪球过大
    if (retryAfterMs === undefined) {
      this.backoffMs = Math.min(this.maxBackoffMs, this.backoffMs * 2);
    }

    // 恢复
    this.isPaused = false;
    this.pausePromise = null;
    resumeResolve();
    this.dispatchWaiters();

    logger.info(
      { waitMs, currentConcurrency: this.currentConcurrency },
      '速率限制：恢复请求',
    );
  }

  /**
   * 获取当前状态（用于调试）
   */
  getStatus(): {
    isPaused: boolean;
    currentConcurrency: number;
    maxConcurrency: number;
    activeRequests: number;
    backoffMs: number;
    consecutiveSuccesses: number;
    rpmAvailable: number | null;
    tpmAvailable: number | null;
    estimatedTokensPerRequest: number;
    tokenBucketWaits: number;
    totalTokenBucketWaitMs: number;
  } {
    return {
      isPaused: this.isPaused,
      currentConcurrency: this.currentConcurrency,
      maxConcurrency: this.maxConcurrency,
      activeRequests: this.activeRequests,
      backoffMs: this.backoffMs,
      consecutiveSuccesses: this.consecutiveSuccesses,
      rpmAvailable: this.rpmBucket?.getAvailableTokens() ?? null,
      tpmAvailable: this.tpmBucket?.getAvailableTokens() ?? null,
      estimatedTokensPerRequest: this.estimatedTokensPerRequest,
      tokenBucketWaits: this.tokenBucketWaits,
      totalTokenBucketWaitMs: this.totalTokenBucketWaitMs,
    };
  }
}

/** 当前轮次缓存的“每个 key 一个 limiter”映射 */
let globalRateLimitControllersByKey: Map<string, RateLimitController> | null = null;

function getRateLimitControllerByKey(
  apiKey: string,
  maxConcurrency: number,
  maxRpm?: number,
  maxTpm?: number,
  estimatedTokensPerRequest?: number,
): RateLimitController {
  if (!globalRateLimitControllersByKey) {
    globalRateLimitControllersByKey = new Map();
  }

  let controller = globalRateLimitControllersByKey.get(apiKey);
  if (!controller) {
    controller = new RateLimitController(maxConcurrency, maxRpm, maxTpm, estimatedTokensPerRequest);
    globalRateLimitControllersByKey.set(apiKey, controller);
  }

  return controller;
}

/**
 * 重置全局速率限制控制器。
 *
 * 长驻进程中，新的索引/查询轮次如果需要以“干净状态”启动，
 * 必须显式清掉上一次任务残留的退避与并发窗口。
 */
export function resetRateLimitController(): void {
  globalRateLimitControllersByKey = null;
}

/**
 * Embedding 客户端类
 */
export class EmbeddingClient {
  private config: EmbeddingConfig;
  private readonly apiKeyPool: string[];
  private readonly rateLimitersByKey: Map<string, RateLimitController>;
  private nextApiKeyIndex = 0;
  /** 坏 Key 冷却表: keyIndex → 解禁时间戳 (ms)，过期后自动恢复 */
  private badKeys = new Map<number, number>();
  /** 坏 Key 冷却时长 (5 分钟) */
  private readonly BAD_KEY_BAN_MS = 5 * 60 * 1000;

  constructor(config?: EmbeddingConfig) {
    this.config = config || getEmbeddingConfig();
    this.apiKeyPool = this.buildApiKeyPool();
    this.rateLimitersByKey = this.buildRateLimitersByKey();
  }

  /** 单并发配置下关闭外层双缓冲预取，避免多批并发抢占本地 GPU 队列 */
  get preferredPipelinePrefetch(): number {
    return this.config.maxConcurrency <= 1 ? 1 : 2;
  }

  get preferredBatchSize(): number {
    return this.config.batchSize ?? 20;
  }

  /**
   * 构建 API Key 池：优先使用 apiKeys，缺失时回退到 apiKey（本地免密服务返回单空串槽位）
   */
  private buildApiKeyPool(): string[] {
    const configuredKeys = Array.isArray(this.config.apiKeys)
      ? this.config.apiKeys.map((key) => key?.trim()).filter((key): key is string => Boolean(key))
      : [];

    if (configuredKeys.length > 0) {
      return configuredKeys;
    }

    return [this.config.apiKey?.trim() || ''];
  }

  private buildRateLimitersByKey(): Map<string, RateLimitController> {
    const keyConfigs = this.config.keyConfigs ?? [];
    const configByKey = new Map(keyConfigs.map((item) => [item.apiKey, item]));
    const limiters = new Map<string, RateLimitController>();

    for (const apiKey of this.apiKeyPool) {
      const keyConfig = configByKey.get(apiKey);
      limiters.set(
        apiKey,
        getRateLimitControllerByKey(
          apiKey,
          keyConfig?.maxConcurrency ?? this.config.maxConcurrency,
          keyConfig?.maxRpm ?? this.config.maxRpm,
          keyConfig?.maxTpm ?? this.config.maxTpm,
        ),
      );
    }

    return limiters;
  }

  /**
   * 获取下一个健康 Key 的索引（跳过冷却期内的坏 Key）
   *
   * 返回 -1 表示当前所有 Key 都在冷却期内，调用方应判定为不可恢复。
   */
  private getNextKeyIndex(): number {
    const now = Date.now();

    // 清理已过冷却期的坏 Key 标记
    for (const [idx, banUntil] of this.badKeys) {
      if (now >= banUntil) this.badKeys.delete(idx);
    }

    const start = this.nextApiKeyIndex;
    for (let i = 0; i < this.apiKeyPool.length; i++) {
      const idx = (start + i) % this.apiKeyPool.length;
      const banUntil = this.badKeys.get(idx);
      if (banUntil === undefined || now >= banUntil) {
        this.badKeys.delete(idx);
        this.nextApiKeyIndex = (idx + 1) % this.apiKeyPool.length;
        return idx;
      }
    }

    // 所有 Key 都在冷却期 → 由调用方决定是否重置或失败
    return -1;
  }

  /**
   * 标记 Key 为不可用（设置冷却期）
   */
  private markKeyBad(index: number): void {
    const banUntil = Date.now() + this.BAD_KEY_BAN_MS;
    this.badKeys.set(index, banUntil);
    logger.warn(
      { keyIndex: index, banUntil: new Date(banUntil).toISOString() },
      'API Key 已标记为不可用，5 分钟后重新尝试',
    );
  }

  /**
   * 获取单个文本的 Embedding（自动应用查询侧指令前缀）
   */
  async embed(text: string): Promise<number[]> {
    const prepared = this.config.queryPrefix ? `${this.config.queryPrefix}${text}` : text;
    const results = await this.embedPreparedBatch([prepared], [text], 1);
    return results[0].embedding;
  }

  /**
   * 批量获取 Embedding（自动应用文档侧指令前缀，返回结果保留原始文本）
   * @param texts 待处理的文本数组
   * @param batchSize 每批次发送的文本数量（默认 preferredBatchSize）
   * @param onProgress 可选的进度回调 (completed, total) => void
   */
  async embedBatch(
    texts: string[],
    batchSize = this.preferredBatchSize,
    onProgress?: (completed: number, total: number) => void,
  ): Promise<EmbeddingResult[]> {
    if (texts.length === 0) {
      return [];
    }
    const prepared = this.config.documentPrefix
      ? texts.map((text) => `${this.config.documentPrefix}${text}`)
      : texts;
    return this.embedPreparedBatch(prepared, texts, batchSize, onProgress);
  }

  private async embedPreparedBatch(
    preparedTexts: string[],
    originalTexts: string[],
    batchSize: number,
    onProgress?: (completed: number, total: number) => void,
  ): Promise<EmbeddingResult[]> {
    if (preparedTexts.length === 0) {
      return [];
    }

    // 超过单批上限时按文本长度稳定排序再切批，降低短长混排导致的 padding 计算浪费
    const sortedIndices = Array.from({ length: preparedTexts.length }, (_, i) => i);
    if (preparedTexts.length > batchSize) {
      sortedIndices.sort((a, b) => preparedTexts[a].length - preparedTexts[b].length);
    }

    const batches: Array<{ texts: string[]; origIndices: number[] }> = [];
    for (let i = 0; i < sortedIndices.length; i += batchSize) {
      const origIndices = sortedIndices.slice(i, i + batchSize);
      batches.push({
        texts: origIndices.map((idx) => preparedTexts[idx]),
        origIndices,
      });
    }

    // 创建进度追踪器（传入外部回调）
    const progress = new ProgressTracker(batches.length, onProgress);
    const controller = new AbortController();
    const abortAll = () => controller.abort();

    try {
      // 使用速率限制控制器处理各批次
      const batchResults = await Promise.all(
        batches.map((batch) =>
          this.processWithRateLimit(
            batch.texts,
            batch.origIndices,
            progress,
            controller.signal,
            abortAll,
          ),
        ),
      );

      // 输出完成统计
      progress.complete();

      // 按原始索引还原顺序与原始文本
      const ordered = new Array<EmbeddingResult>(preparedTexts.length);
      for (const batch of batchResults) {
        for (const item of batch) {
          ordered[item.index] =
            originalTexts !== preparedTexts ? { ...item, text: originalTexts[item.index] } : item;
        }
      }
      return ordered;
    } catch (err) {
      controller.abort();
      progress.cancel();
      throw err;
    }
  }

  /**
   * 带速率限制、网络重试、Key 自动切换的批次处理
   */
  private async processWithRateLimit(
    texts: string[],
    origIndices: number[],
    progress: ProgressTracker,
    signal?: AbortSignal,
    abortAll?: () => void,
  ): Promise<EmbeddingResult[]> {
    const MAX_NETWORK_RETRIES = 3;
    const INITIAL_RETRY_DELAY_MS = 1000;

    let networkRetries = 0;
    let currentKeyIndex: number | null = null;
    let currentApiKey: string | null = null;
    const authTriedKeyIndexes = new Set<number>();

    while (true) {
      if (signal?.aborted) {
        throw new Error('Embedding 批处理已中止');
      }

      // 首次进入或 401 切 Key 后重新取 Key
      if (currentKeyIndex === null) {
        currentKeyIndex = this.getNextKeyIndex();
        if (currentKeyIndex < 0) {
          throw new Error('所有 Embedding API Key 均处于认证失败冷却期');
        }
        currentApiKey = this.apiKeyPool[currentKeyIndex];
      }

      if (currentApiKey === null) {
        throw new Error('未获取到可用 Embedding API Key');
      }

      const rateLimiter = this.rateLimitersByKey.get(currentApiKey);
      if (!rateLimiter) {
        throw new Error(`未获取到 API Key 对应的速率限制器: ${currentApiKey}`);
      }

      await rateLimiter.acquire();

      if (signal?.aborted) {
        rateLimiter.releaseFailure();
        throw new Error('Embedding 批处理已中止');
      }

      try {
        const result = await this.processBatch(
          texts,
          origIndices,
          progress,
          signal,
          currentApiKey,
          rateLimiter,
        );
        rateLimiter.releaseSuccess();
        return result;
      } catch (err) {
        if (signal?.aborted) {
          rateLimiter.releaseFailure();
          throw new Error('Embedding 批处理已中止');
        }

        const error = err as {
          message?: string;
          code?: string;
          name?: string;
          status?: number;
          apiCode?: number | string;
          retryAfterMs?: number;
        };
        const errorMessage = error.message || '';
        const isRateLimited =
          error.status === 429 || errorMessage.includes('429') || errorMessage.includes('rate');
        const isTimeout = this.isTimeoutError(err);
        const isNetworkError = this.isNetworkError(err);
        const isTransientServerError = this.isTransientServerError(err);
        const isPayloadTooLarge = this.isPayloadTooLarge(err);
        const isAuthErr = this.isAuthError(err);

        if (isRateLimited) {
          rateLimiter.releaseForRetry();
          await rateLimiter.triggerRateLimit(error.retryAfterMs);
          networkRetries = 0;
        } else if (
          (isNetworkError || isTransientServerError) &&
          networkRetries < MAX_NETWORK_RETRIES
        ) {
          networkRetries++;
          const delayMs =
            error.retryAfterMs !== undefined && error.retryAfterMs > 0
              ? error.retryAfterMs
              : INITIAL_RETRY_DELAY_MS * 2 ** (networkRetries - 1);
          if (isTimeout || isTransientServerError) {
            rateLimiter.decreaseConcurrencyOnBackpressure(
              isTimeout ? 'request_timeout' : `http_${error.status ?? 'overload'}`,
            );
          }
          logger.warn(
            {
              error: errorMessage,
              status: error.status,
              apiCode: error.apiCode,
              retry: networkRetries,
              maxRetries: MAX_NETWORK_RETRIES,
              delayMs,
            },
            isTransientServerError ? '上游服务过载，准备重试' : '网络错误，准备重试',
          );
          rateLimiter.releaseForRetry();
          // 保留现有契约：网络/过载重试会轮询到下一个 Key，而不是固定复用当前 Key。
          currentKeyIndex = null;
          currentApiKey = null;
          await sleep(delayMs);
        } else if (isAuthErr) {
          if (currentKeyIndex !== null) {
            authTriedKeyIndexes.add(currentKeyIndex);
            this.markKeyBad(currentKeyIndex);
          }

          if (this.apiKeyPool.length > 1 && authTriedKeyIndexes.size < this.apiKeyPool.length) {
            // 401/403：标记坏 Key，下次循环换 Key 重试；单批最多尝试每个 Key 一次
            logger.warn(
              { keyIndex: currentKeyIndex, error: errorMessage },
              'API Key 认证失败，切换到下一个 Key',
            );
            currentKeyIndex = null;
            currentApiKey = null;
            rateLimiter.releaseForRetry();
            networkRetries = 0;
          } else {
            // 释放并发槽位前先触发全批取消，防止 FIFO 队列在微任务内唤醒后续批次发出冗余请求
            abortAll?.();
            rateLimiter.releaseFailure();
            throw err;
          }
        } else if (isPayloadTooLarge && texts.length > 1) {
          rateLimiter.releaseForRetry();

          const splitIndex = Math.ceil(texts.length / 2);
          const leftTexts = texts.slice(0, splitIndex);
          const rightTexts = texts.slice(splitIndex);
          const leftIndices = origIndices.slice(0, splitIndex);
          const rightIndices = origIndices.slice(splitIndex);

          // 一个批次拆分为两个批次，总数 +1
          progress.expandTotal(1);

          logger.warn(
            {
              error: errorMessage,
              batchSize: texts.length,
              leftBatchSize: leftTexts.length,
              rightBatchSize: rightTexts.length,
            },
            'Embedding 请求体过大，自动拆分批次重试',
          );

          const leftResults = await this.processWithRateLimit(
            leftTexts,
            leftIndices,
            progress,
            signal,
            abortAll,
          );
          const rightResults = await this.processWithRateLimit(
            rightTexts,
            rightIndices,
            progress,
            signal,
            abortAll,
          );
          return [...leftResults, ...rightResults];
        } else {
          abortAll?.();
          rateLimiter.releaseFailure();

          if (isNetworkError || isTransientServerError) {
            logger.error(
              { error: errorMessage, retries: networkRetries },
              isTransientServerError ? '上游服务过载重试次数耗尽' : '网络错误重试次数耗尽',
            );
          }

          throw err;
        }
      }
    }
  }

  /**
   * 判断是否为请求超时错误（AbortSignal.timeout 的 TimeoutError / ETIMEDOUT）
   */
  private isTimeoutError(err: unknown): boolean {
    const error = err as { message?: string; code?: string; name?: string };
    if (error.name === 'TimeoutError') {
      return true;
    }
    const message = (error.message || '').toLowerCase();
    return (
      error.code === 'ETIMEDOUT' ||
      message.includes('due to timeout') ||
      message.includes('timed out') ||
      message.includes('etimedout')
    );
  }

  /**
   * 判断是否为网络错误
   *
   * 常见网络错误类型：
   * - terminated: 连接被中断（TLS 断开）
   * - ECONNRESET: 连接被远端重置
   * - ETIMEDOUT: 连接超时
   * - ENOTFOUND: DNS 解析失败
   * - fetch failed: 通用 fetch 失败
   * - socket hang up: 套接字意外关闭
   */
  private isNetworkError(err: unknown): boolean {
    const error = err as { message?: string; code?: string; name?: string };
    // AbortController 中止不是网络错误，不应重试
    if (error.name === 'AbortError') return false;

    const message = (error.message || '').toLowerCase();
    const code = error.code || '';

    const networkErrorPatterns = [
      'terminated',
      'econnreset',
      'etimedout',
      'enotfound',
      'econnrefused',
      'fetch failed',
      'socket hang up',
      'network',
      'aborted',
    ];

    // 检查错误消息
    for (const pattern of networkErrorPatterns) {
      if (message.includes(pattern)) {
        return true;
      }
    }

    // 检查错误代码
    const networkErrorCodes = ['ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNREFUSED', 'EPIPE'];
    if (networkErrorCodes.includes(code)) {
      return true;
    }

    return false;
  }

  /**
   * 判断是否为请求体或上下文 token 超限错误（HTTP 413、SiliconFlow 20015 等）
   */
  private isPayloadTooLarge(err: unknown): boolean {
    const error = err as {
      message?: string;
      code?: string | number;
      status?: number;
      apiCode?: string | number;
    };
    const message = (error.message || '').toLowerCase();
    const code = (error.code ?? '').toString().toLowerCase();
    const apiCode = (error.apiCode ?? '').toString().toLowerCase();

    if (error.status === 413 || code === '413' || message.includes('413')) {
      return true;
    }

    // SiliconFlow 在批量超过 8192 token 上限时常返回 HTTP 400 + code=20015
    if (apiCode === '20015' || code === '20015') {
      return true;
    }

    const payloadTooLargePatterns = [
      'payload too large',
      'request entity too large',
      'content too large',
      'entity too large',
      'the parameter is invalid',
      'parameter is invalid',
      'maximum context length',
      'exceeds the maximum',
      'too many tokens',
      'token limit',
      'input is too long',
    ];

    for (const pattern of payloadTooLargePatterns) {
      if (message.includes(pattern)) {
        return true;
      }
    }

    return false;
  }

  /**
   * 判断是否为上游瞬时过载错误（502/503/504 或过载提示；不包含 500）
   */
  private isTransientServerError(err: unknown): boolean {
    const error = err as { message?: string; status?: number };
    if (error.status === 502 || error.status === 503 || error.status === 504) {
      return true;
    }

    const message = (error.message || '').toLowerCase();
    const transientPatterns = [
      'overloaded',
      'try again later',
      'service unavailable',
      'temporarily unavailable',
      'bad gateway',
      'gateway timeout',
    ];

    return transientPatterns.some((pattern) => message.includes(pattern));
  }

  /**
   * 判断是否为认证错误 (401/403)
   */
  private isAuthError(err: unknown): boolean {
    const error = err as { message?: string; status?: number };
    if (error.status === 401 || error.status === 403) {
      return true;
    }
    const message = (error.message || '').toLowerCase();
    return (
      message.includes('401') ||
      message.includes('403') ||
      message.includes('unauthorized') ||
      message.includes('forbidden')
    );
  }

  /**
   * 处理单个批次（单次请求，不含重试逻辑）
   */
  private async processBatch(
    texts: string[],
    origIndices: number[],
    progress: ProgressTracker,
    signal: AbortSignal | undefined,
    apiKey: string,
    rateLimiter: RateLimitController,
  ): Promise<EmbeddingResult[]> {
    const requestBody: EmbeddingRequest = {
      model: this.config.model,
      input: texts,
      // 本机回环服务启用 base64 传输，省去大批量浮点 JSON 序列化开销
      encoding_format: isLoopbackUrl(this.config.baseUrl) ? 'base64' : 'float',
    };

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (apiKey.trim().length > 0) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const response = await fetch(this.config.baseUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal: createRequestSignal(signal),
    });

    const data = (await response.json()) as EmbeddingResponse & EmbeddingErrorResponse;

    if (!response.ok || data.error) {
      // 兼容 OpenAI `{error:{message}}` 与 SiliconFlow `{code,message}` 两种错误体
      const errorMsg =
        data.error?.message ||
        data.message ||
        (typeof data.code !== 'undefined' ? `code=${data.code}` : undefined) ||
        `HTTP ${response.status}`;
      const apiErr: EmbeddingApiError = new Error(`Embedding API 错误: ${errorMsg}`);
      apiErr.status = response.status;
      apiErr.apiCode = data.code ?? data.error?.code;
      apiErr.retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
      throw apiErr;
    }

    const results: EmbeddingResult[] = data.data.map((item) => ({
      text: texts[item.index],
      embedding: decodeEmbeddingVector(item.embedding),
      index: origIndices[item.index],
    }));

    // 记录批次完成（进度追踪器会定时输出）
    progress.recordBatch(data.usage?.total_tokens || 0);

    // 报告实际 Token 消耗，更新 TPM EMA 估算
    if (data.usage?.total_tokens) {
      rateLimiter.reportTokens(data.usage.total_tokens);
    }

    return results;
  }

  /**
   * 获取当前配置
   */
  getConfig(): EmbeddingConfig {
    return { ...this.config };
  }

  /**
   * 获取速率限制器状态（用于调试）
   */
  getRateLimiterStatus(): ReturnType<RateLimitController['getStatus']> {
    const firstKey = this.apiKeyPool[0];
    const limiter = firstKey !== undefined ? this.rateLimitersByKey.get(firstKey) : null;
    if (!limiter) {
      throw new Error('当前没有可用的 Embedding 速率限制器');
    }
    return limiter.getStatus();
  }
}

/**
 * 创建默认的 Embedding 客户端实例。
 * EMBEDDINGS_PROVIDER=local 时走本机 CPU 模型，否则保持远程 API。
 */
let defaultClient: EmbeddingProvider | null = null;

export function getEmbeddingClient(): EmbeddingProvider {
  if (!defaultClient) {
    defaultClient =
      getEmbeddingProvider() === 'local'
        ? new LocalEmbeddingClient(getLocalEmbeddingConfig())
        : new EmbeddingClient();
  }
  return defaultClient;
}

/**
 * 重置默认 EmbeddingClient。
 *
 * 用于在配置热更新后强制重新读取最新的环境变量快照。
 */
export function resetEmbeddingClient(): void {
  const current = defaultClient;
  defaultClient = null;
  void current?.dispose?.();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
