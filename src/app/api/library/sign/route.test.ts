import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
//xu 20261228 媒体库签名签发路由单测

let guardResponse: Response | null = null;
vi.mock('@/lib/api-guard', () => ({
  guardRequest: () => guardResponse,
  jsonError: (message: string, status: number) => Response.json({ error: message }, { status }),
}));

const { POST } = await import('./route');
const { verifyLibraryFileSignature } = await import('@/lib/library-sign'); //xu 20261228

let root = ''; //xu 20261228
const VIDEO_REL = 'tv/测试剧 (2024)/Season 01/测试剧 (2024) - S01E01.mp4'; //xu 20261228

function req(body: unknown): Request {
  return new Request('http://localhost/api/library/sign', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }); //xu 20261228
}

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-sign-')); //xu 20261228
  const abs = path.join(root, VIDEO_REL); //xu 20261228
  await fsp.mkdir(path.dirname(abs), { recursive: true }); //xu 20261228
  await fsp.writeFile(abs, 'video', 'utf8'); //xu 20261228
  process.env.LIBRARY_ROOT = root; //xu 20261228
  process.env.PASSWORD = 'test-password'; //xu 20261228
  delete process.env.PROXY_SECRET; //xu 20261228
  guardResponse = null; //xu 20261228
});

afterEach(async () => {
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {}); //xu 20261228
  delete process.env.LIBRARY_ROOT; //xu 20261228
  delete process.env.PASSWORD; //xu 20261228
});

describe('POST /api/library/sign', () => {
  it('未登录返回守卫响应（401）', async () => {
    guardResponse = Response.json({ error: '未登录' }, { status: 401 }); //xu 20261228
    const res = await POST(req({ path: VIDEO_REL })); //xu 20261228
    expect(res.status).toBe(401); //xu 20261228
  });

  it('合法路径返回签名地址且可验签', async () => {
    const res = await POST(req({ path: VIDEO_REL, ttlSeconds: 600 })); //xu 20261228
    expect(res.status).toBe(200); //xu 20261228
    const data = await res.json(); //xu 20261228
    expect(data.url.startsWith('/api/library/file?')).toBe(true); //xu 20261228
    expect(data.ttlSeconds).toBe(600); //xu 20261228
    const sp = new URLSearchParams(data.url.slice('/api/library/file?'.length)); //xu 20261228
    expect(sp.get('path')).toBe(VIDEO_REL); //xu 20261228
    expect(verifyLibraryFileSignature(VIDEO_REL, sp.get('exp'), sp.get('sig'))).toBe(true); //xu 20261228
  });

  it('非白名单路径 / 越界路径 / 缺 path → 拒绝', async () => {
    expect((await POST(req({}))).status).toBe(400); //xu 20261228
    expect((await POST(req({ path: '../../../etc/passwd' }))).status).toBe(400); //xu 20261228
    expect((await POST(req({ path: 'tv/剧/Season 01/poster.jpg' }))).status).toBe(404); //xu 20261228
  });

  it('未配置 LIBRARY_ROOT → 503', async () => {
    delete process.env.LIBRARY_ROOT; //xu 20261228
    const res = await POST(req({ path: VIDEO_REL })); //xu 20261228
    expect(res.status).toBe(503); //xu 20261228
  });
});
