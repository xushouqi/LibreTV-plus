/**
 * 入库功能的客户端侧类型与事件约定（Web 前端与 APK 各自实现 UI，协议相同）。
 */

export type LibraryKind = 'movie' | 'tv' | 'variety';

export interface LibraryTask {
  id: string;
  kind: LibraryKind;
  title: string;
  year?: string;
  season: number;
  episode: number;
  episodeTitle?: string;
  url: string;
  status: 'waiting' | 'downloading' | 'processing' | 'completed' | 'failed';
  progress: number;
  segmentsDone: number;
  segmentsTotal: number;
  outputPath?: string;
  error?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  updatedAt: number;
  jellyfinNotified?: boolean;
  jellyfinError?: string;
  durationSeconds?: number;
  /** 已自动重试次数（瞬时失败后自动退回等待队列的次数；成功后清零/缺省） */
  autoRetries?: number;
  /** 计划自动重试的时间戳（毫秒）；status='waiting' 且该时间未到时，任务处于退避等待 */
  nextRetryAt?: number;
}

export interface LibraryStatus {
  configured: boolean;
  enabled: boolean;
  root: string;
  dataDir: string;
  disk: { totalBytes: number; freeBytes: number; minFreeGb: number; ok: boolean };
  concurrency: number;
  /** 当前正在执行的任务数（「进行中 N」提示） */
  running: number;
  tasks: number;
  jellyfin: { configured: boolean; url: string; ok?: boolean; error?: string };
  /** 自动补海报是否开启（后台巡检发现缺封面自动补齐；可在入库面板开关） */
  autoPosterFill?: boolean;
  /** 方案 C 按需转码状态（并发/队列/缓存占用；服务端启用媒体库时返回） */
  transcode?: {
    concurrency: number;
    running: number;
    queued: number;
    activeFiles: number;
    cacheBytes: number;
    cacheLimitBytes: number;
    files: Array<{ path: string; segments: number; lastAccessAt: number }>;
  };
}

/** 存量文件「重建播放索引」进度（GET/POST/DELETE /api/library/reindex） */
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

/** 媒体库「按片名补海报」进度（GET/POST/DELETE /api/library/posters） */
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
  /** 未能补齐的条目数 */
  failed: number;
  /** 当前正在处理的条目片名 */
  current: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  errors: Array<{ path: string; message: string }>;
  /** 本次是否由后台自动巡检触发 */
  trigger?: 'manual' | 'auto';
  /** 自动巡检开关当前是否开启（缺省开启；可在入库面板关闭） */
  autoEnabled?: boolean;
  /** 已尝试但搜不到/下载失败的条目（相对目录或路径）→ 上次尝试时间（毫秒） */
  retryAt?: Record<string, number>;
  /** 下一次后台自动巡检的预定时间（毫秒）；未启用调度时缺省 */
  nextCheckAt?: number | null;
}

/** 并发数范围（入库页「同时下载」1-10，与服务端 library-types 保持一致） */
export const MIN_LIBRARY_CONCURRENCY = 1;
export const MAX_LIBRARY_CONCURRENCY = 10;

/** 订阅追更：订阅一部剧集/综艺，当前与后续新集自动入库（后台每小时检查） */
export interface LibrarySubscription {
  id: string;
  kind: Exclude<LibraryKind, 'movie'>;
  title: string;
  year?: string;
  season: number;
  source: { key: string; name: string; url: string; detail?: string };
  vodId: string;
  meta: LibraryTaskRequest['meta'];
  /** 已处理（入队/入库）的集号 */
  episodes: number[];
  totalEpisodes: number;
  lastCheckedAt: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

/** 创建订阅请求：带详情页已拉到的全集地址，服务端负责把当前集入队并记下订阅 */
export interface LibrarySubscriptionRequest {
  kind: Exclude<LibraryKind, 'movie'>;
  title: string;
  year?: string;
  season?: number;
  source: { key: string; name: string; url: string; detail?: string };
  vodId: string;
  episodes: { episode: number; url: string }[];
  meta?: LibraryTaskRequest['meta'];
}

export interface LibraryTaskRequest {
  kind: LibraryKind;
  title: string;
  year?: string;
  season?: number;
  episode?: number;
  episodeTitle?: string;
  url: string;
  meta?: {
    cover?: string;
    desc?: string;
    typeName?: string;
    area?: string;
    director?: string;
    actor?: string;
    remarks?: string;
    sourceName?: string;
  };
}

/** 批量入库请求体（一次入库整部剧集/综艺的多集；对应 POST /api/library/tasks/batch） */
export interface LibraryBatchRequest {
  kind: Exclude<LibraryKind, 'movie'>;
  title: string;
  year?: string;
  season?: number;
  episodes: { episode: number; url: string; episodeTitle?: string }[];
  meta?: LibraryTaskRequest['meta'];
}

/** 批量入库单次上限（与服务端 MAX_LIBRARY_BATCH_EPISODES 一致） */
export const MAX_LIBRARY_BATCH_EPISODES = 200;

/** 入库范围选择（弹窗内「仅当前集 / 全集」两种模式） */
export interface LibraryEpisodeSelection {
  mode: 'current' | 'all';
  /** 单集模式：目标集号（1 起） */
  episode: number;
  /** 全集模式：起始集号（1 起） */
  startEpisode: number;
  /** 全集模式：结束集号（1 起） */
  endEpisode: number;
  /** 按集号 1..N 顺序排列的播放地址（缺失项为空串） */
  episodeUrls: string[];
  /** 单集模式下目标集地址缺失/非法时的兜底地址（仅单集模式） */
  fallbackUrl?: string;
}

export interface ResolvedLibraryEpisodes {
  mode: 'current' | 'all';
  /** 实际提交的「集号 + 地址」，按集号升序 */
  episodes: { episode: number; url: string }[];
  /** 因地址缺失/非法被跳过的集号（仅全集模式） */
  skipped: number[];
}

const PLAYABLE_URL_RE = /^https?:\/\//i;

function playableUrl(u: string | undefined): string | null {
  if (typeof u !== 'string') return null;
  const t = u.trim();
  return PLAYABLE_URL_RE.test(t) ? t : null;
}

/**
 * 把弹窗里的范围选择折算成待提交的「集号 + 地址」列表。
 *
 * - 单集：集号夹到 >=1，优先取 episodeUrls[集号-1]，取不到时回退 fallbackUrl
 *   （兼容「重编号」场景：采集站把特别篇标成第 1 集、用户手动改集号）。
 *   地址都不可用时返回单元素且 url 为空串，由调用方提示错误。
 * - 全集：起止夹到 [1, N] 并自动纠正颠倒；缺地址的集跳过并在 skipped 里列出，
 *   不允许把空地址当任务提交（服务端会 400 整批拒绝）。
 */
export function resolveLibraryEpisodes(sel: LibraryEpisodeSelection): ResolvedLibraryEpisodes {
  const urls = sel.episodeUrls ?? [];
  if (sel.mode !== 'all') {
    const ep = Math.max(1, Math.floor(Number(sel.episode) || 1));
    const url = playableUrl(urls[ep - 1]) ?? playableUrl(sel.fallbackUrl) ?? '';
    return { mode: 'current', episodes: [{ episode: ep, url }], skipped: [] };
  }
  const total = urls.length;
  if (total === 0) return { mode: 'all', episodes: [], skipped: [] };
  const clamp = (v: number, fallback: number) => {
    const n = Math.floor(Number(v) || 0) || fallback;
    return Math.min(Math.max(n, 1), total);
  };
  let lo = clamp(sel.startEpisode, 1);
  let hi = clamp(sel.endEpisode, total);
  if (lo > hi) [lo, hi] = [hi, lo];
  const episodes: { episode: number; url: string }[] = [];
  const skipped: number[] = [];
  for (let ep = lo; ep <= hi; ep++) {
    const url = playableUrl(urls[ep - 1]);
    if (url) episodes.push({ episode: ep, url });
    else skipped.push(ep);
  }
  return { mode: 'all', episodes, skipped };
}

/** 入库任务抽屉的全局事件（与下载管理器同模式，HTTP/WebView 无需额外依赖） */
export const SHOW_LIBRARY_MANAGER_EVENT = 'libretv:show-library-manager';

export function requestShowLibraryManager(): void {
  window.dispatchEvent(new CustomEvent(SHOW_LIBRARY_MANAGER_EVENT));
}

export const LIBRARY_STATUS_LABEL: Record<LibraryTask['status'], string> = {
  waiting: '排队中',
  downloading: '下载中',
  processing: '写入媒体库',
  completed: '已完成',
  failed: '失败',
};

export const LIBRARY_KIND_LABEL: Record<LibraryKind, string> = {
  movie: '电影',
  tv: '剧集',
  variety: '综艺',
};

/** —— 媒体库浏览（GET /api/library/browse） —— */

/** 媒体库浏览：单个可播放文件（电影只有 1 条，剧集/综艺每集 1 条） */
export interface LibraryBrowseEpisode {
  /** 集号（1 起；电影为 1） */
  episode: number;
  /** 季号（1 起；电影为 0） */
  season: number;
  /**
   * 所属季子目录名（保留目录原名，如 Season1 / 老友记第1季 / SE01 / 假如 S02），
   * 剧集页面按季分组时用作分组标题；文件直接放在剧根目录/电影时缺省。
   */
  seasonDir?: string;
  /** 直接可播放地址（/api/library/file?path=...） */
  url: string;
  /** 相对 LIBRARY_ROOT 的路径 */
  outputPath: string;
  /** 单集标题（有才给出，否则显示「第N集」） */
  title?: string;
  size: number;
  durationSeconds?: number;
}

/** 媒体库条目关联的豆瓣词条摘要（封面/简介等字段已并入条目的对应字段） */
export interface LibraryDoubanInfo {
  /** 豆瓣条目 id（subject id） */
  id: string;
  title: string;
  originalTitle?: string;
  year?: string;
  /** 豆瓣封面原图地址（img*.doubanio.com） */
  cover?: string;
  /** 豆瓣评分（一位小数字符串，如 "9.1"） */
  rating?: string;
  /** 豆瓣条目页地址 */
  url?: string;
  /** true = 手动选择；false = 自动匹配 */
  manual: boolean;
}

/** 豆瓣搜索候选项（GET /api/library/douban/search） */
export interface LibraryDoubanCandidate {
  id: string;
  title: string;
  originalTitle?: string;
  year?: string;
  cover?: string;
  url?: string;
}

/** 媒体库浏览：一部影片 / 一部剧（综艺） */
export interface LibraryBrowseItem {
  /** 稳定 ID：电影为 `movie:<outputPath>`，剧集/综艺为 `<kind>:<剧名目录>` */
  id: string;
  kind: LibraryKind;
  title: string;
  showName?: string;
  year?: string;
  /** 电影在合集目录里的上级目录（相对 movies） */
  folder?: string;
  desc?: string;
  actors: string[];
  director?: string;
  genres: string[];
  area?: string;
  /** 封面：本地 `/api/library/poster?path=...` 或外链 http(s) 海报 */
  posterUrl?: string;
  updatedAt?: number;
  size: number;
  episodes: LibraryBrowseEpisode[];
  /** 已关联的豆瓣词条（未关联时缺省） */
  douban?: LibraryDoubanInfo;
}

export interface LibraryBrowseResponse {
  enabled: boolean;
  items: LibraryBrowseItem[];
  scannedAt: number;
  /** 后台是否正在自动匹配豆瓣词条（为 true 时可稍后刷新获取结果） */
  autoMatching?: boolean;
}

/** POST /api/library/douban/link 响应 */
export interface LibraryDoubanLinkResponse {
  ok: boolean;
  link?: {
    subjectId: string;
    title: string;
    originalTitle?: string;
    year?: string;
    cover?: string;
    rating?: string;
    kind?: 'movie' | 'tv';
    url?: string;
    manual?: boolean;
    linkedAt: number;
  };
}

/** GET /api/library/douban/search 响应 */
export interface LibraryDoubanSearchResponse {
  items: LibraryDoubanCandidate[];
  /** 按片名 / 年份 / 类型打分后的推荐条目 id（无相关结果时缺省） */
  recommendedId?: string;
}

/** 媒体库删除请求：scope=item 删整条（电影 / 整部剧），scope=episode 只删某一集 */
export interface LibraryDeleteRequest {
  scope: 'item' | 'episode';
  /** 媒体库相对路径（browse 返回的 episodes[].outputPath） */
  outputPath: string;
}

/** POST /api/library/delete 响应 */
export interface LibraryDeleteResponse {
  success: boolean;
  scope: 'item' | 'episode';
  deletedVideoPaths: string[];
  deletedFiles: number;
  freedBytes: number;
  removedTasks: number;
  removedSubscriptions: number;
  /** 删除后该条目是否已整体不在媒体库（单集删除后仍有其它集时为 false） */
  itemRemoved: boolean;
  jellyfin?: { ok: boolean; error?: string };
}
