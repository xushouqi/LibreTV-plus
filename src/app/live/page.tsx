'use client';

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/client-api';
import { copyToClipboard } from '@/lib/clipboard';
import { Header } from '@/components/header';
// 播放器（artplayer + hls.js）按需加载：拆出独立 chunk，不占首屏 First Load JS
import dynamic from 'next/dynamic';
const LivePlayer = dynamic(() => import('@/components/live-player').then((m) => m.LivePlayer), {
  ssr: false,
  loading: () => (
    <div className="w-full h-full flex items-center justify-center bg-black">
      <Spinner size="lg" />
    </div>
  ),
});
import { LiveChannelList, type LiveChannelItem } from '@/components/live-channel-list';
import { LiveEpgPanel } from '@/components/live-epg-panel';
import { Spinner } from '@/components/states';
import { useAuth } from '@/components/auth';
import { allLiveSources, useAppStore } from '@/lib/store';
import {
  channelHasUrl,
  channelUrls,
  mergeChannels,
  type ChannelLine,
} from '@/lib/live-channel-merge';
import { pickPreferredLine } from '@/lib/live-channel-filter';
import { cn, hostnameOf } from '@/lib/utils';
import { SmartImage } from '@/components/smart-image';
import { Icon } from '@/components/icon';

/**
 * 直播页：左侧播放器 + 频道信息（含多线路切换）+ 节目单；右侧频道侧栏。
 * - 状态由 URL 驱动（?url=&name=&group=&tvgId=&epg=），支持频道深链与刷新保持；
 * - 跨源同名频道合并为一个频道（多线路），测活后自动优先使用最优线路；
 * - 换台路径：侧栏点击、全局 ↑↓ 键盘、播放器控制条上一台/下一台（全屏可用）；
 * - 移动端侧栏为底部抽屉（右下角 FAB 呼出，选中频道后自动收起）。
 */
export default function LivePage() {
  return (
    <Suspense>
      <LiveContent />
    </Suspense>
  );
}

interface ActiveChannelState {
  channel: LiveChannelItem;
  /** 当前实际播放的线路 URL（多线路频道下可能是 lines 里的一条） */
  url: string;
}

function LiveContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  // 精确订阅所需字段：任何其他 store 变化（如测活写回）不应触发本组件重渲染
  const liveSelectedUrls = useAppStore((s) => s.liveSelectedUrls);
  const liveEnvSources = useAppStore((s) => s.liveEnvSources);
  const liveSubscriptions = useAppStore((s) => s.liveSubscriptions);
  const liveFavorites = useAppStore((s) => s.liveFavorites);
  const imageProxyMode = useAppStore((s) => s.imageProxyMode);
  const volumeBoost = useAppStore((s) => s.volumeBoost);
  const customImageProxy = useAppStore((s) => s.customImageProxy);
  const { verified } = useAuth();
  const [copied, setCopied] = useState(false);
  // 移动端频道抽屉开合
  const [listOpen, setListOpen] = useState(false);
  const [logoFailed, setLogoFailed] = useState(false);
  /** 侧栏上报的筛选排序结果（键盘换台沿此列表顺序）；ref 存储，不触发重渲染 */
  const filteredRef = useRef<LiveChannelItem[]>([]);
  /** 当前频道镜像：selectChannel 内读取最近一次播放的频道，用于记录"上一个频道" */
  const currentChannelRef = useRef<ActiveChannelState | undefined>(undefined);
  /** 上一个频道：退格键/按钮一键切回（电视遥控器 back 键习惯） */
  const lastChannelRef = useRef<ActiveChannelState | null>(null);

  // 仅聚合已启用的直播源（设置 → 直播源中的勾选状态）
  const sources = useMemo(() => {
    const selected = new Set(liveSelectedUrls);
    return allLiveSources({ liveEnvSources, liveSubscriptions }).filter((s) => selected.has(s.url));
  }, [liveSelectedUrls, liveEnvSources, liveSubscriptions]);

  // 聚合全部直播源的 M3U 解析结果（单源失败不影响整体）
  const playlistsQuery = useQuery({
    queryKey: ['livePlaylists', sources.map((s) => s.url).join('|')],
    queryFn: async () => {
      const results = await Promise.allSettled(sources.map((s) => api.livePlaylist(s.url)));
      return sources.map((source, i) => ({ source, result: results[i] }));
    },
    enabled: verified && sources.length > 0,
    staleTime: 10 * 60_000,
  });

  // 跨源合并同名频道为多线路：按启用源顺序取首条为主线路，过滤推广占位条目
  const { channels, groups, failedCount, failedSources } = useMemo(() => {
    const raw: LiveChannelItem[] = [];
    let failed = 0;
    const failedNames: string[] = [];
    for (const { source, result } of playlistsQuery.data ?? []) {
      if (result.status !== 'fulfilled') {
        failed++;
        failedNames.push(source.name || hostnameOf(source.url));
        continue;
      }
      for (const c of result.value.channels) {
        raw.push({ ...c, epg: source.epg, sourceUrl: source.url, sourceName: source.name || hostnameOf(source.url) });
      }
    }
    const list = mergeChannels(raw);
    const groups = [...new Set(list.map((c) => c.group).filter((g): g is string => Boolean(g)))].sort(
      (a, b) => a.localeCompare(b, 'zh')
    );
    return { channels: list, groups, failedCount: failed, failedSources: failedNames };
  }, [playlistsQuery.data]);

  // 当前频道：优先取列表内完整对象（含台标 / 多线路），否则由 URL 参数重建
  const currentUrl = searchParams.get('url') || '';
  const currentChannel = useMemo<LiveChannelItem | undefined>(() => {
    const found = channels.find((c) => channelHasUrl(c, currentUrl));
    if (found) return found;
    if (!currentUrl) return undefined;
    return {
      id: searchParams.get('tvgId') || currentUrl,
      url: currentUrl,
      name: searchParams.get('name') || '未知频道',
      group: searchParams.get('group') || undefined,
      tvgId: searchParams.get('tvgId') || undefined,
      epg: searchParams.get('epg') || undefined,
    };
  }, [channels, currentUrl, searchParams]);

  /** 当前播放线路；多线路频道里 currentUrl 可能不是主线路 */
  const activeLine = useMemo<ChannelLine | undefined>(() => {
    if (!currentChannel) return undefined;
    const lines = currentChannel.lines ?? [];
    return lines.find((l) => l.url === currentUrl) ?? { url: currentUrl, sourceUrl: currentChannel.sourceUrl, epg: currentChannel.epg };
  }, [currentChannel, currentUrl]);

  useEffect(() => {
    setLogoFailed(false);
  }, [currentChannel?.url]);

  useEffect(() => {
    if (currentChannel) currentChannelRef.current = { channel: currentChannel, url: currentUrl };
  }, [currentChannel, currentUrl]);

  const selectChannel = useCallback(
    (c: LiveChannelItem, lineUrl?: string) => {
      const targetUrl = lineUrl || c.url;
      const line = c.lines?.find((l) => l.url === targetUrl);
      const cur = currentChannelRef.current;
      if (cur && cur.channel.url !== c.url && cur.url !== targetUrl) lastChannelRef.current = cur;
      const sp = new URLSearchParams({ url: targetUrl, name: c.name });
      if (c.group) sp.set('group', c.group);
      if (c.tvgId) sp.set('tvgId', c.tvgId);
      const epg = line?.epg ?? c.epg;
      if (epg) sp.set('epg', epg);
      router.replace(`/live?${sp.toString()}`, { scroll: false });
      useAppStore.getState().addLiveRecent({
        url: targetUrl,
        name: c.name,
        logo: c.logo,
        group: c.group,
        tvgId: c.tvgId,
        epg,
        sourceUrl: line?.sourceUrl ?? c.sourceUrl,
      });
    },
    [router]
  );

  const handleFilteredChange = useCallback((list: LiveChannelItem[]) => {
    filteredRef.current = list;
  }, []);

  /** 沿侧栏当前筛选排序的列表顺序切上一台/下一台（循环） */
  const switchChannelByOffset = useCallback(
    (delta: 1 | -1) => {
      const list = filteredRef.current;
      if (list.length === 0) return;
      const nowUrl = new URLSearchParams(window.location.search).get('url') || '';
      const idx = list.findIndex((c) => channelHasUrl(c, nowUrl));
      const next =
        idx === -1 ? (delta === 1 ? 0 : list.length - 1) : (idx + delta + list.length) % list.length;
      const target = list[next];
      // 多线路频道：若已有测活结果，自动选最优线路，避免切到已知失效线路
      const preferred = pickPreferredLine(target, (u) => useAppStore.getState().liveProbeResults[u]);
      selectChannel(target, preferred.probe ? preferred.url : undefined);
    },
    [selectChannel]
  );

  const goPrevChannel = useCallback(() => switchChannelByOffset(-1), [switchChannelByOffset]);
  const goNextChannel = useCallback(() => switchChannelByOffset(1), [switchChannelByOffset]);

  /** 切回上一个频道（Backspace / 信息条按钮） */
  const backToPrevChannel = useCallback(() => {
    const prev = lastChannelRef.current;
    if (!prev) return;
    lastChannelRef.current = null;
    selectChannel(prev.channel, prev.url);
  }, [selectChannel]);

  const switchLine = useCallback(
    (c: LiveChannelItem, url: string) => {
      if (url === currentUrl) return;
      // 手动切换线路：把当前线路记为上一台，退格可回退
      lastChannelRef.current = { channel: c, url: currentUrl };
      selectChannel(c, url);
    },
    [currentUrl, selectChannel]
  );

  // 全局键盘：↑↓ 直接切台，Backspace 切回上一个频道。
  // 输入框/列表光标导航场景让位（列表聚焦时由列表内 ↑↓ 管理光标）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const isChannelKey = e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Backspace';
      if (!isChannelKey) return;
      if (e.repeat || e.altKey || e.ctrlKey || e.metaKey) return;
      const target = e.target as HTMLElement | null;
      if (target) {
        if (target.isContentEditable) return;
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        if (target.closest('[data-channel-list]')) return;
      }
      e.preventDefault();
      if (e.key === 'Backspace') backToPrevChannel();
      else switchChannelByOffset(e.key === 'ArrowDown' ? 1 : -1);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [switchChannelByOffset, backToPrevChannel]);

  const handleSelect = useCallback(
    (c: LiveChannelItem) => {
      // 多线路频道点击时，按已有测活结果自动选最优线路（未测活则主线路）
      const preferred = pickPreferredLine(c, (u) => useAppStore.getState().liveProbeResults[u]);
      selectChannel(c, preferred.probe ? preferred.url : undefined);
      // 移动端抽屉：选中即收起
      setListOpen(false);
    },
    [selectChannel]
  );

  if (!verified) {
    return (
      <div className="min-h-screen flex flex-col">
        <Header />
        <div className="flex-1 flex items-center justify-center">
          <p className="text-faint text-sm">等待访问验证...</p>
        </div>
      </div>
    );
  }

  const logo = currentChannel?.logo;
  const lineCount = currentChannel ? channelUrls(currentChannel).length : 0;
  // 收藏态按频道判断：任一线路被收藏即视为已收藏
  const isFavorite = currentChannel
    ? channelUrls(currentChannel).some((u) => liveFavorites.includes(u))
    : false;
  const toggleFavorite = () => {
    if (!currentChannel) return;
    const st = useAppStore.getState();
    const urls = channelUrls(currentChannel);
    const anyFav = urls.some((u) => st.liveFavorites.includes(u));
    for (const u of urls) {
      const has = st.liveFavorites.includes(u);
      if ((anyFav && has) || (!anyFav && u === currentUrl)) st.toggleLiveFavorite(u);
    }
  };
  const hasPrev = Boolean(lastChannelRef.current);

  return (
    <div className="min-h-screen flex flex-col">
      <Header showSearch />
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 py-4">
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_340px] gap-4">
          {/* 主栏：播放器 + 信息条 + 节目单 */}
          <div className="min-w-0">
            <div className="aspect-video bg-black rounded-xl overflow-hidden ring-1 ring-line/70 shadow-sm">
              {currentUrl ? (
                <LivePlayer
                  url={currentUrl}
                  title={currentChannel?.name || '直播'}
                  hasAltLines={lineCount > 1}
                  onPrevChannel={goPrevChannel}
                  onNextChannel={goNextChannel}
                  volumeBoost={volumeBoost}
                />
              ) : (
                <div className="w-full h-full flex flex-col items-center justify-center gap-3 bg-black">
                  <span className="live-dot" />
                  <p className="text-white/70 text-sm px-6 text-center">
                    {sources.length === 0
                      ? liveEnvSources.length + liveSubscriptions.length > 0
                        ? '所有直播源均已停用，请在设置中勾选启用'
                        : '请先在设置中添加直播源（M3U 订阅）'
                      : playlistsQuery.isLoading
                        ? '频道列表加载中...'
                        : '从右侧或下方选择一个频道开始观看'}
                  </p>
                </div>
              )}
            </div>

            {/* 频道信息条 */}
            {currentChannel && (
              <section className="bg-surface-raised border border-line rounded-xl p-3 mt-3">
                <div className="flex items-start gap-3">
                  <div className="w-11 h-11 shrink-0 rounded-lg bg-chip flex items-center justify-center overflow-hidden ring-1 ring-line/60">
                    {logo && !logoFailed ? (
                      <SmartImage
                        url={logo}
                        mode={imageProxyMode}
                        customProxy={customImageProxy}
                        alt=""
                        className="w-full h-full object-contain"
                        onExhausted={() => setLogoFailed(true)}
                      />
                    ) : (
                      <span className="text-sm text-faint font-medium">{currentChannel.name.slice(0, 1)}</span>
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="live-dot shrink-0" />
                      <h1 className="text-base font-semibold text-content truncate">{currentChannel.name}</h1>
                      {currentChannel.group && (
                        <span className="tag bg-chip text-faint shrink-0 hidden sm:inline-flex">
                          {currentChannel.group}
                        </span>
                      )}
                      {lineCount > 1 && (
                        <span className="tag bg-accent/10 text-accent shrink-0">
                          {lineCount} 条线路
                        </span>
                      )}
                    </div>
                    {/* 来源 + 当前线路地址（手机隐藏完整地址，只显示来源） */}
                    <p className="text-xs text-faint truncate mt-1 hidden sm:block">
                      {activeLine?.label && <span className="text-muted">{activeLine.label} · </span>}
                      {currentUrl}
                    </p>
                    {activeLine?.label && (
                      <p className="text-xs text-faint truncate mt-0.5 sm:hidden">{activeLine.label}</p>
                    )}
                    {currentChannel.group && (
                      <p className="text-xs text-faint truncate mt-0.5 sm:hidden">{currentChannel.group}</p>
                    )}
                  </div>
                  <div className="flex items-center gap-0.5 shrink-0">
                    <button
                      className={cn(
                        'rounded-md p-2 transition-colors',
                        hasPrev ? 'text-muted hover:text-accent hover:bg-hover' : 'text-faint/40 cursor-default'
                      )}
                      aria-label="上一个频道"
                      title={hasPrev && lastChannelRef.current ? `上一个频道：${lastChannelRef.current.channel.name}（Backspace）` : '暂无上一个频道'}
                      disabled={!hasPrev}
                      onClick={backToPrevChannel}
                    >
                      <Icon name="undo" className="w-4 h-4" />
                    </button>
                    <button
                      className="rounded-md p-2 text-muted hover:text-accent hover:bg-hover transition-colors"
                      aria-label="上一台"
                      title="上一台（↑）"
                      onClick={goPrevChannel}
                    >
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M11 19l-7-7 7-7m8 14l-7-7 7-7"
                        />
                      </svg>
                    </button>
                    <button
                      className="rounded-md p-2 text-muted hover:text-accent hover:bg-hover transition-colors"
                      aria-label="下一台"
                      title="下一台（↓）"
                      onClick={goNextChannel}
                    >
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M13 5l7 7-7 7M5 5l7 7-7 7"
                        />
                      </svg>
                    </button>
                    <span className="w-px h-5 bg-line mx-1" aria-hidden="true" />
                    <button
                      className={cn(
                        'rounded-md p-2 transition-colors',
                        isFavorite ? 'text-warning' : 'text-muted hover:text-warning hover:bg-hover'
                      )}
                      aria-label={isFavorite ? '取消收藏' : '收藏'}
                      title={isFavorite ? '取消收藏' : '收藏'}
                      onClick={toggleFavorite}
                    >
                      <svg
                        className="w-4 h-4"
                        fill={isFavorite ? 'currentColor' : 'none'}
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.196-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.783-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z"
                        />
                      </svg>
                    </button>
                    <button
                      className="rounded-md p-2 text-muted hover:text-accent hover:bg-hover transition-colors"
                      aria-label="复制播放地址"
                      title="复制播放地址"
                      onClick={async () => {
                        const ok = await copyToClipboard(currentUrl);
                        if (ok) {
                          setCopied(true);
                          setTimeout(() => setCopied(false), 1500);
                        }
                      }}
                    >
                      {copied ? (
                        <span className="text-[10px] text-success">已复制</span>
                      ) : (
                        <Icon name="link" className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                </div>

                {/* 多线路切换条（合并频道的各条流地址，带各自来源与测活状态） */}
                {currentChannel.lines && currentChannel.lines.length > 1 && (
                  <LineSwitcher
                    lines={currentChannel.lines}
                    activeUrl={currentUrl}
                    onSwitch={(url) => switchLine(currentChannel, url)}
                  />
                )}
              </section>
            )}

            {/* 节目单 */}
            {currentChannel && (
              <section className="bg-surface-raised border border-line rounded-xl p-3 mt-3">
                <div className="flex items-center justify-between mb-2.5">
                  <h2 className="text-sm font-semibold text-content">节目单</h2>
                  {currentChannel.epg && (
                    <span className="text-[10px] text-faint">节目数据来自 XMLTV</span>
                  )}
                </div>
                <LiveEpgPanel
                  epgUrl={activeLine?.epg ?? currentChannel.epg}
                  tvgId={currentChannel.tvgId}
                  channelName={currentChannel.name}
                />
              </section>
            )}
          </div>

          {/* 移动端抽屉遮罩 */}
          {listOpen && (
            <div
              className="fixed inset-0 z-30 bg-black/50 lg:hidden"
              aria-hidden="true"
              onClick={() => setListOpen(false)}
            />
          )}

          {/* 侧栏：桌面常驻 sticky；移动端底部抽屉 */}
          <aside
            className={cn(
              'bg-surface-raised border border-line flex-col overflow-hidden',
              'fixed inset-x-0 bottom-0 z-40 h-[78vh] rounded-t-2xl shadow-2xl',
              listOpen ? 'flex' : 'hidden',
              'lg:sticky lg:top-20 lg:flex lg:h-[calc(100vh-6.5rem)] lg:rounded-xl lg:shadow-none'
            )}
          >
            {/* 抽屉把手栏（仅移动端） */}
            <div className="flex items-center justify-between px-3 pt-3 pb-1 shrink-0 lg:hidden">
              <span className="text-sm font-semibold text-content">频道列表</span>
              <button
                className="rounded-md p-1.5 text-muted hover:text-content hover:bg-hover transition-colors"
                aria-label="关闭频道列表"
                onClick={() => setListOpen(false)}
              >
                <Icon name="close" className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 min-h-0 flex flex-col">
              {playlistsQuery.isLoading && channels.length === 0 ? (
                <div className="flex-1 flex items-center justify-center">
                  <Spinner size="lg" />
                </div>
              ) : (
                <LiveChannelList
                  channels={channels}
                  groups={groups}
                  currentUrl={currentUrl}
                  onSelect={handleSelect}
                  onFilteredChange={handleFilteredChange}
                />
              )}
              {(failedCount > 0 || sources.length === 0 || channels.length > 0) && (
                <p className="text-[10px] text-faint px-3 py-1.5 border-t border-line shrink-0 flex items-center gap-1.5">
                  {sources.length === 0
                    ? liveEnvSources.length + liveSubscriptions.length > 0
                      ? '所有直播源均已停用，请在设置中勾选启用'
                      : '暂无直播源，请在设置 → 直播源中添加'
                    : (
                      <>
                        {failedCount > 0 && (
                          <span
                            className="text-warning truncate"
                            title={`拉取失败：${failedSources.join('、')}`}
                          >
                            {failedCount} 个源失败
                          </span>
                        )}
                        {failedCount > 0 && <span aria-hidden="true">·</span>}
                        <span className="truncate">
                          {channels.length} 频道 · {sources.length} 源
                        </span>
                      </>
                    )}
                </p>
              )}
            </div>
          </aside>
        </div>

        {/* 移动端呼出频道列表的悬浮按钮 */}
        {!listOpen && channels.length > 0 && (
          <button
            className="fixed bottom-4 right-4 z-30 flex items-center gap-1.5 rounded-full bg-accent px-4 py-2.5 text-sm text-on-accent shadow-lg lg:hidden"
            onClick={() => setListOpen(true)}
          >
            <Icon name="menu" className="w-4 h-4" />
            频道
          </button>
        )}
      </main>
    </div>
  );
}

/** 多线路切换条：每条线路显示来源名 + 测活状态点，当前线路高亮 */
function LineSwitcher({
  lines,
  activeUrl,
  onSwitch,
}: {
  lines: ChannelLine[];
  activeUrl: string;
  onSwitch: (url: string) => void;
}) {
  const probeResults = useAppStore((s) => s.liveProbeResults);
  return (
    <div className="mt-3 pt-2.5 border-t border-line">
      <div className="flex items-center gap-1.5 mb-1.5">
        <span className="text-[11px] font-medium text-muted">线路切换</span>
        <span className="text-[10px] text-faint">当前线路播放失败时，可尝试其他线路</span>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {lines.map((line, i) => {
          const p = probeResults[line.url];
          const active = line.url === activeUrl;
          const dot = !p
            ? 'bg-faint/50'
            : p.ok
              ? p.level === 'segment' && p.kbps != null && p.kbps < 1000
                ? 'bg-warning'
                : p.level === 'segment'
                  ? 'bg-success'
                  : 'bg-warning'
              : 'bg-danger';
          const label = line.label || hostnameOf(line.url);
          return (
            <button
              key={line.url}
              type="button"
              className={cn(
                'inline-flex items-center gap-1.5 max-w-[220px] rounded-full px-2.5 py-1 text-[11px] transition-colors border',
                active
                  ? 'bg-accent/10 text-accent border-accent/50 font-medium'
                  : 'bg-chip text-muted border-line hover:text-content hover:bg-hover'
              )}
              title={`${label}${p ? (p.ok ? ' · 可用' : ' · 不可用') : ''}\n${line.url}`}
              aria-pressed={active}
              onClick={() => onSwitch(line.url)}
            >
              <span className={cn('w-1.5 h-1.5 rounded-full shrink-0', dot)} />
              <span className="truncate">{label}</span>
              <span className="text-[10px] text-faint tabular-nums shrink-0">#{i + 1}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
