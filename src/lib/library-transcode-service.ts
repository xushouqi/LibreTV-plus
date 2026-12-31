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
  transcodeSegmentCount,
  transcodeSegmentDuration,
  transcodeSegmentStart,
  type LibraryMediaCodecs,
  type TranscodeProfile,
} from './library-transcode';
import { signLibraryFile } from './library-sign';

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
  /** 正在转码的分片号 → Promise（同一分片并发请求合并） */
  inflight: Map<number, Promise<void>>;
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

/** 该相对路径对应的分片缓存目录（绝对路径） */
export function transcodeFileDir(relPath: string, tmpDir?: string): string {
  return path.join(transcodeCacheDir(tmpDir), transcodeCacheKey(relPath));
}

/** 单分片产物文件路径 */
export function transcodeSegmentFile(relPath: string, seg: number, tmpDir?: string): string {
  return path.join(transcodeFileDir(relPath, tmpDir), `seg_${seg}.ts`);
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
  codec_type?: string;
  codec_name?: string;
  profile?: string;
  pix_fmt?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  duration?: string;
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

/** 把 ffprobe JSON 转成 LibraryMediaCodecs */
export function parseFfprobeJson(raw: string): LibraryMediaCodecs | null {
  let data: FfprobeResult;
  try {
    data = JSON.parse(raw) as FfprobeResult;
  } catch {
    return null;
  }
  const streams = Array.isArray(data.streams) ? data.streams : [];
  const v = streams.find((s) => s.codec_type === 'video');
  const a = streams.find((s) => s.codec_type === 'audio');
  if (!v && !a) return null;
  const durRaw = data.format?.duration ?? v?.duration ?? undefined;
  const dur = durRaw !== undefined ? parseFloat(String(durRaw)) : NaN;
  const info: LibraryMediaCodecs = {
    vcodec: v?.codec_name?.toLowerCase(),
    profile: v?.profile,
    pixFmt: v?.pix_fmt,
    acodec: a?.codec_name?.toLowerCase(),
    durationSeconds: Number.isFinite(dur) && dur > 0 ? dur : undefined,
    fps: parseFrameRate(v?.avg_frame_rate) ?? parseFrameRate(v?.r_frame_rate),
    width: v?.width,
    height: v?.height,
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
 * - `-map 0:v:0 -map 0:a:0? -sn -dn`：只取第一路视频与（可选）第一路音频，丢弃字幕/数据轨。
 */
export function buildTranscodeArgs(input: {
  absPath: string;
  outFile: string;
  startSeconds: number;
  durationSeconds: number;
  profile: TranscodeProfile;
  hasAudio: boolean;
}): string[] {
  const { absPath, outFile, startSeconds, durationSeconds, profile, hasAudio } = input;
  const args: string[] = [
    '-hide_banner',
    '-nostdin',
    '-y',
    '-loglevel', 'error',
    '-ss', startSeconds.toFixed(3),
    '-t', durationSeconds.toFixed(3),
    '-i', absPath,
    '-map', '0:v:0',
  ];
  if (hasAudio) args.push('-map', '0:a:0?');
  args.push(
    '-sn',
    '-dn',
    '-vf', `scale=-2:'min(${profile.maxHeight},ih)':flags=bicubic,format=yuv420p`,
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
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const sub = path.join(dir, ent.name);
      const segs = await fsp.readdir(sub).catch(() => [] as string[]);
      for (const s of segs) {
        if (!/^seg_\d+\.ts$/.test(s)) continue;
        const abs = path.join(sub, s);
        const st = await fsp.stat(abs).catch(() => null);
        if (!st?.isFile()) continue;
        total += st.size;
        files.push({ abs, size: st.size, mtimeMs: st.mtimeMs, dirKey: ent.name });
      }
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
 * 返回分片文件绝对路径；失败抛出带原因的错误。
 */
export async function ensureTranscodeSegment(
  relPath: string,
  seg: number
): Promise<string> {
  const cfg = getLibraryConfig();
  const absPath = resolveInsideRoot(cfg.root, relPath);
  const outDir = transcodeFileDir(relPath);
  const outFile = transcodeSegmentFile(relPath, seg);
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
  const pending = f.inflight.get(seg);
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
    const fps = codecs.fps;
    const segSeconds = getTranscodeSegmentSeconds();
    const segDur = transcodeSegmentDuration(fps, segSeconds);
    const count = transcodeSegmentCount(codecs.durationSeconds, fps, segSeconds);
    if (seg < 0 || seg >= count) throw new Error('分片号超出范围');
    const start = transcodeSegmentStart(seg, fps, segSeconds);
    const dur = Math.min(segDur, Math.max(0.1, codecs.durationSeconds - start));
    const profile = pickTranscodeProfile(codecs);
    const hasAudio = Boolean(codecs.acodec);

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
      f.inflight.delete(seg);
      touchFile(relPath);
    }
  })();
  f.inflight.set(seg, task);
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

export async function getTranscodeStatus(): Promise<TranscodeStatus> {
  const state = getState();
  const files: TranscodeStatus['files'] = [];
  for (const [relPath, f] of state.files) {
    const dir = transcodeFileDir(relPath);
    const segs = await fsp.readdir(dir).catch(() => [] as string[]);
    const count = segs.filter((s) => /^seg_\d+\.ts$/.test(s)).length;
    files.push({ path: relPath, segments: count, lastAccessAt: f.lastAccessAt });
  }
  // 缓存总占用（只统计 transcode 目录）
  let cacheBytes = 0;
  const root = transcodeCacheDir();
  const dirs = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const names = await fsp.readdir(path.join(root, d.name)).catch(() => [] as string[]);
    for (const n of names) {
      const st = await fsp.stat(path.join(root, d.name, n)).catch(() => null);
      if (st?.isFile()) cacheBytes += st.size;
    }
  }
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
