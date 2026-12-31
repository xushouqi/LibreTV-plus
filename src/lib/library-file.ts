/**
 * 媒体库本地文件读取（GET /api/library/file）的纯逻辑：
 * - HTTP Range 解析（单区间，支持 bytes=a-b / bytes=a- / bytes=-n）；
 * - 允许读取的路径白名单（LIBRARY_ROOT 下 movies/tv/variety 三个媒体目录内的视频文件，
 *   扩展名白名单见 LIBRARY_VIDEO_EXTS：mp4/m4v/mov/mkv/webm/avi/ts）。
 * 不依赖 node 模块，便于单测。
 */

export type RangeParseResult =
  | { kind: 'none' }
  | { kind: 'unsatisfiable' }
  | { kind: 'range'; start: number; end: number };

/**
 * 解析 Range 请求头。
 * - 不带 Range / 语法非法 / 多区间 / end < start → none（按规范忽略 Range，返回完整内容 200）；
 * - 起点越界（start >= size）或空文件请求区间 → unsatisfiable（416）；
 * - end 超出文件末尾时按规范夹到 size-1。
 */
export function parseByteRange(header: string | null | undefined, size: number): RangeParseResult {
  if (!header) return { kind: 'none' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return { kind: 'none' };
  const rawStart = m[1];
  const rawEnd = m[2];
  if (!rawStart && !rawEnd) return { kind: 'none' };
  if (!Number.isFinite(size) || size <= 0) return { kind: 'unsatisfiable' };

  if (!rawStart) {
    // 后缀区间：bytes=-N 取最后 N 字节
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return { kind: 'unsatisfiable' };
    const start = Math.max(0, size - suffix);
    return { kind: 'range', start, end: size - 1 };
  }

  const start = Number(rawStart);
  if (!Number.isFinite(start) || start < 0) return { kind: 'none' };
  if (start >= size) return { kind: 'unsatisfiable' };
  let end = rawEnd ? Number(rawEnd) : size - 1;
  if (!Number.isFinite(end)) end = size - 1;
  if (rawEnd && end < start) return { kind: 'none' };
  if (end >= size) end = size - 1;
  return { kind: 'range', start, end };
}

/** 允许读取的媒体目录：movies / tv（20261231 起新入库不再写 variety，仅兼容历史目录） */
const LIBRARY_MEDIA_ROOTS = new Set(['movies', 'tv', 'variety']);

/**
 * 媒体库视频扩展名（20261231 支持 MKV 起）：
 * - mp4 / m4v / mov：可直连（若编码不支持再由服务端转码，见 library-transcode.ts）；
 * - mkv / webm / avi / ts：浏览器不能直连，统一走服务端按需转码成 HLS。
 * 统一小写、不带点。
 */
export const LIBRARY_VIDEO_EXTS: readonly string[] = ['mp4', 'm4v', 'mov', 'mkv', 'webm', 'avi', 'ts'];

/** 判断文件名（或任意路径末段）是否是媒体库视频文件（按扩展名白名单） */
export function isLibraryVideoFileName(name: string): boolean {
  const lower = (name || '').toLowerCase();
  const i = lower.lastIndexOf('.');
  if (i < 0) return false;
  return LIBRARY_VIDEO_EXTS.includes(lower.slice(i + 1));
}

/**
 * 外挂字幕（文本类）扩展名：srt / ass / ssa / vtt。
 * 图形字幕（.sub/.idx 的 VobSub、.sup 的 PGS）需要 OCR 才能转文本，暂不列入。
 */
export const LIBRARY_SUBTITLE_EXTS: readonly string[] = ['srt', 'ass', 'ssa', 'vtt'];

/** 判断文件名是否是文本类外挂字幕（按扩展名白名单） */
export function isLibrarySubtitleFileName(name: string): boolean {
  const lower = (name || '').toLowerCase();
  const i = lower.lastIndexOf('.');
  if (i < 0) return false;
  return LIBRARY_SUBTITLE_EXTS.includes(lower.slice(i + 1));
}

/**
 * 判断文件名是否是给定视频的「同基名外挂字幕」：
 * `<视频基名>.srt` / `<视频基名>.chs.srt` / `<视频基名>.en.forced.vtt` 等。
 * 要求字幕扩展名属于 LIBRARY_SUBTITLE_EXTS，且剩余部分以 `.` 开头
 * （避免把 `<基名> 2.srt` / `<基名>x.srt` 这类无关文件当成它的字幕）。
 */
export function isSidecarSubtitleFileName(name: string, videoStem: string): boolean {
  const lower = (name || '').toLowerCase();
  const stem = (videoStem || '').toLowerCase();
  if (!stem || !lower.startsWith(`${stem}.`)) return false;
  return isLibrarySubtitleFileName(lower);
}

/**
 * 判断字幕文件的相对路径是否是给定视频文件相对路径的外挂字幕：
 * 必须同目录、同基名、扩展名在白名单内，且两条路径都通过媒体目录校验。
 * 用于 `/api/library/subtitle` 的 track 校验（防止任意文件读取）。
 */
export function isSidecarSubtitleForVideo(subtitleRelPath: string, videoRelPath: string): boolean {
  if (!subtitleRelPath || !videoRelPath) return false;
  if (subtitleRelPath.includes('\0') || subtitleRelPath.includes('\\') || subtitleRelPath.startsWith('/')) {
    return false;
  }
  if (!isLibraryMediaPath(videoRelPath)) return false;
  const subSegs = subtitleRelPath.split('/');
  const vidSegs = videoRelPath.split('/');
  if (subSegs.length !== vidSegs.length) return false;
  if (!isValidSegments(subSegs)) return false;
  for (let i = 0; i < vidSegs.length - 1; i += 1) {
    if (subSegs[i] !== vidSegs[i]) return false;
  }
  const subFile = subSegs[subSegs.length - 1];
  const vidFile = vidSegs[vidSegs.length - 1];
  return isSidecarSubtitleFileName(subFile, videoStemOf(vidFile));
}

/** 统一整理请求里的相对路径（trim、解码、反斜杠转正斜杠、去前导斜杠）；非法返回 null */
export function normalizeLibraryRelPath(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let p = raw.trim();
  try {
    // 兼容未解码/已解码两种传参
    p = decodeURIComponent(p);
  } catch {
    /* 保持原样 */
  }
  p = p.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!p || p.includes('\0')) return null;
  return p;
}

/** 公共段校验：非空、非 . / ..、非隐藏段（以 . 开头） */
function isValidSegments(segments: string[]): boolean {
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.')) return false;
  }
  return true;
}

/**
 * 路径白名单：只允许读取 LIBRARY_ROOT 下 movies/tv/variety 目录里的视频文件
 * （扩展名白名单见 LIBRARY_VIDEO_EXTS：mp4/m4v/mov/mkv/webm/avi/ts）。
 * - 拒绝空段、`.`、`..`、隐藏段（以 `.` 开头，例如 .libretv-tmp）与其它非视频文件（NFO/海报）；
 * - movies 允许直接放在 movies 根目录的散文件（`movies/影片.mp4`）与任意子目录里的视频（合集目录）；
 * - tv/variety 仍要求至少是 `tv/<剧名>/<文件>`（tv 根目录散文件不算剧集）；
 * - 具体越界仍由 resolveInsideRoot 再兜一层。
 * 这样既覆盖入库任务产物（文件名由命名规范生成，必然满足），也覆盖用户手动放进媒体库的视频。
 */
export function isLibraryMediaPath(relPath: string): boolean {
  if (!relPath) return false;
  if (relPath.includes('\0') || relPath.includes('\\')) return false;
  if (relPath.startsWith('/')) return false;
  const segments = relPath.split('/');
  if (!LIBRARY_MEDIA_ROOTS.has(segments[0])) return false;
  const minSegments = segments[0] === 'movies' ? 2 : 3;
  if (segments.length < minSegments) return false;
  if (!isValidSegments(segments)) return false;
  const last = segments[segments.length - 1];
  return isLibraryVideoFileName(last);
}

/* ============================================================================
 * 剧集/综艺「合集目录」支持（20261231）：
 *   人工整理的 tv/漫威宇宙系列剧集合集/ 下每个子目录各是一部不同的剧，
 *   需要在给剧名之前把「顶层合集目录」识别出来，并按子目录拆成独立的剧；
 *   但分季目录（Season 01 / S01 / 第1季 / 洛基 S01）与版本目录（8集版 / 普通翻译版 等）
 *   仍属于同一部剧（如 老友记.Friends/老友记第1季、安娜/8集版），不能拆。
 * ========================================================================== */

/** 合集目录名特征（命中则其下非分季子目录各算一部独立的剧） */
const COLLECTION_SHOW_DIR_RE =
  /(合集|系列合集|剧集系列|全集|套装|collection|anthology|saga)/i;

/** 分季目录名特征：Season 01 / S01 / S1-S7 / 第1季 / 老友记第1季 / 假如 S01 */
const SEASON_DIR_RE =
  /^(?:Season\s*\d{1,3}|S\d{1,2}(?:\s*[-~]\s*S?\d{1,2})?|第\s*[0-9一二三四五六七八九十]+\s*季|.+?\s*第\s*[0-9一二三四五六七八九十]+\s*季|.+?\s+S\d{1,2})$/i;

/** 版本/分段目录名特征：8集版 / 普通翻译版 / 特别翻译版 / 1080P 版 / 4K / 导演剪辑版 等 */
const EDITION_DIR_RE =
  /^(?:\d{1,3}\s*集版|\d{1,3}[Pp]|(?:4K|8K|UHD|1080P|720P|2160P)\s*版?|(?:普通|特别|官方|导演剪辑|未删减|高清|蓝光|国语|粤语|双语)(?:翻译)?版|全集版)$/i;

/** 顶层剧目录名是否带合集特征（如「漫威宇宙系列剧集合集」） */
export function isCollectionShowDirName(name: string): boolean {
  return COLLECTION_SHOW_DIR_RE.test(name || '');
}

/** 子目录名是否像「分季 / 版本」目录（合集目录下这类子目录不拆成独立剧） */
export function isSeasonOrEditionDirName(name: string): boolean {
  const n = (name || '').trim();
  if (!n) return false;
  return SEASON_DIR_RE.test(n) || EDITION_DIR_RE.test(n);
}

export interface LibraryShowRoot {
  /** 剧根目录相对 LIBRARY_ROOT 的路径：普通剧 `tv/<剧名>`，合集下 `tv/<合集>/<剧名>` */
  rootRel: string;
  /** 剧根目录的路径段数（2 或 3） */
  rootSegments: number;
  /** 剧目录名（末级，如「假如」；用于展示与取消订阅匹配） */
  showName: string;
  /** 是否位于合集目录下 */
  inCollection: boolean;
}

/**
 * 由媒体库内任意文件的相对路径（或剧目录路径）推断所属「剧根目录」。
 * 规则与 library-index 扫描一致：
 *   - `tv/<剧名>/...` → root = `tv/<剧名>`（2 段）；
 *   - `tv/<合集>/<剧名>/...`，合集中间层带合集特征、且下级不是分季/版本目录 → root = `tv/<合集>/<剧名>`（3 段）；
 *   - `tv/<合集 S1-S7 合集>/S01/...` 这类分季子目录仍归 2 段剧根。
 * 非 tv/variety 或段数不足返回 null。
 */
export function resolveLibraryShowRoot(relPath: string): LibraryShowRoot | null {
  const normalized = normalizeLibraryRelPath(relPath);
  if (!normalized) return null;
  const segments = normalized.split('/');
  if (segments.length < 3) return null;
  if (segments[0] !== 'tv' && segments[0] !== 'variety') return null;
  if (
    segments.length >= 4 &&
    isCollectionShowDirName(segments[1]) &&
    !isSeasonOrEditionDirName(segments[2])
  ) {
    return {
      rootRel: `${segments[0]}/${segments[1]}/${segments[2]}`,
      rootSegments: 3,
      showName: segments[2],
      inCollection: true,
    };
  }
  return {
    rootRel: `${segments[0]}/${segments[1]}`,
    rootSegments: 2,
    showName: segments[1],
    inCollection: false,
  };
}

/** 媒体库封面文件名（按优先级） */
const LIBRARY_POSTER_CANDIDATES = [
  'poster.jpg',
  'poster.jpeg',
  'poster.png',
  'poster.webp',
  'folder.jpg',
  'folder.jpeg',
  'folder.png',
  'folder.webp',
] as const;

/** 按文件名（忽略大小写）判断是不是媒体库封面文件 */
export function isLibraryPosterFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return (LIBRARY_POSTER_CANDIDATES as readonly string[]).includes(lower);
}

/** 视频同名封面（`<视频基名>-poster.jpg` 等）允许的扩展名 */
const POSTER_SUFFIX_EXTS = ['jpg', 'jpeg', 'png', 'webp'] as const;

/**
 * 把「视频文件名」转成它的同名封面基名：去掉 .mp4 扩展名。
 * 用于合集目录场景——同一目录下可能有多部电影，共用一个 poster.jpg 会互相覆盖，
 * 因此支持每部电影自己的 `<视频基名>-poster.jpg`（以及 `-folder.jpg`）。
 */
export function videoStemOf(videoFileName: string): string {
  return videoFileName.replace(/\.[a-z0-9]+$/i, '');
}

/** 判断文件名是否是给定视频的同名封面：`<stem>-poster.<ext>` / `<stem>-folder.<ext>` */
export function isVideoStemPosterFileName(name: string, videoStem: string): boolean {
  if (!name || !videoStem) return false;
  const lower = name.toLowerCase();
  for (const ext of POSTER_SUFFIX_EXTS) {
    if (lower === `${videoStem.toLowerCase()}-poster.${ext}`) return true;
    if (lower === `${videoStem.toLowerCase()}-folder.${ext}`) return true;
  }
  return false;
}

/** 判断任意文件名是否是「视频同名封面」（`<任意基名>-poster.<ext>`） */
export function isStemPosterFileName(name: string): boolean {
  const lower = (name || '').toLowerCase();
  for (const ext of POSTER_SUFFIX_EXTS) {
    if (lower.endsWith(`-poster.${ext}`) || lower.endsWith(`-folder.${ext}`)) return true;
  }
  return false;
}

/** 封面文件的 Content-Type（不认识的扩展名返回 null） */
export function libraryPosterContentType(relPath: string): string | null {
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  return null;
}

/**
 * 封面路径白名单：只允许读取 LIBRARY_ROOT 下 movies/tv/variety 目录里的封面文件
 * （poster/folder + jpg/jpeg/png/webp，位于剧名/影片目录或子目录，至少 3 段）。
 * 另允许 movies 根目录下的 2 段「视频同名封面」（movies/片名-poster.jpg），
 * 供直接放在 movies 根目录的散文件使用；movies 根目录自己的 poster.jpg 不放行
 * （避免一张根目录封面被套到所有散文件上，每部散文件应有各自的同名封面）。
 */
export function isLibraryPosterPath(relPath: string): boolean {
  if (!relPath) return false;
  if (relPath.includes('\0') || relPath.includes('\\')) return false;
  if (relPath.startsWith('/')) return false;
  const segments = relPath.split('/');
  const last = segments[segments.length - 1];
  // 允许 movies 根目录下的「视频同名封面」（movies/片名-poster.jpg，2 段）：
  // 直接放在 movies 根目录的电影也应有自己的封面。
  const rootPoster = segments.length === 2 && segments[0] === 'movies' && isStemPosterFileName(last);
  if (!rootPoster && segments.length < 3) return false;
  if (!LIBRARY_MEDIA_ROOTS.has(segments[0])) return false;
  if (!isValidSegments(segments)) return false;
  return isLibraryPosterFileName(last) || isStemPosterFileName(last);
}
