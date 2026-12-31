import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  getDiskFree,
  getLibraryConfig,
  isAutoPosterFillEnabled,
  isLibraryEnabled,
  loadLibrarySettings,
  resolveInsideRoot,
  setAutoPosterFill,
  setRuntimeConcurrency,
} from './library-config';
import { buildLibraryPaths, sanitizeName } from './library-naming';
import { buildEpisodeNfo, buildMovieNfo, buildTvShowNfo } from './library-nfo';
import { downloadToFile, type ServerDownloadProgress } from './library-downloader';
import { notifyJellyfinUpdate, testJellyfinConnection } from './jellyfin';
import { fetchWithSafeRedirects } from './fetch-utils';
import { ensureSubscriptionScheduler } from './library-subscriptions';
import { invalidateLibraryIndex } from './library-index';
// 20261231 方案 C：状态接口暴露按需转码运行情况
import { getTranscodeStatus } from './library-transcode-service';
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
 * 进程重启后：waiting 继续排队，downloading/processing 视为被中断 → 重置为 waiting 继续
 * （下载器支持**分片级断点续传**：已解密分片缓存在 `<tmpDir>/<taskId>/video.mp4.segs/`，
 * 重跑跳过已完成分片；因此任务目录在失败/中断时保留，只在成功或删除任务时清理）。
 * 并发默认 1（8GB 内存的 NAS 上避免互相抢内存/带宽）。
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
  /** 等待自动重试的唤醒定时器（等待队列全部在退避窗口内时，到点再 pump） */
  retryTimer: ReturnType<typeof setTimeout> | null;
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
      retryTimer: null,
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
  // 运行时设置（并发数）先载入，覆盖 LIBRARY_CONCURRENCY 环境变量
  await loadLibrarySettings(cfg.dataDir);
  state.tasks = await readTasksFile(cfg);
  let changed = false;
  const now = Date.now();
  for (const t of state.tasks) {
    if (t.status === 'downloading' || t.status === 'processing') {
      // 被中断的任务：回到队列等待续传。segmentsDone/Total 保留，进度按已缓存分片恢复
      t.status = 'waiting';
      t.progress =
        t.segmentsTotal > 0 && t.segmentsDone > 0
          ? Math.min(99, Math.round((t.segmentsDone / t.segmentsTotal) * 100))
          : 0;
      t.error = undefined;
      // 重启后不再等退避：直接进入可调度状态
      t.nextRetryAt = undefined;
      t.updatedAt = now;
      changed = true;
    } else if (t.status === 'waiting' && t.nextRetryAt && t.nextRetryAt <= now) {
      // 退避窗口已过（例如停机期间到点）→ 清掉等待时间戳，立即参与调度
      t.nextRetryAt = undefined;
      changed = true;
    }
  }
  if (changed) await persistTasks();
  // 清理临时目录：只保留仍可能续传（未完成/失败待重试）的任务目录，
  // 其余（孤儿目录、已完成/已删除任务的残留）一律删掉。
  const keep = new Set(
    state.tasks
      .filter((t) => t.status !== 'completed')
      .map((t) => t.id)
  );
  const entries = await fsp.readdir(cfg.tmpDir).catch(() => [] as string[]);
  await Promise.all(
    entries
      .filter((name) => !keep.has(name))
      .map((name) => fsp.rm(path.join(cfg.tmpDir, name), { recursive: true, force: true }).catch(() => {}))
  );
  // 过期分段缓存清理：失败任务保留缓存供续传，但长期不重试的旧缓存要回收，
  // 否则会一直占着 /media 空间（按缓存 mtime 判断，任务等待/下载中不动）
  await sweepStaleSegmentCaches(cfg, state.tasks, keep);
  // 启动订阅追更的每小时定时刷新（模块加载即可调用；此处再确保一次）
  void ensureSubscriptionScheduler();
  // 启动「自动补全封面」巡检定时器（动态引入避免与 library-poster-fill 形成静态循环依赖）
  void import('./library-poster-fill')
    .then((m) => m.ensureAutoPosterFillScheduler())
    .catch((err) => {
      console.warn('[LibreTV] 启动自动补海报调度失败：', err instanceof Error ? err.message : err);
    });
  schedulePump();
}

/** 分段缓存最长保留天数（超期且任务非等待/下载中则清掉） */
const STALE_SEGMENT_CACHE_DAYS = 14;

/** 清理超期未动的分段缓存（启动时执行一次） */
async function sweepStaleSegmentCaches(cfg: LibraryConfig, tasks: LibraryTask[], keep: Set<string>): Promise<void> {
  const cutoff = Date.now() - STALE_SEGMENT_CACHE_DAYS * 24 * 60 * 60 * 1000;
  for (const t of tasks) {
    if (!keep.has(t.id)) continue;
    if (t.status === 'waiting' || t.status === 'downloading' || t.status === 'processing') continue;
    const dir = path.join(cfg.tmpDir, t.id);
    try {
      const st = await fsp.stat(dir);
      if (st.mtimeMs >= cutoff) continue;
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      console.info(`[LibreTV] 清理过期入库缓存：${t.title}（${t.id}）`);
    } catch {
      /* 目录不存在或无权限，忽略 */
    }
  }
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

/** 取消任务：运行中则 abort，等待中直接取消（两种情况都清掉分段缓存，避免占用与误续传） */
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
      task.progress = 0;
      // 等待自动重试的任务被取消：清掉退避时间戳与重试计数，避免残留调度
      task.nextRetryAt = undefined;
      task.autoRetries = undefined;
      task.finishedAt = Date.now();
      task.updatedAt = Date.now();
      await dropTaskCache(id);
      await persistTasks();
    }
    // 运行中的任务由 runTask 的 abort 处理逻辑落状态并清理缓存
  }
  return task;
}

/**
 * 失败原因是否适合自动重试。
 *
 * 只有「瞬时性」失败才值得自动重试：上游 5xx/408/429、连接层错误（断连/超时），
 * 这类问题来自上游抖动或网络波动，退避后重试大概率成功（分片缓存还在，可续传）。
 * 明确的「确定性」失败（4xx 源站缺失、加密方式不支持、BYTERANGE/fMP4、
 * 已取消、用户主动取消、任务超时、源站返回非视频/无法识别）重试多少次都一样，直接失败。
 */
export function isRetryableLibraryFailure(message: string | undefined): boolean {
  if (!message) return false;
  // 用户取消 / 任务超时 / 已取消：不是上游问题，绝不自动重试
  if (message === '已取消' || message === '任务已取消' || message === '任务超时') return false;
  // 确定性错误：4xx 源站缺失、加密方式不支持、分片格式不支持、无法识别的内容
  if (
    message.includes('源站缺失') ||
    message.includes('不支持的加密方式') ||
    message.includes('暂不支持入库') ||
    message.includes('无法识别的播放地址') ||
    message.includes('目标路径超出媒体库根目录')
  ) {
    return false;
  }
  // 瞬时性错误：上游 5xx / 408 / 429 / 连接错误 / 超时
  return (
    /HTTP 5\d\d|HTTP 408|HTTP 429/.test(message) ||
    message.includes('上游请求失败') ||
    message.includes('aborted due to timeout') ||
    message.includes('超时') ||
    message.includes('ECONNRESET') ||
    message.includes('ETIMEDOUT') ||
    message.includes('EAI_AGAIN') ||
    message.includes('socket disconnected') ||
    message.includes('network')
  );
}

/** 清掉任务的临时目录（含分段缓存）：成功、删除、取消时调用 */
async function dropTaskCache(taskId: string): Promise<void> {
  const cfg = getLibraryConfig();
  await fsp.rm(path.join(cfg.tmpDir, taskId), { recursive: true, force: true }).catch(() => {});
}

/**
 * 重试任务：仅终态（failed/completed）可重试，回到等待队列。
 * 传入 `opts.switchSource` 时表示「换源重试」：改写播放地址与来源名，
 * 旧源的分段缓存不能复用必须先清掉，进度归零从头下载。
 */
export async function retryLibraryTask(
  id: string,
  opts?: {
    switchSource?: { url: string; sourceName?: string }; //xu 20261229 支持刷新自动换源后重试
    keepTriedSources?: boolean; //xu 20261229 刷新自动重试时保留已尝试来源记录，手动重试则重置
  }
): Promise<LibraryTask | undefined> {
  await ensureLibraryLoaded();
  const task = getState().tasks.find((t) => t.id === id);
  if (!task) return undefined;
  if (task.status !== 'failed' && task.status !== 'completed') return task;
  //xu 20261229 换源：旧源的分段缓存分片来自旧来源，不能拿去续传
  const nextSourceName = opts?.switchSource?.sourceName?.trim();
  if (opts?.switchSource) {
    await dropTaskCache(task.id);
    //xu 20261229 把原来源与新来源都记入已尝试集合，避免下次刷新在几个源之间来回切
    const tried = new Set(task.triedSources ?? []);
    if (task.meta?.sourceName) tried.add(task.meta.sourceName);
    if (nextSourceName) tried.add(nextSourceName);
    task.triedSources = Array.from(tried);
    task.url = opts.switchSource.url;
    if (nextSourceName) {
      task.meta = { ...(task.meta || {}), sourceName: nextSourceName };
    }
    task.segmentsDone = 0;
    task.segmentsTotal = 0;
    task.progress = 0;
  } else if (task.status === 'completed') {
    // 已完成的重新入库（如换源）：旧分段缓存不能复用，先清掉
    await dropTaskCache(task.id);
  }
  //xu 20261229 手动重试（非刷新自动重试）清空已尝试来源与换源搜索冷却，重新允许尝试所有来源
  if (!opts?.keepTriedSources && !opts?.switchSource) {
    task.triedSources = undefined;
    task.fallbackSearchAt = undefined;
  }
  // 分片级续传：保留 segmentsDone/segmentsTotal（进度按已缓存分片恢复）
  task.status = 'waiting';
  task.progress =
    opts?.switchSource
      ? 0 //xu 20261229 换源必须从 0 开始
      : task.segmentsTotal > 0 && task.segmentsDone > 0
        ? Math.min(99, Math.round((task.segmentsDone / task.segmentsTotal) * 100))
        : 0;
  task.error = undefined;
  task.outputPath = undefined;
  task.jellyfinNotified = undefined;
  task.jellyfinError = undefined;
  task.startedAt = undefined;
  task.finishedAt = undefined;
  // 手动重试：清掉自动重试计数与退避时间，重新获得完整的自动重试预算、立即可调度
  task.autoRetries = undefined;
  task.nextRetryAt = undefined;
  task.updatedAt = Date.now();
  await persistTasks();
  schedulePump();
  return task;
}

/** 删除任务记录（运行中的任务先取消；同时清掉该任务的分段缓存） */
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
  await dropTaskCache(id);
  await persistTasks();
  return true;
}

/**
 * 批量移除匹配的任务（媒体库删除条目时调用）：
 * 运行中的任务先 abort 并等待收尾（避免删完文件后任务又把文件写回来），
 * 再统一从队列移除并清理分段缓存。返回移除的任务数。
 */
export async function removeLibraryTasksWhere(predicate: (task: LibraryTask) => boolean): Promise<number> {
  await ensureLibraryLoaded();
  const state = getState();
  const matched = state.tasks.filter(predicate);
  if (!matched.length) return 0;
  const ids = new Set(matched.map((t) => t.id));
  const runningIds: string[] = [];
  for (const t of matched) {
    if (t.status === 'downloading' || t.status === 'processing') {
      const ctrl = state.running.get(t.id);
      if (ctrl) {
        ctrl.abort();
        runningIds.push(t.id);
      }
    }
  }
  // 等运行中的任务退出（runTask finally 会从 running 移除）；超时后仍继续清理记录
  const deadline = Date.now() + 5000;
  while (runningIds.some((id) => state.running.has(id)) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  for (let i = state.tasks.length - 1; i >= 0; i--) {
    if (ids.has(state.tasks[i].id)) state.tasks.splice(i, 1);
  }
  for (const id of ids) await dropTaskCache(id);
  await persistTasks();
  return ids.size;
}

/**
 * 清空「已完成」任务记录（20261228）：
 * 只删任务记录与分段临时缓存，**不动**媒体库里已经入库的 mp4 / NFO / 海报。
 * 媒体库条目由目录扫描继续展示，因此清空后片子在媒体库页照旧可看可播。
 */
export async function clearCompletedLibraryTasks(): Promise<number> {
  await ensureLibraryLoaded(); //xu 20261228 清空前确保任务已从磁盘载入
  const state = getState();
  const matched = state.tasks.filter((t) => t.status === 'completed'); //xu 20261228 只清 completed（下载中/失败/排队保留）
  if (!matched.length) return 0;
  const ids = new Set(matched.map((t) => t.id)); //xu 20261228 先收集 id，避免边遍历边删
  for (let i = state.tasks.length - 1; i >= 0; i--) {
    if (ids.has(state.tasks[i].id)) state.tasks.splice(i, 1); //xu 20261228 倒序移除
  }
  for (const id of ids) await dropTaskCache(id); //xu 20261228 只清 .libretv-tmp 分段缓存，不碰媒体库文件
  await persistTasks(); //xu 20261228 落盘
  return ids.size;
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
      const now = Date.now();
      // 等待队列里剔除仍在自动重试退避窗口内的任务（status 已是 waiting，但还没到重试时间）
      const waiting = state.tasks.filter((t) => t.status === 'waiting' && (!t.nextRetryAt || t.nextRetryAt <= now));
      if (!waiting.length) {
        armRetryTimer(state);
        return;
      }
      if (state.running.size >= cfg.concurrency) return;
      const next = waiting[waiting.length - 1]; // 最旧优先（unshift 新任务在前）
      // 占位：先标记为 downloading 防止并发重复调度
      next.status = 'downloading';
      next.startedAt = now;
      next.updatedAt = now;
      next.error = undefined;
      next.nextRetryAt = undefined;
      // 续传：保留上次已下载进度（真实进度由 onProgress 推进），首次运行保持 0
      next.progress =
        next.segmentsTotal > 0 && next.segmentsDone > 0
          ? Math.min(99, Math.round((next.segmentsDone / next.segmentsTotal) * 100))
          : 0;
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

/**
 * 等待队列里若还有任务在退避窗口内，约定最早到点的那一个时间唤醒一次 pump。
 * 若已有更早的定时器则保留（避免每次 pump 都重置导致永远等不到）。
 */
function armRetryTimer(state: LibraryStoreState): void {
  const now = Date.now();
  const due = state.tasks
    .filter((t) => t.status === 'waiting' && t.nextRetryAt && t.nextRetryAt > now)
    .map((t) => t.nextRetryAt as number);
  if (!due.length) return;
  const soonest = Math.min(...due);
  const delay = Math.max(0, soonest - now);
  if (state.retryTimer) {
    // 已有定时器且不晚于这次要唤醒的时间 → 保留（等到点再统一重扫）
    const existing = (state.retryTimer as unknown as { _dueAt?: number })._dueAt;
    if (typeof existing === 'number' && existing <= soonest) return;
    clearTimeout(state.retryTimer);
  }
  const timer = setTimeout(() => {
    state.retryTimer = null;
    schedulePump();
  }, delay);
  // 不让定时器抱住事件循环（Node 进程退出不被挂住）
  (timer as unknown as { unref?: () => void }).unref?.();
  (timer as unknown as { _dueAt?: number })._dueAt = soonest;
  state.retryTimer = timer;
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
  const segCacheAbs = `${tmpVideoAbs}.segs`;
  const timer = setTimeout(() => ctrl.abort(new Error('任务超时')), cfg.taskTimeoutMs);

  /**
   * 失败收尾。keepCache 区分是否保留分段缓存供续传：
   *   - 普通下载失败/超时 → 保留（重试时跳过已缓存分片）；
   *   - 用户取消（已取消）→ 清理，避免无用缓存占空间。
   * 失败任务的进度归零：下载接近尾声（如 1834/1838 片 → 100%）时失败，
   * 若保留 100% 会让界面显示「失败 · 100%」自相矛盾；segmentsDone/Total 保留。
   */
  // 是否在任务结束时保留临时目录（含分段缓存）：仅「失败且非取消」时为 true
  let retainTmp = false;

  /**
   * 瞬时性失败自动重试：失败后不直接进入 failed 终态，而是退回 waiting 并设置
   * `nextRetryAt` 退避时间（分片缓存保留，到点自动续传）。
   * 返回本次退避毫秒数；不满足条件（关闭自动重试 / 次数用尽 / 确定性失败）返回 null。
   */
  const scheduleAutoRetry = (message: string): number | null => {
    const max = cfg.autoRetryMax;
    const used = task.autoRetries ?? 0;
    if (max <= 0 || used >= max) return null;
    if (!isRetryableLibraryFailure(message)) return null;
    const delays = cfg.autoRetryDelaysMs;
    const delay = delays[Math.min(used, Math.max(0, delays.length - 1))] ?? 0;
    task.autoRetries = used + 1;
    task.status = 'waiting';
    task.error = message;
    task.progress =
      task.segmentsTotal > 0 && task.segmentsDone > 0
        ? Math.min(99, Math.round((task.segmentsDone / task.segmentsTotal) * 100))
        : 0;
    task.nextRetryAt = Date.now() + delay;
    task.finishedAt = undefined;
    task.updatedAt = Date.now();
    return delay;
  };

  const fail = async (message: string, keepCache = true): Promise<void> => {
    // 瞬时性失败且仍有自动重试预算 → 回到等待队列，按退避时间自动重跑（可断点续传）
    if (keepCache) {
      const retryDelay = scheduleAutoRetry(message);
      if (retryDelay !== null) {
        retainTmp = true;
        // 清掉不完整的 .part 视频文件，保留分段缓存
        await fsp.rm(`${tmpVideoAbs}.part.mp4`, { force: true }).catch(() => {});
        await persistTasks();
        console.info(
          `[LibreTV] 入库任务自动重试（第 ${task.autoRetries}/${cfg.autoRetryMax} 次）：` +
            `${task.title}${task.kind !== 'movie' ? ` S${String(task.season).padStart(2, '0')}E${String(task.episode).padStart(2, '0')}` : ''}，` +
            `${Math.round(retryDelay / 1000)}s 后重试（${message}）`
        );
        return;
      }
    }
    // 先清理临时文件，再翻 failed 终态：状态对外可见时磁盘已经清理完（避免测试/界面看到 failed 但残留 .part）
    retainTmp = keepCache;
    if (!keepCache) {
      await fsp.rm(tmpDirAbs, { recursive: true, force: true }).catch(() => {});
    } else {
      // 保留分段缓存，只清掉不完整的 .part 视频文件
      await fsp.rm(`${tmpVideoAbs}.part.mp4`, { force: true }).catch(() => {});
    }
    // 自动重试用尽或确定性失败：进入 failed 终态
    const retriesUsed = task.autoRetries ?? 0;
    task.status = 'failed';
    task.error =
      retriesUsed > 0 && keepCache && cfg.autoRetryMax > 0
        ? `${message}（已自动重试 ${retriesUsed} 次）`
        : message;
    task.progress = 0;
    task.nextRetryAt = undefined;
    task.finishedAt = Date.now();
    task.updatedAt = Date.now();
    await persistTasks();
  };

  try {
    // 出队到实际开始之间可能已被取消：先查一次，避免为一个已取消的任务启动下载
    if (ctrl.signal.aborted) {
      await fail('已取消', false);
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
        segmentCacheDir: segCacheAbs,
        onIndexProgress: (ratio) => {
          // 索引化阶段：下载分片进度已 100%，这里把进度映射到 90~100 让界面不长期停在 100% 却未完成
          task.status = 'processing';
          task.progress = Math.min(99, Math.round(90 + ratio * 9));
          touchProgress(task);
        },
      });
    } catch (err) {
      if (ctrl.signal.aborted) {
        const reason = ctrl.signal.reason;
        const msg = reason instanceof Error ? reason.message : '任务已取消';
        // 用户取消 → 清掉分段缓存；超时（保留缓存，重试可续传）
        if (msg === 'This operation was aborted' || msg === '已取消' || msg === '任务已取消') {
          await fail('已取消', false);
        } else {
          await fail(msg);
        }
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
    // 成功即结束本段自动重试流程：清掉重试计数与退避时间戳
    task.autoRetries = undefined;
    task.nextRetryAt = undefined;
    task.triedSources = undefined; //xu 20261229 成功后清空已尝试来源记录
    task.fallbackSearchAt = undefined; //xu 20261229 成功后清空换源搜索冷却
    task.finishedAt = Date.now();
    task.updatedAt = Date.now();
    task.durationSeconds = Math.round(result.durationSeconds || 0) || undefined;
    await persistTasks();
    // 目录索引有 15s 缓存：入库完成立刻失效，媒体库浏览页/播放页马上能看到新文件
    invalidateLibraryIndex();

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
      await fail('已取消', false);
      return;
    }
    await fail(err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
    // 失败且需续传时保留临时目录（含分段缓存）；成功/取消/其它错误一律清掉
    if (!retainTmp) {
      await fsp.rm(tmpDirAbs, { recursive: true, force: true }).catch(() => {});
    }
    state.running.delete(taskId);
    schedulePump();
  }
}

/** 状态接口数据：配置、磁盘水位、队列统计、Jellyfin 连通性 */
export async function getLibraryStatus(opts?: { checkJellyfin?: boolean }): Promise<import('./library-types').LibraryStatusResponse> {
  const enabled = isLibraryEnabled();
  // 先载入任务与运行时设置（并发数可能被任务界面改过，必须读文件里的值而不是环境变量）
  await ensureLibraryLoaded();
  const cfg = getLibraryConfig();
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
    running: getState().running.size,
    tasks: tasks.length,
    jellyfin: {
      configured: jellyfinConfigured,
      url: cfg.jellyfin.url,
      ok: jellyfinOk,
      error: jellyfinError,
    },
    autoPosterFill: isAutoPosterFillEnabled(),
    // 20261231 方案 C：转码状态（未启用媒体库时不查）
    transcode: enabled ? await getTranscodeStatus() : undefined,
  };
}

/**
 * 修改运行时并发数（任务界面「同时下载」分段按钮）：写盘 + 立即生效。
 *
 * 调大：立刻按新上限补位调度等待中的任务；
 * 调小：正在跑的任务不打断，等它们结束后按新上限继续（pump 每次都会读当前配置）。
 */
export async function updateLibrarySettings(
  body: unknown
): Promise<{ concurrency: number; running: number; autoPosterFill: boolean }> {
  if (!body || typeof body !== 'object') throw new Error('请求体必须是 JSON 对象');
  await ensureLibraryLoaded();
  const r = body as Record<string, unknown>;
  let concurrency = getLibraryConfig().concurrency;
  let concurrencyChanged = false;
  if (r.concurrency !== undefined) {
    const n = typeof r.concurrency === 'number' ? r.concurrency : typeof r.concurrency === 'string' && r.concurrency.trim() !== '' ? Number(r.concurrency) : NaN;
    if (!Number.isFinite(n)) throw new Error('concurrency 必须是 1-10 的数字');
    concurrency = await setRuntimeConcurrency(n);
    concurrencyChanged = true;
    console.info(`[LibreTV] 入库并发数已调整为 ${concurrency}`);
  }
  if (r.autoPosterFill !== undefined) {
    if (typeof r.autoPosterFill !== 'boolean') throw new Error('autoPosterFill 必须是布尔值');
    const next = await setAutoPosterFill(r.autoPosterFill);
    console.info(`[LibreTV] 自动补海报已${next ? '开启' : '关闭'}`);
    if (next) {
      // 重新打开时立刻巡检一次，不用等下一个周期
      void import('./library-poster-fill')
        .then((m) => m.scheduleAutoPosterFillQuickCheck())
        .catch(() => {});
    }
  }
  if (r.concurrency === undefined && r.autoPosterFill === undefined) {
    throw new Error('缺少可修改的设置项（concurrency / autoPosterFill）');
  }
  if (concurrencyChanged) schedulePump();
  const state = getState();
  return { concurrency, running: state.running.size, autoPosterFill: isAutoPosterFillEnabled() };
}
