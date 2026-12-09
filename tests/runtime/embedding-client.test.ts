import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequestSignal, EmbeddingClient, resetRateLimitController } from '../../src/api/embedding.js';

const TEST_CONFIG = {
  apiKey: 'test-api-key',
  baseUrl: 'https://example.com/embeddings',
  model: 'test-model',
  maxConcurrency: 2,
  dimensions: 3,
};

function makeSuccessResponse(length: number): Response {
  return new Response(
    JSON.stringify({
      object: 'list',
      data: Array.from({ length }, (_, index) => ({
        object: 'embedding',
        index,
        embedding: [index + 0.1, index + 0.2, index + 0.3],
      })),
      model: TEST_CONFIG.model,
      usage: {
        prompt_tokens: 10,
        total_tokens: 10,
      },
    }),
    {
      status: 200,
      headers: { 'content-type': 'application/json' },
    },
  );
}

function makeErrorResponse(status: number, message: string): Response {
  return new Response(
    JSON.stringify({
      error: {
        message,
      },
    }),
    {
      status,
      headers: { 'content-type': 'application/json' },
    },
  );
}

test('请求信号应同时响应调用方取消和硬超时', async () => {
  const caller = new AbortController();
  const callerSignal = createRequestSignal(caller.signal, 1000);
  caller.abort();
  assert.equal(callerSignal.aborted, true, '调用方取消应立即传播');

  const timeoutSignal = createRequestSignal(undefined, 5);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(timeoutSignal.aborted, true, '硬超时到期后应主动中止请求');
});

test('遇到 413 时应自动拆分批次并成功返回全部结果', async () => {
  const client = new EmbeddingClient(TEST_CONFIG);
  const originalFetch = globalThis.fetch;
  const requestBatchSizes: number[] = [];

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { input?: string[] };
    const batch = Array.isArray(body.input) ? body.input : [String(body.input ?? '')];
    requestBatchSizes.push(batch.length);

    if (batch.length > 1) {
      return makeErrorResponse(413, 'HTTP 413');
    }

    return makeSuccessResponse(batch.length);
  }) as typeof fetch;

  try {
    const texts = ['chunk-1', 'chunk-2', 'chunk-3'];
    const results = await client.embedBatch(texts, 3);

    assert.equal(results.length, texts.length);
    assert.deepEqual(
      results.map((item) => item.index),
      [0, 1, 2],
      '自动拆分后应保持原始顺序与全局索引',
    );
    assert.equal(requestBatchSizes[0], 3, '首轮应先按原始批次发送');
    assert.ok(
      requestBatchSizes.some((size) => size === 1),
      '发生 413 后应拆分到单条请求',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('单条文本触发 413 时应直接失败，不进行无意义拆分', async () => {
  const client = new EmbeddingClient(TEST_CONFIG);
  const originalFetch = globalThis.fetch;
  let requestCount = 0;

  globalThis.fetch = (async () => {
    requestCount++;
    return makeErrorResponse(413, 'HTTP 413');
  }) as typeof fetch;

  try {
    await assert.rejects(() => client.embedBatch(['single'], 1), /413/);
    assert.equal(requestCount, 1, '单条请求失败后不应再次重试');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('非 413 错误应保持原有行为直接抛出', async () => {
  const client = new EmbeddingClient(TEST_CONFIG);
  const originalFetch = globalThis.fetch;
  let requestCount = 0;

  globalThis.fetch = (async () => {
    requestCount++;
    return makeErrorResponse(500, 'HTTP 500');
  }) as typeof fetch;

  try {
    await assert.rejects(() => client.embedBatch(['a', 'b'], 2), /500/);
    assert.equal(requestCount, 1, '非 413 错误不应触发拆分重试');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('SiliconFlow 风格错误体应透出 message，而不是只报 HTTP 状态码', async () => {
  const client = new EmbeddingClient(TEST_CONFIG);
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async () => {
    return new Response(
      JSON.stringify({
        code: 20015,
        message: 'The parameter is invalid. Please check again.',
        data: null,
      }),
      {
        status: 400,
        headers: { 'content-type': 'application/json' },
      },
    );
  }) as typeof fetch;

  try {
    await assert.rejects(
      () => client.embedBatch(['oversized-chunk'], 1),
      /The parameter is invalid/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('每次 HTTP 请求都应按 key 池轮询 Authorization', async () => {
  const client = new EmbeddingClient({
    ...TEST_CONFIG,
    apiKey: 'legacy-key',
    apiKeys: ['rr-key-1', 'rr-key-2'],
    maxConcurrency: 1,
  });
  const originalFetch = globalThis.fetch;
  const usedAuthHeaders: string[] = [];

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    usedAuthHeaders.push(headers.get('Authorization') || '');
    return makeSuccessResponse(1);
  }) as typeof fetch;

  try {
    await client.embedBatch(['t1', 't2', 't3'], 1);

    assert.deepEqual(usedAuthHeaders, ['Bearer rr-key-1', 'Bearer rr-key-2', 'Bearer rr-key-1']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('网络重试时应切换到下一个 key', async () => {
  const client = new EmbeddingClient({
    ...TEST_CONFIG,
    apiKey: 'legacy-key',
    apiKeys: ['retry-key-1', 'retry-key-2'],
    maxConcurrency: 1,
  });
  const originalFetch = globalThis.fetch;
  const usedAuthHeaders: string[] = [];
  let callCount = 0;

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    usedAuthHeaders.push(headers.get('Authorization') || '');
    callCount++;

    if (callCount === 1) {
      throw new Error('fetch failed');
    }

    return makeSuccessResponse(1);
  }) as typeof fetch;

  try {
    const results = await client.embedBatch(['retry-text'], 1);

    assert.equal(results.length, 1);
    assert.deepEqual(usedAuthHeaders, ['Bearer retry-key-1', 'Bearer retry-key-2']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('每个 key 应持有独立的速率限制状态，不共享降级窗口', async () => {
  const client = new EmbeddingClient({
    ...TEST_CONFIG,
    apiKey: 'legacy-key',
    apiKeys: ['pool-key-1', 'pool-key-2'],
    maxConcurrency: 4,
    maxRpm: 2000,
    maxTpm: 500000,
    keyConfigs: [
      { apiKey: 'pool-key-1', maxConcurrency: 1, maxRpm: 100, maxTpm: 1000 },
      { apiKey: 'pool-key-2', maxConcurrency: 3, maxRpm: 300, maxTpm: 3000 },
    ],
  } as any);

  const rateLimiters = (client as any).rateLimitersByKey as Map<string, any>;
  assert.equal(rateLimiters.size, 2, '每个 key 都应有单独的 limiter');

  const first = rateLimiters.get('pool-key-1');
  const second = rateLimiters.get('pool-key-2');

  assert.ok(first, 'key-1 limiter 应存在');
  assert.ok(second, 'key-2 limiter 应存在');
  assert.notEqual(first, second, '不同 key 不应复用同一个 limiter 实例');

  first['currentConcurrency'] = 1;
  first['backoffMs'] = 20000;

  const firstStatus = first.getStatus();
  const secondStatus = second.getStatus();

  assert.equal(firstStatus.currentConcurrency, 1);
  assert.equal(firstStatus.backoffMs, 20000);
  assert.equal(secondStatus.currentConcurrency, 3, '另一把 key 不应受降级影响');
  assert.equal(secondStatus.backoffMs, 5000, '另一把 key 应保持初始退避窗口');
});

test('批处理中某批次 403 失败后，onProgress 不再被调用', async () => {
  const client = new EmbeddingClient({ ...TEST_CONFIG, maxConcurrency: 5 });
  const originalFetch = globalThis.fetch;
  let fetchCallCount = 0;
  const progressCalls: Array<{ completed: number; total: number }> = [];

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    fetchCallCount++;
    const body = JSON.parse(String(init?.body ?? '{}')) as { input?: string[] };
    const batch = Array.isArray(body.input) ? body.input : [String(body.input ?? '')];

    if (fetchCallCount === 1) {
      return makeErrorResponse(403, 'HTTP 403');
    }

    await new Promise((r) => setTimeout(r, 50));
    return makeSuccessResponse(batch.length);
  }) as typeof fetch;

  try {
    await assert.rejects(
      () =>
        client.embedBatch(
          Array.from({ length: 15 }, (_, i) => `text-${i}`),
          3,
          (completed, total) => {
            progressCalls.push({ completed, total });
          },
        ),
      /403/,
    );

    await new Promise((r) => setTimeout(r, 200));

    assert.equal(progressCalls.length, 0, '403 失败后 onProgress 不应被调用');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('批处理中某批次 403 失败后，后续排队批次不再发出 HTTP 请求', async () => {
  const client = new EmbeddingClient({ ...TEST_CONFIG, maxConcurrency: 1 });
  const originalFetch = globalThis.fetch;
  let fetchCallCount = 0;

  globalThis.fetch = (async () => {
    fetchCallCount++;

    if (fetchCallCount === 1) {
      return makeErrorResponse(403, 'HTTP 403');
    }

    await new Promise((r) => setTimeout(r, 10));
    return makeSuccessResponse(1);
  }) as typeof fetch;

  try {
    await assert.rejects(
      () =>
        client.embedBatch(
          Array.from({ length: 10 }, (_, i) => `text-${i}`),
          1,
        ),
      /403/,
    );

    const countAfterReject = fetchCallCount;
    await new Promise((r) => setTimeout(r, 200));

    assert.equal(fetchCallCount, countAfterReject, '403 后不应有额外的 HTTP 请求');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('正常批处理完成时行为不变（回归验证）', async () => {
  const client = new EmbeddingClient({ ...TEST_CONFIG, maxConcurrency: 2 });
  const originalFetch = globalThis.fetch;
  const progressCalls: Array<{ completed: number; total: number }> = [];

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { input?: string[] };
    const batch = Array.isArray(body.input) ? body.input : [String(body.input ?? '')];
    return makeSuccessResponse(batch.length);
  }) as typeof fetch;

  try {
    const texts = ['a', 'b', 'c', 'd'];
    const results = await client.embedBatch(texts, 2, (completed, total) => {
      progressCalls.push({ completed, total });
    });

    assert.equal(results.length, 4);
    assert.equal(progressCalls.length, 2, '2 个批次应产生 2 次回调');
    assert.deepEqual(progressCalls[progressCalls.length - 1], { completed: 2, total: 2 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('遇到 SiliconFlow 20015 / parameter is invalid 时应自动二分拆批并按原始顺序返回', async () => {
  const client = new EmbeddingClient(TEST_CONFIG);
  const originalFetch = globalThis.fetch;
  const requestBatchSizes: number[] = [];

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { input?: string[] };
    const batch = Array.isArray(body.input) ? body.input : [String(body.input ?? '')];
    requestBatchSizes.push(batch.length);

    if (batch.length > 2) {
      return new Response(
        JSON.stringify({
          code: 20015,
          message: 'The parameter is invalid. Please check again.',
          data: null,
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    }

    return makeSuccessResponse(batch.length);
  }) as typeof fetch;

  try {
    const texts = ['c1', 'c2', 'c3', 'c4', 'c5'];
    const results = await client.embedBatch(texts, 5);

    assert.equal(results.length, 5);
    assert.deepEqual(
      results.map((item) => item.index),
      [0, 1, 2, 3, 4],
    );
    assert.equal(requestBatchSizes[0], 5);
    assert.ok(requestBatchSizes.some((size) => size <= 2));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('遇到 503 服务过载时应自动退避重试并轮询下一个 key 成功', async () => {
  const client = new EmbeddingClient({
    ...TEST_CONFIG,
    apiKey: 'legacy-key',
    apiKeys: ['overload-key-1', 'overload-key-2'],
    maxConcurrency: 1,
  });
  const originalFetch = globalThis.fetch;
  const usedAuthHeaders: string[] = [];
  let callCount = 0;

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    usedAuthHeaders.push(headers.get('Authorization') || '');
    callCount++;

    if (callCount === 1) {
      return new Response(
        JSON.stringify({
          code: 50603,
          message: 'Model service overloaded. Please try again later.',
          data: null,
        }),
        { status: 503, headers: { 'content-type': 'application/json' } },
      );
    }

    return makeSuccessResponse(2);
  }) as typeof fetch;

  try {
    const results = await client.embedBatch(['x1', 'x2'], 2);
    assert.equal(results.length, 2);
    assert.deepEqual(usedAuthHeaders, ['Bearer overload-key-1', 'Bearer overload-key-2']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('embedBatch 应按长度分批并在返回及 413 拆分后严格还原原始顺序与索引', async () => {
  const client = new EmbeddingClient({ ...TEST_CONFIG, maxConcurrency: 1 });
  const originalFetch = globalThis.fetch;
  const sentBatches: string[][] = [];

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { input?: string[] };
    const batch = Array.isArray(body.input) ? body.input : [];
    sentBatches.push(batch);

    // 对最长那一批触发一次 413，验证排序 + 二分拆批后的原始索引还原
    if (batch.length > 1 && batch.some((item) => item.length >= 16)) {
      return makeErrorResponse(413, 'HTTP 413');
    }

    return new Response(
      JSON.stringify({
        object: 'list',
        data: batch.map((text, idx) => ({
          object: 'embedding',
          index: idx,
          embedding: [text.length, idx, 0],
        })),
        model: TEST_CONFIG.model,
        usage: { prompt_tokens: 10, total_tokens: 10 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  try {
    const texts = [
      'long-text-alpha-18', // len=18, orig=0
      'a1', // len=2, orig=1
      'mid-text-1', // len=10, orig=2
      'b2', // len=2, orig=3
      'long-text-beta-19!', // len=18, orig=4
      'c3', // len=2, orig=5
    ];
    const results = await client.embedBatch(texts, 2);

    // 排序后前三批应依次为最短、中等、最长
    assert.deepEqual(sentBatches[0], ['a1', 'b2']);
    assert.deepEqual(sentBatches[1], ['c3', 'mid-text-1']);
    assert.deepEqual(sentBatches[2], ['long-text-alpha-18', 'long-text-beta-19!']);

    assert.equal(results.length, texts.length);
    assert.deepEqual(
      results.map((r) => r.index),
      [0, 1, 2, 3, 4, 5],
    );
    assert.deepEqual(
      results.map((r) => r.text),
      texts,
    );
    assert.deepEqual(
      results.map((r) => r.embedding[0]),
      texts.map((t) => t.length),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('并发槽位应严格按 FIFO 顺序唤醒，且无轮询等待延迟', async () => {
  const client = new EmbeddingClient({ ...TEST_CONFIG, maxConcurrency: 1 });
  const originalFetch = globalThis.fetch;
  const startedOrder: string[] = [];

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { input?: string[] };
    const batch = Array.isArray(body.input) ? body.input : [];
    startedOrder.push(batch[0]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    return makeSuccessResponse(batch.length);
  }) as typeof fetch;

  try {
    const texts = ['item-0', 'item-1', 'item-2', 'item-3', 'item-4'];
    const startedAt = Date.now();
    await client.embedBatch(texts, 1);
    const elapsedMs = Date.now() - startedAt;

    assert.deepEqual(startedOrder, texts);
    assert.ok(elapsedMs < 180, `FIFO 唤醒不应引入 50ms 轮询开销，实际耗时 ${elapsedMs}ms`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('收到 429 与 Retry-After 时应减半并发并按 Retry-After 快速退避重试成功', async () => {
  resetRateLimitController();
  const client = new EmbeddingClient({
    ...TEST_CONFIG,
    apiKey: 'retry-after-key',
    apiKeys: ['retry-after-key'],
    maxConcurrency: 4,
  });
  const originalFetch = globalThis.fetch;
  let calls = 0;

  globalThis.fetch = (async () => {
    calls++;
    if (calls === 1) {
      return new Response(
        JSON.stringify({
          error: { message: 'server busy: embedding queue full', code: 'queue_full' },
        }),
        {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '0.2' },
        },
      );
    }
    return makeSuccessResponse(1);
  }) as typeof fetch;

  try {
    const start = Date.now();
    const res = await client.embedBatch(['q1'], 1);
    const elapsedMs = Date.now() - start;

    assert.equal(res.length, 1);
    assert.equal(calls, 2);
    assert.equal(
      client.getRateLimiterStatus().currentConcurrency,
      2,
      '429 背压后有效并发应从 4 减半到 2',
    );
    assert.ok(elapsedMs < 1500, `应遵循 Retry-After 快速恢复而非死等 5s，实际 ${elapsedMs}ms`);
  } finally {
    globalThis.fetch = originalFetch;
    resetRateLimitController();
  }
});

test('请求超时重试时应主动减半并发（背压降速），不再满并发死磕', async () => {
  resetRateLimitController();
  const client = new EmbeddingClient({
    ...TEST_CONFIG,
    apiKey: 'timeout-bp-key',
    apiKeys: ['timeout-bp-key'],
    maxConcurrency: 4,
  });
  const originalFetch = globalThis.fetch;
  let calls = 0;

  globalThis.fetch = (async () => {
    calls++;
    if (calls === 1) {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    }
    return makeSuccessResponse(1);
  }) as typeof fetch;

  try {
    const res = await client.embedBatch(['t1'], 1);
    assert.equal(res.length, 1);
    assert.equal(calls, 2);
    assert.equal(
      client.getRateLimiterStatus().currentConcurrency,
      2,
      'TimeoutError 重试前应将有效并发从 4 减半到 2',
    );
  } finally {
    globalThis.fetch = originalFetch;
    resetRateLimitController();
  }
});
