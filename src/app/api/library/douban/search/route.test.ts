import { beforeEach, describe, expect, it, vi } from 'vitest';

let guardResponse: Response | null = null;
vi.mock('@/lib/api-guard', () => ({
  guardRequest: () => guardResponse,
  jsonError: (message: string, status: number) => Response.json({ error: message }, { status }),
}));

let mockSearch: (q: string) => Promise<unknown[]> = async () => [];
vi.mock('@/lib/library-douban-service', () => ({
  searchDoubanSubjects: (q: string) => mockSearch(q),
}));

const { GET } = await import('./route');

const candidates = [
  { id: '2373195', title: '绝命毒师 第一季', year: '2008', cover: 'https://img3.doubanio.com/a.jpg' },
  { id: '6952149', title: '绝命毒师 第五季', year: '2012', cover: 'https://img3.doubanio.com/b.jpg' },
];

beforeEach(() => {
  guardResponse = null;
  mockSearch = async () => candidates;
});

describe('GET /api/library/douban/search', () => {
  it('未登录返回守卫响应', async () => {
    guardResponse = Response.json({ error: '未登录' }, { status: 401 });
    const res = await GET(new Request('http://localhost/api/library/douban/search?q=绝命毒师'));
    expect(res.status).toBe(401);
  });

  it('缺少关键词直接返回空列表，不请求豆瓣', async () => {
    let called = 0;
    mockSearch = async () => {
      called += 1;
      return candidates;
    };
    const res = await GET(new Request('http://localhost/api/library/douban/search?q=%20'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [] });
    expect(called).toBe(0);
  });

  it('返回候选并按 q/kind/year 给出推荐条目', async () => {
    const res = await GET(
      new Request('http://localhost/api/library/douban/search?q=%E7%BB%9D%E5%91%BD%E6%AF%92%E5%B8%88&kind=tv&year=2012')
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { items: unknown[]; recommendedId?: string };
    expect(data.items).toHaveLength(2);
    expect(data.recommendedId).toBe('6952149');
  });

  it('豆瓣搜索失败返回 502 与中文错误', async () => {
    mockSearch = async () => {
      throw new Error('豆瓣搜索失败（HTTP 403）');
    };
    const res = await GET(new Request('http://localhost/api/library/douban/search?q=x'));
    expect(res.status).toBe(502);
    expect((await res.json()) as { error: string }).toEqual({ error: '豆瓣搜索失败（HTTP 403）' });
  });
});
