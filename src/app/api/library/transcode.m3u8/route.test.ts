import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let guardResponse: Response | null = null;
vi.mock('@/lib/api-guard', () => ({
  guardRequest: () => guardResponse,
  jsonError: (message: string, status: number) => Response.json({ error: message }, { status }),
}));

// 只替换探测函数（真实环境需要 ffprobe），其余导出（路径校验等）保持真实实现
vi.mock('@/lib/library-transcode-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/library-transcode-service')>();
  return { ...actual, probeLibraryMedia: vi.fn() };
});

const { GET, HEAD } = await import('./route');
const { probeLibraryMedia } = await import('@/lib/library-transcode-service');

const MKV_REL = 'movies/某部影片 (2024)/某部影片 (2024).mkv';
let root = '';

function req(query: string, init?: RequestInit): Request {
  return new Request(`http://localhost/api/library/transcode.m3u8${query}`, init);
}

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-transcode-playlist-'));
  const abs = path.join(root, MKV_REL);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, 'FAKEMKV', 'utf8');
  process.env.LIBRARY_ROOT = root;
  process.env.PROXY_SECRET = 'transcode-playlist-test-secret';
  guardResponse = null;
  vi.mocked(probeLibraryMedia).mockReset();
  vi.mocked(probeLibraryMedia).mockResolvedValue({
    vcodec: 'hevc',
    acodec: 'ac3',
    durationSeconds: 12,
    fps: 30,
    width: 1920,
    height: 1080,
  });
});

afterEach(async () => {
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  delete process.env.LIBRARY_ROOT;
  delete process.env.PROXY_SECRET;
  delete process.env.LIBRARY_TRANSCODE_SEGMENT_SECONDS;
});

describe('GET /api/library/transcode.m3u8', () => {
  it('未登录且无有效签名 → 返回守卫响应；已登录缺签名参数 → 400', async () => {
    guardResponse = Response.json({ error: '未登录' }, { status: 401 });
    const p = encodeURIComponent(MKV_REL);
    expect((await GET(req(`?path=${p}`))).status).toBe(401);
    expect((await GET(req(`?path=${p}&exp=1&sig=deadbeef`))).status).toBe(401);

    guardResponse = null;
    expect((await GET(req(`?path=${p}`))).status).toBe(400);
  });

  it('签名有效但未启用媒体库 → 503；路径不在白名单 → 404', async () => {
    const { libraryTranscodePlaylistUrl } = await import('@/lib/library-transcode');
    const { signLibraryFile } = await import('@/lib/library-sign');
    const exp = Date.now() + 600_000;
    const sig = signLibraryFile(MKV_REL, exp);

    delete process.env.LIBRARY_ROOT;
    expect((await GET(new Request(`http://localhost${libraryTranscodePlaylistUrl(MKV_REL, exp, sig)}`))).status).toBe(503);

    process.env.LIBRARY_ROOT = root;
    const bad = libraryTranscodePlaylistUrl('movies/不存在/evil.txt', exp, signLibraryFile('movies/不存在/evil.txt', exp));
    expect((await GET(new Request(`http://localhost${bad}`))).status).toBe(404);
  });

  it('探测成功：返回 VOD m3u8，分片地址复用同一 exp/sig 并带 path/seg', async () => {
    const { libraryTranscodePlaylistUrl } = await import('@/lib/library-transcode');
    const { signLibraryFile } = await import('@/lib/library-sign');
    const exp = Date.now() + 600_000;
    const sig = signLibraryFile(MKV_REL, exp);
    const res = await GET(new Request(`http://localhost${libraryTranscodePlaylistUrl(MKV_REL, exp, sig)}`));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/vnd.apple.mpegurl');
    const text = await res.text();
    expect(text).toContain('#EXTM3U');
    expect(text).toContain('#EXT-X-PLAYLIST-TYPE:VOD');
    expect(text).toContain('#EXT-X-ENDLIST');
    // 12 秒 / 4 秒 = 3 段
    expect((text.match(/^#EXTINF:/gm) || []).length).toBe(3);
    expect(text).toContain('/api/library/transcode?');
    expect(text).toContain('seg=0');
    expect(text).toContain('seg=2');
    expect(text).toContain(`exp=${exp}`);
    expect(text).toContain(`sig=${sig}`);
  });

  it('探测不到时长 → 500', async () => {
    vi.mocked(probeLibraryMedia).mockResolvedValue(null);
    const { libraryTranscodePlaylistUrl } = await import('@/lib/library-transcode');
    const { signLibraryFile } = await import('@/lib/library-sign');
    const exp = Date.now() + 600_000;
    const sig = signLibraryFile(MKV_REL, exp);
    const res = await GET(new Request(`http://localhost${libraryTranscodePlaylistUrl(MKV_REL, exp, sig)}`));
    expect(res.status).toBe(500);
  });

  it('audio 参数：合法则分片 URL 带 audio；越界 404；非法 400', async () => {
    const { libraryTranscodePlaylistUrl } = await import('@/lib/library-transcode');
    const { signLibraryFile } = await import('@/lib/library-sign');
    const exp = Date.now() + 600_000;
    const sig = signLibraryFile(MKV_REL, exp);

    // 两条音轨：audio=1 合法
    vi.mocked(probeLibraryMedia).mockResolvedValue({
      vcodec: 'hevc',
      acodec: 'ac3',
      durationSeconds: 12,
      fps: 30,
      audioTracks: [
        { index: 1, ordinal: 0, codec: 'ac3' },
        { index: 2, ordinal: 1, codec: 'aac' },
      ],
    });
    const ok = await GET(new Request(`http://localhost${libraryTranscodePlaylistUrl(MKV_REL, exp, sig, 1)}`));
    expect(ok.status).toBe(200);
    const text = await ok.text();
    const segLines = text.split('\n').filter((l) => l.startsWith('/api/library/transcode?'));
    expect(segLines).toHaveLength(3);
    for (const line of segLines) expect(line).toContain('audio=1');

    // 越界音轨号 → 404
    const oob = await GET(new Request(`http://localhost/api/library/transcode.m3u8?path=${encodeURIComponent(MKV_REL)}&exp=${exp}&sig=${sig}&audio=5`));
    expect(oob.status).toBe(404);
    // 非法 audio 参数 → 400
    const bad = await GET(new Request(`http://localhost/api/library/transcode.m3u8?path=${encodeURIComponent(MKV_REL)}&exp=${exp}&sig=${sig}&audio=abc`));
    expect(bad.status).toBe(400);
  });

  it('sub 参数：位图字幕则分片 URL 带 sub；非位图 400；不存在 404；非法 400', async () => {
    const { libraryTranscodePlaylistUrl } = await import('@/lib/library-transcode');
    const { signLibraryFile } = await import('@/lib/library-sign');
    const exp = Date.now() + 600_000;
    const sig = signLibraryFile(MKV_REL, exp);
    vi.mocked(probeLibraryMedia).mockResolvedValue({
      vcodec: 'hevc',
      acodec: 'ac3',
      durationSeconds: 12,
      fps: 30,
      audioTracks: [
        { index: 1, ordinal: 0, codec: 'ac3' },
        { index: 2, ordinal: 1, codec: 'aac' },
      ],
      subtitleTracks: [
        { index: 3, codec: 'subrip', language: 'chi' },
        { index: 4, codec: 'hdmv_pgs_subtitle', language: 'chi', bitmap: true },
      ],
    });
    const ok = await GET(
      new Request(`http://localhost${libraryTranscodePlaylistUrl(MKV_REL, exp, sig, 1, 4)}`)
    );
    expect(ok.status).toBe(200);
    const text = await ok.text();
    const segLines = text.split('\n').filter((l) => l.startsWith('/api/library/transcode?'));
    expect(segLines).toHaveLength(3);
    for (const line of segLines) {
      expect(line).toContain('sub=4');
      expect(line).toContain('audio=1');
    }
    // 非位图字幕不烧录 → 400
    const notBitmap = await GET(
      new Request(`http://localhost/api/library/transcode.m3u8?path=${encodeURIComponent(MKV_REL)}&exp=${exp}&sig=${sig}&sub=3`)
    );
    expect(notBitmap.status).toBe(400);
    // 不存在的字幕流 → 404
    const missing = await GET(
      new Request(`http://localhost/api/library/transcode.m3u8?path=${encodeURIComponent(MKV_REL)}&exp=${exp}&sig=${sig}&sub=99`)
    );
    expect(missing.status).toBe(404);
    // 非法 sub 参数 → 400
    const bad = await GET(
      new Request(`http://localhost/api/library/transcode.m3u8?path=${encodeURIComponent(MKV_REL)}&exp=${exp}&sig=${sig}&sub=abc`)
    );
    expect(bad.status).toBe(400);
  });
});

describe('HEAD /api/library/transcode.m3u8', () => {
  it('有效签名且文件存在 → 200 无 body，且不探测时长', async () => {
    const { libraryTranscodePlaylistUrl } = await import('@/lib/library-transcode');
    const { signLibraryFile } = await import('@/lib/library-sign');
    const exp = Date.now() + 600_000;
    const sig = signLibraryFile(MKV_REL, exp);
    const res = await HEAD(new Request(`http://localhost${libraryTranscodePlaylistUrl(MKV_REL, exp, sig)}`, { method: 'HEAD' }));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/vnd.apple.mpegurl');
    expect(await res.text()).toBe('');
    expect(vi.mocked(probeLibraryMedia)).not.toHaveBeenCalled();
  });

  it('文件不存在 → 404；未登录且签名无效 → 401', async () => {
    const { libraryTranscodePlaylistUrl } = await import('@/lib/library-transcode');
    const { signLibraryFile } = await import('@/lib/library-sign');
    const exp = Date.now() + 600_000;
    const sig = signLibraryFile(MKV_REL, exp);
    await fsp.rm(path.join(root, MKV_REL), { force: true });
    const res = await HEAD(new Request(`http://localhost${libraryTranscodePlaylistUrl(MKV_REL, exp, sig)}`, { method: 'HEAD' }));
    expect(res.status).toBe(404);

    guardResponse = Response.json({ error: '未登录' }, { status: 401 });
    const denied = await HEAD(new Request(`http://localhost/api/library/transcode.m3u8?path=${encodeURIComponent(MKV_REL)}`, { method: 'HEAD' }));
    expect(denied.status).toBe(401);
  });
});
