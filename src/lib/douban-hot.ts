import type { DoubanItem } from './types';
import { fetchHotList, type HotListId } from './douban-weekly';

/**
 * 剧集/综艺推荐的备用数据源（2026-12）。
 *
 * ## 为什么需要它
 *
 * 豆瓣 `j/search_subjects` 自 2026-12 起对 `type=tv` 几乎恒返回空数组：
 * 带任意 `sort`（recommend / time / new_score / rank）全空；不带 sort 时
 * 只有「国产剧」标签有数据，其余 9 个 TV_TAGS 全空。服务端原实现
 * 固定拼 `sort=recommend`，所以剧集与综艺 Tab 全部无内容。
 *
 * 电影 `type=movie` 不受影响，仍走豆瓣直连；本模块只负责剧集与综艺。
 *
 * ## 数据源
 *
 * 改用 60s API 的豆瓣周榜（服务端 `fetchHotList` 已有缓存与双实例回退），
 * 实测 crystelf.top 的 tv_chinese / tv_global / show_chinese / show_global
 * 均有 10 条真实数据。榜单无分页，按 pageStart/pageSize 本地切片。
 */

/** 剧集标签 → 榜单。中文标签与 App/网页端 TV_TAGS 保持一致 */
export const TV_TAG_HOT_LISTS: Record<string, readonly HotListId[]> = {
  // 默认「热门」合并国内+海外，尽量接近原豆瓣推荐的丰富度
  热门: ['douban_tv_chinese', 'douban_tv_global'],
  国产剧: ['douban_tv_chinese'],
  港剧: ['douban_tv_chinese'],
  美剧: ['douban_tv_global'],
  英剧: ['douban_tv_global'],
  韩剧: ['douban_tv_global'],
  日剧: ['douban_tv_global'],
  日本动画: ['douban_tv_global'],
  纪录片: ['douban_tv_global'],
  综艺: ['douban_show_chinese', 'douban_show_global'],
};

/** App 的综艺 Tab 传 type=show，固定走两个综艺周榜 */
export const SHOW_HOT_LISTS: readonly HotListId[] = ['douban_show_chinese', 'douban_show_global'];

/** 未知标签回退到两个剧集榜，宁可给内容也不要空列表 */
export const DEFAULT_TV_HOT_LISTS: readonly HotListId[] = ['douban_tv_chinese', 'douban_tv_global'];

export function hotListsForRecommend(kind: 'tv' | 'show', tag: string): readonly HotListId[] {
  if (kind === 'show') return SHOW_HOT_LISTS;
  return TV_TAG_HOT_LISTS[tag] ?? DEFAULT_TV_HOT_LISTS;
}

/**
 * 合并多个榜单并按页切片。
 *
 * - 按 id 去重，保持榜单顺序（国内榜在前）；
 * - 单个榜单失败不影响其它榜单，全部失败才抛错——
 *   热榜是本路径的唯一数据源，静默返回空会让 Tab 看起来「坏了」；
 * - `pageStart` 越界时返回空数组，网页端的 nextRecommendationOffset
 *   见空页即停止翻页，不会无限请求。
 */
export async function fetchRecommendFromHotLists(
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

  if (merged.length === 0 && results.every((result) => result.status === 'rejected')) {
    const firstRejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
    throw firstRejected.reason;
  }

  return merged.slice(pageStart, pageStart + pageSize);
}
