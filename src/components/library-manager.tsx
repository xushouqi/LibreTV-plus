'use client';

import { useCallback, useEffect, useState } from 'react';
import { Drawer } from './drawer';
import { Icon } from './icon';
import { useToast } from './toast';
import { api, ApiError } from '@/lib/client-api';
import {
  LIBRARY_KIND_LABEL,
  LIBRARY_STATUS_LABEL,
  MAX_LIBRARY_CONCURRENCY,
  MIN_LIBRARY_CONCURRENCY,
  SHOW_LIBRARY_MANAGER_EVENT,
  type LibraryStatus,
  type LibrarySubscription,
  type LibraryTask,
} from '@/lib/library-client';
import { cn } from '@/lib/utils';

/** 相对时间：刚刚 / N 分钟前 / N 小时前 / N 天前（订阅最近检查时间用） */
function relativeTime(ts: number): string {
  if (!ts) return '尚未检查';
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

/** 已处理集号压成范围文案：连续段用「起–止」合并，如 1–12,14 */
function formatEpisodeRanges(episodes: number[]): string {
  if (episodes.length === 0) return '无';
  const sorted = [...episodes].sort((a, b) => a - b);
  const parts: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i <= sorted.length; i++) {
    const cur = sorted[i];
    if (cur === prev + 1) {
      prev = cur;
      continue;
    }
    parts.push(start === prev ? `${start}` : `${start}–${prev}`);
    start = cur;
    prev = cur;
  }
  return parts.join(', ');
}

/**
 * 入库任务抽屉：列出服务端入库任务（动画式进度），支持取消/重试/删除记录；
 * 顶部是「同时下载」并发档位设置（仿安卓缓存下载页的 DownloadSettingsCard），
 * 其下是订阅追更列表（每小时检查上游新集并自动入库）。
 * 数据来自服务端 /api/library/tasks、/api/library/status、/api/library/subscriptions。
 */
export function LibraryManager({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const { toast } = useToast();
  const [tasks, setTasks] = useState<LibraryTask[]>([]);
  const [status, setStatus] = useState<LibraryStatus | null>(null);
  const [subscriptions, setSubscriptions] = useState<LibrarySubscription[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savingConcurrency, setSavingConcurrency] = useState(false);
  const [busySubId, setBusySubId] = useState<string | null>(null);
  const [checkingAll, setCheckingAll] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const [tasksRes, statusRes, subsRes] = await Promise.all([
        api.libraryTasks(),
        api.libraryStatus(false),
        api.librarySubscriptions().catch(() => ({ subscriptions: [] as LibrarySubscription[] })),
      ]);
      setTasks(tasksRes.tasks);
      setStatus(statusRes);
      setSubscriptions(subsRes.subscriptions);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '读取入库任务失败');
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    void refresh();
  }, [isOpen, refresh]);

  // 轮询：打开抽屉或有活动任务时更频繁（订阅列表一并刷新，能看到每小时检查的结果）
  useEffect(() => {
    if (!isOpen) return;
    const hasActive = tasks.some((t) => t.status === 'waiting' || t.status === 'downloading' || t.status === 'processing');
    const interval = hasActive ? 1500 : 10_000;
    const timer = setInterval(() => void refresh(), interval);
    return () => clearInterval(timer);
  }, [isOpen, tasks, refresh]);

  const onCancel = async (t: LibraryTask) => {
    try {
      if (t.status === 'waiting' || t.status === 'downloading' || t.status === 'processing') {
        await api.libraryCancelTask(t.id);
        toast(`《${t.title}》已取消入库`, 'info');
      } else {
        await api.libraryPurgeTask(t.id);
        toast(`《${t.title}》已删除任务记录`, 'info');
      }
      void refresh();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : '操作失败', 'error');
    }
  };

  const onRetry = async (t: LibraryTask) => {
    try {
      await api.libraryRetryTask(t.id);
      toast(`《${t.title}》已重新排队`, 'success');
      void refresh();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : '重试失败', 'error');
    }
  };

  const currentConcurrency = status?.concurrency ?? MIN_LIBRARY_CONCURRENCY;
  const runningCount = status?.running ?? 0;

  const onSelectConcurrency = async (n: number) => {
    if (savingConcurrency || n === currentConcurrency) return;
    setSavingConcurrency(true);
    try {
      const res = await api.libraryUpdateSettings({ concurrency: n });
      setStatus((prev) => (prev ? { ...prev, concurrency: res.concurrency, running: res.running } : prev));
      toast(`同时下载数已设为 ${res.concurrency}`, 'success');
      void refresh();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : '保存并发设置失败', 'error');
    } finally {
      setSavingConcurrency(false);
    }
  };

  const onRemoveSub = async (sub: LibrarySubscription) => {
    setBusySubId(sub.id);
    try {
      await api.libraryRemoveSubscription(sub.id);
      toast(`已取消订阅《${sub.title}》`, 'info');
      void refresh();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : '取消订阅失败', 'error');
    } finally {
      setBusySubId(null);
    }
  };

  const onCheckSub = async (sub: LibrarySubscription) => {
    setBusySubId(sub.id);
    try {
      const res = await api.libraryCheckSubscription(sub.id);
      toast(
        res.added.length > 0
          ? `《${sub.title}》发现 ${res.added.length} 个新集，已入队`
          : `《${sub.title}》暂无新集`,
        'success'
      );
      void refresh();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : '检查订阅失败', 'error');
      void refresh();
    } finally {
      setBusySubId(null);
    }
  };

  const onCheckAllSubs = async () => {
    if (checkingAll) return;
    setCheckingAll(true);
    try {
      const res = await api.libraryCheckSubscriptions();
      const failNote = res.failed > 0 ? `，${res.failed} 个失败` : '';
      toast(`已检查 ${res.checked} 个订阅，新增 ${res.added} 集${failNote}`, res.failed > 0 ? 'info' : 'success');
      void refresh();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : '检查订阅失败', 'error');
    } finally {
      setCheckingAll(false);
    }
  };

  const concurrencyOptions = Array.from(
    { length: MAX_LIBRARY_CONCURRENCY - MIN_LIBRARY_CONCURRENCY + 1 },
    (_, i) => MIN_LIBRARY_CONCURRENCY + i
  );

  return (
    <Drawer open={isOpen} onClose={onClose} title="媒体库入库" width="max-w-lg">
      <div className="space-y-3">
        <p className="text-xs text-faint leading-relaxed">
          服务端把选中的那集下载为 MP4，写入 Jellyfin 媒体库并生成 NFO / 海报，完成后自动通知 Jellyfin 刷新。
          当前同时下载 {currentConcurrency} 个任务，其余排队。
        </p>

        {/* 并发数设置卡片：参考安卓缓存下载页的「同时下载」分段按钮（1-4 档位） */}
        <div className="card p-3 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-content">同时下载</span>
            {runningCount > 0 && <span className="text-xs text-faint">进行中 {runningCount}</span>}
          </div>
          <div className="flex gap-2" role="group" aria-label="同时下载任务数">
            {concurrencyOptions.map((n) => {
              const selected = n === currentConcurrency;
              return (
                <button
                  key={n}
                  type="button"
                  aria-pressed={selected}
                  disabled={savingConcurrency}
                  className={cn(
                    'flex-1 h-9 rounded-lg text-sm transition-colors disabled:opacity-60',
                    selected
                      ? 'bg-accent text-white font-semibold'
                      : 'bg-chip hover:bg-hover text-content'
                  )}
                  onClick={() => void onSelectConcurrency(n)}
                >
                  {n} 个
                </button>
              );
            })}
          </div>
          <p className="text-xs text-faint leading-relaxed">
            总带宽不变，调高只是让多集分摊——单集速度会变慢。批量入库多集时 2-3 更快下完；只下一集保持 1。
          </p>
        </div>

        {/* 订阅追更：当前与后续新集自动入库（后台每小时刷新） */}
        <div className="card p-3 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-content">订阅追更</span>
            <div className="flex items-center gap-1">
              {subscriptions.length > 0 && (
                <button
                  type="button"
                  className="px-2 py-1 rounded bg-chip hover:bg-hover text-xs text-content transition-colors disabled:opacity-60"
                  disabled={checkingAll}
                  onClick={() => void onCheckAllSubs()}
                >
                  {checkingAll ? '检查中…' : '全部检查'}
                </button>
              )}
            </div>
          </div>
          <p className="text-xs text-faint leading-relaxed">
            已订阅的剧集会自动把当前与后续发布的集入库，服务端每小时检查一次。
          </p>
          {subscriptions.length === 0 ? (
            <p className="text-xs text-faint py-1">暂无订阅。在详情页或播放页的「入库」弹窗里勾选「订阅追更」即可。</p>
          ) : (
            <div className="space-y-2">
              {subscriptions.map((sub) => {
                const busy = busySubId === sub.id;
                return (
                  <div key={sub.id} className="rounded-lg bg-chip/60 p-2.5 space-y-1.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-sm text-content truncate">{sub.title}</p>
                        <p className="text-xs text-faint">
                          {LIBRARY_KIND_LABEL[sub.kind]} · S{String(sub.season).padStart(2, '0')}
                          {' · '}已处理 {sub.episodes.length}/{sub.totalEpisodes || '?'} 集
                          {' · '}检查于 {relativeTime(sub.lastCheckedAt)}
                        </p>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          className="px-2 py-1 rounded bg-chip hover:bg-hover text-xs text-content transition-colors disabled:opacity-60"
                          disabled={busy}
                          onClick={() => void onCheckSub(sub)}
                        >
                          {busy ? '检查中…' : '立即检查'}
                        </button>
                        <button
                          type="button"
                          aria-label={`取消订阅 ${sub.title}`}
                          className="p-1.5 rounded bg-chip hover:bg-hover text-content transition-colors disabled:opacity-60"
                          disabled={busy}
                          onClick={() => void onRemoveSub(sub)}
                        >
                          <Icon name="close" className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                    {sub.episodes.length > 0 && (
                      <p className="text-xs text-faint">已处理集：{formatEpisodeRanges(sub.episodes)}</p>
                    )}
                    {sub.lastError && (
                      <p className="text-xs text-amber-600 dark:text-amber-400 break-all leading-relaxed">
                        最近检查失败：{sub.lastError}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {error && (
          <div className="rounded-lg bg-chip px-3 py-2 text-xs text-muted">
            {error}
          </div>
        )}
        {loaded && tasks.length === 0 && !error && (
          <div className="py-10 text-center text-sm text-faint">
            暂无入库任务。在播放页或详情页点击「入库」开始。
          </div>
        )}
        {tasks.map((t) => (
          <div key={t.id} className="card p-3 space-y-2">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="text-sm text-content truncate">{t.title}</p>
                <p className="text-xs text-faint">
                  {LIBRARY_KIND_LABEL[t.kind]}
                  {t.kind !== 'movie' ? ` · S${String(t.season).padStart(2, '0')}E${String(t.episode).padStart(2, '0')}` : ''}
                  {' · '}
                  {LIBRARY_STATUS_LABEL[t.status]}
                  {(t.status === 'downloading' || t.status === 'processing') && t.segmentsTotal > 0
                    ? ` · ${t.segmentsDone}/${t.segmentsTotal} 分片`
                    : ''}
                  {t.status === 'completed' && t.durationSeconds
                    ? ` · ${Math.floor(t.durationSeconds / 60)}分${String(Math.round(t.durationSeconds % 60)).padStart(2, '0')}秒`
                    : ''}
                </p>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                {t.status === 'failed' && (
                  <button
                    type="button"
                    className="px-2 py-1 rounded bg-chip hover:bg-hover text-xs text-content transition-colors"
                    onClick={() => void onRetry(t)}
                  >
                    重试
                  </button>
                )}
                <button
                  type="button"
                  aria-label={t.status === 'completed' || t.status === 'failed' ? '删除记录' : '取消入库'}
                  className="p-1.5 rounded bg-chip hover:bg-hover text-content transition-colors"
                  onClick={() => void onCancel(t)}
                >
                  <Icon name="close" className="w-4 h-4" />
                </button>
              </div>
            </div>
            {(t.status === 'downloading' || t.status === 'processing' || t.status === 'completed') && (
              <div className="h-1.5 rounded-full bg-chip overflow-hidden">
                <div
                  className={`h-full transition-all ${t.status === 'completed' ? 'bg-emerald-500' : 'bg-accent'}`}
                  style={{ width: `${Math.max(0, Math.min(100, t.progress))}%` }}
                />
              </div>
            )}
            {t.status === 'failed' && t.error && (
              <p className="text-xs text-red-500 break-all leading-relaxed">{t.error}</p>
            )}
            {t.status === 'completed' && (
              <div className="text-xs text-faint space-y-0.5">
                {t.outputPath && <p className="break-all">已保存：{t.outputPath}</p>}
                {t.jellyfinNotified === true && <p>已通知 Jellyfin 刷新</p>}
                {t.jellyfinError && <p className="text-amber-600 dark:text-amber-400">Jellyfin 通知失败：{t.jellyfinError}</p>}
              </div>
            )}
          </div>
        ))}
      </div>
    </Drawer>
  );
}

/** 全局挂载：根布局渲染一次，监听 header 的「入库任务」打开事件 */
export function GlobalLibraryManager() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onShow = () => setOpen(true);
    window.addEventListener(SHOW_LIBRARY_MANAGER_EVENT, onShow);
    const onKey = (e: KeyboardEvent) => {
      // 与下载抽屉并存时不做特殊处理；这里只处理 Esc
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener(SHOW_LIBRARY_MANAGER_EVENT, onShow);
      window.removeEventListener('keydown', onKey);
    };
  }, []);
  return <LibraryManager isOpen={open} onClose={() => setOpen(false)} />;
}
