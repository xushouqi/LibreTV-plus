import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { deleteLibraryMedia } from '@/lib/library-delete';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 媒体库删除（登录鉴权）：
 *   POST /api/library/delete  body: { scope: 'item' | 'episode', outputPath: string }
 * scope=item：电影删影片文件/单片目录，剧集/综艺删整部目录；scope=episode：只删某一集。
 * 同时清理入库任务记录、整剧删除时取消订阅、通知 Jellyfin 并刷新目录索引。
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
  try {
    const result = await deleteLibraryMedia(body);
    return NextResponse.json(result);
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : '删除媒体库内容失败', 400);
  }
}
