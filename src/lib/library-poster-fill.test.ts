import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** 上游替身：采集站搜索 / 封面下载都走这里 */
const upstream = {
  calls: [] as string[],
  searchOk: true,
  imageOk: true,
  doubanOk: false,
  /** 自定义搜索行为（按 wd 传片名，返回列表或抛错）；为空时用默认逻辑 */
  onSearch: null as null | ((title: string) => Array<Record<string, unknown>>),
  /** 豆瓣请求的额外耗时（模拟网络延迟，供冷却到期重试用例使用） */
  doubanDelayMs: 0,
};

vi.mock('./fetch-utils', () => ({
  fetchUpstream: vi.fn(async (url: string) => {
    upstream.calls.push(url);
    if (url.includes('douban')) {
      if (upstream.doubanDelayMs > 0) {
        await new Promise((r) => setTimeout(r, upstream.doubanDelayMs));
      }
      const q = decodeURIComponent(new URL(url).searchParams.get('q') || '');
      return upstream.doubanOk
        ? Response.json([{ title: q, img: 'https://img.test/douban.jpg', year: '2024', type: 'movie' }])
        : Response.json([]);
    }
    const wd = decodeURIComponent(new URL(url).searchParams.get('wd') || '');
    if (upstream.onSearch) {
      return Response.json({ list: upstream.onSearch(wd) });
    }
    if (!upstream.searchOk) throw new Error('connect timeout');
    // 片名取 wd 参数回填，保证任意片名都能搜到
    return Response.json({
      list: [{ vod_id: '1', vod_name: wd, vod_pic: 'https://img.test/cover.jpg', vod_year: '2024' }],
    });
  }),
  fetchWithSafeRedirects: vi.fn(async (url: string) => {
    upstream.calls.push(url);
    if (!upstream.imageOk) return { res: new Response('bad', { status: 500 }), finalUrl: url };
    return {
      res: new Response(new Uint8Array(4096).fill(3), {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      }),
      finalUrl: url,
    };
  }),
}));

vi.mock('./library-service', () => ({
  listLibraryTasks: async () => [],
}));

const {
  cancelLibraryPosterFill,
  ensureAutoPosterFillScheduler,
  findExistingPoster,
  getLibraryPosterFillStatus,
  planPosterTargets,
  runAutoPosterFillCheck,
  scheduleAutoPosterFillQuickCheck,
  startLibraryPosterFill,
  stopAutoPosterFillScheduler,
} = await import('./library-poster-fill');
import type { LibraryBrowseItem } from './library-types';

function browseItem(partial: Partial<LibraryBrowseItem> & Pick<LibraryBrowseItem, 'kind' | 'title'>): LibraryBrowseItem {
  const base: LibraryBrowseItem = {
    id: `${partial.kind}:${partial.title}`,
    kind: partial.kind,
    title: partial.title,
    actors: [],
    genres: [],
    size: 1,
    episodes: [
      {
        episode: 1,
        season: 0,
        url: '',
        outputPath: `movies/${partial.title}/${partial.title}.mp4`,
        size: 1,
      },
    ],
  };
  return { ...base, ...partial };
}

let root = '';
let dataDir = '';

async function write(rel: string, content = 'FAKE'): Promise<void> {
  const abs = path.join(root, rel);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, content, 'utf8');
}

async function waitIdle(timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!getLibraryPosterFillStatus().running) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('等待补海报结束超时');
}

async function exists(rel: string): Promise<boolean> {
  try {
    await fsp.access(path.join(root, rel));
    return true;
  } catch {
    return false;
  }
}

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-posterfill-root-'));
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-posterfill-data-'));
  process.env.LIBRARY_ROOT = root;
  process.env.LIBRARY_DATA_DIR = dataDir;
  process.env.LIBRARY_MIN_FREE_GB = '0';
  process.env.SOURCES_FILE = path.join(dataDir, 'no-sources.json');
  process.env.DEFAULT_SOURCES = JSON.stringify([
    { name: '测试源', url: 'https://s1.test/api.php/provide/vod' },
  ]);
  upstream.calls.length = 0;
  upstream.searchOk = true;
  upstream.imageOk = true;
  upstream.doubanOk = false;
  upstream.onSearch = null;
  upstream.doubanDelayMs = 0;
  const g = globalThis as unknown as Record<string, unknown>;
  stopAutoPosterFillScheduler();
  delete g['__libretv_library_index__'];
  delete g['__libretv_library_poster_fill__'];
  delete g['__libretv_library_settings__'];
  delete process.env.LIBRARY_AUTO_POSTER;
  delete process.env.LIBRARY_POSTER_RETRY_COOLDOWN_MS;
  delete process.env.LIBRARY_AUTO_POSTER_INTERVAL_MS;
  delete process.env.LIBRARY_AUTO_POSTER_STARTUP_DELAY_MS;
});

afterEach(async () => {
  const g = globalThis as unknown as Record<string, unknown>;
  stopAutoPosterFillScheduler();
  delete g['__libretv_library_index__'];
  delete g['__libretv_library_poster_fill__'];
  delete g['__libretv_library_settings__'];
  delete process.env.LIBRARY_AUTO_POSTER;
  delete process.env.LIBRARY_POSTER_RETRY_COOLDOWN_MS;
  delete process.env.LIBRARY_AUTO_POSTER_INTERVAL_MS;
  delete process.env.LIBRARY_AUTO_POSTER_STARTUP_DELAY_MS;
  delete process.env.LIBRARY_ROOT;
  delete process.env.LIBRARY_DATA_DIR;
  delete process.env.LIBRARY_MIN_FREE_GB;
  delete process.env.SOURCES_FILE;
  delete process.env.DEFAULT_SOURCES;
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
});

describe('planPosterTargets', () => {
  it('单片目录写目录级 poster；合集目录与 movies 根目录散文件写视频同名封面', () => {
    const items: LibraryBrowseItem[] = [
      browseItem({
        kind: 'movie',
        title: '安娜',
        episodes: [{ episode: 1, season: 0, url: '', outputPath: 'movies/安娜 (2024)/安娜 (2024).mp4', size: 1 }],
      }),
      browseItem({
        kind: 'movie',
        title: '钢铁侠',
        episodes: [
          {
            episode: 1,
            season: 0,
            url: '',
            outputPath: 'movies/漫威合集/01.钢铁侠.mp4',
            size: 1,
          },
        ],
      }),
      browseItem({
        kind: 'movie',
        title: '复仇者联盟',
        episodes: [
          {
            episode: 1,
            season: 0,
            url: '',
            outputPath: 'movies/漫威合集/22.复仇者联盟.mp4',
            size: 1,
          },
        ],
      }),
      browseItem({
        kind: 'movie',
        title: '独居女孩',
        episodes: [{ episode: 1, season: 0, url: '', outputPath: 'movies/独居女孩.mp4', size: 1 }],
      }),
      browseItem({
        kind: 'tv',
        title: '两京十五日',
        episodes: [
          {
            episode: 1,
            season: 1,
            url: '',
            outputPath: 'tv/两京十五日 (2026)/Season 01/两京十五日 (2026) - S01E01.mp4',
            size: 1,
          },
        ],
      }),
    ];
    const targets = planPosterTargets(items);
    expect(targets.map((t) => ({ dir: t.dir, stem: t.stem, title: t.query.title }))).toEqual([
      { dir: 'movies/安娜 (2024)', stem: undefined, title: '安娜' },
      { dir: 'movies/漫威合集', stem: '01.钢铁侠', title: '钢铁侠' },
      { dir: 'movies/漫威合集', stem: '22.复仇者联盟', title: '复仇者联盟' },
      { dir: 'movies', stem: '独居女孩', title: '独居女孩' },
      { dir: 'tv/两京十五日 (2026)', stem: undefined, title: '两京十五日' },
    ]);
    expect(targets[4].query).toEqual({
      title: '两京十五日',
      year: undefined,
      kind: 'tv',
      candidates: ['两京十五日'],
    });
  });

  it('合集目录下的子剧海报写到子剧目录（tv/<合集>/<剧名>），不写到合集根', () => {
    const items: LibraryBrowseItem[] = [
      browseItem({
        kind: 'tv',
        title: '鹰眼',
        episodes: [
          {
            episode: 1,
            season: 1,
            url: '',
            outputPath: 'tv/漫威宇宙系列剧集合集/鹰眼/S01E01.mp4',
            size: 1,
          },
        ],
      }),
      browseItem({
        kind: 'tv',
        title: '安娜',
        episodes: [
          {
            episode: 1,
            season: 1,
            url: '',
            outputPath: 'tv/安娜/8集版/Anna.S01E01.mp4',
            size: 1,
          },
        ],
      }),
    ];
    const targets = planPosterTargets(items);
    expect(targets.map((t) => t.dir)).toEqual(['tv/漫威宇宙系列剧集合集/鹰眼', 'tv/安娜']);
  });

  it('已有本地封面的跳过；外链封面不算本地封面；force 时全部重抓', () => {
    const items: LibraryBrowseItem[] = [
      browseItem({ kind: 'movie', title: '有本地封面', posterUrl: '/api/library/poster?path=x' }),
      browseItem({ kind: 'movie', title: '只有外链封面', posterUrl: 'https://img.test/a.jpg' }),
    ];
    expect(planPosterTargets(items).map((t) => t.query.title)).toEqual(['只有外链封面']);
    expect(planPosterTargets(items, true).map((t) => t.query.title)).toEqual(['有本地封面', '只有外链封面']);
  });
});

describe('findExistingPoster', () => {
  it('目录级封面只在没有同名目标时算数；有同名目标时只认该视频自己的封面', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-posterfind-'));
    try {
      await fsp.writeFile(path.join(dir, 'poster.jpg'), 'x');
      await fsp.writeFile(path.join(dir, '02.某片-poster.jpg'), 'x');
      expect(await findExistingPoster(dir)).toBe(true);
      expect(await findExistingPoster(dir, '01.钢铁侠')).toBe(false);
      expect(await findExistingPoster(dir, '02.某片')).toBe(true);
      expect(await findExistingPoster(path.join(dir, 'missing'), 'x')).toBe(false);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe('library-poster-fill 端到端', () => {
  it('单片目录/合集目录/剧集目录都能补上封面，合集内互不覆盖；二次运行全部跳过', async () => {
    await write('movies/安娜 (2024)/安娜 (2024).mp4');
    await write('movies/漫威合集/01.钢铁侠.mp4');
    await write('movies/漫威合集/22.复仇者联盟.mp4');
    await write('movies/独居女孩.mp4');
    await write('tv/两京十五日 (2026)/Season 01/两京十五日 (2026) - S01E01.mp4');

    const initial = startLibraryPosterFill();
    expect(initial.running).toBe(true);
    await waitIdle();

    const state = getLibraryPosterFillStatus();
    expect(state.running).toBe(false);
    expect(state.total).toBe(5);
    expect(state.done).toBe(5);
    expect(state.fixed).toBe(5);
    expect(state.failed).toBe(0);
    expect(state.errors).toEqual([]);
    expect(state.startedAt).toBeTypeOf('number');
    expect(state.finishedAt).toBeTypeOf('number');

    expect(await exists('movies/安娜 (2024)/poster.jpg')).toBe(true);
    expect(await exists('movies/漫威合集/01.钢铁侠-poster.jpg')).toBe(true);
    expect(await exists('movies/漫威合集/22.复仇者联盟-poster.jpg')).toBe(true);
    expect(await exists('movies/漫威合集/poster.jpg')).toBe(false);
    expect(await exists('movies/独居女孩-poster.jpg')).toBe(true);
    expect(await exists('tv/两京十五日 (2026)/poster.jpg')).toBe(true);
    // 下载写入的字节是封面图（4096 字节），不是空文件/临时文件
    const written = await fsp.readFile(path.join(root, 'movies/安娜 (2024)/poster.jpg'));
    expect(written.length).toBe(4096);
    expect((await fsp.readdir(path.join(root, 'movies/安娜 (2024)'))).filter((n) => n.endsWith('.tmp'))).toEqual([]);

    // 第二次：已有本地封面的条目全部跳过
    const again0 = startLibraryPosterFill();
    expect(again0.running).toBe(true);
    await waitIdle();
    const again = getLibraryPosterFillStatus();
    expect(again.total).toBe(0);
    expect(again.fixed).toBe(0);
    expect(again.failed).toBe(0);
  });

  it('搜索失败记「未找到匹配的封面」，下载失败记「封面下载失败：HTTP 500」', async () => {
    await write('movies/搜不到 (2024)/搜不到 (2024).mp4');
    await write('movies/下不动 (2024)/下不动 (2024).mp4');
    upstream.searchOk = false; // 点播源失败 + 豆瓣空 → 搜不到
    startLibraryPosterFill();
    await waitIdle();
    let state = getLibraryPosterFillStatus();
    expect(state.failed).toBe(2);
    expect(state.errors.map((e) => e.message)).toEqual(['未找到匹配的封面', '未找到匹配的封面']);

    // 换成能搜到但下载失败：错误消息带具体原因，不再只有笼统的「封面下载失败」
    upstream.searchOk = true;
    upstream.imageOk = false;
    startLibraryPosterFill();
    await waitIdle();
    state = getLibraryPosterFillStatus();
    expect(state.failed).toBe(2);
    expect(state.errors.every((e) => e.message === '封面下载失败：HTTP 500')).toBe(true);
  });

  it('源连续失败 3 次后进入冷却（冷却期内不再请求该源），改走豆瓣兜底', async () => {
    for (const name of ['片一', '片二', '片三', '片四']) {
      await write(`movies/${name} (2024)/${name} (2024).mp4`);
    }
    upstream.searchOk = false; // 源一直失败
    upstream.doubanOk = true; // 豆瓣能给出封面
    startLibraryPosterFill();
    await waitIdle();

    const searchCalls = upstream.calls.filter((u) => u.includes('s1.test'));
    const doubanCalls = upstream.calls.filter((u) => u.includes('subject_suggest'));
    expect(searchCalls).toHaveLength(3);
    expect(doubanCalls).toHaveLength(4);
    const state = getLibraryPosterFillStatus();
    expect(state.fixed).toBe(4);
    expect(state.failed).toBe(0);
  });

  it('源只是间歇性超时：冷却结束后会重试，后续片名不再被永久拉黑', async () => {
    // 前 3 条让源失败触发冷却；第 4 条仍在冷却期内（走豆瓣），第 5 条冷却已到期 → 重新请求源并成功
    for (const name of ['片一', '片二', '片三', '片四', '片五']) {
      await write(`movies/${name} (2024)/${name} (2024).mp4`);
    }
    process.env.LIBRARY_POSTER_SOURCE_COOLDOWN_MS = '60';
    upstream.doubanDelayMs = 200; // 每条豆瓣兜底耗时 200ms，第 5 条时冷却（60ms）早已到期
    let calls = 0;
    upstream.onSearch = (title) => {
      calls += 1;
      if (calls <= 3) throw new Error('connect timeout');
      return [{ vod_id: '1', vod_name: title, vod_pic: 'https://img.test/recovered.jpg', vod_year: '2024' }];
    };
    try {
      startLibraryPosterFill();
      await waitIdle();
    } finally {
      delete process.env.LIBRARY_POSTER_SOURCE_COOLDOWN_MS;
      upstream.onSearch = null;
      upstream.doubanDelayMs = 0;
    }
    const state = getLibraryPosterFillStatus();
    expect(calls).toBe(4); // 前 3 条失败触发冷却；第 4 条跳过冷却中的源；第 5 条冷却到期重试成功
    expect(state.fixed).toBe(1);
    expect(state.failed).toBe(4);
  });

  it('未启用媒体库（缺少 LIBRARY_ROOT）时拒绝启动；取消后返回非运行态', async () => {
    delete process.env.LIBRARY_ROOT;
    expect(() => startLibraryPosterFill()).toThrow(/未启用/);
    expect(getLibraryPosterFillStatus().running).toBe(false);

    process.env.LIBRARY_ROOT = root;
    const s = cancelLibraryPosterFill();
    expect(s.running).toBe(false);
  });

  it('片名候选：目录名「老友记.Friends」搜不到时按「老友记」检索并补上封面', async () => {
    await write('tv/老友记.Friends/老友记第1季/S01E01.mp4');
    upstream.onSearch = (wd) => {
      if (wd === '老友记') {
        return [{ vod_id: '1', vod_name: '老友记', vod_pic: 'https://img.test/friends.jpg', vod_year: '1994' }];
      }
      return [];
    };
    startLibraryPosterFill();
    await waitIdle();
    const state = getLibraryPosterFillStatus();
    expect(state.fixed).toBe(1);
    expect(await exists('tv/老友记.Friends/poster.jpg')).toBe(true);
    expect(upstream.calls.some((u) => decodeURIComponent(u).includes('wd=老友记'))).toBe(true);
  });
});

describe('自动补全封面巡检', () => {
  it('runAutoPosterFillCheck 自动启动补海报，并标记 trigger=auto', async () => {
    await write('movies/缺封面 (2024)/缺封面 (2024).mp4');
    const started = await runAutoPosterFillCheck();
    expect(started).toBe(true);
    await waitIdle();
    const state = getLibraryPosterFillStatus();
    expect(state.trigger).toBe('auto');
    expect(state.fixed).toBe(1);
    expect(state.autoEnabled).toBe(true);
    expect(await exists('movies/缺封面 (2024)/poster.jpg')).toBe(true);
  });

  it('搜不到的条目进入冷却：冷却期内自动巡检不再重复请求上游，冷却过期后再试', async () => {
    await write('movies/搜不到 (2024)/搜不到 (2024).mp4');
    upstream.searchOk = false;
    process.env.LIBRARY_POSTER_RETRY_COOLDOWN_MS = '60000';
    await runAutoPosterFillCheck();
    await waitIdle();
    let state = getLibraryPosterFillStatus();
    expect(state.failed).toBe(1);
    expect(Object.keys(state.retryAt || {})).toEqual(['movies/搜不到 (2024)|']);

    // 冷却期内再巡检：目标被跳过，上游请求数不增加
    const callsAfterFirst = upstream.calls.length;
    await runAutoPosterFillCheck();
    await waitIdle();
    state = getLibraryPosterFillStatus();
    expect(state.total).toBe(0);
    expect(upstream.calls.length).toBe(callsAfterFirst);

    // 冷却过期后恢复重试（改为可搜到 → 补上）
    process.env.LIBRARY_POSTER_RETRY_COOLDOWN_MS = '0';
    upstream.searchOk = true;
    await runAutoPosterFillCheck();
    await waitIdle();
    state = getLibraryPosterFillStatus();
    expect(state.fixed).toBe(1);
    expect(await exists('movies/搜不到 (2024)/poster.jpg')).toBe(true);
  });

  it('LIBRARY_AUTO_POSTER=0 时自动巡检不启动；状态里 autoEnabled=false', async () => {
    await write('movies/缺封面 (2024)/缺封面 (2024).mp4');
    process.env.LIBRARY_AUTO_POSTER = '0';
    expect(await runAutoPosterFillCheck()).toBe(false);
    expect(getLibraryPosterFillStatus().running).toBe(false);
    expect(getLibraryPosterFillStatus().autoEnabled).toBe(false);
    expect(await exists('movies/缺封面 (2024)/poster.jpg')).toBe(false);
  });

  it('运行时开关 autoPosterFill 持久化写盘且保留已有并发设置字段', async () => {
    const cfg = await import('./library-config');
    await fsp.writeFile(
      path.join(dataDir, 'library-settings.json'),
      JSON.stringify({ concurrency: 4 }),
      'utf8'
    );
    expect(await cfg.setAutoPosterFill(false)).toBe(false);
    expect(cfg.isAutoPosterFillEnabled()).toBe(false);
    const onDisk = JSON.parse(await fsp.readFile(path.join(dataDir, 'library-settings.json'), 'utf8'));
    expect(onDisk).toEqual({ concurrency: 4, autoPosterFill: false });
    // 改回并发数也不能把 autoPosterFill 冲掉
    await cfg.setRuntimeConcurrency(2);
    const onDisk2 = JSON.parse(await fsp.readFile(path.join(dataDir, 'library-settings.json'), 'utf8'));
    expect(onDisk2).toEqual({ concurrency: 2, autoPosterFill: false });
    await cfg.setAutoPosterFill(true);
    expect(cfg.isAutoPosterFillEnabled()).toBe(true);
  });

  it('调度器幂等创建定时器并暴露 nextCheckAt；stop 后清空', () => {
    process.env.LIBRARY_AUTO_POSTER_INTERVAL_MS = '600000';
    process.env.LIBRARY_AUTO_POSTER_STARTUP_DELAY_MS = '600000';
    ensureAutoPosterFillScheduler();
    const first = getLibraryPosterFillStatus().nextCheckAt;
    expect(typeof first).toBe('number');
    expect(first!).toBeGreaterThan(Date.now());
    ensureAutoPosterFillScheduler(); // 幂等：nextCheckAt 不被重置
    expect(getLibraryPosterFillStatus().nextCheckAt).toBe(first);
    stopAutoPosterFillScheduler();
    expect(getLibraryPosterFillStatus().nextCheckAt).toBeNull();
  });

  it('scheduleAutoPosterFillQuickCheck 在关闭自动巡检时不触发；开启时延迟触发', async () => {
    await write('movies/缺封面 (2024)/缺封面 (2024).mp4');
    process.env.LIBRARY_AUTO_POSTER = '0';
    scheduleAutoPosterFillQuickCheck(0);
    await new Promise((r) => setTimeout(r, 30));
    expect(await exists('movies/缺封面 (2024)/poster.jpg')).toBe(false);

    delete process.env.LIBRARY_AUTO_POSTER;
    scheduleAutoPosterFillQuickCheck(0);
    await waitIdle(3000);
    // 等定时器回调真正跑起来并完成
    const start = Date.now();
    while (Date.now() - start < 3000 && !(await exists('movies/缺封面 (2024)/poster.jpg'))) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(await exists('movies/缺封面 (2024)/poster.jpg')).toBe(true);
  });
});
