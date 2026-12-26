import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { createLibraryTask, listLibraryTasks } from '@/lib/library-service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 入库任务列表（按创建时间倒序，最新在前） */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  try {
    const tasks = await listLibraryTasks();
    return NextResponse.json({ tasks });
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : '读取任务失败', 500);
  }
}

/** 创建入库任务 */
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
    const task = await createLibraryTask(body);
    return NextResponse.json({ task }, { status: 201 });
  } catch (err) {
    const message = err instanceof Error ? err.message : '创建任务失败';
    return jsonError(message, 400);
  }
}
