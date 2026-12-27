import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let guardResponse: Response | null = null;
vi.mock('@/lib/api-guard', () => ({
  guardRequest: () => guardResponse,
  jsonError: (message: string, status: number) => Response.json({ error: message }, { status }),
}));

const { GET, HEAD } = await import('./route');

let root = '';
const POSTER_REL = 'tv/测试剧 (2024)/poster.jpg';
const POSTER_BODY = 'JPEGDATA';

function req(query: string, init?: RequestInit): Request {
  return new Request(`http://localhost/api/library/poster${query}`, init);
}

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-poster-'));
  const abs = path.join(root, POSTER_REL);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, POSTER_BODY, 'utf8');
  const vabs = path.join(root, 'tv/测试剧 (2024)/Season 01/测试剧 (2024) - S01E01.mp4');
  await fsp.mkdir(path.dirname(vabs), { recursive: true });
  await fsp.writeFile(vabs, 'FAKE', 'utf8');
  process.env.LIBRARY_ROOT = root;
  guardResponse = null;
});

afterEach(async () => {
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  delete process.env.LIBRARY_ROOT;
});

describe('GET /api/library/poster', () => {
  it('未登录返回守卫响应（401）；未配置 LIBRARY_ROOT → 503', async () => {
    guardResponse = Response.json({ error: '未登录' }, { status: 401 });
    expect((await GET(req(`?path=${encodeURIComponent(POSTER_REL)}`))).status).toBe(401);

    guardResponse = null;
    delete process.env.LIBRARY_ROOT;
    expect((await GET(req(`?path=${encodeURIComponent(POSTER_REL)}`))).status).toBe(503);
  });

  it('读取封面：200 + image/jpeg + 缓存头，内容为图片字节', async () => {
    const res = await GET(req(`?path=${encodeURIComponent(POSTER_REL)}`));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/jpeg');
    expect(res.headers.get('content-length')).toBe(String(POSTER_BODY.length));
    expect(res.headers.get('cache-control')).toContain('private');
    expect(await res.text()).toBe(POSTER_BODY);
  });

  it('HEAD 只返回头部', async () => {
    const res = await HEAD(req(`?path=${encodeURIComponent(POSTER_REL)}`));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
  });

  it('白名单：mp4/NFO/不存在的封面/穿越路径一律拒绝', async () => {
    const video = await GET(
      req(`?path=${encodeURIComponent('tv/测试剧 (2024)/Season 01/测试剧 (2024) - S01E01.mp4')}`)
    );
    expect(video.status).toBe(404);
    const nfo = await GET(req(`?path=${encodeURIComponent('tv/测试剧 (2024)/tvshow.nfo')}`));
    expect(nfo.status).toBe(404);
    const missing = await GET(req(`?path=${encodeURIComponent('tv/不存在 (2024)/poster.jpg')}`));
    expect(missing.status).toBe(404);
    const traversal = await GET(req(`?path=${encodeURIComponent('../../../etc/passwd')}`));
    expect(traversal.status).toBe(400);
    const missingParam = await GET(req(''));
    expect(missingParam.status).toBe(400);
  });
});
