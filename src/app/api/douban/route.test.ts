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

const fetchTvRecommend = vi.fn(async (..._args: unknown[]) => []);
vi.mock('@/lib/douban-hot', () => ({
  fetchTvRecommend: (...args: unknown[]) => fetchTvRecommend(...args),
}));

const { GET } = await import('./route');

function req(query: string): Request {
  return new Request(`http://localhost/api/douban${query}`);
}

describe('/api/douban 数据源分流', () => {
  beforeEach(() => {
    fetchDoubanRecommend.mockClear();
    fetchTvRecommend.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('type=tv 原样透传 tag 与分页，交给剧集数据源', async () => {
    await GET(req('?type=tv&tag=%E7%BE%8E%E5%89%A7&pageSize=10'));
    expect(fetchTvRecommend).toHaveBeenCalledWith('tv', '美剧', 0, 10);
    expect(fetchDoubanRecommend).not.toHaveBeenCalled();
  });

  it('type=show → 走综艺数据源', async () => {
    await GET(req('?type=show&tag=%E7%83%AD%E9%97%A8'));
    expect(fetchTvRecommend).toHaveBeenCalledWith('show', '热门', 0, 25);
    expect(fetchDoubanRecommend).not.toHaveBeenCalled();
  });

  it('无 type 或其它值 → movie 仍走豆瓣直连（原行为不变）', async () => {
    await GET(req('?tag=%E7%83%AD%E9%97%A8'));
    expect(fetchDoubanRecommend).toHaveBeenCalledWith('movie', '热门', 0, 25);
    expect(fetchTvRecommend).not.toHaveBeenCalled();

    fetchDoubanRecommend.mockClear();
    await GET(req('?type=unknown'));
    expect(fetchDoubanRecommend).toHaveBeenCalledWith('movie', '热门', 0, 25);
  });

  it('pageStart / pageSize 透传且被夹在合法区间', async () => {
    await GET(req('?type=tv&pageStart=50&pageSize=999'));
    expect(fetchTvRecommend).toHaveBeenCalledWith('tv', '热门', 50, 50);
  });

  it('数据源失败 → 502，不静默返回空列表', async () => {
    fetchTvRecommend.mockRejectedValueOnce(new Error('豆瓣搜索返回异常'));
    const res = await GET(req('?type=tv'));
    expect(res.status).toBe(502);
  });
});