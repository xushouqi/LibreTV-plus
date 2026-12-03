import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 绕过登录守卫，专注测数据源分流
vi.mock('@/lib/api-guard', () => ({
  guardRequest: () => null,
}));

const fetchDoubanRecommend = vi.fn(
  async (_type: 'movie' | 'tv', _tag: string, _pageStart: number, _pageSize: number) => []
);
vi.mock('@/lib/douban', () => ({
  fetchDoubanRecommend: (
    type: 'movie' | 'tv',
    tag: string,
    pageStart: number,
    pageSize: number
  ) => fetchDoubanRecommend(type, tag, pageStart, pageSize),
}));

const fetchRecommendFromHotLists = vi.fn(async (..._args: unknown[]) => []);
vi.mock('@/lib/douban-hot', () => ({
  fetchRecommendFromHotLists: (...args: unknown[]) => fetchRecommendFromHotLists(...args),
  // 真实映射函数无副作用，保留以验证榜单选择（必须同步，route 直接透传其结果）
  hotListsForRecommend: (kind: 'tv' | 'show', tag: string) => {
    if (kind === 'show') return ['douban_show_chinese', 'douban_show_global'];
    const map: Record<string, string[]> = {
      热门: ['douban_tv_chinese', 'douban_tv_global'],
      美剧: ['douban_tv_global'],
      国产剧: ['douban_tv_chinese'],
    };
    return map[tag] ?? ['douban_tv_chinese', 'douban_tv_global'];
  },
}));

const { GET } = await import('./route');

function req(query: string): Request {
  return new Request(`http://localhost/api/douban${query}`);
}

describe('/api/douban 数据源分流', () => {
  beforeEach(() => {
    fetchDoubanRecommend.mockClear();
    fetchRecommendFromHotLists.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('type=tv → 走剧集周榜，不再请求豆瓣 tv', async () => {
    await GET(req('?type=tv&tag=%E7%BE%8E%E5%89%A7&pageSize=10'));
    expect(fetchRecommendFromHotLists).toHaveBeenCalledWith(['douban_tv_global'], 0, 10);
    expect(fetchDoubanRecommend).not.toHaveBeenCalled();
  });

  it('type=tv&tag=热门 → 国内+海外两个剧集榜', async () => {
    await GET(req('?type=tv&tag=%E7%83%AD%E9%97%A8'));
    expect(fetchRecommendFromHotLists).toHaveBeenCalledWith(
      ['douban_tv_chinese', 'douban_tv_global'], 0, 25
    );
  });

  it('type=show → 走综艺周榜，客户端 tag 被忽略', async () => {
    await GET(req('?type=show&tag=%E7%BB%8F%E5%85%B8'));
    expect(fetchRecommendFromHotLists).toHaveBeenCalledWith(
      ['douban_show_chinese', 'douban_show_global'], 0, 25
    );
    expect(fetchDoubanRecommend).not.toHaveBeenCalled();
  });

  it('无 type 或其它值 → movie 仍走豆瓣直连（原行为不变）', async () => {
    await GET(req('?tag=%E7%83%AD%E9%97%A8'));
    expect(fetchDoubanRecommend).toHaveBeenCalledWith('movie', '热门', 0, 25);
    expect(fetchRecommendFromHotLists).not.toHaveBeenCalled();

    fetchDoubanRecommend.mockClear();
    await GET(req('?type=unknown'));
    expect(fetchDoubanRecommend).toHaveBeenCalledWith('movie', '热门', 0, 25);
  });

  it('pageStart / pageSize 透传且被夹在合法区间', async () => {
    await GET(req('?type=tv&pageStart=50&pageSize=999'));
    expect(fetchRecommendFromHotLists).toHaveBeenCalledWith(
      ['douban_tv_chinese', 'douban_tv_global'], 50, 50
    );
  });

  it('热榜全部失败 → 502，不静默返回空列表', async () => {
    fetchRecommendFromHotLists.mockRejectedValueOnce(new Error('榜单数据为空'));
    const res = await GET(req('?type=tv'));
    expect(res.status).toBe(502);
  });
});
