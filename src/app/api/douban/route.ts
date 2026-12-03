import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { fetchDoubanRecommend } from '@/lib/douban';
import { fetchRecommendFromHotLists, hotListsForRecommend } from '@/lib/douban-hot';

export const runtime = 'nodejs';

/**
 * 推荐内容：电影仍走豆瓣直连，剧集与综艺走 60s 周榜。
 *
 * ## 类型分流（2026-12 更新）
 *
 * - `type=movie` → 豆瓣 `j/search_subjects`（电影接口仍正常，保持原行为）
 * - `type=tv`    → 60s 豆瓣剧集周榜（豆瓣 tv 接口已失效，详见 douban-hot.ts）
 * - `type=show`  → 60s 豆瓣综艺周榜（App 综艺 Tab 传 show）
 *
 * ## `type=show` 的历史 bug（2026-11-21 修复）
 *
 * 原实现 `url.searchParams.get('type') === 'tv' ? 'tv' : 'movie'`
 * 只认 `'tv'`，其它值全落到 `'movie'`。App 首页的「综艺」Tab 传 `type=show`，
 * 于是显示的全是电影。网页版不传 show，所以这个缺陷只在 App 上暴露。
 * 现在 show 直接走综艺周榜，不再映射为 tv + 固定 tag。
 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const url = new URL(req.url);
  const rawType = url.searchParams.get('type');
  const isShow = rawType === 'show';
  const kind = rawType === 'tv' || isShow ? 'tv' : 'movie';

  const tag = (url.searchParams.get('tag') || '热门').slice(0, 20);
  const pageStart = Math.max(0, parseInt(url.searchParams.get('pageStart') || '0', 10) || 0);
  const pageSize = Math.min(50, Math.max(1, parseInt(url.searchParams.get('pageSize') || '25', 10) || 25));

  try {
    const items = kind === 'movie'
      ? await fetchDoubanRecommend('movie', tag, pageStart, pageSize)
      : await fetchRecommendFromHotLists(
          hotListsForRecommend(isShow ? 'show' : 'tv', tag),
          pageStart,
          pageSize
        );
    return NextResponse.json({ items });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : '推荐获取失败' },
      { status: 502 }
    );
  }
}
