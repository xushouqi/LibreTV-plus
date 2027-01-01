import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { isLibraryEnabled } from '@/lib/library-config';
import { verifyLibraryFileSignature } from '@/lib/library-sign';
import { resolveLibraryVideoPath } from '@/lib/library-transcode-service';
import { listLibraryTracks } from '@/lib/library-tracks-service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 媒体库音轨/字幕轨清单接口：
 *   GET /api/library/tracks?path=<视频相对路径>[&exp=..&sig=..]
 *
 * 鉴权与 /api/library/file 相同：登录 Cookie 或短期签名（签名有效时复用 exp/sig
 * 给每条音轨生成带 audio 参数的转码地址）。
 * 返回 `{ audio: [...], subtitles: [...] }`：
 *   - audio 每条含 ordinal（切音轨的 `audio=` 参数值）、语言/编码/声道/标题、label、playbackUrl；
 *   - subtitles 合并外挂（f:<文件名>）与内嵌（e:<流索引>）；位图字幕（bitmap=true）2.25.31 起
 *     也可选（supported=true），带 `playbackUrl`（含 `sub=<流索引>` 与签名，服务端硬烧录）。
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

  const manifest = await listLibraryTracks(target.relPath, {
    exp: url.searchParams.get('exp'),
    sig: url.searchParams.get('sig'),
  });
  if (!manifest) return jsonError('无法探测媒体轨道信息', 500);

  return NextResponse.json(manifest, {
    status: 200,
    headers: { 'Cache-Control': 'private, max-age=0, must-revalidate' },
  });
}
