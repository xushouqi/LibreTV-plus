import path from 'node:path';
import type { LibraryConfig } from './library-types';

/**
 * 服务端入库配置：全部由环境变量驱动（TrueNAS 自定义应用里直接写在 compose 的 environment 中）。
 * 每次调用时读取 process.env，便于构建期与运行期分离（Next 构建时不会固化运行配置）。
 */
function parseIntEnv(name: string, fallback: number, min = 0): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < min) return fallback;
  return n;
}

export function isLibraryEnabled(): boolean {
  return Boolean((process.env.LIBRARY_ROOT || '').trim());
}

export function getLibraryConfig(): LibraryConfig {
  const root = (process.env.LIBRARY_ROOT || '').trim().replace(/\/+$/, '');
  const dataDir = (process.env.LIBRARY_DATA_DIR || '/data').trim().replace(/\/+$/, '');
  const tmpDir = (process.env.LIBRARY_TMP_DIR || (root ? `${root}/.libretv-tmp` : '')).trim().replace(/\/+$/, '');
  const jellyfinRoot = (process.env.LIBRARY_JELLYFIN_ROOT || root).trim().replace(/\/+$/, '');
  return {
    root,
    jellyfinRoot,
    dataDir,
    tmpDir,
    concurrency: Math.min(Math.max(parseIntEnv('LIBRARY_CONCURRENCY', 1, 1), 1), 4),
    minFreeGb: parseIntEnv('LIBRARY_MIN_FREE_GB', 50, 0),
    taskTimeoutMs: parseIntEnv('LIBRARY_TASK_TIMEOUT_MS', 30 * 60 * 1000, 1000),
    segmentTimeoutMs: parseIntEnv('LIBRARY_SEGMENT_TIMEOUT_MS', 20_000, 1000),
    jellyfin: {
      url: (process.env.JELLYFIN_URL || '').trim().replace(/\/+$/, ''),
      apiKey: (process.env.JELLYFIN_API_KEY || '').trim(),
      timeoutMs: parseIntEnv('JELLYFIN_TIMEOUT_MS', 8000, 500),
    },
  };
}

/** 取媒体库根目录下的绝对路径（拒绝越界，保证任务不能写到 LIBRARY_ROOT 之外） */
export function resolveInsideRoot(root: string, relativePath: string): string {
  const base = path.resolve(root);
  const target = path.resolve(base, relativePath);
  const rel = path.relative(base, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('目标路径超出媒体库根目录');
  }
  return target;
}

/** 剩余磁盘空间（字节）；statfs 在容器内的挂载点上可用 */
export async function getDiskFree(): Promise<{ totalBytes: number; freeBytes: number } | null> {
  try {
    const fs = await import('node:fs/promises');
    const statfs = (fs as unknown as { statfs?: (p: string) => Promise<{ bsize: number; blocks: number; bavail: number }> }).statfs;
    if (typeof statfs !== 'function') return null;
    const s = await statfs(getLibraryConfig().root);
    return {
      totalBytes: s.bsize * s.blocks,
      freeBytes: s.bsize * s.bavail,
    };
  } catch {
    return null;
  }
}
