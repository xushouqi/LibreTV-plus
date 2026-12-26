/**
 * 服务端「入库」功能的配置与类型定义。
 *
 * 入库 = 服务端把某一集 HLS 流下载、转封装为 MP4，按 Jellyfin 媒体库命名规范
 * 落盘到 LIBRARY_ROOT（电影 / 剧集 / 综艺），并写入 NFO 与海报，最后通知 Jellyfin 刷新。
 */

/** 入库类型：对应 Jellyfin 三个媒体库与 LIBRARY_ROOT 下三个目录 */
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
  concurrency: number;
  tasks: number;
  jellyfin: {
    configured: boolean;
    url: string;
    ok?: boolean;
    error?: string;
  };
}
