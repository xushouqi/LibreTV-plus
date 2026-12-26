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

/**
 * 路径白名单：只允许读取 LIBRARY_ROOT 下 movies/tv/variety 目录里的 .mp4 文件。
 * - 拒绝空段、`.`、`..`、隐藏段（以 `.` 开头，例如 .libretv-tmp）与其它非视频文件（NFO/海报）；
 * - 具体越界仍由 resolveInsideRoot 再兜一层。
 * 这样既覆盖入库任务产物（文件名由命名规范生成，必然满足），也覆盖用户手动放进媒体库的 mp4。
 */
export function isLibraryMediaPath(relPath: string): boolean {
  if (!relPath) return false;
  if (relPath.includes('\0') || relPath.includes('\\')) return false;
  if (relPath.startsWith('/')) return false;
  const segments = relPath.split('/');
  if (segments.length < 3) return false;
  if (!LIBRARY_MEDIA_ROOTS.has(segments[0])) return false;
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.')) return false;
  }
  const last = segments[segments.length - 1];
  return /\.mp4$/i.test(last);
}
