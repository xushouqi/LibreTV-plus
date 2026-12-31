/**
 * 播放页「自动调用媒体库缓存」的纯逻辑（前后端/客户端共用，不依赖 node 模块）。
 *
 * 规则：某集已入库（任务 completed 且产出 outputPath）即视为该集的缓存。
 * 播放该集时优先走 `/api/library/file?</path>` 直接播放媒体库里的 MP4；
 * 匹配顺序：① 播放地址精确一致（同一采集源入库的任务，最可信）
 *           ② 片名（归一化后）+ 季 + 集一致（换源后仍能命中已入库的那一集）
 */

import { sanitizeName } from './library-naming';

/** 去掉片名末尾的年份后缀（如「三体 (2023)」→「三体」） */
function stripYearSuffix(name: string): string {
  const stripped = name
    .replace(/\s*[\(（\[【](?:19|20)\d{2}[\)）\]】]\s*$/, '')
    .trim();
  return stripped || name;
}

/** 媒体库本地文件读取路由（登录鉴权，支持 Range） */
export const LIBRARY_FILE_ROUTE = '/api/library/file';

/** 把入库任务的相对路径（outputPath）转成浏览器可直接播放的地址 */
export function libraryFileUrl(outputPath: string): string {
  return `${LIBRARY_FILE_ROUTE}?path=${encodeURIComponent(outputPath)}`;
}

/** 媒体库封面读取路由（登录鉴权；本地 poster/folder 图片） */
export const LIBRARY_POSTER_ROUTE = '/api/library/poster';

/** 把媒体库内封面文件的相对路径转成图片地址 */
export function libraryPosterUrl(relPath: string): string {
  return `${LIBRARY_POSTER_ROUTE}?path=${encodeURIComponent(relPath)}`;
}

/** 是否为媒体库本地文件地址 */
export function isLibraryFileUrl(url: string): boolean {
  return typeof url === 'string' && url.startsWith(`${LIBRARY_FILE_ROUTE}?`);
}

/**
 * 从媒体库文件地址里还原相对路径（用于「缓存文件缺失时仍按它匹配」以及 URL 变化检测）。
 * 也支持方案 C 转码地址（/api/library/transcode.m3u8?path=..&exp=..&sig=..），
 * 因为带签名的地址每次签发都不同，跨请求比较只能按 path 比。
 * 非媒体库地址返回 null。
 */
export function parseLibraryFilePath(url: string): string | null {
  if (!url || typeof url !== 'string') return null;
  let query: string | null = null;
  if (isLibraryFileUrl(url)) {
    query = url.slice(LIBRARY_FILE_ROUTE.length + 1);
  } else if (url.startsWith('/api/library/transcode.m3u8?')) {
    query = url.slice('/api/library/transcode.m3u8?'.length);
  } else if (url.startsWith('/api/library/transcode?')) {
    query = url.slice('/api/library/transcode?'.length);
  } else {
    return null;
  }
  const raw = new URLSearchParams(query).get('path');
  return raw && raw.trim() ? raw.trim() : null;
}

/** 直连可播的媒体扩展名（不走 hls.js，直接交给 <video>） */
const DIRECT_MEDIA_EXT_RE = /\.(mp4|m4v|mov|webm)$/i;

/**
 * 是否需要走 hls.js：
 * - 媒体库本地文件（MP4）→ 直连；
 * - 路径以 .mp4/.m4v/.mov/.webm 结尾（忽略查询串与锚点）→ 直连；
 * - 其余（含 m3u8、/api/proxy?url=...m3u8）仍交给 HLS 链路。
 */
export function isDirectMediaUrl(url: string): boolean {
  if (!url) return false;
  if (url.startsWith(LIBRARY_FILE_ROUTE)) return true;
  const clean = url.split('#')[0].split('?')[0];
  return DIRECT_MEDIA_EXT_RE.test(clean);
}

/** 播放页用来做缓存匹配的任务字段（服务端 LibraryTask / 客户端 LibraryTask 均满足） */
export interface LibraryCacheTask {
  id: string;
  kind: 'movie' | 'tv' | 'variety';
  title: string;
  year?: string;
  season: number;
  episode: number;
  url: string;
  status: string;
  outputPath?: string;
}

export interface LibraryCacheQuery {
  /** 当前集在线播放地址（优先按它精确匹配同一源入库的任务） */
  url?: string;
  /** 候选片名（标题参数 / 详情标题），内部做 sanitizeName 归一化 */
  titles?: Array<string | undefined | null>;
  /** 季号（1 起），仅多集剧集/综艺有意义 */
  season?: number;
  /** 集号（1 起）；不传表示单集影片（电影或只有一集的资源） */
  episode?: number;
}

/**
 * 在任务列表里找出「该集对应的已入库缓存任务」：
 * 只认 completed 且带 outputPath 的任务；找不到返回 null。
 */
export function findLibraryCache(
  tasks: LibraryCacheTask[] | undefined | null,
  query: LibraryCacheQuery
): LibraryCacheTask | null {
  const list = Array.isArray(tasks) ? tasks : [];
  const usable = list.filter(
    (t): t is LibraryCacheTask & { outputPath: string } =>
      Boolean(t && t.status === 'completed' && typeof t.outputPath === 'string' && t.outputPath)
  );
  if (usable.length === 0) return null;

  // ① 播放地址精确一致：同一采集源同一集的入库任务，最可信
  const url = (query.url || '').trim();
  if (url) {
    const byUrl = usable.find((t) => (t.url || '').trim() === url);
    if (byUrl) return byUrl;
  }

  // ② 片名 + 季 + 集（换源后按剧集身份命中）；按 titles 顺序优先。
  // 归一化：sanitizeName 去非法字符；同时生成「去掉末尾年份后缀」的变体，
  // 让「三体」与「三体 (2023)」（入库目录名可能带年份）可以互配。
  const names: string[] = [];
  const seenNames = new Set<string>();
  const collectName = (raw: string | undefined | null) => {
    const t = typeof raw === 'string' ? raw.trim() : '';
    if (!t) return;
    const normalized = sanitizeName(t, '');
    if (!normalized) return;
    const variants = [normalized, stripYearSuffix(normalized)];
    for (const v of variants) {
      if (!v || seenNames.has(v)) continue;
      seenNames.add(v);
      names.push(v);
    }
  };
  for (const raw of query.titles || []) collectName(raw);
  if (names.length === 0) return null;
  // 任务标题也做同样的归一化，逐个与 names 比对
  const taskTitles = usable.map((t) => {
    const n = sanitizeName(t.title, '');
    return { t, n, base: stripYearSuffix(n) };
  });

  const episode =
    typeof query.episode === 'number' && Number.isFinite(query.episode)
      ? Math.floor(query.episode)
      : null;
  const season = Math.max(0, Math.floor(Number(query.season) || 1));

  for (const name of names) {
    for (const { t, n, base } of taskTitles) {
      if (n !== name && base !== name) continue;
      if (t.kind === 'movie') {
        // 电影任务（episode=0）可匹配单集影片，以及剧集列表只有 1 集时那一集（第 1 集）
        if (episode === null || episode === 1) return t;
        continue;
      }
      if (episode === null) {
        // 未指定集号：只接受仅入库了第 1 集的剧集任务（单集资源）
        if (t.episode === 1) return t;
        continue;
      }
      if (t.season === season && t.episode === episode) return t;
    }
  }
  return null;
}

export interface LibraryCacheEpisode {
  /** 在线播放地址（剧集列表里该集的源地址） */
  url: string;
  /** 该集在列表中的季号（目前恒为 1） */
  season?: number;
  /** 该集的集号（1 起） */
  episode: number;
}

export interface ResolvedLibraryEpisodes {
  /** 每集对应的已入库缓存地址（数组下标与输入一一对应） */
  urls: Array<string | null>;
  /** 命中的集数 */
  hitCount: number;
}

/**
 * 为一批剧集解析各自的媒体库缓存地址（播放页切集/连播时自动命中）。
 * 只输出「已入库且本地存在」的地址，命中不了的位置为 null（回退源站）。
 */
export function resolveLibraryCacheForEpisodes(
  tasks: LibraryCacheTask[] | undefined | null,
  episodes: LibraryCacheEpisode[],
  titles?: Array<string | undefined | null>
): ResolvedLibraryEpisodes {
  const list = Array.isArray(episodes) ? episodes : [];
  const urls: Array<string | null> = [];
  let hitCount = 0;
  for (const ep of list) {
    const hit = findLibraryCache(tasks, {
      url: ep?.url,
      titles,
      season: ep?.season ?? 1,
      episode: ep?.episode,
    });
    if (hit && hit.outputPath) {
      urls.push(libraryFileUrl(hit.outputPath));
      hitCount++;
    } else {
      urls.push(null);
    }
  }
  return { urls, hitCount };
}
