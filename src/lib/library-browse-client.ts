/**
 * 媒体库浏览页（/library）的纯逻辑（前后端共用，不依赖 node 模块，便于单测）：
 *   - 条目筛选（类型 / 关键词）；
 *   - 集号展示（集号区间摘要、按季分组）；
 *   - 构造库内播放的 /watch 地址。
 *
 * 类型定义与 protocol 放在 library-client.ts（客户端共享），这里只做纯函数。
 */

import type {
  LibraryBrowseEpisode,
  LibraryBrowseItem,
  LibraryBrowseResponse,
  LibraryKind,
  LibrarySubscription,
} from './library-client';
import { sanitizeName } from './library-naming';
import { parseLibraryPlaybackPath } from './library-transcode';

/** 媒体库页筛选标签：全部 / 电影 / 剧集 / 综艺 / 订阅（订阅中的剧集单独成栏） */
export type LibraryBrowseFilterKind = 'all' | LibraryKind | 'subscribed';

/** 媒体库播放在 /watch 里使用的伪源 key */
export const LIBRARY_PLAYBACK_SOURCE_KEY = 'library';

/** 库内播放的占位源地址（只用于让 /watch 的 resolveSource 认出「媒体库」而不报源不存在） */
export const LIBRARY_PLAYBACK_PLACEHOLDER_URL = 'https://library.local';

/** 条目可被搜索的文本（标题 + 年份 + 演员 + 简介） */
function searchTextOf(item: LibraryBrowseItem): string {
  return [item.title, item.year, item.folder, item.genres.join(' '), item.actors.join(' '), item.desc]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

/** 空集合常量（筛选「订阅」但未拿到订阅数据时使用，避免每次新建） */
const NO_SUBSCRIBED_IDS: ReadonlySet<string> = new Set<string>();

/**
 * 订阅片名归一化：去路径非法字符、去末尾年份后缀（「三体 (2023)」→「三体」）、统一小写。
 * 与 library-subscriptions 的 normalizeShowTitle、library-index 的 baseNameOfShowDir 同规则，
 * 保证订阅片名与媒体库条目的 title / showName 能对上。
 */
export function normalizeSubscriptionTitle(raw: string | undefined): string {
  const cleaned = sanitizeName(raw || '', '');
  if (!cleaned) return '';
  const base = cleaned.replace(/\s*\((?:19|20)\d{2}\)\s*$/, '').trim();
  return (base || cleaned).toLowerCase();
}

/**
 * 找出被订阅的媒体库条目 id 集合。
 *
 * 匹配规则：电影不参与（订阅只针对剧集/综艺）；用条目的 title 与 showName（剧目录名）
 * 各自归一化后与订阅片名比对，任一命中即视为「订阅中」。
 * 未入库的新集不算条目 —— 本集合只用于把「已订阅且已在库」的条目单独成栏。
 */
export function collectSubscribedItemIds(
  items: LibraryBrowseItem[],
  subscriptions: Array<Pick<LibrarySubscription, 'title'>> | null | undefined
): Set<string> {
  const keys = new Set<string>();
  for (const sub of subscriptions || []) {
    const key = normalizeSubscriptionTitle(sub?.title);
    if (key) keys.add(key);
  }
  const ids = new Set<string>();
  if (keys.size === 0) return ids;
  for (const item of items || []) {
    if (!item || item.kind === 'movie') continue;
    const byTitle = normalizeSubscriptionTitle(item.title);
    const byShowName = normalizeSubscriptionTitle(item.showName);
    if ((byTitle && keys.has(byTitle)) || (byShowName && keys.has(byShowName))) ids.add(item.id);
  }
  return ids;
}

/** 按类型与关键词筛选媒体库条目；kind='subscribed' 时只保留在库的订阅剧集 */
export function filterLibraryBrowseItems(
  items: LibraryBrowseItem[],
  kind: LibraryBrowseFilterKind,
  query: string,
  subscribedIds: ReadonlySet<string> = NO_SUBSCRIBED_IDS
): LibraryBrowseItem[] {
  const q = query.trim().toLowerCase();
  return (items || []).filter((item) => {
    if (kind === 'subscribed') {
      if (!subscribedIds.has(item.id)) return false;
    } else if (kind !== 'all' && item.kind !== kind) {
      return false;
    }
    if (!q) return true;
    return searchTextOf(item).includes(q);
  });
}

/** 统计各类型条目数（筛选标签上的数字）；subscribed 只统计在库的订阅剧集 */
export function countLibraryBrowseByKind(
  items: LibraryBrowseItem[],
  subscribedIds: ReadonlySet<string> = NO_SUBSCRIBED_IDS
): Record<LibraryBrowseFilterKind, number> {
  const counts: Record<LibraryBrowseFilterKind, number> = { all: 0, movie: 0, tv: 0, variety: 0, subscribed: 0 };
  for (const item of items || []) {
    counts.all++;
    if (item.kind === 'movie' || item.kind === 'tv' || item.kind === 'variety') counts[item.kind]++;
    if (subscribedIds.has(item.id)) counts.subscribed++;
  }
  return counts;
}

/**
 * 集号区间摘要：连续段合并（如 [1,2,3,5,6,9] → 「1-3, 5-6, 9」）。
 * 只用于列表卡片上的一行摘要，太长时调用方自行截断。
 */
export function describeEpisodeNumbers(numbers: number[]): string {
  const sorted = Array.from(new Set((numbers || []).filter((n) => Number.isFinite(n) && n > 0))).sort(
    (a, b) => a - b
  );
  if (sorted.length === 0) return '';
  const parts: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i <= sorted.length; i++) {
    const cur = sorted[i];
    if (cur === prev + 1) {
      prev = cur;
      continue;
    }
    parts.push(start === prev ? String(start) : `${start}-${prev}`);
    start = cur;
    prev = cur;
  }
  return parts.join(', ');
}

/** 集号按钮标签：有单集标题只显示集号（详情/悬停展示标题） */
export function episodeButtonLabel(episode: { episode: number; title?: string }): string {
  return String(episode.episode);
}

/** 分季分组结果：一季一组，episodes 内保留该季在原始列表中的全局下标（index） */
export interface LibrarySeasonGroup {
  /** 分组键（season 数字） */
  key: number;
  /** 季标题：优先季子目录原名（Season1 / 老友记第1季 / SE01…），缺失时回退「第 N 季」 */
  title: string;
  /** 该季各集（index 为在原始 episodes 数组里的下标，用于播放/缓存/删除） */
  episodes: Array<{ ep: LibraryBrowseEpisode; index: number }>;
}

/**
 * 剧集按季分组（20270101）：按 season 升序分组，每组标题优先用季子目录原名（seasonDir），
 * 缺失时用「第 N 季」；组内保持传入顺序（调用方已按集号排序）。
 * - 电影（season=0 或只有一集且无季目录）整条仍返回一组，调用方判断单季时可不渲染标题；
 * - 倒序排列由调用方对 groups 与组内 episodes 再反转（全局下标不变）。
 */
export function groupLibraryEpisodesBySeason(
  episodes: Array<LibraryBrowseEpisode | undefined | null> | null | undefined
): LibrarySeasonGroup[] {
  const list = Array.isArray(episodes) ? episodes : [];
  const bySeason = new Map<number, LibrarySeasonGroup>();
  list.forEach((ep, index) => {
    if (!ep) return;
    const season = Number.isFinite(ep.season) ? ep.season : 1;
    let grp = bySeason.get(season);
    if (!grp) {
      grp = { key: season, title: '', episodes: [] };
      bySeason.set(season, grp);
    }
    grp.episodes.push({ ep, index });
    const dir = (ep.seasonDir || '').trim();
    // 同一季多个季目录名时取最短的（信息量最少的短名，如「生活大爆炸第01季」）
    if (dir && (!grp.title || dir.length < grp.title.length)) grp.title = dir;
  });
  const groups = Array.from(bySeason.values()).sort((a, b) => a.key - b.key);
  for (const g of groups) {
    if (!g.title) g.title = g.key > 0 ? `第 ${g.key} 季` : '';
  }
  return groups;
}

/** 是否值得显示分季标题：仅多季时显示；单季仍平铺（与旧界面一致） */
export function shouldShowSeasonGroups(groups: LibrarySeasonGroup[]): boolean {
  return groups.length > 1;
}

/** 将秒数格式化为「1小时23分」/「23分」/「45秒」；未知返回 undefined */
export function formatEpisodeDuration(seconds: number | undefined): string | undefined {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return undefined;
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (h > 0) return m > 0 ? `${h}小时${m}分` : `${h}小时`;
  if (m > 0) return `${m}分钟`;
  return `${total}秒`;
}

/** 字节数格式化（1.2 GB / 345 MB / 12 KB） */
export function formatLibrarySize(bytes: number | undefined): string | undefined {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return undefined;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const fixed = v >= 100 || i === 0 ? Math.round(v).toString() : v.toFixed(1);
  return `${fixed} ${units[i]}`;
}

/** 排序选项 */
export type LibraryBrowseSort = 'updated' | 'title';

export function sortLibraryBrowseItems(items: LibraryBrowseItem[], sort: LibraryBrowseSort): LibraryBrowseItem[] {
  const list = [...(items || [])];
  if (sort === 'title') {
    list.sort((a, b) => a.title.localeCompare(b.title, 'zh-Hans-CN'));
  } else {
    list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || a.title.localeCompare(b.title, 'zh-Hans-CN'));
  }
  return list;
}

/** 浏览器端判断海报地址是否为本地媒体库封面路由（需原生 img，不走图片代理） */
export function isLibraryLocalPosterUrl(url: string | undefined): boolean {
  return (
    typeof url === 'string' &&
    (url.startsWith('/api/library/poster?') || url.startsWith('/api/library/douban/cover?'))
  );
}

export interface LibraryWatchParams {
  kind: LibraryKind;
  /** 展示标题（不带年份） */
  title: string;
  /** 季号（电影为 0） */
  season?: number;
  /** 当前集号（1 起） */
  episode: number;
  /** 当前集可播放地址（/api/library/file?path=... 或转码 /api/library/transcode.m3u8?path=...） */
  url: string;
  /** 第几集切换用（前端集号下标，0 起，可选） */
  index?: number;
}

/**
 * 构造「媒体库内播放」的 /watch 地址：
 * /watch?source=library&id=<url>&index=<i>&title=<标题>&url=<文件地址>&sourceUrl=...
 * - 用 source=library 触发 watch 的媒体库播放特判（不查详情、不查缓存替换、不显示下载/入库/换源）；
 * - id 传当前文件地址的哈希（无实际上游 ID），用 url 参数携带真实文件地址；
 * - 标题与集号由 watch 以「《标题》 第N集」展示（多集时）。
 */
export function buildLibraryWatchUrl(params: LibraryWatchParams): string {
  const sp = new URLSearchParams();
  sp.set('source', LIBRARY_PLAYBACK_SOURCE_KEY);
  sp.set('id', params.url);
  if (typeof params.index === 'number') sp.set('index', String(params.index));
  sp.set('title', params.title);
  sp.set('url', params.url);
  sp.set('sourceUrl', LIBRARY_PLAYBACK_PLACEHOLDER_URL);
  sp.set('detail', LIBRARY_PLAYBACK_PLACEHOLDER_URL);
  if (params.kind !== 'movie') {
    // 集号：多集条目里用于展示「第 N 集」；watch 里 library 模式用它做当前集标题
    sp.set('ep', String(params.episode));
  }
  return `/watch?${sp.toString()}`;
}

/**
 * 两个媒体库播放地址是否指向同一个文件。
 * 方案 C 转码地址带 exp/sig（每次签发都不同），不能直接比字符串 ——
 * 属于媒体库地址（直连 file 或转码 transcode.m3u8 / transcode）时按 path 比；否则退回全等。
 */
export function isSameLibraryPlaybackUrl(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const pa = parseLibraryPlaybackPath(a);
  const pb = parseLibraryPlaybackPath(b);
  return Boolean(pa && pb && pa === pb);
}

/**
 * 库内播放：在 browse 列表里按当前文件地址找到所属条目（找不到返回 null）。
 * 库内播放的 URL 不携带条目 id，只能靠「当前集的文件地址」反查所属剧集。
 */
export function findLibraryBrowseItemByEpisodeUrl<T extends { episodes: Array<{ url: string }> }>(
  items: T[],
  url: string | undefined
): T | null {
  if (!url) return null;
  return (items || []).find((it) => it.episodes.some((ep) => isSameLibraryPlaybackUrl(ep.url, url))) ?? null;
}

/**
 * 库内播放：确定当前集下标。
 * - 有合法的 index 参数时以它为准（/library 跳转与播放页换集都会同步写 index）；
 * - 缺 index 参数或越界时，按当前文件地址在该条目里定位；
 * - 都找不到时夹到有效范围。
 */
export function resolveLibraryEpisodeIndex(
  episodes: Array<{ url: string }>,
  params: { url?: string; index?: number; hasIndex?: boolean }
): number {
  const list = episodes || [];
  if (list.length === 0) return 0;
  const max = list.length - 1;
  const clamp = (n: number) => Math.min(Math.max(Math.trunc(n), 0), max);
  if (params.hasIndex && typeof params.index === 'number' && Number.isFinite(params.index)) {
    return clamp(params.index);
  }
  if (params.url) {
    const hit = list.findIndex((ep) => isSameLibraryPlaybackUrl(ep.url, params.url));
    if (hit >= 0) return hit;
  }
  if (typeof params.index === 'number' && Number.isFinite(params.index)) {
    return clamp(params.index);
  }
  return 0;
}

/** 库内播放页展示标题：剧集/综艺多集时拼「第N集」 */
export function libraryPlaybackTitle(
  title: string,
  kind: LibraryKind | undefined,
  episode: number | undefined
): string {
  if (!kind || kind === 'movie' || !episode || episode <= 1) return title;
  return `${title} 第${episode}集`;
}

/** 解析服务端 browse 响应（容错缺省字段） */
export function normalizeLibraryBrowseResponse(raw: unknown): LibraryBrowseResponse {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<LibraryBrowseResponse>;
  const items = Array.isArray(r.items) ? r.items : [];
  return {
    enabled: Boolean(r.enabled),
    items: items.map((it) => ({
      ...it,
      actors: Array.isArray(it.actors) ? it.actors : [],
      genres: Array.isArray(it.genres) ? it.genres : [],
      episodes: Array.isArray(it.episodes)
        ? it.episodes.map((ep) => {
            const raw = ep as LibraryBrowseEpisode & { seasonDir?: unknown };
            if (typeof raw?.seasonDir !== 'string' || !raw.seasonDir.trim()) {
              const { seasonDir: _ignored, ...rest } = raw;
              void _ignored;
              return rest;
            }
            return { ...raw, seasonDir: raw.seasonDir.trim() };
          })
        : [],
      size: typeof it.size === 'number' ? it.size : 0,
    })),
    scannedAt: typeof r.scannedAt === 'number' ? r.scannedAt : 0,
    ...(r.autoMatching ? { autoMatching: true } : {}),
  };
}
