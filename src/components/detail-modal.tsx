'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/client-api';
import type { SearchResultItem, VideoDetail } from '@/lib/types';
import { buildWatchUrl } from '@/lib/utils';
import { formatRemarks } from '@/lib/remarks';
import { SmartImage } from './smart-image';
import { useAppStore, resolveSource } from '@/lib/store';
import { useToast } from './toast';
import { cn } from '@/lib/utils';
import { addSearchHistory } from '@/lib/db';
import { copyToClipboard } from '@/lib/clipboard';
import { EmptyState, ErrorState, LoadingState } from './states';
import { useFocusTrap } from './use-focus-trap';
import { Icon } from './icon';
import { LibraryDialog } from './library-dialog';
import { inferKind } from '@/lib/library-naming';

/**
 * 详情弹窗：剧集列表 + 排序 + 复制链接 + 入库到 Jellyfin 媒体库（可一次性入库整部）。
 * 剧集点击 → /watch 路由（URL 携带定位参数，可分享、可后退）。
 */

export function DetailModal({ item, onClose }: { item: SearchResultItem | null; onClose: () => void }) {
  const store = useAppStore();
  const router = useRouter();
  const { toast } = useToast();
  const [detail, setDetail] = useState<VideoDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [reversed, setReversed] = useState(false);
  const [posterFailed, setPosterFailed] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  /** 本次打开入库弹窗是否预勾选「订阅追更」（详情页独立「订阅」按钮入口） */
  const [libraryPresetSubscribed, setLibraryPresetSubscribed] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // 打开时把焦点移入弹窗、Tab 圈闭在弹窗内、关闭后归还焦点；
  // 入库弹窗打开期间挂起（焦点交给上层弹窗），避免两个弹窗互相抢焦点
  useFocusTrap(Boolean(item), panelRef, { paused: libraryOpen });

  // 关闭/切换条目时收起入库弹窗，避免残留状态套到下一条片子上
  useEffect(() => {
    setLibraryOpen(false);
    setLibraryPresetSubscribed(false);
  }, [item]);

  useEffect(() => setPosterFailed(false), [item?.pic, store.imageProxyMode, store.customImageProxy]);

  // 弹窗打开期间锁定背景滚动
  useEffect(() => {
    if (!item) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [item]);

  useEffect(() => {
    if (!item) {
      setDetail(null);
      setError('');
      return;
    }
    const source = resolveSource(store, item.sourceKey, {
      url: item.sourceUrl,
      name: item.sourceName,
    });
    if (!source) {
      setError('点播源配置不存在（可能已被删除），请在设置中重新添加');
      return;
    }
    setLoading(true);
    setError('');
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    api
      .detail(item.vodId, source, controller.signal)
      .then((d) => setDetail(d))
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : '获取详情失败');
      })
      .finally(() => setLoading(false));
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item]);

  useEffect(() => {
    if (!item) return;
    const handler = (e: KeyboardEvent) => {
      // 入库弹窗叠在详情弹窗之上：Esc 只关上层弹窗，不连带关掉详情
      if (e.key === 'Escape' && !libraryOpen) onClose();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [item, onClose, libraryOpen]);

  if (!item) return null;

  // 入库弹窗订阅追更需要源配置与影片 ID（与详情请求同一套 resolveSource 口径）
  const dialogSource = resolveSource(store, item.sourceKey, {
    url: item.sourceUrl,
    name: item.sourceName,
  });
  const episodes = detail ? (reversed ? [...detail.episodes].reverse() : detail.episodes) : [];
  const info = detail?.videoInfo;
  // 详情页独立「订阅」按钮：仅多集、非电影、且有源配置/影片 ID 时显示
  // （与 LibraryDialog 的 canSubscribe 同一套判据，避免点了进去勾选条件又不成立）
  const canSubscribeDetail =
    (detail?.episodes.length ?? 0) > 1 &&
    inferKind(info?.typeName ?? item.typeName, detail?.episodes.length ?? 0) !== 'movie' &&
    Boolean(dialogSource) &&
    Boolean(item.vodId);

  const play = (index: number) => {
    if (!detail || !detail.episodes[index]) return;
    addSearchHistory(item.name).catch(() => {});
    router.push(
      buildWatchUrl({
        sourceKey: item.sourceKey,
        vodId: item.vodId,
        index,
        title: item.name,
        sourceUrl: item.sourceUrl,
      })
    );
  };

  const copyLinks = async () => {
    if (!detail) return;
    const ok = await copyToClipboard(detail.episodes.join('\n'));
    if (ok) toast('播放链接已复制', 'success');
    else toast('复制失败，请检查浏览器权限', 'error');
  };

  // 备注与卡片同源，同样归一化，避免同一部剧在两处显示不同文案
  const remarks = formatRemarks(info?.remarks);
  const metaRows = [
    info?.typeName && ['类型', info.typeName],
    info?.year && ['年份', info.year],
    info?.area && ['地区', info.area],
    info?.director && ['导演', info.director],
    info?.actor && ['主演', info.actor],
    remarks && ['备注', remarks],
  ].filter(Boolean) as [string, string][];

  return (
    <div
      className="fixed inset-0 z-[60] flex items-end sm:items-start justify-center sm:overflow-y-auto bg-black/80 sm:py-10 px-0 sm:px-4 animate-fade-in"
      onClick={(e) => {
        if (e.target === e.currentTarget && !libraryOpen) onClose();
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        // 手机：贴底全宽底部面板（顶部圆角 + 安全区）；平板/桌面：居中弹窗
        className="bg-surface-raised rounded-t-2xl sm:rounded-xl w-full max-w-3xl shadow-2xl animate-slide-up outline-none max-h-[92dvh] sm:max-h-none flex flex-col"
        role="dialog"
        aria-modal="true"
        aria-label={`${item.name} 详情`}
      >
        <div className="flex items-start justify-between gap-4 p-5 pb-3 border-b border-line shrink-0">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-content break-words">{item.name}</h2>
            <span className="text-sm text-faint">{item.sourceName}</span>
          </div>
          <button
            className="p-1.5 rounded-md text-muted hover:text-content hover:bg-hover shrink-0"
            onClick={onClose}
            aria-label="关闭"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="p-5 pt-4 pb-[calc(1.25rem_+_env(safe-area-inset-bottom))] sm:pb-5 flex-1 min-h-0 overflow-y-auto overscroll-contain scrollbar-thin">
          {loading && <LoadingState label="正在获取剧集信息..." />}

          {!loading && error && <ErrorState message={error || '获取失败'} />}

          {!loading && !error && detail && (
            <>
              <div className="flex gap-4 mb-4">
                {item?.pic && !posterFailed && (
                  <SmartImage
                    url={item.pic}
                    mode={store.imageProxyMode}
                    customProxy={store.customImageProxy}
                    alt={item.name}
                    // self-start 不能省：这一行是 flex（默认 align-items: stretch），
                    // 少了它海报会被信息列的高度拉变形，aspect-[2/3] 让位给拉伸高度，
                    // 手机与桌面同样中招（原实现的 self-center sm:self-start 就是干这个的）。
                    className="w-20 sm:w-32 aspect-[2/3] object-cover rounded-lg bg-chip shrink-0 self-start"
                    loading="eager"
                    onExhausted={() => setPosterFailed(true)}
                  />
                )}
                <div className="min-w-0 space-y-3">
                  {metaRows.length > 0 && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1.5 text-sm">
                      {metaRows.map(([k, v]) => (
                        <div key={k} className="truncate" title={`${k}: ${v}`}>
                          <span className="text-faint">{k}:</span>{' '}
                          <span className="text-content">{v}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  {info?.desc && (
                    <p className="text-sm text-muted leading-relaxed line-clamp-3">{info.desc}</p>
                  )}
                </div>
              </div>

              {episodes.length > 0 ? (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                    <div className="flex items-center gap-2">
                      <button
                        className="btn-ghost btn-sm"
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
                      <span className="text-sm text-faint">共 {episodes.length} 集</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {canSubscribeDetail && (
                        <button
                          className="btn-ghost btn-sm"
                          onClick={() => {
                            setLibraryPresetSubscribed(true);
                            setLibraryOpen(true);
                          }}
                          title="订阅追更：把当前全部集入库，之后上游新增的集每小时自动追加入库"
                        >
                          <Icon name="refresh" className="w-3.5 h-3.5" />
                          订阅
                        </button>
                      )}
                      <button
                        className="btn-ghost btn-sm"
                        onClick={() => {
                          setLibraryPresetSubscribed(false);
                          setLibraryOpen(true);
                        }}
                        title="把整部下载到 Jellyfin 媒体库（可选择仅入库一集或全部集）"
                      >
                        <Icon name="archive" className="w-3.5 h-3.5" />
                        入库
                      </button>
                      <button className="btn-primary btn-sm" onClick={copyLinks}>
                        复制链接
                      </button>
                    </div>
                  </div>
                  <div className="grid grid-cols-4 sm:grid-cols-5 md:grid-cols-7 gap-2 max-h-[40vh] overflow-y-auto scrollbar-thin pr-1">
                    {episodes.map((_, i) => {
                      const realIndex = reversed ? detail.episodes.length - 1 - i : i;
                      return (
                        <button
                          key={realIndex}
                          className="btn-ghost btn-sm !px-1 text-center"
                          onClick={() => play(realIndex)}
                        >
                          {realIndex + 1}
                        </button>
                      );
                    })}
                  </div>
                </>
              ) : (
                <EmptyState
                  icon="alert"
                  title="未找到播放资源"
                  description="该视频可能暂时无法播放，请尝试其他视频"
                />
              )}
            </>
          )}
        </div>
      </div>

      {/* 入库弹窗（层级 z-[75] 高于本弹窗 z-[60]）：
          详情页入口默认选「全部集」，提交后收起详情并弹出入库任务抽屉 */}
      <LibraryDialog
        open={libraryOpen && Boolean(detail) && episodes.length > 0}
        onClose={() => setLibraryOpen(false)}
        defaultTitle={item.name}
        defaultYear={info?.year}
        defaultEpisode={0}
        episodeCount={detail?.episodes.length ?? 0}
        url={detail?.episodes[0] ?? ''}
        // 入库弹窗的「集号」对应原始详情顺序（不随倒序排列变化），这里必须传 detail.episodes
        episodes={detail?.episodes}
        defaultScope="all"
        defaultSubscribed={libraryPresetSubscribed}
        source={dialogSource}
        vodId={item.vodId}
        meta={{
          cover: info?.cover ?? item.pic,
          desc: info?.desc,
          typeName: info?.typeName,
          area: info?.area,
          director: info?.director,
          actor: info?.actor,
          remarks: info?.remarks,
          sourceName: info?.sourceName ?? item.sourceName,
        }}
        onSuccess={() => {
          // 入库任务抽屉（Drawer）层级 z-50 低于本弹窗 z-60：不收起详情会看不到任务抽屉
          setLibraryOpen(false);
          onClose();
        }}
      />
    </div>
  );
}
