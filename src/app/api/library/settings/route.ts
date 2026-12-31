import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { getLibraryConfig, isAutoPosterFillEnabled } from '@/lib/library-config';
import { updateLibrarySettings } from '@/lib/library-service';
import { MAX_LIBRARY_CONCURRENCY, MIN_LIBRARY_CONCURRENCY } from '@/lib/library-types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 当前运行时设置：并发数 + 自动补海报开关 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  const cfg = getLibraryConfig();
  return NextResponse.json({
    concurrency: cfg.concurrency,
    autoPosterFill: isAutoPosterFillEnabled(),
    min: MIN_LIBRARY_CONCURRENCY,
    max: MAX_LIBRARY_CONCURRENCY,
  });
}

/** 修改运行时设置：{ concurrency?: 1..10, autoPosterFill?: boolean }；写盘并立即按新并发调度排队任务 */
export async function PUT(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonError('请求体不是合法 JSON', 400);
  }
  try {
    const res = await updateLibrarySettings(body);
    return NextResponse.json({ ...res, min: MIN_LIBRARY_CONCURRENCY, max: MAX_LIBRARY_CONCURRENCY });
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : '保存设置失败', 400);
  }
}
