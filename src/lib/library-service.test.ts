import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// 可控的下载器替身：测试按需让任务成功 / 失败 / 卡住
const downloadControl = {
  impl: null as null | ((opts: { url: string; outputFile: string; signal?: AbortSignal; onProgress?: (p: { current: number; total: number; percentage: number; status: 'downloading' | 'processing' }) => void }) => Promise<{ durationSeconds: number; kind: 'hls' | 'direct' }>),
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
  // 重置进程内状态（测试隔离）
  const g = globalThis as unknown as Record<string, unknown>;
  delete g['__libretv_library_state__'];
});

afterEach(async () => {
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  delete process.env.LIBRARY_ROOT;
  delete process.env.LIBRARY_DATA_DIR;
  delete process.env.LIBRARY_MIN_FREE_GB;
  delete process.env.LIBRARY_CONCURRENCY;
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

  it('综艺任务：variety 目录 + NFO 带综艺 genre', async () => {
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
    expect(done.outputPath).toBe('variety/欢乐喜剧人 (2024)/Season 02/欢乐喜剧人 (2024) - S02E18.mp4');
    const epNfo = await fsp.readFile(
      path.join(root, 'variety/欢乐喜剧人 (2024)/Season 02/欢乐喜剧人 (2024) - S02E18.nfo'),
      'utf8'
    );
    expect(epNfo).toContain('<title>总决赛</title>');
    expect(epNfo).toContain('<genre>综艺</genre>');
  });

  it('下载失败：任务标记 failed、错误可读、无残缺文件', async () => {
    downloadControl.impl = async (opts) => {
      await fsp.mkdir(path.dirname(opts.outputFile), { recursive: true });
      await fsp.writeFile(opts.outputFile, Buffer.from('部分数据'));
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
    // 最终目录没被创建
    await expect(fsp.stat(path.join(root, 'movies'))).rejects.toThrow();
    // 临时目录已清空
    await waitFor(async () => {
      const tmpLeft = await fsp.readdir(path.join(root, '.libretv-tmp')).catch(() => []);
      return tmpLeft.length === 0;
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
