import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let guardResponse: Response | null = null;
vi.mock('@/lib/api-guard', () => ({
  guardRequest: () => guardResponse,
  jsonError: (message: string, status: number) => Response.json({ error: message }, { status }),
}));

// 分片转码需要真实 ffmpeg，这里替换成写一个假分片文件，验证路由鉴权/参数/响应头与错误映射
vi.mock('@/lib/library-transcode-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/library-transcode-service')>();
  return { ...actual, ensureTranscodeSegment: vi.fn() };
});

const { GET, HEAD } = await import('./route');
const { ensureTranscodeSegment } = await import('@/lib/library-transcode-service');

const MKV_REL = 'movies/某部影片 (2024)/某部影片 (2024).mkv';
let root = '';
let segFile = '';

function url(query: string): string {
  return `http://localhost/api/library/transcode${query}`;
}

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-transcode-seg-'));
  const abs = path.join(root, MKV_REL);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, 'FAKEMKV', 'utf8');
  segFile = path.join(root, 'seg_0.ts');
  await fsp.writeFile(segFile, 'TSSEGMENT', 'utf8');
  process.env.LIBRARY_ROOT = root;
  process.env.PROXY_SECRET = 'transcode-seg-test-secret';
  guardResponse = null;
  vi.mocked(ensureTranscodeSegment).mockReset();
  vi.mocked(ensureTranscodeSegment).mockResolvedValue(segFile);
});

afterEach(async () => {
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  delete process.env.LIBRARY_ROOT;
  delete process.env.PROXY_SECRET;
});

async function signed(seg: string | number): Promise<string> {
  const { libraryTranscodeSegmentUrl } = await import('@/lib/library-transcode');
  const { signLibraryFile } = await import('@/lib/library-sign');
  const exp = Date.now() + 600_000;
  const sig = signLibraryFile(MKV_REL, exp);
  return libraryTranscodeSegmentUrl(MKV_REL, Number(seg), exp, sig);
}

describe('GET /api/library/transcode', () => {
  it('未登录且无有效签名 → 401；已登录缺 seg/非法 seg → 400', async () => {
    guardResponse = Response.json({ error: '未登录' }, { status: 401 });
    expect((await GET(new Request(url(`?path=${encodeURIComponent(MKV_REL)}`)))).status).toBe(401);

    guardResponse = null;
    expect((await GET(new Request(url(`?path=${encodeURIComponent(MKV_REL)}`)))).status).toBe(400);
    const bad = await signed('abc');
    expect((await GET(new Request(`http://localhost${bad}`))).status).toBe(400);
  });

  it('签名分片地址：200 + video/mp2t + Content-Length，内容为转码产物', async () => {
    const u = await signed(0);
    const res = await GET(new Request(`http://localhost${u}`));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('video/mp2t');
    expect(res.headers.get('content-length')).toBe(String('TSSEGMENT'.length));
    expect(await res.text()).toBe('TSSEGMENT');
    expect(vi.mocked(ensureTranscodeSegment)).toHaveBeenCalledWith(MKV_REL, 0, 0);
  });

  it('HEAD 只返回头部不触发读取 body', async () => {
    const u = await signed(0);
    const res = await HEAD(new Request(`http://localhost${u}`, { method: 'HEAD' }));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('video/mp2t');
    expect(await res.text()).toBe('');
  });

  it('转码错误映射：越界 404、无时长 500、其它 502', async () => {
    const u = await signed(0);
    vi.mocked(ensureTranscodeSegment).mockRejectedValueOnce(new Error('分片号超出范围'));
    expect((await GET(new Request(`http://localhost${u}`))).status).toBe(404);
    vi.mocked(ensureTranscodeSegment).mockRejectedValueOnce(new Error('无法探测媒体时长，不能转码'));
    expect((await GET(new Request(`http://localhost${u}`))).status).toBe(500);
    vi.mocked(ensureTranscodeSegment).mockRejectedValueOnce(new Error('转码失败：boom'));
    expect((await GET(new Request(`http://localhost${u}`))).status).toBe(502);
  });

  it('源文件不存在 → 404；白名单外路径 → 404', async () => {
    const u = await signed(0);
    await fsp.rm(path.join(root, MKV_REL), { force: true });
    expect((await GET(new Request(`http://localhost${u}`))).status).toBe(404);

    const { signLibraryFile } = await import('@/lib/library-sign');
    const exp = Date.now() + 600_000;
    const sig = signLibraryFile('movies/x/evil.txt', exp);
    const bad = url(`?path=${encodeURIComponent('movies/x/evil.txt')}&seg=0&exp=${exp}&sig=${sig}`);
    expect((await GET(new Request(bad))).status).toBe(404);
  });

  it('audio 参数：合法时透传给 ensureTranscodeSegment；非法 → 400；缺省为 0', async () => {
    const { signLibraryFile } = await import('@/lib/library-sign');
    const exp = Date.now() + 600_000;
    const sig = signLibraryFile(MKV_REL, exp);
    const base = `?path=${encodeURIComponent(MKV_REL)}&seg=0&exp=${exp}&sig=${sig}`;

    vi.mocked(ensureTranscodeSegment).mockClear();
    expect((await GET(new Request(url(`${base}&audio=2`)))).status).toBe(200);
    expect(vi.mocked(ensureTranscodeSegment)).toHaveBeenCalledWith(MKV_REL, 0, 2);

    vi.mocked(ensureTranscodeSegment).mockClear();
    expect((await GET(new Request(url(base)))).status).toBe(200);
    expect(vi.mocked(ensureTranscodeSegment)).toHaveBeenCalledWith(MKV_REL, 0, 0);

    expect((await GET(new Request(url(`${base}&audio=abc`)))).status).toBe(400);
    expect((await GET(new Request(url(`${base}&audio=-1`)))).status).toBe(400);
  });

  it('sub 参数：合法时透传给 ensureTranscodeSegment；非法 → 400；越界/非位图错误映射', async () => {
    const { signLibraryFile } = await import('@/lib/library-sign');
    const exp = Date.now() + 600_000;
    const sig = signLibraryFile(MKV_REL, exp);
    const base = `?path=${encodeURIComponent(MKV_REL)}&seg=0&exp=${exp}&sig=${sig}`;

    vi.mocked(ensureTranscodeSegment).mockClear();
    expect((await GET(new Request(url(`${base}&sub=4&audio=1`)))).status).toBe(200);
    expect(vi.mocked(ensureTranscodeSegment)).toHaveBeenCalledWith(MKV_REL, 0, 1, 4);

    vi.mocked(ensureTranscodeSegment).mockClear();
    expect((await GET(new Request(url(base)))).status).toBe(200);
    expect(vi.mocked(ensureTranscodeSegment)).toHaveBeenCalledWith(MKV_REL, 0, 0);

    expect((await GET(new Request(url(`${base}&sub=abc`)))).status).toBe(400);
    expect((await GET(new Request(url(`${base}&sub=-1`)))).status).toBe(400);

    vi.mocked(ensureTranscodeSegment).mockRejectedValueOnce(new Error('字幕流超出范围'));
    expect((await GET(new Request(url(`${base}&sub=99`)))).status).toBe(404);
    vi.mocked(ensureTranscodeSegment).mockRejectedValueOnce(new Error('该字幕流不是图片字幕'));
    expect((await GET(new Request(url(`${base}&sub=3`)))).status).toBe(400);
  });
});
