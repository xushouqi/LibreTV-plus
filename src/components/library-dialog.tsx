'use client';

import { useEffect, useMemo, useState } from 'react';
import { useToast } from './toast';
import { api, ApiError } from '@/lib/client-api';
import {
  LIBRARY_KIND_LABEL,
  requestShowLibraryManager,
  type LibraryKind,
  type LibraryStatus,
  type LibraryTaskRequest,
} from '@/lib/library-client';
import { inferKind } from '@/lib/library-naming';
import { cn } from '@/lib/utils';

/**
 * 「入库到媒体库」确认弹窗：
 * 默认按采集站分类与集数推断类型/集号，用户可在提交前修正（类型、季、集、年份、集标题）。
 * 提交后由服务端排队下载 → 转封装修 → 写 NFO/海报 → 原子入目录 → 通知 Jellyfin。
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
  meta,
}: {
  open: boolean;
  onClose: () => void;
  defaultTitle: string;
  defaultYear?: string;
  defaultKind?: LibraryKind;
  defaultEpisode: number;
  episodeCount: number;
  url: string;
  meta?: LibraryTaskRequest['meta'];
}) {
  const { toast } = useToast();
  const [status, setStatus] = useState<LibraryStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [kind, setKind] = useState<LibraryKind>('movie');
  const [title, setTitle] = useState('');
  const [year, setYear] = useState('');
  const [season, setSeason] = useState(1);
  const [episode, setEpisode] = useState(1);
  const [episodeTitle, setEpisodeTitle] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const inferred = useMemo(
    () => defaultKind ?? inferKind(meta?.typeName, episodeCount),
    [defaultKind, meta?.typeName, episodeCount]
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
  }, [open, inferred, defaultTitle, defaultYear, defaultEpisode]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const blockingReason = !status
    ? statusError || '正在读取入库能力…'
    : !status.configured
      ? '服务端未启用媒体库入库（缺少 LIBRARY_ROOT 配置）'
      : !status.disk.ok
        ? `磁盘剩余空间不足（${(status.disk.freeBytes / 1024 ** 3).toFixed(1)} GB，低于阈值 ${status.disk.minFreeGb} GB）`
        : null;

  const submit = async () => {
    if (submitting) return;
    if (!title.trim()) {
      toast('请填写片名', 'error');
      return;
    }
    if (!url) {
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
        episode: kind === 'movie' ? undefined : episode,
        episodeTitle: kind === 'movie' ? undefined : episodeTitle.trim() || undefined,
        url,
        meta,
      });
      toast(`《${title.trim()}》已加入入库队列`, 'success');
      onClose();
      requestShowLibraryManager();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : '创建入库任务失败', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="入库到媒体库"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-md bg-surface rounded-xl border border-line shadow-xl p-4 space-y-3 max-h-[90vh] overflow-y-auto">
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
                    onClick={() => setKind(k)}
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

            {kind !== 'movie' && (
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

            <div className="rounded-lg bg-chip/60 px-3 py-2 text-xs text-muted space-y-1 leading-relaxed">
              <p>
                将下载当前这一集并写入 Jellyfin 媒体库
                {status?.jellyfin.configured ? '（完成后自动通知 Jellyfin 刷新）' : '（未配置 Jellyfin，仅落盘）'}。
              </p>
              <p className="break-all text-faint">
                保存位置：{kind === 'movie' ? 'movies' : kind === 'tv' ? 'tv' : 'variety'}/…/{kind === 'movie' ? '' : `Season ${String(season).padStart(2, '0')}/`}
                {kind === 'movie' ? '片名 (年份).mp4' : `片名 - S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}.mp4`}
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
            {submitting ? '提交中…' : '开始入库'}
          </button>
        </div>
      </div>
    </div>
  );
}
