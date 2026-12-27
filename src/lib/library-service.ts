import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  getDiskFree,
  getLibraryConfig,
  isLibraryEnabled,
  resolveInsideRoot,
} from './library-config';
import { buildLibraryPaths, sanitizeName } from './library-naming';
import { buildEpisodeNfo, buildMovieNfo, buildTvShowNfo } from './library-nfo';
import { downloadToFile, type ServerDownloadProgress } from './library-downloader';
import { notifyJellyfinUpdate, testJellyfinConnection } from './jellyfin';
import { fetchWithSafeRedirects } from './fetch-utils';
import { MAX_LIBRARY_BATCH_EPISODES } from './library-types';
import type {
  CreateLibraryBatchRequest,
  CreateLibraryTaskRequest,
  LibraryConfig,
  LibrarySourceMeta,
  LibraryTask,
} from './library-types';

/**
 * 入库任务服务端队列（进程内单例 + 磁盘持久化）。
 *
 * 持久化：`<LIBRARY_DATA_DIR>/library-tasks.json`（原子写：tmp + rename）。
 * 进程重启后：waiting 继续排队，downloading/processing 视为被中断 → 重置为 waiting 重跑
 * （下载器不支持分片级断点，重跑整集）。并发默认 1（8GB 内存的 NAS 上避免互相抢内存/带宽）。
 */

interface LibraryStoreState {
  tasks: LibraryTask[];
  loaded: boolean;
  /** 正在执行的任务 id → AbortController */
  running: Map<string, AbortController>;
  /** 正在等待执行的任务 id 集合（用于 pump 去重） */
  pumping: boolean;
  /** 上次进度落盘时间（节流写盘） */
  lastPersistAt: number;
}

const GLOBAL_KEY = '__libretv_library_state__';

function getState(): LibraryStoreState {
  const g = globalThis as unknown as Record<string, LibraryStoreState | undefined>;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = {
      tasks: [],
      loaded: false,
      running: new Map(),
      pumping: false,
      lastPersistAt: 0,
    };
  }
  return g[GLOBAL_KEY]!;
}

function tasksFile(cfg: LibraryConfig): string {
  return path.join(cfg.dataDir, 'library-tasks.json');
}

async function readTasksFile(cfg: LibraryConfig): Promise<LibraryTask[]> {
  try {
    const raw = await fsp.readFile(tasksFile(cfg), 'utf8');
    const data = JSON.parse(raw) as { tasks?: LibraryTask[] };
    return Array.isArray(data.tasks) ? data.tasks : [];
  } catch {
    return [];
  }
}

let persistChain: Promise<void> = Promise.resolve();

/** 原子写任务文件（合并并发写，最多丢最后一次内的中间进度） */
async function persistTasks(force = true): Promise<void> {
  const state = getState();
  if (!isLibraryEnabled()) return;
  const cfg = getLibraryConfig();
  const snapshot = JSON.stringify({ tasks: state.tasks }, null, 2);
  persistChain = persistChain
    .then(async () => {
      await fsp.mkdir(cfg.dataDir, { recursive: true });
      const file = tasksFile(cfg);
      const tmp = `${file}.tmp`;
      await fsp.writeFile(tmp, snapshot, 'utf8');
      await fsp.rename(tmp, file);
      state.lastPersistAt = Date.now();
    })
    .catch((err) => {
      console.warn('[LibreTV] 入库任务状态写盘失败：', err instanceof Error ? err.message : err);
    });
  if (force) await persistChain;
}

/** 启动时载入任务并恢复中断的任务 */
export async function ensureLibraryLoaded(): Promise<void> {
  const state = getState();
  if (state.loaded) return;
  state.loaded = true;
  if (!isLibraryEnabled()) return;
  const cfg = getLibraryConfig();
  state.tasks = await readTasksFile(cfg);
  let changed = false;
  for (const t of state.tasks) {
    if (t.status === 'downloading' || t.status === 'processing') {
      t.status = 'waiting';
      t.progress = 0;
      t.segmentsDone = 0;
      t.error = undefined;
      t.updatedAt = Date.now();
      changed = true;
    }
  }
  if (changed) await persistTasks();
  // 清理上次异常退出遗留的临时目录
  try {
    const entries = await fsp.readdir(cfg.tmpDir).catch(() => [] as string[]);
    await Promise.all(
      entries.map((name) => fsp.rm(path.join(cfg.tmpDir, name), { recursive: true, force: true }).catch(() => {}))
    );
  } catch { /* 忽略 */ }
  schedulePump();
}

/** 校验并规范化创建请求 */
export function parseCreateTaskRequest(body: unknown): CreateLibraryTaskRequest {
  if (!body || typeof body !== 'object') throw new Error('请求体必须是 JSON 对象');
  const r = body as Record<string, unknown>;
  const kind = r.kind;
  if (kind !== 'movie' && kind !== 'tv' && kind !== 'variety') throw new Error('kind 必须是 movie / tv / variety');
  const title = typeof r.title === 'string' ? sanitizeName(r.title) : '';
  if (!title || title === '未命名' && !String(r.title || '').trim()) throw new Error('缺少片名 title');
  const url = typeof r.url === 'string' ? r.url.trim() : '';
  if (!/^https?:\/\//i.test(url)) throw new Error('url 必须是 http/https 地址');
  const toInt = (v: unknown, fallback: number): number => {
    const n = parseInt(String(v ?? ''), 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const season = kind === 'movie' ? 0 : toInt(r.season, 1);
  const episode = kind === 'movie' ? 0 : toInt(r.episode, 1);
  const meta = (r.meta && typeof r.meta === 'object' ? r.meta : {}) as Record<string, unknown>;
  const strOpt = (v: unknown): string | undefined => {
    if (typeof v !== 'string') return undefined;
    const s = v.trim();
    return s || undefined;
  };
  return {
    kind,
    title,
    year: strOpt(r.year),
    season,
    episode,
    episodeTitle: strOpt(r.episodeTitle),
    url,
    meta: {
      cover: strOpt(meta.cover),
      desc: strOpt(meta.desc),
      typeName: strOpt(meta.typeName),
      area: strOpt(meta.area),
      director: strOpt(meta.director),
      actor: strOpt(meta.actor),
      remarks: strOpt(meta.remarks),
      sourceName: strOpt(meta.sourceName),
    },
  };
}

/** 磁盘水位检查：剩余空间不足直接拒绝（宁可不入，不能把 NAS 写满） */
async function assertDiskWatermark(cfg: LibraryConfig): Promise<void> {
  if (cfg.minFreeGb <= 0) return;
  const disk = await getDiskFree();
  if (disk && disk.freeBytes < cfg.minFreeGb * 1024 ** 3) {
    const freeGb = (disk.freeBytes / 1024 ** 3).toFixed(1);
    throw new Error(`磁盘剩余空间不足（当前 ${freeGb} GB，低于阈值 ${cfg.minFreeGb} GB），已拒绝入库`);
  }
}

/** 构造并追加任务（不落盘不调度，由调用方统一 persist + schedulePump） */
function appendTask(state: LibraryStoreState, req: CreateLibraryTaskRequest, now: number): LibraryTask {
  const task: LibraryTask = {
    id: crypto.randomUUID(),
    kind: req.kind,
    title: req.title,
    year: req.year,
    season: req.season ?? 0,
    episode: req.episode ?? 0,
    episodeTitle: req.episodeTitle,
    url: req.url,
    meta: req.meta || {},
    status: 'waiting',
    progress: 0,
    segmentsDone: 0,
    segmentsTotal: 0,
    createdAt: now,
    updatedAt: now,
  };
  state.tasks.unshift(task);
  // 只保留最近 200 条任务记录，避免任务文件无限膨胀
  if (state.tasks.length > 200) state.tasks.length = 200;
  return task;
}

export async function createLibraryTask(body: unknown): Promise<LibraryTask> {
  if (!isLibraryEnabled()) throw new Error('服务器未启用媒体库入库（缺少 LIBRARY_ROOT 配置）');
  await ensureLibraryLoaded();
  const cfg = getLibraryConfig();
  const req = parseCreateTaskRequest(body);
  await assertDiskWatermark(cfg);

  const state = getState();
  const task = appendTask(state, req, Date.now());
  await persistTasks();
  schedulePump();
  return task;
}

/**
 * 校验并规范化批量入库请求（一次入库整部剧集/综艺的多集）。
 * 校验失败抛错且不产生任何任务——避免「提交一半才发现参数非法」。
 */
export function parseCreateBatchRequest(body: unknown): CreateLibraryBatchRequest {
  if (!body || typeof body !== 'object') throw new Error('请求体必须是 JSON 对象');
  const r = body as Record<string, unknown>;
  const kind = r.kind;
  if (kind !== 'tv' && kind !== 'variety') throw new Error('批量入库的 kind 必须是 tv / variety');
  const title = typeof r.title === 'string' ? sanitizeName(r.title) : '';
  if (!title || (title === '未命名' && !String(r.title || '').trim())) throw new Error('缺少片名 title');
  if (!Array.isArray(r.episodes) || r.episodes.length === 0) throw new Error('缺少集列表 episodes');
  if (r.episodes.length > MAX_LIBRARY_BATCH_EPISODES) {
    throw new Error(`单次批量入库最多 ${MAX_LIBRARY_BATCH_EPISODES} 集，当前 ${r.episodes.length} 集`);
  }
  const toInt = (v: unknown, fallback: number): number => {
    const n = parseInt(String(v ?? ''), 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const season = toInt(r.season, 1);
  const seen = new Set<number>();
  const episodes = r.episodes.map((raw, idx) => {
    if (!raw || typeof raw !== 'object') throw new Error(`第 ${idx + 1} 项不是合法的集信息`);
    const e = raw as Record<string, unknown>;
    const episode = toInt(e.episode, 0);
    if (!episode) throw new Error(`第 ${idx + 1} 项缺少合法的集号 episode`);
    if (seen.has(episode)) throw new Error(`集号 ${episode} 重复`);
    seen.add(episode);
    const url = typeof e.url === 'string' ? e.url.trim() : '';
    if (!/^https?:\/\//i.test(url)) throw new Error(`第 ${episode} 集的 url 必须是 http/https 地址`);
    const epTitle = typeof e.episodeTitle === 'string' ? e.episodeTitle.trim() : '';
    return { episode, url, episodeTitle: epTitle || undefined };
  });
  // 按集号升序：任务用 unshift 入队、pump 取数组尾部最旧的任务，
  // 因此先创建的先执行——升序创建后下载顺序即第 1 集→第 N 集。
  episodes.sort((a, b) => a.episode - b.episode);

  const metaRaw = (r.meta && typeof r.meta === 'object' ? r.meta : {}) as Record<string, unknown>;
  const strOpt = (v: unknown): string | undefined => {
    if (typeof v !== 'string') return undefined;
    const s = v.trim();
    return s || undefined;
  };
  const meta: LibrarySourceMeta = {
    cover: strOpt(metaRaw.cover),
    desc: strOpt(metaRaw.desc),
    typeName: strOpt(metaRaw.typeName),
    area: strOpt(metaRaw.area),
    director: strOpt(metaRaw.director),
    actor: strOpt(metaRaw.actor),
    remarks: strOpt(metaRaw.remarks),
    sourceName: strOpt(metaRaw.sourceName),
  };
  return {
    kind,
    title,
    year: strOpt(r.year),
    season,
    episodes,
    meta,
  };
}

export async function createLibraryBatch(body: unknown): Promise<LibraryTask[]> {
  if (!isLibraryEnabled()) throw new Error('服务器未启用媒体库入库（缺少 LIBRARY_ROOT 配置）');
  await ensureLibraryLoaded();
  const cfg = getLibraryConfig();
  const req = parseCreateBatchRequest(body);
  await assertDiskWatermark(cfg);

  const state = getState();
  const now = Date.now();
  // 升序遍历创建：先创建的任务在数组中更靠尾部（更旧），pump 先取到 → 执行顺序为第 1 集→第 N 集
  const created: LibraryTask[] = [];
  for (const ep of req.episodes) {
    const task = appendTask(
      state,
      {
        kind: req.kind,
        title: req.title,
        year: req.year,
        season: req.season,
        episode: ep.episode,
        episodeTitle: ep.episodeTitle,
        url: ep.url,
        meta: req.meta,
      },
      now
    );
    created.push(task);
  }
  await persistTasks();
  schedulePump();
  return created;
}

export async function listLibraryTasks(): Promise<LibraryTask[]> {
  await ensureLibraryLoaded();
  return getState().tasks;
}

export async function getLibraryTask(id: string): Promise<LibraryTask | undefined> {
  await ensureLibraryLoaded();
  return getState().tasks.find((t) => t.id === id);
}

/** 取消任务：运行中则 abort，等待中直接取消 */
export async function cancelLibraryTask(id: string): Promise<LibraryTask | undefined> {
  await ensureLibraryLoaded();
  const state = getState();
  const task = state.tasks.find((t) => t.id === id);
  if (!task) return undefined;
  if (task.status === 'waiting' || task.status === 'downloading' || task.status === 'processing') {
    const ctrl = state.running.get(id);
    if (ctrl) ctrl.abort();
    if (task.status === 'waiting') {
      task.status = 'failed';
      task.error = '已取消';
      task.finishedAt = Date.now();
      task.updatedAt = Date.now();
      await persistTasks();
    }
    // 运行中的任务由 runTask 的 abort 处理逻辑落状态
  }
  return task;
}

/** 重试任务：仅终态（failed/completed）可重试，回到等待队列 */
export async function retryLibraryTask(id: string): Promise<LibraryTask | undefined> {
  await ensureLibraryLoaded();
  const task = getState().tasks.find((t) => t.id === id);
  if (!task) return undefined;
  if (task.status !== 'failed' && task.status !== 'completed') return task;
  task.status = 'waiting';
  task.progress = 0;
  task.segmentsDone = 0;
  task.segmentsTotal = 0;
  task.error = undefined;
  task.outputPath = undefined;
  task.jellyfinNotified = undefined;
  task.jellyfinError = undefined;
  task.startedAt = undefined;
  task.finishedAt = undefined;
  task.updatedAt = Date.now();
  await persistTasks();
  schedulePump();
  return task;
}

/** 删除任务记录（运行中的任务先取消） */
export async function removeLibraryTask(id: string): Promise<boolean> {
  await ensureLibraryLoaded();
  const state = getState();
  const idx = state.tasks.findIndex((t) => t.id === id);
  if (idx < 0) return false;
  const task = state.tasks[idx];
  if (task.status === 'downloading' || task.status === 'processing') {
    state.running.get(id)?.abort();
  }
  state.tasks.splice(idx, 1);
  await persistTasks();
  return true;
}

/** 触发队列调度（不阻塞调用方） */
export function schedulePump(): void {
  void pump();
}

async function pump(): Promise<void> {
  const state = getState();
  if (state.pumping) return;
  state.pumping = true;
  try {
    for (;;) {
      if (!isLibraryEnabled()) return;
      const cfg = getLibraryConfig();
      const waiting = state.tasks.filter((t) => t.status === 'waiting');
      if (!waiting.length) return;
      if (state.running.size >= cfg.concurrency) return;
      const next = waiting[waiting.length - 1]; // 最旧优先（unshift 新任务在前）
      // 占位：先标记为 downloading 防止并发重复调度
      next.status = 'downloading';
      next.startedAt = Date.now();
      next.updatedAt = Date.now();
      next.error = undefined;
      next.progress = 0;
      const ctrl = new AbortController();
      state.running.set(next.id, ctrl);
      await persistTasks();
      void runTask(next, ctrl, cfg).catch((err) => {
        console.warn('[LibreTV] 入库任务异常：', err instanceof Error ? err.message : err);
      });
    }
  } finally {
    state.pumping = false;
  }
}

/** 进度更新节流：同一任务最多每 700ms 写一次盘 */
function touchProgress(task: LibraryTask): void {
  const state = getState();
  task.updatedAt = Date.now();
  if (Date.now() - state.lastPersistAt > 700) {
    state.lastPersistAt = Date.now();
    void persistTasks();
  }
}

async function downloadPoster(root: string, dirAbs: string, coverUrl: string | undefined, signal?: AbortSignal): Promise<void> {
  if (!coverUrl || !/^https?:\/\//i.test(coverUrl)) return;
  try {
    const timeout = AbortSignal.timeout(20_000);
    const merged = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const { res } = await fetchWithSafeRedirects(coverUrl, { signal: merged }, {});
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return;
    }
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct && !ct.startsWith('image/')) {
      await res.body?.cancel().catch(() => {});
      return;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1024 || buf.length > 10 * 1024 * 1024) return;
    const ext = ct.includes('png') ? 'poster.png' : 'poster.jpg';
    const dest = path.join(dirAbs, ext);
    const tmp = path.join(dirAbs, `.${ext}.tmp`);
    await fsp.writeFile(tmp, buf);
    await fsp.rename(tmp, dest);
    void root;
  } catch {
    // 海报只是锦上添花，失败不影响入库
  }
}

async function writeTextAtomic(fileAbs: string, content: string): Promise<void> {
  const tmp = `${fileAbs}.tmp`;
  await fsp.writeFile(tmp, content, 'utf8');
  await fsp.rename(tmp, fileAbs);
}

/** 把 LibreTV 侧相对路径翻译成 Jellyfin 容器内路径（供通知使用） */
function toJellyfinPath(cfg: LibraryConfig, relPath: string): string {
  const jfRoot = (cfg.jellyfinRoot || cfg.root).replace(/\/+$/, '');
  return `${jfRoot}/${relPath.replace(/^\/+/, '')}`;
}

async function runTask(task: LibraryTask, ctrl: AbortController, cfg: LibraryConfig): Promise<void> {
  const state = getState();
  const taskId = task.id;
  const tmpDirAbs = path.join(cfg.tmpDir, taskId);
  const tmpVideoAbs = path.join(tmpDirAbs, 'video.mp4');
  const timer = setTimeout(() => ctrl.abort(new Error('任务超时')), cfg.taskTimeoutMs);

  const fail = async (message: string): Promise<void> => {
    task.status = 'failed';
    task.error = message;
    // 失败任务的进度归零：下载接近尾声（如 1834/1838 片 → 100%）时失败，
    // 若保留 100% 会让界面显示「失败 · 100%」自相矛盾。segmentsDone/Total
    // 保留供排查，但进度条与百分比都以 progress 为准，不再显示。
    task.progress = 0;
    task.finishedAt = Date.now();
    task.updatedAt = Date.now();
    await fsp.rm(tmpDirAbs, { recursive: true, force: true }).catch(() => {});
    await persistTasks();
  };

  try {
    // 出队到实际开始之间可能已被取消：先查一次，避免为一个已取消的任务启动下载
    if (ctrl.signal.aborted) {
      await fail('已取消');
      return;
    }
    await fsp.mkdir(tmpDirAbs, { recursive: true });

    const lastReportAt = { t: 0 };
    const onProgress = (p: ServerDownloadProgress) => {
      task.segmentsDone = p.current;
      task.segmentsTotal = p.total;
      task.progress = p.percentage;
      if (p.status === 'processing') task.status = 'processing';
      const now = Date.now();
      if (now - lastReportAt.t >= 700 || p.status === 'processing') {
        lastReportAt.t = now;
        touchProgress(task);
      }
    };

    let result: { durationSeconds: number; kind: 'hls' | 'direct' };
    try {
      result = await downloadToFile({
        url: task.url,
        outputFile: tmpVideoAbs,
        signal: ctrl.signal,
        segmentTimeoutMs: cfg.segmentTimeoutMs,
        onProgress,
      });
    } catch (err) {
      if (ctrl.signal.aborted) {
        const reason = ctrl.signal.reason;
        const msg = reason instanceof Error ? reason.message : '任务已取消';
        await fail(msg === 'This operation was aborted' ? '已取消' : msg);
        return;
      }
      await fail(err instanceof Error ? err.message : String(err));
      return;
    }

    // —— 目标路径 ——
    const namingInput = {
      kind: task.kind,
      title: task.title,
      year: task.year,
      season: task.season,
      episode: task.episode,
      episodeTitle: task.episodeTitle,
    };
    const paths = buildLibraryPaths(namingInput);
    const finalVideoAbs = resolveInsideRoot(cfg.root, paths.relVideoFile);
    const finalDirAbs = path.resolve(finalVideoAbs, '..');
    const showDirAbs = paths.episodic ? path.resolve(finalDirAbs, '..') : finalDirAbs;

    await fsp.mkdir(finalDirAbs, { recursive: true });

    // 1) 视频文件原子改名（临时目录与最终路径同卷）
    await fsp.rename(path.resolve(tmpVideoAbs), finalVideoAbs);

    // 2) NFO 与海报
    const meta = task.meta || {};
    if (task.kind === 'movie') {
      await writeTextAtomic(path.join(finalDirAbs, 'movie.nfo'), buildMovieNfo({ title: task.title, year: task.year, meta }));
    } else {
      const showNfoAbs = path.join(showDirAbs, 'tvshow.nfo');
      // 每次覆盖：后入的一集可能带来更完整的元数据（封面/简介）
      await writeTextAtomic(showNfoAbs, buildTvShowNfo({ showName: paths.showName, year: task.year, meta }));
      await writeTextAtomic(
        path.join(finalDirAbs, `${paths.videoBaseName}.nfo`),
        buildEpisodeNfo({
          naming: namingInput,
          meta,
          episode: paths.episode || task.episode,
        })
      );
    }
    // 海报放剧名目录（剧集/综艺）或影片目录（电影）
    await downloadPoster(cfg.root, showDirAbs, meta.cover, ctrl.signal);

    task.outputPath = paths.relVideoFile;
    task.status = 'completed';
    task.progress = 100;
    task.finishedAt = Date.now();
    task.updatedAt = Date.now();
    task.durationSeconds = Math.round(result.durationSeconds || 0) || undefined;
    await persistTasks();

    // 3) 通知 Jellyfin（失败不改变入库成功状态，仅记录错误供界面提示）
    if (cfg.jellyfin.url && cfg.jellyfin.apiKey) {
      // 以新增视频文件本身为更新点：剧集类 Jellyfin 会向上归并到季/剧，海报与 NFO 在目录内随之发现
      const n = await notifyJellyfinUpdate(cfg, [
        { path: toJellyfinPath(cfg, paths.relVideoFile), updateType: 'Created' },
      ]);
      task.jellyfinNotified = n.ok;
      task.jellyfinError = n.ok ? undefined : n.error;
      await persistTasks();
    }
  } catch (err) {
    if (ctrl.signal.aborted) {
      await fail('已取消');
      return;
    }
    await fail(err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
    await fsp.rm(tmpDirAbs, { recursive: true, force: true }).catch(() => {});
    state.running.delete(taskId);
    schedulePump();
  }
}

/** 状态接口数据：配置、磁盘水位、队列统计、Jellyfin 连通性 */
export async function getLibraryStatus(opts?: { checkJellyfin?: boolean }): Promise<import('./library-types').LibraryStatusResponse> {
  const cfg = getLibraryConfig();
  const enabled = isLibraryEnabled();
  await ensureLibraryLoaded();
  const disk = enabled ? await getDiskFree() : null;
  const minBytes = cfg.minFreeGb * 1024 ** 3;
  const jellyfinConfigured = Boolean(cfg.jellyfin.url && cfg.jellyfin.apiKey);
  const tasks = getState().tasks;
  let jellyfinOk: boolean | undefined;
  let jellyfinError: string | undefined;
  if (enabled && jellyfinConfigured && opts?.checkJellyfin) {
    const r = await testJellyfinConnection(cfg);
    jellyfinOk = r.ok;
    jellyfinError = r.error;
  }
  return {
    configured: enabled && Boolean(cfg.root),
    enabled,
    root: cfg.root,
    dataDir: cfg.dataDir,
    disk: {
      totalBytes: disk?.totalBytes ?? 0,
      freeBytes: disk?.freeBytes ?? 0,
      minFreeGb: cfg.minFreeGb,
      ok: disk ? disk.freeBytes >= minBytes : true,
    },
    concurrency: cfg.concurrency,
    tasks: tasks.length,
    jellyfin: {
      configured: jellyfinConfigured,
      url: cfg.jellyfin.url,
      ok: jellyfinOk,
      error: jellyfinError,
    },
  };
}
