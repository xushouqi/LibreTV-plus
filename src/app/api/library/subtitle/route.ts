import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { isLibraryEnabled } from '@/lib/library-config';
import { verifyLibraryFileSignature } from '@/lib/library-sign';
import { resolveLibraryVideoPath } from '@/lib/library-transcode-service';
import {
  SUBTITLE_CONTENT_TYPE,
  getLibrarySubtitleVtt,
} from '@/lib/library-tracks-service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 媒体库字幕后端接口（统一返回 WebVTT 文本）：
 *   GET /api/library/subtitle?path=<视频相对路径>&sub=<字幕 id>[&exp=..&sig=..]
 *
 * 字幕 id：外挂 `f:<同目录文件名>`、内嵌 `e:<ffprobe 流索引>`。
 * 鉴权与 /api/library/file 相同（Cookie 或短期签名）；外挂字幕必须通过
 * 「与视频同目录同基名 + 字幕扩展名」校验，防任意文件读取。
 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  const url = new URL(req.url);
  const target = resolveLibraryVideoPath(url.searchParams.get('path'));
  if (guarded) {
    const signedOk =
      Boolean(target?.relPath) &&
      verifyLibraryFileSignature(
        target!.relPath,
        url.searchParams.get('exp'),
        url.searchParams.get('sig')
      );
    if (!signedOk) return guarded;
  }
  if (!isLibraryEnabled()) return jsonError('服务器未启用媒体库入库（缺少 LIBRARY_ROOT 配置）', 503);
  if (!target) return jsonError('该文件不在媒体库可播放范围内', 404);

  const subId = url.searchParams.get('sub');
  if (!subId) return jsonError('缺少字幕标识参数 sub', 400);

  try {
    const { vtt } = await getLibrarySubtitleVtt(target.relPath, subId);
    return new NextResponse(vtt, {
      status: 200,
      headers: {
        'Content-Type': SUBTITLE_CONTENT_TYPE,
        'Cache-Control': 'private, max-age=0, must-revalidate',
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '读取字幕失败';
    if (msg.includes('非法')) return jsonError(msg, 400);
    if (msg.includes('不存在')) return jsonError(msg, 404);
    if (msg.includes('暂不支持')) return jsonError(msg, 415);
    if (msg.includes('超时')) return jsonError(msg, 504);
    return jsonError(msg, 500);
  }
}
