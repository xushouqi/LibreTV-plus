import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// 可控的下载器替身：测试按需让任务成功 / 失败 / 卡住
const downloadControl = {
  impl: null as null | ((opts: { url: string; outputFile: string; signal?: AbortSignal; segmentCacheDir?: string; onProgress?: (p: { current: number; total: number; percentage: number; status: 'downloading' | 'processing' }) => void }) => Promise<{ durationSeconds: number; kind: 'hls' | 'direct' }>),
};

vi.mock('./library-downloader', () => ({
  downloadToFile: vi.fn(async (opts: Parameters<NonNullable<typeof downloadControl.impl>>[0]) => {
    if (!downloadControl.impl) throw new Error('download mock 未配置');
    return downloadControl.impl(opts);
  }),
}));

const jellyfinCalls: Array<{ method?: string; paths: string[] }> = [];
let jellyfinShouldFail = false;
vi.mock('./jellyfin', () => ({
  notifyJellyfinUpdate: vi.fn(async (_cfg: unknown, updates: Array<{ path: string }>) => {
    if (jellyfinShouldFail) return { ok: false, error: '模拟 Jellyfin 不可达' };
    jellyfinCalls.push({ method: 'MediaUpdated', paths: updates.map((u) => u.path) });
    return { ok: true, method: 'MediaUpdated' };
  }),
  testJellyfinConnection: vi.fn(async () => ({ ok: true, serverName: 'nas-jellyfin', version: '12.4' })),
}));

const service = await import('./library-service');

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
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-root-'));
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-data-'));
  process.env.LIBRARY_ROOT = root;
  process.env.LIBRARY_DATA_DIR = dataDir;
  process.env.LIBRARY_MIN_FREE_GB = '0';
  process.env.LIBRARY_CONCURRENCY = '1';
  // 默认关闭自动重试，保持既有用例「失败即终态、手动重试」的语义；
  // 自动重试用例在各自的 describe 内显式开启。
  process.env.LIBRARY_AUTO_RETRY_MAX = '0';
  delete process.env.LIBRARY_AUTO_RETRY_DELAYS;
  delete process.env.JELLYFIN_URL;
  delete process.env.JELLYFIN_API_KEY;
  downloadControl.impl = async (opts) => {
    await fsp.mkdir(path.dirname(opts.outputFile), { recursive: true });
    await fsp.writeFile(opts.outputFile, Buffer.from('FAKE-MP4-DATA'));
    opts.onProgress?.({ current: 1, total: 2, percentage: 50, status: 'downloading' });
    opts.onProgress?.({ current: 2, total: 2, percentage: 100, status: 'downloading' });
    return { durationSeconds: 2700, kind: 'hls' };
  };
  jellyfinShouldFail = false;
  jellyfinCalls.length = 0;
  // 重置进程内状态（测试隔离）：顺手清掉上一用例遗留的自动重试唤醒定时器
  const g = globalThis as unknown as Record<string, unknown>;
  const oldState = g['__libretv_library_state__'] as { retryTimer?: ReturnType<typeof setTimeout> | null } | undefined;
  if (oldState?.retryTimer) clearTimeout(oldState.retryTimer);
  delete g['__libretv_library_state__'];
  delete g['__libretv_library_settings__'];
  const sub = await import('./library-subscriptions');
  sub.stopSubscriptionScheduler();
  sub.resetSubscriptionState();
  const pf = await import('./library-poster-fill');
  pf.stopAutoPosterFillScheduler();
});

afterEach(async () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const oldState = g['__libretv_library_state__'] as { retryTimer?: ReturnType<typeof setTimeout> | null } | undefined;
  if (oldState?.retryTimer) clearTimeout(oldState.retryTimer);
  delete g['__libretv_library_state__'];
  delete g['__libretv_library_settings__'];
  delete g['__libretv_library_index__'];
  const sub = await import('./library-subscriptions');
  sub.stopSubscriptionScheduler();
  sub.resetSubscriptionState();
  const pf = await import('./library-poster-fill');
  pf.stopAutoPosterFillScheduler();
  delete process.env.LIBRARY_AUTO_POSTER;
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  delete process.env.LIBRARY_ROOT;
  delete process.env.LIBRARY_DATA_DIR;
  delete process.env.LIBRARY_MIN_FREE_GB;
  delete process.env.LIBRARY_CONCURRENCY;
  delete process.env.LIBRARY_AUTO_RETRY_MAX;
  delete process.env.LIBRARY_AUTO_RETRY_DELAYS;
});

describe('createLibraryTask · 参数校验', () => {
  it('拒绝非法 kind / 非 http url / 空标题', async () => {
    await expect(service.createLibraryTask({ kind: 'anime', title: 'x', url: 'https://a.com/a.m3u8' })).rejects.toThrow(/kind/);
    await expect(service.createLibraryTask({ kind: 'movie', title: 'x', url: 'ftp://a.com/a.m3u8' })).rejects.toThrow(/http\/https/);
    await expect(service.createLibraryTask({ kind: 'movie', title: '   ', url: 'https://a.com/a.m3u8' })).rejects.toThrow(/title/);
  });

  it('未配置 LIBRARY_ROOT 时拒绝创建', async () => {
    delete process.env.LIBRARY_ROOT;
    await expect(
      service.createLibraryTask({ kind: 'movie', title: '电影', url: 'https://a.com/a.m3u8' })
    ).rejects.toThrow(/未启用/);
  });

  it('磁盘水位不足时拒绝', async () => {
    process.env.LIBRARY_MIN_FREE_GB = '99999999';
    await expect(
      service.createLibraryTask({ kind: 'movie', title: '电影', url: 'https://a.com/a.m3u8' })
    ).rejects.toThrow(/磁盘剩余空间不足/);
  });
});

describe('入库任务生命周期', () => {
  it('电影任务：落盘视频 + movie.nfo + 任务标记完成', async () => {
    const task = await service.createLibraryTask({
      kind: 'movie',
      title: '盗梦空间',
      year: '2010',
      url: 'https://cdn.example.com/movie/index.m3u8',
      meta: { desc: '梦境窃贼', typeName: '科幻片', cover: undefined },
    });
    expect(['waiting', 'downloading']).toContain(task.status);
    const taskId = task.id;

    await waitFor(async () => (await service.getLibraryTask(taskId))?.status === 'completed');
    const done = (await service.getLibraryTask(taskId))!;
    expect(done.outputPath).toBe('movies/盗梦空间 (2010)/盗梦空间 (2010).mp4');
    expect(done.durationSeconds).toBe(2700);
    expect(done.jellyfinNotified).toBeUndefined();

    const videoAbs = path.join(root, done.outputPath!);
    expect(await fsp.readFile(videoAbs, 'utf8')).toBe('FAKE-MP4-DATA');
    const nfo = await fsp.readFile(path.join(root, 'movies/盗梦空间 (2010)/movie.nfo'), 'utf8');
    expect(nfo).toContain('<title>盗梦空间</title>');
    expect(nfo).toContain('<year>2010</year>');
    expect(nfo).toContain('<plot>梦境窃贼</plot>');
    // 临时目录已清理（在 finally 中异步执行，稍等）
    await waitFor(async () => {
      const tmpLeft = await fsp.readdir(path.join(root, '.libretv-tmp')).catch(() => []);
      return tmpLeft.length === 0;
    });
  });

  it('剧集任务：tvshow.nfo + 单集同名 nfo 均写出', async () => {
    const task = await service.createLibraryTask({
      kind: 'tv',
      title: '三体',
      year: '2023',
      season: 1,
      episode: 2,
      url: 'https://cdn.example.com/tv/e2.m3u8',
      meta: { desc: '科幻剧' },
    });
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'completed');
    const done = (await service.getLibraryTask(task.id))!;
    expect(done.outputPath).toBe('tv/三体 (2023)/Season 01/三体 (2023) - S01E02.mp4');
    const showNfo = await fsp.readFile(path.join(root, 'tv/三体 (2023)/tvshow.nfo'), 'utf8');
    expect(showNfo).toContain('<tvshow>');
    expect(showNfo).toContain('<title>三体 (2023)</title>');
    const epNfo = await fsp.readFile(path.join(root, 'tv/三体 (2023)/Season 01/三体 (2023) - S01E02.nfo'), 'utf8');
    expect(epNfo).toContain('<episode>2</episode>');
    expect(epNfo).toContain('<season>1</season>');
  });

  it('综艺任务：落盘到 tv 目录（与剧集同目录）+ NFO 带综艺 genre', async () => {
    const task = await service.createLibraryTask({
      kind: 'variety',
      title: '欢乐喜剧人',
      year: '2024',
      season: 2,
      episode: 18,
      episodeTitle: '总决赛',
      url: 'https://cdn.example.com/variety/e18.m3u8',
      meta: {},
    });
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'completed');
    const done = (await service.getLibraryTask(task.id))!;
    expect(done.outputPath).toBe('tv/欢乐喜剧人 (2024)/Season 02/欢乐喜剧人 (2024) - S02E18.mp4');
    const epNfo = await fsp.readFile(
      path.join(root, 'tv/欢乐喜剧人 (2024)/Season 02/欢乐喜剧人 (2024) - S02E18.nfo'),
      'utf8'
    );
    expect(epNfo).toContain('<title>总决赛</title>');
    expect(epNfo).toContain('<genre>综艺</genre>');
  });

  it('下载失败：任务标记 failed、错误可读、无残缺文件；分段缓存保留供续传', async () => {
    downloadControl.impl = async (opts) => {
      await fsp.mkdir(path.dirname(opts.outputFile), { recursive: true });
      await fsp.writeFile(`${opts.outputFile}.part.mp4`, Buffer.from('部分数据'));
      await fsp.mkdir(opts.segmentCacheDir!, { recursive: true });
      await fsp.writeFile(path.join(opts.segmentCacheDir!, '000001.ts'), Buffer.from('seg1'));
      throw new Error('分片 3 源站缺失（HTTP 404）');
    };
    const task = await service.createLibraryTask({
      kind: 'movie',
      title: '失败片',
      url: 'https://cdn.example.com/movie/index.m3u8',
    });
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'failed');
    const failed = (await service.getLibraryTask(task.id))!;
    expect(failed.error).toContain('分片 3 源站缺失');
    expect(failed.outputPath).toBeUndefined();
    expect(failed.progress).toBe(0);
    // 最终目录没被创建
    await expect(fsp.stat(path.join(root, 'movies'))).rejects.toThrow();
    // 不完整的 .part 视频已清掉，但任务目录与分段缓存保留（供重试续传）
    const taskDir = path.join(root, '.libretv-tmp', task.id);
    expect((await fsp.readdir(taskDir)).filter((f) => f.includes('.part'))).toEqual([]);
    expect(await fsp.readFile(path.join(taskDir, 'video.mp4.segs', '000001.ts'), 'utf8')).toBe('seg1');
  });

  it('失败重试：把上次的分段缓存目录传给下载器，续传后成功并清掉临时目录', async () => {
    const seenCacheDirs: string[] = [];
    let fail = true;
    downloadControl.impl = async (opts) => {
      seenCacheDirs.push(opts.segmentCacheDir!);
      await fsp.mkdir(path.dirname(opts.outputFile), { recursive: true });
      await fsp.mkdir(opts.segmentCacheDir!, { recursive: true });
      if (fail) {
        await fsp.writeFile(path.join(opts.segmentCacheDir!, '000001.ts'), Buffer.from('seg1'));
        opts.onProgress?.({ current: 1, total: 4, percentage: 25, status: 'downloading' });
        throw new Error('分片 2 下载失败（HTTP 503）');
      }
      await fsp.writeFile(opts.outputFile, Buffer.from('OK'));
      opts.onProgress?.({ current: 4, total: 4, percentage: 100, status: 'downloading' });
      return { durationSeconds: 60, kind: 'hls' };
    };
    const task = await service.createLibraryTask({
      kind: 'movie',
      title: '续传片',
      url: 'https://cdn.example.com/movie/index.m3u8',
    });
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'failed');
    const failed = (await service.getLibraryTask(task.id))!;
    expect(failed.segmentsDone).toBe(1);
    expect(failed.segmentsTotal).toBe(4);
    expect(failed.progress).toBe(0);
    // 重试：状态回等待队列，进度按上一次的 1/4 恢复，不再从 0 开始显示
    fail = false;
    const retried = await service.retryLibraryTask(task.id);
    expect(['waiting', 'downloading']).toContain(retried?.status);
    expect(retried?.progress).toBe(25);
    expect(retried?.segmentsDone).toBe(1);
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'completed');
    const done = (await service.getLibraryTask(task.id))!;
    expect(done.progress).toBe(100);
    // 两次调用用的是同一个分段缓存目录（同一 taskId 的 tmp 目录下）
    expect(seenCacheDirs).toHaveLength(2);
    expect(seenCacheDirs[0]).toBe(seenCacheDirs[1]);
    expect(seenCacheDirs[0]).toBe(path.join(root, '.libretv-tmp', task.id, 'video.mp4.segs'));
    // 成功后整个任务临时目录被清掉
    await waitFor(async () => {
      const left = await fsp.readdir(path.join(root, '.libretv-tmp')).catch(() => []);
      return left.length === 0;
    });
  });

  it('取消运行中的任务：清掉分段缓存（不留给下次续传）', async () => {
    downloadControl.impl = async (opts) => {
      await fsp.mkdir(path.join(opts.segmentCacheDir!), { recursive: true });
      await fsp.writeFile(path.join(opts.segmentCacheDir!, '000001.ts'), Buffer.from('seg1'));
      return new Promise((_resolve, reject) => {
        opts.signal?.addEventListener('abort', () => reject(new Error('任务已取消')), { once: true });
      });
    };
    const task = await service.createLibraryTask({
      kind: 'movie',
      title: '取消清缓存片',
      url: 'https://cdn.example.com/movie/index.m3u8',
    });
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'downloading');
    await service.cancelLibraryTask(task.id);
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'failed');
    await waitFor(async () => {
      const left = await fsp.readdir(path.join(root, '.libretv-tmp')).catch(() => []);
      return left.length === 0;
    });
  });

  it('重试：失败任务回到 waiting 并成功完成', async () => {
    let shouldFail = true;
    downloadControl.impl = async (opts) => {
      if (shouldFail) throw new Error('网络抖动');
      await fsp.mkdir(path.dirname(opts.outputFile), { recursive: true });
      await fsp.writeFile(opts.outputFile, Buffer.from('ok'));
      return { durationSeconds: 100, kind: 'hls' };
    };
    const task = await service.createLibraryTask({
      kind: 'movie',
      title: '重试片',
      url: 'https://cdn.example.com/movie/index.m3u8',
    });
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'failed');
    shouldFail = false;
    const retried = await service.retryLibraryTask(task.id);
    expect(['waiting', 'downloading']).toContain(retried?.status);
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'completed');
    const done = (await service.getLibraryTask(task.id))!;
    expect(done.outputPath).toBe('movies/重试片/重试片.mp4');
  });

  it('运行中取消：任务变 failed 且错误为「已取消」', async () => {
    downloadControl.impl = async (opts) =>
      new Promise((_resolve, reject) => {
        if (opts.signal?.aborted) {
          reject(new Error('任务已取消'));
          return;
        }
        opts.signal?.addEventListener('abort', () => reject(new Error('任务已取消')), { once: true });
      });
    const task = await service.createLibraryTask({
      kind: 'movie',
      title: '取消片',
      url: 'https://cdn.example.com/movie/index.m3u8',
    });
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'downloading');
    await service.cancelLibraryTask(task.id);
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'failed');
    const cancelled = (await service.getLibraryTask(task.id))!;
    expect(cancelled.error).toBe('已取消');
  });

  it('删除任务记录', async () => {
    downloadControl.impl = async (opts) => {
      await fsp.writeFile(opts.outputFile, Buffer.from('x'));
      return { durationSeconds: 1, kind: 'hls' };
    };
    const task = await service.createLibraryTask({
      kind: 'movie',
      title: '删记录',
      url: 'https://cdn.example.com/movie/index.m3u8',
    });
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'completed');
    expect(await service.removeLibraryTask(task.id)).toBe(true);
    expect(await service.getLibraryTask(task.id)).toBeUndefined();
  });
});

describe('Jellyfin 通知', () => {
  it('配置 Jellyfin 后完成后调用通知，记录 jellyfinNotified', async () => {
    process.env.JELLYFIN_URL = 'http://192.168.1.78:30013';
    process.env.JELLYFIN_API_KEY = 'test-key';
    process.env.LIBRARY_JELLYFIN_ROOT = '/media';
    const task = await service.createLibraryTask({
      kind: 'movie',
      title: '通知片',
      url: 'https://cdn.example.com/movie/index.m3u8',
    });
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'completed');
    // 通知是完成后的异步落状态，稍等
    await waitFor(async () => (await service.getLibraryTask(task.id))?.jellyfinNotified === true);
    expect(jellyfinCalls.length).toBe(1);
    expect(jellyfinCalls[0].paths[0]).toBe('/media/movies/通知片/通知片.mp4');
    delete process.env.LIBRARY_JELLYFIN_ROOT;
  });

  it('Jellyfin 通知失败不影响入住成功状态，只记录错误', async () => {
    process.env.JELLYFIN_URL = 'http://192.168.1.78:30013';
    process.env.JELLYFIN_API_KEY = 'test-key';
    jellyfinShouldFail = true;
    const task = await service.createLibraryTask({
      kind: 'movie',
      title: '通知失败片',
      url: 'https://cdn.example.com/movie/index.m3u8',
    });
    await waitFor(async () => (await service.getLibraryTask(task.id))?.jellyfinNotified === false);
    const done = (await service.getLibraryTask(task.id))!;
    expect(done.status).toBe('completed');
    expect(done.jellyfinError).toContain('模拟 Jellyfin 不可达');
  });
});

describe('批量入库（一次入库整部剧集/综艺）', () => {
  it('参数校验：只接受 tv/variety、episodes 非空、集号唯一、url 合法，且错误信息指出具体集', async () => {
    await expect(
      service.createLibraryBatch({ kind: 'movie', title: '电影', episodes: [{ episode: 1, url: 'https://a.com/1.m3u8' }] })
    ).rejects.toThrow(/tv \/ variety/);
    await expect(service.createLibraryBatch({ kind: 'tv', title: '剧', episodes: [] })).rejects.toThrow(/episodes/);
    await expect(
      service.createLibraryBatch({
        kind: 'tv',
        title: '剧',
        episodes: [
          { episode: 1, url: 'https://a.com/1.m3u8' },
          { episode: 1, url: 'https://a.com/1b.m3u8' },
        ],
      })
    ).rejects.toThrow(/集号 1 重复/);
    await expect(
      service.createLibraryBatch({
        kind: 'tv',
        title: '剧',
        episodes: [{ episode: 3, url: 'ftp://a.com/3.m3u8' }],
      })
    ).rejects.toThrow(/第 3 集.*http\/https/);
    await expect(
      service.createLibraryBatch({
        kind: 'tv',
        title: '剧',
        episodes: [{ episode: 0, url: 'https://a.com/3.m3u8' }],
      })
    ).rejects.toThrow(/缺少合法的集号/);
    await expect(
      service.createLibraryBatch({ kind: 'tv', title: '   ', episodes: [{ episode: 1, url: 'https://a.com/1.m3u8' }] })
    ).rejects.toThrow(/title/);
    // 反证：校验失败不产生任何任务（不会「入一半」）
    expect(await service.listLibraryTasks()).toHaveLength(0);
  });

  it('批量上限：超过 200 集整批拒绝', async () => {
    const episodes = Array.from({ length: 201 }, (_, i) => ({
      episode: i + 1,
      url: `https://a.com/${i + 1}.m3u8`,
    }));
    await expect(service.createLibraryBatch({ kind: 'tv', title: '长剧', episodes })).rejects.toThrow(/最多 200 集/);
    expect(await service.listLibraryTasks()).toHaveLength(0);
  });

  it('全集入库：按集号升序入队，但下载执行顺序为第 1 集→第 N 集，最终逐集落盘', async () => {
    // 记录实际下载顺序（按 url 的集号）
    const downloadOrder: string[] = [];
    downloadControl.impl = async (opts) => {
      downloadOrder.push(opts.url);
      await fsp.mkdir(path.dirname(opts.outputFile), { recursive: true });
      await fsp.writeFile(opts.outputFile, Buffer.from('FAKE-MP4-DATA'));
      return { durationSeconds: 100, kind: 'hls' };
    };
    const urls = ['https://cdn.example.com/3.m3u8', 'https://cdn.example.com/1.m3u8', 'https://cdn.example.com/2.m3u8'];
    // 传入顺序故意打乱：服务端按集号升序归一
    const tasks = await service.createLibraryBatch({
      kind: 'tv',
      title: '全集测试剧',
      year: '2024',
      season: 1,
      episodes: urls.map((url, i) => ({ episode: [3, 1, 2][i], url })),
    });
    expect(tasks).toHaveLength(3);
    // 返回值按集号升序
    expect(tasks.map((t) => t.episode)).toEqual([1, 2, 3]);

    await waitFor(async () => {
      const all = await service.listLibraryTasks();
      return all.length === 3 && all.every((t) => t.status === 'completed');
    });
    // 实际下载顺序：第 1 集 → 第 2 集 → 第 3 集
    expect(downloadOrder).toEqual([
      'https://cdn.example.com/1.m3u8',
      'https://cdn.example.com/2.m3u8',
      'https://cdn.example.com/3.m3u8',
    ]);
    const done = await service.listLibraryTasks();
    const paths = done.map((t) => t.outputPath).sort();
    expect(paths).toEqual([
      'tv/全集测试剧 (2024)/Season 01/全集测试剧 (2024) - S01E01.mp4',
      'tv/全集测试剧 (2024)/Season 01/全集测试剧 (2024) - S01E02.mp4',
      'tv/全集测试剧 (2024)/Season 01/全集测试剧 (2024) - S01E03.mp4',
    ]);
    // 每集都有同名 NFO，剧目录 tvshow.nfo 只有一份
    const showNfo = await fsp.stat(path.join(root, 'tv/全集测试剧 (2024)/tvshow.nfo'));
    expect(showNfo.isFile()).toBe(true);
    const epNfos = await fsp.readdir(path.join(root, 'tv/全集测试剧 (2024)/Season 01'));
    expect(epNfos.filter((f) => f.endsWith('.nfo')).sort()).toEqual([
      '全集测试剧 (2024) - S01E01.nfo',
      '全集测试剧 (2024) - S01E02.nfo',
      '全集测试剧 (2024) - S01E03.nfo',
    ]);
  });

  it('批量入库后单集失败可单独重试，不影响其它集', async () => {
    let failSecond = true;
    downloadControl.impl = async (opts) => {
      if (failSecond && opts.url.includes('/2.m3u8')) throw new Error('第 2 集源站 502');
      await fsp.mkdir(path.dirname(opts.outputFile), { recursive: true });
      await fsp.writeFile(opts.outputFile, Buffer.from('ok'));
      return { durationSeconds: 10, kind: 'hls' };
    };
    await service.createLibraryBatch({
      kind: 'variety',
      title: '批量失败测试',
      episodes: [
        { episode: 1, url: 'https://cdn.example.com/v/1.m3u8' },
        { episode: 2, url: 'https://cdn.example.com/v/2.m3u8' },
      ],
    });
    await waitFor(async () => {
      const all = await service.listLibraryTasks();
      return all.length === 2 && all.every((t) => t.status === 'completed' || t.status === 'failed');
    });
    const all = await service.listLibraryTasks();
    const failed = all.find((t) => t.episode === 2)!;
    const ok = all.find((t) => t.episode === 1)!;
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('第 2 集源站 502');
    expect(ok.status).toBe('completed');

    failSecond = false;
    await service.retryLibraryTask(failed.id);
    await waitFor(async () => (await service.getLibraryTask(failed.id))?.status === 'completed');
    const after = await service.listLibraryTasks();
    expect(after.filter((t) => t.status === 'completed')).toHaveLength(2);
  });
});

describe('任务磁盘持久化与状态接口', () => {
  it('任务写入 library-tasks.json；重启（清除内存状态）后能读回并恢复中断任务', async () => {
    downloadControl.impl = async (opts) => {
      await fsp.writeFile(opts.outputFile, Buffer.from('x'));
      return { durationSeconds: 1, kind: 'hls' };
    };
    const task = await service.createLibraryTask({
      kind: 'movie',
      title: '持久化片',
      url: 'https://cdn.example.com/movie/index.m3u8',
    });
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'completed');
    // 状态先改内存、后异步写盘：等磁盘快照也变成 completed 再模拟重启，
    // 否则可能读到旧的 downloading 快照（重启逻辑会把它当「被中断」重跑，变成竞态偶发失败）
    await waitFor(async () => {
      const raw = JSON.parse(await fsp.readFile(path.join(dataDir, 'library-tasks.json'), 'utf8'));
      return raw.tasks?.[0]?.status === 'completed';
    });
    const onDisk = JSON.parse(await fsp.readFile(path.join(dataDir, 'library-tasks.json'), 'utf8'));
    expect(onDisk.tasks).toHaveLength(1);
    expect(onDisk.tasks[0].title).toBe('持久化片');

    // 模拟进程重启：清除内存单例
    const g = globalThis as unknown as Record<string, unknown>;
    delete g['__libretv_library_state__'];
    const tasks = await service.listLibraryTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0].status).toBe('completed');
  });

  it('重启恢复：被中断的下载任务回 waiting 且保留分段缓存、恢复进度；孤儿目录被清理', async () => {
    // 直接构造「下了一半被进程杀掉」的持久化现场（不启动下载器）
    const taskId = 'interrupted-task';
    const tasksPath = path.join(dataDir, 'library-tasks.json');
    const taskDir = path.join(root, '.libretv-tmp', taskId);
    await fsp.mkdir(path.join(taskDir, 'video.mp4.segs'), { recursive: true });
    await fsp.writeFile(path.join(taskDir, 'video.mp4.segs', '000001.ts'), Buffer.from('seg1'));
    // 一个不属于任何任务的孤儿目录（模拟已删除任务留下的残留）
    await fsp.mkdir(path.join(root, '.libretv-tmp', 'orphan-task'), { recursive: true });
    await fsp.writeFile(path.join(root, '.libretv-tmp', 'orphan-task', 'junk'), 'x');
    await fsp.writeFile(
      tasksPath,
      JSON.stringify({
        tasks: [
          {
            id: taskId,
            kind: 'movie',
            title: '中断续传片',
            season: 0,
            episode: 0,
            url: 'https://cdn.example.com/movie/index.m3u8',
            meta: {},
            status: 'downloading',
            progress: 25,
            segmentsDone: 30,
            segmentsTotal: 120,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      }),
      'utf8'
    );

    // 下载器永远挂起：恢复后调度继续跑，但不会完成/清缓存，断言稳定
    downloadControl.impl = async () => new Promise(() => {});
    const tasks = await service.listLibraryTasks();
    const recovered = tasks.find((t) => t.id === taskId)!;
    // 从 downloading 重置回队列（listLibraryTasks 内已触发 pump，可能立刻又被调度为 downloading）
    expect(['waiting', 'downloading']).toContain(recovered.status);
    // 进度按已缓存分片恢复（30/120=25%），不归零
    expect(recovered.segmentsDone).toBe(30);
    expect(recovered.segmentsTotal).toBe(120);
    expect(recovered.progress).toBe(25);
    expect(recovered.error).toBeUndefined();
    // 分段缓存保留，孤儿目录被清掉
    expect(await fsp.readFile(path.join(taskDir, 'video.mp4.segs', '000001.ts'), 'utf8')).toBe('seg1');
    expect(await fsp.readdir(path.join(root, '.libretv-tmp'))).toEqual([taskId]);
  });

  it('状态接口：配置/磁盘/并发/Jellyfin 未配置', async () => {
    const status = await service.getLibraryStatus();
    expect(status.enabled).toBe(true);
    expect(status.root).toBe(root);
    expect(status.concurrency).toBe(1);
    expect(status.disk.ok).toBe(true);
    expect(status.jellyfin.configured).toBe(false);
    expect(status.tasks).toBe(0);
  });
});


describe('运行时并发设置（任务界面「同时下载」）', () => {
  it('PUT 设置写盘并立即生效：并发数反映在状态接口；越界夹到 1-10；重启后从文件恢复', async () => {
    // 环境变量是 1，改成 2
    const r = await service.updateLibrarySettings({ concurrency: 2 });
    expect(r.concurrency).toBe(2);
    expect((await service.getLibraryStatus()).concurrency).toBe(2);
    // 落盘文件存在
    const onDisk = JSON.parse(await fsp.readFile(path.join(dataDir, 'library-settings.json'), 'utf8'));
    expect(onDisk.concurrency).toBe(2);

    // 越界值夹到 1-10
    expect((await service.updateLibrarySettings({ concurrency: 99 })).concurrency).toBe(10);
    expect((await service.updateLibrarySettings({ concurrency: 0 })).concurrency).toBe(1);

    // 改成 3 后模拟进程重启：从 library-settings.json 恢复，而不是回退环境变量 1
    await service.updateLibrarySettings({ concurrency: 3 });
    const g = globalThis as unknown as Record<string, unknown>;
    delete g['__libretv_library_state__'];
    delete g['__libretv_library_settings__'];
    const status = await service.getLibraryStatus();
    expect(status.concurrency).toBe(3);
  });

  it('并发设置让多个 waiting 任务同时进入运行（并发 2 时 running 变为 2）', async () => {
    // 下载器挂起直到被 abort：任务停在 downloading，便于观察 running 数量
    downloadControl.impl = async (opts) =>
      new Promise((_resolve, reject) => {
        if (opts.signal?.aborted) {
          reject(new Error('任务已取消'));
          return;
        }
        opts.signal?.addEventListener('abort', () => reject(new Error('任务已取消')), { once: true });
      });
    await service.updateLibrarySettings({ concurrency: 2 });
    await service.createLibraryTask({ kind: 'movie', title: '并发A', url: 'https://cdn.example.com/a.m3u8' });
    await service.createLibraryTask({ kind: 'movie', title: '并发B', url: 'https://cdn.example.com/b.m3u8' });
    await service.createLibraryTask({ kind: 'movie', title: '并发C', url: 'https://cdn.example.com/c.m3u8' });
    await waitFor(async () => (await service.getLibraryStatus()).running === 2);
    const tasks = await service.listLibraryTasks();
    expect(tasks.filter((t) => t.status === 'downloading')).toHaveLength(2);
    expect(tasks.filter((t) => t.status === 'waiting')).toHaveLength(1);
    // 运行中的任务 id 都能被取消（清理）
    for (const t of tasks) await service.cancelLibraryTask(t.id);
    await waitFor(async () => (await service.getLibraryStatus()).running === 0);
  });

  it('非法参数被拒绝', async () => {
    await expect(service.updateLibrarySettings({ concurrency: 'abc' })).rejects.toThrow(/concurrency/);
    await expect(service.updateLibrarySettings(null)).rejects.toThrow(/JSON/);
  });

  it('自动补全封面开关：默认开启；关闭写盘并保留并发设置；非法类型被拒绝', async () => {
    expect((await service.getLibraryStatus()).autoPosterFill).toBe(true);
    await service.updateLibrarySettings({ concurrency: 4 });
    const off = await service.updateLibrarySettings({ autoPosterFill: false });
    expect(off.autoPosterFill).toBe(false);
    expect(off.concurrency).toBe(4);
    expect((await service.getLibraryStatus()).autoPosterFill).toBe(false);
    const onDisk = JSON.parse(await fsp.readFile(path.join(dataDir, 'library-settings.json'), 'utf8'));
    expect(onDisk).toEqual({ concurrency: 4, autoPosterFill: false });
    // 模拟重启后仍从文件恢复（清掉进程内状态与设置镜像，让 ensureLibraryLoaded 重新读盘）
    const g = globalThis as unknown as Record<string, unknown>;
    delete g['__libretv_library_state__'];
    delete g['__libretv_library_settings__'];
    expect((await service.getLibraryStatus()).autoPosterFill).toBe(false);

    await expect(service.updateLibrarySettings({ autoPosterFill: 'yes' })).rejects.toThrow(/autoPosterFill/);
    await expect(service.updateLibrarySettings({})).rejects.toThrow(/缺少可修改的设置项/);
  });
});

describe('失败自动重试（上游抖动不必人工点重试）', () => {
  it('瞬时失败（源站 HTTP 504）→ 退回 waiting 并带退避时间戳与重试计数；到点自动重跑成功', async () => {
    process.env.LIBRARY_AUTO_RETRY_MAX = '2';
    process.env.LIBRARY_AUTO_RETRY_DELAYS = '0';
    let attempts = 0;
    downloadControl.impl = async (opts) => {
      attempts++;
      if (attempts === 1) throw new Error('源站返回 HTTP 504，无法下载');
      await fsp.mkdir(path.dirname(opts.outputFile), { recursive: true });
      await fsp.writeFile(opts.outputFile, Buffer.from('RETRY-OK'));
      return { durationSeconds: 10, kind: 'hls' };
    };
    const task = await service.createLibraryTask({
      kind: 'movie',
      title: '自动重试片',
      url: 'https://cdn.example.com/movie/index.m3u8',
    });
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'completed');
    const done = (await service.getLibraryTask(task.id))!;
    expect(attempts).toBe(2);
    expect(done.error).toBeUndefined();
    // 自动重试成功后清掉计数与退避时间戳
    expect(done.autoRetries).toBeUndefined();
    expect(done.nextRetryAt).toBeUndefined();
    expect(done.outputPath).toBe('movies/自动重试片/自动重试片.mp4');
  });

  it('瞬时失败退回 waiting 期间：保留错误原文、不占并发、带 nextRetryAt 与 autoRetries=1', async () => {
    process.env.LIBRARY_AUTO_RETRY_MAX = '2';
    process.env.LIBRARY_AUTO_RETRY_DELAYS = '60'; // 足够长，观察等待期间的字段
    downloadControl.impl = async () => {
      throw new Error('播放列表解析失败：m3u8 拉取失败：HTTP 504');
    };
    const task = await service.createLibraryTask({
      kind: 'tv',
      title: '等待重试剧',
      season: 1,
      episode: 3,
      url: 'https://cdn.example.com/tv/e3.m3u8',
    });
    await waitFor(async () => {
      const t = await service.getLibraryTask(task.id);
      return t?.status === 'waiting' && typeof t.nextRetryAt === 'number';
    });
    const waiting = (await service.getLibraryTask(task.id))!;
    expect(waiting.autoRetries).toBe(1);
    expect(waiting.nextRetryAt!).toBeGreaterThan(Date.now() + 30_000);
    expect(waiting.error).toContain('m3u8 拉取失败：HTTP 504');
    expect(waiting.finishedAt).toBeUndefined();
    // 退回 waiting 后 runTask 的 finally 才释放并发占位，等 running 归零再断言（避免竞态）
    await waitFor(async () => (await service.getLibraryStatus()).running === 0);
    // 落盘的任务文件里也带上这两个字段（重启后能接着等）
    const onDisk = JSON.parse(await fsp.readFile(path.join(dataDir, 'library-tasks.json'), 'utf8'));
    expect(onDisk.tasks[0].status).toBe('waiting');
    expect(onDisk.tasks[0].autoRetries).toBe(1);
    expect(typeof onDisk.tasks[0].nextRetryAt).toBe('number');
  });

  it('确定性失败（分片 404 / 不支持加密 / 无法识别地址 / 已取消 / 任务超时）→ 直接进入 failed，不自动重试', async () => {
    process.env.LIBRARY_AUTO_RETRY_MAX = '3';
    process.env.LIBRARY_AUTO_RETRY_DELAYS = '0';
    const cases: Array<{ title: string; message: string }> = [
      { title: '404片', message: '分片 3 源站缺失（HTTP 404），该来源无法完整下载，建议更换来源' },
      { title: '加密片', message: '不支持的加密方式：SAMPLE-AES' },
      { title: '地址片', message: '无法识别的播放地址（不是 m3u8 也不是视频直链，Content-Type=text/html）' },
      { title: 'fmp4片', message: '该集为 fMP4（EXT-X-MAP）分片，暂不支持入库' },
    ];
    let calls = 0;
    for (const c of cases) {
      let first = true;
      downloadControl.impl = async () => {
        calls++;
        if (first) {
          first = false;
          throw new Error(c.message);
        }
        return { durationSeconds: 1, kind: 'hls' };
      };
      const task = await service.createLibraryTask({
        kind: 'movie',
        title: c.title,
        url: `https://cdn.example.com/${encodeURIComponent(c.title)}/index.m3u8`,
      });
      await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'failed', 3000);
      const failed = (await service.getLibraryTask(task.id))!;
      expect(failed.error).toBe(c.message);
      expect(failed.autoRetries).toBeUndefined();
      expect(failed.nextRetryAt).toBeUndefined();
      // 给退避定时器一点时间：确定性失败不会再次被调度
      await new Promise((r) => setTimeout(r, 50));
      expect((await service.getLibraryTask(task.id))!.status).toBe('failed');
    }
    expect(calls).toBe(cases.length); // 每个用例只下载了 1 次
  });

  it('自动重试次数用尽 → 最终 failed，错误文案注明「（已自动重试 N 次）」', async () => {
    process.env.LIBRARY_AUTO_RETRY_MAX = '1';
    process.env.LIBRARY_AUTO_RETRY_DELAYS = '0';
    let attempts = 0;
    downloadControl.impl = async () => {
      attempts++;
      throw new Error('解密密钥加载失败：HTTP 504');
    };
    const task = await service.createLibraryTask({
      kind: 'movie',
      title: '耗尽片',
      url: 'https://cdn.example.com/movie/index.m3u8',
    });
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'failed', 4000);
    const failed = (await service.getLibraryTask(task.id))!;
    expect(attempts).toBe(2); // 首次 + 自动重试 1 次
    expect(failed.error).toBe('解密密钥加载失败：HTTP 504（已自动重试 1 次）');
    expect(failed.nextRetryAt).toBeUndefined();
    expect(failed.autoRetries).toBe(1);
  });

  it('手动 retryLibraryTask 清零 autoRetries / nextRetryAt，重新获得完整重试预算', async () => {
    process.env.LIBRARY_AUTO_RETRY_MAX = '1';
    process.env.LIBRARY_AUTO_RETRY_DELAYS = '0';
    let fail = true;
    downloadControl.impl = async (opts) => {
      if (fail) throw new Error('源站返回 HTTP 503，无法下载');
      await fsp.mkdir(path.dirname(opts.outputFile), { recursive: true });
      await fsp.writeFile(opts.outputFile, Buffer.from('OK'));
      return { durationSeconds: 5, kind: 'hls' };
    };
    const task = await service.createLibraryTask({
      kind: 'movie',
      title: '手动清零片',
      url: 'https://cdn.example.com/movie/index.m3u8',
    });
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'failed', 4000);
    expect((await service.getLibraryTask(task.id))!.autoRetries).toBe(1);
    fail = false;
    const retried = await service.retryLibraryTask(task.id);
    expect(retried?.autoRetries).toBeUndefined();
    expect(retried?.nextRetryAt).toBeUndefined();
    await waitFor(async () => (await service.getLibraryTask(task.id))?.status === 'completed');
  });

  it('等待自动重试中的任务被取消 → failed「已取消」，清掉 nextRetryAt/autoRetries 且不会再被调度', async () => {
    process.env.LIBRARY_AUTO_RETRY_MAX = '2';
    process.env.LIBRARY_AUTO_RETRY_DELAYS = '60';
    let attempts = 0;
    downloadControl.impl = async () => {
      attempts++;
      throw new Error('源站响应超时，无法下载');
    };
    const task = await service.createLibraryTask({
      kind: 'movie',
      title: '取消等待片',
      url: 'https://cdn.example.com/movie/index.m3u8',
    });
    await waitFor(async () => {
      const t = await service.getLibraryTask(task.id);
      return t?.status === 'waiting' && typeof t.nextRetryAt === 'number';
    });
    await service.cancelLibraryTask(task.id);
    const cancelled = (await service.getLibraryTask(task.id))!;
    expect(cancelled.status).toBe('failed');
    expect(cancelled.error).toBe('已取消');
    expect(cancelled.nextRetryAt).toBeUndefined();
    expect(cancelled.autoRetries).toBeUndefined();
    await new Promise((r) => setTimeout(r, 80));
    expect(attempts).toBe(1);
    expect((await service.getLibraryTask(task.id))!.status).toBe('failed');
  });

  it('isRetryableLibraryFailure：瞬时错误可重试，确定性/取消/超时类不重试', () => {
    const retryable = [
      '源站返回 HTTP 504，无法下载',
      '源站返回 HTTP 502，无法下载',
      '源站返回 HTTP 408，无法下载',
      '源站返回 HTTP 429，无法下载',
      '播放列表解析失败：m3u8 拉取失败：HTTP 504',
      '解密密钥加载失败：HTTP 503',
      '源站响应超时，无法下载',
      'm3u8 拉取超时',
      '解密密钥加载超时',
      'The operation was aborted due to timeout',
      '上游请求失败（HTTP 502）',
      'read ECONNRESET',
      'connect ETIMEDOUT 1.2.3.4:443',
      'getaddrinfo EAI_AGAIN vod1.maowushi.com',
      'socket disconnected',
      'network timeout',
      '分片 2 下载失败（HTTP 503）',
    ];
    for (const msg of retryable) expect(service.isRetryableLibraryFailure(msg), msg).toBe(true);

    const notRetryable = [
      undefined,
      '',
      '已取消',
      '任务已取消',
      '任务超时',
      '分片 3 源站缺失（HTTP 404），该来源无法完整下载，建议更换来源',
      '源站返回 HTTP 404，无法下载',
      '不支持的加密方式：SAMPLE-AES',
      '该集使用 BYTERANGE 分片，暂不支持入库',
      '该集为 fMP4（EXT-X-MAP）分片，暂不支持入库',
      '无法识别的播放地址（不是 m3u8 也不是视频直链，Content-Type=text/html）',
      '目标路径超出媒体库根目录',
      '网络抖动',
      '第 2 集源站 502',
    ];
    for (const msg of notRetryable) expect(service.isRetryableLibraryFailure(msg), String(msg)).toBe(false);
  });
});

//xu 20261228 清空已完成任务记录：只删任务记录，不删媒体库文件
describe('clearCompletedLibraryTasks · 清空已完成任务（不删文件）', () => {
  it('只删除 completed 任务记录，保留文件与失败任务', async () => {
    const t1 = await service.createLibraryTask({
      kind: 'movie', title: '已入库片', year: '2025', url: 'https://x/ok.m3u8',
    });
    await waitFor(async () => {
      const list = await service.listLibraryTasks();
      return list.some((t) => t.id === t1.id && t.status === 'completed');
    });
    // 让后续任务失败
    downloadControl.impl = async () => {
      throw new Error('源站返回 HTTP 404，无法下载');
    };
    const t2 = await service.createLibraryTask({
      kind: 'movie', title: '失败片', year: '2025', url: 'https://x/fail.m3u8',
    });
    await waitFor(async () => {
      const list = await service.listLibraryTasks();
      return list.some((t) => t.id === t2.id && t.status === 'failed');
    });

    // 记录已入库文件路径并确认存在
    const listBefore = await service.listLibraryTasks();
    const doneTask = listBefore.find((t) => t.id === t1.id)!;
    expect(doneTask.outputPath).toBeTruthy();
    const outputFile = path.join(root, doneTask.outputPath!);
    await expect(fsp.access(outputFile)).resolves.toBeUndefined();

    // 清空：仅 completed 被删，文件保留，失败任务保留
    const removed = await service.clearCompletedLibraryTasks();
    expect(removed).toBe(1);
    const after = await service.listLibraryTasks();
    expect(after.some((t) => t.id === t1.id)).toBe(false);
    expect(after.some((t) => t.id === t2.id)).toBe(true);
    await expect(fsp.access(outputFile)).resolves.toBeUndefined();
  });
});
