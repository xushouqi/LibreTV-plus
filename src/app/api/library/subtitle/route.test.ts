import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// 假 ffmpeg：记录参数并向 stdout 写一段 VTT（真实环境需要 ffmpeg 可执行文件）
const fakeSpawnCalls: string[][] = [];
vi.mock('node:child_process', () => ({
  spawn: (_bin: string, args: string[]) => {
    fakeSpawnCalls.push(args);
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setTimeout(() => {
      child.stdout.emit('data', Buffer.from('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n内嵌字幕\n', 'utf8'));
      child.emit('close', 0);
    }, 0);
    return child;
  },
}));

let guardResponse: Response | null = null;
vi.mock('@/lib/api-guard', () => ({
  guardRequest: () => guardResponse,
  jsonError: (message: string, status: number) => Response.json({ error: message }, { status }),
}));

vi.mock('@/lib/library-transcode-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/library-transcode-service')>();
  return { ...actual, probeLibraryMedia: vi.fn() };
});

const { GET } = await import('./route');
const { probeLibraryMedia } = await import('@/lib/library-transcode-service');
const { resetLibrarySubtitleCache } = await import('@/lib/library-tracks-service');

const VIDEO_REL = 'movies/某部影片 (2024)/某部影片 (2024).mkv';
let root = '';
let dir = '';

function req(query: string): Request {
  return new Request(`http://localhost/api/library/subtitle${query}`);
}

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-subtitle-'));
  const abs = path.join(root, VIDEO_REL);
  dir = path.dirname(abs);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(abs, 'FAKEMKV', 'utf8');
  await fsp.writeFile(
    path.join(dir, '某部影片 (2024).chs.srt'),
    '1\n00:00:01,000 --> 00:00:03,500\n你好\n\n2\n00:00:04,000 --> 00:00:06,000\n世界\n',
    'utf8'
  );
  await fsp.writeFile(path.join(dir, '某部影片 (2024).en.vtt'), 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nhello\n', 'utf8');
  process.env.LIBRARY_ROOT = root;
  process.env.PROXY_SECRET = 'subtitle-route-test-secret';
  guardResponse = null;
  resetLibrarySubtitleCache();
  vi.mocked(probeLibraryMedia).mockReset();
  vi.mocked(probeLibraryMedia).mockResolvedValue({
    vcodec: 'hevc',
    durationSeconds: 60,
    audioTracks: [],
    subtitleTracks: [
      { index: 3, codec: 'subrip', language: 'chi' },
      { index: 4, codec: 'hdmv_pgs_subtitle', language: 'jpn', bitmap: true },
    ],
  });
});

afterEach(async () => {
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  delete process.env.LIBRARY_ROOT;
  delete process.env.PROXY_SECRET;
});

describe('GET /api/library/subtitle', () => {
  it('未登录且无有效签名 → 401；缺 sub → 400；非白名单路径 → 404', async () => {
    guardResponse = Response.json({ error: '未登录' }, { status: 401 });
    expect((await GET(req(`?path=${encodeURIComponent(VIDEO_REL)}&sub=f:x.srt`))).status).toBe(401);
    guardResponse = null;
    expect((await GET(req(`?path=${encodeURIComponent(VIDEO_REL)}`))).status).toBe(400);
    expect((await GET(req(`?path=${encodeURIComponent('movies/x/evil.txt')}&sub=e:3`))).status).toBe(404);
  });

  it('外挂 SRT → 转成 WebVTT 返回', async () => {
    const sub = 'f:某部影片 (2024).chs.srt';
    const res = await GET(req(`?path=${encodeURIComponent(VIDEO_REL)}&sub=${encodeURIComponent(sub)}`));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/vtt');
    const text = await res.text();
    expect(text.startsWith('WEBVTT')).toBe(true);
    expect(text).toContain('00:00:01.000 --> 00:00:03.500\n你好');
    expect(text).toContain('00:00:04.000 --> 00:00:06.000\n世界');
  });

  it('外挂 VTT 原样规范化返回', async () => {
    const sub = 'f:某部影片 (2024).en.vtt';
    const res = await GET(req(`?path=${encodeURIComponent(VIDEO_REL)}&sub=${encodeURIComponent(sub)}`));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('hello');
  });

  it('签名有效时可以不带登录 Cookie 访问', async () => {
    guardResponse = Response.json({ error: '未登录' }, { status: 401 });
    const { signLibraryFile } = await import('@/lib/library-sign');
    const exp = Date.now() + 600_000;
    const sig = signLibraryFile(VIDEO_REL, exp);
    const sub = 'f:某部影片 (2024).chs.srt';
    const res = await GET(
      req(`?path=${encodeURIComponent(VIDEO_REL)}&sub=${encodeURIComponent(sub)}&exp=${exp}&sig=${sig}`)
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('你好');
  });

  it('外挂字幕必须同目录同基名：不许读别的文件/子路径穿越', async () => {
    // 不是该视频的字幕文件
    const other = 'f:别的文件.srt';
    await fsp.writeFile(path.join(dir, '别的文件.srt'), '1\n00:00:01,000 --> 00:00:02,000\nx\n', 'utf8');
    expect((await GET(req(`?path=${encodeURIComponent(VIDEO_REL)}&sub=${encodeURIComponent(other)}`))).status).toBe(400);
    // 带路径分隔符的 sub id
    expect((await GET(req(`?path=${encodeURIComponent(VIDEO_REL)}&sub=${encodeURIComponent('f:../x.srt')}`))).status).toBe(400);
    // 非字幕扩展名
    expect((await GET(req(`?path=${encodeURIComponent(VIDEO_REL)}&sub=${encodeURIComponent('f:某部影片 (2024).nfo')}`))).status).toBe(400);
  });

  it('不存在的字幕 → 404；位图内嵌字幕 → 415；未知内嵌流 → 404', async () => {
    const missing = 'f:某部影片 (2024).jp.srt';
    expect((await GET(req(`?path=${encodeURIComponent(VIDEO_REL)}&sub=${encodeURIComponent(missing)}`))).status).toBe(404);
    expect((await GET(req(`?path=${encodeURIComponent(VIDEO_REL)}&sub=e:4`))).status).toBe(415);
    expect((await GET(req(`?path=${encodeURIComponent(VIDEO_REL)}&sub=e:99`))).status).toBe(404);
  });

  it('内嵌文本字幕：调用 ffmpeg 按流索引提取 webvtt 并返回；第二次命中缓存不再调用', async () => {
    fakeSpawnCalls.length = 0;
    const res = await GET(req(`?path=${encodeURIComponent(VIDEO_REL)}&sub=e:3`));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text.startsWith('WEBVTT')).toBe(true);
    expect(text).toContain('内嵌字幕');
    expect(fakeSpawnCalls).toHaveLength(1);
    const args = fakeSpawnCalls[0];
    expect(args).toContain('-map');
    expect(args).toContain('0:3');
    expect(args).toContain('webvtt');
    expect(args.join(' ')).toContain('pipe:1');

    // 第二次请求命中缓存（不再 spawn）
    const res2 = await GET(req(`?path=${encodeURIComponent(VIDEO_REL)}&sub=e:3`));
    expect(res2.status).toBe(200);
    expect(fakeSpawnCalls).toHaveLength(1);
  });

  it('并发请求同一条内嵌字幕只提取一次（在途请求合并，避免重复扫描大文件）', async () => {
    fakeSpawnCalls.length = 0;
    const [a, b] = await Promise.all([
      GET(req(`?path=${encodeURIComponent(VIDEO_REL)}&sub=e:3`)),
      GET(req(`?path=${encodeURIComponent(VIDEO_REL)}&sub=e:3`)),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(await a.text()).toContain('内嵌字幕');
    expect(await b.text()).toContain('内嵌字幕');
    expect(fakeSpawnCalls).toHaveLength(1);
  });

  it('内嵌字幕提取默认超时 5 分钟（大 MKV 顺序扫描约 60s 起），可用环境变量覆盖', async () => {
    const { getSubtitleTimeoutMs } = await import('@/lib/library-tracks-service');
    delete process.env.LIBRARY_SUBTITLE_TIMEOUT_MS;
    expect(getSubtitleTimeoutMs()).toBe(300_000);
    process.env.LIBRARY_SUBTITLE_TIMEOUT_MS = '120000';
    expect(getSubtitleTimeoutMs()).toBe(120_000);
    process.env.LIBRARY_SUBTITLE_TIMEOUT_MS = '100';
    expect(getSubtitleTimeoutMs()).toBe(300_000);
    delete process.env.LIBRARY_SUBTITLE_TIMEOUT_MS;
  });

  it('未启用媒体库 → 503', async () => {
    guardResponse = null;
    delete process.env.LIBRARY_ROOT;
    expect((await GET(req(`?path=${encodeURIComponent(VIDEO_REL)}&sub=e:3`))).status).toBe(503);
  });
});
