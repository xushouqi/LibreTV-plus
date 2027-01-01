import fsp from 'node:fs/promises';
import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { isLibraryEnabled } from '@/lib/library-config';
import { verifyLibraryFileSignature } from '@/lib/library-sign';
import {
  buildTranscodePlaylist,
  burnSubtitleErrorMessage,
  parseTranscodeAudioParam,
  parseTranscodeSubParam,
  validateBurnSubtitleStream,
} from '@/lib/library-transcode';
import {
  getTranscodeSegmentSeconds,
  probeLibraryMedia,
  resolveLibraryVideoPath,
} from '@/lib/library-transcode-service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 媒体库「按需转码」播放列表（方案 C）：
 *   GET  /api/library/transcode.m3u8?path=<相对路径>&exp=..&sig=..
 *   HEAD /api/library/transcode.m3u8?path=..&exp=..&sig=..（播放页探测文件是否可用）
 *
 * 鉴权与 /api/library/file 相同：登录 Cookie 或短期签名。返回 VOD 型 HLS 播放列表
 * （application/vnd.apple.mpegurl），每个分片指向 /api/library/transcode?path=..&seg=N&exp=..&sig=..
 * （复用同一 exp/sig，不重新签发）。
 *
 * 路径带 `.m3u8` 后缀：Web 端 hls.js 不依赖扩展名，但安卓端 PlayerScreen.buildSource
 * 是靠 `url.contains(".m3u8")` 选择 HlsMediaSource 的 —— 必须保持扩展名。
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

  const exp = url.searchParams.get('exp');
  const sig = url.searchParams.get('sig');
  if (!exp || !sig) return jsonError('缺少签名参数（exp / sig）', 400);

  // audio 参数可缺省（=0 第一路音轨）；带了就必须是合法非负整数
  const rawAudio = url.searchParams.get('audio');
  const audioOrdinal = parseTranscodeAudioParam(rawAudio);
  if (rawAudio !== null && audioOrdinal === null) {
    return jsonError('非法的音轨序号 audio', 400);
  }

  // sub 参数可缺省（不烧录）；带了就必须是合法非负整数（位图字幕流的 ffprobe 绝对流索引）
  const rawSub = url.searchParams.get('sub');
  const burnSub = parseTranscodeSubParam(rawSub);
  if (rawSub !== null && burnSub === null) {
    return jsonError('非法的字幕流索引 sub', 400);
  }

  const codecs = await probeLibraryMedia(target.relPath);
  if (!codecs?.durationSeconds || codecs.durationSeconds <= 0) {
    return jsonError('无法探测媒体时长，暂不能转码播放', 500);
  }
  const audioCount = codecs.audioTracks?.length || (codecs.acodec ? 1 : 0);
  if (audioOrdinal && audioOrdinal >= audioCount) {
    return jsonError('音轨号超出范围', 404);
  }
  if (burnSub !== null) {
    const check = validateBurnSubtitleStream(codecs, burnSub);
    if (!check.ok) {
      return jsonError(
        burnSubtitleErrorMessage(check.code),
        check.code === 'subtitle-not-found' ? 404 : 400
      );
    }
  }

  const playlist = buildTranscodePlaylist({
    relPath: target.relPath,
    durationSeconds: codecs.durationSeconds,
    fps: codecs.fps,
    exp,
    sig,
    segmentSeconds: getTranscodeSegmentSeconds(),
    audioOrdinal: audioOrdinal ?? 0,
    burnSubStream: burnSub ?? undefined,
  });
  if (!playlist) return jsonError('生成播放列表失败', 500);

  return new NextResponse(playlist, {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Cache-Control': 'private, max-age=0, must-revalidate',
    },
  });
}

/**
 * HEAD：Web 播放页在命中媒体库缓存时用 fetch HEAD 探测文件是否还在（api.libraryFileAvailable）。
 * 不生成播放列表、不探测时长（只校验签名/白名单 + 源文件存在），尽量快。
 */
export async function HEAD(req: Request) {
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
  const st = await fsp.stat(target.absPath).catch(() => null);
  if (!st?.isFile()) return jsonError('文件不存在', 404);
  return new NextResponse(null, {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Cache-Control': 'private, max-age=0, must-revalidate',
    },
  });
}
