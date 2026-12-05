import assert from 'node:assert/strict';
import test from 'node:test';
import { EmbeddingClient } from '../../src/api/embedding.js';
import { RerankerClient } from '../../src/api/reranker.js';
import {
  checkEmbeddingEnv,
  checkRerankerEnv,
  getEmbeddingConfig,
  getEmbeddingSpace,
  getRerankerConfig,
  isLoopbackUrl,
} from '../../src/config.js';

const MANAGED_ENV_KEYS = [
  'EMBEDDINGS_PROVIDER',
  'EMBEDDINGS_API_KEY',
  'EMBEDDINGS_API_KEYS',
  'EMBEDDINGS_BASE_URL',
  'EMBEDDINGS_MODEL',
  'EMBEDDINGS_DIMENSIONS',
  'EMBEDDINGS_MAX_CONCURRENCY',
  'EMBEDDINGS_MAX_RPM',
  'EMBEDDINGS_MAX_TPM',
  'EMBEDDINGS_RATE_PROFILE',
  'EMBEDDINGS_BATCH_SIZE',
  'EMBEDDINGS_QUERY_PREFIX',
  'EMBEDDINGS_DOCUMENT_PREFIX',
  'RERANK_API_KEY',
  'RERANK_API_KEYS',
  'RERANK_BASE_URL',
  'RERANK_MODEL',
] as const;

async function withEnv<T>(
  overrides: Partial<Record<(typeof MANAGED_ENV_KEYS)[number], string>>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const snapshot = new Map<string, string | undefined>();
  for (const key of MANAGED_ENV_KEYS) {
    snapshot.set(key, process.env[key]);
    delete process.env[key];
  }

  for (const [key, value] of Object.entries(overrides)) {
    process.env[key] = value;
  }

  try {
    return await fn();
  } finally {
    for (const key of MANAGED_ENV_KEYS) {
      const prev = snapshot.get(key);
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  }
}

test('isLoopbackUrl 仅放行本地回环 HTTP/HTTPS 地址', () => {
  assert.equal(isLoopbackUrl('http://127.0.0.1:18080/v1/embeddings'), true);
  assert.equal(isLoopbackUrl('http://localhost:18080/v1/embeddings'), true);
  assert.equal(isLoopbackUrl('https://[::1]:18080/v1/embeddings'), true);
  assert.equal(isLoopbackUrl('https://api.siliconflow.cn/v1/embeddings'), false);
  assert.equal(isLoopbackUrl('ftp://127.0.0.1/embeddings'), false);
  assert.equal(isLoopbackUrl('not-a-url'), false);
});

test('本地回环地址允许免填 Embedding 与 Reranker API Key，公网地址仍严格拒绝', async () => {
  await withEnv(
    {
      EMBEDDINGS_BASE_URL: 'http://127.0.0.1:18080/v1/embeddings',
      EMBEDDINGS_MODEL: 'Qwen/Qwen3-Embedding-0.6B',
      EMBEDDINGS_RATE_PROFILE: 'local',
      EMBEDDINGS_BATCH_SIZE: '32',
      RERANK_BASE_URL: 'http://localhost:18082/v1/rerank',
      RERANK_MODEL: 'BAAI/bge-reranker-v2-m3',
    },
    () => {
      assert.equal(checkEmbeddingEnv().isValid, true);
      assert.equal(checkRerankerEnv().isValid, true);

      const emb = getEmbeddingConfig();
      assert.equal(emb.apiKey, '');
      assert.deepEqual(emb.apiKeys, []);
      assert.equal(emb.rateProfile, 'local');
      assert.equal(emb.maxConcurrency, 4);
      assert.equal(emb.maxRpm, 0);
      assert.equal(emb.maxTpm, 0);
      assert.equal(emb.batchSize, 32);

      const rerank = getRerankerConfig();
      assert.equal(rerank.apiKey, '');
      assert.deepEqual(rerank.apiKeys, []);
    },
  );

  await withEnv(
    {
      EMBEDDINGS_BASE_URL: 'https://api.siliconflow.cn/v1/embeddings',
      EMBEDDINGS_MODEL: 'BAAI/bge-m3',
      RERANK_BASE_URL: 'https://api.siliconflow.cn/v1/rerank',
      RERANK_MODEL: 'BAAI/bge-reranker-v2-m3',
    },
    () => {
      assert.equal(checkEmbeddingEnv().isValid, false);
      assert.equal(checkRerankerEnv().isValid, false);
      assert.throws(() => getEmbeddingConfig(), /EMBEDDINGS_API_KEY/);
      assert.throws(() => getRerankerConfig(), /RERANK_API_KEY/);
    },
  );
});

test('免密本地 EmbeddingClient 与 RerankerClient 不发送 Authorization 头且状态读取正常', async () => {
  await withEnv(
    {
      EMBEDDINGS_BASE_URL: 'http://127.0.0.1:18080/v1/embeddings',
      EMBEDDINGS_MODEL: 'Qwen/Qwen3-Embedding-0.6B',
      EMBEDDINGS_RATE_PROFILE: 'local',
      EMBEDDINGS_BATCH_SIZE: '2',
      EMBEDDINGS_QUERY_PREFIX: 'auto',
      RERANK_BASE_URL: 'http://127.0.0.1:18082/v1/rerank',
      RERANK_MODEL: 'BAAI/bge-reranker-v2-m3',
    },
    async () => {
      const embClient = new EmbeddingClient(getEmbeddingConfig());
      const rerankClient = new RerankerClient(getRerankerConfig());
      assert.equal(embClient.preferredBatchSize, 2);
      assert.equal(embClient.getRateLimiterStatus().maxConcurrency, 4);

      const originalFetch = globalThis.fetch;
      const capturedHeaders: Headers[] = [];
      const capturedInputs: unknown[] = [];

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedHeaders.push(new Headers(init?.headers));
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        capturedInputs.push(body);

        if (String(input).includes('/rerank')) {
          return new Response(
            JSON.stringify({
              id: 'r1',
              results: [{ index: 0, relevance_score: 0.95 }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }

        const texts = Array.isArray(body.input) ? body.input : [];
        return new Response(
          JSON.stringify({
            object: 'list',
            data: texts.map((_, idx) => ({
              object: 'embedding',
              index: idx,
              embedding: [0.1, 0.2, 0.3],
            })),
            model: 'Qwen/Qwen3-Embedding-0.6B',
            usage: { prompt_tokens: texts.length, total_tokens: texts.length },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      try {
        await embClient.embed('login flow');
        const batchOut = await embClient.embedBatch(['doc-a', 'doc-b']);
        await rerankClient.rerank('login flow', ['doc-a'], { retries: 1 });

        assert.equal(capturedHeaders[0].has('Authorization'), false);
        assert.equal(capturedHeaders[1].has('Authorization'), false);
        assert.equal(capturedHeaders[2].has('Authorization'), false);

        const queryBody = capturedInputs[0] as { input: string[] };
        assert.ok(
          queryBody.input[0].startsWith('Instruct: Given a code search query'),
          'embed(query) 应自动注入 Qwen3 查询指令前缀',
        );
        assert.equal(queryBody.input[0].endsWith('login flow'), true);

        const docBody = capturedInputs[1] as { input: string[] };
        assert.deepEqual(docBody.input, ['doc-a', 'doc-b'], 'Qwen3 文档侧不应注入查询前缀');
        assert.deepEqual(
          batchOut.map((r) => r.text),
          ['doc-a', 'doc-b'],
        );
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
  );
});

test('documentPrefix 非空时应隔离 spaceId，并保持返回结果的原始 text 不变', async () => {
  await withEnv(
    {
      EMBEDDINGS_BASE_URL: 'http://127.0.0.1:18080/v1/embeddings',
      EMBEDDINGS_MODEL: 'google/embeddinggemma-300m',
      EMBEDDINGS_DIMENSIONS: '768',
      EMBEDDINGS_QUERY_PREFIX: 'auto',
      EMBEDDINGS_DOCUMENT_PREFIX: 'auto',
    },
    async () => {
      const cfg = getEmbeddingConfig();
      assert.equal(cfg.queryPrefix, 'task: code retrieval | query: ');
      assert.equal(cfg.documentPrefix, 'title: none | text: ');

      const spaceWithDocPrefix = getEmbeddingSpace().spaceId;
      assert.ok(spaceWithDocPrefix.includes(':doc='));

      const client = new EmbeddingClient(cfg);
      const originalFetch = globalThis.fetch;
      let sentDocs: string[] = [];
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { input: string[] };
        sentDocs = body.input;
        return new Response(
          JSON.stringify({
            object: 'list',
            data: body.input.map((_, index) => ({
              object: 'embedding',
              index,
              embedding: [0.5, 0.5],
            })),
            model: cfg.model,
            usage: { prompt_tokens: 2, total_tokens: 2 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      try {
        const res = await client.embedBatch(['fn a() {}']);
        assert.deepEqual(sentDocs, ['title: none | text: fn a() {}']);
        assert.equal(res[0].text, 'fn a() {}');
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
  );

  await withEnv(
    {
      EMBEDDINGS_BASE_URL: 'http://127.0.0.1:18080/v1/embeddings',
      EMBEDDINGS_MODEL: 'google/embeddinggemma-300m',
      EMBEDDINGS_DIMENSIONS: '768',
    },
    () => {
      assert.equal(
        getEmbeddingSpace().spaceId,
        'remote:google/embeddinggemma-300m:http://127.0.0.1:18080/v1/embeddings:768',
      );
    },
  );
});

test('本地回环服务应请求并正确解码 base64 向量，公网地址保持 float 格式', async () => {
  const encodeF32Base64 = (values: number[]) => {
    const buf = Buffer.alloc(values.length * 4);
    for (let i = 0; i < values.length; i++) {
      buf.writeFloatLE(values[i], i * 4);
    }
    return buf.toString('base64');
  };

  const originalFetch = globalThis.fetch;
  const capturedFormats: Array<string | undefined> = [];

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      input: string[];
      encoding_format?: string;
    };
    capturedFormats.push(body.encoding_format);

    return new Response(
      JSON.stringify({
        object: 'list',
        data: body.input.map((_t, idx) => ({
          object: 'embedding',
          index: idx,
          embedding:
            body.encoding_format === 'base64'
              ? encodeF32Base64([0.25 + idx, -0.5, 1.125])
              : [0.25 + idx, -0.5, 1.125],
        })),
        model: 'test-model',
        usage: { prompt_tokens: 4, total_tokens: 4 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  try {
    await withEnv(
      {
        EMBEDDINGS_BASE_URL: 'http://127.0.0.1:18080/v1/embeddings',
        EMBEDDINGS_MODEL: 'Qwen/Qwen3-Embedding-0.6B',
        EMBEDDINGS_RATE_PROFILE: 'local',
      },
      async () => {
        const localClient = new EmbeddingClient(getEmbeddingConfig());
        const out = await localClient.embedBatch(['a', 'b']);
        assert.equal(capturedFormats[0], 'base64');
        assert.equal(out.length, 2);
        assert.ok(Math.abs(out[0].embedding[0] - 0.25) < 1e-6);
        assert.ok(Math.abs(out[0].embedding[1] - -0.5) < 1e-6);
        assert.ok(Math.abs(out[1].embedding[0] - 1.25) < 1e-6);
        assert.ok(Math.abs(out[1].embedding[2] - 1.125) < 1e-6);
      },
    );

    await withEnv(
      {
        EMBEDDINGS_API_KEYS: 'sk-remote-test',
        EMBEDDINGS_BASE_URL: 'https://api.siliconflow.cn/v1/embeddings',
        EMBEDDINGS_MODEL: 'BAAI/bge-m3',
      },
      async () => {
        const remoteClient = new EmbeddingClient(getEmbeddingConfig());
        const out = await remoteClient.embedBatch(['c']);
        assert.equal(capturedFormats[1], 'float');
        assert.deepEqual(out[0].embedding, [0.25, -0.5, 1.125]);
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
