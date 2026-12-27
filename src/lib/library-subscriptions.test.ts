import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// 下载器替身：立即产出文件并成功（订阅入队后由队列消费）
vi.mock('./library-downloader', () => ({
  downloadToFile: vi.fn(
    async (opts: { outputFile: string; onProgress?: (p: { current: number; total: number; percentage: number; status: 'downloading' | 'processing' }) => void }) => {
      await fsp.mkdir(path.dirname(opts.outputFile), { recursive: true });
      await fsp.writeFile(opts.outputFile, Buffer.from('FAKE-MP4-DATA'));
      opts.onProgress?.({ current: 1, total: 1, percentage: 100, status: 'downloading' });
      return { durationSeconds: 1200, kind: 'hls' as const };
    }
  ),
}));

vi.mock('./jellyfin', () => ({
  notifyJellyfinUpdate: vi.fn(async () => ({ ok: true, method: 'MediaUpdated' })),
  testJellyfinConnection: vi.fn(async () => ({ ok: true })),
}));

// 上游详情替身：每个测试自行设置返回的剧集地址列表
const detailMock = vi.fn(async (..._args: unknown[]) => ({
  episodes: [] as string[],
  videoInfo: { sourceKey: 's1', sourceName: '测试源', sourceUrl: 'https://cms.example.com/api.php/provide/vod' },
}));
vi.mock('./cms-detail', () => ({
  fetchCmsDetail: (...args: unknown[]) => detailMock(...args),
}));

const service = await import('./library-service');
const subs = await import('./library-subscriptions');

let root = '';
let dataDir = '';

const SOURCE = { key: 's1', name: '测试源', url: 'https://cms.example.com/api.php/provide/vod' };

function makeBody(episodes: number[], extra: Record<string, unknown> = {}) {
  return {
    kind: 'tv' as const,
    title: '订阅测试剧',
    year: '2026',
    season: 1,
    source: SOURCE,
    vodId: '12345',
    episodes: episodes.map((episode) => ({ episode, url: `https://cdn.example.com/ep${episode}.m3u8` })),
    meta: { typeName: '国产剧' },
    ...extra,
  };
}

const urls = (n: number) => Array.from({ length: n }, (_, i) => `https://cdn.example.com/ep${i + 1}.m3u8`);

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('等待条件超时');
}

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-sub-root-'));
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-sub-data-'));
  process.env.LIBRARY_ROOT = root;
  process.env.LIBRARY_DATA_DIR = dataDir;
  process.env.LIBRARY_MIN_FREE_GB = '0';
  process.env.LIBRARY_CONCURRENCY = '1';
  delete process.env.JELLYFIN_URL;
  delete process.env.JELLYFIN_API_KEY;
  const g = globalThis as unknown as Record<string, unknown>;
  delete g['__libretv_library_state__'];
  delete g['__libretv_library_settings__'];
  delete g['__libretv_library_index__'];
  subs.stopSubscriptionScheduler();
  subs.resetSubscriptionState();
  detailMock.mockReset();
  detailMock.mockImplementation(async () => ({
    episodes: urls(2),
    videoInfo: { sourceKey: 's1', sourceName: '测试源', sourceUrl: SOURCE.url },
  }));
});

afterEach(async () => {
  const g = globalThis as unknown as Record<string, unknown>;
  delete g['__libretv_library_state__'];
  delete g['__libretv_library_settings__'];
  delete g['__libretv_library_index__'];
  subs.stopSubscriptionScheduler();
  subs.resetSubscriptionState();
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  delete process.env.LIBRARY_ROOT;
  delete process.env.LIBRARY_DATA_DIR;
  delete process.env.LIBRARY_MIN_FREE_GB;
  delete process.env.LIBRARY_CONCURRENCY;
});

describe('订阅追更 · 参数校验', () => {
  it('拒绝非法 kind / 缺 source / 非法 vodId / 无合法集', async () => {
    await expect(subs.createSubscription(makeBody([1], { kind: 'movie' }))).rejects.toThrow(/kind/);
    await expect(subs.createSubscription(makeBody([1], { source: { key: 'x', name: 'x', url: 'ftp://a' } }))).rejects.toThrow(
      /source\.url/
    );
    await expect(subs.createSubscription(makeBody([1], { vodId: 'a/b' }))).rejects.toThrow(/vodId/);
    await expect(
      subs.createSubscription(makeBody([1], { episodes: [{ episode: 1, url: 'not-a-url' }] }))
    ).rejects.toThrow(/没有可入库的集/);
  });
});

describe('订阅追更 · 创建与当前集入库', () => {
  it('创建订阅：把当前全集按升序入队、写入 library-subscriptions.json，重复订阅被拒绝', async () => {
    const res = await subs.createSubscription(makeBody([3, 1, 2]));
    expect(res.created.episodes).toEqual([1, 2, 3]);
    expect(res.subscription.title).toBe('订阅测试剧');
    expect(res.subscription.episodes).toEqual([1, 2, 3]);
    expect(res.subscription.totalEpisodes).toBe(3);
    expect(res.subscription.lastCheckedAt).toBeGreaterThan(0);

    // 落盘
    const raw = JSON.parse(await fsp.readFile(path.join(dataDir, 'library-subscriptions.json'), 'utf8'));
    expect(raw.subscriptions).toHaveLength(1);
    expect(raw.subscriptions[0].vodId).toBe('12345');

    // 重复订阅同源同 ID 同季 → 拒绝
    await expect(subs.createSubscription(makeBody([1, 2, 3]))).rejects.toThrow(/已订阅/);

    // 当前集入队的任务最终都完成，文件落在 tv/订阅测试剧 (2026)/Season 01/
    await waitFor(async () => {
      const tasks = await service.listLibraryTasks();
      return tasks.length === 3 && tasks.every((t) => t.status === 'completed');
    });
    const tasks = await service.listLibraryTasks();
    expect(tasks.map((t) => t.episode).sort((a, b) => a - b)).toEqual([1, 2, 3]);
    for (const t of tasks) {
      expect(t.outputPath).toContain('tv/订阅测试剧 (2026)/Season 01/');
    }
  });

  it('创建时跳过已在任务列表/媒体库里存在的集，只把缺失的集入队', async () => {
    // 预置第 1 集已入库（completed 任务）
    await service.createLibraryTask({
      kind: 'tv',
      title: '订阅测试剧',
      year: '2026',
      season: 1,
      episode: 1,
      url: 'https://cdn.example.com/ep1.m3u8',
    });
    await waitFor(async () => (await service.listLibraryTasks())[0]?.status === 'completed');

    const res = await subs.createSubscription(makeBody([1, 2, 3]));
    expect(res.created.episodes).toEqual([2, 3]);
    expect(res.subscription.episodes).toEqual([1, 2, 3]);
    const tasks = await service.listLibraryTasks();
    // 第 1 集只有原来的 1 条任务，没有重复入队
    expect(tasks.filter((t) => t.episode === 1)).toHaveLength(1);
  });
});

describe('订阅追更 · 检查上游新集', () => {
  it('手动检查：上游从 2 集涨到 4 集，只把第 3、4 集入队；再次检查无新集不重复入队', async () => {
    detailMock.mockImplementation(async () => ({
      episodes: urls(2),
      videoInfo: { sourceKey: 's1', sourceName: '测试源', sourceUrl: SOURCE.url },
    }));
    const created = await subs.createSubscription(makeBody([1, 2]));
    const id = created.subscription.id;
    await waitFor(async () => {
      const tasks = await service.listLibraryTasks();
      return tasks.length === 2 && tasks.every((t) => t.status === 'completed');
    });

    // 上游更新到 4 集
    detailMock.mockImplementation(async () => ({
      episodes: urls(4),
      videoInfo: { sourceKey: 's1', sourceName: '测试源', sourceUrl: SOURCE.url },
    }));
    const checked = await subs.checkSubscription(id);
    expect(checked.added).toEqual([3, 4]);
    expect(checked.subscription.episodes).toEqual([1, 2, 3, 4]);
    expect(checked.subscription.totalEpisodes).toBe(4);
    expect(checked.subscription.lastError).toBeUndefined();
    await waitFor(async () => {
      const tasks = await service.listLibraryTasks();
      return tasks.length === 4 && tasks.every((t) => t.status === 'completed');
    });

    // 再检查一次：没有新集，不入队
    const again = await subs.checkSubscription(id);
    expect(again.added).toEqual([]);
    expect(await service.listLibraryTasks()).toHaveLength(4);
  });

  it('检查全部订阅：单条上游失败只记 lastError，不影响另一条订阅继续追新', async () => {
    const a = await subs.createSubscription(makeBody([1, 2], { vodId: '111', title: '剧A' }));
    const b = await subs.createSubscription(makeBody([1, 2], { vodId: '222', title: '剧B' }));
    await waitFor(async () => {
      const tasks = await service.listLibraryTasks();
      return tasks.length === 4 && tasks.every((t) => t.status === 'completed');
    });

    detailMock.mockImplementation(async (_source: unknown, id: unknown) => {
      if (id === '111') throw new Error('上游超时');
      return {
        episodes: urls(3),
        videoInfo: { sourceKey: 's1', sourceName: '测试源', sourceUrl: SOURCE.url },
      };
    });
    const r = await subs.checkAllSubscriptions();
    expect(r.checked).toBe(1);
    expect(r.failed).toBe(1);
    expect(r.added).toBe(1);

    const list = await subs.listSubscriptions();
    const subA = list.find((s) => s.id === a.subscription.id)!;
    const subB = list.find((s) => s.id === b.subscription.id)!;
    expect(subA.lastError).toBe('上游超时');
    expect(subB.lastError).toBeUndefined();
    expect(subB.episodes).toEqual([1, 2, 3]);

    // 剧B 第 3 集已入队
    const tasks = await service.listLibraryTasks();
    expect(tasks.some((t) => t.title === '剧B' && t.episode === 3)).toBe(true);
  });

  it('上游返回的集数减少时不取消已入队/已入库的集，也不新增', async () => {
    detailMock.mockImplementation(async () => ({
      episodes: urls(3),
      videoInfo: { sourceKey: 's1', sourceName: '测试源', sourceUrl: SOURCE.url },
    }));
    const created = await subs.createSubscription(makeBody([1, 2, 3]));
    await waitFor(async () => {
      const tasks = await service.listLibraryTasks();
      return tasks.length === 3 && tasks.every((t) => t.status === 'completed');
    });
    detailMock.mockImplementation(async () => ({
      episodes: urls(2),
      videoInfo: { sourceKey: 's1', sourceName: '测试源', sourceUrl: SOURCE.url },
    }));
    const r = await subs.checkSubscription(created.subscription.id);
    expect(r.added).toEqual([]);
    expect(r.subscription.totalEpisodes).toBe(2);
    expect(r.subscription.episodes).toEqual([1, 2, 3]);
  });

  it('取消订阅：只删订阅记录，已入队/已完成的集不受影响', async () => {
    const created = await subs.createSubscription(makeBody([1, 2]));
    await waitFor(async () => {
      const tasks = await service.listLibraryTasks();
      return tasks.length === 2 && tasks.every((t) => t.status === 'completed');
    });
    expect(await subs.removeSubscription(created.subscription.id)).toBe(true);
    expect(await subs.listSubscriptions()).toHaveLength(0);
    expect(await service.listLibraryTasks()).toHaveLength(2);
    // 删除不存在的订阅返回 false
    expect(await subs.removeSubscription('nope')).toBe(false);
  });

  it('订阅重启恢复：清除内存状态后从 library-subscriptions.json 读回，仍可继续检查', async () => {
    const created = await subs.createSubscription(makeBody([1, 2]));
    subs.resetSubscriptionState();
    const g = globalThis as unknown as Record<string, unknown>;
    delete g['__libretv_library_state__'];
    const list = await subs.listSubscriptions();
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe(created.subscription.id);

    detailMock.mockImplementation(async () => ({
      episodes: urls(3),
      videoInfo: { sourceKey: 's1', sourceName: '测试源', sourceUrl: SOURCE.url },
    }));
    // 重启后任务列表还在（第 1、2 集已完成），第 3 集应被追加
    const r = await subs.checkSubscription(created.subscription.id);
    expect(r.added).toEqual([3]);
  });
});
