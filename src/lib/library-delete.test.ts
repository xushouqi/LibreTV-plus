import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// 下载器替身：把临时视频文件直接写好，入库任务会把它改名到最终路径
vi.mock('./library-downloader', () => ({
  downloadToFile: vi.fn(
    async (opts: {
      outputFile: string;
      onProgress?: (p: { current: number; total: number; percentage: number; status: 'downloading' | 'processing' }) => void;
    }) => {
      await fsp.mkdir(path.dirname(opts.outputFile), { recursive: true });
      await fsp.writeFile(opts.outputFile, Buffer.from('FAKE-MP4-DATA'));
      opts.onProgress?.({ current: 1, total: 1, percentage: 100, status: 'downloading' });
      return { durationSeconds: 1200, kind: 'hls' as const };
    }
  ),
}));

const jellyfinCalls: Array<Array<{ path: string; updateType?: string }>> = [];
vi.mock('./jellyfin', () => ({
  notifyJellyfinUpdate: vi.fn(async (_cfg: unknown, updates: Array<{ path: string; updateType?: string }>) => {
    jellyfinCalls.push(updates);
    return { ok: true, method: 'MediaUpdated' };
  }),
  testJellyfinConnection: vi.fn(async () => ({ ok: true })),
}));

vi.mock('./cms-detail', () => ({
  fetchCmsDetail: vi.fn(async () => ({
    episodes: ['https://cdn.example.com/1.m3u8'],
    videoInfo: { sourceKey: 's1', sourceName: '测试源', sourceUrl: 'https://cms.example.com/api.php/provide/vod' },
  })),
}));

const service = await import('./library-service');
const subs = await import('./library-subscriptions');
const libraryDelete = await import('./library-delete');
const indexLib = await import('./library-index');

let root = '';
let dataDir = '';

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('等待条件超时');
}

async function waitAllCompleted(): Promise<void> {
  await waitFor(async () => {
    const tasks = await service.listLibraryTasks();
    return tasks.length > 0 && tasks.every((t) => t.status === 'completed');
  });
}

function showRel(name: string, ep: number): string {
  const pad = String(ep).padStart(2, '0');
  return `tv/${name}/Season 01/${name} - S01E${pad}.mp4`;
}

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-del-root-'));
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-del-data-'));
  process.env.LIBRARY_ROOT = root;
  process.env.LIBRARY_DATA_DIR = dataDir;
  process.env.LIBRARY_MIN_FREE_GB = '0';
  process.env.LIBRARY_CONCURRENCY = '1';
  process.env.LIBRARY_AUTO_RETRY_MAX = '0';
  delete process.env.JELLYFIN_URL;
  delete process.env.JELLYFIN_API_KEY;
  jellyfinCalls.length = 0;
  const g = globalThis as unknown as Record<string, unknown>;
  const oldState = g['__libretv_library_state__'] as { retryTimer?: ReturnType<typeof setTimeout> | null } | undefined;
  if (oldState?.retryTimer) clearTimeout(oldState.retryTimer);
  delete g['__libretv_library_state__'];
  delete g['__libretv_library_settings__'];
  delete g['__libretv_library_index__'];
  subs.stopSubscriptionScheduler();
  subs.resetSubscriptionState();
});

afterEach(async () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const oldState = g['__libretv_library_state__'] as { retryTimer?: ReturnType<typeof setTimeout> | null } | undefined;
  if (oldState?.retryTimer) clearTimeout(oldState.retryTimer);
  delete g['__libretv_library_state__'];
  delete g['__libretv_library_settings__'];
  delete g['__libretv_library_index__'];
  subs.stopSubscriptionScheduler();
  subs.resetSubscriptionState();
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  delete process.env.LIBRARY_ROOT;
  delete process.env.LIBRARY_DATA_DIR;
  delete process.env.LIBRARY_MIN_FREE_GB;
  delete process.env.LIBRARY_CONCURRENCY;
  delete process.env.LIBRARY_AUTO_RETRY_MAX;
  delete process.env.JELLYFIN_URL;
  delete process.env.JELLYFIN_API_KEY;
});

describe('媒体库删除 · 剧集/综艺', () => {
  it('整部删除：清掉剧目录、任务记录与订阅记录，通知 Jellyfin Deleted 并刷新索引', async () => {
    process.env.JELLYFIN_URL = 'http://jellyfin.local:8096';
    process.env.JELLYFIN_API_KEY = 'test-key';
    const name = '测试剧 (2026)';
    await service.createLibraryBatch({
      kind: 'tv',
      title: '测试剧',
      year: '2026',
      season: 1,
      episodes: [
        { episode: 1, url: 'https://cdn.example.com/1.m3u8', episodeTitle: '第1集' },
        { episode: 2, url: 'https://cdn.example.com/2.m3u8', episodeTitle: '第2集' },
      ],
      meta: { typeName: '国产剧' },
    });
    await waitAllCompleted();
    const showDir = path.join(root, 'tv', name);
    expect(await fsp.access(path.join(showDir, 'tvshow.nfo')).then(() => true)).toBe(true);
    // 建一条订阅（当前两集已在库中，不会新增任务）
    await subs.createSubscription({
      kind: 'tv',
      title: '测试剧',
      year: '2026',
      season: 1,
      source: { key: 's1', name: '测试源', url: 'https://cms.example.com/api.php/provide/vod' },
      vodId: '100',
      episodes: [
        { episode: 1, url: 'https://cdn.example.com/1.m3u8' },
        { episode: 2, url: 'https://cdn.example.com/2.m3u8' },
      ],
    });
    expect((await subs.listSubscriptions()).length).toBe(1);
    // 注意：入库完成时每集还会异步发一条 Created 通知（任务先标 completed 落盘，通知后发），
    // 可能晚于这里到达，因此不靠「清空记录」，而是后面按 Deleted 类型筛选出删除通知

    const r = await libraryDelete.deleteLibraryMedia({ scope: 'item', outputPath: showRel(name, 1) });
    expect(r.itemRemoved).toBe(true);
    expect(r.removedTasks).toBe(2);
    expect(r.removedSubscriptions).toBe(1);
    expect(r.deletedVideoPaths.sort()).toEqual([showRel(name, 1), showRel(name, 2)].sort());
    expect(r.freedBytes).toBeGreaterThan(0);
    expect(await fsp.access(showDir).then(() => true).catch(() => false)).toBe(false);
    expect(await service.listLibraryTasks()).toHaveLength(0);
    expect(await subs.listSubscriptions()).toHaveLength(0);
    // 索引缓存已失效：重新扫描为空
    expect(await indexLib.getLibraryIndex()).toHaveLength(0);
    // Jellyfin 通知：删除类型，路径为容器内绝对路径（含剧目录与两集视频）
    const deletedCalls = jellyfinCalls.filter(
      (ups) => ups.length > 0 && ups.every((u) => u.updateType === 'Deleted')
    );
    expect(deletedCalls).toHaveLength(1);
    const updates = deletedCalls[0];
    expect(updates.every((u) => u.updateType === 'Deleted')).toBe(true);
    const paths = updates.map((u) => u.path);
    expect(paths).toContain(`${root}/tv/${name}`);
    expect(paths).toContain(`${root}/${showRel(name, 1)}`);
  });

  it('单集删除：只删该集与其同名 NFO，保留其余集与 tvshow.nfo；订阅保留', async () => {
    const name = '两集剧 (2026)';
    await service.createLibraryBatch({
      kind: 'tv',
      title: '两集剧',
      year: '2026',
      season: 1,
      episodes: [
        { episode: 1, url: 'https://cdn.example.com/1.m3u8' },
        { episode: 2, url: 'https://cdn.example.com/2.m3u8' },
      ],
      meta: { typeName: '国产剧' },
    });
    await waitAllCompleted();
    await subs.createSubscription({
      kind: 'tv',
      title: '两集剧',
      year: '2026',
      season: 1,
      source: { key: 's1', name: '测试源', url: 'https://cms.example.com/api.php/provide/vod' },
      vodId: '200',
      episodes: [
        { episode: 1, url: 'https://cdn.example.com/1.m3u8' },
        { episode: 2, url: 'https://cdn.example.com/2.m3u8' },
      ],
    });
    const ep1 = showRel(name, 1);
    const ep2 = showRel(name, 2);
    const r = await libraryDelete.deleteLibraryMedia({ scope: 'episode', outputPath: ep1 });
    expect(r.itemRemoved).toBe(false);
    expect(r.deletedFiles).toBe(2); // 视频 + 同名 .nfo
    expect(r.removedTasks).toBe(1);
    expect(r.removedSubscriptions).toBe(0);
    expect(await fsp.access(path.join(root, ep1)).then(() => true).catch(() => false)).toBe(false);
    expect(await fsp.access(path.join(root, ep1.replace(/\.mp4$/, '.nfo'))).then(() => true).catch(() => false)).toBe(false);
    expect(await fsp.access(path.join(root, ep2)).then(() => true)).toBe(true);
    expect(await fsp.access(path.join(root, 'tv', name, 'tvshow.nfo')).then(() => true)).toBe(true);
    const remainTasks = await service.listLibraryTasks();
    expect(remainTasks).toHaveLength(1);
    expect(remainTasks[0].episode).toBe(2);
    expect(await subs.listSubscriptions()).toHaveLength(1);
    const idx = await indexLib.getLibraryIndex();
    expect(idx.map((e) => e.outputPath)).toEqual([ep2]);
  });

  it('合集目录下的子剧整部删除：只删该子剧目录，合集里的其它剧保留', async () => {
    const base = path.join(root, 'tv', '漫威宇宙系列剧集合集');
    await fsp.mkdir(path.join(base, '鹰眼'), { recursive: true });
    await fsp.mkdir(path.join(base, '假如'), { recursive: true });
    await fsp.writeFile(path.join(base, '鹰眼', 'S01E01.mp4'), 'hawk1');
    await fsp.writeFile(path.join(base, '鹰眼', 'S01E02.mp4'), 'hawk2');
    await fsp.writeFile(path.join(base, '假如', 'What If S02E01.mp4'), 'whatif1');
    await fsp.writeFile(path.join(base, 'poster.jpg'), 'poster');

    const r = await libraryDelete.deleteLibraryMedia({
      scope: 'item',
      outputPath: 'tv/漫威宇宙系列剧集合集/鹰眼/S01E01.mp4',
    });
    expect(r.success).toBe(true);
    expect(r.itemRemoved).toBe(true);
    expect(r.deletedVideoPaths.sort()).toEqual([
      'tv/漫威宇宙系列剧集合集/鹰眼/S01E01.mp4',
      'tv/漫威宇宙系列剧集合集/鹰眼/S01E02.mp4',
    ]);
    // 鹰眼目录被删掉，合集目录、其它子剧与合集封面保留
    expect(await fsp.access(path.join(base, '鹰眼')).then(() => true).catch(() => false)).toBe(false);
    expect(await fsp.readFile(path.join(base, '假如', 'What If S02E01.mp4'), 'utf8')).toBe('whatif1');
    expect(await fsp.readFile(path.join(base, 'poster.jpg'), 'utf8')).toBe('poster');
  });

  it('合集目录下的子剧单集删除：只删该集，兄弟集与其它剧保留', async () => {
    const base = path.join(root, 'tv', '漫威宇宙系列剧集合集');
    await fsp.mkdir(path.join(base, '鹰眼'), { recursive: true });
    await fsp.mkdir(path.join(base, '假如'), { recursive: true });
    await fsp.writeFile(path.join(base, '鹰眼', 'S01E01.mp4'), 'hawk1');
    await fsp.writeFile(path.join(base, '鹰眼', 'S01E02.mp4'), 'hawk2');
    await fsp.writeFile(path.join(base, '假如', 'What If S02E01.mp4'), 'whatif1');

    const r = await libraryDelete.deleteLibraryMedia({
      scope: 'episode',
      outputPath: 'tv/漫威宇宙系列剧集合集/鹰眼/S01E01.mp4',
    });
    expect(r.success).toBe(true);
    expect(r.itemRemoved).toBe(false);
    expect(await fsp.access(path.join(base, '鹰眼', 'S01E01.mp4')).then(() => true).catch(() => false)).toBe(false);
    expect(await fsp.readFile(path.join(base, '鹰眼', 'S01E02.mp4'), 'utf8')).toBe('hawk2');
    expect(await fsp.readFile(path.join(base, '假如', 'What If S02E01.mp4'), 'utf8')).toBe('whatif1');
  });

  it('删除最后一集：整剧目录（含 tvshow.nfo）一并清理，条目消失', async () => {
    const name = '独集剧 (2026)';
    await service.createLibraryTask({
      kind: 'tv',
      title: '独集剧',
      year: '2026',
      season: 1,
      episode: 1,
      url: 'https://cdn.example.com/1.m3u8',
    });
    await waitAllCompleted();
    const r = await libraryDelete.deleteLibraryMedia({ scope: 'episode', outputPath: showRel(name, 1) });
    expect(r.itemRemoved).toBe(true);
    expect(r.removedTasks).toBe(1);
    expect(await fsp.access(path.join(root, 'tv', name)).then(() => true).catch(() => false)).toBe(false);
    expect(await indexLib.getLibraryIndex()).toHaveLength(0);
  });
});

describe('媒体库删除 · 电影', () => {
  it('单片目录：整目录删除（视频 + movie.nfo + 海报/字幕）', async () => {
    const name = '盗梦空间 (2010)';
    await service.createLibraryTask({
      kind: 'movie',
      title: '盗梦空间',
      year: '2010',
      url: 'https://cdn.example.com/m.m3u8',
    });
    await waitAllCompleted();
    const dir = path.join(root, 'movies', name);
    await fsp.writeFile(path.join(dir, 'poster.jpg'), 'poster');
    await fsp.writeFile(path.join(dir, '影片字幕.srt'), 'srt');
    const r = await libraryDelete.deleteLibraryMedia({
      scope: 'item',
      outputPath: `movies/${name}/${name}.mp4`,
    });
    expect(r.itemRemoved).toBe(true);
    expect(r.deletedVideoPaths).toEqual([`movies/${name}/${name}.mp4`]);
    expect(r.freedBytes).toBeGreaterThan(0);
    expect(await fsp.access(dir).then(() => true).catch(() => false)).toBe(false);
    expect(await service.listLibraryTasks()).toHaveLength(0);
  });

  it('合集目录：只删该影片与同名附属文件，保留目录与其它影片', async () => {
    const dirRel = 'movies/漫威合集';
    const dirAbs = path.join(root, dirRel);
    await fsp.mkdir(dirAbs, { recursive: true });
    await fsp.writeFile(path.join(dirAbs, '01.钢铁侠.mp4'), 'movie-a');
    await fsp.writeFile(path.join(dirAbs, '01.钢铁侠.nfo'), 'nfo-a');
    await fsp.writeFile(path.join(dirAbs, '01.钢铁侠-poster.jpg'), 'poster-a');
    await fsp.writeFile(path.join(dirAbs, '02.雷神.mp4'), 'movie-b');
    await fsp.writeFile(path.join(dirAbs, 'poster.jpg'), 'shared');

    const r = await libraryDelete.deleteLibraryMedia({
      scope: 'item',
      outputPath: `${dirRel}/01.钢铁侠.mp4`,
    });
    expect(r.deletedFiles).toBe(3);
    expect(r.freedBytes).toBe('movie-a'.length + 'nfo-a'.length + 'poster-a'.length);
    expect(await fsp.access(path.join(dirAbs, '01.钢铁侠.mp4')).then(() => true).catch(() => false)).toBe(false);
    expect(await fsp.access(path.join(dirAbs, '01.钢铁侠.nfo')).then(() => true).catch(() => false)).toBe(false);
    expect(await fsp.access(path.join(dirAbs, '01.钢铁侠-poster.jpg')).then(() => true).catch(() => false)).toBe(false);
    expect(await fsp.readFile(path.join(dirAbs, '02.雷神.mp4'), 'utf8')).toBe('movie-b');
    expect(await fsp.readFile(path.join(dirAbs, 'poster.jpg'), 'utf8')).toBe('shared');
  });

  it('movies 根目录散文件：只删文件与同名海报，不动根目录', async () => {
    await fsp.mkdir(path.join(root, 'movies'), { recursive: true });
    await fsp.writeFile(path.join(root, 'movies', '独居女孩.mp4'), 'movie');
    await fsp.writeFile(path.join(root, 'movies', '独居女孩-poster.jpg'), 'poster');
    await fsp.writeFile(path.join(root, 'movies', '其它影片.mp4'), 'other');

    const r = await libraryDelete.deleteLibraryMedia({ scope: 'item', outputPath: 'movies/独居女孩.mp4' });
    expect(r.deletedFiles).toBe(2);
    expect(await fsp.access(path.join(root, 'movies', '独居女孩.mp4')).then(() => true).catch(() => false)).toBe(false);
    expect(await fsp.access(path.join(root, 'movies', '独居女孩-poster.jpg')).then(() => true).catch(() => false)).toBe(false);
    expect(await fsp.readFile(path.join(root, 'movies', '其它影片.mp4'), 'utf8')).toBe('other');
  });
});

describe('媒体库删除 · 校验与幂等', () => {
  it('拒绝非法 scope / 越界路径 / 非媒体目录 / 电影单集删除', async () => {
    await expect(libraryDelete.deleteLibraryMedia({ scope: 'all', outputPath: 'movies/a.mp4' })).rejects.toThrow(/scope/);
    await expect(libraryDelete.deleteLibraryMedia({ scope: 'item', outputPath: '../etc/passwd' })).rejects.toThrow(/非法的媒体库文件路径/);
    await expect(libraryDelete.deleteLibraryMedia({ scope: 'item', outputPath: 'data/other.mp4' })).rejects.toThrow(/非法的媒体库文件路径/);
    await expect(libraryDelete.deleteLibraryMedia({ scope: 'item', outputPath: 'tv/剧名/../x.mp4' })).rejects.toThrow(/非法的媒体库文件路径/);
    await expect(
      libraryDelete.deleteLibraryMedia({ scope: 'episode', outputPath: 'movies/影片 (2020)/影片 (2020).mp4' })
    ).rejects.toThrow(/单集/);
    await expect(libraryDelete.deleteLibraryMedia({ scope: 'item', outputPath: 'movies/非视频.txt' })).rejects.toThrow(/非法的媒体库文件路径/);
  });

  it('文件已不存在时重复删除仍成功（幂等）', async () => {
    const r = await libraryDelete.deleteLibraryMedia({ scope: 'item', outputPath: 'movies/不存在的影片.mp4' });
    expect(r.success).toBe(true);
    expect(r.freedBytes).toBe(0);
  });
});
