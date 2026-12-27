import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { getLibraryConfig, isLibraryEnabled, resolveInsideRoot } from '@/lib/library-config';
import {
  isLibraryPosterPath,
  libraryPosterContentType,
  normalizeLibraryRelPath,
} from '@/lib/library-file';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 媒体库本地封面读取（登录鉴权）：
 *   GET /api/library/poster?path=tv/剧名 (2023)/poster.jpg
 *
 * 只允许读取 LIBRARY_ROOT 下 movies/tv/variety 目录里的 poster/folder 图片
 * （jpg/jpeg/png/webp，至少 3 段路径），并做根目录越界校验。
 * 本地封面只在入库/手动整理时存在；无本地封面时前端回退到任务 meta 的外链封面或占位图。
 */
async function handlePoster(req: Request, headOnly: boolean): Promise<Response> {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  if (!isLibraryEnabled()) return jsonError('服务器未启用媒体库（缺少 LIBRARY_ROOT 配置）', 503);

  const relPath = normalizeLibraryRelPath(new URL(req.url).searchParams.get('path'));
  if (!relPath) return jsonError('缺少文件路径参数 path', 400);

  let absPath: string;
  try {
    absPath = resolveInsideRoot(getLibraryConfig().root, relPath);
  } catch {
    return jsonError('非法的文件路径', 400);
  }

  if (!isLibraryPosterPath(relPath)) {
    return jsonError('该文件不在媒体库封面白名单范围内', 404);
  }
  const contentType = libraryPosterContentType(relPath);
  if (!contentType) return jsonError('不支持的封面格式', 404);

  let stat: fs.Stats;
  try {
    stat = await fsp.stat(absPath);
  } catch {
    return jsonError('封面文件不存在', 404);
  }
  if (!stat.isFile() || stat.size === 0) return jsonError('封面文件不存在', 404);

  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'Content-Length': String(stat.size),
    'Last-Modified': new Date(stat.mtimeMs).toUTCString(),
    ETag: `"${stat.size}-${Math.floor(stat.mtimeMs)}"`,
    // 海报变化很少：私有长期缓存 + revalidate 交给 ETag/If-None-Match
    'Cache-Control': 'private, max-age=3600, must-revalidate',
  };
  if (headOnly) return new NextResponse(null, { status: 200, headers });

  const nodeStream = fs.createReadStream(absPath);
  req.signal?.addEventListener('abort', () => nodeStream.destroy(), { once: true });
  const webStream = new ReadableStream<Uint8Array>({
    start(controller) {
      nodeStream.on('data', (chunk) => {
        try {
          controller.enqueue(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        } catch {
          nodeStream.destroy();
        }
      });
      nodeStream.on('end', () => {
        try {
          controller.close();
        } catch {
          /* 已关闭 */
        }
      });
      nodeStream.on('error', (err) => {
        try {
          controller.error(err);
        } catch {
          /* 已关闭 */
        }
      });
    },
    cancel() {
      nodeStream.destroy();
    },
  });
  return new NextResponse(webStream, { status: 200, headers });
}

export async function GET(req: Request) {
  return handlePoster(req, false);
}

export async function HEAD(req: Request) {
  return handlePoster(req, true);
}
