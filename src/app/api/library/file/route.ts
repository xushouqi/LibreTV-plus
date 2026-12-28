import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { getLibraryConfig, isLibraryEnabled, resolveInsideRoot } from '@/lib/library-config';
import { isLibraryMediaPath, normalizeLibraryRelPath, parseByteRange } from '@/lib/library-file';
import { verifyLibraryFileSignature } from '@/lib/library-sign'; //xu 20261228 支持短期签名地址（投屏）
import { nodeToWebStream } from '@/lib/web-stream';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 媒体库本地视频文件读取（登录鉴权）：
 *   GET /api/library/file?path=tv/剧名 (2023)/Season 01/剧名 (2023) - S01E01.mp4
 *
 * 只允许读取 LIBRARY_ROOT 下 movies/tv/variety 三个媒体目录里的 .mp4（白名单），
 * 并做根目录越界校验；支持单区间 Range（206 / Accept-Ranges / Content-Range），
 * 供 <video> 拖动与断点续播。手动放进媒体库的文件同样可播。
 * 不能复用 /api/proxy：那个路由只接受 http(s) 目标、SSRF 拦截内网地址且有 8s 总超时。
 */
async function handleFile(req: Request, headOnly: boolean): Promise<Response> {
  /**
   * 鉴权：登录 Cookie 或短期签名二选一（2.25.22 / //xu 20261228 投屏）。
   * DLNA 电视拿不到 App 的登录 Cookie，由 /api/library/sign 签发带 exp+sig 的地址；
   * 无 Cookie 时校验签名（含有效期），不通过仍返回原 guarded 响应（401）。
   */
  const guarded = guardRequest(req);
  const url = new URL(req.url);
  const queryPath = normalizeLibraryRelPath(url.searchParams.get('path')); //xu 20261228 先规范化再验签，防编码差异
  if (guarded) {
    //xu 20261228 未登录时尝试签名校验（relPath 与签名绑定，必须一致）
    const signedOk = Boolean(queryPath) &&
      verifyLibraryFileSignature(
        queryPath as string,
        url.searchParams.get('exp'),
        url.searchParams.get('sig'),
      );
    if (!signedOk) return guarded;
  }
  if (!isLibraryEnabled()) return jsonError('服务器未启用媒体库入库（缺少 LIBRARY_ROOT 配置）', 503);

  const relPath = queryPath;
  if (!relPath) return jsonError('缺少文件路径参数 path', 400);

  let absPath: string;
  try {
    absPath = resolveInsideRoot(getLibraryConfig().root, relPath);
  } catch {
    return jsonError('非法的文件路径', 400);
  }

  // 白名单：LIBRARY_ROOT 下 movies/tv/variety 里的 .mp4（NFO/海报/隐藏目录/其它目录一律拒绝）
  if (!isLibraryMediaPath(relPath)) {
    return jsonError('该文件不在媒体库可播放范围内', 404);
  }

  let stat: fs.Stats;
  try {
    stat = await fsp.stat(absPath);
  } catch {
    return jsonError('媒体库文件不存在（可能已被删除或移动）', 404);
  }
  if (!stat.isFile()) return jsonError('目标不是文件', 400);

  const size = stat.size;
  const range = parseByteRange(req.headers.get('range'), size);
  const baseHeaders: Record<string, string> = {
    'Content-Type': 'video/mp4',
    'Accept-Ranges': 'bytes',
    'Last-Modified': new Date(stat.mtimeMs).toUTCString(),
    ETag: `"${size}-${Math.floor(stat.mtimeMs)}"`,
    'Cache-Control': 'private, max-age=0, must-revalidate',
  };

  if (range.kind === 'unsatisfiable') {
    return new NextResponse(null, {
      status: 416,
      headers: { ...baseHeaders, 'Content-Range': `bytes */${size}` },
    });
  }

  const start = range.kind === 'range' ? range.start : 0;
  const end = range.kind === 'range' ? range.end : Math.max(0, size - 1);
  const length = size === 0 ? 0 : end - start + 1;

  const headers: Record<string, string> = {
    ...baseHeaders,
    'Content-Length': String(length),
  };
  if (range.kind === 'range') {
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  const status = range.kind === 'range' ? 206 : 200;

  if (headOnly || length === 0) {
    return new NextResponse(null, { status, headers });
  }

  // 必须走带背压的转换（nodeToWebStream）：<video> 用 bytes=0- 整集拉流时，
  // 手写 on('data')→enqueue 无背压会把整集堆进内存，1GB+ 剧集直接把 768MB 容器打 OOM。
  // highWaterMark 取默认 8KB~64KB 级别，让读取随浏览器消费速度推进。
  const nodeStream = fs.createReadStream(absPath, { start, end });
  const webStream = nodeToWebStream(nodeStream, req.signal);

  return new NextResponse(webStream, { status, headers });
}

export async function GET(req: Request) {
  return handleFile(req, false);
}

export async function HEAD(req: Request) {
  return handleFile(req, true);
}
