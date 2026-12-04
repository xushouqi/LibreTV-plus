import type { DoubanItem } from './types';
import { fetchUpstream, getCache, setCache } from './fetch-utils';
import { fetchHotList, type HotListId } from './douban-weekly';

/**
 * 剧集/综艺推荐数据源（2026-12 重建）。
 *
 * ## 为什么换到这里
 *
 * 豆瓣 `j/search_subjects` 的 `type=tv` 已失效（带任何 sort 均返回空数组，
 * 不带 sort 时只有「国产剧」有数据）。而 `j/new_search_subjects` 支持
 * **组合标签**，可以精确区分地区，是本模块的主数据源。
 *
 * ## 实测结论（2026-12-04，服务器直连豆瓣）
 *
 * | 标签 | 结果 |
 * |---|---|
 * | `电视剧` | 20 条，混合各地区 |
 * | `电视剧,美剧` / `,英剧` / `,韩剧` / `,日剧` / `,国产剧` / `,港剧` | 各 20 条，内容互不相同 |
 * | `电视剧,日本动画` | 20 条日番 |
 * | `纪录片`（单标签） | 20 条；**`电视剧,纪录片` 组合会被豆瓣忽略**，退回全量剧集 |
 * | 分页 | `range=0,20` + `start=N` 有效；`range=start,start+20` **无效**（返回空） |
 * | 单页上限 | 20 条；`range` 第二个值调大也只返回 20 |
 * | 频控 | 高频访问返回 `{"r":1,"msg":"检测到有异常请求…"}`，需串行 + 缓存 |
 *
 * 美剧与英剧有约 30% 重叠（豆瓣把部分英剧同时归入美剧），属上游数据特性，
 * 不是映射错误。
 *
 * ## 降级
 *
 * 主源被限流或超时 → 落到 60s 豆瓣周榜（`fetchHotList`，已有双实例与缓存）。
 * 周榜粒度粗（只有国内剧/海外剧/综艺），但能保证 Tab 不空。
 */

const SEARCH_API = 'https://movie.douban.com/j/new_search_subjects';
const CACHE_TTL = 10 * 60 * 1000;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

/** 豆瓣单页硬上限，实测 range 第二个值调大仍只返回 20 条 */
const DOUBAN_PAGE = 20;
/** 单次请求最多向上游翻几页，防止 pageSize 异常放大打爆上游 */
const MAX_PAGES = 3;

/**
 * 剧集子分类 → 豆瓣组合标签。
 *
 * 顺序有意义：豆瓣只认「大类,子类」这种顺序，反过来（如 `纪录片,电视剧`）
 * 会退化成单标签语义。纪录片例外，必须用单标签（组合会被忽略）。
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

/** 综艺子分类为空：App 传 type=show 无二级标签，统一走综艺周榜 */
export const SHOW_HOT_LISTS: readonly HotListId[] = ['douban_show_chinese', 'douban_show_global'];

/** 主源失败时，按分类回退到粒度更粗的周榜 */
const FALLBACK_HOT_LISTS: Record<string, readonly HotListId[]> = {
  热门: ['douban_tv_chinese', 'douban_tv_global'],
  国产剧: ['douban_tv_chinese'],
  港剧: ['douban_tv_chinese'],
  美剧: ['douban_tv_global'],
  英剧: ['douban_tv_global'],
  韩剧: ['douban_tv_global'],
  日剧: ['douban_tv_global'],
  日本动画: ['douban_tv_global'],
  纪录片: ['douban_tv_global'],
};

const DEFAULT_FALLBACK: readonly HotListId[] = ['douban_tv_chinese', 'douban_tv_global'];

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
  // 频控命中时 data 为 null 且带 r=1/msg，要显式抛错走降级，不能当「没有内容」
  if (!Array.isArray(body.data)) {
    throw new Error(body.msg || '豆瓣搜索返回异常');
  }
  return body.data
    .map(newSearchRowToItem)
    .filter((item): item is DoubanItem => item !== undefined);
}

/**
 * 按 pageStart/pageSize 取剧集内容。
 *
 * 豆瓣单页只有 20 条，pageSize 更大时按 20 步进串行补齐；
 * 串行而非并行是为了降低触发频控的概率。
 * 某页返回空即视为到底，停止继续翻，避免无意义的空请求。
 */
async function fetchFromSearch(tags: string, pageStart: number, pageSize: number): Promise<DoubanItem[]> {
  const out: DoubanItem[] = [];
  let cursor = pageStart;
  let pages = 0;

  while (out.length < pageSize && pages < MAX_PAGES) {
    const page = await fetchSearchPage(tags, cursor);
    if (page.length === 0) break;
    out.push(...page);
    cursor += DOUBAN_PAGE;
    pages += 1;
    if (page.length < DOUBAN_PAGE) break;
  }

  return out.slice(0, pageSize);
}

/** 降级：合并周榜并本地分页（榜单无分页概念，一次给全） */
async function fetchFromHotLists(
  ids: readonly HotListId[],
  pageStart: number,
  pageSize: number
): Promise<DoubanItem[]> {
  const results = await Promise.allSettled(ids.map((id) => fetchHotList(id)));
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
 * 剧集/综艺推荐的统一入口。
 *
 * - `kind='show'` 且无二级标签 → 综艺周榜
 * - `kind='tv'` → 豆瓣组合标签搜索，失败时按分类回退周榜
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

  let items: DoubanItem[];

  const searchTags = kind === 'tv' ? TV_TAG_SEARCH_TAGS[tag] : undefined;

  if (searchTags) {
    try {
      items = await fetchFromSearch(searchTags, pageStart, pageSize);
    } catch {
      // 主源限流/超时/结构异常 → 回退周榜，宁可粒度粗也不要空列表
      items = await fetchFromHotLists(FALLBACK_HOT_LISTS[tag] ?? DEFAULT_FALLBACK, pageStart, pageSize);
    }
  } else {
    // show，或 tv 传了未知标签：走周榜
    const ids = kind === 'show' ? SHOW_HOT_LISTS : (FALLBACK_HOT_LISTS[tag] ?? DEFAULT_FALLBACK);
    items = await fetchFromHotLists(ids, pageStart, pageSize);
  }

  setCache(cacheKey, items, CACHE_TTL);
  return items;
}