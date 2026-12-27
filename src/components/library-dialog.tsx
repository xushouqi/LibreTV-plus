'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useToast } from './toast';
import { useFocusTrap } from './use-focus-trap';
import { api, ApiError } from '@/lib/client-api';
import {
  LIBRARY_KIND_LABEL,
  MAX_LIBRARY_BATCH_EPISODES,
  requestShowLibraryManager,
  resolveLibraryEpisodes,
  type LibraryKind,
  type LibraryStatus,
  type LibraryTaskRequest,
} from '@/lib/library-client';
import { inferKind } from '@/lib/library-naming';
import { cn } from '@/lib/utils';

/**
 * 「入库到媒体库」确认弹窗：
 * 默认按采集站分类与集数推断类型/集号，用户可在提交前修正（类型、季、集、年份、集标题）。
 * 剧集/综艺支持「仅一集 / 全部集（可限定起止集号）」两种入库范围，全集走批量接口一次入队。
 * 提交后由服务端排队下载 → 转封装修 → 写 NFO/海报 → 原子入目录 → 通知 Jellyfin。
 *
 * 层级：z-[75] 高于详情弹窗（z-[60]），保证从详情弹窗打开时不被遮住。
 */
export function LibraryDialog({
  open,
  onClose,
  defaultTitle,
  defaultYear,
  defaultKind,
  defaultEpisode,
  episodeCount,
  url,
  episodes,
  defaultScope = 'current',
  defaultSubscribed = false,
  meta,
  source,
  vodId,
  onSuccess,
}: {
  open: boolean;
  onClose: () => void;
  defaultTitle: string;
  defaultYear?: string;
  /** 默认入库类型；不传时按 meta.typeName + 集数推断 */
  defaultKind?: LibraryKind;
  /** 当前播放集下标（0 起）；默认集号 = defaultEpisode + 1 */
  defaultEpisode: number;
  episodeCount: number;
  /** 当前集播放地址（单集提交时的兜底地址） */
  url: string;
  /**
   * 全集播放地址（按集号 1..N 顺序，即详情接口返回的原始顺序）。
   * 不传时退化为 [url]（只有当前集可入库）。
   */
  episodes?: string[];
  /** 默认入库范围：播放页默认 current（当前这一集），详情页默认 all（整部） */
  defaultScope?: 'current' | 'all';
  /** 打开时预勾选「订阅追更」（详情页独立「订阅」入口用；服务端返回后由 canSubscribe 兜底校验） */
  defaultSubscribed?: boolean;
  meta?: LibraryTaskRequest['meta'];
  /** 当前点播源配置与采集站影片 ID：提供时才可勾选「订阅追更」 */
  source?: { key: string; name: string; url: string; detail?: string };
  vodId?: string;
  /** 提交成功后的额外回调（如详情弹窗借此收起自身，让入库任务抽屉不被遮挡） */
  onSuccess?: () => void;
}) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<LibraryStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [kind, setKind] = useState<LibraryKind>('movie');
  const [title, setTitle] = useState('');
  const [year, setYear] = useState('');
  const [season, setSeason] = useState(1);
  const [episode, setEpisode] = useState(1);
  const [episodeTitle, setEpisodeTitle] = useState('');
  const [scope, setScope] = useState<'current' | 'all'>('current');
  const [startEpisode, setStartEpisode] = useState(1);
  const [endEpisode, setEndEpisode] = useState(1);
  const [submitting, setSubmitting] = useState(false);
  const [subscribed, setSubscribed] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);

  // 焦点圈闭在弹窗内（打开本项目时详情弹窗已暂停自己的焦点陷阱，互不抢焦点）
  useFocusTrap(open, panelRef);

  // 全集地址：未显式传入时退化为当前集单条，保证旧的调用方式仍可用
  const episodeUrls = useMemo(() => {
    if (episodes && episodes.length > 0) return episodes;
    return url ? [url] : [];
  }, [episodes, url]);
  const totalEpisodes = episodeUrls.length || episodeCount;
  // 预勾选「订阅追更」只在真的能订阅时才生效（电影/单集/缺源信息一律不勾）
  const subscribeInitially = defaultSubscribed && Boolean(source && vodId);

  const inferred = useMemo(
    () => defaultKind ?? inferKind(meta?.typeName, totalEpisodes),
    [defaultKind, meta?.typeName, totalEpisodes]
  );

  useEffect(() => {
    if (!open) return;
    setKind(inferred);
    setTitle(defaultTitle || '');
    setYear(defaultYear || '');
    // 默认集号：在线播放的集下标 + 1；综艺/剧集至少 1
    setSeason(1);
    setEpisode(Math.max(1, defaultEpisode + 1));
    setEpisodeTitle('');
    // 全集范围默认 1..总集数；只有单集（含电影）时没有选择意义，强制按单集处理
    setScope(defaultScope === 'all' && totalEpisodes > 1 ? 'all' : 'current');
    setStartEpisode(1);
    setEndEpisode(Math.max(1, totalEpisodes));
    setSubscribed(subscribeInitially && inferred !== 'movie' && totalEpisodes > 1);
    setStatusError(null);
    let alive = true;
    void api
      .libraryStatus(false)
      .then((s) => {
        if (alive) setStatus(s);
      })
      .catch((err) => {
        if (!alive) return;
        setStatus(null);
        setStatusError(err instanceof ApiError ? err.message : '无法读取入库状态');
      });
    return () => {
      alive = false;
    };
  }, [open, inferred, defaultTitle, defaultYear, defaultEpisode, defaultScope, totalEpisodes, subscribeInitially]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // 弹窗叠在详情弹窗之上：只关自己，并阻止冒泡到下层让详情也一起关掉
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const canSubscribe = kind !== 'movie' && totalEpisodes > 1 && Boolean(source && vodId);
  // 勾选订阅追更时强制按全集处理（当前集与后续新集都要入库）
  const effectiveScope: 'current' | 'all' = canSubscribe && subscribed ? 'all' : scope;

  // 当前范围实际会提交的集（缺播放地址的集跳过，实时提示）
  const resolved = useMemo(() => {
    if (kind === 'movie') {
      return resolveLibraryEpisodes({
        mode: 'current',
        episode: 1,
        startEpisode: 1,
        endEpisode: 1,
        episodeUrls,
        fallbackUrl: url,
      });
    }
    return resolveLibraryEpisodes({
      mode: effectiveScope,
      episode,
      startEpisode,
      endEpisode,
      episodeUrls,
      fallbackUrl: url,
    });
  }, [kind, effectiveScope, episode, startEpisode, endEpisode, episodeUrls, url]);

  if (!open) return null;

  const blockingReason = !status
    ? statusError || '正在读取入库能力…'
    : !status.configured
      ? '服务端未启用媒体库入库（缺少 LIBRARY_ROOT 配置）'
      : !status.disk.ok
        ? `磁盘剩余空间不足（${(status.disk.freeBytes / 1024 ** 3).toFixed(1)} GB，低于阈值 ${status.disk.minFreeGb} GB）`
        : null;

  const canPickScope = kind !== 'movie' && totalEpisodes > 1;
  const useAllScope = canPickScope && effectiveScope === 'all';
  const batchEpisodes = resolved.episodes;
  const batchRangeText =
    batchEpisodes.length === 0
      ? ''
      : batchEpisodes.length === 1
        ? `第${batchEpisodes[0].episode}集`
        : `第${batchEpisodes[0].episode}–${batchEpisodes[batchEpisodes.length - 1].episode}集`;
  const targetCount = useAllScope ? batchEpisodes.length : 1;

  const submit = async () => {
    if (submitting) return;
    if (!title.trim()) {
      toast('请填写片名', 'error');
      return;
    }

    // 勾选「订阅追更」：当前全集入队 + 记下订阅（后台每小时检查新集）
    if (canSubscribe && subscribed && source && vodId) {
      if (batchEpisodes.length === 0) {
        toast('当前没有可用的播放地址，无法订阅', 'error');
        return;
      }
      if (batchEpisodes.length > MAX_LIBRARY_BATCH_EPISODES) {
        toast(`单次最多订阅 ${MAX_LIBRARY_BATCH_EPISODES} 集`, 'error');
        return;
      }
      setSubmitting(true);
      try {
        const res = await api.libraryCreateSubscription({
          kind,
          title: title.trim(),
          year: year.trim() || undefined,
          season,
          source,
          vodId,
          episodes: batchEpisodes.map((e) => ({ episode: e.episode, url: e.url })),
          meta,
        });
        const createdCount = res.created.episodes.length;
        toast(
          `已订阅《${title.trim()}》：当前入队 ${createdCount} 集，后续新集每小时自动入库`,
          'success'
        );
        void queryClient.invalidateQueries({ queryKey: ['library-playable'] });
        onClose();
        onSuccess?.();
        requestShowLibraryManager();
      } catch (err) {
        toast(err instanceof ApiError ? err.message : '创建订阅失败', 'error');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    // 电影或单集范围：沿用单任务接口
    if (!useAllScope) {
      const single = resolveLibraryEpisodes({
        mode: 'current',
        episode: kind === 'movie' ? 1 : episode,
        startEpisode: 1,
        endEpisode: 1,
        episodeUrls,
        fallbackUrl: url,
      });
      const target = single.episodes[0];
      if (!target || !target.url) {
        toast('当前集没有播放地址', 'error');
        return;
      }
      setSubmitting(true);
      try {
        await api.libraryCreateTask({
          kind,
          title: title.trim(),
          year: year.trim() || undefined,
          season: kind === 'movie' ? undefined : season,
          episode: kind === 'movie' ? undefined : target.episode,
          episodeTitle: kind === 'movie' ? undefined : episodeTitle.trim() || undefined,
          url: target.url,
          meta,
        });
        toast(`《${title.trim()}》已加入入库队列`, 'success');
        void queryClient.invalidateQueries({ queryKey: ['library-playable'] });
        onClose();
        onSuccess?.();
        requestShowLibraryManager();
      } catch (err) {
        toast(err instanceof ApiError ? err.message : '创建入库任务失败', 'error');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    // 全集：批量接口一次入队（服务端校验失败会整体拒绝，不会只入一半）
    if (batchEpisodes.length === 0) {
      toast('所选范围内没有可用的播放地址', 'error');
      return;
    }
    if (batchEpisodes.length > MAX_LIBRARY_BATCH_EPISODES) {
      toast(`单次最多入库 ${MAX_LIBRARY_BATCH_EPISODES} 集，请缩小起止集范围`, 'error');
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.libraryCreateBatch({
        kind,
        title: title.trim(),
        year: year.trim() || undefined,
        season,
        episodes: batchEpisodes.map((e) => ({ episode: e.episode, url: e.url })),
        meta,
      });
      const skippedNote = resolved.skipped.length > 0 ? `，跳过 ${resolved.skipped.length} 集（缺播放地址）` : '';
      toast(`《${title.trim()}》已加入入库队列（${batchRangeText}，共 ${res.tasks.length} 集${skippedNote}）`, 'success');
      void queryClient.invalidateQueries({ queryKey: ['library-playable'] });
      onClose();
      onSuccess?.();
      requestShowLibraryManager();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : '创建批量入库任务失败', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const seasonPad = String(season).padStart(2, '0');
  const firstEpisodeLabel = useAllScope ? (batchEpisodes[0]?.episode ?? episode) : episode;

  // 通过 portal 挂到 body：详情弹窗等祖先节点的 z-index 会形成堆叠上下文，
  // 直接内联渲染时 z-[75] 会被困在祖先里，无法盖住其它顶层弹层；portal 后层级真正全局生效。
  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[75] flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="入库到媒体库"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className="w-full max-w-md bg-surface rounded-xl border border-line shadow-xl p-4 space-y-3 max-h-[90vh] overflow-y-auto outline-none"
      >
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-content">入库到媒体库</h2>
          <button className="btn-ghost btn-sm" onClick={onClose} aria-label="关闭">
            关闭
          </button>
        </div>

        {blockingReason && (
          <div className="rounded-lg bg-chip px-3 py-2 text-xs text-muted leading-relaxed">
            {blockingReason}
          </div>
        )}

        {!blockingReason && (
          <>
            <div>
              <label className="block text-xs text-muted mb-1">类型</label>
              <div className="flex gap-1.5">
                {(['movie', 'tv', 'variety'] as LibraryKind[]).map((k) => (
                  <button
                    key={k}
                    type="button"
                    className={cn('btn btn-sm flex-1', kind === k ? 'btn-primary' : 'btn-ghost')}
                    onClick={() => {
                      setKind(k);
                      // 切回电影时清掉订阅与全集范围（电影没有「剧集订阅」语义）
                      if (k === 'movie') {
                        setSubscribed(false);
                        setScope('current');
                      }
                    }}
                  >
                    {LIBRARY_KIND_LABEL[k]}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="block text-xs text-muted mb-1" htmlFor="lib-title">
                片名（用于目录与 NFO 标题）
              </label>
              <input
                id="lib-title"
                className="input w-full h-9"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                maxLength={80}
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-xs text-muted mb-1" htmlFor="lib-year">
                  年份
                </label>
                <input
                  id="lib-year"
                  className="input w-full h-9"
                  value={year}
                  onChange={(e) => setYear(e.target.value)}
                  placeholder="如 2024"
                  maxLength={4}
                />
              </div>
              {kind !== 'movie' && (
                <div>
                  <label className="block text-xs text-muted mb-1" htmlFor="lib-season">
                    季
                  </label>
                  <input
                    id="lib-season"
                    className="input w-full h-9"
                    type="number"
                    min={0}
                    value={season}
                    onChange={(e) => setSeason(Math.max(0, parseInt(e.target.value, 10) || 0))}
                  />
                </div>
              )}
            </div>

            {canPickScope && (
              <div>
                <label className="block text-xs text-muted mb-1">入库范围</label>
                <div className="flex gap-1.5">
                  <button
                    type="button"
                    className={cn('btn btn-sm flex-1', effectiveScope === 'current' ? 'btn-primary' : 'btn-ghost')}
                    onClick={() => {
                      setScope('current');
                      setSubscribed(false);
                    }}
                  >
                    仅一集
                  </button>
                  <button
                    type="button"
                    className={cn('btn btn-sm flex-1', effectiveScope === 'all' ? 'btn-primary' : 'btn-ghost')}
                    onClick={() => setScope('all')}
                  >
                    全部集（共 {totalEpisodes} 集）
                  </button>
                </div>
              </div>
            )}

            {kind !== 'movie' && !useAllScope && (
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs text-muted mb-1" htmlFor="lib-episode">
                    集
                  </label>
                  <input
                    id="lib-episode"
                    className="input w-full h-9"
                    type="number"
                    min={1}
                    value={episode}
                    onChange={(e) => setEpisode(Math.max(1, parseInt(e.target.value, 10) || 1))}
                  />
                </div>
                <div>
                  <label className="block text-xs text-muted mb-1" htmlFor="lib-ep-title">
                    集标题（可选）
                  </label>
                  <input
                    id="lib-ep-title"
                    className="input w-full h-9"
                    value={episodeTitle}
                    onChange={(e) => setEpisodeTitle(e.target.value)}
                    placeholder={`默认：第${episode}集`}
                    maxLength={60}
                  />
                </div>
              </div>
            )}

            {canSubscribe && (
              <label className="flex items-start gap-2 rounded-lg bg-chip/60 px-3 py-2 cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-0.5 accent-[var(--accent,#6366f1)]"
                  checked={subscribed}
                  onChange={(e) => {
                    setSubscribed(e.target.checked);
                    if (e.target.checked) setScope('all');
                  }}
                />
                <span className="text-xs text-content leading-relaxed">
                  订阅追更：把当前全部集入库，之后上游新增的集每小时自动追加入库
                </span>
              </label>
            )}

            {useAllScope && (
              <div className="space-y-2">
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-xs text-muted mb-1" htmlFor="lib-ep-start">
                      起始集
                    </label>
                    <input
                      id="lib-ep-start"
                      className="input w-full h-9"
                      type="number"
                      min={1}
                      max={totalEpisodes}
                      value={startEpisode}
                      onChange={(e) => setStartEpisode(Math.max(1, parseInt(e.target.value, 10) || 1))}
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-muted mb-1" htmlFor="lib-ep-end">
                      结束集
                    </label>
                    <input
                      id="lib-ep-end"
                      className="input w-full h-9"
                      type="number"
                      min={1}
                      max={totalEpisodes}
                      value={endEpisode}
                      onChange={(e) => setEndEpisode(Math.max(1, parseInt(e.target.value, 10) || 1))}
                    />
                  </div>
                </div>
                <p className="text-xs text-faint leading-relaxed">
                  {batchEpisodes.length > 0
                    ? `将入库 ${batchRangeText}，共 ${batchEpisodes.length} 集（按集号顺序排队，当前同时下载 ${status?.concurrency ?? 1} 集）。`
                    : '所选范围内没有可用的播放地址。'}
                  {resolved.skipped.length > 0 && (
                    <span className="text-amber-600 dark:text-amber-400">
                      {' '}
                      跳过第 {resolved.skipped.slice(0, 6).join('、')}
                      {resolved.skipped.length > 6 ? ' 等' : ''} 集（缺播放地址）。
                    </span>
                  )}
                </p>
              </div>
            )}

            <div className="rounded-lg bg-chip/60 px-3 py-2 text-xs text-muted space-y-1 leading-relaxed">
              <p>
                {useAllScope
                  ? `将依次下载 ${batchRangeText || '所选集'}（共 ${batchEpisodes.length} 集）并写入 Jellyfin 媒体库`
                  : '将下载当前这一集并写入 Jellyfin 媒体库'}
                {status?.jellyfin.configured ? '（完成后自动通知 Jellyfin 刷新）' : '（未配置 Jellyfin，仅落盘）'}。
              </p>
              <p className="break-all text-faint">
                保存位置：{kind === 'movie' ? 'movies' : kind === 'tv' ? 'tv' : 'variety'}/…/{kind === 'movie' ? '' : `Season ${seasonPad}/`}
                {kind === 'movie'
                  ? '片名 (年份).mp4'
                  : `片名 - S${seasonPad}E${String(firstEpisodeLabel).padStart(2, '0')}.mp4`}
                {useAllScope && targetCount > 1 ? ' …' : ''}
              </p>
            </div>
          </>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button className="btn-ghost btn-sm" onClick={onClose} disabled={submitting}>
            取消
          </button>
          <button
            className="btn-primary btn-sm"
            onClick={() => void submit()}
            disabled={submitting || Boolean(blockingReason)}
          >
            {submitting
              ? '提交中…'
              : canSubscribe && subscribed
                ? `订阅并入库 ${targetCount} 集`
                : useAllScope
                  ? `入库 ${targetCount} 集`
                  : '开始入库'}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
