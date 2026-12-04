/**
 * VectorStore - LanceDB 适配层
 *
 * 负责 chunks 表的管理，支持：
 * - 单调版本更新（先插后删）避免缺失窗口
 * - 批量插入和查询
 * - 文件级删除
 */

import fs from 'node:fs';
import * as lancedb from '@lancedb/lancedb';
import { logger } from '../utils/logger.js';
import { getProjectDataDir, getProjectVectorDir } from '../utils/paths.js';

export const DELETE_BATCH_SIZE = 500;
export const QUERY_BATCH_SIZE = 500;
const PREDICATE_PAIR_BATCH_SIZE = 50;

// ===========================================
// 类型定义
// ===========================================

/** Chunk 记录（存储在 LanceDB 中） */
export interface ChunkRecord {
  /** 主键: file_path#file_hash#chunk_index */
  chunk_id: string;
  /** 相对路径 */
  file_path: string;
  /** 文件内容 hash */
  file_hash: string;
  /** 文件内序号 */
  chunk_index: number;
  /** embedding 向量 */
  vector: number[];
  /** 展示用代码 */
  display_code: string;
  /** 向量化文本（用于生成 embedding） */
  vector_text: string;
  /** 语言 */
  language: string;
  /** 面包屑路径 */
  breadcrumb: string;
  /** 语义起始偏移量 */
  start_index: number;
  /** 语义结束偏移量 */
  end_index: number;
  /** rawSpan.start */
  raw_start: number;
  /** rawSpan.end */
  raw_end: number;
  /** vectorSpan.start */
  vec_start: number;
  /** vectorSpan.end */
  vec_end: number;
}

/** 向量搜索结果 */
export interface SearchResult extends ChunkRecord {
  _distance: number;
}

// ===========================================
// VectorStore 类
// ===========================================

export class VectorStore {
  private db: lancedb.Connection | null = null;
  private table: lancedb.Table | null = null;
  private projectId: string;
  private dbPath: string;
  private vectorDim: number;

  constructor(projectId: string, vectorDim = 1024) {
    this.projectId = projectId;
    this.dbPath = getProjectVectorDir(projectId);
    this.vectorDim = vectorDim;
  }

  /**
   * 初始化连接
   */
  async init(): Promise<void> {
    if (this.db) return;

    // 确保目录存在
    const projectDir = getProjectDataDir(this.projectId);
    if (!fs.existsSync(projectDir)) {
      fs.mkdirSync(projectDir, { recursive: true });
    }

    this.db = await lancedb.connect(this.dbPath);

    // 获取或创建 chunks 表
    const tableNames = await this.db.tableNames();
    if (tableNames.includes('chunks')) {
      this.table = await this.db.openTable('chunks');
    }
    // 表不存在时，首次插入会自动创建
  }

  /**
   * 确保表存在（首次插入时调用）
   */
  private async ensureTable(records: ChunkRecord[]): Promise<void> {
    if (this.table) return;
    if (!this.db) throw new Error('VectorStore not initialized');
    if (records.length === 0) return;

    // 创建表并插入初始数据
    // 注意：LanceDB 期望 Record<string, unknown>[]，但 ChunkRecord 没有索引签名
    // 运行时两者等价，使用类型断言绕过 TypeScript 的严格检查
    this.table = await this.db.createTable(
      'chunks',
      records as unknown as Record<string, unknown>[],
    );
  }

  /**
   * 单调版本更新：先插入新版本，再删除旧版本
   *
   * 这保证了：
   * - 最坏情况（崩溃）是新旧版本共存（不缺失）
   * - 正常情况下旧版本被清理
   */
  async upsertFile(filePath: string, newHash: string, records: ChunkRecord[]): Promise<void> {
    if (!this.db) throw new Error('VectorStore not initialized');

    if (records.length === 0) {
      // 如果没有新 chunks，也要删除旧版本（文件可能变成空/无法解析）
      await this.deleteFile(filePath);
      return;
    }

    // 0. 幂等重入保护：若存在同 path 同 hash 记录，先将其 file_hash 标记为 retry: 前缀，
    // 这样插入新版本后可通过 file_hash != newHash 一并清理旧副本，同时避免丢失窗口
    if (this.table) {
      await this.table.update({
        where: `file_path = '${this.escapeString(filePath)}' AND file_hash = '${this.escapeString(newHash)}'`,
        valuesSql: { file_hash: "concat('retry:', file_hash)" },
      });
    }

    // 1. 插入新版本
    if (!this.table) {
      await this.ensureTable(records);
    } else {
      await this.table.add(records as unknown as Record<string, unknown>[]);
    }

    // 2. 删除旧版本（file_hash != newHash，包含本次标记的 retry: 前缀旧记录）
    if (this.table) {
      await this.table.delete(
        `file_path = '${this.escapeString(filePath)}' AND file_hash != '${this.escapeString(newHash)}'`,
      );
    }
  }

  /**
   * 复用 LanceDB 安全阈值切分文件子批次。
   *
   * Indexer 需要和这里使用同一套切分规则，
   * 才能在“批量写 + 子批次确认”模式下保持中断可恢复语义一致。
   */
  static splitUpsertBatches<T extends { records: unknown[] }>(files: T[]): T[][] {
    const BATCH_FILES = 200;
    const BATCH_RECORDS = 5000;

    const batches: T[][] = [];
    let currentBatch: T[] = [];
    let currentRecordCount = 0;

    for (const file of files) {
      if (
        currentBatch.length >= BATCH_FILES ||
        currentRecordCount + file.records.length > BATCH_RECORDS
      ) {
        if (currentBatch.length > 0) {
          batches.push(currentBatch);
        }
        currentBatch = [];
        currentRecordCount = 0;
      }

      currentBatch.push(file);
      currentRecordCount += file.records.length;
    }

    if (currentBatch.length > 0) {
      batches.push(currentBatch);
    }

    return batches;
  }

  /**
   * 批量 upsert 多个文件（性能优化版，带分批机制）
   *
   * 流程：
   * 1. 将文件分成小批次（每批最多 BATCH_FILES 个文件或 BATCH_RECORDS 条记录）
   * 2. 每批执行：仅对表中已存在的文件做先插后删幂等保护；纯新增或 appendOnly 直接单次 add
   *
   * 分批是必要的，因为 LanceDB native 模块在处理超大数据或超长 OR 谓词时可能崩溃
   *
   * @param files 文件列表，每个包含 path、hash 和 records
   * @param options appendOnly=true 时跳过查重、update 与 delete，直接追加写入
   */
  async batchUpsertFiles(
    files: Array<{ path: string; hash: string; records: ChunkRecord[] }>,
    options?: { appendOnly?: boolean },
  ): Promise<void> {
    if (!this.db) throw new Error('VectorStore not initialized');
    if (files.length === 0) return;

    const batches = VectorStore.splitUpsertBatches(files);

    // 逐批处理
    for (const batch of batches) {
      // 收集本批次的所有 records
      const batchRecords: ChunkRecord[] = [];
      for (const file of batch) {
        batchRecords.push(...file.records);
      }

      if (batchRecords.length === 0) {
        // 本批次没有 chunks，只删除旧版本
        const pathsToDelete = batch.map((f) => f.path);
        await this.deleteFiles(pathsToDelete);
        continue;
      }

      const nonEmptyFiles = batch.filter((f) => f.records.length > 0);
      const emptyFilePaths = batch.filter((f) => f.records.length === 0).map((f) => f.path);

      if (!this.table) {
        // 表尚未创建：首次批量创建即包含完整新数据，无需 update/delete
        await this.ensureTable(batchRecords);
      } else if (options?.appendOnly) {
        // 全量重建等 appendOnly 场景：跳过已存在查询与旧版本清理，单次 add 落盘
        await this.table.add(batchRecords as unknown as Record<string, unknown>[]);
      } else {
        // 仅查询本批中已在表内存在的 file_path，纯新增文件自动跳过 update/delete
        const existingPaths = await this.findExistingPaths(nonEmptyFiles.map((f) => f.path));
        const filesInTable = nonEmptyFiles.filter((f) => existingPaths.has(f.path));

        // 0. 幂等重入保护：插入前仅将已存在文件中同 path 同 hash 的残留记录标记为 retry: 前缀
        if (filesInTable.length > 0) {
          for (let i = 0; i < filesInTable.length; i += PREDICATE_PAIR_BATCH_SIZE) {
            const slice = filesInTable.slice(i, i + PREDICATE_PAIR_BATCH_SIZE);
            const retryConditions = slice
              .map(
                (f) =>
                  `(file_path = '${this.escapeString(f.path)}' AND file_hash = '${this.escapeString(f.hash)}')`,
              )
              .join(' OR ');
            await this.table.update({
              where: retryConditions,
              valuesSql: { file_hash: "concat('retry:', file_hash)" },
            });
          }
        }

        // 1. 批量插入本批次的 records
        await this.table.add(batchRecords as unknown as Record<string, unknown>[]);

        // 2. 批量删除已存在文件的旧版本（包含被标记为 retry: 的同 hash 旧记录）
        if (filesInTable.length > 0) {
          for (let i = 0; i < filesInTable.length; i += PREDICATE_PAIR_BATCH_SIZE) {
            const slice = filesInTable.slice(i, i + PREDICATE_PAIR_BATCH_SIZE);
            const deleteConditions = slice
              .map(
                (f) =>
                  `(file_path = '${this.escapeString(f.path)}' AND file_hash != '${this.escapeString(f.hash)}')`,
              )
              .join(' OR ');
            await this.table.delete(deleteConditions);
          }
        }
      }

      // 3. 彻底清理缩减为 0 chunk 的文件旧向量
      if (emptyFilePaths.length > 0) {
        await this.deleteFiles(emptyFilePaths);
      }
    }
  }

  /**
   * 构造扁平 IN (...) 谓词，避免超长 OR 链导致 DataFusion 递归解析栈溢出
   */
  private buildInClause(column: string, values: string[]): string {
    const escaped = values.map((v) => `'${this.escapeString(v)}'`).join(', ');
    return `${column} IN (${escaped})`;
  }

  /**
   * 轻量查询一批路径中已在 LanceDB chunks 表存在的路径集合
   */
  private async findExistingPaths(filePaths: string[]): Promise<Set<string>> {
    const existing = new Set<string>();
    if (!this.table || filePaths.length === 0) return existing;

    const uniquePaths = Array.from(new Set(filePaths));
    for (let i = 0; i < uniquePaths.length; i += QUERY_BATCH_SIZE) {
      const slice = uniquePaths.slice(i, i + QUERY_BATCH_SIZE);
      const rows = await this.table
        .query()
        .where(this.buildInClause('file_path', slice))
        .select(['file_path'])
        .toArray();
      for (const row of rows as Array<{ file_path?: string }>) {
        if (typeof row.file_path === 'string') {
          existing.add(row.file_path);
        }
      }
    }
    return existing;
  }

  /**
   * 删除文件的所有 chunks
   */
  async deleteFile(filePath: string): Promise<void> {
    if (!this.table) return;
    await this.table.delete(`file_path = '${this.escapeString(filePath)}'`);
  }

  /**
   * 批量删除文件（使用分批 IN (...) 避免 DataFusion 递归 AST 栈溢出）
   */
  async deleteFiles(filePaths: string[]): Promise<void> {
    if (!this.table || filePaths.length === 0) return;

    const uniquePaths = Array.from(new Set(filePaths));
    for (let i = 0; i < uniquePaths.length; i += DELETE_BATCH_SIZE) {
      const slice = uniquePaths.slice(i, i + DELETE_BATCH_SIZE);
      await this.table.delete(this.buildInClause('file_path', slice));
    }
  }

  /**
   * 向量搜索
   */
  async search(queryVector: number[], limit = 10, filter?: string): Promise<SearchResult[]> {
    if (!this.table) return [];

    let query = this.table.vectorSearch(queryVector).limit(limit);

    if (filter) {
      query = query.where(filter);
    }

    const results = await query.toArray();
    return results as SearchResult[];
  }

  /**
   * 获取文件的所有 chunks（按 chunk_index 排序）
   */
  async getFileChunks(filePath: string): Promise<ChunkRecord[]> {
    if (!this.table) return [];

    const results = await this.table
      .query()
      .where(`file_path = '${this.escapeString(filePath)}'`)
      .toArray();

    // 按 chunk_index 排序，确保返回顺序稳定
    const chunks = results as ChunkRecord[];
    return chunks.sort((a, b) => a.chunk_index - b.chunk_index);
  }

  /**
   * 批量获取多个文件的 chunks（性能优化：单次查询替代 N 次循环）
   *
   * 适用于 GraphExpander 扩展、词法召回等需要批量获取的场景
   * @returns Map<filePath, ChunkRecord[]>，每个文件的 chunks 已按 chunk_index 排序
   */
  async getFilesChunks(filePaths: string[]): Promise<Map<string, ChunkRecord[]>> {
    const result = new Map<string, ChunkRecord[]>();
    if (!this.table || filePaths.length === 0) return result;

    const uniquePaths = Array.from(new Set(filePaths));
    for (let i = 0; i < uniquePaths.length; i += QUERY_BATCH_SIZE) {
      const slice = uniquePaths.slice(i, i + QUERY_BATCH_SIZE);
      const rows = await this.table.query().where(this.buildInClause('file_path', slice)).toArray();

      // 按文件分组
      for (const row of rows as ChunkRecord[]) {
        let arr = result.get(row.file_path);
        if (!arr) {
          arr = [];
          result.set(row.file_path, arr);
        }
        arr.push(row);
      }
    }

    // 每个文件内按 chunk_index 排序
    for (const arr of result.values()) {
      arr.sort((a, b) => a.chunk_index - b.chunk_index);
    }

    return result;
  }

  /**
   * 为 file_path 创建 B-tree 标量索引，加速按路径过滤与删除定位
   */
  async ensurePathIndex(): Promise<void> {
    if (!this.table) return;
    try {
      const indices = await this.table.listIndices();
      const hasPathIndex = indices.some((idx) => idx.columns.includes('file_path'));
      if (!hasPathIndex) {
        await this.table.createIndex('file_path', { config: lancedb.Index.btree() });
      }
    } catch (err) {
      const error = err as { message?: string };
      logger.warn({ error: error.message }, '创建 file_path 标量索引失败（忽略继续）');
    }
  }

  /**
   * 按需压缩 LanceDB 碎片并清理过期版本（避免小文件与 _deletions 无限膨胀）
   */
  async optimizeIfNeeded(hint?: {
    indexedCount?: number;
    deletedCount?: number;
  }): Promise<boolean> {
    if (!this.table) return false;
    try {
      const stats = await this.table.stats();
      const numFragments = stats.fragmentStats?.numFragments ?? 0;
      const shouldOptimize = numFragments >= 16 || (hint?.deletedCount ?? 0) >= 50;
      if (!shouldOptimize) return false;

      await this.table.optimize({ cleanupOlderThan: new Date(Date.now() - 60_000) });
      return true;
    } catch (err) {
      const error = err as { message?: string };
      logger.warn({ error: error.message }, 'LanceDB optimize 失败（忽略继续）');
      return false;
    }
  }

  /**
   * 获取表的总记录数
   */
  async count(): Promise<number> {
    if (!this.table) return 0;
    return await this.table.countRows();
  }

  /**
   * 获取全部 chunk_id（用于一致性审计）
   */
  async getAllChunkIds(): Promise<string[]> {
    if (!this.table) return [];

    const rows = await this.table.query().select(['chunk_id']).toArray();
    return (rows as Array<{ chunk_id?: string }>)
      .map((row) => row.chunk_id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
  }

  /**
   * 清空所有数据
   */
  async clear(): Promise<void> {
    if (!this.db) return;

    try {
      await this.db.dropTable('chunks');
      this.table = null;
    } catch {
      // 表不存在，忽略
    }
  }

  /**
   * 获取向量维度
   */
  getVectorDim(): number {
    return this.vectorDim;
  }

  /**
   * 转义字符串（防止 SQL 注入）
   */
  private escapeString(str: string): string {
    return str.replace(/'/g, "''");
  }

  /**
   * 关闭连接
   */
  async close(): Promise<void> {
    // LanceDB JS SDK 在不同版本里可能把释放能力挂在 table/db 的 close/dispose/disconnect 上。
    // 这里做能力探测，优先显式释放；若 SDK 不提供，则退回到仅清空引用。
    await this.tryCloseResource(this.table);
    await this.tryCloseResource(this.db);
    this.db = null;
    this.table = null;
  }

  /**
   * 尝试关闭底层资源。
   *
   * 说明：
   * - 并非所有 SDK 版本都暴露显式 close API
   * - 因此这里只做能力探测，避免硬编码调用不存在的方法
   */
  private async tryCloseResource(resource: unknown): Promise<void> {
    if (!resource || typeof resource !== 'object') {
      return;
    }

    const candidate = resource as {
      close?: () => Promise<void> | void;
      dispose?: () => Promise<void> | void;
      disconnect?: () => Promise<void> | void;
    };

    if (typeof candidate.close === 'function') {
      await candidate.close();
      return;
    }
    if (typeof candidate.dispose === 'function') {
      await candidate.dispose();
      return;
    }
    if (typeof candidate.disconnect === 'function') {
      await candidate.disconnect();
    }
  }
}

// ===========================================
// 工厂函数
// ===========================================

const vectorStores = new Map<string, VectorStore>();

/**
 * 获取或创建 VectorStore 实例
 */
export async function getVectorStore(projectId: string, vectorDim = 1024): Promise<VectorStore> {
  let store = vectorStores.get(projectId);
  if (!store) {
    store = new VectorStore(projectId, vectorDim);
    await store.init();
    vectorStores.set(projectId, store);
  }
  return store;
}

/**
 * 关闭并移除单个项目的 VectorStore 缓存。
 */
export async function closeVectorStore(projectId: string): Promise<void> {
  const store = vectorStores.get(projectId);
  if (store) {
    await store.close();
    vectorStores.delete(projectId);
  }
}

/**
 * 关闭所有 VectorStore 连接
 */
export async function closeAllVectorStores(): Promise<void> {
  for (const store of vectorStores.values()) {
    await store.close();
  }
  vectorStores.clear();
}
