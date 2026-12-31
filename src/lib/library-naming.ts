/**
 * 媒体库命名规范（纯逻辑，前后端共用，不依赖 node 模块）。
 *
 * 目录结构（与 Jellyfin 官方命名一致，Jellyfin 按此自动刮削/关联）：
 *   电影：movies/片名 (年份)/片名 (年份).mp4 + movie.nfo + poster.jpg
 *   剧集：tv/剧名 (年份)/Season 01/剧名 - S01E01.mp4 + tvshow.nfo + 剧集同名 .nfo + poster.jpg
 *   综艺：与剧集同存 tv/节目名 (年份)/Season 01/节目名 - S01E01.mp4（20261231 起不再单独建 variety 目录，
 *         入库按「电影 → movies / 剧集与综艺 → tv」两分；历史 variety/ 目录仍被扫描兼容）
 */

import type { LibraryKind, LibrarySourceMeta } from './library-types';

export interface LibraryNamingInput {
  kind: LibraryKind;
  title: string;
  year?: string;
  season?: number;
  episode?: number;
  episodeTitle?: string;
}

/** 去掉路径非法字符与控制字符，折叠空白，避免空名或超长 */
export function sanitizeName(input: string, fallback = '未命名'): string {
  let s = (input || '')
    .normalize('NFC')
    // 控制字符与路径分隔符/Windows 非法字符一律替换为空格
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    // 目录名首尾的点与空格在 SMB/Windows 上易出问题
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (!s) s = fallback;
  // 限制长度：中文按 3 字节计，100 字符仍在 ext4 255 字节限制内，留出扩展名余量
  const chars = [...s];
  if (chars.length > 80) s = chars.slice(0, 80).join('').trim();
  if (!s) s = fallback;
  return s;
}

/** 合法年份（4 位，1900-2099）才拼进目录名 */
export function normalizeYear(year?: string): string | undefined {
  const y = (year || '').trim();
  return /^(19|20)\d{2}$/.test(y) ? y : undefined;
}

export function pad2(n: number): string {
  const v = Math.max(0, Math.floor(Number(n) || 0));
  return String(v).padStart(2, '0');
}

/** 展示名：片名 (年份) 或 片名 */
export function displayName(title: string, year?: string): string {
  const name = sanitizeName(title);
  const y = normalizeYear(year);
  return y ? `${name} (${y})` : name;
}

export interface LibraryTargetPaths {
  /** 相对 LIBRARY_ROOT 的目录（POSIX 分隔符，用于写 NFO / 展示） */
  relDir: string;
  /** 相对 LIBRARY_ROOT 的视频文件路径 */
  relVideoFile: string;
  /** 相对 LIBRARY_ROOT 的条目 NFO 路径 */
  relNfoFile: string;
  /** 视频文件基名（不含扩展名） */
  videoBaseName: string;
  /** 是否为剧集类（需要 tvshow.nfo / 季目录） */
  episodic: boolean;
  /** 已清洗的展示名 */
  showName: string;
  season: number;
  episode: number;
}

export function buildLibraryPaths(input: LibraryNamingInput): LibraryTargetPaths {
  const kind = input.kind;
  const showName = displayName(input.title, input.year);
  if (kind === 'movie') {
    return {
      relDir: `movies/${showName}`,
      relVideoFile: `movies/${showName}/${showName}.mp4`,
      relNfoFile: `movies/${showName}/movie.nfo`,
      videoBaseName: showName,
      episodic: false,
      showName,
      season: 0,
      episode: 0,
    };
  }
  const season = Math.max(0, Math.floor(Number(input.season) || 1));
  const episode = Math.max(1, Math.floor(Number(input.episode) || 1));
  const seasonDir = `Season ${pad2(season)}`;
  const base = `${showName} - S${pad2(season)}E${pad2(episode)}`;
  // 20261231：电影 → movies，剧集与综艺统一 → tv（综艺不再单独落 variety 目录）
  const rootDir = 'tv';
  return {
    relDir: `${rootDir}/${showName}/${seasonDir}`,
    relVideoFile: `${rootDir}/${showName}/${seasonDir}/${base}.mp4`,
    relNfoFile: `${rootDir}/${showName}/${seasonDir}/${base}.nfo`,
    videoBaseName: base,
    episodic: true,
    showName,
    season,
    episode,
  };
}

/** 剧集/综艺的剧集标题（NFO 与文件名注释用）：单集可手改 */
export function episodeDisplayTitle(input: LibraryNamingInput, episode: number): string {
  if (input.episodeTitle && input.episodeTitle.trim()) return input.episodeTitle.trim();
  return `第${episode}集`;
}

/**
 * 按采集站分类名推断入库类型（前端弹窗默认值，用户可手改）：
 * 综艺关键词优先；其次剧集/动漫；其余按集数判断：多集归剧集，单集归电影。
 */
const VARIETY_KEYWORDS = ['综艺', '真人秀', '脱口秀', '选秀', '访谈', '晚会', 'vshows', 'variety'];
const TV_KEYWORDS = [
  '剧', '动漫', '动画', '番剧', '连续剧', '记录片', '纪录片', '短剧', '剧场版',
  '国产', '港台', '香港', '台湾', '韩国', '日本', '欧美', '海外', '泰国', '新加坡', '其他',
];

export function inferKind(typeName: string | undefined, episodeCount: number): LibraryKind {
  const t = (typeName || '').toLowerCase();
  if (t) {
    if (VARIETY_KEYWORDS.some((k) => t.includes(k))) return 'variety';
    if (TV_KEYWORDS.some((k) => t.includes(k))) return 'tv';
    // 「电影」「动作片」「喜剧片」「爱情片」「科幻片」等明确电影类，尽管含模糊字眼也不归剧集
    if (t.includes('片') || t.includes('电影')) return 'movie';
  }
  return episodeCount > 1 ? 'tv' : 'movie';
}

/** 从描述/备注推断是否标注了综艺（仅做辅助提示，不强制） */
export function looksLikeVariety(meta: Pick<LibrarySourceMeta, 'typeName'> | undefined): boolean {
  const t = (meta?.typeName || '').toLowerCase();
  return VARIETY_KEYWORDS.some((k) => t.includes(k));
}
