import { beforeEach, describe, expect, it, vi } from 'vitest';

let guardResponse: Response | null = null;
vi.mock('@/lib/api-guard', () => ({
  guardRequest: () => guardResponse,
  jsonError: (message: string, status: number) => Response.json({ error: message }, { status }),
}));

const linkMock = vi.fn();
const autoMock = vi.fn();
const unlinkMock = vi.fn();
vi.mock('@/lib/library-douban-service', () => ({
  linkLibraryDoubanSubject: (...args: unknown[]) => linkMock(...args),
  autoLinkLibraryDouban: (...args: unknown[]) => autoMock(...args),
  unlinkLibraryDouban: (...args: unknown[]) => unlinkMock(...args),
}));

const { POST, DELETE } = await import('./route');

const sampleLink = {
  subjectId: '2373195',
  title: '绝命毒师 第一季',
  year: '2008',
  cover: 'https://img3.doubanio.com/a.jpg',
  rating: '9.2',
  kind: 'tv',
  manual: true,
  linkedAt: 123,
};

function postReq(body: unknown): Request {
  return new Request('http://localhost/api/library/douban/link', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  guardResponse = null;
  linkMock.mockReset().mockResolvedValue(sampleLink);
  autoMock.mockReset().mockResolvedValue({ ...sampleLink, manual: false });
  unlinkMock.mockReset().mockResolvedValue(undefined);
});

describe('POST /api/library/douban/link', () => {
  it('未登录返回守卫响应', async () => {
    guardResponse = Response.json({ error: '未登录' }, { status: 401 });
    const res = await POST(postReq({ itemId: 'tv:x', subjectId: '2373195' }));
    expect(res.status).toBe(401);
    expect(linkMock).not.toHaveBeenCalled();
  });

  it('手动选择豆瓣条目：按 subjectId 拉详情并落盘', async () => {
    const res = await POST(postReq({ itemId: 'tv:绝命毒师 (2008)', subjectId: '2373195' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, link: sampleLink });
    expect(linkMock).toHaveBeenCalledWith('tv:绝命毒师 (2008)', '2373195');
    expect(autoMock).not.toHaveBeenCalled();
  });

  it('缺少条目 ID 或 subjectId 非法返回 400', async () => {
    expect((await POST(postReq({ subjectId: '2373195' }))).status).toBe(400);
    expect((await POST(postReq({ itemId: 'tv:x', subjectId: 'abc' }))).status).toBe(400);
    expect(linkMock).not.toHaveBeenCalled();
  });

  it('不带 subjectId 为重新自动匹配：按标题/年份/类型查找', async () => {
    const res = await POST(
      postReq({ itemId: 'tv:绝命毒师', title: '绝命毒师', year: '2008', kind: 'tv' })
    );
    expect(res.status).toBe(200);
    expect(autoMock).toHaveBeenCalledWith({
      id: 'tv:绝命毒师',
      title: '绝命毒师',
      year: '2008',
      kind: 'tv',
    });
  });

  it('自动匹配无结果返回 404；缺少片名返回 400；非法 JSON 返回 400', async () => {
    autoMock.mockResolvedValue(null);
    const notFound = await POST(postReq({ itemId: 'tv:绝命毒师', title: '绝命毒师' }));
    expect(notFound.status).toBe(404);
    expect((await notFound.json()) as { error: string }).toEqual({ error: '未在豆瓣找到匹配的词条' });

    expect((await POST(postReq({ itemId: 'tv:绝命毒师' }))).status).toBe(400);
    const badJson = new Request('http://localhost/api/library/douban/link', { method: 'POST', body: '{' });
    expect((await POST(badJson)).status).toBe(400);
  });

  it('豆瓣详情获取失败返回 502 与中文错误', async () => {
    linkMock.mockRejectedValue(new Error('豆瓣条目详情获取失败（HTTP 403）'));
    const res = await POST(postReq({ itemId: 'tv:x', subjectId: '2373195' }));
    expect(res.status).toBe(502);
    expect((await res.json()) as { error: string }).toEqual({
      error: '豆瓣条目详情获取失败（HTTP 403）',
    });
  });
});

describe('DELETE /api/library/douban/link', () => {
  it('解除关联；缺少 itemId 返回 400', async () => {
    const ok = await DELETE(
      new Request('http://localhost/api/library/douban/link?itemId=tv%3A%E7%BB%9D%E5%91%BD%E6%AF%92%E5%B8%88', {
        method: 'DELETE',
      })
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    expect(unlinkMock).toHaveBeenCalledWith('tv:绝命毒师');

    const bad = await DELETE(new Request('http://localhost/api/library/douban/link', { method: 'DELETE' }));
    expect(bad.status).toBe(400);
  });
});
