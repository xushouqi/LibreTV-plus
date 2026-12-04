import type { DoubanItem } from './types';
import { fetchUpstream, getCache, setCache } from './fetch-utils';
import { fetchHotList, type HotListId } from './douban-weekly';

/**
 * 剧集/综艺推荐数据源。
 *
 * ## 数据源选择（2026-12 实测）
 *
 * 豆瓣 `j/search_subjects` 的 `type=tv` 已失效（带任何 sort 均空数组），
 * 改用 `j/new_search_subjects`：它支持**组合标签**，能精确区分地区。
 *
 * | 标签 | 结果 |
 * |---|---|
 * | `电视剧` | 混合各地区 |
 * | `电视剧,美剧` / `,英剧` / `,韩剧` / `,日剧` / `,国产剧` / `,港剧` | 各自独立内容 |
 * | `电视剧,日本动画` | 日番 |
 * | `纪录片`（**单标签**） | 纪录片；`电视剧,纪录片` 会被豆瓣忽略并退回全量剧集 |
 * | 分页 | `range=0,20` + `start=N`；`range=start,end` 无效 |
 * | 单页上限 | 20 条 |
 *
 * ## 频控约束（关键）
 *
 * 豆瓣对同一出口 IP 有频率限制，超限返回
 * `{"data":null,"r":1,"msg":"检测到有异常请求…"}`。实测结论：
 * **连续两次请求（第 1 页紧接着第 2 页）就足以触发**，只发单页几乎不会。
 *
 * 因此本模块的三条硬约束：
 *
 * 1. **一次调用只向豆瓣发一个请求** —— 不再为凑满 pageSize 而串行补页。
 *    App 要 30 条，实际返回 20 条，这是刻意的取舍：20 条正确内容远好于
 *    为了补第 2 页把整个分类打成降级。
 * 2. **失败不再整体回退到共享周榜**。旧实现会让韩剧/日剧/日本动画/纪录片
 *    全部落到同一个 `douban_tv_global`，四个分类内容完全相同——这正是
 *    「几个栏目看起来一样」的根因。现在宁可在极端情况下返回错误（前端可重试），
 *    也不给出与其他分类雷同的错误内容。
 * 3. **两级缓存**：新鲜的 30 分钟短缓存 + 命中过就长期保留的兜底缓存，
 *    使已成功过的分类在限流期间仍各自返回自己的内容。
 */

const SEARCH_API = 'https://movie.douban.com/j/new_search_subjects';

/** 豆瓣单页硬上限（实测 range 调大仍只返回 20） */
export const DOUBAN_PAGE = 20;

/**
 * 把调用方偏移换算成豆瓣搜索的 start。
 *
 * 网页端每页 50 条、App 每页 20 条，但豆瓣单页硬上限是 20。
 * 若把调用方 pageStart 直接当 start，网页端第 2 页会从 50 开始，
 * 跳过 20–49 共 30 条。按「已翻页数 × 上游单页上限」换算后两种步长都对齐：
 * 网页 0/50/100 → 0/20/40，App 0/20/40 → 0/20/40。
 *
 * 电影走豆瓣原生 j/search_subjects（直接支持 page_limit），不经过这里。
 */
export function upstreamStartOf(pageStart: number, pageSize: number): number {
  if (!Number.isFinite(pageStart) || !Number.isFinite(pageSize)) return 0;
  if (pageStart <= 0 || pageSize <= 0) return 0;
  return Math.floor(pageStart / pageSize) * DOUBAN_PAGE;
}

/** 短缓存：正常情况下的 TTL */
const CACHE_TTL = 30 * 60 * 1000;
/** 兜底缓存：上游限流时用来兜住「这个分类曾经成功过」的内容 */
const LAST_GOOD_TTL = 7 * 24 * 60 * 60 * 1000;
/** 失败后重试前的等待，避开瞬时频控窗口 */
const RETRY_DELAY_MS = 600;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

/**
 * 剧集子分类 → 豆瓣组合标签。
 *
 * 顺序有意义：豆瓣只认「大类,子类」，反过来（如 `纪录片,电视剧`）会退化。
 * 纪录片是例外，必须单标签——组合会被忽略并退回全量剧集。
 */
export const TV_TAG_SEARCH_TAGS: Record<string, string> = {
  热门: '电视剧',
  美剧: '电视剧,美剧',
  英剧: '电视剧,英剧',
  韩剧: '电视剧,韩剧',
  日剧: '电视剧,日剧',
  国产剧: '电视剧,国产剧',
  港剧: '电视剧,港剧',
  日本动画: '电视剧,日本动画',
  纪录片: '纪录片',
};

/**
 * 综艺来源：60s 的国内 + 海外综艺周榜。
 *
 * 综艺没有二级分类（App 的 SHOW_TAGS 为空），所以固定用这两榜，
 * 不存在「多个分类共用同一来源」的问题。
 */
export const SHOW_HOT_LISTS: readonly HotListId[] = ['douban_show_chinese', 'douban_show_global'];

interface NewSearchRow {
  id?: string | number;
  title?: string;
  rate?: string;
  cover?: string;
}

interface NewSearchResponse {
  data?: NewSearchRow[] | null;
  r?: number;
  msg?: string;
}

/** 豆瓣 new_search 条目 → DoubanItem；缺标题或封面的脏数据丢弃 */
export function newSearchRowToItem(raw: NewSearchRow): DoubanItem | undefined {
  if (!raw.id || !raw.title || !raw.cover) return undefined;
  const rate = raw.rate && raw.rate !== '0' ? raw.rate : undefined;
  return {
    id: String(raw.id),
    title: raw.title,
    cover: raw.cover,
    rating: rate,
    isTv: true,
  };
}

/**
 * 取一页剧集。**单次调用只发一个上游请求**，不做补页。
 *
 * `start` 由调用方的 pageStart 决定：App 不翻页（恒 0），
 * 网页端滚动时按 pageStart 递增，每次都是独立的单请求。
 */
async function fetchSearchPage(tags: string, start: number): Promise<DoubanItem[]> {
  // range 固定 0,20，靠 start 翻页——实测 range=start,end 返回空数组
  const url =
    `${SEARCH_API}?sort=U&range=0,${DOUBAN_PAGE}` +
    `&tags=${encodeURIComponent(tags)}&start=${start}`;

  const res = await fetchUpstream(url, {
    timeoutMs: 8000,
    headers: {
      'User-Agent': UA,
      Referer: 'https://movie.douban.com/',
      Accept: 'application/json, text/plain, */*',
    },
  });
  if (!res.ok) throw new Error(`豆瓣搜索响应异常 (${res.status})`);

  const body = (await res.json()) as NewSearchResponse;
  // 频控：data 为 null 且带 r/msg。必须抛错走重试，不能当成「没有内容」，
  // 否则会把限流误判为该分类为空并写入缓存。
  if (!Array.isArray(body.data)) {
    throw new Error(body.msg || '豆瓣搜索返回异常');
  }
  return body.data
    .map(newSearchRowToItem)
    .filter((item): item is DoubanItem => item !== undefined);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 单页取数 + 一次重试。
 *
 * 重试间隔 600ms：实测瞬时连发才会被拒，拉开一点即可恢复。
 * 两次都失败才真正抛错，避免偶发抖动直接让分类报错。
 */
async function fetchPageWithRetry(tags: string, start: number): Promise<DoubanItem[]> {
  try {
    return await fetchSearchPage(tags, start);
  } catch (first) {
    await delay(RETRY_DELAY_MS);
    try {
      return await fetchSearchPage(tags, start);
    } catch {
      throw first;
    }
  }
}

/** 综艺：合并周榜（榜单无分页概念，一次给全） */
async function fetchShowLists(pageStart: number, pageSize: number): Promise<DoubanItem[]> {
  const results = await Promise.allSettled(SHOW_HOT_LISTS.map((id) => fetchHotList(id)));
  const merged: DoubanItem[] = [];
  const seen = new Set<string>();
  for (const result of results) {
    if (result.status !== 'fulfilled') continue;
    for (const item of result.value) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      merged.push(item);
    }
  }
  if (merged.length === 0 && results.every((r) => r.status === 'rejected')) {
    throw (results[0] as PromiseRejectedResult).reason;
  }
  return merged.slice(pageStart, pageStart + pageSize);
}

/**
 * 剧集/综艺推荐统一入口。
 *
 * 剧集走豆瓣组合标签，每个分类有自己的标签，**互不回退到同一来源**；
 * 综艺走两个综艺周榜。
 */
export async function fetchTvRecommend(
  kind: 'tv' | 'show',
  tag: string,
  pageStart: number,
  pageSize: number
): Promise<DoubanItem[]> {
  const cacheKey = `tv-recommend:${kind}:${tag}:${pageStart}:${pageSize}`;
  const cached = getCache<DoubanItem[]>(cacheKey);
  if (cached) return cached;

  const upstreamStart = upstreamStartOf(pageStart, pageSize);

  if (kind === 'show') {
    const items = await fetchShowLists(pageStart, pageSize);
    setCache(cacheKey, items, CACHE_TTL);
    return items;
  }

  const searchTags = TV_TAG_SEARCH_TAGS[tag];
  if (!searchTags) {
    // 未知标签：交给「电视剧」兜底，但仍是独立请求，不与地区分类共享结果
    const items = await fetchPageWithRetry(TV_TAG_SEARCH_TAGS['热门'], upstreamStart);
    const sliced = items.slice(0, pageSize);
    setCache(cacheKey, sliced, CACHE_TTL);
    setCache(`last-good:${cacheKey}`, sliced, LAST_GOOD_TTL);
    return sliced;
  }

  // 兜底缓存键与主缓存分开：主缓存 30 分钟过期后仍能用旧数据挡住限流
  const lastGoodKey = `last-good:${cacheKey}`;

  try {
    const items = (await fetchPageWithRetry(searchTags, upstreamStart)).slice(0, pageSize);
    setCache(cacheKey, items, CACHE_TTL);
    if (items.length > 0) setCache(lastGoodKey, items, LAST_GOOD_TTL);
    return items;
  } catch (err) {
    // 限流且该分类此前成功过 → 返回自己的历史内容，绝不借用别的分类
    const lastGood = getCache<DoubanItem[]>(lastGoodKey);
    if (lastGood) return lastGood;
    throw err;
  }
}