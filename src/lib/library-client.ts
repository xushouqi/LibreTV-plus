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
}

export interface LibraryStatus {
  configured: boolean;
  enabled: boolean;
  root: string;
  dataDir: string;
  disk: { totalBytes: number; freeBytes: number; minFreeGb: number; ok: boolean };
  concurrency: number;
  tasks: number;
  jellyfin: { configured: boolean; url: string; ok?: boolean; error?: string };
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
