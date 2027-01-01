import fsp from 'node:fs/promises';
import path from 'node:path';
import { getLibraryConfig, isLibraryEnabled } from './library-config';
import {
  isCollectionShowDirName,
  isLibraryPosterFileName,
  isLibraryVideoFileName,
  isSeasonOrEditionDirName,
  isVideoStemPosterFileName,
  videoStemOf,
} from './library-file';
import type { LibraryKind } from './library-types';

/**
 * 媒体库文件索引：扫描 LIBRARY_ROOT 下 movies/tv/variety，列出视频文件（mp4/mkv/… 扩展名白名单见
 * library-file.ts 的 LIBRARY_VIDEO_EXTS；非 mp4 容器由播放地址解析层改写成转码 m3u8）。
 *
 * 为什么需要它：入库任务记录只保留最近 200 条，记录被清理/任务历史被截断后文件仍在媒体库；
 * 另外用户也可能手动把文件放进媒体库。播放页需要按「片名 + 季 + 集」自动命中这些文件，
 * 因此单独提供一份目录扫描索引（短 TTL 进程内缓存）。
 *
 * 目录结构（与 library-naming.ts 的入库命名一致）：
 *   movies/<片名 (年份)>/<片名 (年份)>.mp4
 *   tv/<剧名 (年份)>/Season NN/<剧名 (年份)> - SxxExx.mp4
 *   variety/<节目名 (年份)>/Season NN/<节目名 (年份)> - SxxExx.mp4
 *
 * 人工整理的目录也要能用：
 *   - movies 允许递归子目录（合集目录如 `movies/漫威宇宙电影系列合集/第1阶段 无限传奇/01.钢铁侠.mp4`），
 *     也允许直接放在 movies 根目录的散文件；
 *   - 剧集/综艺目录下允许任意层子目录（如 `tv/安娜/8集版/`）；季集识别见 parseEpisodeOfFile：
 *     标准 SxxExx、点分 S01.01/SE01.01、E01、带季目录的 [01] 与纯数字 01.mp4 均可识别，
 *     花絮/预告/广告跳过。多季剧的季目录名（Season1 / 老友记第1季 / SE01 / 琅琊榜2.风起长林…）
 *     由 parseSeasonDirName 识别并记入 seasonDir，供剧集页面按季分组展示（20270101）；
 *   - 剧集/综艺的「合集目录」（如 `tv/漫威宇宙系列剧集合集/` 下每个子目录各是一部不同的剧）：
 *     顶层目录是合集名时，一级子目录各算一部独立的剧（showName / showDir 指向子目录），
 *     不再把合集下所有剧的集数混成一部剧互相覆盖。分季目录（Season 01 / 第1季 / 洛基 S01）
 *     与版本目录（8集版 / 1080P 版 等）不当作独立剧拆分。
 */

export interface LibraryIndexEntry {
  kind: LibraryKind;
  /** 目录名（展示名，可能带年份后缀，如「三体 (2023)」；电影为相对 movies 的目录名，顶层散文件为空串） */
  showName: string;
  /**
   * 剧集/综艺「剧根目录」相对 LIBRARY_ROOT 的路径：普通剧目录为 `tv/<剧名>`，
   * 合集目录下的剧为 `tv/<合集>/<剧名>`；缺省时按 `${kind}/${showName}` 推导。电影条目不用此字段。
   */
  showDir?: string;
  /** 去掉年份后缀的归一化片名（用于与播放页标题匹配） */
  baseName: string;
  /** 季号（电影为 0） */
  season: number;
  /** 集号（电影为 0） */
  episode: number;
  /**
   * 剧集/综艺：所属季子目录名（相对剧根目录的季目录段，保留目录原名，如 Season1 / 老友记第1季 /
   * SE01 / 假如 S02 / 冰与火之歌S01.…）。文件直接放在剧根目录时缺省。
   * 展示层按季分组时用做季标题（20270101）。
   */
  seasonDir?: string;
  /** 相对 LIBRARY_ROOT 的文件路径 */
  outputPath: string;
  /** 文件大小（字节） */
  size: number;
  /** 最近修改时间（毫秒） */
  mtimeMs: number;
  /** 同目录封面文件的相对路径（仅 movies 条目在扫描时填充；无封面缺省） */
  posterPath?: string;
}

export interface LibraryIndexSnapshot {
  entries: LibraryIndexEntry[];
  /** 各媒体目录下发现的封面文件（相对路径，按目录扫描顺序） */
  posters: Array<{ dir: string; relPath: string }>;
}

interface IndexCache {
  /** 索引所属的媒体库根目录：根目录变化时必须重建（测试与多实例共用进程时尤为重要） */
  root: string;
  entries: LibraryIndexEntry[];
  posters: Array<{ dir: string; relPath: string }>;
  builtAt: number;
  building: Promise<LibraryIndexSnapshot> | null;
}

const GLOBAL_KEY = '__libretv_library_index__';
const TTL_MS = 15_000;
const EPISODE_RE = /S(\d{1,3})E(\d{1,4})/i;
/** 剧集结构被挪进 movies 时的分季子目录名（Season 01 / S01 / 第1季） */
const SEASON_SUBDIR_RE = /^(?:Season\s*\d{1,3}|S\d{1,2}|第\s*[0-9一二三四五六七八九十]+\s*季)$/i;
const CN_DIGITS: Record<string, number> = {
  零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

function cnNumberToInt(text: string): number | null {
  if (/^\d+$/.test(text)) return Number(text);
  if (!text) return null;
  if (text.length === 1) return CN_DIGITS[text] ?? null;
  // 十一 / 十二 … 十九 / 二十 / 二十一 …
  const ten = text.indexOf('十');
  if (ten >= 0) {
    const left = text.slice(0, ten);
    const right = text.slice(ten + 1);
    const tens = left ? (CN_DIGITS[left] ?? 0) : 1;
    const ones = right ? (CN_DIGITS[right] ?? 0) : 0;
    return tens * 10 + ones;
  }
  return null;
}

/**
 * 季子目录名识别（决定「相对剧根的哪一层目录是季目录」并取出季号）：
 *   Season 1 / Season1 / SE01 / S03 / S1-S7 / 老友记第1季 / 第1季 / 假如 S02 /
 *   冰与火之歌S01.权力的游戏… / 琅琊榜2.风起长林 / season 1（小写带空格）
 * 只认目录名里显式的季标记；Extras 花絮目录、8集版、年份目录不算季目录。
 * 返回 { season, dirName }（dirName 保留目录原名，展示层直接用作季标题）。
 */
const SEASON_DIR_NUMBER_RE =
  /^(?:season\s*(\d{1,3})|se\s*(\d{1,3})|s(\d{1,2})(?:\s*[-~]\s*s?\d{1,2})?(?=[\s.．_\-]|$)|第\s*([0-9一二三四五六七八九十]+)\s*季)$/i;
const SEASON_DIR_PREFIXED_S_RE = /(?:^|[^a-z0-9])s(\d{1,2})(?=[\s.．_\-]|$)/i;
const SEASON_DIR_CN_RE = /第\s*([0-9一二三四五六七八九十]+)\s*季/;
const SEASON_DIR_LEADING_NUM_RE = /^[^\d]{1,20}?(\d{1,2})(?=\s*[.．_\-、\s]|$)/;

export function parseSeasonDirName(name: string): { season: number; dirName: string } | null {
  const dirName = (name || '').trim();
  if (!dirName) return null;
  // 花絮 / 版本目录不是季目录
  if (/extras?\b|花絮|特辑|幕后|纪录片|预告/i.test(dirName)) return null;
  const direct = SEASON_DIR_NUMBER_RE.exec(dirName);
  if (direct) {
    const raw = direct[1] || direct[2] || direct[3] || direct[4] || '';
    const n = Number(raw) || cnNumberToInt(raw) || 0;
    if (n > 0) return { season: n, dirName };
  }
  // 「假如 S02」「冰与火之歌S01」「小谢尔顿 S1」
  const prefixed = SEASON_DIR_PREFIXED_S_RE.exec(dirName);
  if (prefixed) {
    const raw = prefixed[1] || prefixed[2] || '';
    const n = Number(raw) || 0;
    if (n > 0) return { season: n, dirName };
  }
  // 「老友记第1季」「琅琊榜 第二季」
  const cn = SEASON_DIR_CN_RE.exec(dirName);
  if (cn) {
    const n = Number(cn[1]) || cnNumberToInt(cn[1]) || 0;
    if (n > 0) return { season: n, dirName };
  }
  // 「琅琊榜2.风起长林」「某剧 2.副标题」：片名后紧跟数字 + 分隔符
  const leading = SEASON_DIR_LEADING_NUM_RE.exec(dirName);
  if (leading) {
    const n = Number(leading[1]) || 0;
    if (n > 0 && n <= 50) return { season: n, dirName };
  }
  return null;
}

/**
 * 解析文件名里的季集（20270101 扩展，覆盖人工整理的常见命名）：
 *   - 标准 S01E01 / S1E01（优先）；
 *   - S01.01 / SE01.01 / S3.01 / S01 01 / S01-01（季号 + 分隔符 + 集号）；
 *   - 仅有 E01 / EP01（集号，季号由季目录提供）；
 *   - 带季目录时：[01]诱敌深入 / 01.mp4 这类纯数字集号。
 * 非正片（花絮 Extras / 广告）返回 null。
 */
const EPISODE_STANDARD_RE = /S(\d{1,3})E(\d{1,4})/i;
const EPISODE_SEASON_DOT_RE = /(?:^|[^a-z0-9])S(?:E)?(\d{1,2})[\s._-]+(?:E)?(\d{1,3})(?=$|[^0-9a-z])/i;
const EPISODE_E_ONLY_RE = /(?:^|[^a-z0-9])(?:EP?|Episode)[\s._-]*(\d{1,4})(?=$|[^0-9])/i;
const EPISODE_BRACKET_NUM_RE = /^\s*[\[【(（](\d{1,3})[\]】)）]/;
const EPISODE_PURE_NUM_RE = /^(\d{1,3})\.(?:mp4|mkv|avi|mov|m4v|webm|ts)$/i;

/** 花絮/预告/广告等非正片文件：不登记为集 */
export function isLibrarySpecialFileName(fileName: string): boolean {
  if (/(?:[Ss]\d{1,2}|[Ss]eason\s*\d{1,3})[.\s_-]*Extras?\b/i.test(fileName)) return true;
  if (/extras?\b|gag\s*reel|unaired|trailer|teaser|featurette|making[.\s_-]+of|花絮|预告|特辑|采访|幕后/i.test(fileName)) {
    return true;
  }
  // 广告文件名（含「更多高清剧集下载」等推广字样）
  if (/更多高清|下载更多|高清剧集/.test(fileName)) return true;
  return false;
}

/**
 * 从相对剧根的目录路径里找出季目录名（多季目录时只认同季的那个；单层目录兜底）。
 * 返回目录原名，识别不了返回 undefined。
 */
export function seasonDirOfFile(relDir: string, season: number, fileHasSeason: boolean): string | undefined {
  const segs = relDir.split('/').filter(Boolean);
  const infos = segs
    .map((seg) => parseSeasonDirName(seg))
    .filter((x): x is { season: number; dirName: string } => x !== null);
  const exact = infos.find((x) => x.season === season);
  if (exact) return exact.dirName;
  // 文件名没写季号、只有一个季目录段（如 老友记第1季/老友记.s01e01.mp4 已带季号则走 exact；
  // 这里处理 [01]诱敌深入 这类文件名无季号的）：单层季目录直接采用
  if (!fileHasSeason && infos.length === 1) return infos[0].dirName;
  return undefined;
}

export function parseEpisodeOfFile(
  fileName: string,
  seasonHint: number | null
): { season: number; episode: number } | null {
  if (isLibrarySpecialFileName(fileName)) return null;
  const std = EPISODE_STANDARD_RE.exec(fileName);
  if (std) {
    return { season: Number(std[1]) || seasonHint || 1, episode: Number(std[2]) || 0 };
  }
  const dot = EPISODE_SEASON_DOT_RE.exec(fileName);
  if (dot) {
    return { season: Number(dot[1]) || seasonHint || 1, episode: Number(dot[2]) || 0 };
  }
  const eOnly = EPISODE_E_ONLY_RE.exec(fileName);
  if (eOnly) return { season: seasonHint || 1, episode: Number(eOnly[1]) || 0 };
  // 纯数字 / [01] 集号：[01] 需要季目录（太空堡垒 [01]诱敌深入.mkv）；
  // 纯数字 01.mp4 允许直接放在剧根（琅琊榜/黎明之前 这类单季剧，按第 1 季归）
  if (seasonHint) {
    const bracket = EPISODE_BRACKET_NUM_RE.exec(fileName);
    if (bracket) return { season: seasonHint, episode: Number(bracket[1]) || 0 };
  }
  const pure = EPISODE_PURE_NUM_RE.exec(fileName);
  if (pure) return { season: seasonHint || 1, episode: Number(pure[1]) || 0 };
  return null;
}
/** movies 递归深度上限（避免深目录拖慢扫描） */
const MOVIES_MAX_DEPTH = 4;
/** tv/variety 剧名目录内递归深度上限 */
const SHOW_MAX_DEPTH = 4;

function getCache(): IndexCache {
  const g = globalThis as unknown as Record<string, IndexCache | undefined>;
  if (!g[GLOBAL_KEY]) g[GLOBAL_KEY] = { root: '', entries: [], posters: [], builtAt: 0, building: null };
  return g[GLOBAL_KEY]!;
}

/** 入库任务完成后调用：下一次索引查询重新扫描目录 */
export function invalidateLibraryIndex(): void {
  const cache = getCache();
  cache.builtAt = 0;
  cache.root = '';
}

/** 去掉目录名末尾的年份后缀（如「三体 (2023)」→「三体」） */
export function baseNameOfShowDir(showName: string): string {
  const stripped = showName.replace(/\s*\((?:19|20)\d{2}\)\s*$/, '').trim();
  return stripped || showName;
}

async function readDirSafe(dir: string) {
  try {
    return await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function scanLibrary(root: string): Promise<LibraryIndexSnapshot> {
  const entries: LibraryIndexEntry[] = [];
  const posters: Array<{ dir: string; relPath: string }> = [];
  if (!root) return { entries, posters };

  // —— 电影：movies/ 下递归（深度 ≤ MOVIES_MAX_DEPTH，根目录散文件也算） ——
  const walkMovies = async (
    absDir: string,
    relDir: string,
    showName: string,
    depth: number,
    posterPath: string | undefined
  ): Promise<void> => {
    const items = await readDirSafe(absDir);
    // 目录级封面：只认本科目录自己的 poster.jpg/folder.jpg；
    // 跨层继承仅限「上级目录里只有这一部影片」（单片影片目录）——
    // 合集目录下多部影片共享目录，若继承会让所有影片都用同一张图；
    // 这时每部影片用自己的「视频同名封面」<视频基名>-poster.jpg。
    let currentDirPoster = posterPath;
    let dirHasSubdir = false;
    let mp4Count = 0;
    for (const it of items) {
      if (it.name.startsWith('.')) continue;
      if (it.isDirectory()) dirHasSubdir = true;
      else if (it.isFile() && isLibraryVideoFileName(it.name)) mp4Count += 1;
    }
    // 目录级封面（poster/folder）只登记在非 movies 根目录这一层：
    // movies 根目录的 poster.jpg/poster.jpg 不放行（避免一张根目录封面被套给所有散文件，
    // 每部散文件应各有自己的 <视频基名>-poster.jpg）。
    if (relDir) {
      const found = items.find((it) => it.isFile() && isLibraryPosterFileName(it.name));
      if (found) {
        currentDirPoster = `movies/${relDir}/${found.name}`;
        posters.push({ dir: `movies/${relDir}`, relPath: currentDirPoster });
      }
    }
    // 该目录是「独立影片目录」（无子目录、只有一部 mp4）时，才向子级传递目录级封面
    const singleMovieDir = !dirHasSubdir && mp4Count === 1;
    // 剧集结构被挪进 movies 的目录（如 movies/八仙！ (2026)/Season 01/SxxExx.mp4、带 tvshow.nfo 或
    // 目录里直接是 SxxExx 命名的 mp4）：目录名自身就是片名，目录级 poster.jpg 就是这部剧的封面，
    // 必须下传给下层 Season 目录里的 mp4（否则封面只在顶层，mp4 拿不到 → 媒体库显示占位图）。
    const isShowRootDir =
      depth >= 1 &&
      (items.some((it) => it.isFile() && /^tvshow\.nfo$/i.test(it.name)) ||
        items.some((it) => it.isDirectory() && SEASON_SUBDIR_RE.test(it.name)) ||
        items.some((it) => it.isFile() && isLibraryVideoFileName(it.name) && EPISODE_RE.test(it.name)));
    // 目录级封面可下传给子级/本级 mp4 的条件
    const inheritDirPoster = singleMovieDir || isShowRootDir;
    for (const item of items) {
      if (item.name.startsWith('.')) continue;
      const abs = path.join(absDir, item.name);
      if (item.isDirectory()) {
        if (depth < MOVIES_MAX_DEPTH) {
          // 剧集结构（Season 01 / S01 / SxxExx 文件）被挪进 movies 的目录名（如「八仙！ (2026)」）
          // 自身就是片名，不能被下层 Season 目录名覆盖
          const nestedShowName = showName || item.name;
          await walkMovies(
            abs,
            relDir ? `${relDir}/${item.name}` : item.name,
            nestedShowName,
            depth + 1,
            inheritDirPoster ? currentDirPoster : undefined
          );
        }
        continue;
      }
      if (!item.isFile() || !isLibraryVideoFileName(item.name)) continue;
      const stat = await fsp.stat(abs).catch(() => null);
      if (!stat?.isFile()) continue;
      const relPath = `${relDir ? `${relDir}/` : ''}${item.name}`;
      // 展示名：有影片目录时用顶层影片目录名；顶层散文件用文件名（去扩展名）
      const displayName = showName || item.name.replace(/\.[a-z0-9]+$/i, '');
      // 视频同名封面（<视频基名>-poster.jpg / -folder.jpg）优先于目录级封面。
      // 即使所在目录是「单片目录」也优先认同名封面：目录里可能同时有 tvshow.nfo + 剧目录级的
      // poster.jpg（旧剧集目录挪进 movies 的情况），此时该目录形如剧根，stored 的 poster.jpg 就是正主。
      const stem = videoStemOf(item.name);
      const stemPoster = items.find((it) => it.isFile() && isVideoStemPosterFileName(it.name, stem));
      const posterRel = stemPoster
        ? `movies/${relDir ? `${relDir}/` : ''}${stemPoster.name}`
        : inheritDirPoster
          ? currentDirPoster
          : undefined;
      entries.push({
        kind: 'movie',
        // 有影片目录时记录「顶层影片目录名」，用于 browse 的合集兜底命名；showName 为空表示顶层散文件
        showName: showName,
        baseName: baseNameOfShowDir(displayName),
        season: 0,
        episode: 0,
        outputPath: `movies/${relPath}`,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        posterPath: posterRel,
      });
    }
  };
  await walkMovies(path.join(root, 'movies'), '', '', 0, undefined);

  // —— 剧集 / 综艺：tv|variety/<片名 (年份)>/[任意子目录/]文件 SxxExx.mp4 ——
  // 合集目录（如 tv/漫威宇宙系列剧集合集/）下每个一级子目录各算一部独立的剧；
  // 分季目录（Season 01 / 第1季 / 洛基 S01）与版本目录（8集版 等）仍属于同一部剧。
  type RawEpFile = { relDir: string; name: string; abs: string };

  /** 递归收集目录下的 mp4（限 SHOW_MAX_DEPTH 层，避免深目录拖慢扫描） */
  const collectMp4 = async (dir: string): Promise<RawEpFile[]> => {
    const files: RawEpFile[] = [];
    const walk = async (cur: string, relDir: string, depth: number): Promise<void> => {
      for (const item of await readDirSafe(cur)) {
        if (item.name.startsWith('.')) continue;
        const abs = path.join(cur, item.name);
        if (item.isDirectory()) {
          if (depth < SHOW_MAX_DEPTH) {
            await walk(abs, relDir ? `${relDir}/${item.name}` : item.name, depth + 1);
          }
        } else if (item.isFile() && isLibraryVideoFileName(item.name)) {
          files.push({ relDir, name: item.name, abs });
        }
      }
    };
    await walk(dir, '', 0);
    return files;
  };

  /** 把一批 mp4 登记为「某剧的集」 */
  const pushEpisodicEntries = async (
    kind: LibraryKind,
    showRel: string,
    showName: string,
    files: RawEpFile[]
  ): Promise<void> => {
    for (const f of files) {
      // 相对剧根的季目录（可能多层，如 剧名/Season 1/8集版；取第一个像季的目录段）
      const dirSegs = f.relDir.split('/').filter(Boolean);
      const firstSeasonSeg = dirSegs
        .map((seg) => parseSeasonDirName(seg))
        .find((x): x is { season: number; dirName: string } => x !== null);
      const parsedEp = parseEpisodeOfFile(f.name, firstSeasonSeg ? firstSeasonSeg.season : null);
      if (!parsedEp) continue;
      const stat = await fsp.stat(f.abs).catch(() => null);
      if (!stat?.isFile()) continue;
      const season = parsedEp.season || 1;
      // 季子目录名：与集季号一致的目录段优先（剧/Season1/S01E01.mp4 → Season1）；
      // 文件名无季号时用唯一的季目录段（season 1/[01]诱敌深入.mkv）；矛盾时不记。
      const fileHasSeason = EPISODE_STANDARD_RE.test(f.name) || EPISODE_SEASON_DOT_RE.test(f.name);
      const seasonDir = seasonDirOfFile(f.relDir, season, fileHasSeason);
      entries.push({
        kind,
        showName,
        showDir: showRel,
        baseName: baseNameOfShowDir(showName),
        season,
        episode: parsedEp.episode || 0,
        ...(seasonDir ? { seasonDir } : {}),
        outputPath: `${showRel}/${f.relDir ? `${f.relDir}/` : ''}${f.name}`,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      });
    }
  };

  /** 剧目录封面（目录一层）登记 */
  const pushShowPoster = (dirItems: Array<{ isFile(): boolean; name: string }>, showRel: string): void => {
    const showPoster = dirItems.find((it) => it.isFile() && isLibraryPosterFileName(it.name));
    if (showPoster) posters.push({ dir: showRel, relPath: `${showRel}/${showPoster.name}` });
  };

  for (const kind of ['tv', 'variety'] as const) {
    for (const show of await readDirSafe(path.join(root, kind))) {
      if (!show.isDirectory() || show.name.startsWith('.')) continue;
      const showDir = path.join(root, kind, show.name);
      const showRel = `${kind}/${show.name}`;
      const directItems = await readDirSafe(showDir);
      const subDirs = directItems.filter((it) => it.isDirectory() && !it.name.startsWith('.'));
      const directMp4 = directItems.filter((it) => it.isFile() && isLibraryVideoFileName(it.name));
      // 合集目录判定：顶层目录带合集特征，且其下确有「非分季/版本」的子目录
      const subShows = isCollectionShowDirName(show.name)
        ? subDirs.filter((it) => !isSeasonOrEditionDirName(it.name))
        : [];
      if (subShows.length === 0) {
        pushShowPoster(directItems, showRel);
        await pushEpisodicEntries(kind, showRel, show.name, await collectMp4(showDir));
        continue;
      }
      // 合集目录：每个子目录 = 一部独立的剧（showName/showDir 都取子目录）
      pushShowPoster(directItems, showRel);
      for (const sub of subShows) {
        const subRel = `${showRel}/${sub.name}`;
        const subDir = path.join(showDir, sub.name);
        const subItems = await readDirSafe(subDir);
        pushShowPoster(subItems, subRel);
        await pushEpisodicEntries(kind, subRel, sub.name, await collectMp4(subDir));
      }
      // 合集根目录直接放的散文件仍归合成本身（避免丢失）
      if (directMp4.length > 0) {
        const rootFiles = directMp4.map((it) => ({ relDir: '', name: it.name, abs: path.join(showDir, it.name) }));
        await pushEpisodicEntries(kind, showRel, show.name, rootFiles);
      }
    }
  }

  return { entries, posters };
}

async function getLibraryIndexSnapshot(opts?: { force?: boolean }): Promise<LibraryIndexSnapshot> {
  if (!isLibraryEnabled()) return { entries: [], posters: [] };
  const cache = getCache();
  const now = Date.now();
  const root = getLibraryConfig().root;
  const fresh = cache.builtAt > 0 && cache.root === root && now - cache.builtAt < TTL_MS;
  if (!opts?.force && fresh) {
    return { entries: cache.entries, posters: cache.posters };
  }
  if (cache.building && cache.root === root) return cache.building;
  cache.root = root;
  cache.building = scanLibrary(root)
    .then((snap) => {
      cache.entries = snap.entries;
      cache.posters = snap.posters;
      cache.builtAt = Date.now();
      return snap;
    })
    .catch(() => {
      // 扫描失败返回上一次结果（不刷新 builtAt，下次会重试）
      return { entries: cache.entries, posters: cache.posters };
    })
    .finally(() => {
      cache.building = null;
    });
  return cache.building;
}

/** 读取媒体库文件索引（15s 进程内缓存；强制刷新传 force） */
export async function getLibraryIndex(opts?: { force?: boolean }): Promise<LibraryIndexEntry[]> {
  return (await getLibraryIndexSnapshot(opts)).entries;
}

/** 读取媒体库索引与封面清单（browse 接口用） */
export async function getLibraryIndexWithPosters(opts?: { force?: boolean }): Promise<LibraryIndexSnapshot> {
  return getLibraryIndexSnapshot(opts);
}
