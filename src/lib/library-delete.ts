import fsp from 'node:fs/promises';
import path from 'node:path';
import { getLibraryConfig, isLibraryEnabled, resolveInsideRoot } from './library-config';
import { isLibraryMediaPath, isLibraryVideoFileName, normalizeLibraryRelPath } from './library-file';
import { resolveLibraryShowRoot } from './library-file';
import { invalidateLibraryIndex } from './library-index';
import { notifyJellyfinUpdate } from './jellyfin';
import { buildLibraryPaths } from './library-naming';
import { removeLibraryTasksWhere } from './library-service';
import { removeSubscriptionsForShow } from './library-subscriptions';
import type { LibraryKind } from './library-types';

/**
 * 媒体库删除（媒体库页面「删除」）：
 *  - scope='item' + movie：删除影片（单片目录整目录删；合集目录只删该影片与其同名附属文件）；
 *  - scope='item' + tv/variety：删除整部剧的媒体库目录；
 *  - scope='episode' + tv/variety：只删某一集（删完无剩余集时整剧目录一并清理）。
 *
 * 同时做三件收尾：清理对应的入库任务记录（否则浏览接口会从任务记录把条目补回来）、
 * 整剧删除时取消匹配的订阅（避免后续新集又下回来）、通知 Jellyfin 移除并失效目录索引缓存。
 * 所有路径都先经 isLibraryMediaPath 白名单与 resolveInsideRoot 越界校验，只允许动
 * LIBRARY_ROOT 下 movies / tv / variety 里的内容。
 */

export type LibraryDeleteScope = 'item' | 'episode';

export interface LibraryDeleteRequest {
  scope: LibraryDeleteScope;
  /** 媒体库相对路径（/api/library/browse 返回的 episodes[].outputPath） */
  outputPath: string;
}

export interface LibraryDeleteResult {
  success: true;
  scope: LibraryDeleteScope;
  /** 删除的视频文件（相对 LIBRARY_ROOT 的路径） */
  deletedVideoPaths: string[];
  /** 被删除的文件总数（含 NFO / 海报 / 字幕等附属文件） */
  deletedFiles: number;
  /** 释放的磁盘空间（字节） */
  freedBytes: number;
  /** 清理掉的入库任务记录数 */
  removedTasks: number;
  /** 取消的订阅数 */
  removedSubscriptions: number;
  /** 删除后该条目是否已整体不在媒体库（单集删除后仍有其它集时为 false） */
  itemRemoved: boolean;
  /** Jellyfin 通知结果（未配置时缺省） */
  jellyfin?: { ok: boolean; error?: string };
}

interface DeletedFileInfo {
  rel: string;
  abs: string;
  size: number;
}

interface DeletePlan {
  /** 视频文件相对路径（用于任务记录匹配 / Jellyfin 通知） */
  videoPaths: string[];
  /** 预先枚举出的待删文件（统计大小用；真正删除可能按目录整体删） */
  files: DeletedFileInfo[];
  /** 需要整体递归删除的目录（绝对路径 + 相对路径），无则空 */
  removeDirs: Array<{ abs: string; rel: string }>;
  /** 需要逐文件删除的绝对路径 */
  removeFiles: string[];
  /** 删除后该条目是否整体消失 */
  itemRemoved: boolean;
  /** 删除后若无剩余 mp4 需要清理的整剧目录 */
  showRel?: string;
}

async function readDirSafe(dir: string) {
  try {
    return await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** 视频文件基名（去扩展名） */
function stemOf(fileName: string): string {
  return fileName.replace(/\.[a-z0-9]+$/i, '');
}

const SIDECAR_EXTS = ['.nfo', '.srt', '.ass', '.ssa', '.vtt', '.sub', '.idx', '.sup', '.jpg', '.jpeg', '.png', '.webp'];

/**
 * 判断文件名是否是给定视频的同名附属文件：
 * `<stem>.nfo` / `<stem>.srt` / `<stem>.chs.srt` / `<stem>-poster.jpg` / `<stem>-folder.png` 等。
 * 只认白名单扩展名，避免误删同前缀的另一个视频（如 `<stem>.part2.mp4`）。
 */
export function isVideoStemSidecar(fileName: string, videoStem: string): boolean {
  const lower = fileName.toLowerCase();
  const stem = videoStem.toLowerCase();
  if (!stem || !lower.startsWith(stem)) return false;
  const rest = lower.slice(stem.length);
  if (!rest) return false;
  if (/^-(?:poster|folder)\.(?:jpe?g|png|webp)$/.test(rest)) return true;
  if (!rest.startsWith('.')) return false;
  return SIDECAR_EXTS.some((ext) => rest.endsWith(ext));
}

/** 递归收集目录下所有文件（含隐藏文件；用于整目录删除前统计大小） */
async function collectFilesRecursive(absDir: string, relDir: string, out: DeletedFileInfo[]): Promise<void> {
  const entries = await readDirSafe(absDir);
  for (const it of entries) {
    const abs = path.join(absDir, it.name);
    const rel = `${relDir}/${it.name}`;
    if (it.isDirectory()) {
      await collectFilesRecursive(abs, rel, out);
      continue;
    }
    if (!it.isFile()) continue;
    const stat = await fsp.stat(abs).catch(() => null);
    if (!stat?.isFile()) continue;
    out.push({ rel, abs, size: stat.size });
  }
}

/** 统计目录子树里的视频文件数量（mp4/mkv/…，与媒体库索引同一白名单） */
async function countMp4(dirAbs: string): Promise<number> {
  let count = 0;
  const entries = await readDirSafe(dirAbs);
  for (const it of entries) {
    if (it.name.startsWith('.')) continue;
    const abs = path.join(dirAbs, it.name);
    if (it.isDirectory()) count += await countMp4(abs);
    else if (it.isFile() && isLibraryVideoFileName(it.name)) count += 1;
  }
  return count;
}

/** 自底向上清理空目录（清理到 stopAbs 为止，不含 stopAbs） */
async function pruneEmptyDirs(startAbs: string, stopAbs: string): Promise<void> {
  let dir = startAbs;
  while (dir !== stopAbs && dir.startsWith(stopAbs + path.sep)) {
    try {
      const entries = await fsp.readdir(dir);
      if (entries.length > 0) break;
      await fsp.rmdir(dir);
    } catch {
      break;
    }
    dir = path.dirname(dir);
  }
}

function taskMatchesTarget(task: { kind: LibraryKind; title: string; year?: string; season: number; episode: number; outputPath?: string }, targetRel: string): boolean {
  if (task.outputPath && task.outputPath.replace(/\\/g, '/') === targetRel) return true;
  try {
    const { relVideoFile } = buildLibraryPaths({
      kind: task.kind,
      title: task.title,
      year: task.year,
      season: task.season,
      episode: task.episode,
    });
    return relVideoFile === targetRel;
  } catch {
    return false;
  }
}

function taskMatchesShowPrefix(task: { kind: LibraryKind; title: string; year?: string; season: number; episode: number; outputPath?: string }, showRel: string): boolean {
  const prefix = `${showRel}/`;
  if (task.outputPath && task.outputPath.replace(/\\/g, '/').startsWith(prefix)) return true;
  try {
    const { relVideoFile } = buildLibraryPaths({
      kind: task.kind,
      title: task.title,
      year: task.year,
      season: task.season,
      episode: task.episode,
    });
    return relVideoFile.startsWith(prefix);
  } catch {
    return false;
  }
}

/** 把相对路径转成 Jellyfin 容器内路径 */
function toJellyfinPath(cfg: ReturnType<typeof getLibraryConfig>, relPath: string): string {
  const jfRoot = (cfg.jellyfinRoot || cfg.root).replace(/\/+$/, '');
  return `${jfRoot}/${relPath.replace(/^\/+/, '')}`;
}

/**
 * 删除媒体库条目 / 单集。
 * 校验失败（非法路径、越界、单集删除传了电影路径）抛错；磁盘文件已不存在时仍做任务/订阅清理并返回成功。
 */
export async function deleteLibraryMedia(body: unknown): Promise<LibraryDeleteResult> {
  if (!isLibraryEnabled()) throw new Error('服务器未启用媒体库入库（缺少 LIBRARY_ROOT 配置）');
  if (!body || typeof body !== 'object') throw new Error('请求体必须是 JSON 对象');
  const r = body as Record<string, unknown>;
  const scope = r.scope;
  if (scope !== 'item' && scope !== 'episode') throw new Error('scope 必须是 item / episode');
  const rawPath = typeof r.outputPath === 'string' ? r.outputPath : '';
  const relPath = normalizeLibraryRelPath(rawPath);
  if (!relPath || !isLibraryMediaPath(relPath)) {
    throw new Error('非法的媒体库文件路径');
  }

  const cfg = getLibraryConfig();
  const root = cfg.root;
  const segments = relPath.split('/');
  const mediaRoot = segments[0] as 'movies' | 'tv' | 'variety';
  const kind: LibraryKind = mediaRoot === 'movies' ? 'movie' : mediaRoot === 'variety' ? 'variety' : 'tv';
  const fileAbs = resolveInsideRoot(root, relPath);
  const fileBase = segments[segments.length - 1];
  const fileStem = stemOf(fileBase);

  if (scope === 'episode' && mediaRoot === 'movies') {
    throw new Error('电影条目没有单集概念，请使用整条删除');
  }

  const plan: DeletePlan = { videoPaths: [], files: [], removeDirs: [], removeFiles: [], itemRemoved: true };
  const dirAbs = path.dirname(fileAbs);

  if (scope === 'item' && mediaRoot === 'movies') {
    // —— 电影：单片目录整目录删；合集目录或 movies 根目录散文件只删该影片与同名附属 ——
    plan.videoPaths.push(relPath);
    const atMoviesRoot = dirAbs === path.resolve(root, 'movies') || segments.length < 3;
    if (!atMoviesRoot) {
      const entries = await readDirSafe(dirAbs);
      const hasSubdir = entries.some((e) => e.isDirectory());
      const mp4s = entries.filter((e) => e.isFile() && !e.name.startsWith('.') && isLibraryVideoFileName(e.name));
      const singleMovieDir = !hasSubdir && mp4s.length === 1 && mp4s[0].name === fileBase;
      if (singleMovieDir) {
        const dirRel = segments.slice(0, -1).join('/');
        const files: DeletedFileInfo[] = [];
        await collectFilesRecursive(dirAbs, dirRel, files);
        plan.files = files;
        plan.removeDirs.push({ abs: dirAbs, rel: dirRel });
        return await executeDeletePlan(cfg, scope, plan, { taskMatcher: (t) => taskMatchesTarget(t, relPath) });
      }
    }
    const entries = await readDirSafe(dirAbs).catch(() => []);
    const fileStat = await fsp.stat(fileAbs).catch(() => null);
    if (fileStat?.isFile()) plan.files.push({ rel: relPath, abs: fileAbs, size: fileStat.size });
    plan.removeFiles.push(fileAbs);
    for (const it of entries) {
      if (!it.isFile()) continue;
      if (!isVideoStemSidecar(it.name, fileStem)) continue;
      const abs = path.join(dirAbs, it.name);
      const st = await fsp.stat(abs).catch(() => null);
      if (!st?.isFile()) continue;
      const rel = `${segments.slice(0, -1).join('/')}/${it.name}`;
      plan.files.push({ rel, abs, size: st.size });
      plan.removeFiles.push(abs);
    }
    return await executeDeletePlan(cfg, scope, plan, { taskMatcher: (t) => taskMatchesTarget(t, relPath) });
  }

  if (scope === 'item') {
    // —— 剧集 / 综艺整部删除：删「剧根目录」——
    // 普通剧为 kind/<剧名>；合集目录下的子剧为 kind/<合集>/<剧名>（只删该子剧，不动合集里的其它剧）
    if (segments.length < 3) throw new Error('非法的媒体库文件路径');
    const rootInfo = resolveLibraryShowRoot(relPath);
    const showRel = rootInfo?.rootRel || `${segments[0]}/${segments[1]}`;
    const showName = rootInfo?.showName || segments[1];
    const showAbs = resolveInsideRoot(root, showRel);
    const files: DeletedFileInfo[] = [];
    await collectFilesRecursive(showAbs, showRel, files);
    plan.files = files;
    plan.videoPaths = files.filter((f) => isLibraryVideoFileName(f.abs)).map((f) => f.rel);
    if (plan.videoPaths.length === 0) plan.videoPaths.push(relPath);
    plan.removeDirs.push({ abs: showAbs, rel: showRel });
    plan.showRel = showRel;
    return await executeDeletePlan(cfg, scope, plan, {
      taskMatcher: (t) => taskMatchesShowPrefix(t, showRel),
      showForSubscriptions: { kind, showName },
    });
  }

  // —— 单集删除（tv / variety）：`tv/<剧名>/<文件>.mp4`、`tv/<剧名>/<子目录>/<文件>.mp4`
  //    与合集目录下的 `tv/<合集>/<剧名>/...` 都允许（最少 3 段） ——
  if (segments.length < 3) throw new Error('非法的媒体库文件路径');
  const showRoot = resolveLibraryShowRoot(relPath);
  const showRel = showRoot?.rootRel || `${segments[0]}/${segments[1]}`;
  const showAbs = resolveInsideRoot(root, showRel);
  plan.videoPaths.push(relPath);
  const fileStat = await fsp.stat(fileAbs).catch(() => null);
  if (fileStat?.isFile()) plan.files.push({ rel: relPath, abs: fileAbs, size: fileStat.size });
  plan.removeFiles.push(fileAbs);
  const sameDirEntries = await readDirSafe(dirAbs);
  for (const it of sameDirEntries) {
    if (!it.isFile()) continue;
    if (!isVideoStemSidecar(it.name, fileStem)) continue;
    const abs = path.join(dirAbs, it.name);
    const st = await fsp.stat(abs).catch(() => null);
    if (!st?.isFile()) continue;
    const rel = `${segments.slice(0, -1).join('/')}/${it.name}`;
    plan.files.push({ rel, abs, size: st.size });
    plan.removeFiles.push(abs);
  }
  // 删完这一集后剧目录里是否还有 mp4：没有则整剧目录一并清理（含 tvshow.nfo / 海报），条目消失
  const targetExists = Boolean(fileStat?.isFile());
  const totalMp4 = await countMp4(showAbs);
  const remainingMp4 = Math.max(0, totalMp4 - (targetExists ? 1 : 0));
  if (remainingMp4 === 0) {
    // 重新统计整个剧目录（把剩余元数据文件也计入释放空间）
    const allFiles: DeletedFileInfo[] = [];
    await collectFilesRecursive(showAbs, showRel, allFiles);
    plan.files = allFiles;
    plan.removeDirs.push({ abs: showAbs, rel: showRel });
    plan.removeFiles = [];
    plan.itemRemoved = true;
    plan.showRel = showRel;
    return await executeDeletePlan(cfg, scope, plan, {
      // 整剧已空：清掉该剧的所有任务记录（含其它失败/排队任务）
      taskMatcher: (t) => taskMatchesShowPrefix(t, showRel),
    });
  }
  plan.itemRemoved = false;
  return await executeDeletePlan(cfg, scope, plan, {
    taskMatcher: (t) => taskMatchesTarget(t, relPath),
    pruneDirs: { startAbs: dirAbs, stopAbs: showAbs },
  });
}

async function executeDeletePlan(
  cfg: ReturnType<typeof getLibraryConfig>,
  scope: LibraryDeleteScope,
  plan: DeletePlan,
  opts: {
    taskMatcher: (task: { kind: LibraryKind; title: string; year?: string; season: number; episode: number; outputPath?: string }) => boolean;
    showForSubscriptions?: { kind: LibraryKind; showName: string };
    pruneDirs?: { startAbs: string; stopAbs: string };
  }
): Promise<LibraryDeleteResult> {
  const freedBytes = plan.files.reduce((n, f) => n + f.size, 0);
  const deletedFiles = plan.files.length;

  // 1) 删除磁盘文件 / 目录（文件不存在的忽略，保证重复删除幂等）
  for (const abs of plan.removeFiles) {
    try {
      await fsp.rm(abs, { force: true });
    } catch (err) {
      throw new Error(`删除文件失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  for (const d of plan.removeDirs) {
    try {
      await fsp.rm(d.abs, { recursive: true, force: true });
    } catch (err) {
      throw new Error(`删除目录失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (opts.pruneDirs) {
    await pruneEmptyDirs(opts.pruneDirs.startAbs, opts.pruneDirs.stopAbs);
  }

  // 2) 清理入库任务记录（否则浏览接口会从 completed 任务把条目补回来；排队中的任务也会重新写出文件）
  let removedTasks = 0;
  try {
    removedTasks = await removeLibraryTasksWhere(opts.taskMatcher);
  } catch (err) {
    console.warn('[LibreTV] 删除媒体库条目时清理任务记录失败：', err instanceof Error ? err.message : err);
  }

  // 3) 整剧删除：取消匹配的订阅，避免后续新集又下回来
  let removedSubscriptions = 0;
  if (opts.showForSubscriptions) {
    try {
      removedSubscriptions = await removeSubscriptionsForShow(
        opts.showForSubscriptions.kind,
        opts.showForSubscriptions.showName
      );
    } catch (err) {
      console.warn('[LibreTV] 删除媒体库条目时取消订阅失败：', err instanceof Error ? err.message : err);
    }
  }

  // 4) 目录索引有 15s 缓存：删除后立刻失效，浏览/播放接口马上反映
  invalidateLibraryIndex();

  // 5) 通知 Jellyfin 移除（失败不撤销删除，仅记录在响应里）
  let jellyfin: LibraryDeleteResult['jellyfin'];
  if (cfg.jellyfin.url && cfg.jellyfin.apiKey) {
    const rels = new Set<string>(plan.videoPaths);
    if (plan.removeDirs.length > 0) {
      for (const d of plan.removeDirs) rels.add(d.rel);
    }
    const updates = Array.from(rels).map((rel) => ({ path: toJellyfinPath(cfg, rel), updateType: 'Deleted' as const }));
    try {
      const r = await notifyJellyfinUpdate(cfg, updates);
      jellyfin = { ok: r.ok, ...(r.error ? { error: r.error } : {}) };
    } catch (err) {
      jellyfin = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  const label = plan.videoPaths[0] || plan.removeDirs[0]?.rel || '';
  console.info(
    `[LibreTV] 已删除媒体库内容：${label}（文件 ${deletedFiles} 个，释放 ${freedBytes} 字节，清理任务 ${removedTasks} 条，取消订阅 ${removedSubscriptions} 个）`
  );

  return {
    success: true,
    scope,
    deletedVideoPaths: plan.videoPaths,
    deletedFiles,
    freedBytes,
    removedTasks,
    removedSubscriptions,
    itemRemoved: plan.itemRemoved,
    ...(jellyfin ? { jellyfin } : {}),
  };
}
