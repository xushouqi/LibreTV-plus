import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let guardResponse: Response | null = null;
vi.mock('@/lib/api-guard', () => ({
  guardRequest: () => guardResponse,
  jsonError: (message: string, status: number) => Response.json({ error: message }, { status }),
}));

// 任务记录替身（目录索引读真实临时目录，验证「任务记录被清理后仍能由目录索引命中」）
let mockTasks: Array<{
  id: string;
  kind: 'movie' | 'tv' | 'variety';
  title: string;
  season: number;
  episode: number;
  url: string;
  status: string;
  outputPath?: string;
}> = [];
vi.mock('@/lib/library-service', () => ({
  listLibraryTasks: async () => mockTasks,
}));

const { POST } = await import('./route');

let root = '';

function req(body: unknown): Request {
  return new Request('http://localhost/api/library/playable', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-playable-'));
  // 目录里放：一首剧的两集（任务记录只有第 1 集）+ 一部手动放入的电影
  for (const rel of [
    'tv/三体 (2023)/Season 01/三体 (2023) - S01E01.mp4',
    'tv/三体 (2023)/Season 01/三体 (2023) - S01E02.mp4',
    'movies/盗梦空间 (2010)/盗梦空间 (2010).mp4',
  ]) {
    const abs = path.join(root, rel);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, 'FAKE', 'utf8');
  }
  process.env.LIBRARY_ROOT = root;
  guardResponse = null;
  mockTasks = [
    {
      id: 't1',
      kind: 'tv',
      title: '三体 (2023)',
      season: 1,
      episode: 1,
      url: 'https://cdn1/1.m3u8',
      status: 'completed',
      outputPath: 'tv/三体 (2023)/Season 01/三体 (2023) - S01E01.mp4',
    },
  ];
});

afterEach(async () => {
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  delete process.env.LIBRARY_ROOT;
});

describe('POST /api/library/playable', () => {
  it('未登录返回守卫响应；未启用媒体库返回 enabled:false', async () => {
    guardResponse = Response.json({ error: '未登录' }, { status: 401 });
    expect((await POST(req({ titles: ['三体'] }))).status).toBe(401);

    guardResponse = null;
    delete process.env.LIBRARY_ROOT;
    const res = await POST(req({ titles: ['三体'] }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: false, byEpisode: {}, matched: 0, active: false });
  });

  it('按片名（含年份变体）+ 集号返回缓存文件地址：任务记录与目录索引合并命中', async () => {
    const res = await POST(
      req({
        titles: ['三体'],
        season: 1,
        episodes: [
          { episode: 1, url: 'https://cdn1/1.m3u8' },
          { episode: 2, url: 'https://cdn1/2.m3u8' },
          { episode: 3, url: 'https://cdn1/3.m3u8' },
        ],
      })
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { enabled: boolean; byEpisode: Record<string, string>; matched: number };
    expect(data.enabled).toBe(true);
    expect(data.matched).toBe(2);
    // 第 1 集来自任务记录，第 2 集任务记录里没有、靠目录索引命中
    expect(data.byEpisode['1']).toContain('/api/library/file?path=');
    expect(decodeURIComponent(data.byEpisode['1'])).toContain('S01E01.mp4');
    expect(decodeURIComponent(data.byEpisode['2'])).toContain('S01E02.mp4');
    expect(data.byEpisode['3']).toBeUndefined();
  });

  it('播放地址优先命中（同一采集源换季/切片名不同也能对上）；电影按单集匹配', async () => {
    const res = await POST(
      req({
        titles: ['三体'],
        season: 1,
        episodes: [{ episode: 1, url: 'https://cdn1/1.m3u8' }],
      })
    );
    const data = (await res.json()) as { byEpisode: Record<string, string> };
    expect(decodeURIComponent(data.byEpisode['1'])).toContain('S01E01.mp4');

    const movie = await POST(req({ titles: ['盗梦空间'], episodes: [1] }));
    const mdata = (await movie.json()) as { byEpisode: Record<string, string>; matched: number };
    expect(mdata.matched).toBe(1);
    expect(decodeURIComponent(mdata.byEpisode['1'])).toContain('movies/盗梦空间 (2010)/盗梦空间 (2010).mp4');
  });

  it('该片还有入库任务进行中时 active=true（播放页据此轮询）', async () => {
    mockTasks.push({
      id: 't2',
      kind: 'tv',
      title: '三体 (2023)',
      season: 1,
      episode: 3,
      url: 'https://cdn1/3.m3u8',
      status: 'downloading',
      outputPath: undefined,
    });
    const res = await POST(req({ titles: ['三体'], episodes: [1] }));
    const data = (await res.json()) as { active: boolean };
    expect(data.active).toBe(true);

    mockTasks = [{ ...mockTasks[0], id: 't3', title: '别的剧' }];
    const res2 = await POST(req({ titles: ['三体'], episodes: [1] }));
    expect(((await res2.json()) as { active: boolean }).active).toBe(false);
  });

  it('兼容人工整理的旧目录：任意子目录（无 Season NN）只要文件名带 SxxExx 也能命中', async () => {
    const rel = 'tv/安娜/8集版/Anna.Directors.Cut.S01E01.Episode.1.1080p.mp4';
    const abs = path.join(root, rel);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, 'FAKE', 'utf8');
    const res = await POST(
      req({ titles: ['安娜'], season: 1, episodes: [{ episode: 1 }, { episode: 2 }] })
    );
    const data = (await res.json()) as { byEpisode: Record<string, string>; matched: number };
    expect(data.matched).toBe(1);
    expect(decodeURIComponent(data.byEpisode['1'])).toContain(rel);
    expect(data.byEpisode['2']).toBeUndefined();
  });

  it('缺 titles / 非法 JSON → 400', async () => {
    expect((await POST(req({ episodes: [1] }))).status).toBe(400);
    const bad = new Request('http://localhost/api/library/playable', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{oops',
    });
    expect((await POST(bad)).status).toBe(400);
  });
});
