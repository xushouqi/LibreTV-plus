import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DoubanItem } from './types';

const fetchHotList = vi.fn(async (_id: string): Promise<DoubanItem[]> => []);
vi.mock('./douban-weekly', () => ({
  fetchHotList: (id: string) => fetchHotList(id),
}));

const { fetchRecommendFromHotLists, hotListsForRecommend } = await import('./douban-hot');

const item = (id: string): DoubanItem => ({ id, title: id, cover: `https://img/${id}` });

describe('剧集标签 → 周榜映射', () => {
  it('show 固定走两个综艺周榜，忽略 tag', () => {
    expect(hotListsForRecommend('show', '热门')).toEqual([
      'douban_show_chinese',
      'douban_show_global',
    ]);
  });

  it('国内剧标签走国产剧榜，海外剧标签走海外剧榜', () => {
    expect(hotListsForRecommend('tv', '国产剧')).toEqual(['douban_tv_chinese']);
    expect(hotListsForRecommend('tv', '港剧')).toEqual(['douban_tv_chinese']);
    expect(hotListsForRecommend('tv', '美剧')).toEqual(['douban_tv_global']);
    expect(hotListsForRecommend('tv', '韩剧')).toEqual(['douban_tv_global']);
    expect(hotListsForRecommend('tv', '纪录片')).toEqual(['douban_tv_global']);
  });

  it('热门合并国内+海外，未知标签回退到两榜', () => {
    expect(hotListsForRecommend('tv', '热门')).toEqual([
      'douban_tv_chinese',
      'douban_tv_global',
    ]);
    expect(hotListsForRecommend('tv', '未见过')).toEqual([
      'douban_tv_chinese',
      'douban_tv_global',
    ]);
  });
});

describe('周榜合并与分页', () => {
  beforeEach(() => {
    fetchHotList.mockReset();
  });

  it('合并两榜、按 id 去重并保持国内榜在前', async () => {
    fetchHotList.mockImplementation(async (id: string) => {
      if (id === 'douban_tv_chinese') return [item('a'), item('b')];
      return [item('b'), item('c')];
    });
    const result = await fetchRecommendFromHotLists(
      ['douban_tv_chinese', 'douban_tv_global'], 0, 50
    );
    expect(result.map((i) => i.id)).toEqual(['a', 'b', 'c']);
  });

  it('按 pageStart/pageSize 切片，越界返回空数组', async () => {
    fetchHotList.mockResolvedValue([item('a'), item('b'), item('c')]);
    expect((await fetchRecommendFromHotLists(['douban_tv_chinese'], 1, 2)).map((i) => i.id))
      .toEqual(['b', 'c']);
    expect(await fetchRecommendFromHotLists(['douban_tv_chinese'], 10, 2)).toEqual([]);
  });

  it('单个榜单失败不影响另一个', async () => {
    fetchHotList
      .mockRejectedValueOnce(new Error('限流'))
      .mockResolvedValueOnce([item('x')]);
    expect((await fetchRecommendFromHotLists(
      ['douban_tv_chinese', 'douban_tv_global'], 0, 50
    )).map((i) => i.id)).toEqual(['x']);
  });

  it('全部榜单失败时抛错，不静默返回空列表', async () => {
    fetchHotList.mockRejectedValue(new Error('全部限流'));
    await expect(fetchRecommendFromHotLists(
      ['douban_tv_chinese', 'douban_tv_global'], 0, 50
    )).rejects.toThrow('全部限流');
  });
});
