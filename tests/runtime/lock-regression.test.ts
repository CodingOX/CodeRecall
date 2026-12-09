import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  shouldUseGlobalLocalIndexLock,
  withGlobalLocalIndexLock,
  withLock,
} from '../../src/utils/lock.js';
import {
  getLocalIndexGlobalLockPath,
  getProjectDataDir,
  getProjectLockPath,
} from '../../src/utils/paths.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function lockPath(projectId: string): string {
  return getProjectLockPath(projectId);
}

test('失效锁应被清理并允许后续获取', async () => {
  const projectId = `lock-stale-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const file = lockPath(projectId);

  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(
    file,
    JSON.stringify({
      pid: 999_999_999,
      timestamp: Date.now(),
      operation: 'stale-test',
    }),
    'utf8',
  );

  const result = await withLock(projectId, 'repair', async () => 'ok', 800);
  assert.equal(result, 'ok');

  await fs.rm(path.dirname(file), { recursive: true, force: true });
});

test('并发锁竞争时第二个请求应在短超时内失败', async () => {
  const projectId = `lock-race-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

  const holder = withLock(
    projectId,
    'holder',
    async () => {
      await sleep(260);
      return 'holder-done';
    },
    800,
  );

  await sleep(20);

  await assert.rejects(
    async () => withLock(projectId, 'waiter', async () => 'waiter-done', 120),
    /无法获取项目锁/,
  );

  assert.equal(await holder, 'holder-done');

  const afterRelease = await withLock(projectId, 'after-release', async () => 'after', 800);
  assert.equal(afterRelease, 'after');

  await fs.rm(getProjectDataDir(projectId), {
    recursive: true,
    force: true,
  });
});

test('本地回环 Embedding 模式下全局索引锁应严格串行化跨仓库任务', async () => {
  const prevUrl = process.env.EMBEDDINGS_BASE_URL;
  const prevProvider = process.env.EMBEDDINGS_PROVIDER;
  const prevOverride = process.env.CODE_RECALL_GLOBAL_INDEX_LOCK;

  process.env.EMBEDDINGS_PROVIDER = 'remote';
  process.env.EMBEDDINGS_BASE_URL = 'http://127.0.0.1:18080/v1/embeddings';
  delete process.env.CODE_RECALL_GLOBAL_INDEX_LOCK;

  // 清理残留全局锁避免干扰单测
  await fs.rm(getLocalIndexGlobalLockPath(), { force: true });

  try {
    assert.equal(shouldUseGlobalLocalIndexLock(), true);
    const events: string[] = [];

    const first = withGlobalLocalIndexLock(
      'repo-a',
      async () => {
        events.push('a:start');
        await sleep(160);
        events.push('a:end');
      },
      1000,
    );

    await sleep(20);

    const second = withGlobalLocalIndexLock(
      'repo-b',
      async () => {
        events.push('b:start');
        await sleep(40);
        events.push('b:end');
      },
      1000,
    );

    await Promise.all([first, second]);
    assert.deepEqual(events, ['a:start', 'a:end', 'b:start', 'b:end']);

    // 公网 API 地址默认不加全局本地锁
    process.env.EMBEDDINGS_BASE_URL = 'https://api.siliconflow.cn/v1/embeddings';
    assert.equal(shouldUseGlobalLocalIndexLock(), false);
  } finally {
    if (prevUrl === undefined) delete process.env.EMBEDDINGS_BASE_URL;
    else process.env.EMBEDDINGS_BASE_URL = prevUrl;
    if (prevProvider === undefined) delete process.env.EMBEDDINGS_PROVIDER;
    else process.env.EMBEDDINGS_PROVIDER = prevProvider;
    if (prevOverride === undefined) delete process.env.CODE_RECALL_GLOBAL_INDEX_LOCK;
    else process.env.CODE_RECALL_GLOBAL_INDEX_LOCK = prevOverride;
    await fs.rm(getLocalIndexGlobalLockPath(), { force: true });
  }
});
