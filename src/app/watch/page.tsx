'use client';

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { api, STATUS_QUERY_KEY } from '@/lib/client-api';
// 播放器（artplayer + hls.js）按需加载：拆出独立 chunk，不占首屏 First Load JS
const PlayerShell = dynamic(() => import('@/components/player-shell').then((m) => m.PlayerShell), {
  ssr: false,
  loading: () => (
    <div className="w-full h-full flex items-center justify-center">
      <Spinner size="lg" />
    </div>
  ),
});
import { EmptyState, LoadingState, Spinner } from '@/components/states';
import { SwitchSourceModal } from '@/components/switch-source';
import { SkipMarkPanel } from '@/components/skip-mark-panel';
import {
  endingTailSeconds,
  skipMarkKey,
  validateSegment,
  withEndingTail,
  type SkipSegment,
} from '@/lib/skip-marks';
import type { PlayerSkipApi } from '@/components/player-shell';
import { useToast } from '@/components/toast';
import { enqueueDownload } from '@/components/download-manager';
import { LibraryDialog } from '@/components/library-dialog';
import { Icon } from '@/components/icon';
import { useAuth } from '@/components/auth';
import { resolveSource, useAppStore } from '@/lib/store';
import { isDirectMediaUrl } from '@/lib/library-match';
import { isLibraryTranscodeUrl } from '@/lib/library-transcode';
import {
  LIBRARY_PLAYBACK_SOURCE_KEY,
  findLibraryBrowseItemByEpisodeUrl,
  groupLibraryEpisodesBySeason,
  normalizeLibraryBrowseResponse,
  resolveLibraryEpisodeIndex,
} from '@/lib/library-browse-client';
import type { AuthStatusResponse } from '@/lib/types';
import { qualityKey } from '@/lib/quality';
import {
  clearProgress,
  progressKeyOf,
  saveProgress,
  updateHistoryProgress,
  upsertHistory,
  db,
} from '@/lib/db';
import { cn, formatTime } from '@/lib/utils';

/**
 * 播放页（唯一入口，替代旧版 watch.html → player.html 跳转链）。
 * 状态全部由 URL 驱动：/watch?source=xx&id=..&index=..&title=..
 * 集数列表由服务端详情接口获取；进度与历史走 IndexedDB。
 */
export default function WatchPage() {
  return (
    <Suspense>
      <WatchContent />
    </Suspense>
  );
}

function WatchContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const store = useAppStore();
  const { verified } = useAuth();
  const { toast } = useToast();

  const sourceKey = searchParams.get('source') || '';
  const vodId = searchParams.get('id') || '';
  /** 媒体库内播放模式：/library 页点条目后进入（不查点播详情、不做缓存替换、隐藏下载/入库/换源） */
  const isLibrarySource = sourceKey === LIBRARY_PLAYBACK_SOURCE_KEY;
  // 库内播放：历史记录重进时可能只有 id（文件地址），没有 url 参数时用 id 兜底
  // 方案 C：媒体库地址可能是直连 /api/library/file 或转码 /api/library/transcode.m3u8
  const directUrl =
    searchParams.get('url') ||
    (isLibrarySource && /^\/api\/library\/(?:file\?|transcode\.m3u8\?)/.test(vodId) ? vodId : '');
  const titleParam = searchParams.get('title') || '';
  const indexParam = parseInt(searchParams.get('index') || '0', 10) || 0;
  /** URL 是否显式带了 index 参数（缺省时库内播放按文件地址反查当前集下标） */
  const hasIndexParam = searchParams.has('index');
  /** 库内播放的当前集号兜底（1 起，来自 /library 传的 ep 参数；条目不在 browse 列表时用） */
  const libraryEpisodeParam = parseInt(searchParams.get('ep') || '1', 10) || 1;

  const [reversed, setReversed] = useState(false);
  const [switchOpen, setSwitchOpen] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [skipPanelOpen, setSkipPanelOpen] = useState(false);
  // 播放器对外暴露的精确时间读取接口（「记录当前」用），随播放器卸载置空
  const playerApiRef = useRef<PlayerSkipApi | null>(null);
  // 播放框：小屏「跳过标记」抽屉要按它的底边算剩余高度，避免压住画面
  const playerFrameRef = useRef<HTMLDivElement | null>(null);
  const [sheetMaxHeight, setSheetMaxHeight] = useState<number | undefined>(undefined);

  useEffect(() => {
    if (!skipPanelOpen) return;
    const measure = () => {
      // 桌面端抽屉贴右侧、整屏高，不受播放器位置影响
      if (window.matchMedia('(min-width: 1024px)').matches) {
        setSheetMaxHeight(undefined);
        return;
      }
      const box = playerFrameRef.current?.getBoundingClientRect();
      if (!box) {
        setSheetMaxHeight(undefined);
        return;
      }
      const viewport = window.visualViewport?.height ?? window.innerHeight;
      const room = viewport - box.bottom - 12;
      // 不超过视口 60%；矮窗下最多压到 160px，再小就没法用了
      setSheetMaxHeight(Math.round(Math.max(160, Math.min(viewport * 0.6, room))));
    };
    measure();
    // 只在打开与尺寸变化时测：跟着滚动实时改高度会让抽屉边滚边长，很晃
    window.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('resize', measure);
      window.visualViewport?.removeEventListener('resize', measure);
    };
  }, [skipPanelOpen]);

  const source = resolveSource(
    store,
    sourceKey,
    isLibrarySource
      ? { url: 'https://library.local', name: '媒体库' }
      : {
          url: searchParams.get('sourceUrl') || undefined,
          detail: searchParams.get('detail') || undefined,
        }
  );

  // 详情查询：无 id（纯直连链接分享）或媒体库播放（本地文件没有点播详情）时跳过
  const detailQuery = useQuery({
    queryKey: ['detail', sourceKey, vodId, source?.url],
    queryFn: ({ signal }) => api.detail(vodId, source!, signal),
    enabled: Boolean(source && vodId && verified && !isLibrarySource),
    staleTime: 5 * 60_000,
  });

  // —— 媒体库内播放：从 /api/library/browse 取回所属条目的完整剧集列表 ——
  // 库内播放没有点播详情（detailQuery 被禁用），集列表只能来自媒体库浏览索引；
  // 没有这份列表时 episodes 恒为空，播放器上的上一集/下一集永远不会可用。
  // queryKey 与 /library 页一致，从媒体库页跳过来时直接复用缓存，不额外发请求。
  const libraryBrowseQuery = useQuery({
    queryKey: ['library-browse'],
    queryFn: ({ signal }) => api.libraryBrowse(signal),
    enabled: Boolean(verified && isLibrarySource && (vodId || directUrl)),
    staleTime: 15_000,
    select: normalizeLibraryBrowseResponse,
  });
  const libraryBrowseItems = useMemo(() => libraryBrowseQuery.data?.items ?? [], [libraryBrowseQuery.data]);
  const libraryItem = useMemo(
    () => (isLibrarySource ? findLibraryBrowseItemByEpisodeUrl(libraryBrowseItems, directUrl) : null),
    [isLibrarySource, libraryBrowseItems, directUrl]
  );
  const libraryBrowseEpisodes = useMemo(() => libraryItem?.episodes ?? [], [libraryItem]);

  const episodes = useMemo(
    () => (isLibrarySource ? libraryBrowseEpisodes.map((ep) => ep.url) : detailQuery.data?.episodes ?? []),
    [isLibrarySource, libraryBrowseEpisodes, detailQuery.data]
  );
  const episodesLoading = isLibrarySource ? libraryBrowseQuery.isLoading : detailQuery.isLoading;
  const videoTitle = titleParam || libraryItem?.title || detailQuery.data?.videoInfo?.title || '未知视频';

  /** 当前集在剧集列表中的下标：库内播放优先用 URL 的 index，缺失/越界时按文件地址反查 */
  const currentIndex = useMemo(() => {
    if (isLibrarySource) {
      // 列表还没回来时先用 URL 的 index，避免进度恢复用错集的下标
      if (libraryBrowseEpisodes.length === 0) return Math.max(indexParam, 0);
      return resolveLibraryEpisodeIndex(libraryBrowseEpisodes, {
        url: directUrl,
        index: indexParam,
        hasIndex: hasIndexParam,
      });
    }
    if (episodes.length > 0) return Math.min(Math.max(indexParam, 0), episodes.length - 1);
    return indexParam;
  }, [isLibrarySource, libraryBrowseEpisodes, directUrl, indexParam, hasIndexParam, episodes.length]);

  /** 库内播放当前集的真实集号（1 起；电影为 1） */
  const libraryEpisode = libraryBrowseEpisodes[currentIndex]?.episode ?? libraryEpisodeParam;
  /** 库内播放当前集所属季目录名（多季时用于标题与侧栏高亮） */
  const librarySeasonDir = isLibrarySource ? libraryBrowseEpisodes[currentIndex]?.seasonDir : undefined;

  /** 页面标题：剧集/综艺多集时拼「第N集」（库内播放按当前集的真实集号；多季时带季目录名） */
  const displayTitle =
    isLibrarySource && librarySeasonDir
      ? `${videoTitle} ${librarySeasonDir} 第${libraryEpisode}集`
      : isLibrarySource && libraryEpisode > 1
        ? `${videoTitle} 第${libraryEpisode}集`
        : videoTitle;

  // 当前播放地址：库内播放取剧集列表里的当前集（列表未就绪时退回 URL 里的文件地址）；
  // 其它模式优先取剧集列表中的当前集，其次直连 URL 参数
  const currentUrl = useMemo(() => {
    if (isLibrarySource) {
      return libraryBrowseEpisodes[currentIndex]?.url || directUrl;
    }
    if (episodes.length > 0) {
      const idx = Math.min(Math.max(indexParam, 0), episodes.length - 1);
      return episodes[idx] || directUrl;
    }
    return directUrl;
  }, [isLibrarySource, libraryBrowseEpisodes, currentIndex, directUrl, episodes, indexParam]);

  // —— 媒体库缓存（已入库的集视为缓存，播放时自动优先调用） ——
  // 服务端是否启用入库：与全站共用 /api/status 缓存，不额外发请求
  const statusQuery = useQuery({
    queryKey: STATUS_QUERY_KEY,
    queryFn: () => api.status(),
  });
  const libraryEnabled = Boolean((statusQuery.data as AuthStatusResponse | undefined)?.libraryEnabled);

  // 用于匹配的片名：详情标题（入库用的就是它）与标题参数（可能带后缀/别名）
  const cacheTitles = useMemo(() => {
    const list = [detailQuery.data?.videoInfo?.title, titleParam]
      .map((t) => (typeof t === 'string' ? t.trim() : ''))
      .filter(Boolean);
    return Array.from(new Set(list));
  }, [detailQuery.data?.videoInfo?.title, titleParam]);

  // 一次请求解析全部剧集的媒体库缓存地址（服务端合并任务记录 + 媒体库目录索引）
  const playableQuery = useQuery({
    queryKey: ['library-playable', cacheTitles.join('|'), episodes.length, episodes[0] ?? '', episodes[episodes.length - 1] ?? '', directUrl],
    queryFn: () =>
      api.libraryPlayable({
        titles: cacheTitles,
        season: 1,
        episodes: episodes.length > 0 ? episodes.map((url, i) => ({ episode: i + 1, url })) : [],
        url: directUrl || undefined,
      }),
    enabled: Boolean(
      verified && libraryEnabled && !isLibrarySource && cacheTitles.length > 0 && (episodes.length > 0 || directUrl)
    ),
    staleTime: 15_000,
    // 该片还有入库任务在下载：每 4 秒刷新，下载完成的那一集自动切到媒体库缓存
    refetchInterval: (query) => (query.state.data?.active ? 4000 : false),
  });
  const playableByEpisode = useMemo(
    () => playableQuery.data?.byEpisode ?? {},
    [playableQuery.data]
  );

  // 无剧集列表（纯直连链接）时：按当前直连地址/片名找是否已入库
  const directLibraryUrl = useMemo(() => {
    if (!libraryEnabled || isLibrarySource || episodes.length > 0 || !directUrl) return null;
    return playableByEpisode['1'] ?? null;
  }, [libraryEnabled, isLibrarySource, episodes.length, directUrl, playableByEpisode]);

  // 当前集命中的媒体库文件地址（仅在服务端启用入库且非库内播放时才有值）
  const libraryUrlForCurrent = useMemo(() => {
    if (isLibrarySource) return null;
    if (episodes.length > 0) return playableByEpisode[String(currentIndex + 1)] ?? null;
    return directLibraryUrl;
  }, [isLibrarySource, episodes.length, playableByEpisode, currentIndex, directLibraryUrl]);

  // 缓存文件是否还在：入库后文件可能被手动删除/移动，这里 HEAD 探测一次，不在则回退源站
  const libraryProbe = useQuery({
    queryKey: ['library-file-available', libraryUrlForCurrent],
    queryFn: ({ signal }) => api.libraryFileAvailable(libraryUrlForCurrent!, signal),
    enabled: Boolean(verified && libraryUrlForCurrent),
    staleTime: 0,
    retry: false,
  });
  // 探测未返回时先用缓存（乐观），返回 false 立即回退源站
  const libraryCacheUrl =
    libraryUrlForCurrent && libraryProbe.data !== false ? libraryUrlForCurrent : null;
  /** 源站播放自动命中媒体库缓存 */
  const isLibraryPlayback = Boolean(libraryCacheUrl);
  /** 当前是媒体库内播放（/library 进来的本地文件） */
  const isLibraryOnlyPlayback = isLibrarySource && Boolean(currentUrl);
  /** 展示「媒体库」徽标（两种媒体库播放都算） */
  const showLibraryBadge = isLibraryPlayback || isLibraryOnlyPlayback;
  // 实际交给播放器的地址：命中媒体库缓存则播本地文件，否则播源站 / 库内直连
  const playbackUrl = libraryCacheUrl || currentUrl;

  // 剧集列表角标：已入库（有缓存）的集
  const libraryCachedSet = useMemo(() => {
    const set = new Set<number>();
    for (const key of Object.keys(playableByEpisode)) {
      const n = parseInt(key, 10);
      if (Number.isFinite(n) && n >= 1) set.add(n - 1);
    }
    return set;
  }, [playableByEpisode]);

  // 跳过片段按剧名记忆：换集不变，换源到同名资源也能命中。
  // 标题缺失（直连链接）时退回 source:vodId，至少保证本源本片可用。
  const skipMarkFallback = `${sourceKey}:${vodId || currentUrl}`;
  const markKey = useMemo(
    () => skipMarkKey(videoTitle, skipMarkFallback),
    [videoTitle, skipMarkFallback]
  );
  const skipMark = store.skipMarks[markKey];
  const markedCount = skipMark?.segments.length ?? 0;

  // 中段两步态的起点：页面层持有，面板按钮与 Shift+S/E 共用同一份状态
  const [pendingStart, setPendingStart] = useState<number | null>(null);
  // 换集清空中段两步态：起点属于上一集，不能和新集的位置拼成区间
  useEffect(() => setPendingStart(null), [sourceKey, vodId, currentIndex]);

  const goEpisode = useCallback(
    (index: number) => {
      const sp = new URLSearchParams(searchParams.toString());
      sp.set('index', String(index));
      sp.set('url', episodes[index] || directUrl);
      // 库内播放换集时同步真实集号（标题用）；id 保持进入该剧时的文件地址不变，
      // 这样整部剧在观看历史里仍是一条记录、进度按集下标分别记录
      if (isLibrarySource) {
        const ep = libraryBrowseEpisodes[index];
        if (ep) sp.set('ep', String(ep.episode));
      }
      sp.delete('position');
      router.replace(`/watch?${sp.toString()}`, { scroll: false });
    },
    [router, searchParams, episodes, directUrl, isLibrarySource, libraryBrowseEpisodes]
  );

  // 进度恢复优先级：URL position 参数 > IndexedDB 记录
  const getRestorePosition = useCallback(async () => {
    const urlPos = parseInt(searchParams.get('position') || '0', 10) || 0;
    if (urlPos > 0) return urlPos;
    if (!vodId) return 0;
    const entry = await db.progress.get(progressKeyOf(sourceKey, vodId, currentIndex));
    return entry?.position ?? 0;
  }, [searchParams, sourceKey, vodId, currentIndex]);

  // 写入观看历史（进入页面即记录，进度后续增量更新）；库内播放同样记录（sourceKey=library）
  useEffect(() => {
    if (!verified || !sourceKey || !currentUrl) return;
    const timer = setTimeout(() => {
      upsertHistory({
        sourceKey,
        sourceUrl: source?.url,
        vodId: vodId || currentUrl,
        title: videoTitle,
        pic: detailQuery.data?.videoInfo?.cover,
        episodeIndex: currentIndex,
        totalEpisodes: episodes.length,
        playbackPosition: 0,
        duration: 0,
        timestamp: Date.now(),
      }).catch(() => {});
    }, 2000);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [verified, sourceKey, vodId, currentIndex, videoTitle, currentUrl]);

  // 播放中与暂停时的进度落盘逻辑一致，共用同一回调
  const handleProgress = useCallback(
    (position: number, duration: number) => {
      if (vodId) {
        saveProgress(sourceKey, vodId, currentIndex, position, duration).catch(() => {});
        updateHistoryProgress(sourceKey, vodId || currentUrl, position, duration).catch(() => {});
      }
    },
    [sourceKey, vodId, currentIndex, currentUrl]
  );

  // 自动连播的 800ms 延迟切集要在卸载时取消，避免离开页面后跳转
  const autoNextTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (autoNextTimer.current) clearTimeout(autoNextTimer.current);
  }, []);

  const handleEnded = useCallback(() => {
    if (vodId) clearProgress(sourceKey, vodId, currentIndex).catch(() => {});
    if (store.autoplayNext && currentIndex < episodes.length - 1) {
      autoNextTimer.current = setTimeout(() => goEpisode(currentIndex + 1), 800);
    }
  }, [store.autoplayNext, currentIndex, episodes.length, goEpisode, sourceKey, vodId]);

  // 快捷键（Shift+I/O/S/E）记录片段：校验后写入
  const handleRecordSegment = useCallback(
    (raw: SkipSegment) => {
      const duration = playerApiRef.current?.getDuration() ?? 0;
      const existing = useAppStore.getState().skipMarks[markKey]?.segments ?? [];
      // 与面板同一套规则：片尾写入前先换算成「距结尾多长」，跨集才能各自倒算起点
      const segment = withEndingTail(raw, duration);
      const error = validateSegment(segment, duration, existing);
      if (error) {
        toast(error, 'error');
        return;
      }
      useAppStore.getState().setSkipMark(markKey, [...existing, segment]);
      const label =
        segment.type === 'opening' ? '片头结束' : segment.type === 'ending' ? '片尾开始' : '中段片段';
      const tail = endingTailSeconds(segment);
      // 中段命中时的表现取决于全局「自动跳过片段」，记完就说清楚，避免"标了却没反应"
      const hint =
        segment.type === 'middle'
          ? useAppStore.getState().autoSkipSegments
            ? '，命中时将自动跳过'
            : '，命中时显示跳过按钮'
          : segment.type === 'ending' && tail !== null
            ? `，最后 ${formatTime(tail)} 会被跳过（各集按本集时长倒算起点）`
            : '';
      toast(`已记录${label}${hint}`, 'success');
    },
    [markKey, toast]
  );

  // Alt+←/→ 集数切换快捷键
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!e.altKey) return;
      if (e.key === 'ArrowLeft' && currentIndex > 0) {
        e.preventDefault();
        goEpisode(currentIndex - 1);
      } else if (e.key === 'ArrowRight' && currentIndex < episodes.length - 1) {
        e.preventDefault();
        goEpisode(currentIndex + 1);
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [currentIndex, episodes.length, goEpisode]);

  const orderedEpisodes = reversed ? [...episodes].map((_, i) => episodes.length - 1 - i) : episodes.map((_, i) => i);

  /**
   * 库内播放：剧集侧栏按季分组（20270101）。
   * 每个分组保留该季各集的全局下标（realIndex），与 orderedEpisodes 顺序一致
   * （倒序时组内集与季组同时反转；非库内播放无分组）。
   */
  const librarySeasonGroups = useMemo(() => {
    if (!isLibrarySource) return null;
    const groups = groupLibraryEpisodesBySeason(libraryBrowseEpisodes);
    if (groups.length <= 1) return null;
    const ordered = reversed ? [...groups].reverse() : groups;
    return ordered.map((g) => ({
      ...g,
      episodes: reversed ? [...g.episodes].reverse() : g.episodes,
    }));
  }, [isLibrarySource, libraryBrowseEpisodes, reversed]);
  const showLibrarySeasonGroups = Boolean(librarySeasonGroups && librarySeasonGroups.length > 1);
  /** 侧栏用：按当前排序展开的全局下标序列（分组展示与平铺共用同一顺序） */
  const orderedEpisodeIndices = useMemo(() => {
    if (!showLibrarySeasonGroups || !librarySeasonGroups) return orderedEpisodes;
    return librarySeasonGroups.flatMap((g) => g.episodes.map((x) => x.index));
  }, [showLibrarySeasonGroups, librarySeasonGroups, orderedEpisodes]);

  // 首次渲染先等入库任务拉完：否则播放器会先用源站地址起播、任务到达后又切到缓存地址重启一次。
  // 一旦播放器已经挂载过，后续任务列表刷新/状态晚到都不得再把播放器卸载重建（会黑屏丢进度）。
  const libraryResolving =
    (statusQuery.isLoading && !isLibrarySource) ||
    (Boolean(libraryEnabled) &&
      !isLibrarySource &&
      cacheTitles.length > 0 &&
      (episodes.length > 0 || Boolean(directUrl)) &&
      playableQuery.isLoading);
  const [playerMounted, setPlayerMounted] = useState(false);
  useEffect(() => {
    if ((currentUrl || playbackUrl) && !libraryResolving) setPlayerMounted(true);
  }, [currentUrl, playbackUrl, libraryResolving]);
  const waitLibrary = libraryResolving && !playerMounted;

  if (!verified) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <p className="text-faint text-sm">等待访问验证...</p>
      </div>
    );
  }

  if (!source) {
    return (
      <div className="min-h-screen flex items-center justify-center px-4">
        <div className="text-center max-w-md">
          <h1 className="text-content font-medium mb-2">点播源不存在</h1>
          <p className="text-sm text-muted mb-4">
            该视频来自点播源「{sourceKey}」，但它可能已被删除。请在设置中重新添加后重试。
          </p>
          <Link href="/" className="btn-primary">返回首页</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col">
      <header className="sticky top-0 z-40 bg-surface/90 backdrop-blur border-b border-line">
        <div className="max-w-7xl mx-auto px-3 sm:px-4 h-14 flex items-center gap-1.5 sm:gap-3">
          <BackButton />
          <HomeButton />
          <div className="min-w-0">
            <h1 className="text-sm font-medium text-content truncate">{displayTitle}</h1>
            <p className="text-xs text-faint">
              {source.name}
              {episodes.length > 0 &&
                ` · 第 ${isLibrarySource ? libraryEpisode : currentIndex + 1}/${episodes.length} 集`}
              {showLibraryBadge && (
                <span className="ml-1.5 inline-flex items-center rounded bg-success/15 px-1.5 py-px text-[10px] text-success align-middle" title="正在播放媒体库里的本地文件">
                  媒体库缓存
                </span>
              )}
            </p>
          </div>
          <div className="ml-auto flex items-center gap-1.5 sm:gap-2 shrink-0">
            {!isLibrarySource && (
              <>
                <button
                  className="btn-ghost btn-sm"
                  onClick={() => {
                    if (!currentUrl) return;
                    enqueueDownload({
                      url: currentUrl,
                      // 多集才带集数后缀；单集影片（含电影）文件名就是纯标题
                      title: `${videoTitle}${episodes.length > 1 ? ` 第${currentIndex + 1}集` : ''}`,
                      format: 'MP4',
                    });
                    // 「已加入下载队列」由 DownloadManager 在真正入队后提示：
                    // 这里先提示的话，用户随后取消保存位置会出现「已加入→已取消」的矛盾
                  }}
                >
                  {/* 手机上顶栏放不下完整按钮：只留图标，aria-label 保证可访问性 */}
                  <Icon name="download" className="w-4 h-4 sm:hidden" />
                  <span className="hidden sm:inline">下载本集</span>
                  <span className="sr-only sm:hidden">下载本集</span>
                </button>
                <button
                  className="btn-ghost btn-sm"
                  disabled={!currentUrl}
                  onClick={() => setLibraryOpen(true)}
                  title="把当前这一集下载到 Jellyfin 媒体库"
                >
                  {/* 手机上顶栏放不下完整按钮：只留图标，aria-label 保证可访问性 */}
                  <Icon name="archive" className="w-4 h-4 sm:hidden" />
                  <span className="hidden sm:inline">入库</span>
                  <span className="sr-only sm:hidden">入库</span>
                </button>
                <button className="btn-ghost btn-sm" onClick={() => setSwitchOpen(true)}>
                  切换资源
                </button>
              </>
            )}
            {isLibrarySource && (
              <span className="hidden sm:inline text-xs text-faint">本地文件直接播放</span>
            )}
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 py-4">
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_300px] gap-4">
          <div>
            <div ref={playerFrameRef} className="aspect-video bg-black rounded-lg overflow-hidden">
              {((currentUrl || playbackUrl) && !waitLibrary) ? (
                <PlayerShell
                  url={playbackUrl}
                  fallbackUrl={isLibraryPlayback ? currentUrl : undefined}
                  title={displayTitle}
                  adFilter={store.adFilter}
                  autoplayNext={store.autoplayNext}
                  skipMark={skipMark}
                  autoSkipSegments={store.autoSkipSegments}
                  volumeBoost={store.volumeBoost}
                  miniProgressBar={store.miniProgressBar}
                  pendingStart={pendingStart}
                  onPendingStart={setPendingStart}
                  onPlayerApi={(api) => { playerApiRef.current = api; }}
                  onRecordSegment={handleRecordSegment}
                  episodeKey={`${sourceKey}:${vodId}:${currentIndex}`}
                  nextUrl={
                    !isLibrarySource &&
                    currentIndex + 1 < episodes.length &&
                    !playableByEpisode[String(currentIndex + 2)] &&
                    !isDirectMediaUrl(episodes[currentIndex + 1]) &&
                    !isLibraryTranscodeUrl(episodes[currentIndex + 1])
                      ? episodes[currentIndex + 1]
                      : undefined
                  }
                  nextEpisodeKey={
                    !isLibrarySource && currentIndex + 1 < episodes.length
                      ? `${sourceKey}:${vodId}:${currentIndex + 1}`
                      : undefined
                  }
                  getRestorePosition={getRestorePosition}
                  onTimeUpdate={handleProgress}
                  onPause={handleProgress}
                  onEnded={handleEnded}
                  hasPrevEpisode={currentIndex > 0}
                  hasNextEpisode={episodes.length > 0 && currentIndex < episodes.length - 1}
                  onPrevEpisode={() => goEpisode(currentIndex - 1)}
                  onNextEpisode={() => goEpisode(currentIndex + 1)}
                  onQuality={(height) => {
                    // 播放实测是最权威的画质来源，回写后搜索列表里该「源 + 影片」直接显示
                    // 库内播放本地文件，画质与点播源无关，不写回
                    if (!sourceKey || !vodId || isLibrarySource) return;
                    useAppStore.getState().setQuality({
                      [qualityKey(sourceKey, vodId)]: { height, from: 'play', timestamp: Date.now() },
                    });
                  }}
                />
              ) : isLibrarySource && libraryBrowseQuery.isLoading ? (
                <div className="w-full h-full flex items-center justify-center">
                  <Spinner size="lg" />
                </div>
              ) : (
                <div className="w-full h-full flex items-center justify-center">
                  {detailQuery.isLoading || waitLibrary ? (
                    <Spinner size="lg" />
                  ) : (
                    <p className="text-faint text-sm">
                      {detailQuery.isError ? '视频加载失败，请尝试其他资源' : '无可用播放地址'}
                    </p>
                  )}
                </div>
              )}
            </div>

            {/* 操作栏（库内播放：无源站上下文，隐藏换集/跳过标记/自动连播） */}
            <div className="flex flex-wrap items-center gap-2 mt-3">
              {showLibraryBadge && (
                <span
                  className="inline-flex items-center gap-1 rounded-md bg-success/15 px-2 py-1 text-xs text-success"
                  title="正在播放媒体库里的本地文件"
                >
                  <Icon name="archive" className="w-3.5 h-3.5" />
                  正在播放媒体库缓存
                </span>
              )}
              {/* 库内播放也能切集：集列表来自 /api/library/browse（单集电影时按钮禁用） */}
              {isLibrarySource && episodes.length > 0 && (
                <>
                  <button
                    className="btn-ghost btn-sm"
                    disabled={currentIndex <= 0}
                    onClick={() => goEpisode(currentIndex - 1)}
                  >
                    上一集
                  </button>
                  <button
                    className="btn-ghost btn-sm"
                    disabled={currentIndex >= episodes.length - 1}
                    onClick={() => goEpisode(currentIndex + 1)}
                  >
                    下一集
                  </button>
                </>
              )}
              {!isLibrarySource && (
                <>
                  <button
                    className="btn-ghost btn-sm"
                    disabled={currentIndex <= 0}
                    onClick={() => goEpisode(currentIndex - 1)}
                  >
                    上一集
                  </button>
                  <button
                    className="btn-ghost btn-sm"
                    disabled={episodes.length === 0 || currentIndex >= episodes.length - 1}
                    onClick={() => goEpisode(currentIndex + 1)}
                  >
                    下一集
                  </button>
                  <button
                    className={cn('btn-ghost btn-sm', skipPanelOpen && 'bg-chip text-content')}
                    aria-expanded={skipPanelOpen}
                    aria-haspopup="dialog"
                    onClick={() => setSkipPanelOpen((v) => !v)}
                    title={
                      markedCount > 0
                        ? `本剧已标记 ${markedCount} 段${skipMark?.enabled === false ? '（本剧跳过已关闭）' : ''}`
                        : '标记片头 / 中段 / 片尾，供本剧各集自动跳过'
                    }
                  >
                    跳过标记{markedCount > 0 ? ` (${markedCount})` : ''}
                    {markedCount > 0 && skipMark?.enabled === false && (
                      <span className="ml-1 inline-block size-1.5 rounded-full bg-faint" aria-label="本剧跳过已关闭" />
                    )}
                  </button>
                  <label className="flex items-center gap-1.5 text-xs text-muted ml-auto cursor-pointer">
                    <input
                      type="checkbox"
                      className="h-3.5 w-3.5 accent-[#2563eb]"
                      checked={store.autoplayNext}
                      onChange={(e) => store.updateSettings({ autoplayNext: e.target.checked })}
                    />
                    自动连播
                  </label>
                </>
              )}
              {isLibrarySource && (
                <Link href="/library" className="btn-ghost btn-sm">
                  返回媒体库
                </Link>
              )}
            </div>

            <SkipMarkPanel
              open={skipPanelOpen}
              onClose={() => setSkipPanelOpen(false)}
              markKey={markKey}
              pendingStart={pendingStart}
              onPendingStart={setPendingStart}
              mobileMaxHeight={sheetMaxHeight}
              getPlayerClock={() => {
                const api = playerApiRef.current;
                if (!api) return null;
                return {
                  currentTime: api.getCurrentTime(),
                  duration: api.getDuration(),
                  seek: (s) => api.seek(s),
                  pause: () => api.pause(),
                  isPaused: () => api.isPaused(),
                };
              }}
            />
          </div>

          {/* 剧集侧栏 */}
          <aside className="bg-surface-raised rounded-lg p-3 h-fit">
            <div className="flex items-center justify-between gap-2 mb-2.5">
              <h2 className="text-sm font-semibold text-content">
                剧集列表{episodes.length > 0 && `（${episodes.length}）`}
              </h2>
              {/* 排列开关紧贴它所作用的列表：放在这里才看得出它管的是这一栏的顺序 */}
              {episodes.length > 1 && (
                <button
                  className="btn-ghost btn-sm shrink-0"
                  onClick={() => setReversed((v) => !v)}
                  aria-label={reversed ? '切换为正序排列' : '切换为倒序排列'}
                  title="调整剧集列表的排列顺序"
                >
                  <Icon
                    name="arrowDown"
                    className={cn('w-3.5 h-3.5 transition-transform', reversed && 'rotate-180')}
                  />
                  {reversed ? '正序排列' : '倒序排列'}
                </button>
              )}
            </div>
            {episodes.length === 0 ? (
              episodesLoading ? (
                <LoadingState />
              ) : isLibrarySource ? (
                <EmptyState variant="plain" title="媒体库中没有这部剧的剧集列表" />
              ) : detailQuery.isError ? (
                <EmptyState variant="plain" title="获取剧集失败" />
              ) : (
                <EmptyState variant="plain" title="暂无剧集信息" />
              )
            ) : showLibrarySeasonGroups && librarySeasonGroups ? (
              <div className="max-h-[65vh] overflow-y-auto scrollbar-thin pr-1 space-y-3">
                {librarySeasonGroups.map((group) => (
                  <div key={group.key}>
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <h3
                        className={cn(
                          'text-xs font-semibold truncate',
                          group.episodes.some((x) => x.index === currentIndex) ? 'text-accent' : 'text-muted'
                        )}
                        title={group.title}
                      >
                        {group.title}
                      </h3>
                      <span className="text-[11px] text-faint shrink-0">{group.episodes.length} 集</span>
                    </div>
                    <div className="grid grid-cols-6 sm:grid-cols-8 lg:grid-cols-4 gap-1.5">
                      {group.episodes.map(({ ep, index: realIndex }) => (
                        <EpisodeButton
                          key={realIndex}
                          index={realIndex}
                          label={String(ep.episode)}
                          title={`${group.title} · 第 ${ep.episode} 集${ep.title ? ` · ${ep.title}` : ''}${
                            libraryCachedSet.has(realIndex) ? '（已入库，播放时自动使用媒体库缓存）' : ''
                          }`}
                          active={realIndex === currentIndex}
                          cached={libraryCachedSet.has(realIndex)}
                          onClick={() => goEpisode(realIndex)}
                        />
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="grid grid-cols-6 sm:grid-cols-8 lg:grid-cols-4 gap-1.5 max-h-[65vh] overflow-y-auto scrollbar-thin pr-1">
                {orderedEpisodeIndices.map((realIndex) => (
                  <EpisodeButton
                    key={realIndex}
                    index={realIndex}
                    label={
                      isLibrarySource
                        ? String(libraryBrowseEpisodes[realIndex]?.episode ?? realIndex + 1)
                        : undefined
                    }
                    active={realIndex === currentIndex}
                    cached={libraryCachedSet.has(realIndex)}
                    onClick={() => goEpisode(realIndex)}
                  />
                ))}
              </div>
            )}
            <p className="hidden md:block text-[10px] text-faint mt-3 leading-relaxed">
              快捷键：空格 播放/暂停 · ←/→ 快退/快进 5s · ↑/↓ 音量 · F 全屏 · Alt+←/→ 切换集数
            </p>
          </aside>
        </div>
      </main>

      {switchOpen && !isLibrarySource && (
        <SwitchSourceModal
          currentTitle={videoTitle}
          currentSourceKey={sourceKey}
          currentVodId={vodId}
          currentIndex={currentIndex}
          onClose={() => setSwitchOpen(false)}
        />
      )}

      <LibraryDialog
        open={libraryOpen && !isLibrarySource}
        onClose={() => setLibraryOpen(false)}
        defaultTitle={videoTitle}
        defaultYear={detailQuery.data?.videoInfo?.year}
        defaultEpisode={currentIndex}
        episodeCount={episodes.length}
        url={currentUrl}
        episodes={episodes}
        source={source ?? undefined}
        vodId={vodId || undefined}
        meta={{
          cover: detailQuery.data?.videoInfo?.cover,
          desc: detailQuery.data?.videoInfo?.desc,
          typeName: detailQuery.data?.videoInfo?.typeName,
          area: detailQuery.data?.videoInfo?.area,
          director: detailQuery.data?.videoInfo?.director,
          actor: detailQuery.data?.videoInfo?.actor,
          remarks: detailQuery.data?.videoInfo?.remarks,
          sourceName: detailQuery.data?.videoInfo?.sourceName,
        }}
      />
    </div>
  );
}

/** 集数按钮：激活时自动滚动进可视区（长剧列表） */
function EpisodeButton({
  index,
  label,
  title,
  active,
  cached,
  onClick,
}: {
  index: number;
  /** 按钮文案：默认按下标显示；媒体库内播放入口传真实集号（集号可能不连续） */
  label?: string;
  /** 悬停提示（显式传入时覆盖默认「第 N 集」提示） */
  title?: string;
  active: boolean;
  /** 该集已入库（媒体库有缓存，播放时自动命中） */
  cached?: boolean;
  onClick: () => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  return (
    <button
      ref={ref}
      className={cn('btn btn-sm !px-1 relative', active ? 'episode-active' : 'btn-ghost')}
      onClick={onClick}
      title={title ?? (cached ? `第 ${index + 1} 集（已入库，播放时自动使用媒体库缓存）` : undefined)}
    >
      {label ?? index + 1}
      {cached && (
        <span
          className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-success"
          aria-label="已入库"
        />
      )}
    </button>
  );
}

function BackButton() {
  const router = useRouter();
  return (
    <button
      className="p-2 -ml-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
      onClick={() => {
        if (window.history.length > 1) router.back();
        else router.push('/');
      }}
      aria-label="返回"
    >
      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
      </svg>
    </button>
  );
}

/** 首页按钮：直达首页，避免从外链进入时逐级 back */
function HomeButton() {
  return (
    <Link
      href="/"
      className="p-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
      aria-label="回首页"
      title="回首页"
    >
      <Icon name="home" className="w-5 h-5" />
    </Link>
  );
}
