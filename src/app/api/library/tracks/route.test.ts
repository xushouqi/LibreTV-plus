import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let guardResponse: Response | null = null;
vi.mock('@/lib/api-guard', () => ({
  guardRequest: () => guardResponse,
  jsonError: (message: string, status: number) => Response.json({ error: message }, { status }),
}));

// 只替换探测函数（真实环境需要 ffprobe），其余导出保持真实实现
vi.mock('@/lib/library-transcode-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/library-transcode-service')>();
  return { ...actual, probeLibraryMedia: vi.fn() };
});

const { GET } = await import('./route');
const { probeLibraryMedia } = await import('@/lib/library-transcode-service');

const VIDEO_REL = 'movies/某部影片 (2024)/某部影片 (2024).mkv';
let root = '';

function req(query: string): Request {
  return new Request(`http://localhost/api/library/tracks${query}`);
}

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-tracks-'));
  const abs = path.join(root, VIDEO_REL);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, 'FAKEMKV', 'utf8');
  await fsp.writeFile(path.join(path.dirname(abs), '某部影片 (2024).chs.srt'), '1\n00:00:01,000 --> 00:00:02,000\n你好\n', 'utf8');
  await fsp.writeFile(path.join(path.dirname(abs), '某部影片 (2024).eng.ass'), '[Events]\n', 'utf8');
  await fsp.writeFile(path.join(path.dirname(abs), '别的影片.srt'), 'ignored', 'utf8');
  await fsp.writeFile(path.join(path.dirname(abs), '某部影片 (2024).nfo'), 'ignored', 'utf8');
  process.env.LIBRARY_ROOT = root;
  process.env.PROXY_SECRET = 'tracks-route-test-secret';
  guardResponse = null;
  vi.mocked(probeLibraryMedia).mockReset();
  vi.mocked(probeLibraryMedia).mockResolvedValue({
    vcodec: 'hevc',
    acodec: 'ac3',
    durationSeconds: 12,
    fps: 30,
    audioTracks: [
      { index: 1, ordinal: 0, codec: 'ac3', channels: 6, language: 'chi', isDefault: true },
      { index: 2, ordinal: 1, codec: 'aac', channels: 2, language: 'eng' },
    ],
    subtitleTracks: [
      { index: 3, codec: 'subrip', language: 'chi', title: '简体', isDefault: true },
      { index: 4, codec: 'hdmv_pgs_subtitle', language: 'jpn', bitmap: true },
    ],
  });
});

afterEach(async () => {
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  delete process.env.LIBRARY_ROOT;
  delete process.env.PROXY_SECRET;
});

describe('GET /api/library/tracks', () => {
  it('未登录且无有效签名 → 401；已登录无路径/越界路径 → 404', async () => {
    guardResponse = Response.json({ error: '未登录' }, { status: 401 });
    expect((await GET(req(`?path=${encodeURIComponent(VIDEO_REL)}`))).status).toBe(401);
    guardResponse = null;
    expect((await GET(req(''))).status).toBe(404);
    expect((await GET(req('?path=movies/x/evil.txt'))).status).toBe(404);
  });

  it('已登录：返回音轨与外挂+内嵌字幕清单（外挂在前，位图字幕可选并带烧录地址）', async () => {
    const res = await GET(req(`?path=${encodeURIComponent(VIDEO_REL)}`));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.audio).toHaveLength(2);
    expect(body.audio[0]).toMatchObject({ ordinal: 0, codec: 'ac3', languageLabel: '中文', isDefault: true });
    expect(body.audio[1]).toMatchObject({ ordinal: 1, codec: 'aac', languageLabel: '英语' });
    // 未带签名：服务端自行签发 playbackUrl（直连播放也能切音轨）
    expect(body.audio[0].playbackUrl).toContain('/api/library/transcode.m3u8?');
    expect(body.audio[0].playbackUrl).not.toContain('audio=');
    expect(body.audio[1].playbackUrl).toContain('audio=1');
    expect(body.audio[0].playbackUrl).toContain('exp=');
    expect(body.audio[0].playbackUrl).toContain('sig=');

    expect(body.subtitles.map((s: { id: string }) => s.id)).toEqual([
      'f:某部影片 (2024).chs.srt',
      'f:某部影片 (2024).eng.ass',
      'e:3',
      'e:4',
    ]);
    const ext = body.subtitles[0];
    expect(ext).toMatchObject({ kind: 'external', format: 'srt', supported: true });
    expect(ext.label).toContain('简体中文');
    const emb = body.subtitles[2];
    expect(emb).toMatchObject({ kind: 'embedded', format: 'srt', supported: true });
    // 2.25.31 起位图字幕可选（服务端硬烧录）：带 sub=<流索引> 的转码播放列表地址
    expect(body.subtitles[3]).toMatchObject({ kind: 'embedded', bitmap: true, supported: true });
    expect(body.subtitles[3].playbackUrl).toContain('/api/library/transcode.m3u8?');
    expect(body.subtitles[3].playbackUrl).toContain('sub=4');
    expect(body.subtitles[3].playbackUrl).toContain('exp=');
    expect(body.subtitles[3].playbackUrl).toContain('sig=');
    expect(body.subtitles[3].label).toContain('烧录');
    // 文本字幕不给烧录地址
    expect(body.subtitles[2].playbackUrl).toBeUndefined();
    expect(body.subtitles[0].playbackUrl).toBeUndefined();
  });

  it('带有效签名：每条音轨带 audio 参数且复用同一 exp/sig；0 号音轨不带 audio 参数', async () => {
    const { signLibraryFile } = await import('@/lib/library-sign');
    const exp = Date.now() + 600_000;
    const sig = signLibraryFile(VIDEO_REL, exp);
    const res = await GET(req(`?path=${encodeURIComponent(VIDEO_REL)}&exp=${exp}&sig=${sig}`));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.audio[0].playbackUrl).toContain('/api/library/transcode.m3u8?');
    expect(body.audio[0].playbackUrl).toContain(`exp=${exp}`);
    expect(body.audio[0].playbackUrl).toContain(`sig=${sig}`);
    expect(body.audio[0].playbackUrl).not.toContain('audio=');
    expect(body.audio[1].playbackUrl).toContain('audio=1');
    expect(body.audio[1].playbackUrl).toContain(`exp=${exp}`);
  });

  it('未启用媒体库 → 503；探测失败 → 500', async () => {
    guardResponse = null;
    delete process.env.LIBRARY_ROOT;
    expect((await GET(req(`?path=${encodeURIComponent(VIDEO_REL)}`))).status).toBe(503);
    process.env.LIBRARY_ROOT = root;
    vi.mocked(probeLibraryMedia).mockResolvedValue(null);
    expect((await GET(req(`?path=${encodeURIComponent(VIDEO_REL)}`))).status).toBe(500);
  });
});
