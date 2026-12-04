import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DoubanItem } from './types';

const fetchHotList = vi.fn(async (_id: string): Promise<DoubanItem[]> => []);
vi.mock('./douban-weekly', () => ({
  fetchHotList: (id: string) => fetchHotList(id),
}));

const fetchUpstream = vi.fn();
vi.mock('./fetch-utils', () => ({
  fetchUpstream: (...args: unknown[]) => fetchUpstream(...args),
  getCache: () => undefined,
  setCache: () => undefined,
}));

const { fetchTvRecommend, newSearchRowToItem, TV_TAG_SEARCH_TAGS } = await import('./douban-hot');

const hotItem = (id: string): DoubanItem => ({ id, title: id, cover: `https://img/${id}` });

function rows(n: number, prefix: string) {
  return Array.from({ length: n }, (_, i) => ({
    id: `${prefix}${i}`,
    title: `${prefix}${i}`,
    cover: `https://img3.doubanio.com/${prefix}${i}.jpg`,
    rate: '8.0',
  }));
}

function okJson(data: unknown) {
  return { ok: true, json: async () => data };
}

describe('分类标签映射', () => {
  it('每个剧集子分类有各自独立的标签，不再共用同一榜单', () => {
    const tags = Object.values(TV_TAG_SEARCH_TAGS);
    expect(new Set(tags).size).toBe(tags.length);
  });

  it('地区类标签用「电视剧,地区」组合，纪录片用单标签', () => {
    expect(TV_TAG_SEARCH_TAGS['美剧']).toBe('电视剧,美剧');
    expect(TV_TAG_SEARCH_TAGS['英剧']).toBe('电视剧,英剧');
    expect(TV_TAG_SEARCH_TAGS['韩剧']).toBe('电视剧,韩剧');
    expect(TV_TAG_SEARCH_TAGS['日剧']).toBe('电视剧,日剧');
    expect(TV_TAG_SEARCH_TAGS['国产剧']).toBe('电视剧,国产剧');
    expect(TV_TAG_SEARCH_TAGS['港剧']).toBe('电视剧,港剧');
    // 组合标签在豆瓣会被忽略并退回全量剧集，必须单用
    expect(TV_TAG_SEARCH_TAGS['纪录片']).toBe('纪录片');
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
    expect(newSearchRowToItem({ id: '1', title: 'x', cover: 'c', rate: '' })?.rating).toBeUndefined();
    expect(newSearchRowToItem({ id: '1', title: 'x', cover: 'c', rate: '8.6' })?.rating).toBe('8.6');
  });
});

describe('剧集取数', () => {
  beforeEach(() => {
    fetchUpstream.mockReset();
    fetchHotList.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('按分类标签请求豆瓣，翻页用 range=0,20 + start', async () => {
    fetchUpstream.mockResolvedValue(okJson({ data: rows(20, 'a') }));
    await fetchTvRecommend('tv', '美剧', 0, 20);

    const url = fetchUpstream.mock.calls[0][0] as string;
    expect(url).toContain('tags=%E7%94%B5%E8%A7%86%E5%89%A7%2C%E7%BE%8E%E5%89%A7');
    expect(url).toContain('range=0,20');
    expect(url).toContain('start=0');
  });

  it('pageSize 超过单页 20 条时串行补页', async () => {
    fetchUpstream
      .mockResolvedValueOnce(okJson({ data: rows(20, 'a') }))
      .mockResolvedValueOnce(okJson({ data: rows(20, 'b') }));
    const items = await fetchTvRecommend('tv', '韩剧', 0, 30);

    expect(items).toHaveLength(30);
    expect(fetchUpstream).toHaveBeenCalledTimes(2);
    expect(fetchUpstream.mock.calls[1][0]).toContain('start=20');
  });

  it('pageStart 非 0 时从该偏移开始翻页', async () => {
    fetchUpstream.mockResolvedValueOnce(okJson({ data: rows(20, 'p') }));
    await fetchTvRecommend('tv', '日剧', 20, 20);
    expect(fetchUpstream.mock.calls[0][0]).toContain('start=20');
  });

  it('返回空页即停止，不继续请求后续页', async () => {
    fetchUpstream.mockResolvedValueOnce(okJson({ data: [] }));
    const items = await fetchTvRecommend('tv', '英剧', 0, 40);
    expect(items).toEqual([]);
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
  });

  it('频控（data 为 null）时回退周榜，而不是返回空列表', async () => {
    fetchUpstream.mockResolvedValue(okJson({ data: null, r: 1, msg: '检测到有异常请求' }));
    fetchHotList.mockResolvedValue([hotItem('h1'), hotItem('h2')]);

    const items = await fetchTvRecommend('tv', '美剧', 0, 20);
    expect(items.map((i) => i.id)).toEqual(['h1', 'h2']);
    expect(fetchHotList).toHaveBeenCalledWith('douban_tv_global');
  });

  it('网络异常同样回退周榜', async () => {
    fetchUpstream.mockRejectedValue(new Error('timeout'));
    fetchHotList.mockResolvedValue([hotItem('h9')]);
    const items = await fetchTvRecommend('tv', '国产剧', 0, 20);
    expect(items.map((i) => i.id)).toEqual(['h9']);
    expect(fetchHotList).toHaveBeenCalledWith('douban_tv_chinese');
  });

  it('综艺走两个综艺周榜，不请求豆瓣搜索', async () => {
    fetchHotList.mockImplementation(async (id: string) =>
      id === 'douban_show_chinese' ? [hotItem('s1')] : [hotItem('s2')]
    );
    const items = await fetchTvRecommend('show', '热门', 0, 20);
    expect(items.map((i) => i.id)).toEqual(['s1', 's2']);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it('主源与周榜都失败时抛错（交给路由返回 502）', async () => {
    fetchUpstream.mockRejectedValue(new Error('timeout'));
    fetchHotList.mockRejectedValue(new Error('限流'));
    await expect(fetchTvRecommend('tv', '港剧', 0, 20)).rejects.toThrow('限流');
  });
});

describe('主源成功时不应触碰周榜', () => {
  it('正常返回 20 条时只请求一次豆瓣', async () => {
    fetchUpstream.mockReset();
    fetchHotList.mockReset();
    fetchUpstream.mockResolvedValue(okJson({ data: rows(20, 'z') }));
    const items = await fetchTvRecommend('tv', '纪录片', 0, 20);
    expect(items).toHaveLength(20);
    expect(fetchHotList).not.toHaveBeenCalled();
    expect((fetchUpstream.mock.calls[0][0] as string)).toContain('tags=%E7%BA%AA%E5%BD%95%E7%89%87');
  });
});