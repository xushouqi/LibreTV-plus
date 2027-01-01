/**
 * 媒体库「按需转码」（方案 C：服务端实时转码 + HLS 分片缓存）的纯逻辑。
 *
 * 背景（2026-12-31 排查）：
 *   媒体库里有 12 个 HEVC(x265, hev1) + AC-3 5.1 的影片，浏览器只能硬解 HEVC（无软解）、
 *   对 AC-3 静默丢弃，安卓 MediaCodec 对 hev1/AC-3 也因 SoC 而异 —— 表现为「点了播不了」。
 *   另有 567 个 MKV（HEVC/H.265 + AC-3/DTS/EAC3，浏览器与多数安卓机顶盒同样不能直连）。
 *
 * 方案：服务端按「分片」转码成 H.264/AAC，输出 HLS（VOD 列表），两端直接用各自的 HLS 链路：
 *   - Web：hls.js（player-shell 已按 m3u8 走 setupHls）；
 *   - 安卓：PlayerScreen.buildSource 已按 .m3u8 选 HlsMediaSource。
 *   分片是**按需**生成：播放到哪一段才转哪一段，没看过的片段不浪费 CPU。
 *
 * 实测参数（NAS i5-4590 4 核，jellyfin-ffmpeg 9.x）：
 *   - 单分片独立转码（-ss T -t dur -i SRC，mpegts + output_ts_offset=T，muxdelay 0）
 *     首帧 PTS 精确等于 T，每段首帧为 IDR，段与段首尾相接；
 *   - 1080p HEVC 8bit → superfast 2.38x 实时；1080p HEVC 10bit → ultrafast 2.48x；
 *     4K HEVC 10bit → 解码本身只有 0.91x（无法实时，降到 720p + ultrafast 仍是 0.90x）。
 *
 * 本文件只放不依赖 node 模块的纯逻辑（便于单测）：
 *   - 编码能力判定（哪些文件需要转码）；
 *   - 转码档位选择（preset / 最大高度）；
 *   - 播放列表（m3u8）生成 / 分片地址生成 / 参数解析。
 * 进程与磁盘相关（ffprobe 探测、ffmpeg 执行、并发与缓存）在 library-transcode-service.ts。
 */

/** 播放列表路由（HLS m3u8；路径带 .m3u8 便于 ExoPlayer 按扩展名识别 HLS） */
export const LIBRARY_TRANSCODE_PLAYLIST_ROUTE = '/api/library/transcode.m3u8';

/** 分片路由（mpegts） */
export const LIBRARY_TRANSCODE_SEGMENT_ROUTE = '/api/library/transcode';

/** 单个 HLS 分片时长（秒）：实测 4s 片段的按需转码耗时与起播延迟最平衡 */
export const TRANSCODE_SEGMENT_SECONDS = 4;

/** 允许的分片时长范围（防止环境变量写出离谱值） */
export const MIN_TRANSCODE_SEGMENT_SECONDS = 2;
export const MAX_TRANSCODE_SEGMENT_SECONDS = 10;

/** 转码输出的最大高度上限（1080p 以上统一压到 1080p 以内） */
export const TRANSCODE_MAX_HEIGHT = 1080;

/** 4K 源在无硬件加速时只降到 720p（i5-4590 解码 4K HEVC 本身就只有 0.9x 实时） */
export const TRANSCODE_4K_MAX_HEIGHT = 720;

/**
 * 位图字幕（PGS / VobSub / DVB）硬烧录时，字幕输入相对视频输入的「预滚秒数」。
 *
 * 为什么必须预滚：ffmpeg 用 `-ss T` 单输入 seek 时，位图字幕解码器拿不到完整的显示集
 * （RLE 组成 / 调色板），跨段字幕（分片起点落在字幕中间）会解出全透明空帧（NAS 实测）。
 * 给字幕输入提前 10 秒起读、再用 `setpts=PTS-10/TB` 把时间轴拉回，实测 PGS 与 VobSub
 * 都能在任意分片起点正确烧录；10 秒足够覆盖常规字幕显示集（最长一般 < 8 秒）。
 */
export const TRANSCODE_BURN_PREROLL_SECONDS = 10;

/** 烧录字幕流校验失败原因（路由与转码服务共用） */
export type BurnSubtitleErrorCode = 'subtitle-not-found' | 'subtitle-not-bitmap';

/** 烧录字幕流校验结果（subIndex 为 ffprobe 绝对流索引，与字幕 id `e:<index>` 一致） */
export function validateBurnSubtitleStream(
  codecs: LibraryMediaCodecs | null | undefined,
  subIndex: number
): { ok: true; codec?: string } | { ok: false; code: BurnSubtitleErrorCode } {
  const stream = codecs?.subtitleTracks?.find((s) => s.index === subIndex);
  if (!stream) return { ok: false, code: 'subtitle-not-found' };
  if (!stream.bitmap) return { ok: false, code: 'subtitle-not-bitmap' };
  return { ok: true, codec: stream.codec };
}

/** 烧录字幕校验失败的中文提示（路由直接透出给客户端） */
export function burnSubtitleErrorMessage(code: BurnSubtitleErrorCode): string {
  return code === 'subtitle-not-found' ? '字幕流超出范围' : '该字幕流不是图片字幕，无需烧录';
}

/** 把环境变量里的分片时长夹到合法范围 */
export function clampSegmentSeconds(raw: string | number | undefined | null): number {
  const n = typeof raw === 'number' ? raw : parseFloat(String(raw ?? '').trim());
  if (!Number.isFinite(n)) return TRANSCODE_SEGMENT_SECONDS;
  return Math.min(Math.max(n, MIN_TRANSCODE_SEGMENT_SECONDS), MAX_TRANSCODE_SEGMENT_SECONDS);
}

/** ffprobe 探测到的单条音轨（按音频流顺序，ordinal 即 `-map 0:a:<ordinal>` 的序号） */
export interface LibraryAudioTrack {
  /** ffprobe 流索引（绝对索引） */
  index: number;
  /** 音频流内部的顺序号（0 起；`-map 0:a:<ordinal>`） */
  ordinal: number;
  /** 音频编码名，如 aac / ac3 / eac3 / dts / flac */
  codec?: string;
  /** 声道数（如 2 / 6 / 8） */
  channels?: number;
  /** 声道布局（如 stereo / 5.1(side) / 7.1） */
  channelLayout?: string;
  /** 采样率（Hz） */
  sampleRate?: number;
  /** 码率（bit/s） */
  bitrate?: number;
  /** 语言标签（ffprobe 原样，如 chi / eng / jpn / und） */
  language?: string;
  /** 标题（tags.title，如「国语配音」「Commentary」） */
  title?: string;
  /** 是否默认音轨（disposition.default） */
  isDefault?: boolean;
}

/**
 * ffprobe 探测到的内嵌字幕流。
 * 位图字幕（hdmv_pgs_subtitle / dvd_subtitle 等）标记 bitmap=true，不能直接转 WebVTT。
 */
export interface LibraryEmbeddedSubtitle {
  /** ffprobe 流索引（绝对索引，用于 `-map 0:<index>` 提取） */
  index: number;
  /** 字幕编码名，如 subrip / ass / ssa / webvtt / mov_text / hdmv_pgs_subtitle */
  codec?: string;
  language?: string;
  title?: string;
  isDefault?: boolean;
  isForced?: boolean;
  /** 位图字幕（需要 OCR，无法直接转文本） */
  bitmap?: boolean;
}

/** ffprobe 探测出的媒体编码信息（缺省表示探测失败/未知） */
export interface LibraryMediaCodecs {
  /** 视频编码名，如 h264 / hevc / vp9 */
  vcodec?: string;
  /** 视频 profile，如 "High" / "High 10" / "Main 10" */
  profile?: string;
  /** 像素格式，如 yuv420p / yuv420p10le */
  pixFmt?: string;
  /** 音频编码名，如 aac / ac3 / eac3（无音轨为空） */
  acodec?: string;
  /** 时长（秒） */
  durationSeconds?: number;
  /** 帧率（fps，如 23.976） */
  fps?: number;
  /** 画面宽高（像素） */
  width?: number;
  height?: number;
  /** 全部音轨（含编码/声道/语言/标题/默认标记；无音轨为空数组或 undefined） */
  audioTracks?: LibraryAudioTrack[];
  /** 全部内嵌字幕流（文本类可提取转 VTT，位图类标记 bitmap） */
  subtitleTracks?: LibraryEmbeddedSubtitle[];
}

/** 允许直连播放的视频编码（浏览器与安卓都能解的通用子集） */
const DIRECT_VIDEO_CODECS = new Set(['h264']);

/** 允许直连播放的音频编码（无音轨也算 OK） */
const DIRECT_AUDIO_CODECS = new Set(['aac', 'mp3']);

/**
 * 可以直接交给 `<video>` / ExoPlayer ProgressiveMediaSource 的容器扩展名。
 * 注意：只有 mp4 这一族；mkv / avi / ts 等浏览器都播不了（必须转码或交给 DLNA）。
 */
const DIRECT_CONTAINER_EXTS = new Set(['mp4', 'm4v', 'mov']);

/** 取相对路径的扩展名（小写、不含点）；无扩展名返回空串 */
export function libraryMediaExt(relPath: string | null | undefined): string {
  if (!relPath) return '';
  const name = String(relPath).split('/').pop() || '';
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toLowerCase() : '';
}

/** 扩展名是否为可直接交给 `<video>` 的容器（mp4 一族） */
export function isDirectContainerExt(ext: string): boolean {
  return DIRECT_CONTAINER_EXTS.has((ext || '').toLowerCase());
}

/**
 * 该文件是否需要服务端转码才能保证两端都能播。
 *
 * 规则（保守，宁转不误判）：
 * - 容器不是 mp4 一族（mkv / avi / ts …）→ 转（浏览器与多数安卓机顶盒不能直连）；
 * - 视频编码不是 h264（hevc / vp9 / av1 / mpeg2 …）→ 转；
 * - h264 但不是 8bit 4:2:0（High 10 / 4:2:2 / 4:4:4，浏览器与多数安卓不支持）→ 转；
 * - 音频编码不在 {aac, mp3} 且存在音轨（ac3 / eac3 / dts / flac …）→ 转（浏览器会静默丢弃 → 无声）；
 * - 探测失败（没有任何信息）且容器是 mp4 → 不转（保持旧行为：直连，失败后由播放器自行回退）；
 * - 已是 mp4 + h264 + aac/mp3 → 不转（旧路径直连最快、可 Range 拖动、可本机缓存）。
 */
export function libraryMediaNeedsTranscode(
  info: LibraryMediaCodecs | null | undefined,
  relPath?: string | null
): boolean {
  // 容器判定放最前：mkv 不管里面是什么编码都得转（免得 probe 失败时漏判）
  const ext = libraryMediaExt(relPath);
  if (ext && !DIRECT_CONTAINER_EXTS.has(ext)) return true;
  if (!info) return false;
  const vcodec = (info.vcodec || '').toLowerCase();
  // 探测不完整（拿不到视频轨）：不贸然转码
  if (!vcodec) return false;
  if (!DIRECT_VIDEO_CODECS.has(vcodec)) return true;

  const profile = (info.profile || '').toLowerCase();
  if (profile.includes('10') || profile.includes('4:2:2') || profile.includes('4:4:4')) return true;
  const pixFmt = (info.pixFmt || '').toLowerCase();
  if (pixFmt && !/^yuvj?420p$/.test(pixFmt)) return true;

  const acodec = (info.acodec || '').toLowerCase();
  if (acodec && !DIRECT_AUDIO_CODECS.has(acodec)) return true;
  return false;
}

/** 转码档位（preset + 输出高度上限 + 质量） */
export interface TranscodeProfile {
  preset: 'ultrafast' | 'superfast';
  /** 输出最大高度（1080 / 720） */
  maxHeight: number;
  crf: number;
}

/**
 * 按源文件编码信息选转码档位（对应 NAS 实测数据）：
 * - 4K 源（height > 1080）：只降到 720p + ultrafast（i5-4590 解码 4K HEVC 本身 0.9x 实时）；
 * - 10bit / 非 4:2:0 的高色深源：保持 1080p 但用 ultrafast（superfast 在 10bit 上只有 1.7x）；
 * - 常规 8bit 源：1080p + superfast（2.4x 实时，画质与码率平衡）。
 */
export function pickTranscodeProfile(info: LibraryMediaCodecs | null | undefined): TranscodeProfile {
  const height = Number(info?.height) || 0;
  const pixFmt = (info?.pixFmt || '').toLowerCase();
  const profile = (info?.profile || '').toLowerCase();
  const highBitDepth = /10|12/.test(pixFmt) || profile.includes('10');
  if (height > TRANSCODE_MAX_HEIGHT) {
    return { preset: 'ultrafast', maxHeight: TRANSCODE_4K_MAX_HEIGHT, crf: 24 };
  }
  if (highBitDepth) {
    return { preset: 'ultrafast', maxHeight: TRANSCODE_MAX_HEIGHT, crf: 24 };
  }
  return { preset: 'superfast', maxHeight: TRANSCODE_MAX_HEIGHT, crf: 24 };
}

/**
 * 每个分片的时长（秒）。
 *
 * 为什么不是常量 4：ffmpeg 的 `-t 4` 输出的是「最接近 4 秒的整数帧数」——
 * 23.976fps 下是 96 帧 = 4.004s，30fps 下是 120 帧 = 4.000s，25fps 下是 100 帧。
 * 播放列表里的 EXTINF 必须与实际帧数一致，否则 hls.js 的时间轴会逐段漂移。
 *
 * 取不到帧率（探测失败/异常）时退回固定片长。
 */
export function transcodeSegmentDuration(fps: number | undefined, segmentSeconds: number): number {
  const seg = clampSegmentSeconds(segmentSeconds);
  const f = Number(fps);
  if (!Number.isFinite(f) || f <= 0 || f > 240) return seg;
  const frames = Math.max(1, Math.round(seg * f));
  return frames / f;
}

/** 分片数量（按段时长与总时长向上取整；时长未知返回 0） */
export function transcodeSegmentCount(
  durationSeconds: number,
  fps: number | undefined,
  segmentSeconds = TRANSCODE_SEGMENT_SECONDS
): number {
  const dur = Number(durationSeconds);
  const segDur = transcodeSegmentDuration(fps, segmentSeconds);
  if (!Number.isFinite(dur) || dur <= 0 || segDur <= 0) return 0;
  // 浮点误差：1891.0000001 不应多算一段
  return Math.max(1, Math.ceil(dur / segDur - 1e-6));
}

/** 第 index 个分片的时长（最后一段为余数，其余为整段时长） */
export function transcodeSegmentDurationAt(
  index: number,
  durationSeconds: number,
  fps: number | undefined,
  segmentSeconds = TRANSCODE_SEGMENT_SECONDS
): number {
  const dur = Number(durationSeconds);
  const segDur = transcodeSegmentDuration(fps, segmentSeconds);
  const count = transcodeSegmentCount(dur, fps, segmentSeconds);
  if (index < 0 || index >= count) return 0;
  const remaining = dur - index * segDur;
  return remaining >= segDur - 1e-3 ? segDur : Math.max(0, remaining);
}

/** 第 index 个分片在片内的起始时间（秒） */
export function transcodeSegmentStart(
  index: number,
  fps: number | undefined,
  segmentSeconds = TRANSCODE_SEGMENT_SECONDS
): number {
  const idx = Math.max(0, Math.floor(index));
  return idx * transcodeSegmentDuration(fps, segmentSeconds);
}

/**
 * 生成单个分片的地址（path + seg + 签名；audio>0 时带 audio 参数选择音轨；
 * burnSubStream >= 0 时带 sub 参数把该位图字幕硬烧进画面）。
 */
export function libraryTranscodeSegmentUrl(
  relPath: string,
  seg: number,
  exp: string | number,
  sig: string,
  audioOrdinal?: number,
  burnSubStream?: number
): string {
  const params = new URLSearchParams();
  params.set('path', relPath);
  params.set('seg', String(seg));
  if (audioOrdinal && audioOrdinal > 0) params.set('audio', String(audioOrdinal));
  if (typeof burnSubStream === 'number' && Number.isInteger(burnSubStream) && burnSubStream >= 0) {
    params.set('sub', String(burnSubStream));
  }
  params.set('exp', String(exp));
  params.set('sig', sig);
  return `${LIBRARY_TRANSCODE_SEGMENT_ROUTE}?${params.toString()}`;
}

/**
 * 生成播放列表地址（/api/library/transcode.m3u8?path=..&exp=..&sig=..；
 * audio>0 时带 audio 参数；burnSubStream >= 0 时带 sub 参数把位图字幕硬烧进画面）。
 */
export function libraryTranscodePlaylistUrl(
  relPath: string,
  exp: string | number,
  sig: string,
  audioOrdinal?: number,
  burnSubStream?: number
): string {
  const params = new URLSearchParams();
  params.set('path', relPath);
  if (audioOrdinal && audioOrdinal > 0) params.set('audio', String(audioOrdinal));
  if (typeof burnSubStream === 'number' && Number.isInteger(burnSubStream) && burnSubStream >= 0) {
    params.set('sub', String(burnSubStream));
  }
  params.set('exp', String(exp));
  params.set('sig', sig);
  return `${LIBRARY_TRANSCODE_PLAYLIST_ROUTE}?${params.toString()}`;
}

/** 解析烧录字幕流索引参数（`sub=<非负整数>`）；缺省/非法返回 null */
export function parseTranscodeSubParam(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 0) return null;
  return n;
}

/** 从转码地址里取烧录字幕流索引；缺省/非法返回 null（表示不烧录） */
export function burnSubStreamFromUrl(url: string | null | undefined): number | null {
  if (!url || typeof url !== 'string') return null;
  const q = url.indexOf('?');
  if (q < 0) return null;
  const raw = new URLSearchParams(url.slice(q + 1).split('#')[0]).get('sub');
  return parseTranscodeSubParam(raw);
}

/** 解析音轨序号参数（`audio=<非负整数>`）；缺省/非法返回 null */
export function parseTranscodeAudioParam(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 0) return null;
  return n;
}

/**
 * 从转码地址里取音轨序号（缺省 0）。
 * 用于分段缓存 key 与换音轨时重建播放链路。
 */
export function audioOrdinalFromUrl(url: string | null | undefined): number {
  if (!url || typeof url !== 'string') return 0;
  const q = url.indexOf('?');
  if (q < 0) return 0;
  const raw = new URLSearchParams(url.slice(q + 1).split('#')[0]).get('audio');
  return parseTranscodeAudioParam(raw) ?? 0;
}

/** 媒体库播放地址的路径前缀（直连文件） */
const LIBRARY_FILE_ROUTE = '/api/library/file';

/**
 * 取 URL 的路径名（支持相对地址与绝对地址）。
 * 用途：hls.js 把分片地址解析成了完整 http(s) URL，判断「是否本站媒体库路由」不能只看前缀。
 */
export function urlPathnameOf(url: string | null | undefined): string | null {
  if (!url || typeof url !== 'string') return null;
  if (/^https?:\/\//i.test(url)) {
    try {
      return new URL(url).pathname;
    } catch {
      return null;
    }
  }
  const q = url.indexOf('?');
  const h = url.indexOf('#');
  let end = url.length;
  if (q >= 0) end = Math.min(end, q);
  if (h >= 0) end = Math.min(end, h);
  return url.slice(0, end);
}

/** 是否为媒体库按需转码地址（播放列表或分片） */
export function isLibraryTranscodeUrl(url: string): boolean {
  const p = urlPathnameOf(url);
  return p === LIBRARY_TRANSCODE_PLAYLIST_ROUTE || p === LIBRARY_TRANSCODE_SEGMENT_ROUTE;
}

/** 是否为媒体库转码播放列表地址（m3u8） */
export function isLibraryTranscodePlaylistUrl(url: string): boolean {
  return urlPathnameOf(url) === LIBRARY_TRANSCODE_PLAYLIST_ROUTE;
}

/**
 * 从媒体库播放地址（直连 `/api/library/file?path=..` 或转码 `/api/library/transcode.m3u8?path=..`）
 * 里还原相对 LIBRARY_ROOT 的路径；非媒体库地址返回 null。
 *
 * 用途：URL 里带 exp/sig（每次签发都不同），跨请求比较、「点进播放页后按地址反查所属条目」
 * 都不能直接比字符串 —— 统一按 path 比较。
 */
export function parseLibraryPlaybackPath(url: string | null | undefined): string | null {
  if (!url || typeof url !== 'string') return null;
  const p = urlPathnameOf(url);
  const isKnown =
    p === LIBRARY_FILE_ROUTE ||
    p === LIBRARY_TRANSCODE_PLAYLIST_ROUTE ||
    p === LIBRARY_TRANSCODE_SEGMENT_ROUTE;
  if (!isKnown) return null;
  const q = url.indexOf('?');
  if (q < 0) return null;
  const raw = new URLSearchParams(url.slice(q + 1)).get('path');
  return raw && raw.trim() ? raw.trim() : null;
}

export interface TranscodePlaylistInput {
  /** 媒体库相对路径 */
  relPath: string;
  /** 媒体时长（秒，ffprobe 探测得到） */
  durationSeconds: number;
  /** 帧率（用于计算每段精确时长；缺省按默认片长算） */
  fps?: number;
  /** 签名过期时间戳（毫秒）与签名 */
  exp: number | string;
  sig: string;
  /** 分片时长（秒），缺省用默认值 */
  segmentSeconds?: number;
  /** 选中的音轨序号（对应 LibraryAudioTrack.ordinal；缺省/0 用第一路音轨） */
  audioOrdinal?: number;
  /**
   * 硬烧进画面的位图字幕流索引（ffprobe 绝对流索引，即字幕 id `e:<index>` 的 index；
   * 缺省/undefined 表示不烧录）。带此参数时每个分片 URL 带 `sub=<index>`。
   */
  burnSubStream?: number;
}

/**
 * 生成 VOD 型 HLS 播放列表（静态：所有分片一次列全）。
 *
 * 用 VOD 而不是 EVENT：hls.js 见到 ENDLIST 就按点播处理（可自由拖动、不反复拉列表）；
 * 分片本身仍是**按需**在请求时才转码（见 service），没看过的分段不会浪费 CPU。
 *
 * 音轨切换：`audioOrdinal > 0` 时每个分片 URL 带 `audio=<ordinal>`，分片路由据此
 * 只把该音轨转成 AAC（缓存目录也按音轨分开，互不覆盖）。
 *
 * 时长未知（<=0）返回 null，由调用方回退到直连地址。
 */
export function buildTranscodePlaylist(input: TranscodePlaylistInput): string | null {
  const dur = Number(input.durationSeconds);
  const seg = clampSegmentSeconds(input.segmentSeconds);
  const count = transcodeSegmentCount(dur, input.fps, seg);
  if (!count) return null;
  const lines: string[] = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    `#EXT-X-TARGETDURATION:${Math.ceil(transcodeSegmentDuration(input.fps, seg))}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
  ];
  for (let i = 0; i < count; i += 1) {
    lines.push(`#EXTINF:${transcodeSegmentDurationAt(i, dur, input.fps, seg).toFixed(3)},`);
    lines.push(
      libraryTranscodeSegmentUrl(
        input.relPath,
        i,
        input.exp,
        input.sig,
        input.audioOrdinal,
        input.burnSubStream
      )
    );
  }
  lines.push('#EXT-X-ENDLIST');
  return lines.join('\n') + '\n';
}

/** 从查询参数解析分片号（非负整数）；非法返回 null */
export function parseTranscodeSegment(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 0) return null;
  return n;
}
