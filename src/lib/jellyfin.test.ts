import { afterEach, describe, expect, it, vi } from 'vitest';
import { notifyJellyfinUpdate, testJellyfinConnection } from './jellyfin';
import type { LibraryConfig } from './library-types';

function makeCfg(overrides?: Partial<LibraryConfig>): LibraryConfig {
  return {
    root: '/media',
    jellyfinRoot: '/media',
    dataDir: '/data',
    tmpDir: '/media/.libretv-tmp',
    concurrency: 1,
    minFreeGb: 50,
    taskTimeoutMs: 30 * 60 * 1000,
    segmentTimeoutMs: 20_000,
    autoRetryMax: 0,
    autoRetryDelaysMs: [],
    jellyfin: { url: 'http://jf:8096', apiKey: 'KEY', timeoutMs: 2000 },
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('testJellyfinConnection', () => {
  it('用 Authorization: MediaBrowser Token=<key> 鉴权（不用 X-Emby-Token）', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
        if (url.endsWith('/System/Info')) return new Response(JSON.stringify({ ServerName: 'nas-jf', Version: '12.4' }), { status: 200 });
        return new Response(JSON.stringify([{ Name: '电影' }, { Name: '综艺' }]), { status: 200 });
      })
    );
    const r = await testJellyfinConnection(makeCfg());
    expect(r.ok).toBe(true);
    expect(r.serverName).toBe('nas-jf');
    expect(r.version).toBe('12.4');
    expect(r.virtualFolders).toEqual(['电影', '综艺']);
    expect(calls[0].headers['authorization']).toBe('MediaBrowser Token=KEY');
    expect(calls[0].headers['x-emby-token']).toBeUndefined();
  });

  it('未配置 URL 或 KEY 时返回错误', async () => {
    const r = await testJellyfinConnection(makeCfg({ jellyfin: { url: '', apiKey: '', timeoutMs: 500 } }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain('未配置');
  });

  it('401 时返回可读错误', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('unauthorized', { status: 401 })));
    const r = await testJellyfinConnection(makeCfg());
    expect(r.ok).toBe(false);
    expect(r.error).toContain('HTTP 401');
  });
});

describe('notifyJellyfinUpdate 多级回退', () => {
  it('第 1 级 POST /Library/Media/Updated 成功即返回', async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, method: init?.method, body: typeof init?.body === 'string' ? init.body : undefined });
        return new Response(null, { status: 204 });
      })
    );
    const r = await notifyJellyfinUpdate(makeCfg(), [{ path: '/media/movies/x/x.mp4', updateType: 'Created' }]);
    expect(r.ok).toBe(true);
    expect(r.method).toBe('MediaUpdated');
    expect(calls[0].url).toBe('http://jf:8096/Library/Media/Updated');
    expect(calls[0].method).toBe('POST');
    const body = JSON.parse(calls[0].body!);
    expect(body.Updates).toEqual([{ Path: '/media/movies/x/x.mp4', UpdateType: 'Created' }]);
  });

  it('第 1 级 404/400 时回退第 2 级：按路径查条目并 Items/{id}/Refresh', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(url);
        if (url.includes('/Library/Media/Updated')) return new Response('nope', { status: 404 });
        if (url.includes('/Items?')) {
          return new Response(JSON.stringify({ Items: [{ Id: 'item-42' }] }), { status: 200 });
        }
        if (url.includes('/Items/item-42/Refresh')) return new Response(null, { status: 204 });
        return new Response('no', { status: 404 });
      })
    );
    const r = await notifyJellyfinUpdate(makeCfg(), [{ path: '/media/tv/a/a.mp4' }]);
    expect(r.ok).toBe(true);
    expect(r.method).toBe('ItemRefresh');
    expect(calls.some((u) => u.includes('Recursive=true'))).toBe(true);
    expect(calls.some((u) => u.endsWith('/Items/item-42/Refresh'))).toBe(true);
  });

  it('第 1、2 级都失败时回退第 3 级 POST /Library/Refresh', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(url);
        if (url.endsWith('/Library/Refresh')) return new Response(null, { status: 204 });
        if (url.includes('/Items?')) return new Response(JSON.stringify({ Items: [] }), { status: 200 });
        return new Response('no', { status: 404 });
      })
    );
    const r = await notifyJellyfinUpdate(makeCfg(), [{ path: '/media/tv/a/a.mp4' }]);
    expect(r.ok).toBe(true);
    expect(r.method).toBe('LibraryRefresh');
    expect(calls.at(-1)).toBe('http://jf:8096/Library/Refresh');
  });

  it('全部失败时返回 ok=false 与错误链', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('err', { status: 500 })));
    const r = await notifyJellyfinUpdate(makeCfg(), [{ path: '/media/tv/a/a.mp4' }]);
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
  });

  it('未配置 Jellyfin 时直接返回 ok=false（不抛异常）', async () => {
    const r = await notifyJellyfinUpdate(makeCfg({ jellyfin: { url: '', apiKey: '', timeoutMs: 500 } }), [{ path: '/x' }]);
    expect(r.ok).toBe(false);
  });
});
