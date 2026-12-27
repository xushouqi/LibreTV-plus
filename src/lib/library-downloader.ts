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

/**
 * 服务端整集下载器（Node 运行时）。
 *
 * 与浏览器端的 m3u8-downloader 同源逻辑（解析/广告过滤/AES 解密/TS→MP4 转封装），
 * 但保存目标换成磁盘文件流：
 *   - 全程流式写盘，不把整集聚合进内存（容器内存上限 768MB）；
 *   - 每个上游请求（清单/key/分片/直链）都先过 SSRF 校验并逐跳校验重定向；
 *   - HLS 支持**分片级断点续传**：解密后的 TS 分片按序号缓存到分段缓存目录，
 *     重试/进程重启后已落盘的分片直接跳过，不再整集重下（见 resolveSegmentCache）。
 *     缓存目录与输出同盘，由任务层（library-service）负责生命周期管理。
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
   * 目录里是「解密后」的 TS 分片 `000000.ts`、`000001.ts`…，外加 `meta.json` 指纹；
   * 指纹（播放列表 URL 哈希 + 分片总数 + 各分片 URL 哈希）不一致时视为换源，整目录作废重下。
   */
  segmentCacheDir?: string;
}

const MAX_SEGMENT_RETRIES = 3;
const PROBE_TIMEOUT_MS = 20_000;

/** 分段缓存元信息文件名 */
const SEGMENT_CACHE_META = 'meta.json';

/** 分段缓存指纹：播放列表 URL + 分片数 + 各分片 URL（含 key URI 与 IV）的哈希，防换源后误用旧分片 */
function segmentCacheFingerprint(url: string, segments: Array<{ url: string; key?: { uri: string; iv?: string } }>): string {
  const h = crypto.createHash('sha256');
  h.update(url);
  h.update('\n');
  for (const s of segments) {
    h.update(s.url);
    h.update('|');
    h.update(s.key?.uri || '');
    h.update('|');
    h.update(s.key?.iv || '');
    h.update('\n');
  }
  return h.digest('hex');
}

/**
 * 准备分段缓存目录：存在且指纹一致则复用（返回已缓存的分片数），
 * 否则清空重建。返回 `{ dir, metaOk, cached }`，调用方据此决定起始分片。
 */
async function prepareSegmentCache(
  dir: string,
  fingerprint: string,
  total: number
): Promise<{ reusable: boolean }> {
  try {
    const raw = await fsp.readFile(path.join(dir, SEGMENT_CACHE_META), 'utf8');
    const meta = JSON.parse(raw) as { fingerprint?: string; total?: number };
    if (meta.fingerprint === fingerprint && meta.total === total) return { reusable: true };
  } catch { /* 没有元信息或损坏 → 重建 */ }
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(
    path.join(dir, SEGMENT_CACHE_META),
    JSON.stringify({ fingerprint, total, createdAt: Date.now() }),
    'utf8'
  );
  return { reusable: false };
}

/** 分片缓存文件路径（6 位补零，字典序=数字序） */
function segmentCacheFile(dir: string, indexOneBased: number): string {
  return path.join(dir, `${String(indexOneBased).padStart(6, '0')}.ts`);
}

/** 读取已缓存分片；文件存在且非空即命中（写分片用 tmp+rename 原子落盘，不会出现半截文件） */
async function readCachedSegment(dir: string, indexOneBased: number): Promise<Uint8Array | null> {
  try {
    const file = segmentCacheFile(dir, indexOneBased);
    const buf = await fsp.readFile(file);
    return buf.length > 0 ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : null;
  } catch {
    return null;
  }
}

/** 原子写入缓存分片：先写 .tmp 再 rename，崩溃/中断不会留下半截分片 */
async function writeCachedSegment(dir: string, indexOneBased: number, data: Uint8Array): Promise<void> {
  const file = segmentCacheFile(dir, indexOneBased);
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

  const probeRes = await safeFetch(url, { Accept: '*/*' }, PROBE_TIMEOUT_MS, signal);
  if (!probeRes.ok) {
    await drain(probeRes);
    throw new Error(`源站返回 HTTP ${probeRes.status}，无法下载`);
  }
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
        const res = await safeFetch(target, { Accept: '*/*' }, PROBE_TIMEOUT_MS, signal);
        if (!res.ok) {
          await drain(res);
          throw new Error(`m3u8 拉取失败：HTTP ${res.status}`);
        }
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
    const keyRes = await safeFetch(keyConf.uri, { Accept: '*/*' }, PROBE_TIMEOUT_MS, signal);
    if (!keyRes.ok) {
      await drain(keyRes);
      throw new Error(`解密密钥加载失败：HTTP ${keyRes.status}`);
    }
    aesKeys.set(keyConf.uri, await keyRes.arrayBuffer());
  }

  // —— 分段缓存（分片级断点续传） ——
  // 缓存里存的是「已解密」的 TS 分片：重试/重启后直接跳过已完成分片，不重下也不重解密。
  const segCacheDir = opts.segmentCacheDir || `${outputFile}.segs`;
  const fingerprint = segmentCacheFingerprint(url, parsed.segments);
  await prepareSegmentCache(segCacheDir, fingerprint, total);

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
      // 已缓存（解密后）→ 直接复用，跳过下载与解密
      let data: Uint8Array | null = await readCachedSegment(segCacheDir, i);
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
        await writeCachedSegment(segCacheDir, i, data);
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
    await fsp.rename(partFile, outputFile);
    return { durationSeconds: parsed.totalDuration, kind: 'hls' };
  } catch (err) {
    await transmuxer.abort().catch(() => {});
    await fsp.rm(partFile, { force: true }).catch(() => {});
    throw err;
  }
}

/** 单测用：分片重试的独立入口 */
export { fetchSegmentWithRetry };
