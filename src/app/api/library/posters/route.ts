import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import {
  cancelLibraryPosterFill,
  getLibraryPosterFillStatus,
  startLibraryPosterFill,
} from '@/lib/library-poster-fill';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 媒体库「按片名补海报」：
 *   GET    → 查询当前进度
 *   POST   → 启动（幂等，已在运行直接返回当前进度）
 *   DELETE → 取消正在进行的补海报
 * 封面来源：部署者配置的点播源搜索接口（vod_pic）→ 豆瓣 suggest 兜底；
 * 写入条目目录的 poster.jpg / poster.png（合集目录内写 <视频基名>-poster.jpg）。
 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  try {
    return NextResponse.json({ state: getLibraryPosterFillStatus() });
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : '读取补海报状态失败', 500);
  }
}

export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  try {
    let force = false;
    try {
      const body = (await req.json()) as { force?: unknown };
      force = body?.force === true;
    } catch {
      // 无请求体：按增量补（只补缺封面的条目）
    }
    const state = startLibraryPosterFill({ force });
    return NextResponse.json({ state });
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : '启动补海报失败', 400);
  }
}

export async function DELETE(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  try {
    return NextResponse.json({ state: cancelLibraryPosterFill() });
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : '取消补海报失败', 500);
  }
}
