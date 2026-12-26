import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DoubanItem } from './types';

const fetchHotList = vi.fn(async (_id: string): Promise<DoubanItem[]> => []);
vi.mock('./douban-weekly', () => ({
  fetchHotList: (id: string) => fetchHotList(id),
}));

const fetchUpstream = vi.fn();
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

const { fetchTvRecommend } = await import('./douban-hot');

const hotItem = (id: string): DoubanItem => ({ id, title: id, cover: `https://img/${id}` });
const rows = (n: number, prefix: string) =>
  Array.from({ length: n }, (_, i) => ({
    id: `${prefix}${i}`,
    title: `${prefix}${i}`,
    cover: `https://img3.doubanio.com/${prefix}${i}.jpg`,
    rate: '8.0',
  }));
const okJson = (data: unknown) => ({ ok: true, json: async () => data });
const blocked = () => okJson({ data: null, r: 1, msg: '检测到有异常请求' });

/**
 * 反证测试：确认「不同分类被限流后不会拿到相同内容」这条断言真的有效。
 *
 * 如果实现退化成「整类回退到共享周榜」，下面这个用例必然失败——
 * 因为韩剧和日剧都会拿到同一个 douban_tv_global 的内容。
 */
describe('反证：分类内容不得趋同', () => {
  beforeEach(() => {
    fetchUpstream.mockReset();
    fetchHotList.mockReset();
    store.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('韩剧/日剧/日本动画/纪录片 四个分类被限流时，结果必须两两不同', async () => {
    const tags = ['韩剧', '日剧', '日本动画', '纪录片'];

    // 先让每个分类各自成功一次，写入各自的 last-good
    for (const tag of tags) {
      fetchUpstream.mockResolvedValueOnce(okJson({ data: rows(20, tag) }));
      const items = await fetchTvRecommend('tv', tag, 0, 20);
      expect(items[0].id).toBe(`${tag}0`);
    }

    // 清短缓存，保留 last-good，然后模拟全面限流
    for (const tag of tags) store.delete(`tv-recommend:tv:${tag}:0:20`);
    fetchUpstream.mockResolvedValue(blocked());
    // 周榜故意返回同一份内容，用来暴露「共享回退」缺陷
    fetchHotList.mockResolvedValue([hotItem('SHARED_GLOBAL')]);

    const results: Record<string, string[]> = {};
    for (const tag of tags) {
      const items = await fetchTvRecommend('tv', tag, 0, 20);
      results[tag] = items.map((i) => i.id);
    }

    for (const tag of tags) {
      expect(results[tag][0]).toBe(`${tag}0`);
      expect(results[tag]).not.toContain('SHARED_GLOBAL');
    }

    // 两两互不相同
    for (let i = 0; i < tags.length; i++) {
      for (let j = i + 1; j < tags.length; j++) {
        expect(results[tags[i]][0]).not.toBe(results[tags[j]][0]);
      }
    }
  });
});