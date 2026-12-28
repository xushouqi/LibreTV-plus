import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { clearCompletedLibraryTasks } from '@/lib/library-service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 清空「已完成」任务记录（20261228）。
 *
 * DELETE /api/library/tasks/clear-completed
 * 返回 { success, removed }：只删任务记录与分段临时缓存，**不删**媒体库已入库文件。
 * 需要登录；失败返回 500 中文错误。
 */
export async function DELETE(req: Request) {
  const guarded = guardRequest(req); //xu 20261228 必须登录才能清空任务记录
  if (guarded) return guarded;
  try {
    const removed = await clearCompletedLibraryTasks(); //xu 20261228 仅清 completed 任务记录
    return NextResponse.json({ success: true, removed }); //xu 20261228 返回清理条数
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : '清空已完成任务失败', 500); //xu 20261228 统一中文错误
  }
}
