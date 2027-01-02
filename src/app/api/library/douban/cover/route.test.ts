import { beforeEach, describe, expect, it, vi } from 'vitest';

let guardResponse: Response | null = null;
vi.mock('@/lib/api-guard', () => ({
  guardRequest: () => guardResponse,
  jsonError: (message: string, status: number) => Response.json({ error: message }, { status }),
}));

let fetchImpl: (url: string, opts?: { headers?: Record<string, string> }) => Promise<Response>;
vi.mock('@/lib/fetch-utils', () => ({
  fetchUpstream: (url: string, opts?: { headers?: Record<string, string> }) => fetchImpl(url, opts),
}));

const { GET } = await import('./route');

const coverUrl = 'https://img3.doubanio.com/view/photo/m_ratio_poster/public/p2886443948.jpg';
const imageBytes = new Uint8Array(1024).fill(7);

function req(url: string): Request {
  return new Request(`http://localhost/api/library/douban/cover?url=${encodeURIComponent(url)}`);
}

beforeEach(() => {
  guardResponse = null;
  fetchImpl = async () =>
    new Response(imageBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } });
});

describe('GET /api/library/douban/cover', () => {
  it('未登录返回守卫响应', async () => {
    guardResponse = Response.json({ error: '未登录' }, { status: 401 });
    expect((await GET(req(coverUrl))).status).toBe(401);
  });

  it('非豆瓣图床地址返回 400，不发起上游请求', async () => {
    let called = 0;
    fetchImpl = async () => {
      called += 1;
      return new Response(imageBytes, { headers: { 'content-type': 'image/jpeg' } });
    };
    expect((await GET(req('https://evil.example.com/a.jpg'))).status).toBe(400);
    expect((await GET(req('http://127.0.0.1/secret'))).status).toBe(400);
    expect((await GET(new Request('http://localhost/api/library/douban/cover'))).status).toBe(400);
    expect(called).toBe(0);
  });

  it('代理拉取豆瓣封面：补 Referer 并回传图片与缓存头', async () => {
    let seenReferer = '';
    fetchImpl = async (url, opts) => {
      expect(url).toBe(coverUrl);
      seenReferer = opts?.headers?.Referer || '';
      return new Response(imageBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    };
    const res = await GET(req(coverUrl));
    expect(res.status).toBe(200);
    expect(seenReferer).toBe('https://movie.douban.com/');
    expect(res.headers.get('content-type')).toBe('image/jpeg');
    expect(res.headers.get('cache-control')).toContain('max-age=86400');
    expect((await res.arrayBuffer()).byteLength).toBe(1024);
  });

  it('上游失败/非图片/内容过小时返回 502', async () => {
    fetchImpl = async () => new Response('not found', { status: 404 });
    expect((await GET(req(coverUrl))).status).toBe(502);

    fetchImpl = async () =>
      new Response('<html>blocked</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    expect((await GET(req(coverUrl))).status).toBe(502);

    fetchImpl = async () =>
      new Response(new Uint8Array(10), { status: 200, headers: { 'content-type': 'image/jpeg' } });
    expect((await GET(req(coverUrl))).status).toBe(502);

    fetchImpl = async () => {
      throw new Error('timeout');
    };
    expect((await GET(req(coverUrl))).status).toBe(502);
  });
});
