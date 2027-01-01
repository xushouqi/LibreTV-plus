import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { getLibraryConfig, resolveInsideRoot } from './library-config';
import { isLibraryMediaPath, normalizeLibraryRelPath } from './library-file';
import {
  clampSegmentSeconds,
  isDirectContainerExt,
  libraryMediaExt,
  libraryMediaNeedsTranscode,
  libraryTranscodePlaylistUrl,
  pickTranscodeProfile,
  TRANSCODE_BURN_PREROLL_SECONDS,
  transcodeSegmentCount,
  transcodeSegmentDuration,
  transcodeSegmentStart,
  validateBurnSubtitleStream,
  type LibraryAudioTrack,
  type LibraryEmbeddedSubtitle,
  type LibraryMediaCodecs,
  type TranscodeProfile,
} from './library-transcode';
import { signLibraryFile } from './library-sign';
import { isBitmapSubtitleCodec } from './library-subtitle';

/**
 * 媒体库「按需转码」执行层（方案 C）：
 *   - ffprobe 探测编码信息（进程内缓存，按 relPath + size + mtime 失效）；
 *   - 播放列表按需生成：分片 m3u8 的每个分片 URL 带签名（exp/sig 与文件签名同一密钥体系，
 *     域分离前缀 "library-file:"，与 /api/library/file 共用）；
 *   - 分片按需转码：播放到第 N 段才 spawn 一次 ffmpeg（输出 mpegts，PTS 用 output_ts_offset 对齐全片时间轴）；
 *   - 产物落盘 `<tmpDir>/transcode/<hash>/seg_<N>.ts`，同分片重复请求直接复用（秒开）；
 *   - 并发上限（默认 1，LIBRARY_TRANSCODE_CONCURRENCY 可调 1-4）：同一分片请求合并等待；
 *   - 空闲回收：单次请求的并发任务数降为 0 后 60 秒清理该文件的全部转码分片（LIBRARY_TRANSCODE_IDLE_SEC）；
 *   - 磁盘上限：启动时 / 定时按最久未访问清理（LIBRARY_TRANSCODE_CACHE_GB，默认 4GB）。
 *
 * 为什么「每分片一次 ffmpeg」而不是一个长进程流式输出：
 *   实测（NAS i5-4590）单分片独立转码 4s 约 1.7~4s（含 seek 与启动），与长进程吞吐相当；
 *   而独立分片可以「任意拖动/任意续播」直接转那一段，不需要从头跑，也不会因为用户关掉播放页
 *   留下一个跑几小时的僵尸进程。播放器按 HLS VOD 逐段拉取，正好一段一进程。
 */

/** ffprobe / ffmpeg 可执行文件（可被环境变量覆盖，便于测试与不同镜像） */
function ffprobeBin(): string {
  return (process.env.LIBRARY_FFPROBE_BIN || 'ffprobe').trim() || 'ffprobe';
}
function ffmpegBin(): string {
  return (process.env.LIBRARY_FFMPEG_BIN || 'ffmpeg').trim() || 'ffmpeg';
}

/** 转码分片缓存目录（<tmpDir>/transcode） */
export function transcodeCacheDir(tmpDir?: string): string {
  const base = tmpDir || getLibraryConfig().tmpDir;
  return path.join(base, 'transcode');
}

/** 默认空闲清理时间（秒）：无人访问 60 秒后清掉该文件的转码缓存 */
const DEFAULT_IDLE_SECONDS = 60;
/** 默认缓存磁盘上限（GB） */
const DEFAULT_CACHE_GB = 4;

/** 并发上限（LIBRARY_TRANSCODE_CONCURRENCY，1-4，默认 1） */
export function getTranscodeConcurrency(): number {
  const raw = parseInt(process.env.LIBRARY_TRANSCODE_CONCURRENCY || '', 10);
  if (!Number.isFinite(raw) || raw < 1) return 1;
  return Math.min(raw, 4);
}

/** 空闲回收时间（秒，LIBRARY_TRANSCODE_IDLE_SEC，最小 10） */
export function getTranscodeIdleSeconds(): number {
  const raw = parseInt(process.env.LIBRARY_TRANSCODE_IDLE_SEC || '', 10);
  if (!Number.isFinite(raw) || raw < 10) return DEFAULT_IDLE_SECONDS;
  return raw;
}

/** 缓存磁盘上限（GB，LIBRARY_TRANSCODE_CACHE_GB，最小 1） */
export function getTranscodeCacheGb(): number {
  const raw = parseFloat(process.env.LIBRARY_TRANSCODE_CACHE_GB || '');
  if (!Number.isFinite(raw) || raw < 1) return DEFAULT_CACHE_GB;
  return raw;
}

/** 当前生效的分片时长（秒，LIBRARY_TRANSCODE_SEGMENT_SECONDS，夹到 2-10） */
export function getTranscodeSegmentSeconds(): number {
  return clampSegmentSeconds(process.env.LIBRARY_TRANSCODE_SEGMENT_SECONDS);
}

// —— 进程内状态（globalThis，避免 Next 热重载/多路由实例各持一份） ——

interface ProbeCacheEntry {
  /** 缓存 key：relPath + 大小 + mtime，文件变了自动失效 */
  key: string;
  /** 探测结果；null 表示探测失败（下次请求会重试） */
  codecs: LibraryMediaCodecs | null;
  at: number;
}

interface TranscodeFileState {
  /** 最近一次被访问（任意分片请求）的时间 */
  lastAccessAt: number;
  /** 空闲清理定时器 */
  idleTimer?: ReturnType<typeof setTimeout>;
  /** 正在转码的分片 key（`<audioOrdinal>:<seg>`）→ Promise（同一分片并发请求合并） */
  inflight: Map<string, Promise<void>>;
}

interface TranscodeState {
  probe: Map<string, ProbeCacheEntry>;
  files: Map<string, TranscodeFileState>;
  /** 正在运行的 ffmpeg 进程数 */
  running: number;
  /** 等待队列（超过并发上限的转码请求在此排队） */
  queue: Array<() => void>;
  /** 已调度空闲回收清理 */
  sweeping: boolean;
  lastSweepAt: number;
}

const STATE_KEY = '__libretv_library_transcode__';

function getState(): TranscodeState {
  const g = globalThis as unknown as Record<string, TranscodeState | undefined>;
  if (!g[STATE_KEY]) {
    g[STATE_KEY] = {
      probe: new Map(),
      files: new Map(),
      running: 0,
      queue: [],
      sweeping: false,
      lastSweepAt: 0,
    };
  }
  return g[STATE_KEY]!;
}

/** 测试用：清空转码状态（模拟进程重启） */
export function resetLibraryTranscodeState(): void {
  const g = globalThis as unknown as Record<string, TranscodeState | undefined>;
  const state = g[STATE_KEY];
  if (state) {
    for (const f of state.files.values()) {
      if (f.idleTimer) clearTimeout(f.idleTimer);
    }
  }
  delete g[STATE_KEY];
}

/** 分片缓存子目录名：对 relPath 做稳定哈希（避免路径含特殊字符/过长） */
export function transcodeCacheKey(relPath: string): string {
  return crypto.createHash('sha1').update(relPath, 'utf8').digest('hex').slice(0, 16);
}

/**
 * 该相对路径对应的分片缓存目录（绝对路径）。
 * 音轨维度：`audioOrdinal > 0` 时放进 `<relHash>/a<ordinal>/` 子目录，
 * 第一路音轨（0）仍在 `<relHash>/` 根下（兼容历史缓存布局，不清理也不命中错）。
 * 烧录维度：`burnSubStream >= 0` 时再进一层 `s<流索引>/` 子目录（如 `<relHash>/a1/s2/`），
 * 同一音轨的不同字幕（以及不烧录的同音轨分片）互不覆盖。
 */
export function transcodeFileDir(
  relPath: string,
  tmpDir?: string,
  audioOrdinal = 0,
  burnSubStream?: number
): string {
  let dir = path.join(transcodeCacheDir(tmpDir), transcodeCacheKey(relPath));
  if (audioOrdinal > 0) dir = path.join(dir, `a${audioOrdinal}`);
  if (typeof burnSubStream === 'number' && Number.isInteger(burnSubStream) && burnSubStream >= 0) {
    dir = path.join(dir, `s${burnSubStream}`);
  }
  return dir;
}

/** 单分片产物文件路径（按音轨 / 烧录字幕分目录，互不覆盖） */
export function transcodeSegmentFile(
  relPath: string,
  seg: number,
  tmpDir?: string,
  audioOrdinal = 0,
  burnSubStream?: number
): string {
  return path.join(transcodeFileDir(relPath, tmpDir, audioOrdinal, burnSubStream), `seg_${seg}.ts`);
}

// —— ffprobe 探测 ——

/**
 * 执行子进程并收集 stdout/stderr（带超时；超时 kill）。
 * 不依赖 execFile 的 promisify：需要精确控制超时与错误信息。
 */
function runProcess(
  bin: string,
  args: string[],
  opts: { timeoutMs: number }
): Promise<{ ok: boolean; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ ok: false, stdout: '', stderr: err instanceof Error ? err.message : String(err), timedOut: false });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* 忽略 */
      }
    }, opts.timeoutMs);
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, stdout, stderr, timedOut });
    };
    child.stdout?.on('data', (d: Buffer) => {
      // 只保留最后 ~256KB，防异常输出撑爆内存
      if (stdout.length < 262144) stdout += d.toString('utf8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < 262144) stderr += d.toString('utf8');
    });
    child.on('error', (err) => {
      stderr += err.message;
      finish(false);
    });
    child.on('close', (code) => finish(code === 0));
  });
}

/** ffprobe 输出 JSON 里需要的字段 */
interface FfprobeStream {
  index?: number;
  codec_type?: string;
  codec_name?: string;
  profile?: string;
  pix_fmt?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  duration?: string;
  channels?: number;
  channel_layout?: string;
  sample_rate?: string | number;
  bit_rate?: string | number;
  disposition?: { default?: number; forced?: number; attached_pic?: number; [k: string]: number | undefined };
  tags?: Record<string, string>;
}
interface FfprobeResult {
  streams?: FfprobeStream[];
  format?: { duration?: string; format_name?: string };
}

/** 解析 ffprobe 帧率分数（"24000/1001" → 23.976） */
function parseFrameRate(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const m = /^(\d+)\/(\d+)$/.exec(raw.trim());
  if (m) {
    const num = Number(m[1]);
    const den = Number(m[2]);
    if (num > 0 && den > 0) {
      const v = num / den;
      return Number.isFinite(v) && v > 0 ? v : undefined;
    }
    return undefined;
  }
  const n = parseFloat(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** 流标签里取语言（ffprobe 的 tags.language；空/und 视为未知） */
function streamLanguage(s: FfprobeStream): string | undefined {
  const lang = (s.tags?.language || s.tags?.LANGUAGE || '').trim().toLowerCase();
  if (!lang || lang === 'und' || lang === 'unknown') return undefined;
  return lang;
}

/** 把 ffprobe JSON 转成 LibraryMediaCodecs */
export function parseFfprobeJson(raw: string): LibraryMediaCodecs | null {
  let data: FfprobeResult;
  try {
    data = JSON.parse(raw) as FfprobeResult;
  } catch {
    return null;
  }
  const streams = Array.isArray(data.streams) ? data.streams : [];
  // 视频流：跳过封面图流（attached_pic 的 mjpeg/png 不算视频轨）
  const findVideo = () =>
    streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  let v = findVideo();
  if (!v) v = streams.find((s) => s.codec_type === 'video');
  const audioStreams = streams.filter((s) => s.codec_type === 'audio');
  const a = audioStreams[0];
  const subStreams = streams.filter((s) => s.codec_type === 'subtitle');
  if (!v && audioStreams.length === 0 && subStreams.length === 0) return null;
  const durRaw = data.format?.duration ?? v?.duration ?? undefined;
  const dur = durRaw !== undefined ? parseFloat(String(durRaw)) : NaN;

  const audioTracks: LibraryAudioTrack[] = audioStreams.map((s, ordinal) => ({
    index: typeof s.index === 'number' ? s.index : ordinal,
    ordinal,
    codec: s.codec_name?.toLowerCase(),
    channels: typeof s.channels === 'number' && s.channels > 0 ? s.channels : undefined,
    channelLayout: s.channel_layout || undefined,
    sampleRate: Number(s.sample_rate) > 0 ? Number(s.sample_rate) : undefined,
    bitrate: Number(s.bit_rate) > 0 ? Number(s.bit_rate) : undefined,
    language: streamLanguage(s),
    title: (s.tags?.title || s.tags?.TITLE || '').trim() || undefined,
    isDefault: s.disposition?.default === 1,
  }));

  const subtitleTracks: LibraryEmbeddedSubtitle[] = subStreams.map((s, ordinal) => {
    const codec = (s.codec_name || '').toLowerCase();
    return {
      index: typeof s.index === 'number' ? s.index : ordinal,
      codec,
      language: streamLanguage(s),
      title: (s.tags?.title || s.tags?.TITLE || '').trim() || undefined,
      isDefault: s.disposition?.default === 1,
      isForced: s.disposition?.forced === 1,
      bitmap: isBitmapSubtitleCodec(codec),
    };
  });

  const info: LibraryMediaCodecs = {
    vcodec: v?.codec_name?.toLowerCase(),
    profile: v?.profile,
    pixFmt: v?.pix_fmt,
    acodec: a?.codec_name?.toLowerCase(),
    durationSeconds: Number.isFinite(dur) && dur > 0 ? dur : undefined,
    fps: parseFrameRate(v?.avg_frame_rate) ?? parseFrameRate(v?.r_frame_rate),
    width: v?.width,
    height: v?.height,
    audioTracks,
    subtitleTracks,
  };
  return info;
}

/**
 * 探测媒体库文件的编码信息（带缓存：relPath + size + mtime 不变则不重复 probe）。
 * 探测失败返回 null（不缓存失败，下次再试）。超时 8 秒（大文件/MKV 索引可能略慢）。
 */
export async function probeLibraryMedia(relPath: string): Promise<LibraryMediaCodecs | null> {
  const root = getLibraryConfig().root;
  let absPath: string;
  try {
    absPath = resolveInsideRoot(root, relPath);
  } catch {
    return null;
  }
  const stat = await fsp.stat(absPath).catch(() => null);
  if (!stat?.isFile()) return null;
  const key = `${stat.size}:${Math.floor(stat.mtimeMs)}`;
  const state = getState();
  const cached = state.probe.get(relPath);
  if (cached && cached.key === key) return cached.codecs;

  const res = await runProcess(
    ffprobeBin(),
    [
      '-v', 'error',
      '-print_format', 'json',
      '-show_streams',
      '-show_format',
      absPath,
    ],
    { timeoutMs: 8000 }
  );
  const codecs = res.ok ? parseFfprobeJson(res.stdout) : null;
  if (codecs) {
    state.probe.set(relPath, { key, codecs, at: Date.now() });
    // 防缓存无限增长：最多保留 2000 条（简单淘汰最早的）
    if (state.probe.size > 2000) {
      const firstKey = state.probe.keys().next().value;
      if (firstKey) state.probe.delete(firstKey);
    }
  }
  return codecs;
}

/**
 * 判断该媒体库文件是否需要转码（探测失败且是 mp4 时返回 false，走旧直连）。
 * 结果里带探测信息，调用方可复用（如取时长/帧率）。
 */
export async function getLibraryMediaDecision(
  relPath: string
): Promise<{ needsTranscode: boolean; codecs: LibraryMediaCodecs | null }> {
  const ext = libraryMediaExt(relPath);
  // 非 mp4 容器（mkv/webm/avi/ts）一律要转码，不必探测（省掉一次 ffprobe，浏览上百个 mkv 不阻塞）
  if (ext && !isDirectContainerExt(ext)) return { needsTranscode: true, codecs: null };
  const codecs = await probeLibraryMedia(relPath);
  return { needsTranscode: libraryMediaNeedsTranscode(codecs, relPath), codecs };
}

/**
 * 生成「实际播放地址」：
 *   - 需要转码（HEVC/AC-3/MKV/非 mp4 容器等）→ 带签名的转码播放列表地址（.m3u8）；
 *   - 否则 → 原样返回直连地址（/api/library/file?path=...，调用方已按自己的格式拼好）。
 *
 * 非 mp4 容器（mkv 等）直接签发转码地址、不做 ffprobe：列表下发后到播放列表请求时才探测时长，
 * 这样浏览含 500+ mkv 的媒体库不会因为逐个 ffprobe 拖慢几十秒。
 * mp4 需要探测编码才能决定直连还是转码（探测失败按旧行为直连）。
 *
 * 签名有效期默认 6 小时（LIBRARY_SIGN_MAX_TTL_SEC）—— 转码播放列表是点播播放，
 * 拖到最后一小时也别因为签名过期导致分片 401；列表内的分片 URL 复用同一 exp/sig。
 */
export async function resolveLibraryPlaybackUrl(
  relPath: string,
  fallbackFileUrl: string,
  opts?: { ttlSeconds?: number; nowMs?: number }
): Promise<string> {
  const ext = libraryMediaExt(relPath);
  if (ext && !isDirectContainerExt(ext)) {
    // 非 mp4 容器：直接签发（不探测）；探测失败时播放列表路由会报错，播放器可回退直连
    return buildSignedLibraryTranscodePlaylistUrl(relPath, opts);
  }
  const { needsTranscode, codecs } = await getLibraryMediaDecision(relPath);
  if (!needsTranscode) return fallbackFileUrl;
  // 拿不到时长（探测失败）→ 无法生成播放列表，回退直连（让播放器按旧逻辑尝试）
  if (!codecs?.durationSeconds || codecs.durationSeconds <= 0) return fallbackFileUrl;
  return buildSignedLibraryTranscodePlaylistUrl(relPath, opts);
}

/** 签发转码播放列表地址（供 resolveLibraryPlaybackUrl 与测试/其它调用点使用） */
export function buildSignedLibraryTranscodePlaylistUrl(
  relPath: string,
  opts?: { ttlSeconds?: number; nowMs?: number }
): string {
  const nowMs = opts?.nowMs ?? Date.now();
  // 播放列表签名有效期默认 6 小时（上限），足够一部电影从头拖到尾
  const ttl = Math.max(60, Math.min(opts?.ttlSeconds ?? 6 * 3600, 6 * 3600));
  const expiresAt = nowMs + ttl * 1000;
  const sig = signLibraryFile(relPath, expiresAt);
  if (!sig) throw new Error('服务器未配置签名密钥（PASSWORD / PROXY_SECRET）');
  return libraryTranscodePlaylistUrl(relPath, expiresAt, sig);
}

// —— 分片转码执行 ——

/** 正在运行的任务数达到上限时排队等待 */
function acquireSlot(): Promise<void> {
  const state = getState();
  if (state.running < getTranscodeConcurrency()) {
    state.running += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    state.queue.push(() => {
      state.running += 1;
      resolve();
    });
  });
}

/** 释放一个并发槽并唤醒队首等待者 */
function releaseSlot(): void {
  const state = getState();
  state.running = Math.max(0, state.running - 1);
  const next = state.queue.shift();
  if (next) next();
}

/** 单次分片转码超时（毫秒；4K 源最慢 ~15s，给 60s 余量；LIBRARY_TRANSCODE_TIMEOUT_MS 可调） */
function getTranscodeTimeoutMs(): number {
  const raw = parseInt(process.env.LIBRARY_TRANSCODE_TIMEOUT_MS || '', 10);
  if (Number.isFinite(raw) && raw >= 5000) return raw;
  return 60_000;
}

/**
 * 构造 ffmpeg 参数（纯函数，便于单测断言参数）。
 *
 * 关键点（NAS 实测）：
 * - `-ss T -t dur -i SRC`：输入端 seek 到 T（对 MKV 也能准确 seek），只解码 4 秒；
 * - `-vf scale=-2:'min(H,ih)':flags=bicubic,format=yuv420p`：按档位限制高度、统一 8bit 4:2:0；
 * - `-force_key_frames` 不需要（单分片起始帧即 IDR）；
 * - `-muxdelay 0 -muxpreload 0 -output_ts_offset T`：让首帧 PTS 精确等于 T（实测 100.000000）；
 *   段与段首尾相接，hls.js / ExoPlayer 的时间轴与播放列表 EXTINF 一致；
 * - `-map 0:v:0 -map 0:a:<audioOrdinal>? -sn -dn`：取第一路视频与**选中的音轨**
 *   （audioOrdinal 缺省 0 即第一路音频），丢弃字幕/数据轨（字幕由字幕接口单独提供）。
 *
 * 位图字幕硬烧录（burnSubStream >= 0，NAS 实测）：
 * - 主输入（0）参数**完全不变**（`-ss T -t dur -i SRC` + `-output_ts_offset T`），
 *   首帧 PTS 与不烧录时一模一样，段与段照常首尾相接；
 * - 另起一路字幕输入（1）：`-ss start-preroll -t dur+preroll -i SRC`，只取其字幕流作
 *   overlay 第二输入（`[1:<sub>]`，ffmpeg 自动按 sub2video 解码成 yuva420p 帧）；预滚是必须的——
 *   直接 `-ss T` 时 PGS/VobSub 解码器拿不到完整显示集，跨段字幕会解成全透明空帧；
 * - 字幕帧先用 `setpts=PTS-<preroll>/TB` 把时间轴拉回，再用 `scale2ref=w=iw:h=ih` 缩放到
 *   base 尺寸（字幕帧是源分辨率，base 已按档位降到 1080/720，不缩放会被裁掉），
 *   `overlay=eof_action=pass:shortest=0` 之后统一 `format=yuv420p`；
 * - 无音轨时字幕输入也要 `-an`/`-sn`（用 `-map` 明确只取所需流即可，不依赖默认选流）。
 */
export function buildTranscodeArgs(input: {
  absPath: string;
  outFile: string;
  startSeconds: number;
  durationSeconds: number;
  profile: TranscodeProfile;
  hasAudio: boolean;
  /** 选中的音频流序号（`-map 0:a:<audioOrdinal>`；缺省 0） */
  audioOrdinal?: number;
  /** 硬烧进画面的位图字幕流索引（ffprobe 绝对流索引；缺省/负数表示不烧录） */
  burnSubStream?: number;
  /** 字幕输入预滚秒数（缺省 TRANSCODE_BURN_PREROLL_SECONDS） */
  burnPrerollSeconds?: number;
}): string[] {
  const { absPath, outFile, startSeconds, durationSeconds, profile, hasAudio } = input;
  const audioOrdinal =
    typeof input.audioOrdinal === 'number' && Number.isInteger(input.audioOrdinal) && input.audioOrdinal >= 0
      ? input.audioOrdinal
      : 0;
  const burnSub =
    typeof input.burnSubStream === 'number' && Number.isInteger(input.burnSubStream) && input.burnSubStream >= 0
      ? input.burnSubStream
      : -1;
  const args: string[] = [
    '-hide_banner',
    '-nostdin',
    '-y',
    '-loglevel', 'error',
    '-ss', startSeconds.toFixed(3),
    '-t', durationSeconds.toFixed(3),
    '-i', absPath,
  ];
  if (burnSub >= 0) {
    const preroll =
      typeof input.burnPrerollSeconds === 'number' && input.burnPrerollSeconds >= 0
        ? input.burnPrerollSeconds
        : TRANSCODE_BURN_PREROLL_SECONDS;
    const subStart = Math.max(0, startSeconds - preroll);
    const realPreroll = startSeconds - subStart;
    const subDuration = durationSeconds + realPreroll;
    args.push(
      '-ss', subStart.toFixed(3),
      '-t', subDuration.toFixed(3),
      '-i', absPath
    );
    args.push(
      '-map', '[v]',
      '-filter_complex',
      `[0:v:0]scale=-2:'min(${profile.maxHeight},ih)':flags=bicubic,format=yuv420p[base];` +
        `[1:${burnSub}]setpts=PTS-${realPreroll.toFixed(3)}/TB[sub];` +
        `[base][sub]scale2ref=w=iw:h=ih:flags=bilinear[bs][ss];` +
        `[bs][ss]overlay=eof_action=pass:shortest=0,format=yuv420p[v]`
    );
  } else {
    args.push('-map', '0:v:0');
  }
  if (hasAudio) args.push('-map', `0:a:${audioOrdinal}?`);
  if (burnSub >= 0) {
    // 字幕流已在 filter_complex 内消费，显式 -map 下不会自动选流；仅丢数据轨
    args.push('-dn');
  } else {
    args.push('-sn', '-dn');
    args.push('-vf', `scale=-2:'min(${profile.maxHeight},ih)':flags=bicubic,format=yuv420p`);
  }
  args.push(
    '-c:v', 'libx264',
    '-preset', profile.preset,
    '-crf', String(profile.crf),
    '-pix_fmt', 'yuv420p',
  );
  if (hasAudio) {
    args.push('-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '44100');
  } else {
    args.push('-an');
  }
  args.push(
    '-muxdelay', '0',
    '-muxpreload', '0',
    '-f', 'mpegts',
    '-output_ts_offset', startSeconds.toFixed(3),
    outFile
  );
  return args;
}

/** 确保分片缓存目录存在 */
async function ensureDir(dir: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true });
}

/** 文件访问登记 + 重置空闲清理计时器 */
function touchFile(relPath: string): void {
  const state = getState();
  let f = state.files.get(relPath);
  if (!f) {
    f = { lastAccessAt: Date.now(), inflight: new Map() };
    state.files.set(relPath, f);
  }
  f.lastAccessAt = Date.now();
  if (f.idleTimer) clearTimeout(f.idleTimer);
  const idleMs = getTranscodeIdleSeconds() * 1000;
  f.idleTimer = setTimeout(() => {
    void cleanupIdleFile(relPath);
  }, idleMs);
  // 空闲定时器不需要阻止进程退出
  if (typeof f.idleTimer === 'object' && 'unref' in f.idleTimer) {
    (f.idleTimer as { unref?: () => void }).unref?.();
  }
}

/** 清理单个文件的转码缓存（若期间又有访问则跳过） */
async function cleanupIdleFile(relPath: string): Promise<void> {
  const state = getState();
  const f = state.files.get(relPath);
  if (!f) return;
  if (f.inflight.size > 0) {
    // 还有转码在跑：等它结束再判（touchFile 会在完成时重置计时器）
    return;
  }
  const idleMs = getTranscodeIdleSeconds() * 1000;
  if (Date.now() - f.lastAccessAt < idleMs) {
    touchFile(relPath);
    return;
  }
  state.files.delete(relPath);
  if (f.idleTimer) clearTimeout(f.idleTimer);
  // 整个文件目录（含各音轨子目录 a1/a2 与历史根目录分片）一并回收
  const dir = transcodeFileDir(relPath);
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  console.info(`[LibreTV] 转码缓存空闲回收：${relPath}`);
}

/**
 * 磁盘上限清理：超过 LIBRARY_TRANSCODE_CACHE_GB 时按 mtime 从旧到新删分片文件
 * （正在转码的文件目录跳过）。最多每 5 分钟检查一次。
 */
async function sweepCacheIfNeeded(): Promise<void> {
  const state = getState();
  if (state.sweeping) return;
  if (Date.now() - state.lastSweepAt < 5 * 60 * 1000) return;
  state.lastSweepAt = Date.now();
  state.sweeping = true;
  try {
    const dir = transcodeCacheDir();
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    if (entries.length === 0) return;
    const limitBytes = getTranscodeCacheGb() * 1024 ** 3;
    let total = 0;
    const files: Array<{ abs: string; size: number; mtimeMs: number; dirKey: string }> = [];
    // 遍历两级：<relHash>/seg_N.ts（第一路音轨）与 <relHash>/a<N>/seg_M.ts（其它音轨）
    const collectDir = async (sub: string, dirKey: string) => {
      const segs = await fsp.readdir(sub, { withFileTypes: true }).catch(() => []);
      for (const ent of segs) {
        const abs = path.join(sub, ent.name);
        if (ent.isDirectory()) {
          await collectDir(abs, dirKey);
          continue;
        }
        if (!/^seg_\d+\.ts$/.test(ent.name)) continue;
        const st = await fsp.stat(abs).catch(() => null);
        if (!st?.isFile()) continue;
        total += st.size;
        files.push({ abs, size: st.size, mtimeMs: st.mtimeMs, dirKey });
      }
    };
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      await collectDir(path.join(dir, ent.name), ent.name);
    }
    if (total <= limitBytes) return;
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const activeKeys = new Set<string>();
    for (const [relPath, f] of state.files) {
      if (f.inflight.size > 0) activeKeys.add(transcodeCacheKey(relPath));
    }
    let freed = 0;
    for (const f of files) {
      if (total - freed <= limitBytes) break;
      if (activeKeys.has(f.dirKey)) continue;
      await fsp.rm(f.abs, { force: true }).catch(() => {});
      freed += f.size;
    }
    if (freed > 0) {
      console.info(`[LibreTV] 转码缓存超限清理：释放 ${(freed / 1024 / 1024).toFixed(1)} MB`);
    }
  } finally {
    state.sweeping = false;
  }
}

/**
 * 确保第 seg 个分片已生成（不存在则转码）。同一分片并发请求合并为一次转码。
 * audioOrdinal：选中的音轨序号（缺省 0 = 第一路音频）；>0 时产物落在独立音轨子目录，
 * 转码参数 `-map 0:a:<ordinal>` 只取该音轨。
 * burnSubStream：要硬烧进画面的位图字幕流索引（ffprobe 绝对流索引，可为 undefined）；
 * 带此参数时产物落在 `s<流索引>/` 子目录（互不覆盖），且会校验该流确实是位图字幕
 * （不存在/非位图分别抛出「字幕流超出范围」「该字幕流不是图片字幕」）。
 * 返回分片文件绝对路径；失败抛出带原因的错误。
 */
export async function ensureTranscodeSegment(
  relPath: string,
  seg: number,
  audioOrdinal = 0,
  burnSubStream?: number
): Promise<string> {
  const audio =
    typeof audioOrdinal === 'number' && Number.isInteger(audioOrdinal) && audioOrdinal >= 0
      ? audioOrdinal
      : 0;
  const burn =
    typeof burnSubStream === 'number' && Number.isInteger(burnSubStream) && burnSubStream >= 0
      ? burnSubStream
      : undefined;
  const cfg = getLibraryConfig();
  const absPath = resolveInsideRoot(cfg.root, relPath);
  const outDir = transcodeFileDir(relPath, undefined, audio, burn);
  const outFile = transcodeSegmentFile(relPath, seg, undefined, audio, burn);
  touchFile(relPath);

  // 已有产物：直接复用（同时刷新 mtime 供磁盘清理按最久未访问淘汰）
  const existing = await fsp.stat(outFile).catch(() => null);
  if (existing?.isFile() && existing.size > 0) {
    const now = new Date();
    await fsp.utimes(outFile, now, now).catch(() => {});
    return outFile;
  }

  const state = getState();
  const f = state.files.get(relPath) ?? { lastAccessAt: Date.now(), inflight: new Map() };
  if (!state.files.has(relPath)) state.files.set(relPath, f);
  const inflightKey = `${audio}:${burn === undefined ? '' : `s${burn}`}:${seg}`;
  const pending = f.inflight.get(inflightKey);
  if (pending) {
    await pending;
    // 等待期间可能已生成
    const st = await fsp.stat(outFile).catch(() => null);
    if (st?.isFile() && st.size > 0) return outFile;
    throw new Error('转码分片生成失败');
  }

  const task = (async () => {
    const codecs = await probeLibraryMedia(relPath);
    if (!codecs?.durationSeconds || codecs.durationSeconds <= 0) {
      throw new Error('无法探测媒体时长，不能转码');
    }
    if (burn !== undefined) {
      const check = validateBurnSubtitleStream(codecs, burn);
      if (!check.ok) {
        throw new Error(check.code === 'subtitle-not-found' ? '字幕流超出范围' : '该字幕流不是图片字幕');
      }
    }
    const fps = codecs.fps;
    const segSeconds = getTranscodeSegmentSeconds();
    const segDur = transcodeSegmentDuration(fps, segSeconds);
    const count = transcodeSegmentCount(codecs.durationSeconds, fps, segSeconds);
    if (seg < 0 || seg >= count) throw new Error('分片号超出范围');
    const audioCount = codecs.audioTracks?.length || (codecs.acodec ? 1 : 0);
    if (audio > 0 && audio >= audioCount) throw new Error('音轨号超出范围');
    const start = transcodeSegmentStart(seg, fps, segSeconds);
    const dur = Math.min(segDur, Math.max(0.1, codecs.durationSeconds - start));
    const profile = pickTranscodeProfile(codecs);
    const hasAudio = audioCount > 0;

    await ensureDir(outDir);
    await acquireSlot();
    const tmpFile = `${outFile}.tmp`;
    try {
      const args = buildTranscodeArgs({
        absPath,
        outFile: tmpFile,
        startSeconds: start,
        durationSeconds: dur,
        profile,
        hasAudio,
        audioOrdinal: audio,
        burnSubStream: burn,
      });
      const res = await runProcess(ffmpegBin(), args, { timeoutMs: getTranscodeTimeoutMs() });
      const st = await fsp.stat(tmpFile).catch(() => null);
      if (!res.ok || !st?.isFile() || st.size === 0) {
        await fsp.rm(tmpFile, { force: true }).catch(() => {});
        const reason = res.timedOut
          ? '转码超时'
          : (res.stderr.trim().split('\n').pop() || '未知错误').slice(0, 200);
        throw new Error(`转码失败：${reason}`);
      }
      await fsp.rename(tmpFile, outFile);
    } finally {
      releaseSlot();
      f.inflight.delete(inflightKey);
      touchFile(relPath);
    }
  })();
  f.inflight.set(inflightKey, task);
  await task;
  void sweepCacheIfNeeded().catch(() => {});
  return outFile;
}

/**
 * 启动 / 首次使用时清理转码缓存（进程重启后旧分片不应长期占用 /media 空间）。
 * 注意 library-service.ts 的启动清理会删掉 tmpDir 下所有非任务目录（包括 transcode），
 * 这里只是兜底（例如 LIBRARY_TMP_DIR 指向别处或清理被跳过时）。
 * 仅清临时目录下的 `transcode/`，不碰其它内容。
 */
export async function resetTranscodeCacheOnBoot(): Promise<void> {
  try {
    const dir = transcodeCacheDir();
    await fsp.rm(dir, { recursive: true, force: true });
  } catch {
    /* 忽略：目录不存在或无权限 */
  }
}

/**
 * 转码状态（供 /api/library/status 展示与排查）：
 *   activeFiles：当前有访问/转码的文件数；running：正在跑的 ffmpeg 数；queued：排队数；
 *   files：最近活跃文件的明细（路径、已生成分片数、最后访问时间）。
 */
export interface TranscodeStatus {
  concurrency: number;
  running: number;
  queued: number;
  activeFiles: number;
  /** 转码缓存占用（字节） */
  cacheBytes: number;
  /** 缓存磁盘上限（字节） */
  cacheLimitBytes: number;
  files: Array<{ path: string; segments: number; lastAccessAt: number }>;
}

/** 统计某文件转码目录下的分片总数（含各音轨子目录 a1/a2） */
async function countSegmentsRecursive(dir: string): Promise<number> {
  let count = 0;
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const ent of entries) {
    if (ent.isDirectory()) {
      count += await countSegmentsRecursive(path.join(dir, ent.name));
    } else if (/^seg_\d+\.ts$/.test(ent.name)) {
      count += 1;
    }
  }
  return count;
}

export async function getTranscodeStatus(): Promise<TranscodeStatus> {
  const state = getState();
  const files: TranscodeStatus['files'] = [];
  for (const [relPath, f] of state.files) {
    const dir = transcodeFileDir(relPath);
    const count = await countSegmentsRecursive(dir);
    files.push({ path: relPath, segments: count, lastAccessAt: f.lastAccessAt });
  }
  // 缓存总占用（只统计 transcode 目录，含各音轨子目录 a1/a2）
  const sizeRecursive = async (dir: string): Promise<number> => {
    let total = 0;
    const items = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const item of items) {
      const abs = path.join(dir, item.name);
      if (item.isDirectory()) {
        total += await sizeRecursive(abs);
      } else if (item.isFile()) {
        const st = await fsp.stat(abs).catch(() => null);
        if (st?.isFile()) total += st.size;
      }
    }
    return total;
  };
  const cacheBytes = await sizeRecursive(transcodeCacheDir());
  return {
    concurrency: getTranscodeConcurrency(),
    running: state.running,
    queued: state.queue.length,
    activeFiles: state.files.size,
    cacheBytes,
    cacheLimitBytes: getTranscodeCacheGb() * 1024 ** 3,
    files,
  };
}

/**
 * 为「已决定要转码」的文件生成播放列表内容（已带签名分片地址）。
 * 探测失败/时长未知返回 null。
 */
export async function buildSignedPlaylistForPath(input: {
  relPath: string;
  exp: string | number;
  sig: string;
  segmentSeconds?: number;
  audioOrdinal?: number;
  burnSubStream?: number;
}): Promise<string | null> {
  const codecs = await probeLibraryMedia(input.relPath);
  if (!codecs?.durationSeconds || codecs.durationSeconds <= 0) return null;
  const { buildTranscodePlaylist } = await import('./library-transcode');
  return buildTranscodePlaylist({
    relPath: input.relPath,
    durationSeconds: codecs.durationSeconds,
    fps: codecs.fps,
    exp: input.exp,
    sig: input.sig,
    segmentSeconds: input.segmentSeconds,
    audioOrdinal: input.audioOrdinal,
    burnSubStream: input.burnSubStream,
  });
}

/** 供路由复用的文件名/路径校验（白名单 + 根目录越界） */
export function resolveLibraryVideoPath(relPathRaw: string | null | undefined): {
  relPath: string;
  absPath: string;
} | null {
  const relPath = normalizeLibraryRelPath(relPathRaw);
  if (!relPath) return null;
  if (!isLibraryMediaPath(relPath)) return null;
  try {
    const absPath = resolveInsideRoot(getLibraryConfig().root, relPath);
    return { relPath, absPath };
  } catch {
    return null;
  }
}

/** 常量导出以便测试断言 */
export const TRANSCODE_CACHE_DIR_NAME = 'transcode';
