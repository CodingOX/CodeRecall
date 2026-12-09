/**
 * 进程锁 - 使用文件锁实现跨进程同步
 *
 * 用于防止多个进程同时操作同一个项目的索引
 */

import fs from 'node:fs';
import path from 'node:path';
import { getEmbeddingProvider, isLoopbackUrl } from '../config.js';
import { logger } from './logger.js';
import { getLocalIndexGlobalLockPath, getProjectLockPath } from './paths.js';

const LOCK_CHECK_INTERVAL_MS = 100; // 检查间隔
const LOCK_WRITE_GRACE_MS = 2000; // 锁文件写入宽限期，避免误删刚创建的锁

interface LockInfo {
  pid: number;
  timestamp: number;
  operation: string;
}

/**
 * 获取锁文件年龄（毫秒）
 */
function getLockAgeMs(lockPath: string): number | null {
  try {
    const stats = fs.statSync(lockPath);
    return Date.now() - stats.mtimeMs;
  } catch {
    return null;
  }
}

/**
 * 获取锁文件路径
 */
function getLockFilePath(projectId: string): string {
  return getProjectLockPath(projectId);
}

/**
 * 检查锁是否有效
 *
 * 锁无效的情况：
 * 1. 锁文件不存在
 * 2. 持有锁的进程已死亡
 */
function isLockValid(lockPath: string): boolean {
  try {
    if (!fs.existsSync(lockPath)) {
      return false;
    }

    const content = fs.readFileSync(lockPath, 'utf-8');
    const lockInfo: LockInfo = JSON.parse(content);

    // 检查进程是否存活（跨平台）
    try {
      process.kill(lockInfo.pid, 0); // 发送信号 0 只检查进程是否存在
      return true;
    } catch (err) {
      const error = err as NodeJS.ErrnoException;
      if (error.code === 'EPERM') {
        // 没权限发信号但进程存在，视为锁仍有效
        return true;
      }
      logger.warn({ pid: lockInfo.pid }, '持有锁的进程已死亡');
      return false;
    }
  } catch (err) {
    const ageMs = getLockAgeMs(lockPath);
    if (ageMs !== null && ageMs <= LOCK_WRITE_GRACE_MS) {
      // 刚创建的锁可能尚未写完，短暂视为有效，避免竞态误删
      return true;
    }
    const error = err as { message?: string };
    logger.debug({ error: error.message }, '读取锁文件失败');
    return false;
  }
}

/**
 * 检查指定项目的索引锁是否正被存活进程持有。
 */
export function isProjectLocked(projectId: string): boolean {
  return isLockValid(getLockFilePath(projectId));
}

/**
 * 判断当前是否需要启用“跨仓库全局本地索引串行锁”。
 *
 * 仅当使用本机 CPU 模型或本机回环 Embedding 服务时开启（可通过 CODE_RECALL_GLOBAL_INDEX_LOCK=0 显式关闭），
 * 避免多仓库同时触发后台索引把单机 MLX/CPU 打爆；公网多 Key API 保持跨仓并发不受影响。
 */
export function shouldUseGlobalLocalIndexLock(): boolean {
  const override = process.env.CODE_RECALL_GLOBAL_INDEX_LOCK?.trim().toLowerCase();
  if (override === '0' || override === 'false' || override === 'off') {
    return false;
  }
  if (override === '1' || override === 'true' || override === 'on') {
    return true;
  }
  if (getEmbeddingProvider() === 'local') {
    return true;
  }
  return isLoopbackUrl(process.env.EMBEDDINGS_BASE_URL);
}

/**
 * 获取任意路径文件锁（底层通用原语）
 */
async function acquireLockFile(
  lockPath: string,
  label: string,
  operation: string,
  timeoutMs: number = 30000,
): Promise<boolean> {
  const dir = path.dirname(lockPath);

  // 确保目录存在
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const startTime = Date.now();

  while (Date.now() - startTime < timeoutMs) {
    // 先尝试原子创建锁
    try {
      const lockInfo: LockInfo = {
        pid: process.pid,
        timestamp: Date.now(),
        operation,
      };

      // 使用 wx：文件已存在则抛 EEXIST，避免锁被覆盖
      fs.writeFileSync(lockPath, JSON.stringify(lockInfo), { flag: 'wx' });
      logger.debug({ lock: label, operation }, '获取锁成功');
      return true;
    } catch (err) {
      const error = err as NodeJS.ErrnoException;

      // 锁已存在：检查是否为失效锁，若失效则移除后重试
      if (error.code === 'EEXIST') {
        if (!isLockValid(lockPath)) {
          try {
            fs.unlinkSync(lockPath);
            logger.warn({ lock: label }, '移除失效锁');
            continue;
          } catch (unlinkErr) {
            const unlinkError = unlinkErr as NodeJS.ErrnoException;
            // 可能是并发下其他进程已删除，忽略
            if (unlinkError.code !== 'ENOENT') {
              logger.debug({ error: unlinkError.message }, '移除失效锁失败，重试中...');
            }
          }
        } else {
          logger.debug({ lock: label }, '等待锁释放...');
        }
      } else {
        logger.debug({ error: error.message }, '获取锁失败，重试中...');
      }
    }

    // 等待后重试
    await new Promise((resolve) => setTimeout(resolve, LOCK_CHECK_INTERVAL_MS));
  }

  logger.warn({ lock: label, timeoutMs }, '获取锁超时');
  return false;
}

/**
 * 释放指定路径文件锁（仅允许持锁进程自身释放）
 */
function releaseLockFile(lockPath: string, label: string): void {
  try {
    if (!fs.existsSync(lockPath)) {
      return;
    }

    // 只有自己持有的锁才能释放
    const content = fs.readFileSync(lockPath, 'utf-8');
    const lockInfo: LockInfo = JSON.parse(content);

    if (lockInfo.pid === process.pid) {
      fs.unlinkSync(lockPath);
      logger.debug({ lock: label }, '释放锁成功');
    } else {
      logger.warn({ ownPid: process.pid, lockPid: lockInfo.pid }, '尝试释放非自己持有的锁');
    }
  } catch (err) {
    const error = err as { message?: string };
    logger.debug({ error: error.message }, '释放锁时出错');
  }
}

/**
 * 使用锁执行操作
 *
 * 自动获取锁、执行操作、释放锁
 * 如果获取锁失败，抛出错误
 *
 * @param projectId 项目 ID
 * @param operation 操作描述
 * @param fn 要执行的异步函数
 * @param timeoutMs 锁等待超时时间
 */
export async function withLock<T>(
  projectId: string,
  operation: string,
  fn: () => Promise<T>,
  timeoutMs: number = 30000,
): Promise<T> {
  const lockPath = getLockFilePath(projectId);
  const label = projectId.slice(0, 10);
  const acquired = await acquireLockFile(lockPath, label, operation, timeoutMs);

  if (!acquired) {
    throw new Error(`无法获取项目锁 (${label})，其他进程正在操作索引`);
  }

  try {
    return await fn();
  } finally {
    releaseLockFile(lockPath, label);
  }
}

/**
 * 本地/回环 Embedding 场景下的跨仓库全局索引串行锁。
 *
 * 调用方应严格遵守“先项目锁、后全局本地索引锁”的加锁顺序，杜绝死锁。
 */
export async function withGlobalLocalIndexLock<T>(
  operation: string,
  fn: () => Promise<T>,
  timeoutMs: number = 10 * 60 * 1000,
): Promise<T> {
  if (!shouldUseGlobalLocalIndexLock()) {
    return fn();
  }

  const lockPath = getLocalIndexGlobalLockPath();
  const label = 'local-index-global';
  const acquired = await acquireLockFile(lockPath, label, operation, timeoutMs);

  if (!acquired) {
    throw new Error('无法获取本地全局索引锁，其他仓库正在使用本地模型构建索引');
  }

  try {
    return await fn();
  } finally {
    releaseLockFile(lockPath, label);
  }
}
