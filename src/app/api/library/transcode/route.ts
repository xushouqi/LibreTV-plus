import fsp from 'node:fs/promises';
import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { isLibraryEnabled } from '@/lib/library-config';
import { verifyLibraryFileSignature } from '@/lib/library-sign';
import {
  parseTranscodeAudioParam,
  parseTranscodeSegment,
  parseTranscodeSubParam,
} from '@/lib/library-transcode';
import {
  ensureTranscodeSegment,
  resolveLibraryVideoPath,
} from '@/lib/library-transcode-service';
import { nodeToWebStream } from '@/lib/web-stream';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 媒体库「按需转码」分片接口（方案 C）：
 *   GET /api/library/transcode?path=<相对路径>&seg=<分片号>&exp=..&sig=..
 *
 * 鉴权与 /api/library/file 相同：登录 Cookie 或短期签名（exp+sig，域前缀 library-file: 共用）。
 * 返回 mpegts 分片（video/mp2t）；分片不存在时按需触发 ffmpeg 转码该 4 秒片段并落盘缓存。
 * 播放列表本身由 /api/library/transcode.m3u8 提供（见 playlist/route.ts）。
 *
 * 时间轴：分片内首帧 PTS = output_ts_offset = 片内起始秒（实测 100.000000 精确对齐），
 * 与播放列表的 EXTINF 累计一致；hls.js / ExoPlayer 直接按 HLS 正常播放。
 */
async function handleSegment(req: Request, headOnly: boolean): Promise<Response> {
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

  const seg = parseTranscodeSegment(url.searchParams.get('seg'));
  if (seg === null) return jsonError('缺少或非法的分片号 seg', 400);

  // audio 参数可缺省（=0 第一路音轨）；带了就必须是合法非负整数
  const rawAudio = url.searchParams.get('audio');
  const audioOrdinal = parseTranscodeAudioParam(rawAudio);
  if (rawAudio !== null && audioOrdinal === null) {
    return jsonError('非法的音轨序号 audio', 400);
  }

  // sub 参数可缺省（不烧录）；带了就必须是合法非负整数（位图字幕流索引）
  const rawSub = url.searchParams.get('sub');
  const burnSub = parseTranscodeSubParam(rawSub);
  if (rawSub !== null && burnSub === null) {
    return jsonError('非法的字幕流索引 sub', 400);
  }

  // 先确认源文件存在（错误信息更明确；ensureTranscodeSegment 内部也会再读一次）
  const srcStat = await fsp.stat(target.absPath).catch(() => null);
  if (!srcStat?.isFile()) return jsonError('媒体库文件不存在（可能已被删除或移动）', 404);

  let outFile: string;
  try {
    outFile =
      burnSub === null
        ? await ensureTranscodeSegment(target.relPath, seg, audioOrdinal ?? 0)
        : await ensureTranscodeSegment(target.relPath, seg, audioOrdinal ?? 0, burnSub);
  } catch (err) {
    const msg = err instanceof Error ? err.message : '转码失败';
    // 分片号/音轨号/字幕流越界 → 404；其它失败（转码超时/无时长等）→ 500
    if (msg.includes('超出范围')) return jsonError(msg, 404);
    if (msg.includes('不是图片字幕')) return jsonError(msg, 400);
    if (msg.includes('探测') || msg.includes('时长')) return jsonError(msg, 500);
    return jsonError(msg, 502);
  }

  const stat = await fsp.stat(outFile).catch(() => null);
  if (!stat?.isFile()) return jsonError('转码分片不可用', 500);
  const headers: Record<string, string> = {
    'Content-Type': 'video/mp2t',
    'Content-Length': String(stat.size),
    'Cache-Control': 'private, max-age=3600',
  };
  if (headOnly) {
    return new NextResponse(null, { status: 200, headers });
  }
  const nodeStream = (await import('node:fs')).createReadStream(outFile);
  const webStream = nodeToWebStream(nodeStream, req.signal);
  return new NextResponse(webStream, { status: 200, headers });
}

export async function GET(req: Request) {
  return handleSegment(req, false);
}

export async function HEAD(req: Request) {
  return handleSegment(req, true);
}
