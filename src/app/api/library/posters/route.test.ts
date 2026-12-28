import { beforeEach, describe, expect, it, vi } from 'vitest';

let guardResponse: Response | null = null;
vi.mock('@/lib/api-guard', () => ({
  guardRequest: () => guardResponse,
  jsonError: (message: string, status: number) => Response.json({ error: message }, { status }),
}));

interface MockState {
  running: boolean;
  total: number;
  done: number;
  fixed: number;
  skipped: number;
  failed: number;
  current: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  errors: Array<{ path: string; message: string }>;
}

const fill = vi.hoisted(() => ({
  state: {
    running: false,
    total: 0,
    done: 0,
    fixed: 0,
    skipped: 0,
    failed: 0,
    current: null,
    startedAt: null,
    finishedAt: null,
    errors: [],
  } as MockState,
  startArgs: [] as Array<{ force?: boolean } | undefined>,
  startError: null as Error | null,
  cancelCalls: 0,
}));

vi.mock('@/lib/library-poster-fill', () => ({
  getLibraryPosterFillStatus: () => ({ ...fill.state, errors: [...fill.state.errors] }),
  startLibraryPosterFill: (opts?: { force?: boolean }) => {
    fill.startArgs.push(opts);
    if (fill.startError) throw fill.startError;
    fill.state = { ...fill.state, running: true, total: 3, startedAt: 1, finishedAt: null };
    return { ...fill.state };
  },
  cancelLibraryPosterFill: () => {
    fill.cancelCalls += 1;
    fill.state = { ...fill.state, running: false };
    return { ...fill.state };
  },
}));

const { GET, POST, DELETE } = await import('./route');

function req(method: string, body?: unknown): Request {
  return new Request('http://localhost/api/library/posters', {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeEach(() => {
  guardResponse = null;
  fill.state = {
    running: false,
    total: 0,
    done: 0,
    fixed: 0,
    skipped: 0,
    failed: 0,
    current: null,
    startedAt: null,
    finishedAt: null,
    errors: [],
  };
  fill.startArgs.length = 0;
  fill.startError = null;
  fill.cancelCalls = 0;
});

describe('/api/library/posters', () => {
  it('GET 返回当前进度；未登录直接返回守卫响应', async () => {
    const res = await GET(req('GET'));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { state: MockState }).state.running).toBe(false);

    guardResponse = Response.json({ error: '未登录' }, { status: 401 });
    expect((await GET(req('GET'))).status).toBe(401);
    expect((await POST(req('POST', {}))).status).toBe(401);
    expect((await DELETE(req('DELETE'))).status).toBe(401);
  });

  it('POST 默认增量补（force=false）；body.force=true 才覆盖已有封面', async () => {
    const res = await POST(req('POST', {}));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { state: MockState }).state.running).toBe(true);
    expect(fill.startArgs).toEqual([{ force: false }]);

    await POST(req('POST', { force: true }));
    expect(fill.startArgs[1]).toEqual({ force: true });

    // 非布尔 true 一律按增量处理
    await POST(req('POST', { force: 'yes' }));
    expect(fill.startArgs[2]).toEqual({ force: false });
  });

  it('POST 无请求体也能启动；启动失败返回 400 与错误信息', async () => {
    expect((await POST(req('POST'))).status).toBe(200);
    expect(fill.startArgs[0]).toEqual({ force: false });

    fill.startError = new Error('服务器未启用媒体库入库（缺少 LIBRARY_ROOT 配置）');
    const failed = await POST(req('POST', {}));
    expect(failed.status).toBe(400);
    expect(((await failed.json()) as { error: string }).error).toContain('未启用媒体库入库');
  });

  it('DELETE 取消并返回状态', async () => {
    await POST(req('POST', {}));
    const res = await DELETE(req('DELETE'));
    expect(res.status).toBe(200);
    expect(fill.cancelCalls).toBe(1);
    expect(((await res.json()) as { state: MockState }).state.running).toBe(false);
  });
});
