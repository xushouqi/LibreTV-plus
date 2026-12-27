import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import {
  cancelLibraryReindex,
  getLibraryReindexStatus,
  startLibraryReindex,
} from '@/lib/library-reindex';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 存量媒体库文件「重建播放索引」（fMP4 → 标准 MP4）。
 * GET：查询当前进度；POST：启动（幂等，已在运行直接返回当前进度）；
 * DELETE：取消正在进行的重建。
 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  try {
    return NextResponse.json({ state: getLibraryReindexStatus() });
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : '读取索引重建状态失败', 500);
  }
}

export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  try {
    const state = startLibraryReindex();
    return NextResponse.json({ state });
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : '启动索引重建失败', 400);
  }
}

export async function DELETE(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  try {
    return NextResponse.json({ state: cancelLibraryReindex() });
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : '取消索引重建失败', 500);
  }
}
