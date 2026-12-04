import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DoubanItem } from './types';

const fetchHotList = vi.fn(async (_id: string): Promise<DoubanItem[]> => []);
vi.mock('./douban-weekly', () => ({
  fetchHotList: (id: string) => fetchHotList(id),
}));

const fetchUpstream = vi.fn();
// 用真实 Map 实现缓存，才能测「限流时返回自己上次的内容」
const store = new Map<string, { value: unknown; expiresAt: number }>();
vi.mock('./fetch-utils', () => ({
  fetchUpstream: (...args: unknown[]) => fetchUpstream(...args),
  getCache: (key: string) => {
    const e = store.get(key);
    if (!e || Date.now() > e.expiresAt) return undefined;
    return e.value;
  },
  setCache: (key: string, value: unknown, ttl: number) => {
    store.set(key, { value, expiresAt: Date.now() + ttl });
  },
}));

const { fetchTvRecommend, newSearchRowToItem, TV_TAG_SEARCH_TAGS, DOUBAN_PAGE, upstreamStartOf } =
  await import('./douban-hot');

const hotItem = (id: string): DoubanItem => ({ id, title: id, cover: `https://img/${id}` });

function rows(n: number, prefix: string) {
  return Array.from({ length: n }, (_, i) => ({
    id: `${prefix}${i}`,
    title: `${prefix}${i}`,
    cover: `https://img3.doubanio.com/${prefix}${i}.jpg`,
    rate: '8.0',
  }));
}

const okJson = (data: unknown) => ({ ok: true, json: async () => data });
const blocked = () => okJson({ data: null, r: 1, msg: '检测到有异常请求' });

describe('分类标签映射', () => {
  it('每个剧集子分类有各自独立的标签，不存在共用', () => {
    const tags = Object.values(TV_TAG_SEARCH_TAGS);
    expect(new Set(tags).size).toBe(tags.length);
  });

  it('地区类用「电视剧,地区」，纪录片用单标签（组合会被豆瓣忽略）', () => {
    expect(TV_TAG_SEARCH_TAGS['美剧']).toBe('电视剧,美剧');
    expect(TV_TAG_SEARCH_TAGS['英剧']).toBe('电视剧,英剧');
    expect(TV_TAG_SEARCH_TAGS['韩剧']).toBe('电视剧,韩剧');
    expect(TV_TAG_SEARCH_TAGS['日剧']).toBe('电视剧,日剧');
    expect(TV_TAG_SEARCH_TAGS['日本动画']).toBe('电视剧,日本动画');
    expect(TV_TAG_SEARCH_TAGS['纪录片']).toBe('纪录片');
  });
});

describe('分页偏移换算', () => {
  it('网页端 50 步长不跳过 20 到 49 之间的条目', () => {
    expect(upstreamStartOf(0, 50)).toBe(0);
    expect(upstreamStartOf(50, 50)).toBe(20);
    expect(upstreamStartOf(100, 50)).toBe(40);
  });

  it('手机端 20 步长与网页端落在同一批上游数据', () => {
    expect(upstreamStartOf(0, 20)).toBe(0);
    expect(upstreamStartOf(20, 20)).toBe(20);
    expect(upstreamStartOf(40, 20)).toBe(40);
  });

  it('异常入参不产生负偏移', () => {
    expect(upstreamStartOf(-50, 50)).toBe(0);
    expect(upstreamStartOf(30, 0)).toBe(0);
  });
});

describe('new_search 字段归一', () => {
  it('缺标题或封面的条目被丢弃', () => {
    expect(newSearchRowToItem({ id: '1', title: 'x', cover: 'https://c/1.jpg' })).toBeDefined();
    expect(newSearchRowToItem({ id: '1', title: 'x' })).toBeUndefined();
    expect(newSearchRowToItem({ title: 'x', cover: 'c' })).toBeUndefined();
  });

  it('rate 为 0 或空时不输出 rating', () => {
    expect(newSearchRowToItem({ id: '1', title: 'x', cover: 'c', rate: '0' })?.rating).toBeUndefined();
    expect(newSearchRowToItem({ id: '1', title: 'x', cover: 'c', rate: '8.6' })?.rating).toBe('8.6');
  });
});

describe('剧集取数', () => {
  beforeEach(() => {
    fetchUpstream.mockReset();
    fetchHotList.mockReset();
    store.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('按分类标签请求豆瓣，range=0,20 + start', async () => {
    fetchUpstream.mockResolvedValue(okJson({ data: rows(20, 'a') }));
    await fetchTvRecommend('tv', '美剧', 0, 30);

    const url = fetchUpstream.mock.calls[0][0] as string;
    expect(url).toContain('range=0,20');
    expect(url).toContain('start=0');
    expect(url).toContain(encodeURIComponent('电视剧,美剧'));
  });

  it('pageSize=30 也只发一个请求，返回 20 条（不为补页触发频控）', async () => {
    fetchUpstream.mockResolvedValue(okJson({ data: rows(20, 'a') }));
    const items = await fetchTvRecommend('tv', '韩剧', 0, 30);

    expect(items).toHaveLength(20);
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
  });

  it('手机端 20 步长换算后 start=20', async () => {
    fetchUpstream.mockResolvedValue(okJson({ data: rows(20, 'p') }));
    await fetchTvRecommend('tv', '日剧', 20, 20);
    expect(fetchUpstream.mock.calls[0][0]).toContain('start=20');
  });

  it('网页端第二页换算为 start=20，不跳过第 20 到 49 条', async () => {
    fetchUpstream.mockResolvedValue(okJson({ data: rows(20, 'p2') }));
    await fetchTvRecommend('tv', '日剧', 50, 50);
    expect(fetchUpstream.mock.calls[0][0]).toContain('start=20');
  });

  it('单次限流会重试一次，成功后正常返回', async () => {
    fetchUpstream
      .mockResolvedValueOnce(blocked())
      .mockResolvedValueOnce(okJson({ data: rows(20, 'b') }));

    const items = await fetchTvRecommend('tv', '纪录片', 0, 20);
    expect(items).toHaveLength(20);
    expect(fetchUpstream).toHaveBeenCalledTimes(2);
  });

  it('被限流时返回该分类自己的历史内容，绝不借用其他分类', async () => {
    fetchUpstream.mockResolvedValueOnce(okJson({ data: rows(20, 'kr') }));
    const first = await fetchTvRecommend('tv', '韩剧', 0, 20);
    expect(first[0].id).toBe('kr0');

    // 清掉短缓存（模拟 30 分钟后过期），保留 last-good
    store.delete('tv-recommend:tv:韩剧:0:20');

    fetchUpstream.mockResolvedValue(blocked());
    const again = await fetchTvRecommend('tv', '韩剧', 0, 20);
    expect(again[0].id).toBe('kr0');
  });

  it('从未成功过且被限流 → 抛错，不给雷同内容', async () => {
    fetchUpstream.mockResolvedValue(blocked());
    await expect(fetchTvRecommend('tv', '日剧', 0, 20)).rejects.toThrow();
  });

  it('不同分类的兜底缓存互不污染', async () => {
    fetchUpstream.mockResolvedValueOnce(okJson({ data: rows(20, 'kr') }));
    await fetchTvRecommend('tv', '韩剧', 0, 20);

    fetchUpstream.mockResolvedValueOnce(okJson({ data: rows(20, 'jp') }));
    await fetchTvRecommend('tv', '日剧', 0, 20);

    store.delete('tv-recommend:tv:韩剧:0:20');
    store.delete('tv-recommend:tv:日剧:0:20');

    fetchUpstream.mockResolvedValue(blocked());
    const kr = await fetchTvRecommend('tv', '韩剧', 0, 20);
    const jp = await fetchTvRecommend('tv', '日剧', 0, 20);
    expect(kr[0].id).toBe('kr0');
    expect(jp[0].id).toBe('jp0');
    expect(kr[0].id).not.toBe(jp[0].id);
  });

  it('单页上限常量与实际返回一致', () => {
    expect(DOUBAN_PAGE).toBe(20);
  });
});

describe('综艺', () => {
  beforeEach(() => {
    fetchUpstream.mockReset();
    fetchHotList.mockReset();
    store.clear();
  });

  it('走两个综艺周榜，不请求豆瓣搜索', async () => {
    fetchHotList.mockImplementation(async (id: string) =>
      id === 'douban_show_chinese' ? [hotItem('s1')] : [hotItem('s2')]
    );
    const items = await fetchTvRecommend('show', '热门', 0, 20);
    expect(items.map((i) => i.id)).toEqual(['s1', 's2']);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it('两个综艺榜都失败时抛错', async () => {
    fetchHotList.mockRejectedValue(new Error('限流'));
    await expect(fetchTvRecommend('show', '热门', 0, 20)).rejects.toThrow('限流');
  });
});