import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { fetchUpstream } from '@/lib/fetch-utils';
import { DOUBAN_UA, isAllowedDoubanCoverUrl } from '@/lib/library-douban';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 豆瓣封面大小上下限：太小多半是 418 错误页，太大不是海报 */
const MIN_BYTES = 512;
const MAX_BYTES = 12 * 1024 * 1024;

/**
 * 豆瓣封面代理（登录鉴权）：
 *   GET /api/library/douban/cover?url=https://img3.doubanio.com/view/photo/...
 *
 * 豆瓣图床对无 Referer 请求直接回 418（14 字节错误页），网页端 SmartImage 与各客户端
 * 自己拉都不稳；统一由服务端补 Referer 转发，且只允许 img*.doubanio.com 地址（防 SSRF/滥用）。
 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  const raw = new URL(req.url).searchParams.get('url') || '';
  if (!isAllowedDoubanCoverUrl(raw)) return jsonError('不支持的封面地址', 400);
  try {
    const res = await fetchUpstream(raw, {
      timeoutMs: 10000,
      headers: {
        'User-Agent': DOUBAN_UA,
        Referer: 'https://movie.douban.com/',
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      },
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return jsonError(`封面获取失败（HTTP ${res.status}）`, 502);
    }
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct && !ct.startsWith('image/')) {
      await res.body?.cancel().catch(() => {});
      return jsonError('返回内容不是图片', 502);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < MIN_BYTES) return jsonError('封面图片异常（内容过小）', 502);
    if (buf.length > MAX_BYTES) return jsonError('封面图片过大', 502);
    return new NextResponse(buf, {
      status: 200,
      headers: {
        'Content-Type': ct || 'image/jpeg',
        'Content-Length': String(buf.length),
        // 豆瓣封面地址带图片哈希，内容基本不变：私有长期缓存即可
        'Cache-Control': 'private, max-age=86400, immutable',
      },
    });
  } catch (err) {
    return jsonError(
      err instanceof Error ? `封面获取失败：${err.message}` : '封面获取失败',
      502
    );
  }
}
