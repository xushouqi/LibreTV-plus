'use client';

import { useEffect, useRef, useState } from 'react';
import Artplayer from 'artplayer';
import Hls, { type HlsConfig } from 'hls.js';

import { PlaybackRecovery, describeHlsError } from '@/lib/playback-recovery';
import { createHlsLoader } from '@/lib/hls-loader';
import {
  getVideoPrefetcher,
  getNextEpisodePrefetcher,
} from '@/lib/video-prefetcher';
import { attachVolumeBoost, type VolumeBoostHandle } from '@/lib/volume-boost';
import { CONTROL_SHOW_CLASS, syncMiniProgressBar } from '@/lib/mini-progress-bar';
import { loadCacheSettings } from '@/lib/video-cache';
import { formatTime } from '@/lib/utils';
import { isDirectMediaUrl, isLibraryFileUrl } from '@/lib/library-match';
import { audioOrdinalFromUrl, isLibraryTranscodeUrl } from '@/lib/library-transcode';
import type { LibraryAudioTrackItem, LibrarySubtitleTrackItem } from '@/lib/library-tracks';
import {
  SUBTITLE_OFF_VALUE,
  alignSubtitleSelectionWithUrl,
  buildAudioChoices,
  buildLibrarySubtitleUrl,
  buildLibraryTracksUrl,
  buildSubtitleChoices,
  burnSubtitleStreamOf,
  clampSubtitleOffset,
  escapeSettingHtml,
  extractLibrarySignParams,
  resolveAudioOrdinal,
  resolveSubtitleId,
  withAudioOrdinalInUrl,
  withBurnSubStreamInUrl,
} from '@/lib/library-track-client';
import {
  DEFAULT_SUBTITLE_STYLE,
  SUBTITLE_COLOR_PRESETS,
  SUBTITLE_EDGE_OPTIONS,
  SUBTITLE_FONT_OPTIONS,
  SUBTITLE_LINE_CSS,
  buildSubtitleCssVars,
  buildSubtitleInlineStyle,
  buildSubtitleStyleSummary,
  clampSubtitleBackgroundOpacity,
  clampSubtitleBottomPx,
  clampSubtitleFontSize,
  loadSubtitleStyle,
  normalizeSubtitleFontFamily,
  normalizeHexColor,
  resolveSubtitleFontLabel,
  saveSubtitleStyle,
  subtitleColorLabel,
  subtitleEdgeLabel,
  type SubtitleStyle,
} from '@/lib/subtitle-style';
import { prefersTouchPointer } from '@/lib/touch-pointer';
import {
  findActiveSegment,
  findCrossedEnding,
  resolveSegments,
  SEGMENT_COLORS,
  SEGMENT_LABELS,
  type ResolvedSegment,
  type SkipMark,
  type SkipSegment,
} from '@/lib/skip-marks';
import {
  ART_DEFAULT_CONTROL_HIDE_MS,
  DESKTOP_CONTROL_HIDE_MS,
  TOUCH_CONTROL_HIDE_MS,
} from '@/lib/control-hide';

/** 片段时间统一保留 1 位小数：与面板展示保持一致，避免浮点尾巴 */
const round1 = (v: number) => Math.round(v * 10) / 10;

/** 媒体库轨道设置项名称（ArtPlayer setting 面板） */
const LIBRARY_AUDIO_SETTING = 'library-audio';
const LIBRARY_SUBTITLE_SETTING = 'library-subtitle';
const LIBRARY_SUBTITLE_OFFSET_SETTING = 'library-subtitle-offset';
const LIBRARY_SUBTITLE_STYLE_SETTING = 'library-subtitle-style';

/** 字幕样式补充 <style> 的 DOM id（由 ensureSubtitleStyleElement 幂等注入） */
const SUBTITLE_STYLE_STYLE_ID = 'happytv-subtitle-style';

/**
 * 播放器外壳：ArtPlayer + hls.js（旧版 player.js 的 React 化）。
 * 保留：广告分片过滤、自动连播回调、进度回调、快捷键、移动端长按倍速、错误恢复。
 * 移除：DOM 手工操作、watch.html 跳转链、localStorage 状态总线。
 *
 * 关键设计：ArtPlayer 实例只在挂载时创建一次，换集（url 变化）只「切换 HLS 源」
 * 而不销毁重建。否则在「网页全屏（页面全屏）」下整实例重建会丢失全屏上下文、
 * 重建 <video> 元素，触发「黑屏有声」的渲染竞态。
 */

/** 暴露给播放页的读取接口：「记录当前」需要比 5s 节流进度回调更精确的位置 */
export interface PlayerSkipApi {
  getCurrentTime(): number;
  getDuration(): number;
  /** 跳转到指定位置（「试跳」/标记片段起点用） */
  seek(seconds: number): void;
  /** 暂停播放：记录标记前先定格，避免点击到读取之间视频继续走 */
  pause(): void;
  /** 当前是否处于暂停状态 */
  isPaused(): boolean;
}

interface PlayerShellProps {
  url: string;
  title: string;
  adFilter: boolean;
  autoplayNext: boolean;
  /** 当前剧的跳过片段标记（父级按归一化剧名查好后传入，换集/换源不变） */
  skipMark?: SkipMark;
  /**
   * 自动跳过标记的片段：片头/中段跳到片段末尾，片尾（连续播放越过起点）结束本集。
   * 是否连播下一集仍由 autoplayNext 决定。
   */
  autoSkipSegments: boolean;
  /**
   * 音量放大（Web Audio 增益链）：默认 false。
   * 关闭时完全不接入音频链路；播放中改开关由 setBoost 走「直通/增益」切换。
   */
  volumeBoost: boolean;
  /**
   * 底部细进度条（默认 true）：控制栏收起后是否在画面底边常驻一条 3px 进度线。
   * 关闭后收起即完全隐藏。类名同步见 lib/mini-progress-bar.ts。
   */
  miniProgressBar?: boolean;
  /** 中段两步态的起点：由页面层持有，面板与快捷键共用同一份状态 */
  pendingStart: number | null;
  /** 更新中段起点；null 表示取消或已消费 */
  onPendingStart: (start: number | null) => void;
  /** 播放器创建/销毁时回调，供播放页读取精确播放位置 */
  onPlayerApi?: (api: PlayerSkipApi | null) => void;
  /** 快捷键（Shift+I/O/S/E）记录片段时回调，由父级做校验与写入 */
  onRecordSegment?: (segment: SkipSegment) => void;
  /** 剧集标识 `${source}:${vodId}:${episodeIndex}`（片段缓存按集淘汰的分组键） */
  episodeKey?: string;
  /** 下一集 m3u8 地址：当前集预取完成后预热下一集前 7 分钟 */
  nextUrl?: string;
  /** 媒体库缓存文件播放失败时的回退地址（源站地址）：仅在播放媒体库缓存时由播放页传入 */
  fallbackUrl?: string;
  nextEpisodeKey?: string;
  /** 进度恢复：优先 URL position，其次查询该回调（返回 0 表示无记录） */
  getRestorePosition?: () => number | Promise<number>;
  onTimeUpdate?: (position: number, duration: number) => void;
  onEnded?: () => void;
  onPause?: (position: number, duration: number) => void;
  /**
   * 实测画质（视频高度，像素）。
   * 单码率 m3u8 / 直链的分辨率只能等解码后才知道，播放一次后回写缓存，
   * 下次搜索同一部剧就能直接显示画质，不必再探测。
   */
  onQuality?: (height: number) => void;
  /** 恢复策略判源不可用（重试耗尽/格式硬失败）时回调：父级弹出换源面板 */
  onRequestSwitchSource?: (reason: string) => void;
  /** 控制条上的上一集 / 下一集：不在播放器里也能切集，省得回到页面按钮 */
  onPrevEpisode?: () => void;
  onNextEpisode?: () => void;
  hasPrevEpisode?: boolean;
  hasNextEpisode?: boolean;
}

export function PlayerShell({
  url,
  title,
  adFilter,
  autoplayNext,
  skipMark,
  autoSkipSegments,
  volumeBoost,
  miniProgressBar = true,
  pendingStart,
  onPendingStart,
  onPlayerApi,
  onRecordSegment,
  episodeKey,
  nextUrl,
  nextEpisodeKey,
  fallbackUrl,
  getRestorePosition,
  onTimeUpdate,
  onEnded,
  onPause,
  onQuality,
  onRequestSwitchSource,
  onPrevEpisode,
  onNextEpisode,
  hasPrevEpisode,
  hasNextEpisode,
}: PlayerShellProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const artRef = useRef<any>(null);
  const hlsRef = useRef<Hls | null>(null);
  const volumeBoostRef = useRef<VolumeBoostHandle | null>(null);
  const [error, setError] = useState('');
  const [hint, setHint] = useState('');
  // 起播前的品牌占位图（沿用旧版 nomedia 素材），实际开始播放后隐藏
  const [showPoster, setShowPoster] = useState(true);
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 始终持有最新 props/回调，避免重建播放器
  const propsRef = useRef({
    url, title, adFilter, autoplayNext, skipMark, autoSkipSegments, volumeBoost, miniProgressBar,
    pendingStart, onPendingStart, onPlayerApi, onRecordSegment,
    episodeKey, nextUrl, nextEpisodeKey, fallbackUrl,
    getRestorePosition, onTimeUpdate, onEnded, onPause, onQuality, onRequestSwitchSource,
    onPrevEpisode, onNextEpisode, hasPrevEpisode, hasNextEpisode,
  });
  propsRef.current = {
    url, title, adFilter, autoplayNext, skipMark, autoSkipSegments, volumeBoost, miniProgressBar,
    pendingStart, onPendingStart, onPlayerApi, onRecordSegment,
    episodeKey, nextUrl, nextEpisodeKey, fallbackUrl,
    getRestorePosition, onTimeUpdate, onEnded, onPause, onQuality, onRequestSwitchSource,
    onPrevEpisode, onNextEpisode, hasPrevEpisode, hasNextEpisode,
  };

  /** 上报实测画质：多次上报取大值由调用方决定，这里只管把拿到的高度传出去 */
  const reportQuality = (height: number) => {
    if (height > 0) propsRef.current.onQuality?.(height);
  };

  // 跨集共享、每次换集重置的播放链路状态
  // 媒体健康度：音频轨可播不代表视频轨正常（「黑屏但有声」的假死态）。
  // 仅当有分片真正进入 MSE buffer 后才视为恢复，错误遮罩才能被清除。
  const mediaHealthyRef = useRef(true);
  const playbackStartedRef = useRef(false);
  // 起播阶段的 video 元素级错误允许自愈重试一次（重建 hls/MSE）
  const videoErrorRetryUsedRef = useRef(false);
  // 进度恢复每集只执行一次（MANIFEST_PARSED 可能因代理回退再次触发）
  const restoredRef = useRef(false);
  // 某些 HLS 源在 MANIFEST_PARSED 时 duration 仍未就绪，延迟到媒体元数据可用后恢复
  const restoreCleanupRef = useRef<(() => void) | null>(null);
  // timeupdate 续跑预取的游标：必须按集清零，否则会沿用上一集的时间戳推迟首次续跑
  const lastPrefetchEnsureRef = useRef(0);
  // setupHls 可能改走代理形式，video:error 重试要用最近一次的地址
  const currentMediaUrlRef = useRef(url);
  // 本集的恢复策略实例：跨直连/代理两级重建共享计数
  const recoveryRef = useRef<PlaybackRecovery | null>(null);
  // 自然播完标记，卸载时不回写进度（避免覆盖「已看完」记录）
  const endedRef = useRef(false);
  // —— 媒体库音轨 / 字幕状态 ——
  // 切音轨后（重建播放链路）需要恢复到的位置与播放状态：由 restoreAndStart 消费一次
  const switchSeekRef = useRef<{ time: number; play: boolean } | null>(null);
  // 当前选中的音轨序号（audio 参数值）与字幕 id（空串 = 关闭）
  const audioOrdinalRef = useRef(0);
  const subtitleIdRef = useRef('');
  // 当前烧录进画面的位图字幕流索引（null = 未烧录；由播放地址里的 sub 参数推导）
  const burnSubStreamRef = useRef<number | null>(null);
  const subtitleOffsetRef = useRef(0);
  // 文本字幕样式（字体/字号/颜色/描边/背景/底部位置）：跨字幕、换集、烧录态切回保持，
  // 首次在创建播放器时从 localStorage 载入（避免 SSR 阶段读取）
  const subtitleStyleRef = useRef<SubtitleStyle>({ ...DEFAULT_SUBTITLE_STYLE });
  const subtitleStyleLoadedRef = useRef(false);
  // 已构建的「字幕样式」设置二级菜单快照（JSON）：样式未变时复用旧菜单，避免重建面板
  const subtitleStyleMenuSnapshotRef = useRef('');
  // 当前播放地址对应的轨道清单（非媒体库地址 / 拉取失败时为 null）
  const libraryTracksRef = useRef<{
    relPath: string;
    exp: string | null;
    sig: string | null;
    audio: LibraryAudioTrackItem[];
    subtitles: LibrarySubtitleTrackItem[];
  } | null>(null);
  // 清单请求序号：换集/切地址时丢弃过期响应
  const tracksRequestSeqRef = useRef(0);
  // 跳过片段：每集已处理的片段（按 type:start 去重），换集时重置（见 loadEpisode）
  const handledSegmentsRef = useRef<Set<string>>(new Set());
  // 被「撤销」过的片段：本集不再自动跳（否则撤回到片段内会被立刻再跳走），但仍保留提示按钮
  const suppressedAutoRef = useRef<Set<string>>(new Set());
  // 上一次 timeupdate 的位置：用于区分「连续播放越过片尾」与「拖动进度条」
  const lastSampleRef = useRef(0);
  // 跳过按钮提示；用 ref 比较，避免 timeupdate 每 250ms 触发重渲染
  const [skipPrompt, setSkipPrompt] = useState<ResolvedSegment | null>(null);
  const skipPromptRef = useRef<ResolvedSegment | null>(null);
  // 刚跳过的片段：给一个撤销窗口，误标导致跳掉正片时不必手动拖回去
  const [undoSkip, setUndoSkip] = useState<{ from: number; segment: ResolvedSegment } | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** 立即清除顶部提示（含常驻提示与自动淡出计时器） */
  const clearHint = () => {
    if (hintTimerRef.current) {
      clearTimeout(hintTimerRef.current);
      hintTimerRef.current = null;
    }
    setHint('');
  };

  /**
   * 顶部提示。sticky=true 时常驻到被下一次提示替换或 clearHint 清除，
   * 用于字幕提取这类可能要等待数十秒的异步操作（大文件首次提取约需 1 分钟）。
   */
  const showHint = (text: string, sticky = false, durationMs = 2500) => {
    setHint(text);
    if (hintTimerRef.current) {
      clearTimeout(hintTimerRef.current);
      hintTimerRef.current = null;
    }
    if (!sticky) hintTimerRef.current = setTimeout(() => setHint(''), durationMs);
  };

  // 片段缓存开启时调大 hls.js 自身缓冲，缓冲之外的空窗由预取器补齐
  const buildHlsConfig = (): Partial<HlsConfig> => {
    const p = propsRef.current;
    const cacheSettings = loadCacheSettings();
    const cacheEnabled = cacheSettings.enabled && !!p.episodeKey;
    return {
      debug: false,
      enableWorker: true,
      backBufferLength: 90,
      maxBufferLength: cacheEnabled ? 120 : 30,
      maxMaxBufferLength: cacheEnabled ? 600 : 60,
      maxBufferSize: (cacheEnabled ? 90 : 30) * 1000 * 1000,
      maxBufferHole: 0.5,
      fragLoadingMaxRetry: 6,
      fragLoadingRetryDelay: 1000,
      manifestLoadingMaxRetry: 3,
      manifestLoadingRetryDelay: 1000,
      startLevel: -1,
      abrEwmaDefaultEstimate: 500_000,
      appendErrorMaxRetry: 5,
      // 组合 loader：广告过滤（blockAd 随设置）+ 片段缓存命中（cacheEnabled）
      loader: createHlsLoader(Hls, { blockAd: p.adFilter }) as unknown as HlsConfig['loader'],
    };
  };

  // 当前集预取（episodeKey 缺省 = 关闭，见 ensure 内部 settings.enabled 判断）
  const ensurePrefetch = (mediaUrl: string, currentTime: number, horizonSeconds?: number) => {
    const p = propsRef.current;
    if (!p.episodeKey) return;
    // 预取器只面向 HLS 分片：媒体库本地 MP4 / 直链没有 m3u8 可解析，直接跳过
    // 方案 C 转码地址（/api/library/transcode.m3u8）也不预取：预取会连续触发服务端转码，白耗 CPU
    if (isDirectMediaUrl(mediaUrl) || isLibraryTranscodeUrl(mediaUrl)) return;
    getVideoPrefetcher().ensure({
      m3u8Url: mediaUrl,
      currentTime,
      episodeKey: p.episodeKey,
      horizonSeconds,
      onProgress: (stats) => {
        // 当前集预取完成且存在下一集（且下一集是 m3u8 源）：用独立预取器预热下一集前 7 分钟
        if (
          stats.state === 'done' &&
          p.nextUrl &&
          p.nextEpisodeKey &&
          !isDirectMediaUrl(p.nextUrl) &&
          !isLibraryTranscodeUrl(p.nextUrl)
        ) {
          getNextEpisodePrefetcher().ensure({
            m3u8Url: p.nextUrl,
            currentTime: 0,
            episodeKey: p.nextEpisodeKey,
            horizonSeconds: 420,
          });
        }
      },
    });
  };

  /** 切换提示状态；值相同直接返回，避免 timeupdate 高频 setState */
  const updateSkipPrompt = (next: ResolvedSegment | null) => {
    const prev = skipPromptRef.current;
    const same =
      prev === next ||
      (prev !== null &&
        next !== null &&
        prev.type === next.type &&
        prev.start === next.start &&
        prev.end === next.end);
    if (same) return;
    skipPromptRef.current = next;
    setSkipPrompt(next);
  };

  /** 片段去重键：按类型 + 起点，同一集内每段只处理一次 */
  const segmentKey = (s: ResolvedSegment) => `${s.type}:${s.start}`;

  /** 进度条区间可视化：在进度条轨道叠加半透明色带（颜色与面板图例共用 SEGMENT_COLORS） */
  const renderSkipMarks = () => {
    const art = artRef.current;
    const progress = art?.template.$progress;
    if (!progress) return;
    progress.querySelectorAll('[data-skip-segment]').forEach((el: Element) => el.remove());
    const duration = art.duration;
    if (!Number.isFinite(duration) || duration <= 0) return;
    const segments = resolveSegments(propsRef.current.skipMark, duration);
    for (const seg of segments) {
      const el = document.createElement('div');
      el.dataset.skipSegment = '1';
      el.title = `跳过${SEGMENT_LABELS[seg.type]}`;
      const left = (seg.start / duration) * 100;
      const width = Math.max(0.4, ((seg.end - seg.start) / duration) * 100);
      el.style.cssText = `position:absolute;left:${left}%;width:${width}%;top:0;bottom:0;background:${SEGMENT_COLORS[seg.type]};pointer-events:none;`;
      progress.appendChild(el);
    }
  };

  /**
   * 跳到片段末尾并续跑预取；同步 lastSampleRef，避免下一拍被误判为「连续越过片尾」。
   * 返回是否成功：媒体未就绪导致赋值失败时返回 false，调用方不置已处理标记，
   * 下一次 timeupdate 会重新判定（保证「可重试」）。
   */
  const skipTo = (seconds: number): boolean => {
    const art = artRef.current;
    if (!art || !Number.isFinite(seconds) || seconds < 0) return false;
    try {
      art.currentTime = seconds;
    } catch {
      return false;
    }
    lastSampleRef.current = seconds;
    ensurePrefetch(currentMediaUrlRef.current, seconds);
    return true;
  };

  /** 记录一次跳过（跳转前的位置）：给 12s 撤销窗口，误标导致跳掉正片时不用手动拖回去 */
  const rememberSkip = (from: number, segment: ResolvedSegment) => {
    setUndoSkip({ from, segment });
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    undoTimerRef.current = setTimeout(() => setUndoSkip(null), 12_000);
  };

  const undoLastSkip = () => {
    const last = undoSkip;
    if (!last) return;
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    // 撤销后把片段从「已处理」移除（按钮会重新出现），同时本集不再自动跳它：
    // 否则回到片段内会被下一次 timeupdate 立刻再跳走，形成"撤销→又被跳过"的死循环
    handledSegmentsRef.current.delete(segmentKey(last.segment));
    suppressedAutoRef.current.add(segmentKey(last.segment));
    skipTo(last.from);
    setUndoSkip(null);
    showHint('已撤回跳过');
  };

  /**
   * 跳过片尾：与自然播完共用 onEnded 链路（清进度 + 依 autoplayNext 连播下一集）。
   * endedRef 置 true 同时阻止 video:ended 重复回调，也避免卸载时把片尾进度回写。
   */
  const finishBySkip = (ending?: ResolvedSegment) => {
    const art = artRef.current;
    if (ending) handledSegmentsRef.current.add(segmentKey(ending));
    endedRef.current = true;
    updateSkipPrompt(null);
    setUndoSkip(null);
    try {
      art?.pause();
    } catch {
      /* 忽略 */
    }
    showHint('已跳过片尾');
    propsRef.current.onEnded?.();
  };

  /**
   * 初始化/切换 HLS。allowProxyFallback：直连致命网络错误（CORS/防盗链/分片被拒）时，
   * 自动改走同源 cookie 鉴权的 /api/proxy 重试一次。
   * 注意：不销毁 ArtPlayer，只销毁并重建 hls，从而保留网页全屏等播放器状态。
   */
  const setupHls = (video: HTMLVideoElement, mediaUrl: string, allowProxyFallback: boolean) => {
    restoreCleanupRef.current?.();
    restoreCleanupRef.current = null;
    hlsRef.current?.destroy();
    hlsRef.current = null;
    currentMediaUrlRef.current = mediaUrl;
    const hls = new Hls(buildHlsConfig());
    hlsRef.current = hls;

    let restoreInFlight = false;
    const restoreAndStart = async () => {
      if (restoredRef.current || restoreInFlight) return;

      // MANIFEST_PARSED 早于 loadedmetadata 的 HLS 源很常见；没有有效时长时
      // 先不消费 restoredRef，等 loadedmetadata/durationchange 后再重试。
      const duration = artRef.current?.duration || video.duration || 0;
      if (!Number.isFinite(duration) || duration <= 0) return;

      restoreInFlight = true;
      try {
        // 切换音轨（重建 HLS 链路）：不走「按记录恢复」，改为接续切换瞬间的位置与播放状态
        const pendingSwitch = switchSeekRef.current;
        if (pendingSwitch) {
          switchSeekRef.current = null;
          const switchDuration = artRef.current?.duration || video.duration || duration;
          let target = pendingSwitch.time;
          if (Number.isFinite(switchDuration) && switchDuration > 2) {
            target = Math.min(target, Math.max(0, switchDuration - 1));
          }
          if (target > 0 && artRef.current) artRef.current.currentTime = target;
          restoredRef.current = true;
          restoreCleanupRef.current?.();
          restoreCleanupRef.current = null;
          ensurePrefetch(mediaUrl, target);
          if (pendingSwitch.play) video.play().catch(() => {});
          else video.pause();
          return;
        }
        const saved = (await propsRef.current.getRestorePosition?.()) ?? 0;
        const currentDuration = artRef.current?.duration || video.duration || duration;
        let prefetchAnchor = video.currentTime;
        if (saved > 10 && Number.isFinite(currentDuration) && saved < currentDuration - 2) {
          if (artRef.current) artRef.current.currentTime = saved;
          prefetchAnchor = saved;
          showHint(`已从 ${formatTime(saved)} 继续播放`);
        }
        restoredRef.current = true;
        restoreCleanupRef.current?.();
        restoreCleanupRef.current = null;
        ensurePrefetch(mediaUrl, prefetchAnchor);
        video.play().catch(() => {});
      } catch {
        // IndexedDB 读取失败时不阻塞播放，后续事件仍可再次尝试恢复。
      } finally {
        restoreInFlight = false;
      }
    };

    const restoreEvents = ['loadedmetadata', 'durationchange', 'canplay'] as const;
    const onRestoreEvent = () => { void restoreAndStart(); };
    restoreEvents.forEach((event) => video.addEventListener(event, onRestoreEvent));
    restoreCleanupRef.current = () => {
      restoreEvents.forEach((event) => video.removeEventListener(event, onRestoreEvent));
    };

    hls.loadSource(mediaUrl);
    hls.attachMedia(video);

    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      recoveryRef.current?.markHealthy();
      // master playlist 的档位高度：多码率源在这里就能拿到上限
      const heights = hls.levels
        .map((level) => level.height)
        .filter((h): h is number => typeof h === 'number' && h > 0);
      if (heights.length > 0) reportQuality(Math.max(...heights));
      // 进度恢复改由 restoreAndStart 处理：duration 未就绪时不消费标记，挂事件重试
      void restoreAndStart();
    });
    // 播放链路恢复（FRAG_LOADED / MANIFEST_PARSED）：静默窗外清零连续失败计数
    hls.on(Hls.Events.FRAG_LOADED, () => recoveryRef.current?.markHealthy());
    // 单码率源在 MANIFEST 阶段拿不到 height（清单尚未解析），这里补一次。
    // 注意 data.level 是档位下标，分辨率在 levelInfo 上
    hls.on(Hls.Events.LEVEL_LOADED, (_evt, data) => {
      const height = data.levelInfo?.height;
      if (typeof height === 'number') reportQuality(height);
    });
    // 分片真正进入 MSE buffer 才算媒体恢复：此时视频轨可渲染，错误态可解除
    hls.on(Hls.Events.FRAG_BUFFERED, () => {
      mediaHealthyRef.current = true;
    });

    hls.on(Hls.Events.ERROR, (_evt, data) => {
      if (!data.fatal) return;
      const recovery = recoveryRef.current;
      if (!recovery) return;
      const decision = recovery.onFatal(data.type, data.details);
      switch (decision.action) {
        case 'ignore':
          break;
        case 'retry': {
          // 前两次重试保留直连；达到退避阈值或清单级错误时升级为代理形式
          // （同源 cookie 鉴权，规避 CORS/防盗链/分片被拒）
          if (
            allowProxyFallback &&
            !mediaUrl.startsWith('/api/proxy') &&
            // 媒体库转码地址走同源 Cookie 鉴权，经 /api/proxy 包装后分片相对地址会解析错，不走代理
            !isLibraryTranscodeUrl(mediaUrl) &&
            (decision.attempt >= 2 || data.details === 'manifestLoadError')
          ) {
            showHint('直连失败，改用代理重试...');
            setupHls(video, `/api/proxy?url=${encodeURIComponent(mediaUrl)}`, false);
            return;
          }
          showHint(`${decision.reason}（第 ${decision.attempt} 次）...`);
          recovery.schedule(decision.delayMs, () => hls.startLoad());
          break;
        }
        case 'recover-media': {
          showHint(`${decision.reason}（第 ${decision.attempt} 次）...`);
          if (decision.swapAudio) hls.swapAudioCodec?.();
          hls.recoverMediaError();
          break;
        }
        case 'switch-source': {
          // 覆盖播放开始后的场景：起播失败走 setError 遮罩；
          // 播放中失败走回调弹换源面板（父级未提供回调时同样 setError）
          const message = `${describeHlsError(data.type, data.details)}：${decision.reason}`;
          if (playbackStartedRef.current) {
            showHint(message);
            propsRef.current.onRequestSwitchSource?.(decision.reason);
          } else {
            setError(`视频加载失败，${message}，请尝试其他视频源`);
          }
          break;
        }
      }
    });
  };

  /**
   * 直连播放（媒体库本地 MP4 / .mp4 直链）：
   * 不走 hls.js，直接把地址交给 <video>（video.src）；进度恢复复用同一套 restoredRef 守卫。
   * 播放结束后再次调用同一地址时，需要先 reset 再重设 src，否则浏览器不会重新加载。
   */
  const setupDirect = (video: HTMLVideoElement, mediaUrl: string) => {
    restoreCleanupRef.current?.();
    restoreCleanupRef.current = null;
    hlsRef.current?.destroy();
    hlsRef.current = null;
    currentMediaUrlRef.current = mediaUrl;
    // 直连没有 MSE 分片可作健康信号：以 video:playing 为准（下播事件里用该标记清错误遮罩）
    mediaHealthyRef.current = true;

    const restoreAndStart = async () => {
      if (restoredRef.current) return;
      const duration = artRef.current?.duration || video.duration || 0;
      if (!Number.isFinite(duration) || duration <= 0) return;
      try {
        const pendingSwitch = switchSeekRef.current;
        if (pendingSwitch) {
          switchSeekRef.current = null;
          const switchDuration = artRef.current?.duration || video.duration || duration;
          let target = pendingSwitch.time;
          if (Number.isFinite(switchDuration) && switchDuration > 2) {
            target = Math.min(target, Math.max(0, switchDuration - 1));
          }
          if (target > 0 && artRef.current) artRef.current.currentTime = target;
          restoredRef.current = true;
          restoreCleanupRef.current?.();
          restoreCleanupRef.current = null;
          if (pendingSwitch.play) video.play().catch(() => {});
          else video.pause();
          return;
        }
        const saved = (await propsRef.current.getRestorePosition?.()) ?? 0;
        const currentDuration = artRef.current?.duration || video.duration || duration;
        if (saved > 10 && Number.isFinite(currentDuration) && saved < currentDuration - 2) {
          if (artRef.current) artRef.current.currentTime = saved;
          showHint(`已从 ${formatTime(saved)} 继续播放`);
        }
        restoredRef.current = true;
        restoreCleanupRef.current?.();
        restoreCleanupRef.current = null;
        video.play().catch(() => {});
      } catch {
        // IndexedDB 读取失败时不阻塞播放
      }
    };

    const restoreEvents = ['loadedmetadata', 'durationchange', 'canplay'] as const;
    const onRestoreEvent = () => { void restoreAndStart(); };
    restoreEvents.forEach((event) => video.addEventListener(event, onRestoreEvent));
    restoreCleanupRef.current = () => {
      restoreEvents.forEach((event) => video.removeEventListener(event, onRestoreEvent));
    };

    // 先 reset 再设 src：切集/重试时同一地址也能重新走一遍加载流程
    try {
      if (artRef.current) artRef.current.reset();
      else video.removeAttribute('src');
    } catch { /* 忽略 */ }
    video.src = mediaUrl;
    video.load();
    // 恢复倍速（换源后浏览器会回到 defaultPlaybackRate）
    const rate = video.defaultPlaybackRate;
    if (Number.isFinite(rate) && rate > 0) video.playbackRate = rate;
    void restoreAndStart();
    video.play().catch(() => {});
  };

  /** 按地址选择播放链路：m3u8 走 hls.js，媒体库本地 MP4 / 直链走原生 video */
  const setupMedia = (video: HTMLVideoElement, mediaUrl: string) => {
    if (isDirectMediaUrl(mediaUrl)) setupDirect(video, mediaUrl);
    else setupHls(video, mediaUrl, true);
  };

  // —— 媒体库：音轨 / 字幕 / 字幕偏移 ——
  // 说明：文本字幕由服务端统一输出 WebVTT（外挂字幕直接读文件转换，内嵌文本字幕用 ffmpeg 提取）；
  // 位图字幕（PGS / VobSub 等）改为切换到「带 sub=<流索引> 参数的转码 HLS 播放列表」，
  // 由服务端在按需转码时把字幕硬烧进分片画面；音轨切换则切换到「带 audio 参数的转码 HLS 播放列表」。
  /** 空的 WebVTT data 地址：用于「关闭字幕」——subtitle.switch 空 URL 不会清掉已有 cues */
  const EMPTY_SUBTITLE_VTT_URL = 'data:text/vtt;charset=utf-8;base64,V0VCVlRUCgo=';
  const LIBRARY_AUDIO_ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24"><path fill="currentColor" d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/></svg>';
  const LIBRARY_SUBTITLE_ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24"><path fill="currentColor" d="M20 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2zM4 12h4v2H4v-2zm10 6H4v-2h10v2zm6 0h-4v-2h4v2zm0-4H10v-2h10v2z"/></svg>';
  const LIBRARY_SUBTITLE_STYLE_ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24"><path fill="currentColor" d="M3 17H1V7h2v10zm4-4H5V7h2v6zm4 4H9V7h2v10zm4-2h-2V7h2v8zm4 0h-2V7h2v8zm4-2h-2V7h2v6z"/></svg>';

  /** 应用文本字幕样式：字号/底部位置/行背景走 CSS 变量，字体/颜色/阴影走字幕层内联样式 */
  const applySubtitleStyle = () => {
    const art = artRef.current;
    if (!art) return;
    const style = subtitleStyleRef.current;
    try {
      const vars = buildSubtitleCssVars(style);
      Object.entries(vars).forEach(([name, value]) => art.cssVar(name, value));
    } catch {
      /* 播放器未就绪时忽略 */
    }
    try {
      const inline = buildSubtitleInlineStyle(style);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const subtitle = (art as any).subtitle;
      if (typeof subtitle?.style === 'function') subtitle.style(inline);
    } catch {
      /* 同上 */
    }
  };

  /** 注入字幕样式表（全局唯一 <style>，幂等）：<style> 不能放进 SSR 返回的 JSX 里，改由 effect 挂载 */
  const ensureSubtitleStyleElement = () => {
    if (typeof document === 'undefined') return;
    if (document.getElementById(SUBTITLE_STYLE_STYLE_ID)) return;
    const el = document.createElement('style');
    el.id = SUBTITLE_STYLE_STYLE_ID;
    el.textContent = SUBTITLE_LINE_CSS;
    document.head.appendChild(el);
  };

  /** 刷新「字幕样式」设置项右侧摘要（就地改 DOM，不重建面板，避免打断滑块拖动/子菜单） */
  const updateSubtitleStyleTooltip = () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const setting = (artRef.current as any)?.setting;
    const item = setting?.find?.(LIBRARY_SUBTITLE_STYLE_SETTING);
    if (item && item.$tooltip) {
      item.tooltip = escapeSettingHtml(buildSubtitleStyleSummary(subtitleStyleRef.current));
    }
  };

  /**
   * 样式变更：写 ref、持久化、即时生效。
   * 默认不重建设置面板（setting.update 会 render() 回根面板，并销毁正在拖动的 range 输入框、
   * 打断子菜单展开）；只就地刷新「字幕样式」右侧摘要。
   * rebuildUi=true 仅用于「恢复默认」这类需要整体重置各子项摘要的场合。
   */
  const changeSubtitleStyle = (patch: Partial<SubtitleStyle>, rebuildUi = false) => {
    subtitleStyleRef.current = saveSubtitleStyle({ ...subtitleStyleRef.current, ...patch });
    applySubtitleStyle();
    if (rebuildUi) syncLibrarySettingsUi();
    else updateSubtitleStyleTooltip();
  };

  /** 恢复默认字幕样式 */
  const resetSubtitleStyle = () => {
    subtitleStyleRef.current = saveSubtitleStyle({ ...DEFAULT_SUBTITLE_STYLE });
    applySubtitleStyle();
    syncLibrarySettingsUi();
    showHint('已恢复默认字幕样式');
  };

  /**
   * 构建「字幕样式」二级设置菜单（ArtPlayer selector 子项）。
   * 说明：ArtPlayer 的二级面板里，叶子项点击后走父项的 onSelect（不调叶子自身的 onClick），
   * 因此所有样式写入都放在父项 onSelect 里。
   */
  const buildSubtitleStyleMenu = () => {
    const style = subtitleStyleRef.current;
    const applySelect = (patch: Partial<SubtitleStyle>, label: string) => {
      changeSubtitleStyle(patch);
      return escapeSettingHtml(label);
    };
    const fontChoices = SUBTITLE_FONT_OPTIONS.map((o) => ({
      value: o.value,
      name: `subtitle-font-${o.label}`,
      html: escapeSettingHtml(o.label),
      default: normalizeSubtitleFontFamily(o.value) === style.fontFamily,
    }));
    const customFontItem = {
      value: '__custom__',
      name: 'subtitle-font-custom',
      html: '自定义字体族…',
      default: false,
    };
    const colorChoices = SUBTITLE_COLOR_PRESETS.map((o) => ({
      value: o.value,
      name: `subtitle-color-${o.label}`,
      html: escapeSettingHtml(o.label),
      default: o.value === style.color,
    }));
    const edgeChoices = SUBTITLE_EDGE_OPTIONS.map((o) => ({
      value: o.value,
      name: `subtitle-edge-${o.value}`,
      html: escapeSettingHtml(o.label),
      default: o.value === style.edgeStyle,
    }));
    const edgeColorChoices = SUBTITLE_COLOR_PRESETS.map((o) => ({
      value: o.value,
      name: `subtitle-edgecolor-${o.label}`,
      html: escapeSettingHtml(o.label),
      default: o.value === style.edgeColor,
    }));
    const bgColorChoices = SUBTITLE_COLOR_PRESETS.map((o) => ({
      value: o.value,
      name: `subtitle-bgcolor-${o.label}`,
      html: escapeSettingHtml(o.label),
      default: o.value === style.backgroundColor,
    }));
    return [
      {
        name: 'subtitle-style-font',
        html: '字体',
        tooltip: escapeSettingHtml(resolveSubtitleFontLabel(style.fontFamily)),
        selector: [...fontChoices, customFontItem],
        onSelect: (item: { value: string; html: string }) => {
          if (item.value === '__custom__') {
            const current = subtitleStyleRef.current.fontFamily;
            const input =
              typeof window !== 'undefined' && typeof window.prompt === 'function'
                ? window.prompt('输入 CSS font-family（如 "Noto Sans SC", sans-serif）', current)
                : null;
            if (input === null) return escapeSettingHtml(resolveSubtitleFontLabel(current));
            const next = normalizeSubtitleFontFamily(input);
            changeSubtitleStyle({ fontFamily: next });
            showHint(next ? `字体族：${resolveSubtitleFontLabel(next)}` : '已恢复默认字体');
            return escapeSettingHtml(resolveSubtitleFontLabel(next));
          }
          const font = normalizeSubtitleFontFamily(item.value);
          return applySelect({ fontFamily: font }, resolveSubtitleFontLabel(font));
        },
      },
      {
        name: 'subtitle-style-font-size',
        html: '字号',
        tooltip: `${style.fontSizePx}px`,
        range: [style.fontSizePx, 16, 48, 1],
        onChange: (item: { range: number[] }) => {
          const v = clampSubtitleFontSize(item.range[0]);
          // 拖动中的 range 不重建面板（重建会打断拖动），只标记快照失效，下次同步时刷新摘要
          changeSubtitleStyle({ fontSizePx: v }, false);
          return `${v}px`;
        },
      },
      {
        name: 'subtitle-style-color',
        html: '文字颜色',
        tooltip: escapeSettingHtml(subtitleColorLabel(style.color)),
        selector: colorChoices,
        onSelect: (item: { value: string }) =>
          applySelect({ color: normalizeHexColor(item.value) ?? style.color }, subtitleColorLabel(item.value)),
      },
      {
        name: 'subtitle-style-edge',
        html: '描边样式',
        tooltip: escapeSettingHtml(subtitleEdgeLabel(style.edgeStyle)),
        selector: edgeChoices,
        onSelect: (item: { value: SubtitleStyle['edgeStyle'] }) =>
          applySelect({ edgeStyle: item.value }, subtitleEdgeLabel(item.value)),
      },
      {
        name: 'subtitle-style-edge-color',
        html: '描边颜色',
        tooltip: escapeSettingHtml(subtitleColorLabel(style.edgeColor)),
        selector: edgeColorChoices,
        onSelect: (item: { value: string }) =>
          applySelect({ edgeColor: normalizeHexColor(item.value) ?? style.edgeColor }, subtitleColorLabel(item.value)),
      },
      {
        name: 'subtitle-style-bg-color',
        html: '背景颜色',
        tooltip: escapeSettingHtml(subtitleColorLabel(style.backgroundColor)),
        selector: bgColorChoices,
        onSelect: (item: { value: string }) =>
          applySelect(
            { backgroundColor: normalizeHexColor(item.value) ?? style.backgroundColor },
            subtitleColorLabel(item.value)
          ),
      },
      {
        name: 'subtitle-style-bg-opacity',
        html: '背景透明度',
        tooltip: `${style.backgroundOpacity}%`,
        range: [style.backgroundOpacity, 0, 100, 5],
        onChange: (item: { range: number[] }) => {
          const v = clampSubtitleBackgroundOpacity(item.range[0]);
          changeSubtitleStyle({ backgroundOpacity: v }, false);
          return `${v}%`;
        },
      },
      {
        name: 'subtitle-style-bottom',
        html: '底部位置',
        tooltip: `${style.bottomPx}px`,
        range: [style.bottomPx, 0, 120, 1],
        onChange: (item: { range: number[] }) => {
          const v = clampSubtitleBottomPx(item.range[0]);
          changeSubtitleStyle({ bottomPx: v }, false);
          return `${v}px`;
        },
      },
      {
        name: 'subtitle-style-reset',
        html: '恢复默认',
        tooltip: '重置',
        onClick: () => {
          resetSubtitleStyle();
          return '已恢复默认';
        },
      },
    ];
  };

  /** 清空当前字幕显示与 cues（用空 WebVTT 替换轨道，避免残留 last cues） */
  const clearSubtitle = () => {
    const art = artRef.current;
    if (!art) return;
    try {
      const res = art.subtitle?.switch?.(EMPTY_SUBTITLE_VTT_URL, { type: 'vtt' });
      if (res && typeof res.catch === 'function') res.catch(() => {});
    } catch {
      /* 忽略 */
    }
    try {
      if (art.template?.$subtitle) art.template.$subtitle.innerHTML = '';
    } catch {
      /* 忽略 */
    }
    clearHint();
  };

  /** 重绘设置面板里的媒体库四项（音轨 / 字幕 / 字幕偏移 / 字幕样式）：没有对应轨道则移除 */
  const syncLibrarySettingsUi = () => {
    const art = artRef.current;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const setting = (art as any)?.setting;
    if (!art || !setting) return;
    const lib = libraryTracksRef.current;
    const audio = lib?.audio ?? [];
    const subtitles = lib?.subtitles ?? [];

    // 1) 音轨：多于 1 条才显示
    if (audio.length > 1) {
      const selected = audio.find((t) => t.ordinal === audioOrdinalRef.current);
      const choices = buildAudioChoices(audio, audioOrdinalRef.current).map((c) => ({
        value: c.value,
        html: escapeSettingHtml(c.html),
        default: c.default,
      }));
      setting.update({
        name: LIBRARY_AUDIO_SETTING,
        html: '音轨',
        icon: LIBRARY_AUDIO_ICON,
        tooltip: escapeSettingHtml(selected?.label || ''),
        selector: choices,
        onSelect: (item: { value: string; html: string }) => {
          const ordinal = parseInt(String(item.value), 10);
          applyAudioOrdinal(Number.isFinite(ordinal) ? ordinal : 0);
          return escapeSettingHtml(item.html);
        },
      });
    } else if (setting.find(LIBRARY_AUDIO_SETTING)) {
      setting.remove(LIBRARY_AUDIO_SETTING);
    }

    // 2) 字幕：有外挂或内嵌字幕才显示（首项恒为「关闭字幕」）
    if (subtitles.length > 0) {
      // supported=false 的异常项改成 button 项（onClick）：点击只提示、不触发 ArtPlayer 的 check 高亮
      const subChoices = buildSubtitleChoices(subtitles, subtitleIdRef.current).map((c) =>
        c.disabled
          ? {
              value: c.value,
              html: escapeSettingHtml(c.html),
              icon: LIBRARY_SUBTITLE_ICON,
              onClick: () => {
                showHint('该字幕暂不支持');
                return escapeSettingHtml(c.html);
              },
            }
          : {
              value: c.value,
              html: escapeSettingHtml(c.html),
              default: c.default,
            }
      );
      const selectedLabel = subtitleIdRef.current
        ? subtitles.find((s) => s.id === subtitleIdRef.current)?.label
        : '';
      setting.update({
        name: LIBRARY_SUBTITLE_SETTING,
        html: '字幕',
        icon: LIBRARY_SUBTITLE_ICON,
        tooltip: escapeSettingHtml(selectedLabel || '关闭字幕'),
        selector: subChoices,
        onSelect: (item: { value: string; html: string }) => {
          const raw = typeof item.value === 'string' ? item.value : '';
          if (raw === SUBTITLE_OFF_VALUE || !raw) {
            void applySubtitle('');
            return '关闭字幕';
          }
          void applySubtitle(raw);
          return escapeSettingHtml(item.html);
        },
      });
    } else if (setting.find(LIBRARY_SUBTITLE_SETTING)) {
      setting.remove(LIBRARY_SUBTITLE_SETTING);
    }

    // 3) 字幕偏移（秒，-10..10，步进 0.1）：仅在存在字幕时显示；位图字幕已烧进画面，偏移不适用
    if (subtitles.length > 0 && burnSubStreamRef.current === null) {
      setting.update({
        name: LIBRARY_SUBTITLE_OFFSET_SETTING,
        html: '字幕偏移',
        icon: LIBRARY_SUBTITLE_ICON,
        tooltip: `${subtitleOffsetRef.current}s`,
        range: [subtitleOffsetRef.current, -10, 10, 0.1],
        onChange: (item: { range: number[] }) => {
          const v = clampSubtitleOffset(Number(item.range[0]));
          applySubtitleOffset(v);
          return `${v}s`;
        },
      });
    } else if (setting.find(LIBRARY_SUBTITLE_OFFSET_SETTING)) {
      setting.remove(LIBRARY_SUBTITLE_OFFSET_SETTING);
    }

    // 4) 字幕样式（字体/字号/颜色/描边/背景/底部位置）：仅文本字幕可调；
    //    位图字幕由服务端硬烧录进画面，样式已定型，不提供该项
    const hasTextSubtitle = subtitles.some((s) => !s.bitmap);
    if (subtitles.length > 0 && burnSubStreamRef.current === null && hasTextSubtitle) {
      const existing = setting.find(LIBRARY_SUBTITLE_STYLE_SETTING);
      const snapshot = JSON.stringify(subtitleStyleRef.current);
      if (!existing || snapshot !== subtitleStyleMenuSnapshotRef.current) {
        subtitleStyleMenuSnapshotRef.current = snapshot;
        setting.update({
          name: LIBRARY_SUBTITLE_STYLE_SETTING,
          html: '字幕样式',
          icon: LIBRARY_SUBTITLE_STYLE_ICON,
          tooltip: escapeSettingHtml(buildSubtitleStyleSummary(subtitleStyleRef.current)),
          selector: buildSubtitleStyleMenu(),
          onSelect: () => '',
        });
      } else {
        existing.tooltip = escapeSettingHtml(buildSubtitleStyleSummary(subtitleStyleRef.current));
      }
    } else if (setting.find(LIBRARY_SUBTITLE_STYLE_SETTING)) {
      subtitleStyleMenuSnapshotRef.current = '';
      setting.remove(LIBRARY_SUBTITLE_STYLE_SETTING);
    }
  };

  /** 应用字幕偏移（无选中字幕时仅记忆数值，待选中字幕后生效） */
  const applySubtitleOffset = (value: number) => {
    const art = artRef.current;
    const v = clampSubtitleOffset(value);
    subtitleOffsetRef.current = v;
    if (!art || !subtitleIdRef.current) return;
    try {
      art.subtitleOffset = v;
    } catch {
      /* 无 cues 时 ArtPlayer 内部直接忽略 */
    }
  };

  /**
   * 把当前播放链路切到「带/不带 sub 参数」的转码播放列表（位图字幕烧录开关共用）：
   * 重建播放链路并接续当前播放位置与播放/暂停状态（与切音轨同一套机制）。
   * 成功返回 true；地址不支持（直连地址等）返回 false。
   */
  const switchBurnSubStream = (stream: number | null, label: string, clearText = true): boolean => {
    const art = artRef.current;
    const lib = libraryTracksRef.current;
    if (!art || !lib) return false;
    const current = currentMediaUrlRef.current || '';
    const nextUrl = withBurnSubStreamInUrl(current, stream);
    if (!nextUrl) {
      showHint(current && !isLibraryTranscodeUrl(current) ? '当前播放地址不支持图片字幕烧录' : '无法切换图片字幕');
      return false;
    }
    const time = typeof art.currentTime === 'number' && Number.isFinite(art.currentTime) ? art.currentTime : 0;
    const play = !(art.video?.paused ?? true);
    // 烧录是画面的一部分：不叠加字幕轨（切到文本字幕/关闭时由调用方决定是否清）
    if (clearText) clearSubtitle();
    burnSubStreamRef.current = stream;
    // 让后续 applyAudioOrdinal 改写地址时保留 sub 参数
    currentMediaUrlRef.current = nextUrl;
    switchSeekRef.current = { time, play };
    restoredRef.current = false;
    recoveryRef.current = new PlaybackRecovery();
    endedRef.current = false;
    setupMedia(art.video, nextUrl);
    syncLibrarySettingsUi();
    showHint(label);
    return true;
  };

  /**
   * 切换字幕：
   *   - 位图字幕（PGS / VobSub 等，bitmap=true）：不能转 WebVTT，改为切换带 `sub=<流索引>` 的
   *     转码播放列表地址，由服务端把字幕硬烧进画面（见 switchBurnSubStream）；
   *   - 文本字幕：先自行 fetch 校验响应状态（服务端 404/504 会返回中文 JSON 错误），
   *     再交给 art.subtitle.switch 用 blob 渲染（无扩展名的接口地址必须显式传 type:'vtt'，
   *     否则 ArtPlayer 按扩展名猜类型会失败）。
   */
  const applySubtitle = async (subId: string) => {
    const art = artRef.current;
    const lib = libraryTracksRef.current;
    if (!art || !lib) return;
    const id = resolveSubtitleId(lib.subtitles, subId);
    const item = id ? lib.subtitles.find((s) => s.id === id) : undefined;
    const label = item?.label || '字幕';
    const hadBurn = burnSubStreamRef.current !== null;

    // 位图字幕：走烧录地址切换
    const burnStream = burnSubtitleStreamOf(item);
    if (item && burnStream !== null) {
      if (subtitleIdRef.current === id && burnSubStreamRef.current === burnStream) {
        syncLibrarySettingsUi();
        return;
      }
      subtitleIdRef.current = id;
      if (!switchBurnSubStream(burnStream, `已切换字幕：${label}`)) {
        // 地址不支持烧录（如直连地址）：回退选择状态
        subtitleIdRef.current = burnSubStreamRef.current === null ? '' : subtitleIdRef.current;
        syncLibrarySettingsUi();
      }
      return;
    }

    // 切回文本字幕 / 关闭字幕：若当前在烧录，先把地址里的 sub 去掉并重建链路
    if (hadBurn) {
      subtitleIdRef.current = '';
      if (!switchBurnSubStream(null, id ? `已切换字幕：${label}` : '已关闭字幕', !id)) {
        syncLibrarySettingsUi();
        return;
      }
      if (!id) return;
      subtitleIdRef.current = id;
      // 重建后提前挂文本字幕（与 setupHls 的 switchSeekRef 恢复无冲突）
      void attachTextSubtitle(id, label);
      return;
    }

    subtitleIdRef.current = id;
    if (!id) {
      clearSubtitle();
      syncLibrarySettingsUi();
      return;
    }
    await attachTextSubtitle(id, label);
  };

  /** 拉取文本字幕（服务端转好的 WebVTT）并挂到 ArtPlayer */
  const attachTextSubtitle = async (id: string, label: string) => {
    const art = artRef.current;
    const lib = libraryTracksRef.current;
    if (!art || !lib) return;
    // 内嵌字幕提取要顺序扫完整个文件：32GB 级 4K MKV 首次约需 1 分钟（服务端缓存后立即返回）。
    // 期间顶部提示必须常驻（普通提示 2.5s 就淡出，用户会误以为「选了字幕没反应」）；
    // 超过 1.5s 仍未返回时再补充耗时说明，避免正常小文件也闪现长文案。
    showHint(`字幕加载中：${label}…`, true);
    const slowTimer = setTimeout(() => {
      if (subtitleIdRef.current === id) {
        showHint(`字幕提取中：${label}（大文件首次提取约需 1 分钟，请稍候）…`, true);
      }
    }, 1500);
    const url = buildLibrarySubtitleUrl(lib.relPath, id, lib.exp, lib.sig);
    let tempBlobUrl = '';
    try {
      const res = await fetch(url, { credentials: 'same-origin' });
      if (!res.ok) {
        let reason = `HTTP ${res.status}`;
        try {
          const data = (await res.json()) as { error?: string };
          if (data?.error) reason = data.error;
        } catch {
          /* 非 JSON 响应 */
        }
        throw new Error(reason);
      }
      const vtt = await res.text();
      // 过期请求：期间已换集/选了别的字幕
      if (subtitleIdRef.current !== id) return;
      tempBlobUrl = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
      await art.subtitle.switch(tempBlobUrl, { type: 'vtt', name: label });
      // 新字幕轨 cues 偏移归零：恢复用户设置的偏移量（等 cues 就绪后再生效，见 subtitleLoad）
      if (subtitleOffsetRef.current) applySubtitleOffset(subtitleOffsetRef.current);
      showHint(`已切换字幕：${label}`);
    } catch (err) {
      if (subtitleIdRef.current === id) {
        subtitleIdRef.current = '';
        clearSubtitle();
      }
      showHint(`字幕加载失败：${err instanceof Error ? err.message : '未知错误'}`, false, 6000);
    } finally {
      clearTimeout(slowTimer);
      if (tempBlobUrl) {
        try {
          URL.revokeObjectURL(tempBlobUrl);
        } catch {
          /* 忽略 */
        }
      }
      syncLibrarySettingsUi();
    }
  };

  /**
   * 切换音轨：切到该音轨对应的转码播放列表（清单里的 playbackUrl，或沿用当前地址改 audio 参数），
   * 重建播放链路并接续当前播放位置与播放/暂停状态（仅转码 HLS 地址可切音轨）。
   * 当前正在烧录位图字幕时，新地址要保留原地址里的 `sub` 参数（清单的 playbackUrl 只带 audio）。
   */
  const applyAudioOrdinal = (ordinal: number) => {
    const art = artRef.current;
    const lib = libraryTracksRef.current;
    if (!art || !lib) return;
    const target = resolveAudioOrdinal(lib.audio, ordinal);
    const current = currentMediaUrlRef.current || '';
    const currentOrdinal = audioOrdinalFromUrl(current);
    if (target === currentOrdinal) {
      audioOrdinalRef.current = target;
      syncLibrarySettingsUi();
      return;
    }
    const item = lib.audio.find((t) => t.ordinal === target);
    let nextUrl: string | null | undefined = item?.playbackUrl || withAudioOrdinalInUrl(current, target);
    if (nextUrl && burnSubStreamRef.current !== null) {
      nextUrl =
        withBurnSubStreamInUrl(nextUrl, burnSubStreamRef.current) ||
        withAudioOrdinalInUrl(current, target) ||
        nextUrl;
    }
    if (!nextUrl) {
      showHint('当前播放地址不支持切换音轨');
      syncLibrarySettingsUi();
      return;
    }
    // 新地址若自带签名（直连播放切换音轨时会落到转码地址）：改用这份签名供字幕后端复用
    const nextSign = extractLibrarySignParams(nextUrl);
    if (nextSign?.exp && nextSign?.sig) {
      lib.exp = nextSign.exp;
      lib.sig = nextSign.sig;
    }
    const time = typeof art.currentTime === 'number' && Number.isFinite(art.currentTime) ? art.currentTime : 0;
    const play = !(art.video?.paused ?? true);
    audioOrdinalRef.current = target;
    switchSeekRef.current = { time, play };
    restoredRef.current = false;
    recoveryRef.current = new PlaybackRecovery();
    endedRef.current = false;
    setupMedia(art.video, nextUrl);
    syncLibrarySettingsUi();
    showHint(`已切换音轨：${item?.label || `音轨 ${target + 1}`}`);
  };

  /** 换集/切到非媒体库地址时重置音轨与字幕选择 */
  const resetLibraryTrackState = () => {
    tracksRequestSeqRef.current += 1;
    libraryTracksRef.current = null;
    const hadSubtitle = Boolean(subtitleIdRef.current);
    audioOrdinalRef.current = 0;
    subtitleIdRef.current = '';
    subtitleOffsetRef.current = 0;
    burnSubStreamRef.current = null;
    if (hadSubtitle) clearSubtitle();
    syncLibrarySettingsUi();
  };

  /**
   * 拉取当前媒体库播放地址的音轨/字幕清单并刷新设置面板。
   * 非媒体库地址（源站 / 代理）会清空媒体库设置项。
   */
  const refreshLibraryTracks = async (mediaUrl: string) => {
    const seq = ++tracksRequestSeqRef.current;
    const signInfo = extractLibrarySignParams(mediaUrl);
    const tracksUrl = buildLibraryTracksUrl(mediaUrl);
    if (!signInfo || !tracksUrl) {
      libraryTracksRef.current = null;
      const hadSubtitle = Boolean(subtitleIdRef.current);
      audioOrdinalRef.current = 0;
      subtitleIdRef.current = '';
      subtitleOffsetRef.current = 0;
      burnSubStreamRef.current = null;
      if (hadSubtitle) clearSubtitle();
      syncLibrarySettingsUi();
      return;
    }
    try {
      const res = await fetch(tracksUrl, { credentials: 'same-origin' });
      if (seq !== tracksRequestSeqRef.current) return;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as {
        audio?: LibraryAudioTrackItem[];
        subtitles?: LibrarySubtitleTrackItem[];
      };
      if (seq !== tracksRequestSeqRef.current) return;
      const audio = Array.isArray(data?.audio) ? data.audio : [];
      const subtitles = Array.isArray(data?.subtitles) ? data.subtitles : [];
      libraryTracksRef.current = {
        relPath: signInfo.relPath,
        exp: signInfo.exp,
        sig: signInfo.sig,
        audio,
        subtitles,
      };
      // 当前音轨以播放地址里的 audio 参数为准（切过音轨后地址已带参）；无效时回退默认/第 0 路
      audioOrdinalRef.current = resolveAudioOrdinal(audio, audioOrdinalFromUrl(mediaUrl));
      // 字幕选择与烧录状态以播放地址里的 sub 参数为准（与 Web alignSubtitleSelectionWithUrl 一致）
      const aligned = alignSubtitleSelectionWithUrl(subtitles, subtitleIdRef.current, mediaUrl);
      subtitleIdRef.current = aligned.subtitleId;
      burnSubStreamRef.current = aligned.burnSubStream;
      syncLibrarySettingsUi();
    } catch {
      if (seq !== tracksRequestSeqRef.current) return;
      libraryTracksRef.current = null;
      audioOrdinalRef.current = 0;
      subtitleIdRef.current = '';
      subtitleOffsetRef.current = 0;
      burnSubStreamRef.current = null;
      syncLibrarySettingsUi();
    }
  };

  /** 换集：重置每集状态并切换到新媒体源（不重建 ArtPlayer）。 */
  const loadEpisode = (targetUrl: string, opts?: { preserveTracks?: boolean }) => {
    if (!targetUrl) return;
    // 换集/重建链路时丢弃未消费的「切音轨续播位置」
    switchSeekRef.current = null;
    mediaHealthyRef.current = true;
    playbackStartedRef.current = false;
    videoErrorRetryUsedRef.current = false;
    restoredRef.current = false;
    lastPrefetchEnsureRef.current = 0;
    // 跳过片段按集重置：上一集已处理过不意味新一集也处理过
    handledSegmentsRef.current.clear();
    suppressedAutoRef.current.clear();
    lastSampleRef.current = 0;
    endedRef.current = false;
    updateSkipPrompt(null);
    setUndoSkip(null);
    recoveryRef.current = new PlaybackRecovery();
    // 换集时清掉上一集的预取窗口，避免带宽被旧集占用
    getVideoPrefetcher().stop();
    setError('');
    setShowPoster(true);
    // 换集/回退源站：重置音轨与字幕；仅「重建同一集的链路」（如广告过滤开关）保留选择
    if (!opts?.preserveTracks) resetLibraryTrackState();
    const art = artRef.current;
    if (!art) return;
    setupMedia(art.video, targetUrl);
    void refreshLibraryTracks(targetUrl);
  };

  // —— 创建播放器（仅一次，挂载即创建） ——
  useEffect(() => {
    if (!containerRef.current || !propsRef.current.url) return;
    const initialUrl = propsRef.current.url;
    // ArtPlayer 默认 3 秒才隐藏控制栏；桌面失去鼠标悬停后缩短为 0.8 秒。
    // 触屏没有 hover，自动隐藏会让按钮来不及点（issue #937）：改为常驻，
    // 由「点按视频 toggle」收起。CONTROL_HIDE_TIME 是 static，创建后修改立即生效。
    const touchPointer = prefersTouchPointer();
    Artplayer.CONTROL_HIDE_TIME = touchPointer ? TOUCH_CONTROL_HIDE_MS : DESKTOP_CONTROL_HIDE_MS;

    // 初始化每集状态
    mediaHealthyRef.current = true;
    playbackStartedRef.current = false;
    videoErrorRetryUsedRef.current = false;
    restoredRef.current = false;
    recoveryRef.current = new PlaybackRecovery();
    endedRef.current = false;
    handledSegmentsRef.current.clear();
    suppressedAutoRef.current.clear();
    lastSampleRef.current = 0;

    let lastSave = 0;

    // 初始地址若本身就是可直连的 MP4（媒体库本地文件 / .mp4 直链），type 与 customType
    // 需要对应走原生 video 分支；m3u8 仍交给 hls.js（customType.m3u8）。
    const initialDirect = isDirectMediaUrl(initialUrl);
    const art = new Artplayer({
      container: containerRef.current,
      url: initialUrl,
      type: initialDirect ? 'direct' : 'm3u8',
      volume: 0.8,
      autoplay: true,
      pip: true,
      autoMini: true,
      screenshot: true,
      setting: true,
      playbackRate: true,
      aspectRatio: true,
      fullscreen: true,
      fullscreenWeb: true,
      // 恒传 true，不跟设置项走：库的 miniProgressBar 插件只在构造时注册、运行时不可换，
      // 而它正是「控制栏显示时摘掉 art-mini-progress-bar」的唯一维护者。设置项只负责
      // 「关掉时不保留类名」（见下方 control 监听 + 开关变化的 useEffect）。
      // 若这里按设置传 false，播放中把开关拨回「开」就没人再管这个类名，只能手动挂类，
      // 而挂上去就会常驻——同组 CSS 会连带关掉底部渐变遮罩与进度圆点（实测过）。
      miniProgressBar: true,
      mutex: true,
      backdrop: true,
      playsInline: true,
      airplay: true,
      hotkey: false,
      theme: '#2563eb',
      lang: navigator.language.toLowerCase().startsWith('zh') ? 'zh-cn' : 'en',
      moreVideoAttr: { crossOrigin: 'anonymous', playsInline: true },
      // 上/下集放在播放键右侧：换集是看剧最高频的动作，不该让用户滚回页面下方找按钮
      controls: [
        {
          name: 'prev-episode',
          index: 11,
          position: 'left',
          html: '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24"><path fill="currentColor" d="M6 6h2v12H6V6zm3.5 6l8.5 6V6l-8.5 6z"/></svg>',
          tooltip: '上一集 (Alt+←)',
          click: () => {
            if (propsRef.current.hasPrevEpisode) propsRef.current.onPrevEpisode?.();
          },
        },
        {
          name: 'next-episode',
          index: 12,
          position: 'left',
          html: '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24"><path fill="currentColor" d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>',
          tooltip: '下一集 (Alt+→)',
          click: () => {
            if (propsRef.current.hasNextEpisode) propsRef.current.onNextEpisode?.();
          },
        },
      ],
      customType: {
        m3u8: (video: HTMLVideoElement, mediaUrl: string) => {
          setupHls(video, mediaUrl, true);
        },
        // 媒体库本地 MP4 / 直链：走原生 <video>，不经过 hls.js
        direct: (video: HTMLVideoElement, mediaUrl: string) => {
          setupDirect(video, mediaUrl);
        },
      },
    });
    artRef.current = art;
    // 字幕样式：注入行背景 CSS、首次创建时从 localStorage 载入并立即套用（跨集/跨源保持）
    ensureSubtitleStyleElement();
    if (!subtitleStyleLoadedRef.current) {
      subtitleStyleLoadedRef.current = true;
      subtitleStyleRef.current = loadSubtitleStyle();
    }
    applySubtitleStyle();
    // 媒体库视频：拉取音轨/字幕清单并注入设置面板（非媒体库地址会直接清空设置项）
    void refreshLibraryTracks(initialUrl);
    // 新字幕轨 cues 载入后恢复用户设置的偏移量（ArtPlayer 的 subtitleOffset 在无 cues 时无效）
    art.on('subtitleLoad', () => {
      if (subtitleOffsetRef.current && subtitleIdRef.current) {
        applySubtitleOffset(subtitleOffsetRef.current);
      }
      // 换轨后 subtitle.switch 会用 option.subtitle（含 style）重设字幕层，补齐自定义样式
      applySubtitleStyle();
    });

    // 音量放大：起播后（src 已就绪）才挂 Web Audio 增益图，避免空 src / CORS 误判。
    // 默认关闭（设置项 volumeBoost）：不接入时完全不碰音频链路。
    // 纯附加：不改动 ArtPlayer 的 volume/滑块/快捷键；失败时原样播放。
    art.on('video:playing', () => {
      if (!propsRef.current.volumeBoost) return;
      if (!volumeBoostRef.current) {
        volumeBoostRef.current = attachVolumeBoost(art.video);
      }
    });

    // 底部细进度条：库插件先按 control 事件挂/摘类，我们紧随其后把类名收敛到
    // 「设置开启 且 控制栏已收起」这一个目标态。本监听注册在构造之后，同一次事件里
    // 跑在插件处理器后面，所以关闭态下刚挂上的类会立刻被摘掉，收起后什么都不留。
    art.on('control', (show: boolean) => {
      syncMiniProgressBar(art.template?.$player?.classList, {
        enabled: propsRef.current.miniProgressBar,
        controlsShown: show,
      });
    });

    // 进度条区间可视化：初始渲染一次，换集 duration 变化时重绘
    renderSkipMarks();
    art.on('video:durationchange', renderSkipMarks);
    // 全屏切换 / 播放器尺寸变化会重建控件，色带随之被清掉，这里补一次重绘
    art.on('fullscreen', renderSkipMarks);
    art.on('fullscreenWeb', renderSkipMarks);
    art.on('resize', renderSkipMarks);

    /**
     * 倍速跨集保持（issue #955）。
     *
     * 换源会让媒体元素重新走一遍 load 算法，而该算法只动一个播放属性：
     * `playbackRate = defaultPlaybackRate`。所以只要让 defaultPlaybackRate 始终
     * 等于用户选的倍速，这次「归位」就变成空操作——而且一次覆盖全部重载路径：
     * 换集、直连失败转代理、video:error 重建，以及 hls.js 内部
     * recoverMediaError 的 detach/attach（那条路径不经过 setupHls，只在
     * loadEpisode 里补写 playbackRate 是够不着的）。
     *
     * 判断依据：归位时新值必然等于 defaultPlaybackRate，跳过即可。必须跳过——
     * 归位确实会派发 ratechange，无差别同步会把默认值自己写成 1，机制当场失效。
     */
    art.on('video:ratechange', () => {
      const video = art.video;
      if (video && video.playbackRate !== video.defaultPlaybackRate) {
        video.defaultPlaybackRate = video.playbackRate;
      }
    });

    // 播放页「记录当前」需要精确时间：不能依赖 5s 节流的 onTimeUpdate
    propsRef.current.onPlayerApi?.({
      getCurrentTime: () => {
        const current = artRef.current?.currentTime;
        return typeof current === 'number' && Number.isFinite(current) ? current : 0;
      },
      getDuration: () => {
        const duration = artRef.current?.duration;
        return typeof duration === 'number' && Number.isFinite(duration) ? duration : 0;
      },
      seek: (seconds) => {
        if (!Number.isFinite(seconds) || seconds < 0) return;
        try {
          artRef.current.currentTime = seconds;
        } catch {
          /* 忽略 */
        }
      },
      pause: () => {
        try {
          artRef.current?.pause();
        } catch {
          /* 忽略 */
        }
      },
      isPaused: () => artRef.current?.video?.paused ?? true,
    });

    /**
     * 读解码后的真实分辨率。
     * 单码率 m3u8 / mp4 直链的清单里没有画质字段，服务端无论如何探测不到，
     * 只有 video 元素的 videoHeight 是真的——这是「播放一次即记住画质」链路的唯一数据源。
     * loadedmetadata 在部分浏览器上 videoHeight 仍为 0，因此 resize / canplay / playing
     * 各补一次机会，不能只赌单一事件时机。
     */
    const reportVideoHeight = () => {
      const height = art.video?.videoHeight;
      if (typeof height === 'number' && height > 0) reportQuality(height);
    };
    art.on('video:loadedmetadata', reportVideoHeight);
    art.on('video:canplay', reportVideoHeight);
    // resize 不在 ArtPlayer 的视频事件转发表里，直接挂原生事件
    art.video?.addEventListener('resize', reportVideoHeight);

    art.on('video:loadedmetadata', () => {
      // ArtPlayer 运行时支持 title 选项（类型定义未覆盖），用于界面标题展示
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (art as any).title = propsRef.current.title;
      } catch { /* 忽略 */ }
    });

    art.on('video:playing', () => {
      playbackStartedRef.current = true;
      setShowPoster(false);
      // 仅在媒体真正恢复（有分片进入 buffer）后清错误遮罩：
      // 否则「视频轨挂了、音频轨先播出来」时会清掉遮罩，留下黑屏假死态
      if (mediaHealthyRef.current) setError('');
      reportVideoHeight();
    });
    art.on('video:error', () => {
      mediaHealthyRef.current = false;
      // 起播阶段的 video 元素级错误（MSE/解码偶发失败）：重建一次播放链路自愈，
      // 而不是直接钉死错误遮罩——重建后视频轨重新 append，黑屏有声即可解除
      if (!playbackStartedRef.current && !videoErrorRetryUsedRef.current) {
        videoErrorRetryUsedRef.current = true;
        showHint('播放异常，正在重试...');
        setupMedia(art.video, currentMediaUrlRef.current);
        return;
      }
      // 媒体库缓存文件不可用（被删除/损坏）：回退到源站地址继续播放。
      // 只在「当前地址是媒体库文件」时回退：切回源站后即便再出错也不会来回打转
      const fallback = propsRef.current.fallbackUrl;
      if (
        (isLibraryFileUrl(currentMediaUrlRef.current) || isLibraryTranscodeUrl(currentMediaUrlRef.current)) &&
        fallback
      ) {
        showHint('媒体库缓存不可用，已回退源站播放');
        loadEpisode(fallback);
        return;
      }
      setError('视频播放失败，请尝试其他视频源');
    });
    art.on('video:timeupdate', () => {
      const now = Date.now();
      if (now - lastSave > 5000) {
        lastSave = now;
        propsRef.current.onTimeUpdate?.(art.currentTime, art.duration);
      }
      // 每 30s 续跑一次前向预取窗口（ensure 幂等，窗口未覆盖足够余量才会重建）
      if (now - lastPrefetchEnsureRef.current > 30_000) {
        lastPrefetchEnsureRef.current = now;
        // 用 currentMediaUrlRef（代理回退后的实际地址）：否则预取的 key 与
        // loader 读取的 key 不一致，缓存永不命中且直连 fetch 白耗流量
        ensurePrefetch(currentMediaUrlRef.current, art.currentTime);
      }

      // —— 跳过片段判定 ——
      const p = propsRef.current;
      const current = art.currentTime;
      const duration = art.duration;
      const previous = lastSampleRef.current;
      lastSampleRef.current = current;
      const segments = resolveSegments(p.skipMark, duration);

      // 结尾片段：只认连续播放越过起点；拖动进度条、刚写入标记、进度恢复造成的大跳变
      // 都不自动结束，只显示按钮由用户决定。是否结束由合并后的 autoSkipSegments 控制
      // （片头/中段跳段，片尾结束本集，是否连播下一集仍看 autoplayNext）。
      if (
        p.autoSkipSegments &&
        restoredRef.current &&
        playbackStartedRef.current &&
        findCrossedEnding(segments, previous, current)
      ) {
        const ending = segments.find(
          (s) => s.type === 'ending' && previous < s.start && current >= s.start
        );
        finishBySkip(ending);
        return;
      }

      // 片头/中段片段：命中则自动跳到末尾（同一类操作，共用 autoSkipSegments 开关）；
      // 已处理过的片段本集不再反复拉扯。
      const active = findActiveSegment(segments, current);
      if (
        active &&
        active.type !== 'ending' &&
        p.autoSkipSegments &&
        !handledSegmentsRef.current.has(segmentKey(active)) &&
        !suppressedAutoRef.current.has(segmentKey(active)) &&
        restoredRef.current &&
        playbackStartedRef.current
      ) {
        if (skipTo(active.end)) {
          handledSegmentsRef.current.add(segmentKey(active));
          rememberSkip(current, active);
          showHint(active.type === 'opening' ? '已跳过片头' : '已跳过中段');
        }
      }

      // 按钮提示：当前落在某个未处理片段内（结尾片段显示「跳过片尾」）
      const prompt =
        active && !handledSegmentsRef.current.has(segmentKey(active)) ? active : null;
      updateSkipPrompt(prompt);
    });
    art.on('video:seeked', () => {
      ensurePrefetch(currentMediaUrlRef.current, art.currentTime);
      // seek 是用户主动行为：拉平采样基准，避免下一拍被误判为「连续越过片尾」。
      // 暂停中 seek 不会触发 timeupdate，这里也同步刷新按钮的显隐。
      const current = art.currentTime;
      lastSampleRef.current = current;
      const segments = resolveSegments(propsRef.current.skipMark, art.duration);
      const active = findActiveSegment(segments, current);
      const prompt =
        active && !handledSegmentsRef.current.has(segmentKey(active)) ? active : null;
      updateSkipPrompt(prompt);
    });
    art.on('video:pause', () => {
      // 跳过片尾会主动 pause：此时已按「看完」处理，不能再把片尾位置写回进度
      if (!endedRef.current) propsRef.current.onPause?.(art.currentTime, art.duration);
      // 暂停 = 预取黄金窗口：解除限速并无限铺满整集（用户主动行为，带宽占用可接受）
      // waiting 触发的限速在此解除，否则黄金窗口会被 500ms 轮询冻结
      getVideoPrefetcher().setThrottled(false);
      ensurePrefetch(currentMediaUrlRef.current, art.currentTime, 0);
    });
    art.on('video:waiting', () => {
      // 卡顿：预取临时让出带宽给播放
      getVideoPrefetcher().setThrottled(true);
    });
    art.on('video:playing', () => {
      getVideoPrefetcher().setThrottled(false);
    });
    art.on('video:ended', () => {
      // finishBySkip 已经手动走过结束链路：这里不能重复触发 onEnded
      if (endedRef.current) return;
      endedRef.current = true;
      updateSkipPrompt(null);
      propsRef.current.onEnded?.();
    });

    // —— 键盘快捷键（旧版 hotkey:false + 自定义逻辑的移植） ——
    const shortcuts = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      // 输入框或按钮获得焦点时不劫持按键：否则空格会吞掉按钮的默认激活
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.closest('button')) return;
      const current = artRef.current;
      if (!current) return;
      if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); return; } // 由父层处理集数切换
      if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); return; }
      switch (e.key) {
        case 'ArrowLeft':
          if (current.currentTime > 5) { current.currentTime -= 5; showHint('快退 5s'); e.preventDefault(); }
          break;
        case 'ArrowRight':
          if (current.duration - current.currentTime > 5) { current.currentTime += 5; showHint('快进 5s'); e.preventDefault(); }
          break;
        case 'ArrowUp':
          if (current.volume < 1) { current.volume = Math.min(1, current.volume + 0.1); showHint(`音量 ${Math.round(current.volume * 100)}%`); e.preventDefault(); }
          break;
        case 'ArrowDown':
          if (current.volume > 0) { current.volume = Math.max(0, current.volume - 0.1); showHint(`音量 ${Math.round(current.volume * 100)}%`); e.preventDefault(); }
          break;
        case ' ':
          current.toggle(); showHint('播放/暂停'); e.preventDefault();
          break;
        case 'f': case 'F':
          current.fullscreen = !current.fullscreen; e.preventDefault();
          break;
        // 标记类快捷键一律要求 Shift：这几键会直接写盘并影响整部剧，
        // 单键太容易误触（误记片头 = 之后每集都被跳过一大段）
        case 'i': case 'I':
          if (!e.shiftKey) break;
          propsRef.current.onRecordSegment?.({
            type: 'opening',
            start: 0,
            end: round1(current.currentTime),
          });
          e.preventDefault();
          break;
        case 'o': case 'O':
          if (!e.shiftKey) break;
          propsRef.current.onRecordSegment?.({
            type: 'ending',
            start: round1(current.currentTime),
            end: -1,
          });
          e.preventDefault();
          break;
        case 's': case 'S':
          if (!e.shiftKey) break;
          propsRef.current.onPendingStart(round1(current.currentTime));
          showHint('片段起点已记录，播放到终点后按 Shift+E');
          e.preventDefault();
          break;
        case 'e': case 'E': {
          if (!e.shiftKey) break;
          const start = propsRef.current.pendingStart;
          if (start === null) {
            showHint('请先按 Shift+S 记录片段起点');
          } else {
            const end = round1(current.currentTime);
            propsRef.current.onPendingStart(null);
            propsRef.current.onRecordSegment?.({ type: 'middle', start, end });
          }
          e.preventDefault();
          break;
        }
      }
    };
    document.addEventListener('keydown', shortcuts);

    // —— 移动端长按 3 倍速 ——
    let longPressTimer: ReturnType<typeof setTimeout> | null = null;
    let isLongPress = false;
    let originalRate = 1.0;
    const el = containerRef.current;

    // 全屏时播放器覆盖整个视口，无法依赖 mouseleave 判断“移出播放器”。
    // 改为按鼠标活动计时：停止移动后快速收起控制栏，移动时立即显示。
    let controlHideTimer: ReturnType<typeof setTimeout> | null = null;
    const showControlsOnPointerMove = () => {
      art.controls.show = true;
      if (controlHideTimer) clearTimeout(controlHideTimer);
      controlHideTimer = setTimeout(() => {
        if (!art.setting.show) art.controls.show = false;
      }, 800);
    };
    const hideControlsOnMouseLeave = () => {
      if (controlHideTimer) clearTimeout(controlHideTimer);
      controlHideTimer = null;
      art.controls.show = false;
    };
    // 触屏不监听 mousemove/mouseleave，也跳过初始显示：iOS 点按视频的合成事件
    // 序列是 mousemove → click，若 mousemove 先把 show 置 true，紧跟的 ArtPlayer
    // click toggle 会把它翻回 false——控制栏「闪一下即隐」，正是 issue #937 的病灶
    if (!touchPointer) {
      el?.addEventListener('mousemove', showControlsOnPointerMove);
      el?.addEventListener('mouseleave', hideControlsOnMouseLeave);
      showControlsOnPointerMove();
    }

    const onTouchStart = (e: TouchEvent) => {
      if (art.video?.paused) return;
      // 已有触控在处理时忽略新手指：否则第二指会把 originalRate 捕获成 3.0，
      // 松手后倍速永久卡在 3x；旧定时器句柄也会被覆盖成无法清除的幽灵触发
      if (isLongPress || longPressTimer) return;
      // 控制栏 / 设置面板上的长按不触发倍速（按住进度条拖动、长按倍速菜单项会误触）
      if ((e.target as HTMLElement).closest?.('.art-controls, .art-settings')) return;
      originalRate = art.video.playbackRate;
      longPressTimer = setTimeout(() => {
        if (art.video?.paused) return;
        art.video.playbackRate = 3.0;
        isLongPress = true;
        showHint('3 倍速');
      }, 500);
    };
    const onTouchEnd = () => {
      if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
      if (isLongPress) {
        art.video.playbackRate = originalRate;
        isLongPress = false;
        showHint(`${originalRate} 倍速`);
      }
    };
    const onTouchMove = (e: TouchEvent) => {
      if (isLongPress) e.preventDefault();
    };
    // ArtPlayer 的 contextmenu 组件只在桌面端初始化（移动端构造函数里跳过 init），
    // 长按倍速因而会连带呼出系统原生菜单/气泡。播放器表面没有可用的原生菜单，统一抑制
    const onContextMenu = (e: Event) => e.preventDefault();
    el?.addEventListener('touchstart', onTouchStart, { passive: false });
    el?.addEventListener('touchend', onTouchEnd);
    el?.addEventListener('touchcancel', onTouchEnd);
    el?.addEventListener('touchmove', onTouchMove, { passive: false });
    el?.addEventListener('contextmenu', onContextMenu);

    // 卸载与页面隐藏时保存进度
    const saveOnHide = () => {
      if (document.visibilityState === 'hidden' && !endedRef.current) {
        propsRef.current.onPause?.(art.currentTime, art.duration);
      }
    };
    document.addEventListener('visibilitychange', saveOnHide);

    return () => {
      // 卸载前刷一次最终进度，避免丢失最后几秒。
      // 已自然播完的集数不回写，避免覆盖 onEnded 里清除的「已看完」记录
      if (!endedRef.current) {
        try {
          propsRef.current.onPause?.(art.currentTime, art.duration);
        } catch { /* 忽略 */ }
      }
      document.removeEventListener('keydown', shortcuts);
      document.removeEventListener('visibilitychange', saveOnHide);
      volumeBoostRef.current?.dispose();
      volumeBoostRef.current = null;
      if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
      el?.removeEventListener('touchstart', onTouchStart);
      el?.removeEventListener('touchend', onTouchEnd);
      el?.removeEventListener('touchcancel', onTouchEnd);
      el?.removeEventListener('touchmove', onTouchMove);
      el?.removeEventListener('contextmenu', onContextMenu);
      art.video?.removeEventListener('resize', reportVideoHeight);
      el?.removeEventListener('mousemove', showControlsOnPointerMove);
      el?.removeEventListener('mouseleave', hideControlsOnMouseLeave);
      if (controlHideTimer) clearTimeout(controlHideTimer);
      // 让挂起的轨道清单/字幕请求失效
      tracksRequestSeqRef.current += 1;
      restoreCleanupRef.current?.();
      restoreCleanupRef.current = null;
      Artplayer.CONTROL_HIDE_TIME = ART_DEFAULT_CONTROL_HIDE_MS;
      hlsRef.current?.destroy();
      hlsRef.current = null;
      recoveryRef.current?.dispose();
      getVideoPrefetcher().stop();
      // 播放页可能仍持有读取接口：销毁前显式置空，避免「记录当前」读到已销毁实例
      propsRef.current.onPlayerApi?.(null);
      art.destroy();
      artRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // —— 音量放大开关：播放中改设置即时生效，不必等重新起播 ——
  // 关闭走「单位增益直通」而不是拆链：createMediaElementSource 之后元素输出只走
  // 音频图，拆链会永久静音且无法恢复直连，所以只旁路增益与限幅。
  useEffect(() => {
    const video = artRef.current?.video as HTMLVideoElement | undefined;
    if (!video) return;
    if (volumeBoost) {
      volumeBoostRef.current = attachVolumeBoost(video) ?? volumeBoostRef.current;
      volumeBoostRef.current?.setBoost(true);
    } else {
      volumeBoostRef.current?.setBoost(false);
    }
  }, [volumeBoost]);

  // —— 底部细进度条开关：播放中改设置即时生效，不用重开视频 ——
  // 按「当前可见状态 + 设置」收敛，而不是无条件挂类：控制栏可见时挂着类名虽然不会让
  // 控制栏跳位（库样式里 art-control-show 的规则排在后面），但同组的
  // background-image:none 与 .art-progress-indicator{display:none!important} 会无条件
  // 生效——底部渐变遮罩和进度圆点就这么没了。所以任何时候都不留常驻类名。
  useEffect(() => {
    const player = artRef.current?.template?.$player;
    if (!player) return;
    syncMiniProgressBar(player.classList, {
      enabled: miniProgressBar,
      controlsShown: player.classList.contains(CONTROL_SHOW_CLASS),
    });
  }, [miniProgressBar]);

  // —— 上/下集禁用态：走 ArtPlayer 的 controls API 更新样式，不直接改 DOM ——
  // 直接 querySelector 改 style 在控件重建（切全屏/播放器重绘）后不会恢复，且依赖内部 class 名。
  useEffect(() => {
    const controls = artRef.current?.controls;
    if (!controls) return;
    controls.update({
      name: 'prev-episode',
      style: { opacity: hasPrevEpisode ? '1' : '0.4', pointerEvents: hasPrevEpisode ? 'auto' : 'none' },
    });
    controls.update({
      name: 'next-episode',
      style: { opacity: hasNextEpisode ? '1' : '0.4', pointerEvents: hasNextEpisode ? 'auto' : 'none' },
    });
  }, [hasPrevEpisode, hasNextEpisode, url]);

  // —— 标记变化：重置采样基准并立即刷新提示 ——
  // 刚写入片段时当前时间可能恰好等于新边界，若沿用上一拍采样会被判成
  // 「连续越过」而当场触发；把基准拉平后本集只保留手动按钮，下一集才自动。
  // 顺带覆盖暂停中修改标记的场景（没有 timeupdate 也要让按钮即时出现/消失）。
  useEffect(() => {
    const art = artRef.current;
    if (!art) return;
    const current = art.currentTime;
    lastSampleRef.current = Number.isFinite(current) ? current : 0;
    const segments = resolveSegments(skipMark, art.duration);
    const active = findActiveSegment(segments, current);
    const prompt =
      active && !handledSegmentsRef.current.has(segmentKey(active)) ? active : null;
    updateSkipPrompt(prompt);
    renderSkipMarks();
  }, [skipMark]);

  // —— 换集：仅切换 HLS 源，不重建播放器（保留网页全屏等状态） ——
  const firstUrlRef = useRef(true);
  useEffect(() => {
    // 挂载时的首次由创建 effect 的 customType 触发，跳过避免重复加载
    if (firstUrlRef.current) { firstUrlRef.current = false; return; }
    loadEpisode(url);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url]);

  // —— 广告过滤开关变化：重建 HLS loader（无需重建整个播放器） ——
  const firstAdFilterRef = useRef(true);
  useEffect(() => {
    if (firstAdFilterRef.current) { firstAdFilterRef.current = false; return; }
    // 只有 HLS 链路需要重建 loader；媒体库本地 MP4 / 直链没有分片可过滤，保持不变
    if (artRef.current && hlsRef.current) {
      // 用当前实际媒体地址：代理回退生效时切广告过滤不应跳回直连形式；
      // 同一集的播放链路重建保留已选音轨/字幕（地址里已带 audio 参数）
      loadEpisode(currentMediaUrlRef.current || propsRef.current.url, { preserveTracks: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adFilter]);

  return (
    <div className="relative w-full h-full">
      <div ref={containerRef} className="w-full h-full" style={{ WebkitTouchCallout: 'none' }} />
      {showPoster && !error && (
        <div
          className="absolute inset-0 bg-black pointer-events-none"
          style={{
            backgroundImage: 'url(/player-poster.png)',
            backgroundSize: 'contain',
            backgroundPosition: 'center',
            backgroundRepeat: 'no-repeat',
          }}
        />
      )}
      {!error && skipPrompt && (
        <button
          type="button"
          className="absolute bottom-16 left-1/2 -translate-x-1/2 z-10 rounded-full bg-black/70 px-4 py-2 text-sm text-white transition-colors hover:bg-black/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          onClick={() => {
            if (skipPrompt.type === 'ending') {
              finishBySkip(skipPrompt);
              return;
            }
            const from = artRef.current?.currentTime ?? 0;
            if (skipTo(skipPrompt.end)) {
              handledSegmentsRef.current.add(segmentKey(skipPrompt));
              rememberSkip(from, skipPrompt);
              updateSkipPrompt(null);
              showHint(skipPrompt.type === 'opening' ? '已跳过片头' : '已跳过中段');
            }
          }}
        >
          {skipPrompt.type === 'ending'
            ? '跳过片尾'
            : skipPrompt.type === 'opening'
              ? '跳过片头'
              : '跳过中段'}
        </button>
      )}
      {error && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/80">
          <p className="text-danger text-sm">{error}</p>
          <button className="btn-ghost text-xs" onClick={() => location.reload()}>
            重新加载
          </button>
        </div>
      )}
      {(hint || undoSkip) && (
        <div className="absolute top-4 left-1/2 -translate-x-1/2 z-10 flex items-center gap-2 rounded-full bg-black/70 px-3 py-1.5 text-sm text-white animate-fade-in">
          {/* 撤销窗口比普通提示长：hint 已淡出时仍要让用户知道刚才跳过了什么 */}
          <span className="pointer-events-none">
            {hint || (undoSkip ? `已跳过${SEGMENT_LABELS[undoSkip.segment.type]}` : '')}
          </span>
          {undoSkip && (
            <button
              type="button"
              className="pointer-events-auto shrink-0 rounded-full bg-white/20 px-2 py-0.5 text-xs font-medium transition-colors hover:bg-white/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              onClick={undoLastSkip}
            >
              撤销
            </button>
          )}
        </div>
      )}
      {autoplayNext && !error && (
        <div className="absolute bottom-16 right-3 text-[10px] text-muted bg-black/50 px-2 py-0.5 rounded pointer-events-none">
          自动连播已开启
        </div>
      )}
    </div>
  );
}
