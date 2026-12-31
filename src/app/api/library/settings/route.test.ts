import { beforeEach, describe, expect, it, vi } from 'vitest';

let guardResponse: Response | null = null;
vi.mock('@/lib/api-guard', () => ({
  guardRequest: () => guardResponse,
  jsonError: (message: string, status: number) => Response.json({ error: message }, { status }),
}));

const state = vi.hoisted(() => ({
  concurrency: 2,
  autoPosterFill: true,
  running: 1,
}));

vi.mock('@/lib/library-config', () => ({
  getLibraryConfig: () => ({ concurrency: state.concurrency }),
  isAutoPosterFillEnabled: () => state.autoPosterFill,
}));

vi.mock('@/lib/library-service', () => ({
  updateLibrarySettings: async (body: unknown) => {
    if (!body || typeof body !== 'object') throw new Error('请求体必须是 JSON 对象');
    const r = body as { concurrency?: unknown; autoPosterFill?: unknown };
    if (r.concurrency === undefined && r.autoPosterFill === undefined) {
      throw new Error('缺少可修改的设置项（concurrency / autoPosterFill）');
    }
    if (r.concurrency !== undefined) {
      if (typeof r.concurrency !== 'number') throw new Error('concurrency 必须是 1-10 的数字');
      state.concurrency = r.concurrency;
    }
    if (r.autoPosterFill !== undefined) {
      if (typeof r.autoPosterFill !== 'boolean') throw new Error('autoPosterFill 必须是布尔值');
      state.autoPosterFill = r.autoPosterFill;
    }
    return { concurrency: state.concurrency, running: state.running, autoPosterFill: state.autoPosterFill };
  },
}));

const { GET, PUT } = await import('./route');

function req(method: string, body?: unknown): Request {
  return new Request('http://localhost/api/library/settings', {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeEach(() => {
  guardResponse = null;
  state.concurrency = 2;
  state.autoPosterFill = true;
  state.running = 1;
});

describe('/api/library/settings', () => {
  it('GET 返回并发数与自动补海报开关（含范围）；未登录走守卫', async () => {
    const res = await GET(req('GET'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ concurrency: 2, autoPosterFill: true, min: 1, max: 10 });

    guardResponse = Response.json({ error: '未登录' }, { status: 401 });
    expect((await GET(req('GET'))).status).toBe(401);
    expect((await PUT(req('PUT', { concurrency: 3 }))).status).toBe(401);
  });

  it('PUT 可单独改并发数或自动补海报开关，返回最新设置与范围', async () => {
    const r1 = await PUT(req('PUT', { concurrency: 5 }));
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ concurrency: 5, running: 1, autoPosterFill: true, min: 1, max: 10 });

    const r2 = await PUT(req('PUT', { autoPosterFill: false }));
    expect(await r2.json()).toEqual({ concurrency: 5, running: 1, autoPosterFill: false, min: 1, max: 10 });
  });

  it('PUT 非法 JSON / 非法参数返回 400 与错误信息', async () => {
    const bad = new Request('http://localhost/api/library/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: 'not-json',
    });
    const r1 = await PUT(bad);
    expect(r1.status).toBe(400);
    expect(((await r1.json()) as { error: string }).error).toContain('JSON');

    const r2 = await PUT(req('PUT', { autoPosterFill: 'yes' }));
    expect(r2.status).toBe(400);
    expect(((await r2.json()) as { error: string }).error).toContain('autoPosterFill');
  });
});
