import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseM3u8FromText } from './m3u8-parse';
import { collectSegmentKeys, decryptSegmentAtIndex } from './hls-crypto';
import { StreamingTransmuxer } from './mp4-transmuxer';
import { fetchWithSafeRedirects } from './fetch-utils';
import { indexFragmentedMp4, isFragmentedMp4File } from './mp4-indexer';

/**
 * 服务端整集下载器（Node 运行时）。
 *
 * 与浏览器端的 m3u8-downloader 同源逻辑（解析/广告过滤/AES 解密/TS→MP4 转封装），
 * 但保存目标换成磁盘文件流：
 *   - 全程流式写盘，不把整集聚合进内存（容器内存上限 768MB）；
 *   - 每个上游请求（清单/key/分片/直链）都先过 SSRF 校验并逐跳校验重定向；
 *   - HLS 支持**分片级断点续传**：解密后的 TS 分片按「分片 URL 的 sha1」缓存到分段缓存目录
 *     （`<sha1>.seg`），重试/进程重启后已落盘的分片直接跳过，不再整集重下。
 *     不能按清单下标或整份清单指纹缓存：实测 360 源每次拉清单都会随机插入/移动明文广告段，
 *     下标会漂移、清单指纹每次都变。缓存目录与输出同盘，由任务层（library-service）负责生命周期管理。
 */

export interface ServerDownloadProgress {
  current: number;
  total: number;
  percentage: number;
  status: 'downloading' | 'processing';
}

export interface ServerDownloadOptions {
  url: string;
  /** 输出 MP4 绝对路径（临时目录内） */
  outputFile: string;
  signal?: AbortSignal;
  segmentTimeoutMs?: number;
  onProgress?: (p: ServerDownloadProgress) => void;
  /**
   * 分段缓存目录（分片级断点续传）。缺省为 `<outputFile>.segs`。
   * 目录里是「解密后」的 TS 分片，文件名 = 分片 URL 的哈希（`<sha1>.seg`）。
   * 必须按分片 URL 索引而不是按下标：实测 360 源每次拉清单都会随机插入明文广告段，
   * 下标会漂移，按 URL 哈希才能跨重试复用（详见 segmentCacheKey 注释）。
   */
  segmentCacheDir?: string;
  /**
   * 索引化进度回调（0..1）：HLS 转封装完成后的 fMP4 → 标准 MP4 重写阶段。
   * 该阶段会再读写一遍整集文件（约 10 秒/GB），调用方据此把任务状态显示为「整理播放索引」。
   */
  onIndexProgress?: (ratio: number) => void;
}

const MAX_SEGMENT_RETRIES = 3;
const PROBE_TIMEOUT_MS = 20_000;
/**
 * 元数据请求（主清单 / 子清单 / 解密 key）的最大尝试次数。
 *
 * 此前这三类请求都只发一次：实测 360 源（vod1.maowushi.com）会间歇性返回
 * HTTP 504 或响应超时，一次抖动就让整集任务直接失败（报「源站返回 HTTP 504」
 * 或「播放列表解析失败：m3u8 拉取失败：HTTP 504」）；而分片下载早有 3 次退避重试。
 * 现与分片同口径：5xx / 408 / 429 与连接层错误、单次超时可重试，4xx 立即失败。
 */
const MAX_META_RETRIES = 3;

/**
 * 分片级缓存：**按分片 URL 哈希**索引（不是按清单下标）。
 * 实测 360 资源每次拉清单都会随机插入/移动 METHOD=NONE 明文广告段
 * （同一 URL 连拉 3 次得到 3 份不同清单，分片数 1530 或 1534、广告位置各不相同），
 * 按整份清单指纹或按下标缓存都会在重试时整目录失效。按「分片 URL」索引则
 * 广告随机插入也不影响：已下载的正片 URL 不变，重试直接复用；
 * 明文广告段会被 stripAdGroups 剔除，不会进入缓存。
 */
function segmentCacheKey(segmentUrl: string, keyUri: string | undefined, iv: string | undefined): string {
  return crypto.createHash('sha1').update(segmentUrl).update('|').update(keyUri || '').update('|').update(iv || '').digest('hex');
}

/** 缓存文件路径：按分片 URL 哈希命名，保证不同清单版本（广告位置变化）可以互相复用 */
function segmentCacheFile(dir: string, key: string): string {
  return path.join(dir, `${key}.seg`);
}

/** 清理不属于当前清单的旧缓存分片（换源/清单删段时避免目录无限增长） */
async function pruneSegmentCache(dir: string, keepKeys: Set<string>): Promise<void> {
  const entries = await fsp.readdir(dir).catch(() => [] as string[]);
  await Promise.all(
    entries
      .filter((name) => name.endsWith('.seg') || name.endsWith('.seg.tmp'))
      .filter((name) => !keepKeys.has(name.replace(/\.seg(\.tmp)?$/, '')))
      .map((name) => fsp.rm(path.join(dir, name), { force: true }).catch(() => {}))
  );
}

/** 读取已缓存分片（解密后 TS）；文件存在且非空即命中（写分片用 tmp+rename 原子落盘，不会出现半截文件） */
async function readCachedSegment(dir: string, key: string): Promise<Uint8Array | null> {
  try {
    const buf = await fsp.readFile(segmentCacheFile(dir, key));
    return buf.length > 0 ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : null;
  } catch {
    return null;
  }
}

/** 原子写入缓存分片：先写 .tmp 再 rename，崩溃/中断不会留下半截分片 */
async function writeCachedSegment(dir: string, key: string, data: Uint8Array): Promise<void> {
  const file = segmentCacheFile(dir, key);
  const tmp = `${file}.tmp`;
  await fsp.writeFile(tmp, data);
  await fsp.rename(tmp, file);
}

function isM3u8Text(text: string): boolean {
  return text.slice(0, 200).trimStart().startsWith('#EXTM3U');
}

/**
 * 带 SSRF 校验 + 超时的上游 fetch（逐跳重定向校验）。
 * timeoutMs 只覆盖「响应头到达」；读 body 时由调用方自己的 signal 兜底。
 */
async function safeFetch(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<Response> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const merged = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const { res } = await fetchWithSafeRedirects(url, { headers, signal: merged }, {});
  return res;
}

async function drain(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch { /* 忽略 */ }
}

/** 上游 5xx / 408 / 429 视为可重试的瞬时错误；其余 4xx 是确定性缺失，重试无意义 */
function isRetryableStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
}

/** 确定性 HTTP 错误（4xx 非 408/429）：直接抛出，不参与重试 */
class TerminalHttpError extends Error {}

/** 单次请求超时（AbortSignal.timeout 抛 TimeoutError / undici 超时文案） */
function isTimeoutFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === 'TimeoutError' || /aborted due to timeout|timed out/i.test(err.message);
}

/**
 * 元数据请求带退避重试（主清单 probe / 子清单 / 解密 key）。
 *
 * 与分片重试同样的判定：5xx/408/429 与连接层错误/单次超时可重试（退避 1s、2s）；
 * 4xx 立即失败；任务被取消或被总超时中断（signal aborted）立即中止、不重试。
 * 重试用尽仍超时则抛出中文的 `<超时文案>`，避免把英文 TimeoutError 直接透给任务列表。
 */
async function fetchMetaWithRetry(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  statusMessage: (status: number) => string,
  timeoutMessage: string
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < MAX_META_RETRIES; attempt++) {
    if (signal?.aborted) throw new Error('任务已取消');
    try {
      const res = await safeFetch(url, headers, timeoutMs, signal);
      if (res.ok) return res;
      const status = res.status;
      await drain(res);
      if (!isRetryableStatus(status)) throw new TerminalHttpError(statusMessage(status));
      lastErr = new Error(statusMessage(status));
    } catch (err) {
      if (err instanceof TerminalHttpError) throw err;
      if (signal?.aborted) throw new Error('任务已取消');
      lastErr = isTimeoutFailure(err) ? new Error(timeoutMessage) : err;
    }
    if (attempt < MAX_META_RETRIES - 1) {
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(timeoutMessage);
}

/** 分片下载：5xx/408/429 退避重试，其余 4xx 立即报错（源站缺失，重试无意义） */
async function fetchSegmentWithRetry(
  url: string,
  index: number,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<ArrayBuffer> {
  let lastErr: unknown;
  const referer = new URL(url).origin + '/';
  for (let attempt = 0; attempt < MAX_SEGMENT_RETRIES; attempt++) {
    if (signal?.aborted) throw new Error('任务已取消');
    try {
      const res = await safeFetch(url, { Accept: '*/*', Referer: referer }, timeoutMs, signal);
      if (res.ok) return await res.arrayBuffer();
      const retryable = res.status >= 500 || res.status === 408 || res.status === 429;
      await drain(res);
      if (!retryable) {
        throw new Error(`分片 ${index} 源站缺失（HTTP ${res.status}），该来源无法完整下载，建议更换来源`);
      }
      lastErr = new Error(`分片 ${index} 下载失败（HTTP ${res.status}）`);
    } catch (err) {
      if (err instanceof Error && err.message.includes('源站缺失')) throw err;
      if (signal?.aborted) throw new Error('任务已取消');
      lastErr = err;
    }
    if (attempt < MAX_SEGMENT_RETRIES - 1) {
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`分片 ${index} 下载失败（已重试 ${MAX_SEGMENT_RETRIES} 次）`);
}

/**
 * 下载一集到 outputFile。自动识别：
 *   - 直链 mp4：响应为 video/* 或 octet-stream（Content-Type 不可靠时回退看 URL 扩展名）→ 流式落盘；
 *   - 其余一律按 HLS 处理：读出文本 → 解析/广告过滤 → 分片下载/解密 → mux.js 流式转封装 MP4。
 *
 * 不支持：EXT-X-BYTERANGE、EXT-X-MAP（fMP4 分片）、非 AES-128 加密。
 */
export async function downloadToFile(
  opts: ServerDownloadOptions
): Promise<{ durationSeconds: number; kind: 'hls' | 'direct' }> {
  const { url, outputFile, signal } = opts;
  const segmentTimeoutMs = opts.segmentTimeoutMs ?? 20_000;
  const report = (p: ServerDownloadProgress) => opts.onProgress?.(p);

  const probeRes = await fetchMetaWithRetry(
    url,
    { Accept: '*/*' },
    PROBE_TIMEOUT_MS,
    signal,
    (status) => `源站返回 HTTP ${status}，无法下载`,
    '源站响应超时，无法下载'
  );
  const contentType = (probeRes.headers.get('content-type') || '').toLowerCase();

  // 明确是 m3u8 的话不走直链分支（有些 CDN 把 m3u8 也标成 octet-stream）
  const urlSaysM3u8 = /\.m3u8(\?|$)/i.test(url);
  const contentTypeSaysVideo =
    contentType.startsWith('video/') ||
    contentType.includes('octet-stream') ||
    contentType.includes('mp4');
  const urlSaysVideo = /\.(mp4|m4v|mov|mkv|webm|flv)(\?|$)/i.test(url);

  // —— 直链视频：流式落盘 ——
  if (!urlSaysM3u8 && (contentTypeSaysVideo || (contentType === '' && urlSaysVideo))) {
    if (!probeRes.body) throw new Error('源站响应为空');
    // .part.mp4：mux.js 未参与此分支，但保留 .mp4 结尾便于排查
    const partFile = `${outputFile}.part.mp4`;
    const ws = fs.createWriteStream(partFile);
    const nodeStream = Readable.fromWeb(probeRes.body as import('node:stream/web').ReadableStream);
    try {
      await pipeline(nodeStream, ws, { signal });
      await fsp.rename(partFile, outputFile);
    } catch (err) {
      await fsp.rm(partFile, { force: true }).catch(() => {});
      throw err;
    }
    report({ current: 1, total: 1, percentage: 100, status: 'downloading' });
    return { durationSeconds: 0, kind: 'direct' };
  }

  // —— HLS：读出清单文本 ——
  const rawText = await probeRes.text();
  if (!isM3u8Text(rawText)) {
    throw new Error(
      `无法识别的播放地址（不是 m3u8 也不是视频直链，Content-Type=${contentType || '未知'}）`
    );
  }

  let parsed;
  try {
    parsed = await parseM3u8FromText(rawText, url, undefined, {
      stripLeadAd: true,
      fetchText: async (target) => {
        const res = await fetchMetaWithRetry(
          target,
          { Accept: '*/*' },
          PROBE_TIMEOUT_MS,
          signal,
          (status) => `m3u8 拉取失败：HTTP ${status}`,
          'm3u8 拉取超时'
        );
        return res.text();
      },
    });
  } catch (err) {
    throw new Error(`播放列表解析失败：${err instanceof Error ? err.message : String(err)}`);
  }

  if (parsed.byterange) throw new Error('该集使用 BYTERANGE 分片，暂不支持入库');
  if (parsed.hasMap) throw new Error('该集为 fMP4（EXT-X-MAP）分片，暂不支持入库');
  // 按分片收集加密配置：METHOD=NONE 的明文分片不在内；逐段换源/换密钥也要支持
  const segmentKeys = collectSegmentKeys(parsed.segments);
  const unsupported = segmentKeys.find((k) => k.method !== 'AES-128');
  if (unsupported) {
    throw new Error(`不支持的加密方式：${unsupported.method}`);
  }

  const total = parsed.segments.length;
  report({ current: 0, total, percentage: 0, status: 'downloading' });

  // —— AES key 预取（按 key URI 去重；同样走 SSRF 校验） ——
  const aesKeys = new Map<string, ArrayBuffer>();
  for (const keyConf of segmentKeys) {
    const keyRes = await fetchMetaWithRetry(
      keyConf.uri,
      { Accept: '*/*' },
      PROBE_TIMEOUT_MS,
      signal,
      (status) => `解密密钥加载失败：HTTP ${status}`,
      '解密密钥加载超时'
    );
    aesKeys.set(keyConf.uri, await keyRes.arrayBuffer());
  }

  // —— 分段缓存（分片级断点续传） ——
  // 缓存里存的是「已解密」的 TS 分片，按分片 URL 哈希索引（广告位置每次拉清单都可能变）。
  const segCacheDir = opts.segmentCacheDir || `${outputFile}.segs`;
  await fsp.mkdir(segCacheDir, { recursive: true });
  const segKeys = parsed.segments.map((seg) => segmentCacheKey(seg.url, seg.key?.uri, seg.key?.iv));
  // 清掉不属于本次清单的旧缓存（换源/删段）；顺手清掉上次残留的 .tmp
  await pruneSegmentCache(segCacheDir, new Set(segKeys));

  // —— 下载并流式转封装 ——
  // 临时文件必须 .mp4 结尾：mux.js 的 Transmuxer 不校验扩展名，但 mp4box 风格工具链按扩展名判断；
  // 统一用 <name>.part.mp4 再原子改名为最终文件。
  const partFile = `${outputFile}.part.mp4`;
  const fileHandle = await fsp.open(partFile, 'w');
  const writer = {
    write: async (data: Uint8Array) => {
      await fileHandle.write(data);
    },
    close: async () => {
      await fileHandle.sync();
      await fileHandle.close();
    },
    abort: async () => {
      await fileHandle.close().catch(() => {});
    },
  };
  const transmuxer = new StreamingTransmuxer(writer, { durationSeconds: parsed.totalDuration });

  try {
    let reusedCount = 0;
    for (let i = 1; i <= total; i++) {
      const segment = parsed.segments[i - 1];
      const segKey = segKeys[i - 1];
      // 已缓存（解密后）→ 直接复用，跳过下载与解密
      let data: Uint8Array | null = await readCachedSegment(segCacheDir, segKey);
      if (data) {
        reusedCount += 1;
      } else {
        const buffer = await fetchSegmentWithRetry(segment.url, i, segmentTimeoutMs, signal);
        // 只有该分片自己带 KEY（AES-128 段）才解密；METHOD=NONE 的明文段（广告等）
        // 保持原样推送——不能按整份清单的 aesConf 对所有分片一刀切
        if (segment.key) {
          const aesKey = aesKeys.get(segment.key.uri);
          if (!aesKey) throw new Error(`分片 ${i} 缺少对应的解密密钥（${segment.key.uri}）`);
          data = new Uint8Array(
            await decryptSegmentAtIndex(buffer, aesKey, segment.key.iv, parsed.mediaSequence, i - 1)
          );
        } else {
          data = new Uint8Array(buffer);
        }
        // 先写缓存（原子 rename）再推送转封装：推送失败/进程被杀也能续传
        await writeCachedSegment(segCacheDir, segKey, data);
      }
      if (signal?.aborted) throw new Error('任务已取消');
      await transmuxer.pushAndTransmux(data);
      report({
        current: i,
        total,
        percentage: Math.round((i / total) * 100),
        status: 'downloading',
      });
    }
    if (reusedCount > 0) {
      console.info(`[LibreTV] 入库续传：${reusedCount}/${total} 个分片命中缓存，仅下载剩余 ${total - reusedCount} 片`);
    }
    report({ current: total, total, percentage: 100, status: 'processing' });
    await transmuxer.finish();

    // —— 索引化：mux.js 产出的是 fMP4（moof/mdat 分片、无样本索引），
    // Chrome 必须顺序扫描全文件才能起播（实测 964MB 局域网要 ~18s、1400+ Range 请求，外网直接播不出来）。
    // 这里把它重写成标准 faststart 单 mdat MP4（moov 带 stbl 索引），重写完成前不改名。
    if (await isFragmentedMp4File(partFile)) {
      await indexFragmentedMp4(partFile, `${partFile}.indexed.mp4`, {
        signal,
        onProgress: opts.onIndexProgress ? (p) => opts.onIndexProgress?.(p.ratio) : undefined,
      });
      // 用索引化后的成品替换掉分片文件（同目录 rename 原子）
      await fsp.rm(partFile, { force: true }).catch(() => {});
      await fsp.rename(`${partFile}.indexed.mp4`, partFile);
    }

    await fsp.rename(partFile, outputFile);
    return { durationSeconds: parsed.totalDuration, kind: 'hls' };
  } catch (err) {
    await transmuxer.abort().catch(() => {});
    await fsp.rm(partFile, { force: true }).catch(() => {});
    await fsp.rm(`${partFile}.indexed.mp4`, { force: true }).catch(() => {});
    await fsp.rm(`${partFile}.indexed.mp4.tmp`, { force: true }).catch(() => {});
    throw err;
  }
}

/** 单测用：分片重试的独立入口 */
export { fetchSegmentWithRetry };
