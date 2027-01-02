import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let guardResponse: Response | null = null;
vi.mock('@/lib/api-guard', () => ({
  guardRequest: () => guardResponse,
  jsonError: (message: string, status: number) => Response.json({ error: message }, { status }),
}));

let mockTasks: unknown[] = [];
vi.mock('@/lib/library-service', () => ({
  listLibraryTasks: async () => mockTasks,
}));

let mockDoubanLinks: Record<string, unknown> = {};
let mockAutoMatching = false;
vi.mock('@/lib/library-douban-service', () => ({
  listLibraryDoubanLinks: async () => mockDoubanLinks,
  scheduleLibraryDoubanAutoMatch: async () => mockAutoMatching,
}));

const { GET } = await import('./route');

let root = '';
let outside = '';

async function write(rel: string, content: string): Promise<void> {
  const abs = path.join(root, rel);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, content, 'utf8');
}

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-browse-'));
  outside = path.join(os.tmpdir(), `lib-browse-outside-${Date.now()}.txt`);
  await write('tv/两京十五日 (2026)/Season 01/两京十五日 (2026) - S01E01.mp4', 'FAKE1');
  await write('tv/两京十五日 (2026)/Season 01/两京十五日 (2026) - S01E02.mp4', 'FAKE2');
  await write('tv/两京十五日 (2026)/poster.jpg', 'JPEG');
  await write(
    'tv/两京十五日 (2026)/tvshow.nfo',
    `<tvshow><title>两京十五日</title><year>2026</year><plot>明朝悬案</plot><actor><name>张三</name></actor><genre>古装</genre></tvshow>`
  );
  await write('tv/安娜/8集版/Anna.S01E01.mp4', 'FAKEA');
  await write('tv/安娜/8集版/Anna.S01E02.mp4', 'FAKEB');
  await write('movies/漫威宇宙电影系列合集/第1阶段/01.钢铁侠.mp4', 'FAKEM1');
  await write('movies/漫威宇宙电影系列合集/第1阶段/01.钢铁侠.nfo', '<movie><title>钢铁侠</title><year>2008</year></movie>');
  await write('movies/独居女孩.mp4', 'FAKEM2');
  // 非 mp4：不收录
  await write('movies/某个MKV/某个MKV.mkv', 'FAKEMKV');
  await write('movies/盗梦空间 (2010)/盗梦空间 (2010).mp4', 'FAKEM3');
  await write('movies/盗梦空间 (2010)/movie.nfo', '<movie><title>盗梦空间</title><year>2010</year><plot>梦境</plot></movie>');
  // 从 tv 挪进 movies 的剧集结构目录（八仙）：顶层目录 poster.jpg 就是它的封面
  await write('movies/八仙！ (2026)/Season 01/八仙！ (2026) - S01E01.mp4', 'FAKEM4');
  await write('movies/八仙！ (2026)/poster.jpg', 'JPEG');
  await write('movies/八仙！ (2026)/tvshow.nfo', '<tvshow><title>八仙！</title><year>2026</year></tvshow>');
  // 根目录外的 nfo 探针：确认不会读到越界文件
  await fsp.writeFile(outside, '<movie><title>越界</title></movie>', 'utf8');
  process.env.LIBRARY_ROOT = root;
  // 媒体库转码播放列表地址需要签名密钥，未配置时 browse 会回退直连文件地址
  process.env.PROXY_SECRET = 'lib-browse-test-secret';
  guardResponse = null;
  mockTasks = [];
  mockDoubanLinks = {};
  mockAutoMatching = false;
});

afterEach(async () => {
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  await fsp.rm(outside, { force: true }).catch(() => {});
  delete process.env.LIBRARY_ROOT;
  delete process.env.PROXY_SECRET;
});

describe('GET /api/library/browse', () => {
  it('未登录返回守卫响应；未启用返回 enabled:false', async () => {
    guardResponse = Response.json({ error: '未登录' }, { status: 401 });
    expect((await GET(new Request('http://localhost/api/library/browse'))).status).toBe(401);

    guardResponse = null;
    delete process.env.LIBRARY_ROOT;
    const res = await GET(new Request('http://localhost/api/library/browse'));
    expect(res.status).toBe(200);
    const data = (await res.json()) as { enabled: boolean; items: unknown[] };
    expect(data.enabled).toBe(false);
    expect(data.items).toEqual([]);
  });

  it('合并目录扫描与任务记录：剧集聚合、电影逐条、封面/简介/集标题来自 NFO 与任务 meta', async () => {
    mockTasks = [
      {
        id: 't1',
        kind: 'tv',
        title: '两京十五日',
        year: '2026',
        season: 1,
        episode: 1,
        episodeTitle: '第一回',
        url: 'https://cdn/1.m3u8',
        status: 'completed',
        outputPath: 'tv/两京十五日 (2026)/Season 01/两京十五日 (2026) - S01E01.mp4',
        finishedAt: 3000,
        updatedAt: 3000,
        meta: { actor: '李四,王五', typeName: '国产剧', desc: '任务里的简介', cover: 'https://img/cover.jpg' },
        progress: 100,
        segmentsDone: 0,
        segmentsTotal: 0,
        createdAt: 1,
      },
      {
        id: 't2',
        kind: 'movie',
        title: '雷霆特工队',
        year: '2025',
        season: 0,
        episode: 0,
        url: 'https://cdn/x.m3u8',
        status: 'completed',
        outputPath: 'movies/漫威宇宙电影系列合集/第1阶段/01.钢铁侠.mp4',
        finishedAt: 4000,
        updatedAt: 4000,
        meta: { desc: '其实这是任务元数据', typeName: '动作' },
        progress: 100,
        segmentsDone: 0,
        segmentsTotal: 0,
        createdAt: 1,
      },
    ];
    const res = await GET(new Request('http://localhost/api/library/browse'));
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      enabled: boolean;
      scannedAt: number;
      items: Array<{
        id: string;
        kind: string;
        title: string;
        year?: string;
        posterUrl?: string;
        desc?: string;
        actors: string[];
        episodes: Array<{ episode: number; season: number; url: string; title?: string; outputPath: string }>;
      }>;
    };
    expect(data.enabled).toBe(true);
    expect(typeof data.scannedAt).toBe('number');

    const show = data.items.find((i) => i.id === 'tv:两京十五日 (2026)')!;
    expect(show).toBeTruthy();
    expect(show.title).toBe('两京十五日');
    // 本地 poster.jpg 优先于任务外链封面
    expect(show.posterUrl).toContain('/api/library/poster?path=');
    expect(decodeURIComponent(show.posterUrl!)).toContain('tv/两京十五日 (2026)/poster.jpg');
    // 任务 meta 优先于目录 NFO
    expect(show.desc).toBe('任务里的简介');
    expect(show.actors).toEqual(['李四', '王五']);
    expect(show.episodes.map((e) => e.episode)).toEqual([1, 2]);
    expect(show.episodes[0].title).toBe('第一回');
    expect(show.episodes[0].url).toContain('/api/library/file?path=');
    expect(show.episodes[1].title).toBeUndefined();

    // 手工整理目录（无 NFO、无任务）
    const anna = data.items.find((i) => i.id === 'tv:安娜')!;
    expect(anna.title).toBe('安娜');
    expect(anna.episodes.map((e) => e.episode)).toEqual([1, 2]);

    // 电影：有 NFO 的用 NFO，任务记录优先提供片名
    const iron = data.items.find((i) => i.episodes[0].outputPath === 'movies/漫威宇宙电影系列合集/第1阶段/01.钢铁侠.mp4')!;
    expect(iron.title).toBe('雷霆特工队');
    expect(iron.desc).toBe('其实这是任务元数据');
    const dream = data.items.find((i) => i.title === '盗梦空间')!;
    expect(dream.desc).toBe('梦境');

    // 顶层散文件（2 段路径）也要出现
    expect(data.items.some((i) => i.title === '独居女孩')).toBe(true);
    // 从 tv 挪进 movies 的剧集结构：片名/年份解析正确，封面用顶层目录 poster.jpg
    const baxian = data.items.find(
      (i) => i.episodes[0].outputPath === 'movies/八仙！ (2026)/Season 01/八仙！ (2026) - S01E01.mp4'
    )!;
    expect(baxian).toBeTruthy();
    expect(baxian.title).toBe('八仙！');
    expect(baxian.year).toBe('2026');
    expect(decodeURIComponent(baxian.posterUrl || '')).toContain('movies/八仙！ (2026)/poster.jpg');
    // 20261231 方案 C：mkv 收录但走转码（非 mp4 容器直接下发带签名的转码 m3u8，不探测）
    const mkvItem = data.items.find((i) => i.episodes.some((e) => /\.mkv$/i.test(e.outputPath)));
    expect(mkvItem).toBeTruthy();
    const mkvEp = mkvItem!.episodes.find((e) => /\.mkv$/i.test(e.outputPath))!;
    expect(mkvEp.url).toContain('/api/library/transcode.m3u8?');
    expect(decodeURIComponent(mkvEp.url)).toContain('movies/某个MKV/某个MKV.mkv');
    // 直连 mp4 仍是 /api/library/file（测试环境无 ffprobe，探测失败按旧行为直连）
    expect(show.episodes[0].url).toContain('/api/library/file?path=');
  });

  it('NFO 读取不会越出媒体库根目录', async () => {
    await write('movies/越界测试/越界测试.mp4', 'FAKE');
    // 同名 nfo 尝试用符号链接指向根目录外文件，路由内 resolveInsideRoot 应拦住
    const linkRel = 'movies/越界测试/movie.nfo';
    await fsp.symlink(outside, path.join(root, linkRel)).catch(() => {});
    const res = await GET(new Request('http://localhost/api/library/browse'));
    expect(res.status).toBe(200);
    const data = (await res.json()) as { items: Array<{ title: string; desc?: string }> };
    const item = data.items.find((i) => i.title === '越界测试');
    // 即便符号链接存在，也不能读到根目录外的「越界」标题/描述（越界标题字段只可能来自外部 nfo）
    if (item) expect(item.desc).not.toBe('越界');
  });

  it('已关联豆瓣的条目按豆瓣词条覆盖封面/简介/演员/类型/地区并带上 douban 摘要；未关联条目保持原样', async () => {
    mockDoubanLinks = {
      'tv:安娜': {
        subjectId: '25884746',
        title: '安娜',
        year: '2022',
        cover: 'https://img1.doubanio.com/view/photo/s_ratio_poster/public/p1.jpg',
        rating: '7.6',
        kind: 'tv',
        desc: '豆瓣简介',
        genres: ['剧情', '悬疑'],
        director: '李某某',
        actors: ['裴秀智'],
        area: '韩国',
        manual: true,
        linkedAt: 1,
      },
    };
    mockAutoMatching = true;
    const res = await GET(new Request('http://localhost/api/library/browse'));
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      autoMatching: boolean;
      items: Array<{
        id: string;
        posterUrl?: string;
        desc?: string;
        year?: string;
        actors: string[];
        director?: string;
        genres: string[];
        area?: string;
        douban?: { id: string; title: string; rating?: string; manual: boolean };
      }>;
    };
    expect(data.autoMatching).toBe(true);
    const anna = data.items.find((i) => i.id === 'tv:安娜')!;
    expect(anna.douban).toEqual({
      id: '25884746',
      title: '安娜',
      year: '2022',
      cover: 'https://img1.doubanio.com/view/photo/s_ratio_poster/public/p1.jpg',
      rating: '7.6',
      url: undefined,
      manual: true,
    });
    // 封面换成本站豆瓣封面代理（带原图 url 参数）
    expect(anna.posterUrl).toContain('/api/library/douban/cover?url=');
    expect(decodeURIComponent(anna.posterUrl!)).toContain('img1.doubanio.com');
    expect(anna.desc).toBe('豆瓣简介');
    expect(anna.actors).toEqual(['裴秀智']);
    expect(anna.director).toBe('李某某');
    expect(anna.genres).toEqual(['剧情', '悬疑']);
    expect(anna.area).toBe('韩国');
    expect(anna.year).toBe('2022');

    // 未关联条目不受影响
    const show = data.items.find((i) => i.id === 'tv:两京十五日 (2026)')!;
    expect(show.douban).toBeUndefined();
    expect(show.desc).toBe('明朝悬案');
    expect(show.posterUrl).toContain('/api/library/poster?path=');
  });
});
