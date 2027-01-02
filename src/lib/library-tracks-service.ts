import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { getLibraryConfig, resolveInsideRoot } from './library-config';
import {
  isLibraryMediaPath,
  isLibrarySubtitleFileName,
  isSidecarSubtitleFileName,
  normalizeLibraryRelPath,
  videoStemOf,
} from './library-file';
import { signLibraryFile } from './library-sign';
import {
  LIBRARY_SUBTITLE_ROUTE,
  decodeSubtitleBytes,
  externalSubtitleId,
  parseSubtitleId,
  subtitleToVtt,
} from './library-subtitle';
import {
  buildAudioTrackItems,
  buildEmbeddedSubtitleItems,
  buildExternalSubtitleItems,
  mergeSubtitleTracks,
  type LibraryTracksManifest,
} from './library-tracks';
import { libraryTranscodePlaylistUrl } from './library-transcode';
import { probeLibraryMedia } from './library-transcode-service';

/**
 * 媒体库「音轨 / 字幕」执行层：
 *   - 轨道清单：ffprobe 探测多音轨 + 内嵌字幕流，扫描同目录同基名的外挂字幕文件；
 *   - 字幕内容：外挂字幕直接读文件（自动识别 UTF-8/UTF-16/GB18030）转 WebVTT；
 *     内嵌文本字幕用 ffmpeg 提取（`-map 0:<index> -f webvtt`）转 WebVTT；位图字幕不转文本，
 *     清单里给带 `sub=<流索引>` 的转码播放列表地址，由转码链路硬烧进画面（见 library-transcode-service）。
 *
 * 所有入口都先经 isLibraryMediaPath 白名单 + resolveInsideRoot 越界校验；
 * 外挂字幕文件名必须满足 isSidecarSubtitleFileName（同目录同基名 + 字幕扩展名），
 * 绝不按请求里的任意文件名读盘。
 */

/** ffmpeg 可执行文件（与转码服务同一个环境变量） */
function ffmpegBin(): string {
  return (process.env.LIBRARY_FFMPEG_BIN || 'ffmpeg').trim() || 'ffmpeg';
}

/**
 * 内嵌字幕提取超时（毫秒）。
 *
 * 小文件（剧集 mp4/mkv，1-3GB）通常 1-3s；但 ffmpeg 提取字幕必须顺着容器
 * 顺序扫完整份文件，4K 大 MKV（如 32GB）实测约 60s（~550MB/s），HDD 上更久。
 * 默认 30s 会让大文件必然 504（Web/安卓选中字幕后什么都不显示），故放宽到
 * 5 分钟；可用 LIBRARY_SUBTITLE_TIMEOUT_MS 覆盖（最小 3s）。
 */
export function getSubtitleTimeoutMs(): number {
  const raw = parseInt(process.env.LIBRARY_SUBTITLE_TIMEOUT_MS || '', 10);
  if (Number.isFinite(raw) && raw >= 3000) return raw;
  return 300_000;
}

function runFfmpeg(args: string[], timeoutMs: number): Promise<{ ok: boolean; stdout: Buffer; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    const chunks: Buffer[] = [];
    let stderr = '';
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(ffmpegBin(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ ok: false, stdout: Buffer.alloc(0), stderr: err instanceof Error ? err.message : String(err), timedOut: false });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* 忽略 */
      }
    }, timeoutMs);
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, stdout: Buffer.concat(chunks), stderr, timedOut });
    };
    child.stdout?.on('data', (d: Buffer) => chunks.push(d));
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < 65536) stderr += d.toString('utf8');
    });
    child.on('error', (err) => {
      stderr += err.message;
      finish(false);
    });
    child.on('close', (code) => finish(code === 0));
  });
}

/** 内存缓存（globalThis，随文件 mtime 失效） */
interface SubtitleCacheEntry {
  key: string;
  vtt: string;
  at: number;
}

interface SubtitleState {
  cache: Map<string, SubtitleCacheEntry>;
  /** 在途提取任务：同一 key 的并发请求共享一次 ffmpeg 扫描（32GB 大文件不能被重复扫多遍） */
  pending: Map<string, Promise<string>>;
}

const SUBTITLE_STATE_KEY = '__libretv_library_subtitle__';

function getSubtitleState(): SubtitleState {
  const g = globalThis as unknown as Record<string, SubtitleState | undefined>;
  if (!g[SUBTITLE_STATE_KEY]) g[SUBTITLE_STATE_KEY] = { cache: new Map(), pending: new Map() };
  return g[SUBTITLE_STATE_KEY]!;
}

/**
 * 带缓存 + 在途合并的字幕加载：命中缓存直接返回；同 key 请求在途时复用同一个
 * Promise；失败不缓存（可重试）。
 */
function loadCachedSubtitle(key: string, loader: () => Promise<string>): Promise<string> {
  const state = getSubtitleState();
  const cached = state.cache.get(key);
  if (cached) return Promise.resolve(cached.vtt);
  const inflight = state.pending.get(key);
  if (inflight) return inflight;
  const task: Promise<string> = loader().then(
    (vtt) => {
      putCache(key, vtt);
      state.pending.delete(key);
      return vtt;
    },
    (err) => {
      state.pending.delete(key);
      throw err;
    }
  );
  state.pending.set(key, task);
  return task;
}

function putCache(key: string, vtt: string): void {
  const cache = getSubtitleState().cache;
  cache.set(key, { key, vtt, at: Date.now() });
  if (cache.size > 300) {
    const first = cache.keys().next().value;
    if (first) cache.delete(first);
  }
}

/** 测试用：清空字幕缓存 */
export function resetLibrarySubtitleCache(): void {
  const g = globalThis as unknown as Record<string, SubtitleState | undefined>;
  delete g[SUBTITLE_STATE_KEY];
}

/** 清单里音轨 playbackUrl 的签发有效期：与浏览列表一致取 6 小时上限 */
const TRACKS_PLAYBACK_SIGN_TTL_MS = 6 * 3600 * 1000;

/**
 * 列出该视频文件的音轨与字幕清单。
 * opts.exp / opts.sig 存在时，给每条音轨生成带 audio 参数的转码播放列表地址
 * （与当前视频地址复用同一 exp/sig，不重新签发）；未带签名（例如直连
 * /api/library/file 的登录态播放）时由服务端签发一份 6 小时签名，
 * 保证客户端总能拿到可切换音轨的播放地址。
 */
export async function listLibraryTracks(
  relPath: string,
  opts?: { exp?: string | number | null; sig?: string | null }
): Promise<LibraryTracksManifest | null> {
  const codecs = await probeLibraryMedia(relPath);
  if (!codecs) return null;
  let exp: string | number | null = opts?.exp ?? null;
  let sig: string | null = opts?.sig ?? null;
  if (String(exp ?? '') === '' || !sig) {
    const expiresAt = Date.now() + TRACKS_PLAYBACK_SIGN_TTL_MS;
    const fresh = signLibraryFile(relPath, expiresAt);
    exp = fresh ? expiresAt : null;
    sig = fresh || null;
  }
  const hasSign = exp !== null && sig !== null;
  const audio = buildAudioTrackItems(codecs.audioTracks, (ordinal) =>
    hasSign
      ? libraryTranscodePlaylistUrl(relPath, exp as string | number, sig as string, ordinal)
      : undefined
  );
  // 位图字幕（PGS/VobSub 等）不能转 WebVTT：给每路生成带 sub=<流索引> 的转码播放列表地址，
  // 客户端选中后切到该地址由服务端硬烧进画面（文本字幕的 playbackUrl 不下发，仍走 /api/library/subtitle）
  const embedded = buildEmbeddedSubtitleItems(codecs.subtitleTracks, (streamIndex) =>
    hasSign
      ? libraryTranscodePlaylistUrl(relPath, exp as string | number, sig as string, 0, streamIndex)
      : undefined
  );
  const externalFiles = await listSidecarSubtitleFiles(relPath);
  const videoStem = videoStemOf(relPath.split('/').pop() || '');
  const external = buildExternalSubtitleItems(externalFiles, videoStem);
  return { audio, subtitles: mergeSubtitleTracks(external, embedded) };
}

/** 列出与视频同目录同基名的外挂字幕文件名（按文件名排序；不回传目录遍历结果给前端以外的用途） */
export async function listSidecarSubtitleFiles(relPath: string): Promise<string[]> {
  try {
    const absPath = resolveInsideRoot(getLibraryConfig().root, relPath);
    const dir = path.dirname(absPath);
    const fileName = path.basename(absPath);
    const videoStem = videoStemOf(fileName);
    const entries = await fsp.readdir(dir).catch(() => [] as string[]);
    const matched: string[] = [];
    for (const name of entries) {
      if (name.startsWith('.')) continue;
      if (!isLibrarySubtitleFileName(name)) continue;
      if (!isSidecarSubtitleFileName(name, videoStem)) continue;
      matched.push(name);
    }
    matched.sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
    return matched;
  } catch {
    return [];
  }
}

/**
 * 校验并解析「字幕后端」请求目标：
 * subId = `f:<文件名>`（外挂）或 `e:<流索引>`（内嵌）。
 * 外挂必须通过同目录同基名白名单校验（防任意文件读取）。
 */
export function resolveSubtitleTarget(
  videoRelPathRaw: string | null | undefined,
  subIdRaw: string | null | undefined
):
  | { relPath: string; absPath: string; kind: 'external'; fileName: string; absSub: string }
  | { relPath: string; absPath: string; kind: 'embedded'; streamIndex: number }
  | null {
  const relPath = normalizeLibraryRelPath(videoRelPathRaw);
  if (!relPath || !isLibraryMediaPath(relPath)) return null;
  const subId = parseSubtitleId(subIdRaw);
  if (!subId) return null;
  let absPath: string;
  try {
    absPath = resolveInsideRoot(getLibraryConfig().root, relPath);
  } catch {
    return null;
  }
  if (subId.kind === 'embedded') {
    return { relPath, absPath, kind: 'embedded', streamIndex: subId.streamIndex };
  }
  const fileName = subId.fileName;
  const videoStem = videoStemOf(relPath.split('/').pop() || '');
  if (!isSidecarSubtitleFileName(fileName, videoStem)) return null;
  const relDir = relPath.slice(0, relPath.length - (relPath.split('/').pop() || '').length);
  const subRel = `${relDir}${fileName}`;
  if (!isLibraryMediaPath(relPath) || subRel.includes('..')) return null;
  let absSub: string;
  try {
    absSub = resolveInsideRoot(getLibraryConfig().root, subRel);
  } catch {
    return null;
  }
  // 必须与视频在同一目录下（防文件名里藏奇怪字符）
  if (path.dirname(absSub) !== path.dirname(absPath)) return null;
  return { relPath, absPath, kind: 'external', fileName, absSub };
}

/** 把字幕后端要响应的资源类型固定为 WebVTT */
export const SUBTITLE_CONTENT_TYPE = 'text/vtt; charset=utf-8';

/**
 * 读取外挂字幕文件并转成 WebVTT（失败抛带中文原因的错误）。
 * 返回内容与缓存 key 信息。
 */
export async function loadExternalSubtitleVtt(absSub: string, fileName: string): Promise<string> {
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  const stat = await fsp.stat(absSub).catch(() => null);
  if (!stat?.isFile() || stat.size === 0) throw new Error('字幕文件不存在');
  if (stat.size > 8 * 1024 * 1024) throw new Error('字幕文件过大');
  const key = `ext:${absSub}:${stat.size}:${Math.floor(stat.mtimeMs)}`;
  return loadCachedSubtitle(key, async () => {
    const bytes = await fsp.readFile(absSub);
    const raw = decodeSubtitleBytes(bytes);
    return subtitleToVtt(ext, raw);
  });
}

/**
 * 提取内嵌字幕流转 WebVTT。
 * 每次请求都重新提取会较慢（需解复用该字幕流），按文件 mtime + 流索引缓存结果。
 */
export async function loadEmbeddedSubtitleVtt(
  absPath: string,
  relPath: string,
  streamIndex: number
): Promise<string> {
  const stat = await fsp.stat(absPath).catch(() => null);
  if (!stat?.isFile()) throw new Error('视频文件不存在');
  const key = `emb:${relPath}:${streamIndex}:${stat.size}:${Math.floor(stat.mtimeMs)}`;
  return loadCachedSubtitle(key, async () => {
    const args = [
      '-hide_banner',
      '-nostdin',
      '-loglevel', 'error',
      '-i', absPath,
      '-map', `0:${streamIndex}`,
      '-c:s', 'webvtt',
      '-f', 'webvtt',
      'pipe:1',
    ];
    const res = await runFfmpeg(args, getSubtitleTimeoutMs());
    if (res.timedOut) throw new Error('提取内嵌字幕超时');
    const text = res.stdout.toString('utf8').trim();
    if (!res.ok || !text) {
      if (/codec .* not supported|Subtitle encoding currently only possible from text to text/i.test(res.stderr)) {
        throw new Error('该内嵌字幕是图片字幕，暂不支持');
      }
      throw new Error('提取内嵌字幕失败');
    }
    return subtitleToVtt('vtt', text);
  });
}

/**
 * 统一取字幕 WebVTT：
 *   - 外挂 `f:<文件名>`：读同目录同基名字幕文件转 VTT；
 *   - 内嵌 `e:<流索引>`：校验该流确实是文本类字幕，ffmpeg 提取转 VTT。
 */
export async function getLibrarySubtitleVtt(
  videoRelPathRaw: string | null | undefined,
  subIdRaw: string | null | undefined
): Promise<{ vtt: string; kind: 'external' | 'embedded' }> {
  const target = resolveSubtitleTarget(videoRelPathRaw, subIdRaw);
  if (!target) throw new Error('非法的字幕请求');
  if (target.kind === 'external') {
    return { vtt: await loadExternalSubtitleVtt(target.absSub, target.fileName), kind: 'external' };
  }
  const codecs = await probeLibraryMedia(target.relPath);
  const stream = codecs?.subtitleTracks?.find((s) => s.index === target.streamIndex);
  if (!stream) throw new Error('内嵌字幕不存在');
  if (stream.bitmap) throw new Error('该内嵌字幕是图片字幕，暂不支持');
  return { vtt: await loadEmbeddedSubtitleVtt(target.absPath, target.relPath, target.streamIndex), kind: 'embedded' };
}

/** 生成带签名参数的字幕后端地址（复用文件签名体系，域前缀仍是 library-file: relPath） */
export function buildSignedLibrarySubtitleUrl(
  relPath: string,
  subId: string,
  exp: string | number,
  sig: string
): string {
  const params = new URLSearchParams();
  params.set('path', relPath);
  params.set('sub', subId);
  params.set('exp', String(exp));
  params.set('sig', sig);
  return `${LIBRARY_SUBTITLE_ROUTE}?${params.toString()}`;
}

/** 供测试/调用方复用：按当前时间给字幕 URL 签发 6 小时签名 */
export function signSubtitleUrl(
  relPath: string,
  subId: string,
  opts?: { ttlSeconds?: number; nowMs?: number }
): string {
  const nowMs = opts?.nowMs ?? Date.now();
  const ttl = Math.max(60, Math.min(opts?.ttlSeconds ?? 6 * 3600, 6 * 3600));
  const expiresAt = nowMs + ttl * 1000;
  const sig = signLibraryFile(relPath, expiresAt);
  if (!sig) throw new Error('服务器未配置签名密钥（PASSWORD / PROXY_SECRET）');
  return buildSignedLibrarySubtitleUrl(relPath, subId, expiresAt, sig);
}

/** 供解压/校验用：字幕 id 是否形如外挂（f:） */
export function isExternalSubtitleId(subIdRaw: string | null | undefined): boolean {
  const parsed = parseSubtitleId(subIdRaw);
  return parsed?.kind === 'external';
}

export { externalSubtitleId };
