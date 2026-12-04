import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { getProjectDataDir } from '../../src/utils/paths.js';
import { type ChunkRecord, VectorStore } from '../../src/vectorStore/index.js';

function makeChunkRecord(
  filePath: string,
  fileHash: string,
  chunkIndex: number,
  vector = [0.1, 0.2, 0.3],
): ChunkRecord {
  return {
    chunk_id: `${filePath}#${fileHash}#${chunkIndex}`,
    file_path: filePath,
    file_hash: fileHash,
    chunk_index: chunkIndex,
    vector,
    display_code: `export const v_${chunkIndex} = ${chunkIndex};`,
    vector_text: `${filePath}\nexport const v_${chunkIndex} = ${chunkIndex};`,
    language: 'typescript',
    breadcrumb: filePath,
    start_index: 0,
    end_index: 30,
    raw_start: 0,
    raw_end: 30,
    vec_start: 0,
    vec_end: 30,
  };
}

test('VectorStore.deleteFiles 与 getFilesChunks 在 2600+ 文件及含单引号路径下分批 IN 安全完成', async () => {
  const projectId = `vector-batch-safety-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const store = new VectorStore(projectId, 3);

  try {
    await store.init();

    const fileCount = 2600;
    const files = Array.from({ length: fileCount }, (_, idx) => {
      const filePath =
        idx % 250 === 0 ? `src/dir'quote/File${idx}.kt` : `src/module_${idx % 20}/File${idx}.kt`;
      const hash = `h-${idx}`;
      return {
        path: filePath,
        hash,
        records: [makeChunkRecord(filePath, hash, 0)],
      };
    });

    await store.batchUpsertFiles(files);
    assert.equal(await store.count(), fileCount);

    const allPaths = files.map((f) => f.path);
    const chunksMap = await store.getFilesChunks([...allPaths, allPaths[0]]);
    assert.equal(chunksMap.size, fileCount);
    assert.equal(chunksMap.get("src/dir'quote/File0.kt")?.length, 1);

    await store.deleteFiles(allPaths);
    assert.equal(await store.count(), 0);
  } finally {
    await store.close();
    await fs.rm(getProjectDataDir(projectId), { recursive: true, force: true });
  }
});

test('VectorStore.batchUpsertFiles 自动区分新增与已存在文件，并支持 appendOnly 与维护操作', async () => {
  const projectId = `vector-upsert-opt-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const store = new VectorStore(projectId, 3);

  try {
    await store.init();

    // 1. 首次创建表 + appendOnly 写入另一批新文件
    await store.batchUpsertFiles([
      { path: 'src/a.ts', hash: 'h1', records: [makeChunkRecord('src/a.ts', 'h1', 0)] },
    ]);
    await store.batchUpsertFiles(
      [{ path: 'src/b.ts', hash: 'h2', records: [makeChunkRecord('src/b.ts', 'h2', 0)] }],
      { appendOnly: true },
    );
    assert.equal(await store.count(), 2);

    // 2. 混合批次：src/a.ts 更新、src/c.ts 纯新增、src/b.ts 保持幂等
    await store.batchUpsertFiles([
      {
        path: 'src/a.ts',
        hash: 'h1-v2',
        records: [makeChunkRecord('src/a.ts', 'h1-v2', 0), makeChunkRecord('src/a.ts', 'h1-v2', 1)],
      },
      { path: 'src/b.ts', hash: 'h2', records: [makeChunkRecord('src/b.ts', 'h2', 0)] },
      { path: 'src/c.ts', hash: 'h3', records: [makeChunkRecord('src/c.ts', 'h3', 0)] },
    ]);
    assert.equal(await store.count(), 4);
    assert.equal((await store.getFileChunks('src/a.ts'))[0]?.file_hash, 'h1-v2');

    // 3. 标量索引幂等创建与按需压缩
    await store.ensurePathIndex();
    await store.ensurePathIndex();
    const optimized = await store.optimizeIfNeeded({ deletedCount: 50 });
    assert.equal(optimized, true);
    assert.equal(await store.count(), 4);
  } finally {
    await store.close();
    await fs.rm(getProjectDataDir(projectId), { recursive: true, force: true });
  }
});
