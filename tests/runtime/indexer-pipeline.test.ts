import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import type { EmbeddingProvider } from '../../src/api/embedding.js';
import type { ProcessedChunk } from '../../src/chunking/types.js';
import { batchUpsert, closeDb, getFilesNeedingVectorIndex, initDb } from '../../src/db/index.js';
import { Indexer } from '../../src/indexer/index.js';
import { logger } from '../../src/utils/logger.js';
import { getProjectDataDir } from '../../src/utils/paths.js';

function makeChunks(filePath: string, count: number): ProcessedChunk[] {
  return Array.from({ length: count }, (_, idx) => ({
    displayCode: `// chunk ${idx} of ${filePath}`,
    vectorText: `vector text ${idx} of ${filePath}`,
    nwsSize: 30,
    metadata: {
      filePath,
      language: 'typescript',
      contextPath: [filePath],
      startIndex: idx * 10,
      endIndex: idx * 10 + 5,
      rawSpan: { start: idx * 10, end: idx * 10 + 5 },
      vectorSpan: { start: idx * 10, end: idx * 10 + 5 },
    },
  }));
}

function seedFiles(db: ReturnType<typeof initDb>, files: Array<{ path: string; hash: string }>) {
  batchUpsert(
    db,
    files.map((file) => ({
      path: file.path,
      hash: file.hash,
      mtime: Date.now(),
      size: 100,
      content: '// test',
      language: 'typescript',
      vectorIndexHash: null,
    })),
  );
}

test('P1 流水线应将后续批次 Embedding 与当前批次写盘并行，并严格按顺序提交', async () => {
  const projectId = `pipeline-overlap-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const db = initDb(projectId);

  // 每个文件 401 chunks，splitIntoChunkBatches(..., 400) 会拆成 3 个独立批次
  const files = ['f0.ts', 'f1.ts', 'f2.ts'].map((filePath, idx) => ({
    path: filePath,
    hash: `h-${idx}`,
    chunks: makeChunks(filePath, 401),
  }));
  seedFiles(db, files);

  const events: string[] = [];
  const writtenOrder: string[] = [];
  let activeEmbeds = 0;
  let maxConcurrentEmbeds = 0;
  let releaseWrite0: (() => void) | null = null;
  const write0Entered = new Promise<void>((resolve) => {
    // 通过批0写盘阻塞来观察批1/批2是否已提前启动 Embedding
    releaseWrite0 = resolve;
  });
  let unblockWrite0!: () => void;
  const write0Gate = new Promise<void>((resolve) => {
    unblockWrite0 = resolve;
  });

  const mockProvider: EmbeddingProvider = {
    preferredPipelinePrefetch: 2,
    embed: async () => [0.1, 0.2, 0.3],
    embedBatch: async (texts, _batchSize, onProgress) => {
      const tag = texts[0]?.includes('f0.ts') ? 0 : texts[0]?.includes('f1.ts') ? 1 : 2;
      events.push(`embed-start:${tag}`);
      activeEmbeds++;
      maxConcurrentEmbeds = Math.max(maxConcurrentEmbeds, activeEmbeds);

      // 让批1比批0更快返回，验证消费者仍按 [0, 1, 2] 顺序写盘
      if (tag === 0) await new Promise((r) => setTimeout(r, 40));
      if (tag === 1) await new Promise((r) => setTimeout(r, 10));
      if (tag === 2) {
        await write0Entered;
      }

      activeEmbeds--;
      events.push(`embed-end:${tag}`);
      const reqCount = Math.ceil(texts.length / 20);
      onProgress?.(reqCount, reqCount);
      return texts.map((text, index) => ({ text, embedding: [0.1, 0.2, 0.3], index }));
    },
  };

  const progressPairs: Array<[number, number]> = [];
  const indexer = new Indexer(projectId, 3) as unknown as {
    embeddingClient: EmbeddingProvider;
    vectorStore: {
      batchUpsertFiles: (items: Array<{ path: string }>) => Promise<void>;
      ensurePathIndex: () => Promise<void>;
      optimizeIfNeeded: () => Promise<boolean>;
    };
    batchIndex: (
      dbArg: ReturnType<typeof initDb>,
      filesArg: typeof files,
      onProgress?: (c: number, t: number) => void,
    ) => Promise<{ success: number; errors: number }>;
  };

  indexer.embeddingClient = mockProvider;
  indexer.vectorStore = {
    batchUpsertFiles: async (items) => {
      const pathName = items[0].path;
      events.push(`write-start:${pathName}`);
      if (pathName === 'f0.ts') {
        releaseWrite0?.();
        await write0Gate;
      }
      writtenOrder.push(...items.map((item) => item.path));
      events.push(`write-end:${pathName}`);
    },
    ensurePathIndex: async () => {},
    optimizeIfNeeded: async () => false,
  };

  // 等批2完成（意味着在批0 write 未结束前，批1与批2都已启动并完成）后再放行批0写盘
  setTimeout(() => unblockWrite0(), 120);

  try {
    const res = await indexer.batchIndex(db, files, (completed, total) => {
      progressPairs.push([completed, total]);
    });

    assert.deepEqual(res, { success: 3, errors: 0 });
    assert.deepEqual(writtenOrder, ['f0.ts', 'f1.ts', 'f2.ts']);
    assert.equal(maxConcurrentEmbeds, 2, '预取深度 2 时并发 Embedding 批次数应为 2');

    // 验证批1的 embed 在批0 write-end 之前就已经启动
    const embed1StartIdx = events.indexOf('embed-start:1');
    const write0EndIdx = events.indexOf('write-end:f0.ts');
    assert.ok(embed1StartIdx !== -1 && write0EndIdx !== -1 && embed1StartIdx < write0EndIdx);

    // 验证进度回调严格单调不减且收敛到 total
    assert.ok(progressPairs.length >= 3);
    for (let i = 1; i < progressPairs.length; i++) {
      assert.ok(progressPairs[i][0] >= progressPairs[i - 1][0]);
      assert.ok(progressPairs[i][0] <= progressPairs[i][1]);
    }
    const last = progressPairs[progressPairs.length - 1];
    assert.equal(last[0], last[1]);
  } finally {
    closeDb(db);
    await fs.rm(getProjectDataDir(projectId), { recursive: true, force: true });
  }
});

test('preferredPipelinePrefetch=1 限制同时只跑 1 批 Embedding 且中间失败不产生未捕获异常', async () => {
  const projectId = `pipeline-limit-err-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const db = initDb(projectId);

  const files = ['p0.ts', 'p1.ts', 'p2.ts'].map((filePath, idx) => ({
    path: filePath,
    hash: `h-${idx}`,
    chunks: makeChunks(filePath, 401),
  }));
  seedFiles(db, files);

  let activeEmbeds = 0;
  let maxConcurrentEmbeds = 0;
  const written: string[] = [];

  const originalError = logger.error.bind(logger);
  (logger as typeof logger & { error: typeof logger.error }).error =
    (() => {}) as typeof logger.error;

  try {
    const indexer = new Indexer(projectId, 3) as unknown as {
      embeddingClient: EmbeddingProvider;
      vectorStore: {
        batchUpsertFiles: (items: Array<{ path: string }>) => Promise<void>;
      };
      batchIndex: (
        dbArg: ReturnType<typeof initDb>,
        filesArg: typeof files,
      ) => Promise<{ success: number; errors: number }>;
    };

    indexer.embeddingClient = {
      preferredPipelinePrefetch: 1,
      embed: async () => [0.1, 0.2, 0.3],
      embedBatch: async (texts) => {
        activeEmbeds++;
        maxConcurrentEmbeds = Math.max(maxConcurrentEmbeds, activeEmbeds);
        await new Promise((r) => setTimeout(r, 15));
        activeEmbeds--;
        if (texts[0]?.includes('p1.ts')) {
          throw new Error('模拟中间批次 Embedding 失败');
        }
        return texts.map((text, index) => ({ text, embedding: [0.1, 0.2, 0.3], index }));
      },
    };
    indexer.vectorStore = {
      batchUpsertFiles: async (items) => {
        await new Promise((r) => setTimeout(r, 20));
        written.push(...items.map((item) => item.path));
      },
    };

    const result = await indexer.batchIndex(db, files);
    assert.deepEqual(result, { success: 2, errors: 1 });
    assert.equal(maxConcurrentEmbeds, 1);
    assert.deepEqual(written, ['p0.ts', 'p2.ts']);
    assert.deepEqual(getFilesNeedingVectorIndex(db), ['p1.ts']);
  } finally {
    (logger as typeof logger & { error: typeof logger.error }).error = originalError;
    closeDb(db);
    await fs.rm(getProjectDataDir(projectId), { recursive: true, force: true });
  }
});
