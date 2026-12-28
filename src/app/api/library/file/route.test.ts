import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// 守卫可切换：默认放行，单独一条测 401 拦截
let guardResponse: Response | null = null;
vi.mock('@/lib/api-guard', () => ({
  guardRequest: () => guardResponse,
  jsonError: (message: string, status: number) => Response.json({ error: message }, { status }),
}));

const { GET, HEAD } = await import('./route');

let root = '';
const VIDEO_REL = 'tv/测试剧 (2024)/Season 01/测试剧 (2024) - S01E01.mp4';
const VIDEO_BODY = '0123456789abcdefghij'; // 20 字节

function req(query: string, init?: RequestInit): Request {
  return new Request(`http://localhost/api/library/file${query}`, init);
}

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-file-'));
  const abs = path.join(root, VIDEO_REL);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, VIDEO_BODY, 'utf8');
  // 根目录外放一个文件，验证越界被拒
  await fsp.writeFile(path.join(path.dirname(root), 'outside-lib-file-test.txt'), 'secret', 'utf8');
  process.env.LIBRARY_ROOT = root;
  guardResponse = null;
});

afterEach(async () => {
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  await fsp.rm(path.join(path.dirname(root), 'outside-lib-file-test.txt'), { force: true }).catch(() => {});
  delete process.env.LIBRARY_ROOT;
});

describe('GET /api/library/file', () => {
  it('未登录直接返回守卫响应（401）', async () => {
    guardResponse = Response.json({ error: '未登录' }, { status: 401 });
    const res = await GET(req(`?path=${encodeURIComponent(VIDEO_REL)}`));
    expect(res.status).toBe(401);
  });

  it('完整读取：200 + video/mp4 + Accept-Ranges，内容为文件全部字节', async () => {
    const res = await GET(req(`?path=${encodeURIComponent(VIDEO_REL)}`));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('video/mp4');
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('content-length')).toBe(String(VIDEO_BODY.length));
    expect(await res.text()).toBe(VIDEO_BODY);
  });

  it('Range 请求：206 + Content-Range + 精确区间字节（支持拖动进度条）', async () => {
    const res = await GET(
      req(`?path=${encodeURIComponent(VIDEO_REL)}`, { headers: { range: 'bytes=5-9' } })
    );
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe(`bytes 5-9/${VIDEO_BODY.length}`);
    expect(res.headers.get('content-length')).toBe('5');
    expect(await res.text()).toBe('56789');
  });

  it('Range 起点越界：416 + Content-Range: bytes */size', async () => {
    const res = await GET(
      req(`?path=${encodeURIComponent(VIDEO_REL)}`, { headers: { range: 'bytes=999-' } })
    );
    expect(res.status).toBe(416);
    expect(res.headers.get('content-range')).toBe(`bytes */${VIDEO_BODY.length}`);
  });

  it('HEAD 只返回头部（无 body）', async () => {
    const res = await HEAD(req(`?path=${encodeURIComponent(VIDEO_REL)}`));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe(String(VIDEO_BODY.length));
    expect(await res.text()).toBe('');
  });

  it('白名单：媒体库目录外的文件 / 非 mp4（NFO、海报）/ 不存在的文件 → 404', async () => {
    // 同目录写一个 nfo：不允许读
    await fsp.writeFile(path.join(root, path.dirname(VIDEO_REL), '测试剧 (2024) - S01E01.nfo'), '<episodedetails/>', 'utf8');
    const nfo = await GET(req(`?path=${encodeURIComponent(path.dirname(VIDEO_REL) + '/测试剧 (2024) - S01E01.nfo')}`));
    expect(nfo.status).toBe(404);

    const other = await GET(req(`?path=${encodeURIComponent('movies/别的片/别的片.mp4')}`));
    expect(other.status).toBe(404);

    const gone = await GET(req(`?path=${encodeURIComponent('tv/已删除 (2024)/Season 01/已删除 (2024) - S01E01.mp4')}`));
    expect(gone.status).toBe(404);
  });

  it('路径越界（../）→ 400；缺 path → 400', async () => {
    const traversal = await GET(req(`?path=${encodeURIComponent('../../../etc/passwd')}`));
    expect(traversal.status).toBe(400);
    const traversalMp4 = await GET(req(`?path=${encodeURIComponent('tv/../outside.mp4')}`));
    expect(traversalMp4.status).toBe(404);
    const missingParam = await GET(req(''));
    expect(missingParam.status).toBe(400);
  });

  it('未配置 LIBRARY_ROOT → 503', async () => {
    delete process.env.LIBRARY_ROOT;
    const res = await GET(req(`?path=${encodeURIComponent(VIDEO_REL)}`));
    expect(res.status).toBe(503);
  });

  //xu 20261228 投屏签名地址：未登录时凭 exp+sig 可读，篡改/过期/换路径一律 401
  it('签名地址（未登录）：有效签名可读、Range 可用，过期或篡改 401', async () => {
    const { buildSignedLibraryFileUrl } = await import('@/lib/library-sign'); //xu 20261228
    process.env.PASSWORD = 'test-password'; //xu 20261228
    guardResponse = Response.json({ error: '未登录' }, { status: 401 }); //xu 20261228 模拟未登录
    const { url } = buildSignedLibraryFileUrl(VIDEO_REL, 600); //xu 20261228
    const res = await GET(new Request(`http://localhost${url}`, { headers: { range: 'bytes=0-4' } })); //xu 20261228
    expect(res.status).toBe(206); //xu 20261228
    expect(await res.text()).toBe('01234'); //xu 20261228

    const expired = buildSignedLibraryFileUrl(VIDEO_REL, 60, Date.now() - 120_000).url; //xu 20261228
    expect((await GET(new Request(`http://localhost${expired}`))).status).toBe(401); //xu 20261228
    expect((await GET(new Request(`http://localhost${url.replace(/sig=[0-9a-f]+/, 'sig=deadbeef')}`))).status).toBe(401); //xu 20261228
    const otherPath = url.replace(/path=[^&]+/, `path=${encodeURIComponent('movies/别的片/别的片.mp4')}`); //xu 20261228
    expect((await GET(new Request(`http://localhost${otherPath}`))).status).toBe(401); //xu 20261228
    delete process.env.PASSWORD; //xu 20261228
  });
});
