import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import Database from 'better-sqlite3';
import { clear, closeDb, initDb } from '../../src/db/index.js';
import {
  batchDeleteChunkFtsByIds,
  batchDeleteFileChunksFts,
  batchDeleteFileFts,
  batchUpsertChunkFts,
  batchUpsertFileFts,
  getAllChunkFtsIds,
  initChunksFts,
  initFilesFts,
} from '../../src/search/fts.js';
import { getProjectDataDir } from '../../src/utils/paths.js';

test('files_fts_map 与 chunks_fts_map 在增删改与 clear 下保持同步并走索引查询', async () => {
  const projectId = `fts-map-sync-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const db = initDb(projectId);

  try {
    batchUpsertFileFts(db, [
      { path: 'src/a.ts', content: 'export const alphaToken = 1;' },
      { path: 'src/b.ts', content: 'export const betaToken = 2;' },
    ]);
    batchUpsertFileFts(db, [{ path: 'src/a.ts', content: 'export const alphaTokenV2 = 3;' }]);

    const filesFtsCount = (db.prepare('SELECT COUNT(*) as c FROM files_fts').get() as { c: number })
      .c;
    const filesMapCount = (
      db.prepare('SELECT COUNT(*) as c FROM files_fts_map').get() as { c: number }
    ).c;
    assert.equal(filesFtsCount, 2);
    assert.equal(filesMapCount, 2);

    batchDeleteFileFts(db, ['src/b.ts']);
    assert.equal((db.prepare('SELECT COUNT(*) as c FROM files_fts').get() as { c: number }).c, 1);
    assert.equal(
      (db.prepare('SELECT COUNT(*) as c FROM files_fts_map').get() as { c: number }).c,
      1,
    );

    // chunks_fts 增删与 skipDelete 路径
    batchUpsertChunkFts(db, [
      {
        chunkId: 'src/a.ts#h1#0',
        filePath: 'src/a.ts',
        chunkIndex: 0,
        symbolTokens: 'alphaFn',
        breadcrumb: 'src/a.ts',
        body: 'export function alphaFn() {}',
        comments: '',
      },
      {
        chunkId: 'src/a.ts#h1#1',
        filePath: 'src/a.ts',
        chunkIndex: 1,
        symbolTokens: 'helperFn',
        breadcrumb: 'src/a.ts',
        body: 'export function helperFn() {}',
        comments: '',
      },
      {
        chunkId: 'src/b.ts#h1#0',
        filePath: 'src/b.ts',
        chunkIndex: 0,
        symbolTokens: 'betaFn',
        breadcrumb: 'src/b.ts',
        body: 'export function betaFn() {}',
        comments: '',
      },
    ]);
    assert.deepEqual(getAllChunkFtsIds(db).sort(), [
      'src/a.ts#h1#0',
      'src/a.ts#h1#1',
      'src/b.ts#h1#0',
    ]);

    // 先按文件删除，再 skipDelete=true 插入新版本
    batchDeleteFileChunksFts(db, ['src/a.ts']);
    batchUpsertChunkFts(
      db,
      [
        {
          chunkId: 'src/a.ts#h2#0',
          filePath: 'src/a.ts',
          chunkIndex: 0,
          symbolTokens: 'alphaV2Fn',
          breadcrumb: 'src/a.ts',
          body: 'export function alphaV2Fn() {}',
          comments: '',
        },
      ],
      { skipDelete: true },
    );
    assert.deepEqual(getAllChunkFtsIds(db).sort(), ['src/a.ts#h2#0', 'src/b.ts#h1#0']);

    batchDeleteChunkFtsByIds(db, ['src/b.ts#h1#0']);
    assert.deepEqual(getAllChunkFtsIds(db), ['src/a.ts#h2#0']);

    // 验证查询计划走 B-tree INDEX 而非全表扫描
    const filePlan = db
      .prepare('EXPLAIN QUERY PLAN SELECT fts_rowid FROM files_fts_map WHERE path = ?')
      .all('src/a.ts') as Array<{ detail: string }>;
    const chunkPathPlan = db
      .prepare('EXPLAIN QUERY PLAN SELECT fts_rowid FROM chunks_fts_map WHERE file_path = ?')
      .all('src/a.ts') as Array<{ detail: string }>;
    const chunkIdPlan = db
      .prepare('EXPLAIN QUERY PLAN SELECT fts_rowid FROM chunks_fts_map WHERE chunk_id = ?')
      .all('src/a.ts#h2#0') as Array<{ detail: string }>;

    assert.ok(filePlan.some((r) => r.detail.includes('INDEX')));
    assert.ok(chunkPathPlan.some((r) => r.detail.includes('INDEX')));
    assert.ok(chunkIdPlan.some((r) => r.detail.includes('INDEX')));

    clear(db);
    assert.equal(
      (db.prepare('SELECT COUNT(*) as c FROM files_fts_map').get() as { c: number }).c,
      0,
    );
    assert.equal(
      (db.prepare('SELECT COUNT(*) as c FROM chunks_fts_map').get() as { c: number }).c,
      0,
    );
  } finally {
    closeDb(db);
    await fs.rm(getProjectDataDir(projectId), { recursive: true, force: true });
  }
});

test('旧库缺失映射表时 initFilesFts 与 initChunksFts 应自动回填并支持按 rowid 彻底删除', async () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE VIRTUAL TABLE files_fts USING fts5(path, content, tokenize='trigram');
      CREATE VIRTUAL TABLE chunks_fts USING fts5(
        symbol_tokens, breadcrumb, body, comments,
        chunk_id UNINDEXED, file_path UNINDEXED, chunk_index UNINDEXED,
        tokenize='trigram'
      );
      INSERT INTO files_fts(path, content) VALUES ('legacy/a.ts', 'const legacyA = 1;');
      INSERT INTO files_fts(path, content) VALUES ('legacy/b.ts', 'const legacyB = 2;');
      INSERT INTO chunks_fts(symbol_tokens, breadcrumb, body, comments, chunk_id, file_path, chunk_index)
      VALUES ('legacyFn', 'legacy/a.ts', 'function legacyFn() {}', '', 'legacy/a.ts#h#0', 'legacy/a.ts', 0);
      INSERT INTO chunks_fts(symbol_tokens, breadcrumb, body, comments, chunk_id, file_path, chunk_index)
      VALUES ('legacyFnDup', 'legacy/a.ts', 'function legacyFn() {}', '', 'legacy/a.ts#h#0', 'legacy/a.ts', 0);
    `);

    initFilesFts(db);
    initChunksFts(db);

    assert.equal(
      (db.prepare('SELECT COUNT(*) as c FROM files_fts_map').get() as { c: number }).c,
      2,
    );
    assert.equal(
      (db.prepare('SELECT COUNT(*) as c FROM chunks_fts_map').get() as { c: number }).c,
      2,
    );

    batchDeleteFileFts(db, ['legacy/a.ts']);
    assert.equal((db.prepare('SELECT COUNT(*) as c FROM files_fts').get() as { c: number }).c, 1);

    // 同 chunk_id 存在历史重复行时也应一次清理干净
    batchDeleteFileChunksFts(db, ['legacy/a.ts']);
    assert.equal((db.prepare('SELECT COUNT(*) as c FROM chunks_fts').get() as { c: number }).c, 0);
    assert.equal(
      (db.prepare('SELECT COUNT(*) as c FROM chunks_fts_map').get() as { c: number }).c,
      0,
    );
  } finally {
    db.close();
  }
});
