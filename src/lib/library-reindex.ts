import fsp from 'node:fs/promises';
import { getLibraryConfig, isLibraryEnabled, resolveInsideRoot } from './library-config';
import { getLibraryIndex, invalidateLibraryIndex } from './library-index';
import { indexFragmentedMp4, isFragmentedMp4File } from './mp4-indexer';

/**
 * 存量媒体库文件「重建播放索引」（fMP4 → 标准 MP4）。
 *
 * 背景：2.25.13 及更早版本入库的 HLS 剧集是 mux.js 产出的 fMP4（moof/mdat 分片、
 * 无 stbl 样本索引）。Chrome 打开这类文件要顺序扫描全文件才能起播（964MB 局域网 ~18s、
 * 1400+ Range 请求，外网基本播不出来）。2.25.14 起新入库任务在转封装后会直接索引化；
 * 这里负责把已入库的存量文件原地重写成标准 faststart MP4。
 *
 * 行为：
 *   - 扫描媒体库目录索引里的全部 .mp4（movies/tv/variety），逐个判断是否 fMP4；
 *   - 是 fMP4 → 写入同目录临时文件 `<file>.reindex.mp4`，成功后原子 rename 覆盖原文件，
 *     并保留原 mtime（避免打乱媒体库「最近更新」排序）；
 *   - 非 fMP4（普通 MP4）直接跳过；
 *   - 串行执行、每个文件单独统计；失败记录到 errors，不中断其余文件；
 *   - 单实例：重复触发返回当前进度；完成后失效目录索引缓存。
 */

export interface LibraryReindexState {
  running: boolean;
  /** 扫描到的视频总数 */
  total: number;
  /** 已处理（含跳过/失败） */
  done: number;
  /** 实际重写成功的文件数 */
  fixed: number;
  /** 不是 fMP4、无需处理 */
  skipped: number;
  /** 处理失败的文件数 */
  failed: number;
  /** 当前正在处理的相对路径 */
  current: string | null;
  /** 当前文件索引化进度 0..1 */
  currentRatio: number;
  startedAt: number | null;
  finishedAt: number | null;
  errors: Array<{ path: string; message: string }>;
}

const GLOBAL_KEY = '__libretv_library_reindex__';

interface ReindexHolder {
  state: LibraryReindexState;
  controller: AbortController | null;
  task: Promise<void> | null;
}

function getHolder(): ReindexHolder {
  const g = globalThis as unknown as Record<string, ReindexHolder | undefined>;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = {
      state: emptyState(),
      controller: null,
      task: null,
    };
  }
  return g[GLOBAL_KEY]!;
}

function emptyState(): LibraryReindexState {
  return {
    running: false,
    total: 0,
    done: 0,
    fixed: 0,
    skipped: 0,
    failed: 0,
    current: null,
    currentRatio: 0,
    startedAt: null,
    finishedAt: null,
    errors: [],
  };
}

/** 当前重建索引进度（不启动新任务） */
export function getLibraryReindexStatus(): LibraryReindexState {
  return { ...getHolder().state, errors: [...getHolder().state.errors] };
}

/**
 * 启动存量文件重建（幂等）：已在运行时直接返回当前状态。
 * 返回状态快照；实际处理在后台继续，通过 getLibraryReindexStatus 轮询。
 */
export function startLibraryReindex(): LibraryReindexState {
  const holder = getHolder();
  if (holder.state.running) return getLibraryReindexStatus();
  if (!isLibraryEnabled()) throw new Error('服务器未启用媒体库入库（缺少 LIBRARY_ROOT 配置）');
  const state = emptyState();
  state.running = true;
  state.startedAt = Date.now();
  holder.state = state;
  holder.controller = new AbortController();
  holder.task = runReindex(holder).finally(() => {
    holder.state.running = false;
    holder.state.finishedAt = Date.now();
    holder.state.current = null;
    holder.state.currentRatio = 0;
    holder.controller = null;
    holder.task = null;
  });
  return getLibraryReindexStatus();
}

/** 取消正在进行的重建（当前文件会清理掉临时文件） */
export function cancelLibraryReindex(): LibraryReindexState {
  const holder = getHolder();
  holder.controller?.abort(new Error('已取消'));
  return getLibraryReindexStatus();
}

async function runReindex(holder: ReindexHolder): Promise<void> {
  const state = holder.state;
  const cfg = getLibraryConfig();
  const signal = holder.controller?.signal;
  try {
    const entries = await getLibraryIndex();
    // 只处理 mp4；按目录索引原有顺序逐个处理
    const targets = entries.filter((e) => /\.mp4$/i.test(e.outputPath));
    state.total = targets.length;
    console.info(`[LibreTV] 开始重建媒体库播放索引：共 ${targets.length} 个视频文件`);
    for (const entry of targets) {
      if (signal?.aborted) break;
      state.current = entry.outputPath;
      state.currentRatio = 0;
      // counted：本文件是否已计入 done（避免 continue/abort 时 finally 重复计数）
      let counted = false;
      let abs: string | null = null;
      try {
        abs = resolveInsideRoot(cfg.root, entry.outputPath);
        const stat = await fsp.stat(abs).catch(() => null);
        if (!stat?.isFile()) {
          state.skipped += 1;
          counted = true;
          continue;
        }
        // 只处理 fMP4（普通 MP4 直接跳过，不读整文件）
        if (!(await isFragmentedMp4File(abs))) {
          state.skipped += 1;
          counted = true;
          continue;
        }
        const tmpOut = `${abs}.reindex.mp4`;
        const result = await indexFragmentedMp4(abs, tmpOut, {
          signal,
          onProgress: (p) => {
            state.currentRatio = p.ratio;
          },
        });
        if (signal?.aborted) break;
        // 原子替换原文件（同目录 rename），并保留原 mtime 不改变排序
        await fsp.rename(tmpOut, abs);
        await fsp.utimes(abs, stat.atime, stat.mtime).catch(() => {});
        state.fixed += 1;
        counted = true;
        console.info(
          `[LibreTV] 播放索引已重建：${entry.outputPath}（${(result.inputBytes / 1048576).toFixed(0)}MB → ${(
            result.outputBytes / 1048576
          ).toFixed(0)}MB，${result.moofCount} 个分片）`
        );
      } catch (err) {
        if (signal?.aborted) break;
        const message = err instanceof Error ? err.message : String(err);
        state.failed += 1;
        counted = true;
        state.errors.push({ path: entry.outputPath, message });
        console.warn(`[LibreTV] 重建播放索引失败：${entry.outputPath}：${message}`);
      } finally {
        if (counted) state.done += 1;
        state.currentRatio = 0;
        if (abs) await fsp.rm(`${abs}.reindex.mp4`, { force: true }).catch(() => {});
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    state.errors.push({ path: '', message });
    console.warn(`[LibreTV] 重建媒体库播放索引异常：${message}`);
  } finally {
    invalidateLibraryIndex();
    console.info(
      `[LibreTV] 媒体库播放索引重建结束：修复 ${state.fixed}，跳过 ${state.skipped}，失败 ${state.failed}`
    );
  }
}
