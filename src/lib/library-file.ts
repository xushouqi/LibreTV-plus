/**
 * 媒体库本地文件读取（GET /api/library/file）的纯逻辑：
 * - HTTP Range 解析（单区间，支持 bytes=a-b / bytes=a- / bytes=-n）；
 * - 允许读取的路径白名单（LIBRARY_ROOT 下 movies/tv/variety 三个媒体目录内的 .mp4）。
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

/** 媒体库三个媒体目录（与 Jellyfin 三个媒体库一致） */
const LIBRARY_MEDIA_ROOTS = new Set(['movies', 'tv', 'variety']);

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
 * 路径白名单：只允许读取 LIBRARY_ROOT 下 movies/tv/variety 目录里的 .mp4 文件。
 * - 拒绝空段、`.`、`..`、隐藏段（以 `.` 开头，例如 .libretv-tmp）与其它非视频文件（NFO/海报）；
 * - movies 允许直接放在 movies 根目录的散文件（`movies/影片.mp4`）与任意子目录里的 mp4（合集目录）；
 * - tv/variety 仍要求至少是 `tv/<剧名>/<文件>.mp4`（tv 根目录散文件不算剧集）；
 * - 具体越界仍由 resolveInsideRoot 再兜一层。
 * 这样既覆盖入库任务产物（文件名由命名规范生成，必然满足），也覆盖用户手动放进媒体库的 mp4。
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
  return /\.mp4$/i.test(last);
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
 */
export function isLibraryPosterPath(relPath: string): boolean {
  if (!relPath) return false;
  if (relPath.includes('\0') || relPath.includes('\\')) return false;
  if (relPath.startsWith('/')) return false;
  const segments = relPath.split('/');
  const last = segments[segments.length - 1];
  // 允许 movies 根目录下的「视频同名封面」（movies/片名-poster.jpg，2 段）：
  // 直接放在 movies 根目录的电影也应有自己的封面；目录级 poster.jpg 仍要求至少 3 段，
  // 避免一张图覆盖整个电影库。
  const rootStemPoster = segments.length === 2 && segments[0] === 'movies' && isStemPosterFileName(last);
  if (!rootStemPoster && segments.length < 3) return false;
  if (!LIBRARY_MEDIA_ROOTS.has(segments[0])) return false;
  if (!isValidSegments(segments)) return false;
  return isLibraryPosterFileName(last) || isStemPosterFileName(last);
}
