import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { createLibraryBatch } from '@/lib/library-service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 批量创建入库任务：一次入库整部剧集/综艺的多集（{ kind, title, year?, season?, episodes:[{episode,url,episodeTitle?}], meta? }）。
 * 校验失败整体拒绝（不产生任何任务）；成功返回 201 { tasks }，队列按集号升序串行下载。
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
    const tasks = await createLibraryBatch(body);
    return NextResponse.json({ tasks }, { status: 201 });
  } catch (err) {
    const message = err instanceof Error ? err.message : '创建批量入库任务失败';
    return jsonError(message, 400);
  }
}
