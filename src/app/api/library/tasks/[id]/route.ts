import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { cancelLibraryTask, getLibraryTask, removeLibraryTask } from '@/lib/library-service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 单个任务详情 */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  const { id } = await ctx.params;
  const task = await getLibraryTask(id);
  if (!task) return jsonError('任务不存在', 404);
  return NextResponse.json({ task });
}

/** 取消任务（等待中直接取消；运行中中断下载） */
export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  const { id } = await ctx.params;
  const url = new URL(req.url);
  // ?purge=1 删除任务记录（终态或取消后记录清理）；默认仅取消
  if (url.searchParams.get('purge') === '1') {
    const ok = await removeLibraryTask(id);
    if (!ok) return jsonError('任务不存在', 404);
    return NextResponse.json({ success: true });
  }
  const task = await cancelLibraryTask(id);
  if (!task) return jsonError('任务不存在', 404);
  return NextResponse.json({ task });
}
