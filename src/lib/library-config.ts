import fsp from 'node:fs/promises';
import path from 'node:path';
import { MAX_LIBRARY_CONCURRENCY, MIN_LIBRARY_CONCURRENCY } from './library-types';
import type { LibraryConfig, LibrarySettings } from './library-types';

/**
 * 服务端入库配置：全部由环境变量驱动（TrueNAS 自定义应用里直接写在 compose 的 environment 中）。
 * 每次调用时读取 process.env，便于构建期与运行期分离（Next 构建时不会固化运行配置）。
 *
 * 运行时设置（并发数、自动补海报开关）另外持久化在 `<LIBRARY_DATA_DIR>/library-settings.json`，
 * 任务界面改并发/开关时写这里，并覆盖 LIBRARY_CONCURRENCY / LIBRARY_AUTO_POSTER 环境变量——不用重建容器。
 */
function parseIntEnv(name: string, fallback: number, min = 0): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < min) return fallback;
  return n;
}

/** 并发数夹到 [MIN_LIBRARY_CONCURRENCY, MAX_LIBRARY_CONCURRENCY]（1-10） */
export function clampConcurrency(n: number): number {
  return Math.min(Math.max(Math.floor(n), MIN_LIBRARY_CONCURRENCY), MAX_LIBRARY_CONCURRENCY);
}

/**
 * 运行时设置在进程内的镜像：getLibraryConfig() 是同步函数（大量调用点），
 * 不能每次都读盘，所以启动/首次读取时载入一次放这里，改设置时同步更新。
 */
interface SettingsCache {
  dataDir: string;
  concurrency: number | undefined;
  /** 自动补海报开关（缺省开启；关闭后调度器只做检测不下载） */
  autoPosterFill: boolean | undefined;
  loaded: boolean;
  loading: Promise<void> | null;
}

const SETTINGS_KEY = '__libretv_library_settings__';

function getSettingsCache(): SettingsCache {
  const g = globalThis as unknown as Record<string, SettingsCache | undefined>;
  if (!g[SETTINGS_KEY]) {
    g[SETTINGS_KEY] = { dataDir: '', concurrency: undefined, autoPosterFill: undefined, loaded: false, loading: null };
  }
  return g[SETTINGS_KEY]!;
}

export function librarySettingsFile(dataDir: string): string {
  return path.join(dataDir, 'library-settings.json');
}

/** 读取当前落盘的运行时设置（写回时保留已有字段，避免改一项把另一项冲掉） */
async function readSettingsFile(dir: string): Promise<LibrarySettings> {
  try {
    const raw = await fsp.readFile(librarySettingsFile(dir), 'utf8');
    const data = JSON.parse(raw) as LibrarySettings;
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

/** 原子写入运行时设置（tmp + rename） */
async function writeSettingsFile(dir: string, data: LibrarySettings): Promise<void> {
  await fsp.mkdir(dir, { recursive: true });
  const file = librarySettingsFile(dir);
  const tmp = `${file}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await fsp.rename(tmp, file);
}

/** 从磁盘载入运行时设置（幂等；dataDir 变化时重新载入） */
export async function loadLibrarySettings(dataDir?: string): Promise<void> {
  const dir = (dataDir || (process.env.LIBRARY_DATA_DIR || '/data')).trim().replace(/\/+$/, '');
  const cache = getSettingsCache();
  if (cache.loaded && cache.dataDir === dir) return;
  if (cache.loading && cache.dataDir === dir) return cache.loading;
  cache.dataDir = dir;
  cache.loading = (async () => {
    let concurrency: number | undefined;
    let autoPosterFill: boolean | undefined;
    try {
      const raw = await fsp.readFile(librarySettingsFile(dir), 'utf8');
      const data = JSON.parse(raw) as LibrarySettings;
      const n = Number(data?.concurrency);
      if (Number.isFinite(n) && n >= MIN_LIBRARY_CONCURRENCY) {
        concurrency = clampConcurrency(n);
      }
      if (typeof data?.autoPosterFill === 'boolean') autoPosterFill = data.autoPosterFill;
    } catch {
      // 文件不存在或损坏：沿用环境变量，不阻断入库
    }
    cache.concurrency = concurrency;
    cache.autoPosterFill = autoPosterFill;
    cache.loaded = true;
    cache.loading = null;
  })();
  return cache.loading;
}

/** 当前生效的并发数：运行时设置优先，否则 LIBRARY_CONCURRENCY（默认 1） */
export function getRuntimeConcurrency(): number {
  const cache = getSettingsCache();
  if (cache.loaded && cache.concurrency !== undefined) return cache.concurrency;
  return clampConcurrency(parseIntEnv('LIBRARY_CONCURRENCY', 1, 1));
}

/** 修改并发数：夹到 1-10、原子写盘、同步更新内存镜像；返回写入后的值
 * （写回时先读现有设置文件再合并，避免把 autoPosterFill 等其它字段冲掉） */
export async function setRuntimeConcurrency(value: number): Promise<number> {
  const dir = (process.env.LIBRARY_DATA_DIR || '/data').trim().replace(/\/+$/, '');
  const cache = getSettingsCache();
  const next = clampConcurrency(Number(value));
  const current = await readSettingsFile(dir);
  await writeSettingsFile(dir, { ...current, concurrency: next });
  cache.dataDir = dir;
  cache.concurrency = next;
  cache.loaded = true;
  return next;
}

/**
 * 自动补海报是否开启（LIBRARY_AUTO_POSTER=0 强制关闭；运行时设置优先于环境变量；默认开启）。
 * 关闭时后台调度器只做检测不写文件，手动「补海报」按钮仍可用。
 */
export function isAutoPosterFillEnabled(): boolean {
  const raw = (process.env.LIBRARY_AUTO_POSTER || '').trim().toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false;
  const cache = getSettingsCache();
  if (cache.loaded && cache.autoPosterFill !== undefined) return cache.autoPosterFill;
  return true;
}

/** 修改自动补海报开关（写盘保留其它设置字段、同步内存镜像）；返回写入后的值 */
export async function setAutoPosterFill(enabled: boolean): Promise<boolean> {
  const dir = (process.env.LIBRARY_DATA_DIR || '/data').trim().replace(/\/+$/, '');
  const cache = getSettingsCache();
  const next = Boolean(enabled);
  const current = await readSettingsFile(dir);
  await writeSettingsFile(dir, { ...current, autoPosterFill: next });
  cache.dataDir = dir;
  cache.autoPosterFill = next;
  cache.loaded = true;
  return next;
}

/** 测试用：清掉进程内的设置镜像（模拟重启） */
export function resetLibrarySettingsCache(): void {
  const g = globalThis as unknown as Record<string, SettingsCache | undefined>;
  delete g[SETTINGS_KEY];
}

export function isLibraryEnabled(): boolean {
  return Boolean((process.env.LIBRARY_ROOT || '').trim());
}

/** 默认自动重试退避（秒）：15s → 60s → 5 分钟 */
const DEFAULT_AUTO_RETRY_DELAYS_S = [15, 60, 300];

/** 解析 LIBRARY_AUTO_RETRY_DELAYS（逗号分隔的秒数，如 "15,60,300"） */
function parseAutoRetryDelaysMs(): number[] {
  const raw = (process.env.LIBRARY_AUTO_RETRY_DELAYS || '').trim();
  if (!raw) return DEFAULT_AUTO_RETRY_DELAYS_S.map((s) => s * 1000);
  const secs = raw
    .split(',')
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => Number.isFinite(n) && n >= 0);
  if (!secs.length) return DEFAULT_AUTO_RETRY_DELAYS_S.map((s) => s * 1000);
  return secs.map((s) => s * 1000);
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
    concurrency: getRuntimeConcurrency(),
    minFreeGb: parseIntEnv('LIBRARY_MIN_FREE_GB', 50, 0),
    taskTimeoutMs: parseIntEnv('LIBRARY_TASK_TIMEOUT_MS', 30 * 60 * 1000, 1000),
    segmentTimeoutMs: parseIntEnv('LIBRARY_SEGMENT_TIMEOUT_MS', 20_000, 1000),
    // 自动重试上限 0-10，默认 2（30 集的剧偶发上游抖动不必人工盯着点重试）
    autoRetryMax: Math.min(parseIntEnv('LIBRARY_AUTO_RETRY_MAX', 2, 0), 10),
    autoRetryDelaysMs: parseAutoRetryDelaysMs(),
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
