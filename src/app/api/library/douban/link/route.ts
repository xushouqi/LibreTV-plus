import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import {
  autoLinkLibraryDouban,
  linkLibraryDoubanSubject,
  unlinkLibraryDouban,
} from '@/lib/library-douban-service';
import type { LibraryKind } from '@/lib/library-types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 关联媒体库条目到豆瓣词条（登录鉴权）：
 *   POST /api/library/douban/link
 *     手动选择：{ itemId, subjectId }
 *     重新自动匹配：{ itemId, title, year?, kind? }（不带 subjectId，按片名/年份/类型找最匹配的一条）
 *   返回 { ok: true, link }；自动匹配找不到返回 404。
 *
 *   DELETE /api/library/douban/link?itemId=...
 *     解除关联（记入手动解除名单，后台自动匹配不会再覆盖）。
 */
export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonError('请求体不是合法 JSON', 400);
  }
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const itemId = typeof b.itemId === 'string' ? b.itemId.trim() : '';
  if (!itemId || itemId.length > 500) return jsonError('缺少条目 ID', 400);
  const subjectId = typeof b.subjectId === 'string' ? b.subjectId.trim() : '';
  try {
    if (subjectId) {
      if (!/^\d+$/.test(subjectId)) return jsonError('豆瓣条目 ID 不合法', 400);
      const link = await linkLibraryDoubanSubject(itemId, subjectId);
      return NextResponse.json({ ok: true, link });
    }
    const title = typeof b.title === 'string' ? b.title.trim() : '';
    if (!title) return jsonError('缺少条目片名', 400);
    const year = typeof b.year === 'string' && b.year.trim() ? b.year.trim().slice(0, 4) : undefined;
    const kindRaw = typeof b.kind === 'string' ? b.kind : '';
    const kind: LibraryKind | undefined =
      kindRaw === 'movie' || kindRaw === 'tv' || kindRaw === 'variety' ? kindRaw : undefined;
    const link = await autoLinkLibraryDouban({ id: itemId, title, year, kind });
    if (!link) return jsonError('未在豆瓣找到匹配的词条', 404);
    return NextResponse.json({ ok: true, link });
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : '豆瓣关联失败', 502);
  }
}

export async function DELETE(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  const itemId = (new URL(req.url).searchParams.get('itemId') || '').trim();
  if (!itemId || itemId.length > 500) return jsonError('缺少条目 ID', 400);
  try {
    await unlinkLibraryDouban(itemId);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : '解除关联失败', 500);
  }
}
