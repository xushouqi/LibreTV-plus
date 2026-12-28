/**
 * 媒体库浏览（GET /api/library/browse）的数据归并纯逻辑（无 Next 依赖，便于单测）：
 * 目录扫描索引是「目录实况」，入库任务记录带「原始元数据（简介/演员/封面）与集标题」。
 * 这里把两边按 outputPath 对齐，归并成前端展示用的 LibraryBrowseItem 列表：
 *   - 电影：每个 mp4 一条（同片多版本/合集深层目录各算一条）；
 *   - 剧集/综艺：按「类型 + 剧名目录」聚合，每集一条 episode（集号可缺号）。
 */

import { baseNameOfShowDir, type LibraryIndexEntry } from './library-index';
import { isLibraryPosterFileName, isStemPosterFileName } from './library-file';
import { libraryFileUrl, libraryPosterUrl } from './library-match';
import { parseMovieFileName, resolveMovieFolder } from './library-movie-title';
import { sanitizeName } from './library-naming';
import type { ParsedNfo } from './library-nfo-read';
import type {
  LibraryBrowseEpisode,
  LibraryBrowseItem,
  LibraryBrowseResponse,
  LibraryKind,
  LibrarySourceMeta,
  LibraryTask,
} from './library-types';

export interface LibraryBrowseBuildInput {
  tasks: LibraryTask[];
  entries: LibraryIndexEntry[];
  /** 各目录发现的封面文件（目录相对路径 → 封面相对路径） */
  posters: Array<{ dir: string; relPath: string }>;
  /**
   * 解析相对 LIBRARY_ROOT 的路径为绝对路径；非法/越界返回 null。
   * 由路由层传入（真实实现用 resolveInsideRoot）。
   */
  resolveAbs: (relPath: string) => string | null;
  /** 读取一份 NFO 并解析；测试可注入替身 */
  readNfo: (absPath: string) => Promise<ParsedNfo | null>;
  /** 当前时间（毫秒） */
  now?: number;
}

const POSTER_EXT_PRIORITY = [
  'poster.jpg',
  'poster.jpeg',
  'poster.png',
  'poster.webp',
  'folder.jpg',
  'folder.jpeg',
  'folder.png',
  'folder.webp',
];

function normPathKey(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
}

function dirOf(relPath: string): string {
  const i = relPath.lastIndexOf('/');
  return i >= 0 ? relPath.slice(0, i) : '';
}

function fileBaseName(pathOrName: string): string {
  const name = pathOrName.split('/').pop() || pathOrName;
  return name.replace(/\.[a-z0-9]+$/i, '');
}

/** 电影文件名清洗：去扩展名、点/下划线换空格、去掉括号组与常见压制尾巴 */
export function cleanMovieFileName(fileName: string): string {
  const base = fileBaseName(fileName);
  let s = base
    .split('.').join(' ')
    .split('_').join(' ')
    .replace(/[\[【(（][^\]】)）]*[\]】)）]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) s = base.trim();
  return s;
}

/** 从目录名/标题里拆出片名与年份（如「两京十五日 (2026)」→ { base: '两京十五日', year: '2026' }） */
export function splitTitleYear(raw: string): { base: string; year?: string } {
  const text = (raw || '').trim();
  const m = /^(.*?)\s*[\(（\[【]((?:19|20)\d{2})[\)）\]】]\s*$/.exec(text);
  if (m && m[1]?.trim()) return { base: sanitizeName(m[1], m[1]), year: m[2] };
  return { base: sanitizeName(text, text), year: undefined };
}

function splitList(value: string | undefined): string[] {
  if (!value) return [];
  return Array.from(
    new Set(
      value
        .split(/[,，、/|]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    )
  );
}

function metaActors(meta: LibrarySourceMeta | undefined): string[] {
  return splitList(meta?.actor).filter((s) => s.length <= 40).slice(0, 30);
}

function metaGenres(meta: LibrarySourceMeta | undefined): string[] {
  return splitList(meta?.typeName).slice(0, 10);
}

function pickPosterUrl(localRelPath: string | undefined, metaCover: string | undefined): string | undefined {
  if (localRelPath) return libraryPosterUrl(localRelPath);
  const cover = (metaCover || '').trim();
  if (/^https?:\/\//i.test(cover)) return cover;
  return undefined;
}

/** 每个目录取一张封面（同目录多张按文件名优先级） */
function buildPosterDirMap(posters: Array<{ dir: string; relPath: string }>): Map<string, string> {
  const map = new Map<string, string>();
  const rank = (relPath: string) => {
    const lower = (relPath.split('/').pop() || '').toLowerCase();
    const i = POSTER_EXT_PRIORITY.indexOf(lower);
    return i >= 0 ? i : 99;
  };
  for (const p of posters) {
    const key = normPathKey(p.dir);
    const prev = map.get(key);
    if (!prev || rank(p.relPath) < rank(prev)) map.set(key, p.relPath);
  }
  return map;
}

function normalizeTitle(v: string): string {
  return sanitizeName(v, '').toLowerCase();
}

export interface LibraryBrowseResult {
  items: LibraryBrowseItem[];
  /** 统计信息（日志/调试用） */
  stats: { movies: number; shows: number; episodes: number };
}

/**
 * 归并媒体库浏览数据。
 */
export async function buildLibraryBrowse(input: LibraryBrowseBuildInput): Promise<LibraryBrowseResult> {
  const { tasks, entries, posters, resolveAbs, readNfo } = input;
  const now = input.now ?? Date.now();
  const posterDirMap = buildPosterDirMap(posters);

  // —— 1. 已完成的入库任务（按 outputPath 建索引） ——
  const completedByPath = new Map<string, LibraryTask>();
  for (const t of tasks) {
    if (t.status !== 'completed' || !t.outputPath) continue;
    const key = normPathKey(t.outputPath);
    if (!completedByPath.has(key)) completedByPath.set(key, t);
  }

  // 目录扫描漏掉、但任务记录里有的文件补进来（例如手动整理的文件在 TTL 内刚出现）
  const indexKeys = new Set(entries.map((e) => normPathKey(e.outputPath)));
  const allEntries: LibraryIndexEntry[] = [...entries];
  for (const t of tasks) {
    if (t.status !== 'completed' || !t.outputPath) continue;
    if (indexKeys.has(normPathKey(t.outputPath))) continue;
    const outPath = t.outputPath;
    let size = 0;
    let mtimeMs = t.finishedAt || t.updatedAt || 0;
    const abs = resolveAbs(outPath);
    if (abs) {
      try {
        const fsp = await import('node:fs/promises');
        const stat = await fsp.stat(abs);
        if (stat.isFile()) {
          size = stat.size;
          mtimeMs = stat.mtimeMs;
        }
      } catch {
        /* 文件已不在磁盘上：保留记录（点击播放时再报错），大小按 0 */
      }
    }
    const segments = outPath.split('/');
    allEntries.push({
      kind: t.kind,
      showName: t.kind === 'movie' ? (segments.length > 2 ? segments[1] : '') : (segments[1] || t.title),
      baseName: sanitizeName(t.title, t.title),
      season: t.kind === 'movie' ? 0 : t.season,
      episode: t.kind === 'movie' ? 0 : t.episode,
      outputPath: outPath,
      size,
      mtimeMs: mtimeMs || now,
    });
  }

  const movieItems: LibraryBrowseItem[] = [];
  // 每个电影目录下的影片数：合集目录（>1）不套用目录级封面兜底，避免所有影片同图
  const movieDirCount = new Map<string, number>();
  for (const e of allEntries) {
    if (e.kind !== 'movie') continue;
    const key = normPathKey(dirOf(e.outputPath));
    movieDirCount.set(key, (movieDirCount.get(key) || 0) + 1);
  }
  interface EpisodicGroup {
    id: string;
    kind: LibraryKind;
    showName: string;
    dir: string;
  }
  const episodic = new Map<string, LibraryBrowseItem & EpisodicGroup>();

  for (const e of allEntries) {
    const task = completedByPath.get(normPathKey(e.outputPath));
    const taskMeta = task?.meta;

    if (e.kind === 'movie') {
      const relDir = dirOf(e.outputPath); // movies/<...>（顶层散文件为空串）
      const innerDir = relDir.replace(/^movies\/?/i, ''); // 相对 movies 的目录
      const plan = resolveMovieFolder(innerDir);
      const topDir = innerDir.split('/')[0] || '';
      // 文件名是电影片名的最可靠来源（合集目录里的顶层目录是集合名，不能当片名）
      const fromFile = parseMovieFileName(e.outputPath.split('/').pop() || e.outputPath);
      // 顶层单片目录（movies/盗梦空间 (2010)/），目录名可作片名回退
      const fromDir = !plan.collection && topDir ? splitTitleYear(topDir) : null;
      // NFO：影片目录下的 movie.nfo，其次与视频同名的 .nfo（合集场景优先用同名 nfo）
      const nfoCandidates = plan.collection
        ? [e.outputPath.replace(/\.mp4$/i, '.nfo'), relDir ? `${relDir}/movie.nfo` : '']
        : [relDir ? `${relDir}/movie.nfo` : '', e.outputPath.replace(/\.mp4$/i, '.nfo')];
      let nfo: ParsedNfo | null = null;
      for (const rel of nfoCandidates.filter(Boolean)) {
        const abs = resolveAbs(rel);
        if (!abs) continue;
        nfo = await readNfo(abs);
        if (nfo) break;
      }

      const rawFileTitle = cleanMovieFileName(e.outputPath);
      // 标题优先级：任务记录（用户入库时确认过的片名）→ 文件名解析 → 目录名 → NFO → 原文件名
      // 合集场景下目录名是集合名，直接跳过不用
      const title =
        task?.title?.trim() ||
        (!plan.collection ? nfo?.title : undefined) ||
        fromFile.title ||
        fromDir?.base ||
        nfo?.title ||
        rawFileTitle ||
        fileBaseName(e.outputPath);
      const year =
        task?.year ||
        fromFile.year ||
        (!plan.collection ? nfo?.year : undefined) ||
        fromDir?.year ||
        nfo?.year ||
        /(?:19|20)\d{2}/.exec(rawFileTitle)?.[0] ||
        undefined;
      // 电影封面只认索引扫描为这部电影定位到的封面（目录级 poster/folder 或它自己的
      // <视频基名>-poster.jpg）。合集目录里多部电影共享的目录级封面不会套到每部电影上
      //（索引扫描只在「单片目录」时把目录封面下传）；这种目录里各片用自己的同名封面。
      const posterBaseName = (e.posterPath || '').split('/').pop() || '';
      const sharedDir = (movieDirCount.get(normPathKey(relDir)) || 0) > 1;
      const localPoster =
        e.posterPath && (isLibraryPosterFileName(posterBaseName) || isStemPosterFileName(posterBaseName))
          ? e.posterPath
          : !sharedDir
            ? posterDirMap.get(normPathKey(relDir))
            : undefined;
      const desc = taskMeta?.desc || nfo?.plot || undefined;
      const metaActorList = metaActors(taskMeta);
      const metaGenreList = metaGenres(taskMeta);
      movieItems.push({
        id: `movie:${e.outputPath}`,
        kind: 'movie',
        title: sanitizeName(title, rawFileTitle || '未命名'),
        year,
        folder: innerDir || undefined,
        desc,
        actors: metaActorList.length > 0 ? metaActorList : (nfo?.actors ?? []),
        director: taskMeta?.director || nfo?.director || undefined,
        genres: metaGenreList.length > 0 ? metaGenreList : (nfo?.genres ?? []),
        area: taskMeta?.area || nfo?.country || undefined,
        posterUrl: pickPosterUrl(localPoster, taskMeta?.cover),
        updatedAt: Math.round(task?.finishedAt || task?.updatedAt || e.mtimeMs || 0) || undefined,
        size: e.size,
        episodes: [
          {
            episode: 1,
            season: 0,
            url: libraryFileUrl(e.outputPath),
            outputPath: e.outputPath,
            title: task?.episodeTitle || undefined,
            size: e.size,
            durationSeconds: task?.durationSeconds,
          },
        ],
      });
      continue;
    }

    // —— 剧集 / 综艺：按「类型 + 剧名目录」聚合 ——
    const showName = e.showName || '';
    const groupKey = `${e.kind}|${showName}`;
    let group = episodic.get(groupKey);
    if (!group) {
      const dir = `${e.kind}/${showName}`;
      const parsed = splitTitleYear(showName);
      // 该剧的任务记录（任务 title 可能带/不带年份，用归一化片名比对）
      const showTasks = tasks
        .filter((t) => t.kind === e.kind)
        .filter((t) => {
          const nt = normalizeTitle(t.title);
          return nt === normalizeTitle(showName) || nt === normalizeTitle(parsed.base) || normalizeTitle(baseNameOfShowDir(t.title)) === normalizeTitle(parsed.base);
        });
      const firstWithCover = showTasks.find((t) => t.meta?.cover);
      const metaShow: LibrarySourceMeta = {
        ...(showTasks[0]?.meta || {}),
        ...(firstWithCover?.meta || {}),
      };
      // tvshow.nfo（剧目录下）
      let tvNfo: ParsedNfo | null = null;
      const tvNfoAbs = resolveAbs(`${dir}/tvshow.nfo`);
      if (tvNfoAbs) tvNfo = await readNfo(tvNfoAbs);
      const localPoster = posterDirMap.get(normPathKey(dir));
      const metaActorList = metaActors(metaShow);
      const metaGenreList = metaGenres(metaShow);
      group = {
        id: `${e.kind}:${showName}`,
        kind: e.kind,
        showName,
        dir,
        title: sanitizeName(
          parsed.base || (showTasks[0]?.title ? showTasks[0].title.replace(/\s*\((?:19|20)\d{2}\)\s*$/, '') : '') || tvNfo?.title || tvNfo?.showTitle || showName,
          showName || '未命名'
        ),
        year: showTasks[0]?.year || tvNfo?.year || parsed.year || undefined,
        desc: metaShow.desc || tvNfo?.plot || undefined,
        actors: metaActorList.length > 0 ? metaActorList : (tvNfo?.actors ?? []),
        director: metaShow.director || tvNfo?.director || undefined,
        genres: metaGenreList.length > 0 ? metaGenreList : (tvNfo?.genres ?? []),
        area: metaShow.area || tvNfo?.country || undefined,
        posterUrl: pickPosterUrl(localPoster, metaShow.cover),
        updatedAt: undefined,
        size: 0,
        episodes: [],
      };
      episodic.set(groupKey, group);
    }

    const episode: LibraryBrowseEpisode = {
      episode: e.episode || 1,
      season: e.season || 1,
      url: libraryFileUrl(e.outputPath),
      outputPath: e.outputPath,
      title: task?.episodeTitle || undefined,
      size: e.size,
      durationSeconds: task?.durationSeconds,
    };
    const sameEpisode = group.episodes.some(
      (x) => x.season === episode.season && x.episode === episode.episode
    );
    if (!sameEpisode) group.episodes.push(episode);
    group.size += e.size;
    const updated = Math.round(task?.finishedAt || task?.updatedAt || e.mtimeMs || 0);
    if (updated > (group.updatedAt || 0)) group.updatedAt = updated || undefined;
  }

  const showItems: LibraryBrowseItem[] = [];
  for (const g of episodic.values()) {
    g.episodes.sort((a, b) => a.season - b.season || a.episode - b.episode);
    const { dir: _dir, ...rest } = g;
    void _dir;
    showItems.push(rest);
  }

  const all = [...movieItems, ...showItems];
  all.sort((a, b) => {
    const ta = a.updatedAt || 0;
    const tb = b.updatedAt || 0;
    if (tb !== ta) return tb - ta;
    return a.title.localeCompare(b.title, 'zh-Hans-CN');
  });

  return {
    items: all,
    stats: {
      movies: movieItems.length,
      shows: showItems.length,
      episodes: showItems.reduce((n, it) => n + it.episodes.length, 0),
    },
  };
}

/** 未启用的空响应 */
export function emptyBrowseResponse(now = Date.now()): LibraryBrowseResponse {
  return { enabled: false, items: [], scannedAt: now };
}
