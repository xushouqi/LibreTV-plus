import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** 上游请求替身：按 URL 返回预置响应（搜索列表用） */
const upstream = {
  handler: null as null | ((url: string) => Promise<Response>),
  calls: [] as string[],
};

vi.mock('./fetch-utils', () => ({
  fetchUpstream: vi.fn(async (url: string) => {
    upstream.calls.push(url);
    if (!upstream.handler) throw new Error('fetch mock 未配置');
    return upstream.handler(url);
  }),
  fetchWithSafeRedirects: vi.fn(async (url: string) => {
    upstream.calls.push(url);
    if (!upstream.handler) throw new Error('fetch mock 未配置');
    return { res: await upstream.handler(url), finalUrl: url };
  }),
}));

// 上游详情替身：每个测试自行设置返回的剧集地址列表
const detailMock = vi.fn(async (..._args: unknown[]) => ({
  episodes: [] as string[],
  videoInfo: { sourceKey: 's1', sourceName: '源一', sourceUrl: 'https://cms.example.com/api.php/provide/vod' },
}));
vi.mock('./cms-detail', () => ({
  fetchCmsDetail: (...args: unknown[]) => detailMock(...args),
}));

// 可控的下载器替身：控制失败/成功
const downloadControl = {
  impl: null as null | ((opts: { url: string; outputFile: string }) => Promise<{ durationSeconds: number; kind: 'hls' | 'direct' }>),
};
vi.mock('./library-downloader', () => ({
  downloadToFile: vi.fn(async (opts: { url: string; outputFile: string }) => {
    if (!downloadControl.impl) throw new Error('download mock 未配置');
    return downloadControl.impl(opts);
  }),
}));

vi.mock('./jellyfin', () => ({
  notifyJellyfinUpdate: vi.fn(async () => ({ ok: true, method: 'MediaUpdated' })),
  testJellyfinConnection: vi.fn(async () => ({ ok: true })),
}));

const { pickFallbackCandidates, findFallbackEpisodeSource, recoverFailedLibraryTasks, isExcludedFromAutoRetry } =
  await import('./library-source-fallback');
const service = await import('./library-service');
import type { SearchResultItem, SourceConfig } from './types';

function item(partial: Partial<SearchResultItem> & Pick<SearchResultItem, 'name'>): SearchResultItem {
  return { sourceKey: 's1', sourceName: '源一', vodId: '1', ...partial };
}

const SOURCE_A: SourceConfig = { key: 'a', name: '源A', url: 'https://a.example.com/api.php/provide/vod' };
const SOURCE_B: SourceConfig = { key: 'b', name: '源B', url: 'https://b.example.com/api.php/provide/vod' };
const SOURCE_C: SourceConfig = { key: 'c', name: '源C', url: 'https://c.example.com/api.php/provide/vod' };

let root = '';
let dataDir = '';

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('等待条件超时');
}

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-fb-root-'));
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-fb-data-'));
  process.env.LIBRARY_ROOT = root;
  process.env.LIBRARY_DATA_DIR = dataDir;
  process.env.LIBRARY_MIN_FREE_GB = '0';
  process.env.LIBRARY_CONCURRENCY = '1';
  process.env.LIBRARY_AUTO_RETRY_MAX = '0'; //xu 20261229 默认关掉退避重试，失败即终态便于断言
  delete process.env.JELLYFIN_URL;
  delete process.env.JELLYFIN_API_KEY;
  delete process.env.SOURCES_FILE;
  delete process.env.DEFAULT_SOURCES;
  const g = globalThis as unknown as Record<string, unknown>;
  delete g['__libretv_library_state__'];
  delete g['__libretv_library_settings__'];
  delete g['__libretv_library_index__'];
  const subs = await import('./library-subscriptions');
  subs.stopSubscriptionScheduler();
  subs.resetSubscriptionState();
  upstream.handler = null;
  upstream.calls.length = 0;
  detailMock.mockReset();
  downloadControl.impl = async (opts) => {
    await fsp.mkdir(path.dirname(opts.outputFile), { recursive: true });
    await fsp.writeFile(opts.outputFile, Buffer.from('FAKE-MP4-DATA'));
    return { durationSeconds: 600, kind: 'hls' };
  };
});

afterEach(async () => {
  const g = globalThis as unknown as Record<string, unknown>;
  delete g['__libretv_library_state__'];
  delete g['__libretv_library_settings__'];
  delete g['__libretv_library_index__'];
  const subs = await import('./library-subscriptions');
  subs.stopSubscriptionScheduler();
  subs.resetSubscriptionState();
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  delete process.env.LIBRARY_ROOT;
  delete process.env.LIBRARY_DATA_DIR;
  delete process.env.LIBRARY_MIN_FREE_GB;
  delete process.env.LIBRARY_CONCURRENCY;
  delete process.env.LIBRARY_AUTO_RETRY_MAX;
});

describe('pickFallbackCandidates · 换源候选匹配', () => {
  it('按片名匹配度排序，过滤成人分类，不要求带封面', () => {
    const results = [
      item({ name: '关于安娜', vodId: '2', typeName: '剧情片' }),
      item({ name: '安娜', vodId: '1', typeName: '剧情片' }), // 完全相等 → 最高分
      item({ name: '安娜', vodId: '3', typeName: '伦理片' }), // 成人分类过滤
      item({ name: '别的片', vodId: '4' }),
    ];
    const picked = pickFallbackCandidates(results, { kind: 'movie', title: '安娜', season: 0, episode: 0 });
    expect(picked.map((r) => r.vodId)).toEqual(['1', '2']);
  });

  it('多季剧集：结果标题写明其它季号时跳过', () => {
    const results = [
      item({ name: '庆余年 第一季', vodId: '1' }),
      item({ name: '庆余年 第二季', vodId: '2' }),
      item({ name: '庆余年', vodId: '3' }),
    ];
    const picked = pickFallbackCandidates(results, { kind: 'tv', title: '庆余年', season: 2, episode: 3 });
    const ids = picked.map((r) => r.vodId);
    expect(ids).toContain('2');
    expect(ids).toContain('3');
    expect(ids).not.toContain('1');
  });

  it('空片名或无匹配返回空数组', () => {
    expect(pickFallbackCandidates([item({ name: '安娜', vodId: '1' })], { kind: 'movie', title: '', season: 0, episode: 0 })).toEqual([]);
    expect(pickFallbackCandidates([item({ name: '别的片', vodId: '1' })], { kind: 'movie', title: '安娜', season: 0, episode: 0 })).toEqual([]);
  });
});

describe('findFallbackEpisodeSource · 找出可用的替代源', () => {
  const cmsResponse = (list: Array<Record<string, unknown>>) => Response.json({ list });

  it('跳过当前来源与已尝试来源，取替代源同集地址', async () => {
    upstream.handler = async (url) => {
      expect(url).toContain('wd=');
      if (url.startsWith('https://b.example.com')) {
        return cmsResponse([{ vod_id: 'b1', vod_name: '测试剧', vod_year: '2026', type_name: '国产剧' }]);
      }
      return cmsResponse([]);
    };
    detailMock.mockImplementation(async (_source: unknown, id: unknown) => ({
      episodes: ['https://b.example.com/ep1.m3u8', 'https://b.example.com/ep2.m3u8', 'https://b.example.com/ep3.m3u8'],
      videoInfo: { sourceKey: 'b', sourceName: '源B', sourceUrl: SOURCE_B.url, title: id as string },
    }));

    const alt = await findFallbackEpisodeSource(
      {
        kind: 'tv',
        title: '测试剧',
        year: '2026',
        season: 1,
        episode: 3,
        currentUrl: 'https://a.example.com/ep3.m3u8',
        currentSourceName: '源A',
      },
      { sources: [SOURCE_A, SOURCE_B, SOURCE_C] }
    );
    expect(alt?.source.name).toBe('源B');
    expect(alt?.episodeUrl).toBe('https://b.example.com/ep3.m3u8');
    expect(alt?.vodId).toBe('b1');
    // 当前来源（源A）被跳过，没有请求它的搜索接口
    expect(upstream.calls.some((u) => u.startsWith('https://a.example.com'))).toBe(false);
  });

  it('候选详情拉取失败时尝试下一个候选 / 下一个源；全失败返回 null', async () => {
    upstream.handler = async (url) => {
      if (url.startsWith('https://b.example.com')) {
        return cmsResponse([{ vod_id: 'b1', vod_name: '测试剧', type_name: '国产剧' }]);
      }
      if (url.startsWith('https://c.example.com')) {
        return cmsResponse([{ vod_id: 'c1', vod_name: '测试剧', type_name: '国产剧' }]);
      }
      return cmsResponse([]);
    };
    detailMock.mockImplementation(async (source: unknown) => {
      if ((source as SourceConfig).key === 'b') throw new Error('未找到播放资源');
      return { episodes: ['https://c.example.com/ep1.m3u8'], videoInfo: { sourceKey: 'c', sourceName: '源C', sourceUrl: SOURCE_C.url } };
    });
    const alt = await findFallbackEpisodeSource(
      { kind: 'tv', title: '测试剧', season: 1, episode: 1, currentSourceName: '源A' },
      { sources: [SOURCE_A, SOURCE_B, SOURCE_C] }
    );
    expect(alt?.source.name).toBe('源C');

    detailMock.mockRejectedValue(new Error('未找到播放资源'));
    const none = await findFallbackEpisodeSource(
      { kind: 'tv', title: '测试剧', season: 1, episode: 1, currentSourceName: '源A' },
      { sources: [SOURCE_A, SOURCE_B, SOURCE_C] }
    );
    expect(none).toBeNull();
  });

  it('换源结果与当前地址相同不算换源', async () => {
    upstream.handler = async () => cmsResponse([{ vod_id: 'b1', vod_name: '测试剧' }]);
    detailMock.mockResolvedValue({
      episodes: ['https://a.example.com/ep1.m3u8'],
      videoInfo: { sourceKey: 'b', sourceName: '源B', sourceUrl: SOURCE_B.url },
    });
    const alt = await findFallbackEpisodeSource(
      { kind: 'tv', title: '测试剧', season: 1, episode: 1, currentUrl: 'https://a.example.com/ep1.m3u8' },
      { sources: [SOURCE_A, SOURCE_B], fetchDetail: detailMock as never }
    );
    expect(alt).toBeNull();
  });
});

describe('recoverFailedLibraryTasks · 刷新时自动重试与换源', () => {
  async function createFailedTask(title: string) {
    downloadControl.impl = async () => {
      throw new Error('分片 3 源站缺失（HTTP 404），该来源无法完整下载，建议更换来源');
    };
    const task = await service.createLibraryTask({
      kind: 'tv',
      title,
      year: '2026',
      season: 1,
      episode: 3,
      url: 'https://a.example.com/ep3.m3u8',
      meta: { sourceName: '源A' },
    });
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'failed');
    return task;
  }

  it('确定性失败（源站缺失）→ 自动换到其它可用源并重跑成功', async () => {
    const task = await createFailedTask('换源测试剧');
    // 换源后下载成功
    downloadControl.impl = async (opts) => {
      await fsp.mkdir(path.dirname(opts.outputFile), { recursive: true });
      await fsp.writeFile(opts.outputFile, Buffer.from('SWITCHED-MP4'));
      return { durationSeconds: 300, kind: 'hls' };
    };
    upstream.handler = async (url) => {
      if (url.startsWith('https://b.example.com')) {
        return Response.json({ list: [{ vod_id: 'b1', vod_name: '换源测试剧', vod_year: '2026', type_name: '国产剧' }] });
      }
      return Response.json({ list: [] });
    };
    detailMock.mockResolvedValue({
      episodes: ['https://b.example.com/ep1.m3u8', 'https://b.example.com/ep2.m3u8', 'https://b.example.com/ep3.m3u8'],
      videoInfo: { sourceKey: 'b', sourceName: '源B', sourceUrl: SOURCE_B.url },
    });

    const r = await recoverFailedLibraryTasks({ sources: [SOURCE_A, SOURCE_B] });
    expect(r.retried).toBe(1);
    expect(r.switched).toBe(1);
    expect(r.ids).toContain(task.id);

    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'completed');
    const done = (await service.getLibraryTask(task.id))!;
    expect(done.url).toBe('https://b.example.com/ep3.m3u8');
    expect(done.meta.sourceName).toBe('源B');
    // 原来源与新来源都记为已尝试，且成功后清空
    expect(done.triedSources).toBeUndefined();
    expect(done.error).toBeUndefined();
  });

  it('找不到替代来源时按原地址重试；已取消与任务超时的任务不重试', async () => {
    const task = await createFailedTask('无替代源剧');
    // 再建一个已取消任务：等待中被取消
    downloadControl.impl = async (opts) => {
      // 保持挂起（模拟下载中），让取消逻辑走 abort 分支较复杂；
      // 这里直接创建一个 waiting 任务然后取消
      void opts;
      return new Promise(() => {});
    };
    const hold = await service.createLibraryTask({
      kind: 'movie',
      title: '取消片',
      url: 'https://a.example.com/cancel.m3u8',
    });
    // 等它进入下载中再取消
    await waitFor(async () => (await service.getLibraryTask(hold.id))?.status === 'downloading');
    await service.cancelLibraryTask(hold.id);
    await waitFor(async () => (await service.getLibraryTask(hold.id))?.status === 'failed');

    // 换源搜索无结果，但原地址重试后成功
    downloadControl.impl = async (opts) => {
      if (opts.url === 'https://a.example.com/ep3.m3u8') {
        await fsp.mkdir(path.dirname(opts.outputFile), { recursive: true });
        await fsp.writeFile(opts.outputFile, Buffer.from('OK'));
        return { durationSeconds: 300, kind: 'hls' };
      }
      // 取消片不再重试
      throw new Error('不该被重试');
    };
    upstream.handler = async () => Response.json({ list: [] });
    const r = await recoverFailedLibraryTasks({ sources: [SOURCE_A, SOURCE_B] });
    expect(r.retried).toBe(1);
    expect(r.switched).toBe(0);
    expect(r.ids).toEqual([task.id]);
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'completed');
    const cancelled = (await service.getLibraryTask(hold.id))!;
    expect(cancelled.status).toBe('failed');
    expect(cancelled.error).toContain('已取消');
  });

  it('换源搜索无结果后进入冷却：短时间内再次刷新不重复打上游', async () => {
    downloadControl.impl = async () => {
      throw new Error('分片 3 源站缺失（HTTP 404），该来源无法完整下载，建议更换来源');
    };
    const task = await service.createLibraryTask({
      kind: 'movie',
      title: '冷却测试片',
      url: 'https://a.example.com/movie.m3u8',
      meta: { sourceName: '源A' },
    });
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'failed');

    upstream.handler = async () => Response.json({ list: [] });
    // 第一次：搜索一次无结果，任务按原地址重试（又立即失败）
    await recoverFailedLibraryTasks({ sources: [SOURCE_A, SOURCE_B] });
    const searchCallsAfterFirst = upstream.calls.length;
    expect(searchCallsAfterFirst).toBeGreaterThan(0);
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'failed');

    // 第二次：仍会按原地址重试，但不再为换源打上游搜索
    await recoverFailedLibraryTasks({ sources: [SOURCE_A, SOURCE_B] });
    expect(upstream.calls.length).toBe(searchCallsAfterFirst);
  });

  it('checkAllSubscriptions：没有订阅也照样恢复失败任务，返回 retried / switched 计数', async () => {
    //xu 20261229 刷新入口（每小时定时 / 手动全部检查）走 checkAllSubscriptions → recoverFailedLibraryTasks
    downloadControl.impl = async () => {
      throw new Error('该集为 fMP4（EXT-X-MAP）分片，暂不支持入库');
    };
    const task = await service.createLibraryTask({
      kind: 'movie',
      title: '无订阅恢复片',
      url: 'https://a.example.com/movie.m3u8',
      meta: { sourceName: '源A' },
    });
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'failed');

    // 换源后下载成功
    downloadControl.impl = async (opts) => {
      await fsp.mkdir(path.dirname(opts.outputFile), { recursive: true });
      await fsp.writeFile(opts.outputFile, Buffer.from('OK'));
      return { durationSeconds: 100, kind: 'hls' };
    };
    upstream.handler = async (url) => {
      if (url.startsWith('https://b.example.com')) {
        return Response.json({ list: [{ vod_id: 'b1', vod_name: '无订阅恢复片', type_name: '电影' }] });
      }
      return Response.json({ list: [] });
    };
    detailMock.mockResolvedValue({
      episodes: ['https://b.example.com/movie.m3u8'],
      videoInfo: { sourceKey: 'b', sourceName: '源B', sourceUrl: SOURCE_B.url },
    });
    process.env.DEFAULT_SOURCES = JSON.stringify([
      { name: '源A', url: SOURCE_A.url },
      { name: '源B', url: SOURCE_B.url },
    ]);

    const subs = await import('./library-subscriptions');
    const r = await subs.checkAllSubscriptions();
    expect(r.checked).toBe(0);
    expect(r.retried).toBe(1);
    expect(r.switched).toBe(1);
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'completed');
    expect((await service.getLibraryTask(task.id))!.url).toBe('https://b.example.com/movie.m3u8');
  });

  it('isExcludedFromAutoRetry：已取消 / 任务已取消 / 任务超时被排除', () => {
    expect(isExcludedFromAutoRetry('已取消')).toBe(true);
    expect(isExcludedFromAutoRetry('任务已取消')).toBe(true);
    expect(isExcludedFromAutoRetry('任务超时')).toBe(true);
    expect(isExcludedFromAutoRetry('分片 3 源站缺失（HTTP 404）')).toBe(false);
    expect(isExcludedFromAutoRetry(undefined)).toBe(false);
  });
});
