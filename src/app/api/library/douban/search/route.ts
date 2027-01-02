import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { pickBestDoubanCandidate } from '@/lib/library-douban';
import { searchDoubanSubjects } from '@/lib/library-douban-service';
import type { LibraryKind } from '@/lib/library-types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 媒体库条目的豆瓣词条搜索（登录鉴权）：
 *   GET /api/library/douban/search?q=绝命毒师&kind=tv&year=2008
 *
 * 返回 { items: 候选列表, recommendedId?: 按片名/年份/类型打分后的推荐条目 id }。
 * 候选来自豆瓣 suggest 接口（服务端代理，客户端无需处理跨域与防盗链）。
 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  const url = new URL(req.url);
  const q = (url.searchParams.get('q') || '').trim().slice(0, 60);
  if (!q) return NextResponse.json({ items: [] });
  const kindRaw = url.searchParams.get('kind') || '';
  const kind: LibraryKind | undefined =
    kindRaw === 'movie' || kindRaw === 'tv' || kindRaw === 'variety' ? kindRaw : undefined;
  const year = (url.searchParams.get('year') || '').trim().slice(0, 4) || undefined;
  try {
    const items = await searchDoubanSubjects(q);
    const recommended = pickBestDoubanCandidate(items, { title: q, year, kind });
    return NextResponse.json({ items, ...(recommended ? { recommendedId: recommended.id } : {}) });
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : '豆瓣搜索失败', 502);
  }
}
