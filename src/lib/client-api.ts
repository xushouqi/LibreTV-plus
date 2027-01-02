'use client';

import type { SearchResponse, SearchStreamEvent, SourceSearchOutcome, VideoDetail, DoubanResponse, BangumiCalendarResponse, AuthStatusResponse, SourceConfig, SearchResultItem, LivePlaylistResponse, LiveEpgResponse, SourceListPayload, QualityProbeItem, QualityProbeResult } from './types';

/**
 * 客户端 API 封装。401 时触发全局事件打开登录框，
 * 替代旧版在每个函数里手工检查 isPasswordVerified 的散弹式写法。
 */

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

const UNAUTHORIZED_EVENT = 'libretv:unauthorized';

/** 单条测活结果（/api/live/probe，JSON 与 NDJSON 流共用同一结构） */
export interface LiveProbeResult {
  url: string;
  ok: boolean;
  status?: number;
  /** 分片级探测：仅统计分片往返耗时 */
  ms?: number;
  /** segment=分片级（最可信）/ manifest=仅列表可达 / head=直链单级 */
  level?: 'segment' | 'manifest' | 'head';
  error?: string;
  /** master playlist 的 CODECS，用于前端提示 H.265 等不可解码情况 */
  codec?: string;
  /** 因超时失败：源可能只是慢，前端以琥珀色区分于真正的不可达 */
  timedOut?: boolean;
  /** 分片吞吐估算（kbps）：低于阈值的源前端标记为「源限速」 */
  kbps?: number;
}

/** /api/status 的 React Query key：Providers 与 AuthProvider 共用，避免同一页面重复请求 */
export const STATUS_QUERY_KEY = ['app-status'] as const;

export function onUnauthorized(handler: (event: CustomEvent) => void): () => void {
  const wrapped = (e: Event) => handler(e as CustomEvent);
  window.addEventListener(UNAUTHORIZED_EVENT, wrapped);
  return () => window.removeEventListener(UNAUTHORIZED_EVENT, wrapped);
}

/** 401/503 统一处理：分发全局事件打开登录框并抛 ApiError（普通与流式请求共用） */
function throwForAuthStatus(res: Response): void {
  if (res.status === 401) {
    window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
    throw new ApiError('需要登录', 401);
  }
  if (res.status === 503) {
    window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT, { detail: 'setup' }));
    throw new ApiError('服务器未配置密码', 503);
  }
}

/** NDJSON 流读取：按行解析 JSON 并回调，坏行跳过不影响其余结果 */
async function consumeNdjson<T>(res: Response, onEvent: (event: T) => void): Promise<void> {
  if (!res.body) throw new ApiError(`请求失败 (${res.status})`, res.status);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const consume = (line: string) => {
    const text = line.trim();
    if (!text) return;
    try {
      onEvent(JSON.parse(text) as T);
    } catch {
      // 坏行跳过，不影响其余结果
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      consume(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
    }
  }
  buffer += decoder.decode();
  consume(buffer);
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError('网络请求失败，请检查网络连接', 0);
  }
  throwForAuthStatus(res);
  if (!res.ok) {
    let msg = `请求失败 (${res.status})`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data?.error) msg = data.error;
    } catch { /* 忽略解析失败 */ }
    throw new ApiError(msg, res.status);
  }
  return (await res.json()) as T;
}

export const api = {
  status: () => request<AuthStatusResponse>('/api/status'),

  login: (password: string) =>
    request<{ success: boolean }>('/api/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    }),

  logout: () => request<{ success: boolean }>('/api/auth', { method: 'DELETE' }),

  /**
   * 聚合搜索。传入 onSource 时走 /api/search?stream=1 的 NDJSON 流：
   * 每个源结算立即回调（健康源结果不再等坏源超时），最终以聚合结果 resolve。
   * 未传 onSource 或流不可用时回退为一次性 JSON 请求。
   */
  search: async (
    wd: string,
    sources: SourceConfig[],
    filterAdult: boolean,
    opts?: { signal?: AbortSignal; onSource?: (outcome: SourceSearchOutcome) => void }
  ): Promise<SearchResponse> => {
    const signal = opts?.signal;
    const onSource = opts?.onSource;
    if (!onSource) {
      return request<SearchResponse>('/api/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wd, sources, filterAdult }),
        signal,
      });
    }
    return searchStream(wd, sources, filterAdult, onSource, signal);
  },

  detail: (id: string, source: SourceConfig, signal?: AbortSignal) => {
    const sp = new URLSearchParams({ id, source: JSON.stringify(source) });
    return request<VideoDetail>(`/api/detail?${sp.toString()}`, { signal });
  },

  /**
   * 批量画质探测（NDJSON 流式）：展开来源面板时逐条回调，先到的源先显示画质。
   * 结果里的 height 缺失代表「测不出」（单码率 m3u8 / 直链 / 防盗链），不是失败。
   *
   * 传输层失败（请求没发出去 / 流中途断开）不再原样冒泡：调用方原先只能静默成
   * 「未测到」，线上出问题时无法区分「网关拦了」「容器崩了」「探测本身失败」。
   * 服务端开流即写一行心跳，收到过首字节说明请求确实进了应用，据此给出不同文案。
   */
  qualityProbeStream: async (
    items: QualityProbeItem[],
    onResult: (result: QualityProbeResult) => void,
    signal?: AbortSignal
  ): Promise<void> => {
    let res: Response;
    try {
      res = await fetch('/api/quality?stream=1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items }),
        signal,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') throw err;
      throw new ApiError('探测请求没能送达服务器（网络或反向代理中断）', 0);
    }
    throwForAuthStatus(res);
    if (!res.ok || !res.body) throw new ApiError(`请求失败 (${res.status})`, res.status);

    let firstByte = false;
    try {
      await consumeNdjson<QualityProbeResult | { ping: true }>(res, (event) => {
        // 心跳行不是结果：收到它就证明请求确实进了 Next，后面的失败才归因于探测本身
        if ('ping' in event) {
          firstByte = true;
          return;
        }
        firstByte = true;
        onResult(event);
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') throw err;
      throw new ApiError(
        firstByte
          ? '探测连接中途被断开（已收到部分结果，多为网关超时）'
          : '探测请求被网关拦截（未收到任何响应）',
        0
      );
    }
  },

  /**
   * 推荐内容。`type` 三态：movie 走豆瓣直连，tv 走豆瓣组合标签搜索，
   * show 走综艺周榜（与手机端一致的一级栏目）。
   */
  douban: (type: 'movie' | 'tv' | 'show', tag: string, pageStart: number, pageSize: number, signal?: AbortSignal) => {
    const sp = new URLSearchParams({ type, tag, pageStart: String(pageStart), pageSize: String(pageSize) });
    return request<DoubanResponse>(`/api/douban?${sp.toString()}`, { signal });
  },

  /** Bangumi 每日放送（免 key），首页推荐的另一数据源 */
  bangumiCalendar: (signal?: AbortSignal) => request<BangumiCalendarResponse>('/api/bangumi/calendar', { signal }),

  /** 影视热榜（60s API 免 key）：豆瓣周榜五个类目 + 百度热播剧 */
  hotList: (id: string, signal?: AbortSignal) => {
    const sp = new URLSearchParams({ id });
    return request<DoubanResponse>(`/api/hot-list?${sp.toString()}`, { signal });
  },

  /** 换源：按标题跨源搜索并取详情，附带接口耗时（测速）；支持 signal 以便关闭弹窗时中止在途请求 */
  detailSpeed: async (id: string, source: SourceConfig, signal?: AbortSignal) => {
    const start = performance.now();
    try {
      const detail = await api.detail(id, source, signal);
      return { ok: true, ms: Math.round(performance.now() - start), detail };
    } catch (err) {
      return { ok: false, ms: Math.round(performance.now() - start), detail: undefined as VideoDetail | undefined, error: err instanceof Error ? err.message : '失败' };
    }
  },

  /** 点播源探活：以搜索 "test" 的耗时与结果量衡量可用性 */
  testSource: (url: string) =>
    request<{ ok: boolean; ms: number; count?: number; error?: string }>('/api/source/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    }),

  /** 拉取远程数据源订阅（自动识别 LibreTV-SourceList JSON 与 TVBOX 配置 JSON） */
  fetchSourceList: (url: string) => {
    const sp = new URLSearchParams({ url });
    return request<SourceListPayload>(`/api/source-list?${sp.toString()}`);
  },

  /** 把源列表发布到公开粘贴板换回订阅链接（走服务端代理：绕开 CORS，且目标域名固定不可控） */
  publishSourceList: (payload: {
    name?: string;
    sources: { name: string; url: string }[];
    liveSources: { name: string; url: string; epg?: string }[];
  }) =>
    request<{ url: string; provider: string; sources: number; liveSources: number }>('/api/publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  /** —— 媒体库入库（服务端下载到 Jellyfin 媒体库） —— */

  libraryStatus: (checkJellyfin = false) =>
    request<import('./library-client').LibraryStatus>(
      `/api/library/status${checkJellyfin ? '?checkJellyfin=1' : ''}`
    ),

  /** 测试 Jellyfin 连接（服务端调 /System/Info 与 /Library/VirtualFolders） */
  libraryTestJellyfin: () =>
    request<{ ok: boolean; serverName?: string; version?: string; virtualFolders?: string[]; error?: string }>(
      '/api/library/status',
      { method: 'POST' }
    ),

  libraryTasks: () => request<{ tasks: import('./library-client').LibraryTask[] }>('/api/library/tasks'),

  /** 媒体库浏览：合并任务记录与目录扫描的影片/剧集/综艺列表（GET /api/library/browse） */
  libraryBrowse: (signal?: AbortSignal) =>
    request<import('./library-client').LibraryBrowseResponse>('/api/library/browse', { signal }),

  /** 媒体库豆瓣搜索：按关键词搜索豆瓣影视条目，返回候选与推荐条目 id */
  libraryDoubanSearch: (q: string, kind?: string, year?: string) => {
    const params = new URLSearchParams({ q });
    if (kind) params.set('kind', kind);
    if (year) params.set('year', year);
    return request<import('./library-client').LibraryDoubanSearchResponse>(
      `/api/library/douban/search?${params.toString()}`
    );
  },

  /** 手动关联媒体库条目到所选的豆瓣词条（subjectId 为豆瓣条目 id） */
  libraryDoubanLink: (itemId: string, subjectId: string) =>
    request<import('./library-client').LibraryDoubanLinkResponse>('/api/library/douban/link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ itemId, subjectId }),
    }),

  /** 让服务端按片名 / 年份 / 类型重新自动匹配豆瓣词条并关联 */
  libraryDoubanAuto: (payload: { itemId: string; title: string; year?: string; kind?: string }) =>
    request<import('./library-client').LibraryDoubanLinkResponse>('/api/library/douban/link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  /** 解除媒体库条目的豆瓣关联（记入手动解除名单，自动匹配不再覆盖） */
  libraryDoubanUnlink: (itemId: string) =>
    request<{ ok: boolean }>(`/api/library/douban/link?itemId=${encodeURIComponent(itemId)}`, {
      method: 'DELETE',
    }),

  /** 删除媒体库内容：scope=item 删整条（电影文件 / 整部剧目录），scope=episode 只删某一集 */
  libraryDeleteMedia: (payload: import('./library-client').LibraryDeleteRequest) =>
    request<import('./library-client').LibraryDeleteResponse>('/api/library/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  libraryCreateTask: (payload: import('./library-client').LibraryTaskRequest) =>
    request<{ task: import('./library-client').LibraryTask }>('/api/library/tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  /** 批量创建入库任务（一次入库整部剧集/综艺的多集） */
  libraryCreateBatch: (payload: import('./library-client').LibraryBatchRequest) =>
    request<{ tasks: import('./library-client').LibraryTask[] }>('/api/library/tasks/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  /**
   * 解析某部影片/某几集的媒体库缓存地址（POST /api/library/playable）。
   * 命中返回 { 集号: '/api/library/file?path=...' }，未命中为空对象。
   */
  libraryPlayable: (payload: {
    titles: string[];
    season?: number;
    episodes?: Array<number | { episode: number; url?: string }>;
    url?: string;
  }) =>
    request<{ enabled: boolean; byEpisode: Record<string, string>; matched: number; active?: boolean }>(
      '/api/library/playable',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    ),

  /**
   * 媒体库本地文件探测（HEAD）：判断某个已入库文件是否仍在媒体库中。
   * 播放页用它做「文件被删/移走时回退源站」的兜底；不抛错，只返回是否可用。
   */
  libraryFileAvailable: async (fileUrl: string, signal?: AbortSignal): Promise<boolean> => {
    try {
      const res = await fetch(fileUrl, { method: 'HEAD', signal });
      if (res.status === 401) throwForAuthStatus(res);
      return res.ok;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') throw err;
      return false;
    }
  },

  /** 取消运行中/排队中的任务 */
  libraryCancelTask: (id: string) =>
    request<{ task: import('./library-client').LibraryTask }>(`/api/library/tasks/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  /** 删除任务记录 */
  libraryPurgeTask: (id: string) =>
    request<{ success: boolean }>(`/api/library/tasks/${encodeURIComponent(id)}?purge=1`, {
      method: 'DELETE',
    }),

  /** 清空全部已完成任务记录（不删媒体库文件，20261228） */
  libraryClearCompletedTasks: () =>
    request<{ success: boolean; removed: number }>('/api/library/tasks/clear-completed', {
      method: 'DELETE',
    }),

  libraryRetryTask: (id: string) =>
    request<{ task: import('./library-client').LibraryTask }>(
      `/api/library/tasks/${encodeURIComponent(id)}/retry`,
      { method: 'POST' }
    ),

  /** 修改运行时入库设置（并发数 1-10 / 自动补海报开关）；写盘并立即生效 */
  libraryUpdateSettings: (payload: { concurrency?: number; autoPosterFill?: boolean }) =>
    request<{ concurrency: number; running: number; autoPosterFill: boolean; min: number; max: number }>(
      '/api/library/settings',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    ),

  /** 存量媒体库文件「重建播放索引」（fMP4 → 标准 MP4）：查询进度 */
  libraryReindexStatus: () =>
    request<{ state: import('./library-client').LibraryReindexState }>('/api/library/reindex'),

  /** 启动存量文件重建播放索引（幂等，已在运行返回当前进度） */
  libraryStartReindex: () =>
    request<{ state: import('./library-client').LibraryReindexState }>('/api/library/reindex', {
      method: 'POST',
    }),

  /** 取消正在进行的索引重建（当前文件清理临时文件） */
  libraryCancelReindex: () =>
    request<{ state: import('./library-client').LibraryReindexState }>('/api/library/reindex', {
      method: 'DELETE',
    }),

  /** 按片名补海报：查询进度 */
  libraryPosterFillStatus: () =>
    request<{ state: import('./library-client').LibraryPosterFillState }>('/api/library/posters'),

  /** 启动按片名补海报（幂等）；force=true 时连已有本地封面的条目也重新抓（覆盖） */
  libraryStartPosterFill: (payload?: { force?: boolean }) =>
    request<{ state: import('./library-client').LibraryPosterFillState }>('/api/library/posters', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload ?? {}),
    }),

  /** 取消正在进行的补海报 */
  libraryCancelPosterFill: () =>
    request<{ state: import('./library-client').LibraryPosterFillState }>('/api/library/posters', {
      method: 'DELETE',
    }),

  /** 订阅追更列表 */
  librarySubscriptions: () =>
    request<{ subscriptions: import('./library-client').LibrarySubscription[] }>('/api/library/subscriptions'),

  /** 创建订阅：当前集先入队，后续新集由后台每小时检查自动入库 */
  libraryCreateSubscription: (payload: import('./library-client').LibrarySubscriptionRequest) =>
    request<{
      subscription: import('./library-client').LibrarySubscription;
      created: { episodes: number[] };
    }>('/api/library/subscriptions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  /** 取消订阅（只删订阅记录，已入队/已入库的内容不受影响） */
  libraryRemoveSubscription: (id: string) =>
    request<{ success: boolean }>(`/api/library/subscriptions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  /** 立即检查单条订阅：拉上游最新集列表，新集入队 */
  libraryCheckSubscription: (id: string) =>
    request<{ subscription: import('./library-client').LibrarySubscription; added: number[] }>(
      `/api/library/subscriptions/${encodeURIComponent(id)}/check`,
      { method: 'POST' }
    ),

  /** 立即检查全部订阅（20261229 起顺带自动重试失败任务，retried/switched 为本轮重试/换源数） */
  libraryCheckSubscriptions: () =>
    request<{ checked: number; added: number; failed: number; retried?: number; switched?: number }>(
      '/api/library/subscriptions/check',
      {
        method: 'POST',
      }
    ),

  /** —— 服务端预置源（热更新，对所有访问者生效） —— */

  /** 读取服务端当前生效的源 + 存储位置与来源（热更新文件 / .env） */
  getSourcesConfig: () =>
    request<{
      sources: SourceConfig[];
      origin: 'file' | 'env';
      filePath: string;
      fileActive: boolean;
      savedAt: number | null;
      envSources: SourceConfig[];
      keywords: string[];
    }>('/api/sources'),

  /** 保存源列表：写入 data/sources.json，即时生效，无需重启 */
  saveSources: (sources: SourceConfig[]) =>
    request<{ ok: boolean; count: number; savedAt: number; sources: SourceConfig[] }>('/api/sources', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sources }),
    }),

  /** 健康探测：识别忽略搜索参数的假活源 */
  probeSources: () =>
    request<{
      reports: {
        sourceKey: string;
        sourceName: string;
        url: string;
        verdict: 'healthy' | 'ignores-keyword' | 'no-relevance' | 'unreachable' | 'empty';
        summary: string;
        identicalAcrossKeywords: boolean;
        keywords: { keyword: string; ok: boolean; count: number; relevant: number; sample: string[]; error?: string }[];
        ms: number;
        checkedAt: number;
      }[];
      keywords: string[];
      badCount: number;
    }>('/api/sources', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'probe' }),
    }),

  /** 删除热更新文件，回退到 .env 的 DEFAULT_SOURCES */
  resetSources: () =>
    request<{ ok: boolean; sources: SourceConfig[]; origin: 'file' | 'env' }>('/api/sources', {
      method: 'DELETE',
    }),

  /** —— 直播 / IPTV —— */

  /** 拉取并解析 M3U 订阅；force=1 跳过服务端缓存 */
  livePlaylist: (url: string, force = false, signal?: AbortSignal) => {
    const sp = new URLSearchParams({ url });
    if (force) sp.set('force', '1');
    return request<LivePlaylistResponse>(`/api/live/playlist?${sp.toString()}`, { signal });
  },

  /**
   * 查询某频道的节目单（服务端缓存 6h）。
   * name 为台名（可选）：服务端在 tvg-id 无法命中时会按台名归一化匹配
   * （如 51zmt 的数字 channel id 与 M3U 的 tvg-id 不一致）。
   */
  liveEpg: (epgUrl: string, tvgId: string, force = false, signal?: AbortSignal, name?: string) => {
    const sp = new URLSearchParams({ url: epgUrl, channel: tvgId });
    if (name) sp.set('name', name);
    if (force) sp.set('force', '1');
    return request<LiveEpgResponse>(`/api/live/epg?${sp.toString()}`, { signal });
  },

  /** 直播订阅探活：以拉取解析耗时与频道数衡量可用性 */
  liveTest: async (url: string) => {
    const start = performance.now();
    try {
      const playlist = await api.livePlaylist(url, true);
      return { ok: true, ms: Math.round(performance.now() - start), count: playlist.channels.length, error: undefined as string | undefined };
    } catch (err) {
      return { ok: false, ms: Math.round(performance.now() - start), count: 0, error: err instanceof Error ? err.message : '失败' };
    }
  },

  /** 订阅导出（.m3u）下载地址 */
  liveExportUrl: (url: string) => {
    const sp = new URLSearchParams({ url, format: 'm3u' });
    return `/api/live/playlist?${sp.toString()}`;
  },

  /** 批量测活：分片级探测频道可达性与延迟（单批最多 50 条） */
  liveProbe: (urls: string[], signal?: AbortSignal) =>
    request<{ results: LiveProbeResult[] }>(
      '/api/live/probe',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ urls }),
        signal,
      }
    ),

  /**
   * 流式测活：服务端以 NDJSON 逐条推送（命中缓存的立即返回），
   * 结果边测边回调，列表状态点可以边测边亮。
   */
  liveProbeStream: async (
    urls: string[],
    onResult: (result: LiveProbeResult) => void,
    signal?: AbortSignal
  ): Promise<void> => {
    const res = await fetch('/api/live/probe?stream=1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls }),
      signal,
    });
    throwForAuthStatus(res);
    if (!res.ok || !res.body) throw new ApiError(`请求失败 (${res.status})`, res.status);

    await consumeNdjson<LiveProbeResult>(res, onResult);
  },
};

export interface SearchFailure {
  sourceKey: string;
  error: string;
  timedOut?: boolean;
}

/** 聚合搜索流式消费：逐源回调 + 最终聚合结果（NDJSON 行协议，同 liveProbeStream） */
async function searchStream(
  wd: string,
  sources: SourceConfig[],
  filterAdult: boolean,
  onSource: (outcome: SourceSearchOutcome) => void,
  signal?: AbortSignal
): Promise<SearchResponse> {
  const res = await fetch('/api/search?stream=1', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ wd, sources, filterAdult }),
    signal,
  });
    throwForAuthStatus(res);
    if (!res.ok || !res.body) throw new ApiError(`请求失败 (${res.status})`, res.status);

    // done 事件缺失（流被截断）时退化为空结果，不让整次搜索报错
    let final: SearchResponse = { list: [], failures: [] };
    await consumeNdjson<SearchStreamEvent>(res, (event) => {
      if (event.type === 'source') {
        onSource(event);
      } else if (event.type === 'done') {
        final = { list: event.list, failures: event.failures };
      }
    });
    return final;
  }

export type { SearchResponse, SearchResultItem };
