import fsp from 'node:fs/promises';
import path from 'node:path';
import { getLibraryConfig, isLibraryEnabled } from './library-config';
import type { LibraryKind } from './library-types';

/**
 * 媒体库文件索引：扫描 LIBRARY_ROOT 下 movies/tv/variety，列出可直接播放的 mp4。
 *
 * 为什么需要它：入库任务记录只保留最近 200 条，记录被清理/任务历史被截断后文件仍在媒体库；
 * 另外用户也可能手动把文件放进媒体库。播放页需要按「片名 + 季 + 集」自动命中这些文件，
 * 因此单独提供一份目录扫描索引（短 TTL 进程内缓存）。
 *
 * 目录结构（与 library-naming.ts 的入库命名一致）：
 *   movies/<片名 (年份)>/<片名 (年份)>.mp4
 *   tv/<剧名 (年份)>/Season NN/<剧名 (年份)> - SxxExx.mp4
 *   variety/<节目名 (年份)>/Season NN/<节目名 (年份)> - SxxExx.mp4
 *
 * 人工整理的旧目录也要能用：剧集/综艺目录下允许任意层子目录（如 `tv/安娜/8集版/`），
 * 只要 mp4 文件名里带 SxxExx 就能识别季集（没有 Season NN 时季号取文件名里的）。
 */

export interface LibraryIndexEntry {
  kind: LibraryKind;
  /** 目录名（展示名，可能带年份后缀，如「三体 (2023)」） */
  showName: string;
  /** 去掉年份后缀的归一化片名（用于与播放页标题匹配） */
  baseName: string;
  /** 季号（电影为 0） */
  season: number;
  /** 集号（电影为 0） */
  episode: number;
  /** 相对 LIBRARY_ROOT 的文件路径 */
  outputPath: string;
  size: number;
}

interface IndexCache {
  /** 索引所属的媒体库根目录：根目录变化时必须重建（测试与多实例共用进程时尤为重要） */
  root: string;
  entries: LibraryIndexEntry[];
  builtAt: number;
  building: Promise<LibraryIndexEntry[]> | null;
}

const GLOBAL_KEY = '__libretv_library_index__';
const TTL_MS = 15_000;
const EPISODE_RE = /S(\d{1,3})E(\d{1,4})/i;

function getCache(): IndexCache {
  const g = globalThis as unknown as Record<string, IndexCache | undefined>;
  if (!g[GLOBAL_KEY]) g[GLOBAL_KEY] = { root: '', entries: [], builtAt: 0, building: null };
  return g[GLOBAL_KEY]!;
}

/** 入库任务完成后调用：下一次索引查询重新扫描目录 */
export function invalidateLibraryIndex(): void {
  const cache = getCache();
  cache.builtAt = 0;
  cache.root = '';
}

/** 去掉目录名末尾的年份后缀（如「三体 (2023)」→「三体」） */
export function baseNameOfShowDir(showName: string): string {
  const stripped = showName.replace(/\s*\((?:19|20)\d{2}\)\s*$/, '').trim();
  return stripped || showName;
}

async function readDirSafe(dir: string) {
  try {
    return await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function scanLibrary(root: string): Promise<LibraryIndexEntry[]> {
  const entries: LibraryIndexEntry[] = [];
  if (!root) return entries;

  // —— 电影：movies/<片名 (年份)>/<文件>.mp4 ——
  for (const show of await readDirSafe(path.join(root, 'movies'))) {
    if (!show.isDirectory() || show.name.startsWith('.')) continue;
    const showDir = path.join(root, 'movies', show.name);
    for (const file of await readDirSafe(showDir)) {
      if (!file.isFile() || file.name.startsWith('.') || !/\.mp4$/i.test(file.name)) continue;
      const stat = await fsp.stat(path.join(showDir, file.name)).catch(() => null);
      if (!stat?.isFile()) continue;
      entries.push({
        kind: 'movie',
        showName: show.name,
        baseName: baseNameOfShowDir(show.name),
        season: 0,
        episode: 0,
        outputPath: `movies/${show.name}/${file.name}`,
        size: stat.size,
      });
    }
  }

  // —— 剧集 / 综艺：tv|variety/<片名 (年份)>/[任意子目录/]文件 SxxExx.mp4 ——
  for (const kind of ['tv', 'variety'] as const) {
    for (const show of await readDirSafe(path.join(root, kind))) {
      if (!show.isDirectory() || show.name.startsWith('.')) continue;
      const showDir = path.join(root, kind, show.name);
      // 递归收集该剧下的 mp4（限 4 层，避免深目录拖慢扫描）
      const files: Array<{ relDir: string; name: string; abs: string }> = [];
      const walk = async (dir: string, relDir: string, depth: number): Promise<void> => {
        for (const item of await readDirSafe(dir)) {
          if (item.name.startsWith('.')) continue;
          const abs = path.join(dir, item.name);
          if (item.isDirectory()) {
            if (depth < 4) await walk(abs, relDir ? `${relDir}/${item.name}` : item.name, depth + 1);
          } else if (item.isFile() && /\.mp4$/i.test(item.name)) {
            files.push({ relDir, name: item.name, abs });
          }
        }
      };
      await walk(showDir, '', 0);
      for (const f of files) {
        const epMatch = EPISODE_RE.exec(f.name);
        if (!epMatch) continue;
        const stat = await fsp.stat(f.abs).catch(() => null);
        if (!stat?.isFile()) continue;
        // 季号优先取文件名（S01E01），其次取子目录名里的 Season NN
        const seasonFromDir = f.relDir
          .split('/')
          .map((seg) => /^Season\s*(\d{1,3})$/i.exec(seg))
          .find(Boolean);
        entries.push({
          kind,
          showName: show.name,
          baseName: baseNameOfShowDir(show.name),
          season: Number(epMatch[1]) || (seasonFromDir ? Number(seasonFromDir[1]) : 1) || 1,
          episode: Number(epMatch[2]) || 0,
          outputPath: `${kind}/${show.name}/${f.relDir ? `${f.relDir}/` : ''}${f.name}`,
          size: stat.size,
        });
      }
    }
  }

  return entries;
}

/** 读取媒体库文件索引（15s 进程内缓存；强制刷新传 force） */
export async function getLibraryIndex(opts?: { force?: boolean }): Promise<LibraryIndexEntry[]> {
  if (!isLibraryEnabled()) return [];
  const cache = getCache();
  const now = Date.now();
  const root = getLibraryConfig().root;
  const fresh = cache.builtAt > 0 && cache.root === root && now - cache.builtAt < TTL_MS;
  if (!opts?.force && fresh) {
    return cache.entries;
  }
  if (cache.building && cache.root === root) return cache.building;
  cache.root = root;
  cache.building = scanLibrary(root)
    .then((list) => {
      cache.entries = list;
      cache.builtAt = Date.now();
      return list;
    })
    .catch(() => {
      // 扫描失败返回上一次结果（不刷新 builtAt，下次会重试）
      return cache.entries;
    })
    .finally(() => {
      cache.building = null;
    });
  return cache.building;
}
