import { NextResponse } from 'next/server';
//xu 20261228 媒体库文件签名 URL 签发接口（投屏用，需登录）

import { guardRequest, jsonError } from '@/lib/api-guard';
import { getLibraryConfig, isLibraryEnabled, resolveInsideRoot } from '@/lib/library-config';
import { isLibraryMediaPath, normalizeLibraryRelPath } from '@/lib/library-file';
import { buildSignedLibraryFileUrl } from '@/lib/library-sign';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 签发媒体库文件的短期签名地址（登录鉴权）：
 *   POST /api/library/sign  body: { path: string, ttlSeconds?: number }
 * 返回 { url, expiresAt, ttlSeconds }；url 为相对地址
 * `/api/library/file?path=..&exp=..&sig=..`，由客户端拼当前服务端域名。
 *
 * 用途：DLNA 投屏由电视自己拉流，电视拿不到 App 的登录 Cookie，
 * 需换成短期签名地址才能取流；签名与登录会话使用同一密钥但域分离。
 * //xu 20261228
 */
export async function POST(req: Request) {
  const guarded = guardRequest(req); //xu 20261228 签发必须登录，避免任意人换取可匿名读库的地址
  if (guarded) return guarded;
  if (!isLibraryEnabled()) {
    return jsonError('服务器未启用媒体库入库（缺少 LIBRARY_ROOT 配置）', 503); //xu 20261228
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonError('请求体不是合法 JSON', 400); //xu 20261228
  }
  const raw = (body ?? {}) as { path?: unknown; ttlSeconds?: unknown };
  const relPath = normalizeLibraryRelPath(typeof raw.path === 'string' ? raw.path : null); //xu 20261228
  if (!relPath) return jsonError('缺少文件路径参数 path', 400); //xu 20261228

  try {
    // 与 /api/library/file 相同的白名单 + 根目录越界校验，避免签发可读任意文件的地址
    //xu 20261228
    resolveInsideRoot(getLibraryConfig().root, relPath);
  } catch {
    return jsonError('非法的文件路径', 400); //xu 20261228
  }
  if (!isLibraryMediaPath(relPath)) {
    return jsonError('该文件不在媒体库可播放范围内', 404); //xu 20261228
  }

  try {
    const signed = buildSignedLibraryFileUrl(
      relPath,
      typeof raw.ttlSeconds === 'number' ? raw.ttlSeconds : undefined,
    ); //xu 20261228
    return NextResponse.json(signed);
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : '生成签名地址失败', 500); //xu 20261228
  }
}
