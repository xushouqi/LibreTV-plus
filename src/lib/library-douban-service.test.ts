import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

type FetchMock = (url: string, opts?: { headers?: Record<string, string> }) => Promise<Response>;

let fetchImpl: FetchMock;

vi.mock('./fetch-utils', () => {
  const cache = new Map<string, { value: unknown; expiresAt: number }>();
  return {
    fetchUpstream: (url: string, opts?: { headers?: Record<string, string> }) => fetchImpl(url, opts),
    getCache: (key: string) => {
      const e = cache.get(key);
      if (!e) return undefined;
      if (Date.now() > e.expiresAt) {
        cache.delete(key);
        return undefined;
      }
      return e.value;
    },
    setCache: (key: string, value: unknown, ttlMs: number) => {
      cache.set(key, { value, expiresAt: Date.now() + ttlMs });
    },
    __resetCache: () => cache.clear(),
  };
});

const service = await import('./library-douban-service');
const fetchUtils = (await import('./fetch-utils')) as unknown as { __resetCache: () => void };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function suggestItem(id: string, title: string, year: string) {
  return {
    id,
    title,
    sub_title: title,
    year,
    type: 'movie',
    img: `https://img1.doubanio.com/view/photo/s_ratio_poster/public/p${id}.jpg`,
    url: `https://movie.douban.com/subject/${id}/`,
  };
}

function rexxarSubject(id: string, title: string, type: 'movie' | 'tv') {
  return {
    id,
    title,
    original_title: title,
    year: '2008',
    type,
    pic: { large: `https://img3.doubanio.com/view/photo/m_ratio_poster/public/p${id}.jpg` },
    rating: { value: 9.2 },
    genres: ['剧情', '犯罪'],
    directors: [{ name: '导演甲' }],
    actors: [{ name: '演员甲' }, { name: '演员乙' }],
    countries: ['美国'],
    intro: '剧情简介',
  };
}

let dataDir = '';

beforeEach(async () => {
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-douban-'));
  process.env.LIBRARY_DATA_DIR = dataDir;
  fetchUtils.__resetCache();
  fetchImpl = async () => jsonResponse([], 404);
});

afterEach(async () => {
  delete process.env.LIBRARY_DATA_DIR;
  await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
});

describe('searchDoubanSubjects', () => {
  it('请求豆瓣 suggest 并解析候选；相同查询命中缓存不重复请求', async () => {
    const calls: Array<{ url: string; headers?: Record<string, string> }> = [];
    fetchImpl = async (url, opts) => {
      calls.push({ url, headers: opts?.headers });
      return jsonResponse([suggestItem('100001', '让子弹飞', '2010')]);
    };
    const items = await service.searchDoubanSubjects('让子弹飞');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: '100001', title: '让子弹飞', year: '2010' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain('subject_suggest?q=' + encodeURIComponent('让子弹飞'));
    expect(calls[0].headers?.Referer).toContain('movie.douban.com');

    await service.searchDoubanSubjects('让子弹飞');
    expect(calls).toHaveLength(1);

    // 空查询直接返回空，不发请求
    expect(await service.searchDoubanSubjects('   ')).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it('上游返回非 2xx 时抛错', async () => {
    fetchImpl = async () => jsonResponse({ msg: 'blocked' }, 403);
    await expect(service.searchDoubanSubjects('测试查询失败')).rejects.toThrow(/豆瓣搜索失败/);
  });
});

describe('fetchDoubanSubject', () => {
  it('电影路径不通时回退 tv 路径；补 Referer 头；解析详情', async () => {
    const urls: string[] = [];
    fetchImpl = async (url, opts) => {
      urls.push(url);
      expect(opts?.headers?.Referer).toBe('https://m.douban.com/');
      if (url.includes('/movie/2373101')) return jsonResponse({ code: 404 }, 404);
      if (url.includes('/tv/2373101')) return jsonResponse(rexxarSubject('2373101', '绝命毒师 第一季', 'tv'));
      return jsonResponse({}, 404);
    };
    const link = await service.fetchDoubanSubject('2373101');
    expect(urls).toEqual([
      'https://m.douban.com/rexxar/api/v2/movie/2373101',
      'https://m.douban.com/rexxar/api/v2/tv/2373101',
    ]);
    expect(link.kind).toBe('tv');
    expect(link.rating).toBe('9.2');
    expect(link.cover).toContain('img3.doubanio.com');
    expect(link.actors).toEqual(['演员甲', '演员乙']);

    // 再次请求命中缓存
    await service.fetchDoubanSubject('2373101');
    expect(urls).toHaveLength(2);
  });

  it('非法条目 id 抛错；两条路径都失败抛错', async () => {
    await expect(service.fetchDoubanSubject('abc')).rejects.toThrow(/不合法/);
    fetchImpl = async () => jsonResponse({}, 404);
    await expect(service.fetchDoubanSubject('2373102')).rejects.toThrow(/豆瓣条目详情获取失败/);
  });
});

describe('关联存储与手动关联', () => {
  it('手动关联写入内存与磁盘；列表可读；自动匹配不会覆盖已关联条目', async () => {
    fetchImpl = async (url) => {
      if (url.includes('/tv/2373201')) return jsonResponse(rexxarSubject('2373201', '绝命毒师 第一季', 'tv'));
      return jsonResponse({}, 404);
    };
    const saved = await service.linkLibraryDoubanSubject('tv:绝命毒师', '2373201');
    expect(saved.manual).toBe(true);
    expect(saved.subjectId).toBe('2373201');

    const links = await service.listLibraryDoubanLinks();
    expect(links['tv:绝命毒师']?.subjectId).toBe('2373201');

    const file = service.libraryDoubanLinksFile(dataDir);
    const onDisk = JSON.parse(await fsp.readFile(file, 'utf8')) as {
      links: Record<string, { subjectId: string; manual?: boolean }>;
    };
    expect(onDisk.links['tv:绝命毒师']).toMatchObject({ subjectId: '2373201', manual: true });

    // 已关联的条目不会再进自动匹配队列
    const pending = await service.scheduleLibraryDoubanAutoMatch([
      { id: 'tv:绝命毒师', title: '绝命毒师', kind: 'tv' },
    ]);
    expect(pending).toBe(false);
  });

  it('手动解除关联：删除关联并记入手动解除名单，后台自动匹配不再覆盖', async () => {
    fetchImpl = async (url) => {
      if (url.includes('/tv/2373202')) return jsonResponse(rexxarSubject('2373202', '安娜', 'tv'));
      return jsonResponse({}, 404);
    };
    await service.linkLibraryDoubanSubject('tv:安娜', '2373202');
    await service.unlinkLibraryDouban('tv:安娜');
    expect(await service.listLibraryDoubanLinks()).toEqual({});

    let suggestCalls = 0;
    fetchImpl = async (url) => {
      if (url.includes('subject_suggest')) {
        suggestCalls += 1;
        return jsonResponse([suggestItem('2373202', '安娜 第一季', '2022')]);
      }
      return jsonResponse({}, 404);
    };
    const pending = await service.scheduleLibraryDoubanAutoMatch([
      { id: 'tv:安娜', title: '安娜', kind: 'tv' },
    ]);
    expect(pending).toBe(false);
    await service.waitLibraryDoubanAutoMatchIdle(100);
    expect(suggestCalls).toBe(0);
    expect(await service.listLibraryDoubanLinks()).toEqual({});
  });
});

describe('后台自动匹配', () => {
  it('未关联条目自动匹配最合适的豆瓣词条并落盘（manual=false）；无结果记录冷却', async () => {
    fetchImpl = async (url) => {
      if (url.includes('subject_suggest')) {
        const q = decodeURIComponent(url.split('q=')[1] || '');
        if (q === '绝命毒师') {
          return jsonResponse([
            suggestItem('2373301', '绝命毒师 第一季', '2008'),
            suggestItem('2373302', '绝命毒师 第五季', '2012'),
          ]);
        }
        return jsonResponse([]);
      }
      if (url.includes('/tv/2373301')) return jsonResponse(rexxarSubject('2373301', '绝命毒师 第一季', 'tv'));
      if (url.includes('/tv/2373302')) return jsonResponse(rexxarSubject('2373302', '绝命毒师 第五季', 'tv'));
      return jsonResponse({}, 404);
    };
    const pending = await service.scheduleLibraryDoubanAutoMatch([
      { id: 'tv:绝命毒师', title: '绝命毒师', year: '2008', kind: 'tv' },
      { id: 'tv:查无此片', title: '查无此片', kind: 'tv' },
    ]);
    expect(pending).toBe(true);
    await service.waitLibraryDoubanAutoMatchIdle(3000);

    const links = await service.listLibraryDoubanLinks();
    // 绝命毒师：年份 2008 命中第一季，而不是第五季
    expect(links['tv:绝命毒师']?.subjectId).toBe('2373301');
    expect(links['tv:绝命毒师']?.manual).toBe(false);
    expect(links['tv:查无此片']).toBeUndefined();

    // 无结果的条目记了 attempts；再次调度不再重复排
    const onDisk = JSON.parse(await fsp.readFile(service.libraryDoubanLinksFile(dataDir), 'utf8')) as {
      attempts: Record<string, number>;
    };
    expect(typeof onDisk.attempts['tv:查无此片']).toBe('number');
    expect(
      await service.scheduleLibraryDoubanAutoMatch([
        { id: 'tv:绝命毒师', title: '绝命毒师', year: '2008', kind: 'tv' },
        { id: 'tv:查无此片', title: '查无此片', kind: 'tv' },
      ])
    ).toBe(false);
  });

  it('类型不符的候选不会被关联（电影条目不会挑到同名剧集，反之亦然）', async () => {
    fetchImpl = async (url) => {
      if (url.includes('subject_suggest')) {
        return jsonResponse([suggestItem('2373401', '同名作品', '2020')]);
      }
      if (url.includes('/tv/2373401')) return jsonResponse(rexxarSubject('2373401', '同名作品', 'tv'));
      return jsonResponse({}, 404);
    };
    const matched = await service.matchLibraryDouban({
      id: 'movie:同名作品',
      title: '同名作品',
      kind: 'movie',
    });
    expect(matched).toBeNull();

    // 同一条目按剧集询问则可以匹配到（tv 详情）
    const tvMatched = await service.matchLibraryDouban({
      id: 'tv:同名作品',
      title: '同名作品',
      kind: 'tv',
    });
    expect(tvMatched?.subjectId).toBe('2373401');
  });

  it('重新自动匹配：找不到时返回 null 且不写关联', async () => {
    fetchImpl = async () => jsonResponse([]);
    const res = await service.autoLinkLibraryDouban({
      id: 'movie:没有这部片',
      title: '没有这部片',
      kind: 'movie',
    });
    expect(res).toBeNull();
    expect(await service.listLibraryDoubanLinks()).toEqual({});
  });

  it('重新自动匹配成功会覆盖手动解除状态并落盘', async () => {
    fetchImpl = async (url) => {
      if (url.includes('subject_suggest')) {
        return jsonResponse([suggestItem('2373501', '肖申克的救赎', '1994')]);
      }
      if (url.includes('/movie/2373501')) {
        return jsonResponse(rexxarSubject('2373501', '肖申克的救赎', 'movie'));
      }
      return jsonResponse({}, 404);
    };
    await service.unlinkLibraryDouban('movie:肖申克的救赎.mp4');
    const link = await service.autoLinkLibraryDouban({
      id: 'movie:肖申克的救赎.mp4',
      title: '肖申克的救赎',
      year: '1994',
      kind: 'movie',
    });
    expect(link?.subjectId).toBe('2373501');
    expect(link?.manual).toBe(false);
    const links = await service.listLibraryDoubanLinks();
    expect(links['movie:肖申克的救赎.mp4']?.subjectId).toBe('2373501');
  });
});
