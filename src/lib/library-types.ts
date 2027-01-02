/**
 * 服务端「入库」功能的配置与类型定义。
 *
 * 入库 = 服务端把某一集 HLS 流下载、转封装为 MP4，按 Jellyfin 媒体库命名规范
 * 落盘到 LIBRARY_ROOT（电影 → movies / 剧集与综艺 → tv），并写入 NFO 与海报，最后通知 Jellyfin 刷新。
 */

/**
 * 入库类型（20261231 起：电影 → movies，剧集/综艺 → tv 两个维护目录；
 * 历史入库的 variety/ 目录仍被扫描与允许访问，不再新写入）
 */
export type LibraryKind = 'movie' | 'tv' | 'variety';

export interface LibraryConfig {
  /** 媒体库根目录（Jellyfin 容器内也挂载为同一路径时无需映射） */
  root: string;
  /**
   * Jellyfin 容器内看到的媒体库根路径；留空表示与 root 相同。
   * 用于通知 Jellyfin 时把 LibreTV 侧路径翻译成 Jellyfin 侧路径。
   */
  jellyfinRoot: string;
  /** 服务端状态目录：任务队列 JSON 与未完成任务元数据 */
  dataDir: string;
  /** 临时目录（必须与 root 同卷，保证 rename 原子） */
  tmpDir: string;
  concurrency: number;
  minFreeGb: number;
  /** 单任务总超时（毫秒） */
  taskTimeoutMs: number;
  /** 单个分片下载超时（毫秒） */
  segmentTimeoutMs: number;
  /** 单任务失败后最多自动重试次数（0 表示关闭自动重试） */
  autoRetryMax: number;
  /** 自动重试退避时间表（毫秒）：第 1 次用 [0]、第 2 次用 [1]…；超出取最后一个 */
  autoRetryDelaysMs: number[];
  jellyfin: {
    url: string;
    apiKey: string;
    /** 等待 Jellyfin 入库通知的请求超时 */
    timeoutMs: number;
  };
}

/** 任务状态。waiting 在队列里，downloading 正在下载，uploading 正在写元数据/通知 */
export type LibraryTaskStatus = 'waiting' | 'downloading' | 'processing' | 'completed' | 'failed';

export interface LibraryTask {
  id: string;
  kind: LibraryKind;
  /** 影片主标题（用于目录名与 NFO） */
  title: string;
  /** 年份，可缺失 */
  year?: string;
  /** 剧集/综艺的季号，从 1 开始；电影忽略 */
  season: number;
  /** 集号，从 1 开始；电影忽略 */
  episode: number;
  /** 可选的集标题 */
  episodeTitle?: string;
  /** 播放地址（m3u8 或 mp4 直链） */
  url: string;
  /** 详情接口的原始元数据：仅用于 NFO/海报，不参与路径 */
  meta: LibrarySourceMeta;
  status: LibraryTaskStatus;
  /** 进度百分比 0-100 */
  progress: number;
  /** 已处理分片 / 总分片（HLS 才有；mp4 直链恒为 0/0） */
  segmentsDone: number;
  segmentsTotal: number;
  /** 相对 LIBRARY_ROOT 的最终文件路径（完成后才有） */
  outputPath?: string;
  /** 成片时长（秒，HLS 为分片 EXTINF 之和；直链未知时为 undefined） */
  durationSeconds?: number;
  error?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  /** 最近一次更新（用于超时判断） */
  updatedAt: number;
  /** 同任务是否已经成功通知 Jellyfin */
  jellyfinNotified?: boolean;
  /** Jellyfin 通知结果（失败不影响入库成功） */
  jellyfinError?: string;
  /**
   * 已自动重试次数（失败后因上游抖动/超时被自动重新排队的次数）。
   * 用户手动重试（retryLibraryTask）会清零，重新获得完整的自动重试预算；
   * 之后一旦成功也清零。
   */
  autoRetries?: number;
  /**
   * 计划自动重试的时间戳（毫秒）。
   * status='waiting' 且该时间未到之前，pump 不会调度该任务；
   * 到期后自动恢复为普通等待任务继续下载（分片缓存保留，可断点续传）。
   */
  nextRetryAt?: number;
  //xu 20261229 刷新自动换源时已经尝试过的来源名称（避免在同几个源之间来回切换；手动重试/成功后清空）
  triedSources?: string[];
  //xu 20261229 上次自动换源搜索的时间戳（搜索无结果的任务在冷却期内不再重复打上游）
  fallbackSearchAt?: number;
}

export interface LibrarySourceMeta {
  cover?: string;
  desc?: string;
  typeName?: string;
  area?: string;
  director?: string;
  actor?: string;
  remarks?: string;
  sourceName?: string;
}

/** 创建任务请求体 */
export interface CreateLibraryTaskRequest {
  kind: LibraryKind;
  title: string;
  year?: string;
  season?: number;
  episode?: number;
  episodeTitle?: string;
  url: string;
  meta?: LibrarySourceMeta;
}

/** 批量入库（一次入库整部剧集/综艺的多集）中单集的条目 */
export interface LibraryBatchEpisode {
  /** 集号，从 1 开始 */
  episode: number;
  /** 该集播放地址（m3u8 或 mp4 直链） */
  url: string;
  /** 可选集标题（批量入库一般不传，由 NFO 自动生成「第N集」） */
  episodeTitle?: string;
}

/** 批量创建任务请求体：公共字段（类型/片名/年份/季/元数据）+ episodes 列表 */
export interface CreateLibraryBatchRequest {
  kind: Exclude<LibraryKind, 'movie'>;
  title: string;
  year?: string;
  season?: number;
  episodes: LibraryBatchEpisode[];
  meta?: LibrarySourceMeta;
}

/** 单次批量入库的集数上限（与任务列表 200 条上限保持一致，避免一次入队把队列挤爆） */
export const MAX_LIBRARY_BATCH_EPISODES = 200;

/** 并发数范围（入库页「同时下载」最多 10 个任务；NAS 上过高会互相抢带宽与内存） */
export const MIN_LIBRARY_CONCURRENCY = 1;
export const MAX_LIBRARY_CONCURRENCY = 10;

export interface LibraryStatusResponse {
  configured: boolean;
  enabled: boolean;
  root: string;
  dataDir: string;
  disk: {
    totalBytes: number;
    freeBytes: number;
    minFreeGb: number;
    ok: boolean;
  };
  /** 当前生效的并发数（1-10，运行时可在任务界面调整） */
  concurrency: number;
  /** 当前正在执行的任务数（界面显示「进行中 N」） */
  running: number;
  tasks: number;
  jellyfin: {
    configured: boolean;
    url: string;
    ok?: boolean;
    error?: string;
  };
  /** 自动补海报是否开启（后台巡检发现缺封面自动补齐；可在入库面板开关） */
  autoPosterFill?: boolean;
  /** 方案 C 按需转码运行状态（供排查：并发/队列/缓存占用） */
  transcode?: LibraryTranscodeStatus;
}

/** 方案 C 按需转码运行状态（与 library-transcode-service 的 TranscodeStatus 结构一致） */
export interface LibraryTranscodeStatus {
  /** 并发上限（LIBRARY_TRANSCODE_CONCURRENCY） */
  concurrency: number;
  /** 正在运行的 ffmpeg 数 */
  running: number;
  /** 排队等待的转码数 */
  queued: number;
  /** 当前活跃（有访问/转码）的文件数 */
  activeFiles: number;
  /** 转码缓存占用（字节） */
  cacheBytes: number;
  /** 缓存磁盘上限（字节，LIBRARY_TRANSCODE_CACHE_GB） */
  cacheLimitBytes: number;
  /** 活跃文件明细 */
  files: Array<{ path: string; segments: number; lastAccessAt: number }>;
}

/** 运行时设置（持久化在 <LIBRARY_DATA_DIR>/library-settings.json） */
export interface LibrarySettings {
  /** 并发下载数 1-10；未写入文件时沿用 LIBRARY_CONCURRENCY 环境变量 */
  concurrency?: number;
  /** 自动补海报开关（后台巡检发现缺封面自动补齐；缺省开启，LIBRARY_AUTO_POSTER=0 关闭） */
  autoPosterFill?: boolean;
}

/**
 * 订阅追更：订阅一部剧集后，当前已有的集与之后上游新增的集都会自动入库。
 *
 * 后台每小时刷新一次：重新拉上游详情，比对已入队/已入库的集号，
 * 只把新出现的集批量加进任务队列。
 */
export interface LibrarySubscription {
  id: string;
  kind: Exclude<LibraryKind, 'movie'>;
  /** 片名（入库目录/NFO 用，与任务 title 一致） */
  title: string;
  year?: string;
  season: number;
  /** 订阅时的上游详情定位：源配置 + 采集站影片 ID */
  source: { key: string; name: string; url: string; detail?: string };
  vodId: string;
  meta: LibrarySourceMeta;
  /** 已入队（当前集 + 后续新增）的集号，升序；去重用 */
  episodes: number[];
  /** 上游最近一次返回的总集数（界面展示与上限判断） */
  totalEpisodes: number;
  /** 最近一次检查上游的时间（毫秒）；0 表示还没查过 */
  lastCheckedAt: number;
  /** 最近一次检查的错误（成功后清空）；不影响其它订阅 */
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

/** 创建订阅请求体：带当前详情页已经拉到的全集地址，服务端负责把当前集入队 */
export interface CreateLibrarySubscriptionRequest {
  kind: Exclude<LibraryKind, 'movie'>;
  title: string;
  year?: string;
  season?: number;
  source: { key: string; name: string; url: string; detail?: string };
  vodId: string;
  /** 当前上游详情里的全集地址（按集号 1..N 顺序） */
  episodes: Array<{ episode: number; url: string; episodeTitle?: string }>;
  meta?: LibrarySourceMeta;
}

export interface LibrarySubscriptionsResponse {
  subscriptions: LibrarySubscription[];
}

/** 媒体库浏览：单个可播放文件（电影只有 1 条，剧集/综艺每集 1 条） */
export interface LibraryBrowseEpisode {
  /** 集号（1 起；电影为 1） */
  episode: number;
  /** 季号（1 起；电影为 0） */
  season: number;
  /**
   * 所属季子目录名（保留目录原名，如 Season1 / 老友记第1季 / SE01 / 假如 S02），
   * 剧集页面按季分组时用作分组标题；文件直接放在剧根目录/电影时缺省。
   * 同一季有多个命名目录时取最短的那个（展示用）。
   */
  seasonDir?: string;
  /** 直接可播放地址（/api/library/file?path=...） */
  url: string;
  /** 相对 LIBRARY_ROOT 的路径 */
  outputPath: string;
  /** 单集标题（任务或 NFO 里有才给出，否则前端显示「第N集」） */
  title?: string;
  /** 文件大小（字节） */
  size: number;
  /** 时长（秒，已知时） */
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

/** 媒体库浏览：一部影片 / 一部剧（综艺） */
export interface LibraryBrowseItem {
  /** 稳定 ID：电影为 `movie:<outputPath>`，剧集/综艺为 `<kind>:<剧名目录>` */
  id: string;
  kind: LibraryKind;
  /** 展示标题（不带年份；剧集/综艺为去掉年份的片名，电影为片名/文件名清洗后） */
  title: string;
  /** 剧集/综艺的媒体库目录名（带年份，如「两京十五日 (2026)」）；电影为空 */
  showName?: string;
  year?: string;
  /** 电影在合集目录里的上级目录（相对 movies 的路径，如「漫威纪录片/《传奇》」） */
  folder?: string;
  desc?: string;
  actors: string[];
  director?: string;
  genres: string[];
  area?: string;
  /** 封面地址：本地 `/api/library/poster?path=...` 或外链 http(s) 海报；无封面时缺省 */
  posterUrl?: string;
  /** 最近更新时间（毫秒） */
  updatedAt?: number;
  /** 条目总大小（字节） */
  size: number;
  /** 可播放文件列表（电影只有 1 条） */
  episodes: LibraryBrowseEpisode[];
  /** 已关联的豆瓣词条（未关联时缺省） */
  douban?: LibraryDoubanInfo;
}

/** GET /api/library/browse 响应 */
export interface LibraryBrowseResponse {
  enabled: boolean;
  items: LibraryBrowseItem[];
  scannedAt: number;
  /** 后台是否正在为新条目自动匹配豆瓣词条（客户端可稍后刷新获取结果） */
  autoMatching?: boolean;
}
