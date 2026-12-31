/**
 * 媒体库「按片名补海报」：给媒体库里没有本地亲封面的条目补图。
 *
 * 背景：入库任务（movie/tv/variety）会在完成时自动写 poster.jpg；
 * 手动拷进媒体库目录（或早期入库、当时采集站没给封面）的条目没有本地封面，
 * 媒体库页只能显示占位图。这里扫描媒体库索引，对缺封面的条目：
 *   1) 用片名（+年份/类型）到部署者配置的点播源 / 豆瓣 suggest 搜封面地址；
 *   2) 下载写入条目目录（poster.jpg / poster.png；合集目录里的多部电影写 <视频基名>-poster.jpg）；
 *   3) 完成后失效目录索引缓存，媒体库页立即可见。
 *
 * 状态与「重建播放索引」（library-reindex.ts）同模式：单实例、可查询、可取消、
 * 后台串行执行并记录进度与逐条结果。
 */

import fsp from 'node:fs/promises';
import { getLibraryConfig, isAutoPosterFillEnabled, isLibraryEnabled, resolveInsideRoot } from './library-config';
import { getLibraryIndexWithPosters, invalidateLibraryIndex } from './library-index';
import { buildLibraryBrowse } from './library-browse';
import { readNfoFile } from './library-nfo-read';
import { isLibraryPosterFileName, isVideoStemPosterFileName, resolveLibraryShowRoot } from './library-file';
import {
  downloadPosterImageDetailed,
  posterQueryVariants,
  resolvePosterSources,
  searchPosterCover,
  type PosterQuery,
} from './library-poster-source';
import type { LibraryBrowseItem } from './library-types';
import type { SourceConfig } from './types';

export interface LibraryPosterFillState {
  running: boolean;
  /** 扫描到的待补条目总数（缺本地封面的条目数） */
  total: number;
  /** 已处理（含跳过/失败） */
  done: number;
  /** 实际写入海报的条目数 */
  fixed: number;
  /** 因已有本地封面而跳过 */
  skipped: number;
  /** 处理失败（搜索无结果/下载失败/写盘失败） */
  failed: number;
  /** 当前正在处理的条目片名 */
  current: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  /** 未能补齐的条目（附原因） */
  errors: Array<{ path: string; message: string }>;
  /** 本次是否由后台自动巡检触发 */
  trigger?: 'manual' | 'auto';
  /** 自动巡检开关当前是否开启（缺省开启；可在入库面板关闭） */
  autoEnabled?: boolean;
  /** 已尝试但搜不到/下载失败的条目（相对目录或路径）→ 上次尝试时间（毫秒） */
  retryAt?: Record<string, number>;
  /** 下一次后台自动巡检的预定时间（毫秒）；未启用调度或无待补项时缺省 */
  nextCheckAt?: number | null;
}

export interface LibraryPosterFillItem {
  /** 目标目录（相对 LIBRARY_ROOT）：影片目录 / 剧名目录 / movies */
  dir: string;
  /** 需要写「视频同名封面」时的视频基名（合集目录 / movies 根目录散文件） */
  stem?: string;
  query: PosterQuery;
}

const GLOBAL_KEY = '__libretv_library_poster_fill__';
/**
 * 源熔断：连续失败达到阈值后冷却一段时间再重试。
 * 不能「一次任务永久拉黑」——点播源会间歇性超时（实测 360/魔都 偶发 8s 超时），
 * 拉黑一次就等于后面本来能命中的条目全部白白记成「未找到」。
 * 冷却时长可用 LIBRARY_POSTER_SOURCE_COOLDOWN_MS 覆盖（测试用）。
 */
const SOURCE_FAILURE_LIMIT = 3;
const DEFAULT_SOURCE_COOLDOWN_MS = 60_000;

function sourceCooldownMs(): number {
  const raw = Number(process.env.LIBRARY_POSTER_SOURCE_COOLDOWN_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_SOURCE_COOLDOWN_MS;
}

interface PosterFillHolder {
  state: LibraryPosterFillState;
  controller: AbortController | null;
  task: Promise<void> | null;
  /** 自动巡检：上次搜不到/下载失败的条目 → 上次尝试时间（冷却期内不再重试，避免反复打上游） */
  failedAt: Map<string, number>;
  /** 自动巡检定时器与启动补检定时器（globalThis 单例，unref 不拖住进程退出） */
  timer: ReturnType<typeof setInterval> | null;
  catchUp: ReturnType<typeof setTimeout> | null;
  /** 下次巡检时间（状态展示用） */
  nextCheckAt: number | null;
}

function emptyState(): LibraryPosterFillState {
  return {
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
}

function getHolder(): PosterFillHolder {
  const g = globalThis as unknown as Record<string, PosterFillHolder | undefined>;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = {
      state: emptyState(),
      controller: null,
      task: null,
      failedAt: new Map(),
      timer: null,
      catchUp: null,
      nextCheckAt: null,
    };
  }
  return g[GLOBAL_KEY]!;
}

/** 当前补海报进度（不启动新任务） */
export function getLibraryPosterFillStatus(): LibraryPosterFillState {
  const holder = getHolder();
  const s = holder.state;
  const retryAt: Record<string, number> = {};
  for (const [k, v] of holder.failedAt) retryAt[k] = v;
  return {
    ...s,
    errors: [...s.errors],
    trigger: s.trigger,
    autoEnabled: isAutoPosterFillEnabled(),
    retryAt,
    nextCheckAt: isAutoPosterFillEnabled() ? holder.nextCheckAt : null,
  };
}

/** 启动按片名补海报（幂等）：已在运行时直接返回当前状态；trigger 区分手动/自动巡检 */
export function startLibraryPosterFill(opts?: {
  force?: boolean;
  trigger?: 'manual' | 'auto';
  /** 自动巡检时冷却期内不重复尝试的条目（相对目录或路径） */
  skipPaths?: Set<string>;
}): LibraryPosterFillState {
  const holder = getHolder();
  if (holder.state.running) return getLibraryPosterFillStatus();
  if (!isLibraryEnabled()) throw new Error('服务器未启用媒体库入库（缺少 LIBRARY_ROOT 配置）');
  const state = emptyState();
  state.running = true;
  state.startedAt = Date.now();
  state.trigger = opts?.trigger ?? 'manual';
  holder.state = state;
  holder.controller = new AbortController();
  holder.task = runPosterFill(holder, opts?.force === true, opts?.skipPaths).finally(() => {
    holder.state.running = false;
    holder.state.finishedAt = Date.now();
    holder.state.current = null;
    holder.controller = null;
    holder.task = null;
    // 补完海报目录索引立刻失效：媒体库页 15s 内就能看到封面
    invalidateLibraryIndex();
  });
  return getLibraryPosterFillStatus();
}

/** 取消正在进行的补海报（当前条目处理完即停） */
export function cancelLibraryPosterFill(): LibraryPosterFillState {
  const holder = getHolder();
  holder.controller?.abort(new Error('已取消'));
  return getLibraryPosterFillStatus();
}

/* ============================================================================
 * 自动补全封面巡检（后台定时）：
 *   进程启动后延迟补检一次，之后每小时巡检：扫出缺本地封面的条目 → 自动走补海报流程
 *   → 成功条目立刻在媒体库页可见；搜不到/下载失败的条目进入冷却（缺省 12 小时），
 *   冷却期内不再重复打上游，等下次巡检再试。
 *   开关：LIBRARY_AUTO_POSTER=0 强制关闭；运行时设置 autoPosterFill 可在入库面板开关（优先于环境变量）。
 * ========================================================================== */

/** 巡检周期：缺省 1 小时（LIBRARY_AUTO_POSTER_INTERVAL_MS 覆盖，测试用） */
const DEFAULT_AUTO_INTERVAL_MS = 60 * 60 * 1000;
/** 部署启动后补检延迟：给任务恢复/首页让路 */
const DEFAULT_AUTO_STARTUP_DELAY_MS = 20_000;
/** 失败条目冷却时长：缺省 12 小时（LIBRARY_POSTER_RETRY_COOLDOWN_MS 覆盖，测试用） */
const DEFAULT_FAILED_COOLDOWN_MS = 12 * 60 * 60 * 1000;
const AUTO_TIMER_KEY = '__libretv_library_auto_poster_timer__';
const AUTO_CATCHUP_KEY = '__libretv_library_auto_poster_catchup__';

function autoIntervalMs(): number {
  const raw = Number(process.env.LIBRARY_AUTO_POSTER_INTERVAL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_AUTO_INTERVAL_MS;
}

function autoStartupDelayMs(): number {
  const raw = Number(process.env.LIBRARY_AUTO_POSTER_STARTUP_DELAY_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_AUTO_STARTUP_DELAY_MS;
}

function failedCooldownMs(): number {
  const raw = Number(process.env.LIBRARY_POSTER_RETRY_COOLDOWN_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_FAILED_COOLDOWN_MS;
}

/**
 * 自动巡检一次（幂等）：正在补海报时直接跳过；
 * 只挑「缺本地封面的条目」且不在失败冷却期的目标自动补。
 * 返回是否启动了补海报任务。
 */
export async function runAutoPosterFillCheck(): Promise<boolean> {
  if (!isLibraryEnabled()) return false;
  if (!isAutoPosterFillEnabled()) return false;
  const holder = getHolder();
  if (holder.state.running) return false;
  const cooldown = failedCooldownMs();
  const now = Date.now();
  const skip = new Set<string>();
  for (const [k, ts] of holder.failedAt) {
    if (now - ts < cooldown) skip.add(k);
    else holder.failedAt.delete(k);
  }
  startLibraryPosterFill({ force: false, trigger: 'auto', skipPaths: skip });
  return holder.state.running;
}

/** 开关重新打开 / 设置变化时：安排一次近期的启动补检（延迟 1s） */
export function scheduleAutoPosterFillQuickCheck(delayMs = 1000): void {
  if (!isLibraryEnabled() || !isAutoPosterFillEnabled()) return;
  const g = globalThis as unknown as Record<string, unknown>;
  const old = g[AUTO_CATCHUP_KEY] as ReturnType<typeof setTimeout> | undefined;
  if (old) clearTimeout(old);
  const t = setTimeout(() => {
    delete g[AUTO_CATCHUP_KEY];
    void runAutoPosterFillCheck().catch((err) => {
      console.warn('[LibreTV] 自动补海报巡检异常：', err instanceof Error ? err.message : err);
    });
  }, Math.max(0, delayMs));
  (t as unknown as { unref?: () => void }).unref?.();
  g[AUTO_CATCHUP_KEY] = t;
}

/**
 * 启动自动补海报巡检（幂等：globalThis 单例定时器 + 启动补检；unref 不拖住进程退出）。
 * 由 ensureLibraryLoaded 调用；进程内只创建一次。
 */
export function ensureAutoPosterFillScheduler(): void {
  if (!isLibraryEnabled()) return;
  const g = globalThis as unknown as Record<string, unknown>;
  const holder = getHolder();
  if (!g[AUTO_TIMER_KEY]) {
    const interval = autoIntervalMs();
    const timer = setInterval(() => {
      holder.nextCheckAt = Date.now() + interval;
      void runAutoPosterFillCheck().catch((err) => {
        console.warn('[LibreTV] 自动补海报巡检异常：', err instanceof Error ? err.message : err);
      });
    }, interval);
    (timer as unknown as { unref?: () => void }).unref?.();
    g[AUTO_TIMER_KEY] = timer;
    holder.timer = timer;
    holder.nextCheckAt = Date.now() + interval;
  }
  if (!g[AUTO_CATCHUP_KEY]) {
    const delay = autoStartupDelayMs();
    const catchUp = setTimeout(() => {
      delete g[AUTO_CATCHUP_KEY];
      void runAutoPosterFillCheck().catch((err) => {
        console.warn('[LibreTV] 自动补海报启动补检异常：', err instanceof Error ? err.message : err);
      });
    }, delay);
    (catchUp as unknown as { unref?: () => void }).unref?.();
    g[AUTO_CATCHUP_KEY] = catchUp;
    holder.catchUp = catchUp;
  }
}

/** 测试用：清掉自动巡检定时器（避免影响其它用例） */
export function stopAutoPosterFillScheduler(): void {
  const g = globalThis as unknown as Record<string, unknown>;
  const timer = g[AUTO_TIMER_KEY] as ReturnType<typeof setInterval> | undefined;
  if (timer) clearInterval(timer);
  delete g[AUTO_TIMER_KEY];
  const catchUp = g[AUTO_CATCHUP_KEY] as ReturnType<typeof setTimeout> | undefined;
  if (catchUp) clearTimeout(catchUp);
  delete g[AUTO_CATCHUP_KEY];
  const holder = g[GLOBAL_KEY] as PosterFillHolder | undefined;
  if (holder) {
    holder.timer = null;
    holder.catchUp = null;
    holder.nextCheckAt = null;
  }
}

/**
 * 从媒体库浏览条目算出「缺本地封面」的补图目标列表（纯逻辑，便于单测）。
 *
 * 规则与 buildLibraryBrowse 的命名一致：
 *   - 剧集/综艺：海报放剧名目录：`<kind>/<剧名目录>/poster.jpg`（已有本地封面/任务外链封面则跳过）；
 *   - 电影：优先放影片自己的目录：`movies/<影片目录>/poster.jpg`；
 *     合集目录（同目录下多部电影共享一个目录）里每个视频写自己的 `<视频基名>-poster.jpg`，
 *     直接放在 movies 根目录的散文件同理（`movies/<视频基名>-poster.jpg`）。
 */
export function planPosterTargets(items: LibraryBrowseItem[], force = false): LibraryPosterFillItem[] {
  const targets: LibraryPosterFillItem[] = [];
  // 合集目录：directory path → 该目录下电影条目数（>1 时写视频同名封面，避免互相覆盖）
  const dirMovieCount = new Map<string, number>();
  for (const it of items) {
    if (it.kind !== 'movie' || !it.episodes[0]) continue;
    const p = it.episodes[0].outputPath;
    const dir = p.slice(0, p.lastIndexOf('/'));
    dirMovieCount.set(dir, (dirMovieCount.get(dir) || 0) + 1);
  }
  // 同一目标（同一目录 + 同一 stem）只补一次：同名重复条目（同一部多版本/多路径）不重复下载
  const seen = new Set<string>();
  const pushTarget = (t: LibraryPosterFillItem): void => {
    const key = `${t.dir}|${t.stem || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push(t);
  };
  for (const it of items) {
    // 已有本地封面（/api/library/poster?...）→ 跳过；外链封面不算本地封面（不落盘）
    const hasLocalPosterUrl = (it.posterUrl || '').startsWith('/api/library/poster?');
    if (hasLocalPosterUrl && !force) continue;
    // 检索片名候选：片名清洗后的备选（「老友记.Friends」→「老友记」），主片名搜不到时再试
    const query: PosterQuery = {
      title: it.title,
      year: it.year,
      kind: it.kind,
      candidates: posterQueryVariants(it.title),
    };
    if (it.kind === 'movie') {
      const ep = it.episodes[0];
      if (!ep) continue;
      const outputPath = ep.outputPath;
      const dir = outputPath.slice(0, outputPath.lastIndexOf('/'));
      const fileName = outputPath.slice(outputPath.lastIndexOf('/') + 1);
      const dirSegs = dir.split('/');
      const isRootFile = dirSegs.length === 1; // movies/<file>.mp4
      const multi = (dirMovieCount.get(dir) || 0) > 1;
      // 目录里还有子目录（如合集目录下的分类子目录）时同样视为共享目录，写视频同名封面
      const stem = fileName.replace(/\.[a-z0-9]+$/i, '');
      if (isRootFile || multi) {
        pushTarget({ dir: isRootFile ? 'movies' : dir, stem, query });
      } else {
        pushTarget({ dir, query });
      }
    } else {
      // 剧集/综艺：海报放「剧根目录」（普通剧 tv/<剧名>，合集目录下的子剧 tv/<合集>/<剧名>）
      const ep = it.episodes[0];
      if (!ep) continue;
      const segs = ep.outputPath.split('/');
      if (segs.length < 3) continue;
      const showRoot = resolveLibraryShowRoot(ep.outputPath);
      const dir = showRoot?.rootRel || `${segs[0]}/${segs[1]}`;
      pushTarget({ dir, query });
    }
  }
  return targets;
}

/** 补海报目标在失败冷却表里的键（自动巡检用） */
function targetKey(t: LibraryPosterFillItem): string {
  return `${t.dir}|${t.stem || ''}`;
}

async function runPosterFill(holder: PosterFillHolder, force: boolean, skipPaths?: Set<string>): Promise<void> {
  const state = holder.state;
  const cfg = getLibraryConfig();
  const signal = holder.controller?.signal;
  try {
    const [tasks, snapshot] = await Promise.all([
      import('./library-service').then((m) => m.listLibraryTasks()),
      getLibraryIndexWithPosters({ force: true }),
    ]);
    const browse = await buildLibraryBrowse({
      tasks,
      entries: snapshot.entries,
      posters: snapshot.posters,
      resolveAbs: (relPath) => {
        try {
          return resolveInsideRoot(cfg.root, relPath);
        } catch {
          return null;
        }
      },
      readNfo: readNfoFile,
      now: Date.now(),
    });
    const planned = planPosterTargets(browse.items, force);
    // 自动巡检：跳过冷却期内已失败过的目标（等冷却结束再试，避免反复打上游）
    const targets = skipPaths && skipPaths.size > 0 ? planned.filter((t) => !skipPaths.has(targetKey(t))) : planned;
    state.total = targets.length;
    console.info(`[LibreTV] 开始按片名补海报：共 ${targets.length} 个缺封面条目${state.trigger === 'auto' ? '（自动巡检）' : ''}`);

    const sources: SourceConfig[] = resolvePosterSources();
    // 源健康度：连续失败达到阈值的源进入冷却，冷却结束自动恢复重试；成功一次清零计数
    const sourceFailures = new Map<string, number>();
    const cooldownUntil = new Map<string, number>();
    const cooldownExcluding = (now: number): Set<string> => {
      const set = new Set<string>();
      for (const [key, until] of cooldownUntil) {
        if (now < until) set.add(key);
        else cooldownUntil.delete(key);
      }
      return set;
    };

    for (const target of targets) {
      if (signal?.aborted) break;
      state.current = target.query.title || target.dir;
      const resolvedDir = target.dir;
      let absDir: string;
      try {
        absDir = resolveInsideRoot(cfg.root, resolvedDir);
      } catch {
        state.failed += 1;
        state.done += 1;
        state.errors.push({ path: resolvedDir, message: '目录路径非法' });
        continue;
      }
      try {
        // 已有本地海报文件（force 重跑时也检查）→ 跳过，避免重复下载
        if (!force && (await findExistingPoster(absDir, target.stem))) {
          state.skipped += 1;
          state.done += 1;
          continue;
        }
        const { coverUrl, failedSourceKeys } = await searchPosterCover(target.query, sources, {
          signal,
          skipSourceKeys: cooldownExcluding(Date.now()),
          fallbackTitles: target.query.candidates,
        });
        for (const key of failedSourceKeys) {
          const n = (sourceFailures.get(key) || 0) + 1;
          sourceFailures.set(key, n);
          if (n >= SOURCE_FAILURE_LIMIT) {
            const cooldown = sourceCooldownMs();
            cooldownUntil.set(key, Date.now() + cooldown);
            sourceFailures.delete(key);
            const name = sources.find((s) => s.key === key)?.name || key;
            console.warn(
              `[LibreTV] 补海报：点播源「${name}」连续失败 ${SOURCE_FAILURE_LIMIT} 次，冷却 ${Math.round(cooldown / 1000)} 秒后重试`
            );
          }
        }
        // 本次成功响应的源（未出现在 failedSourceKeys 里的）清零失败计数
        for (const s of sources) {
          if (!failedSourceKeys.includes(s.key)) sourceFailures.delete(s.key);
        }
        if (signal?.aborted) break;
        if (!coverUrl) {
          state.failed += 1;
          state.done += 1;
          state.errors.push({ path: resolvedDir, message: '未找到匹配的封面' });
          holder.failedAt.set(targetKey(target), Date.now());
          console.warn(`[LibreTV] 补海报未找到封面：${resolvedDir}`);
          continue;
        }
        await fsp.mkdir(absDir, { recursive: true });
        // 目标文件名：普通目录写 poster.jpg/png；共享目录（合集/根目录散文件）写 <视频基名>-poster.<ext>
        const destName = target.stem ? `${target.stem}-poster.jpg` : undefined;
        const saved = await downloadPosterImageDetailed(coverUrl, absDir, { signal, timeoutMs: 20000, fileName: destName });
        if (!saved.fileName) {
          const reason = saved.error || '封面下载失败';
          state.failed += 1;
          state.done += 1;
          state.errors.push({ path: resolvedDir, message: reason });
          holder.failedAt.set(targetKey(target), Date.now());
          console.warn(`[LibreTV] 补海报失败：${resolvedDir}：${reason}（${coverUrl}）`);
          continue;
        }
        state.fixed += 1;
        state.done += 1;
        // 补成功：清掉该目标的失败冷却记录（状态展示与下次巡检都不再算它）
        holder.failedAt.delete(targetKey(target));
        console.info(`[LibreTV] 补海报成功：${resolvedDir}（${coverUrl}）`);
      } catch (err) {
        if (signal?.aborted) break;
        const message = err instanceof Error ? err.message : String(err);
        state.failed += 1;
        state.done += 1;
        state.errors.push({ path: resolvedDir, message });
        console.warn(`[LibreTV] 补海报失败：${resolvedDir}：${message}`);
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    state.errors.push({ path: '', message });
    console.warn(`[LibreTV] 补海报异常：${message}`);
  } finally {
    console.info(
      `[LibreTV] 补海报结束：成功 ${state.fixed}，跳过 ${state.skipped}，失败 ${state.failed}` +
        (holder.controller?.signal.aborted ? '（已取消）' : '')
    );
  }
}

/**
 * 目录里是否已有本地封面文件：
 *   - 非同名封面目标（普通影片目录 / 剧名目录）：有任意目录级 poster/folder 即算已有；
 *   - 同名封面目标（合集目录 / movies 根目录散文件）：必须有该视频自己的 `<stem>-poster.*`，
 *     不能因为同目录里别的影片有同名封面就跳过。
 */
export async function findExistingPoster(dirAbs: string, stem?: string): Promise<boolean> {
  try {
    const items = await fsp.readdir(dirAbs);
    for (const name of items) {
      if (stem) {
        if (isVideoStemPosterFileName(name, stem)) return true;
        continue;
      }
      if (isLibraryPosterFileName(name)) return true;
    }
  } catch {
    /* 目录不存在：按无封面处理 */
  }
  return false;
}
