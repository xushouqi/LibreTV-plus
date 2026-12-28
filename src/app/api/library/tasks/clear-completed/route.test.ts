import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
//xu 20261228 清空已完成任务路由单测

let guardResponse: Response | null = null; //xu 20261228
const serviceMocks = {
  clearCompletedLibraryTasks: vi.fn(async () => 3), //xu 20261228
};

vi.mock('@/lib/api-guard', () => ({
  guardRequest: () => guardResponse,
  jsonError: (message: string, status: number) => Response.json({ error: message }, { status }),
}));

vi.mock('@/lib/library-service', () => serviceMocks); //xu 20261228 只测路由鉴权与响应形状

const { DELETE } = await import('./route'); //xu 20261228 被测路由

function req(): Request {
  return new Request('http://localhost/api/library/tasks/clear-completed', { method: 'DELETE' }); //xu 20261228
}

beforeEach(() => {
  guardResponse = null; //xu 20261228
  serviceMocks.clearCompletedLibraryTasks.mockClear(); //xu 20261228
});

afterEach(() => {
  guardResponse = null; //xu 20261228
});

describe('DELETE /api/library/tasks/clear-completed', () => {
  it('未登录时返回 401，不进入清理逻辑', async () => {
    guardResponse = Response.json({ error: '未登录' }, { status: 401 }); //xu 20261228
    const res = await DELETE(req());
    expect(res.status).toBe(401);
    expect(serviceMocks.clearCompletedLibraryTasks).not.toHaveBeenCalled(); //xu 20261228
  });

  it('登录后清空已完成任务并返回清理条数', async () => {
    const res = await DELETE(req());
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ success: true, removed: 3 }); //xu 20261228
    expect(serviceMocks.clearCompletedLibraryTasks).toHaveBeenCalledTimes(1); //xu 20261228
  });

  it('服务端异常时返回 500 中文错误', async () => {
    serviceMocks.clearCompletedLibraryTasks.mockRejectedValueOnce(new Error('写入任务文件失败')); //xu 20261228
    const res = await DELETE(req());
    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({ error: '写入任务文件失败' }); //xu 20261228
  });
});
