import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { getLibraryTask, retryLibraryTask } from '@/lib/library-service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 重试任务：仅失败/已完成的任务可重试，回到等待队列重新执行 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  const { id } = await ctx.params;

  // 先按当前状态判断能否重试：retryLibraryTask 会立刻 schedulePump()，
  // 而 pump 在第一个 await 之前就把 waiting 改成 downloading，
  // 所以不能等它返回后再拿 status 判断「是否已入队」，否则会把成功重试误报成 409。
  const current = await getLibraryTask(id);
  if (!current) return jsonError('任务不存在', 404);
  if (current.status !== 'failed' && current.status !== 'completed') {
    return jsonError(`任务状态为 ${current.status}，仅失败或已完成的任务可重试`, 409);
  }

  const task = await retryLibraryTask(id);
  if (!task) return jsonError('任务不存在', 404);
  return NextResponse.json({ task });
}
