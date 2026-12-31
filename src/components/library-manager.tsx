'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Drawer } from './drawer';
import { ConfirmDialog } from './confirm-dialog'; //xu 20261228 清空已完成记录前二次确认
import { Dropdown } from './dropdown';
import { Icon } from './icon';
import { useToast } from './toast';
import { api, ApiError } from '@/lib/client-api';
import {
  LIBRARY_KIND_LABEL,
  LIBRARY_STATUS_LABEL,
  MAX_LIBRARY_CONCURRENCY,
  MIN_LIBRARY_CONCURRENCY,
  SHOW_LIBRARY_MANAGER_EVENT,
  type LibraryPosterFillState,
  type LibraryReindexState,
  type LibraryStatus,
  type LibrarySubscription,
  type LibraryTask,
} from '@/lib/library-client';
import { groupLibraryTasks, libraryGroupSummary } from '@/lib/library-groups';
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
 * 顶部是「同时下载」并发档位下拉选择（1-10 档位），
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
  /** 存量文件「重建播放索引」进度（fMP4 → 标准 MP4） */
  const [reindex, setReindex] = useState<LibraryReindexState | null>(null);
  const [reindexBusy, setReindexBusy] = useState(false);
  /** 按片名补海报进度（缺本地封面的条目） */
  const [posterFill, setPosterFill] = useState<LibraryPosterFillState | null>(null);
  const [posterFillBusy, setPosterFillBusy] = useState(false);
  /** 自动补全封面开关保存中 */
  const [savingAutoPoster, setSavingAutoPoster] = useState(false);
  /** 展开/收起的剧集组键集合（默认全部收起：一部剧几十集不该把列表撑爆） */
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  //xu 20261228 入库抽屉分「订阅 / 下载」两个标签页，默认打开「下载」
  const [tab, setTab] = useState<'subscriptions' | 'downloads'>('downloads');
  //xu 20261228 下载标签页内「下载中 / 已完成」分开显示
  const [downloadView, setDownloadView] = useState<'active' | 'completed'>('active');
  //xu 20261228 清空全部已完成任务记录的二次确认
  const [clearDoneConfirm, setClearDoneConfirm] = useState(false);
  const [clearingDone, setClearingDone] = useState(false);

  const toggleGroup = (key: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const refresh = useCallback(async () => {
    try {
      const [tasksRes, statusRes, subsRes, reindexRes, posterRes] = await Promise.all([
        api.libraryTasks(),
        api.libraryStatus(false),
        api.librarySubscriptions().catch(() => ({ subscriptions: [] as LibrarySubscription[] })),
        api.libraryReindexStatus().catch(() => null),
        api.libraryPosterFillStatus().catch(() => null),
      ]);
      setTasks(tasksRes.tasks);
      setStatus(statusRes);
      setSubscriptions(subsRes.subscriptions);
      if (reindexRes) setReindex(reindexRes.state);
      if (posterRes) setPosterFill(posterRes.state);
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

  // 轮询：打开抽屉或有活动任务/索引重建时更频繁（订阅列表一并刷新，能看到每小时检查的结果）
  useEffect(() => {
    if (!isOpen) return;
    const hasActive =
      (reindex?.running ?? false) ||
      (posterFill?.running ?? false) ||
      tasks.some((t) => t.status === 'waiting' || t.status === 'downloading' || t.status === 'processing');
    const interval = hasActive ? 1500 : 10_000;
    const timer = setInterval(() => void refresh(), interval);
    return () => clearInterval(timer);
  }, [isOpen, tasks, reindex?.running, posterFill?.running, refresh]);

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
  //xu 20261228 下载标签页把任务拆成「下载中（非终态）」「已完成」「失败」三组
  const activeTasks = useMemo(
    () => tasks.filter((t) => t.status === 'waiting' || t.status === 'downloading' || t.status === 'processing'),
    [tasks]
  );
  const completedTasks = useMemo(() => tasks.filter((t) => t.status === 'completed'), [tasks]);
  const failedTasks = useMemo(() => tasks.filter((t) => t.status === 'failed'), [tasks]);
  const subCount = subscriptions.length; //xu 20261228 订阅标签页角标

  // 剧集/综艺按「片名+季」聚合成可折叠组；电影单条平铺
  const { groups, movies } = useMemo(() => groupLibraryTasks(activeTasks), [activeTasks]); //xu 20261228 下载中视图
  const { groups: doneGroups, movies: doneMovies } = useMemo(
    () => groupLibraryTasks(completedTasks),
    [completedTasks]
  ); //xu 20261228 已完成视图单独分组

  //xu 20261228 单个清理已完成任务记录（只删记录，不删文件）
  const onPurgeTask = async (t: LibraryTask) => {
    try {
      await api.libraryPurgeTask(t.id);
      toast(`《${t.title}》已清理任务记录`, 'info');
      void refresh();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : '清理任务记录失败', 'error');
    }
  };

  //xu 20261228 清空全部已完成任务记录（不删媒体库文件）
  const onClearCompleted = async () => {
    if (clearingDone) return;
    setClearingDone(true);
    try {
      const res = await api.libraryClearCompletedTasks();
      toast(res.removed > 0 ? `已清空 ${res.removed} 条已完成任务记录（文件保留）` : '没有已完成任务', 'success');
      setClearDoneConfirm(false);
      void refresh();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : '清空已完成任务失败', 'error');
    } finally {
      setClearingDone(false);
    }
  };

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

  const onStartReindex = async () => {
    if (reindexBusy) return;
    setReindexBusy(true);
    try {
      const res = await api.libraryStartReindex();
      setReindex(res.state);
      toast('已开始重建播放索引，超清剧集需要逐个重写文件，可后台运行', 'info');
      void refresh();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : '启动索引重建失败', 'error');
    } finally {
      setReindexBusy(false);
    }
  };

  const onCancelReindex = async () => {
    if (reindexBusy) return;
    setReindexBusy(true);
    try {
      const res = await api.libraryCancelReindex();
      setReindex(res.state);
      toast('已请求取消，当前文件处理完即停止', 'info');
      void refresh();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : '取消索引重建失败', 'error');
    } finally {
      setReindexBusy(false);
    }
  };

  const onStartPosterFill = async () => {
    if (posterFillBusy) return;
    setPosterFillBusy(true);
    try {
      const res = await api.libraryStartPosterFill();
      setPosterFill(res.state);
      toast('已开始按片名补海报，可后台运行', 'info');
      void refresh();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : '启动补海报失败', 'error');
    } finally {
      setPosterFillBusy(false);
    }
  };

  const onCancelPosterFill = async () => {
    if (posterFillBusy) return;

    setPosterFillBusy(true);
    try {
      const res = await api.libraryCancelPosterFill();
      setPosterFill(res.state);
      toast('已请求取消，当前条目处理完即停止', 'info');
      void refresh();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : '取消补海报失败', 'error');
    } finally {
      setPosterFillBusy(false);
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
      //xu 20261229 本轮刷新顺带自动重试失败任务（含自动换源），提示里带上数量
      const retried = res.retried ?? 0;
      const switched = res.switched ?? 0;
      const retryNote = retried > 0 ? `，自动重试 ${retried} 个失败任务${switched > 0 ? `（换源 ${switched} 个）` : ''}` : '';
      toast(
        `已检查 ${res.checked} 个订阅，新增 ${res.added} 集${failNote}${retryNote}`,
        res.failed > 0 ? 'info' : 'success'
      );
      void refresh();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : '检查订阅失败', 'error');
    } finally {
      setCheckingAll(false);
    }
  };

  /** 自动补全封面开关：持久化到 library-settings.json，打开时立刻巡检一次 */
  const autoPosterOn = posterFill?.autoEnabled ?? status?.autoPosterFill ?? true;
  const onToggleAutoPoster = async (next: boolean) => {
    if (savingAutoPoster || next === autoPosterOn) return;
    setSavingAutoPoster(true);
    try {
      const res = await api.libraryUpdateSettings({ autoPosterFill: next });
      setPosterFill((prev) => (prev ? { ...prev, autoEnabled: res.autoPosterFill } : prev));
      setStatus((prev) => (prev ? { ...prev, autoPosterFill: res.autoPosterFill } : prev));
      toast(res.autoPosterFill ? '已开启自动补全封面' : '已关闭自动补全封面', 'success');
      void refresh();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : '保存自动补封面设置失败', 'error');
    } finally {
      setSavingAutoPoster(false);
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

        {/* xu 20261228 入库面板分「订阅 / 下载」两个标签页，默认打开「下载」 */}
        <div //xu 20261228 顶层标签切换条
          className="flex items-center gap-1 rounded-lg bg-surface-raised p-1"
          role="tablist"
          aria-label="入库面板视图"
        >
          {(
            [
              ['downloads', '下载', activeTasks.length + completedTasks.length],
              ['subscriptions', '订阅', subCount],
            ] as Array<['downloads' | 'subscriptions', string, number]>
          ).map(([value, label, count]) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={tab === value}
              className={cn(
                'flex-1 px-3 py-1.5 rounded-md text-sm transition-colors',
                tab === value ? 'bg-surface text-content shadow-sm' : 'text-muted hover:text-content'
              )}
              onClick={() => setTab(value)}
            >
              {label}
              <span className="ml-1 text-[11px] text-faint">{count}</span>
            </button>
          ))}
        </div>

        {/* xu 20261228 订阅标签页：订阅追更列表 */}
        {tab === 'subscriptions' && (
          <>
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
            已订阅的剧集会自动把当前与后续发布的集入库，服务端每小时检查一次；{/* xu 20261229 说明刷新时会自动重试失败任务并尝试换源 */}刷新时会自动重试失败的入库任务，源站缺失等确定性失败会自动切换到其它可用源重下。
          </p>
          {subscriptions.length === 0 ? (
            <p className="text-xs text-faint py-1">暂无订阅。在详情页点击「订阅」，或在播放页/详情页的「入库」弹窗里勾选「订阅追更」即可。</p>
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
          </>
        )}

        {/* xu 20261228 下载标签页：并发设置 + 维护工具 + 任务列表 */}
        {tab === 'downloads' && (
          <>
        {/* 并发数设置卡片：下拉选择同时下载数（1-10 档位）。
            不能套 .card——.card 带 overflow-hidden，会把下拉浮层裁掉 */}
        <div className="rounded-lg bg-card border border-line p-3 space-y-2.5">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-sm font-medium text-content">同时下载</span>
              {runningCount > 0 && <span className="text-xs text-faint">进行中 {runningCount}</span>}
            </div>
            <Dropdown
              value={String(currentConcurrency)}
              onChange={(v) => void onSelectConcurrency(Number(v))}
              options={concurrencyOptions.map((n) => ({ value: String(n), label: `${n} 个` }))}
              ariaLabel="同时下载任务数"
              className="shrink-0 w-28 [&>button]:h-9 [&>button]:py-0"
            />
          </div>
          <p className="text-xs text-faint leading-relaxed">
            总带宽不变，调高只是让多集分摊——单集速度会变慢。批量入库多集时 2-3 更快下完；档位越高内存与源站压力越大，高并发建议不超过带宽与磁盘的承受范围；只下一集保持 1。
          </p>
        </div>

        {/* 播放索引重建：早期入库的 HLS 剧集是 fMP4（moof/mdat 分片、无样本索引），
            浏览器要顺序扫描全文件才能起播（外网基本播不出来）。这里把存量文件逐个改写为标准 faststart MP4 */}
        <div className="card p-3 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-sm font-medium text-content">播放索引修复</span>
              {reindex?.running && (
                <span className="text-xs text-faint">
                  进行中 {reindex.done}/{reindex.total || '?'}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {reindex?.running ? (
                <button
                  type="button"
                  className="px-2 py-1 rounded bg-chip hover:bg-hover text-xs text-content transition-colors disabled:opacity-60"
                  disabled={reindexBusy}
                  onClick={() => void onCancelReindex()}
                >
                  取消
                </button>
              ) : (
                <button
                  type="button"
                  className="px-2 py-1 rounded bg-chip hover:bg-hover text-xs text-content transition-colors disabled:opacity-60"
                  disabled={reindexBusy}
                  onClick={() => void onStartReindex()}
                >
                  重建播放索引
                </button>
              )}
            </div>
          </div>
          <p className="text-xs text-faint leading-relaxed">
            早期入库的剧集是分片 fMP4 文件，浏览器需要扫描整个文件才能起播（大文件外网基本播不出来）。
            重建会把它们改写为标准 MP4（每个约 1GB 文件需要 10 秒左右），普通 MP4 自动跳过。
          </p>
          {reindex?.running && (
            <div className="space-y-1">
              <div className="h-1.5 rounded-full bg-chip overflow-hidden">
                <div
                  className="h-full bg-accent transition-all"
                  style={{
                    width: `${Math.max(
                      0,
                      Math.min(100, reindex.total > 0 ? ((reindex.done + reindex.currentRatio) / reindex.total) * 100 : 0)
                    )}%`,
                  }}
                />
              </div>
              {reindex.current && <p className="text-xs text-faint break-all">正在处理：{reindex.current}</p>}
              <p className="text-xs text-faint">
                已修复 {reindex.fixed} · 跳过 {reindex.skipped} · 失败 {reindex.failed}
              </p>
            </div>
          )}
          {!reindex?.running && reindex?.finishedAt && (
            <div className="space-y-0.5">
              <p className="text-xs text-faint">
                上次重建：修复 {reindex.fixed} · 跳过 {reindex.skipped} · 失败 {reindex.failed}
              </p>
              {reindex.errors.slice(0, 3).map((e) => (
                <p key={e.path} className="text-xs text-red-500 break-all leading-relaxed">
                  {e.path}：{e.message}
                </p>
              ))}
              {reindex.errors.length > 3 && (
                <p className="text-xs text-faint">另有 {reindex.errors.length - 3} 个文件失败</p>
              )}
            </div>
          )}
        </div>

        {/* 按片名补海报：手动拷进媒体库（或早期入库时源站没封面）的条目没有本地海报，
            按片名到点播源/豆瓣搜封面并写入条目目录，媒体库页即可显示封面 */}
        <div className="card p-3 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-sm font-medium text-content">按片名补海报</span>
              {posterFill?.running && (
                <span className="text-xs text-faint">
                  进行中 {posterFill.done}/{posterFill.total || '?'}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {posterFill?.running ? (
                <button
                  type="button"
                  className="px-2 py-1 rounded bg-chip hover:bg-hover text-xs text-content transition-colors disabled:opacity-60"
                  disabled={posterFillBusy}
                  onClick={() => void onCancelPosterFill()}
                >
                  取消
                </button>
              ) : (
                <button
                  type="button"
                  className="px-2 py-1 rounded bg-chip hover:bg-hover text-xs text-content transition-colors disabled:opacity-60"
                  disabled={posterFillBusy}
                  onClick={() => void onStartPosterFill()}
                >
                  补海报
                </button>
              )}
            </div>
          </div>
          <p className="text-xs text-faint leading-relaxed">
            给没有本地封面的条目按片名搜索封面（先查点播源，再兜底豆瓣），下载写入条目目录的 poster.jpg。
            已有封面的条目自动跳过；合集目录里的影片写入各自的「视频名-poster.jpg」，不会互相覆盖。
          </p>
          {/* 自动补全封面：后台每小时巡检一次缺封面条目自动补齐；搜不到的条目冷却 12 小时后再试 */}
          <div className="flex items-center justify-between gap-2 pt-1 border-t border-border/40">
            <div className="min-w-0 space-y-0.5">
              <span className="text-xs text-content">自动补全封面</span>
              <p className="text-xs text-faint leading-relaxed">
                每小时自动巡检缺封面条目并补齐；搜不到的条目冷却 12 小时后重试。
                {autoPosterOn && posterFill?.nextCheckAt
                  ? `下次巡检 ${new Date(posterFill.nextCheckAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`
                  : ''}
                {autoPosterOn && posterFill?.retryAt && Object.keys(posterFill.retryAt).length > 0
                  ? `，${Object.keys(posterFill.retryAt).length} 条在冷却中`
                  : ''}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={autoPosterOn}
              aria-label="自动补全封面"
              disabled={savingAutoPoster}
              onClick={() => void onToggleAutoPoster(!autoPosterOn)}
              className={cn(
                'relative shrink-0 w-10 h-5 rounded-full transition-colors disabled:opacity-60',
                autoPosterOn ? 'bg-accent' : 'bg-chip'
              )}
            >
              <span
                className={cn(
                  'absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white transition-transform',
                  autoPosterOn ? 'translate-x-5' : 'translate-x-0'
                )}
              />
            </button>
          </div>
          {posterFill?.running && (
            <div className="space-y-1">
              <div className="h-1.5 rounded-full bg-chip overflow-hidden">
                <div
                  className="h-full bg-accent transition-all"
                  style={{
                    width: `${Math.max(
                      0,
                      Math.min(100, posterFill.total > 0 ? (posterFill.done / posterFill.total) * 100 : 0)
                    )}%`,
                  }}
                />
              </div>
              {posterFill.current && <p className="text-xs text-faint break-all">正在处理：{posterFill.current}</p>}
              <p className="text-xs text-faint">
                成功 {posterFill.fixed} · 跳过 {posterFill.skipped} · 失败 {posterFill.failed}
              </p>
            </div>
          )}
          {!posterFill?.running && posterFill?.finishedAt && (
            <div className="space-y-0.5">
              <p className="text-xs text-faint">
                上次补海报：成功 {posterFill.fixed} · 跳过 {posterFill.skipped} · 失败 {posterFill.failed}
              </p>
              {posterFill.errors.slice(0, 3).map((e) => (
                <p key={e.path} className="text-xs text-red-500 break-all leading-relaxed">
                  {e.path}：{e.message}
                </p>
              ))}
              {posterFill.errors.length > 3 && (
                <p className="text-xs text-faint">另有 {posterFill.errors.length - 3} 个条目未补上</p>
              )}
            </div>
          )}
        </div>

        {/* xu 20261228 下载标签页内「下载中 / 已完成」分开显示 */}
        <div //xu 20261228 下载中/已完成切换条
          className="flex items-center gap-1 rounded-lg bg-surface-raised p-1"
          role="tablist"
          aria-label="下载任务状态"
        >
          {(
            [
              ['active', '下载中', activeTasks.length],
              ['completed', '已完成', completedTasks.length],
            ] as Array<['active' | 'completed', string, number]>
          ).map(([value, label, count]) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={downloadView === value}
              className={cn(
                'flex-1 px-2 py-1 rounded-md text-xs transition-colors',
                downloadView === value ? 'bg-surface text-content shadow-sm' : 'text-muted hover:text-content'
              )}
              onClick={() => setDownloadView(value)}
            >
              {label}
              <span className="ml-1 text-[11px] text-faint">{count}</span>
            </button>
          ))}
        </div>

        {error && (
          <div className="rounded-lg bg-chip px-3 py-2 text-xs text-muted">
            {error}
          </div>
        )}

        {downloadView === 'active' && ( //xu 20261228 下载中视图
          <>
            {loaded && activeTasks.length === 0 && failedTasks.length === 0 && !error && (
              <div className="py-10 text-center text-sm text-faint">
                暂无下载中的任务。在播放页或详情页点击「入库」开始。
              </div>
            )}
            {/* xu 20261228 下载中：按剧集/综艺分组，电影平铺 */}
            {groups.map((g) => {
              const expanded = expandedGroups.has(g.key);
              const seasonText = g.kind !== 'movie' ? `S${String(g.season).padStart(2, '0')}` : '';
              return (
                <div key={g.key} className="card overflow-hidden">
                  <button
                    type="button"
                    aria-expanded={expanded}
                    aria-label={`${expanded ? '收起' : '展开'}《${g.title}》的单集任务`}
                    className="w-full flex items-start justify-between gap-2 p-3 text-left hover:bg-hover/40 transition-colors"
                    onClick={() => toggleGroup(g.key)}
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-sm text-content truncate">
                        {g.title}
                        {g.year ? ` (${g.year})` : ''}
                      </p>
                      <p className="text-xs text-faint">
                        {LIBRARY_KIND_LABEL[g.kind]}
                        {seasonText ? ` · ${seasonText}` : ''}
                        {' · '}
                        {libraryGroupSummary(g)}
                        {' · '}共 {g.total} 集
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0 pt-0.5">
                      <span className="text-xs text-faint">{g.progress}%</span>
                      <Icon
                        name="chevronDown"
                        className={cn(
                          'w-4 h-4 text-faint transition-transform duration-200',
                          expanded && 'rotate-180'
                        )}
                      />
                    </div>
                  </button>
                  {(g.active > 0 || g.completed === g.total) && (
                    <div className="h-1.5 bg-chip overflow-hidden">
                      <div
                        className={`h-full transition-all ${g.failed === 0 && g.active === 0 ? 'bg-emerald-500' : 'bg-accent'}`}
                        style={{ width: `${Math.max(0, Math.min(100, g.progress))}%` }}
                      />
                    </div>
                  )}
                  {expanded && (
                    <div className="border-t border-line divide-y divide-line">
                      {g.tasks.map((t) => (
                        <LibraryTaskRow
                          key={t.id}
                          task={t}
                          compact
                          onRetry={() => void onRetry(t)}
                          onCancel={() => void onCancel(t)}
                        />
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
            {movies.map((t) => (
              <LibraryTaskRow
                key={t.id}
                task={t}
                onRetry={() => void onRetry(t)}
                onCancel={() => void onCancel(t)}
              />
            ))}
            {failedTasks.length > 0 && (
              <div className="space-y-2">
                <span className="text-xs text-faint">失败任务 {failedTasks.length} 个</span>
                {failedTasks.map((t) => (
                  <LibraryTaskRow
                    key={t.id}
                    task={t}
                    onRetry={() => void onRetry(t)}
                    onCancel={() => void onCancel(t)}
                  />
                ))}
              </div>
            )}
          </>
        )}

        {downloadView === 'completed' && ( //xu 20261228 已完成视图
          <>
            {completedTasks.length > 0 && (
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-faint">仅清理任务记录，媒体库文件保留</span>
                <button
                  type="button"
                  className="px-2 py-1 rounded bg-chip hover:bg-hover text-xs text-content transition-colors disabled:opacity-60"
                  disabled={clearingDone}
                  onClick={() => setClearDoneConfirm(true)}
                >
                  {clearingDone ? '清空中…' : '清空已完成'}
                </button>
              </div>
            )}
            {completedTasks.length === 0 && !error && (
              <div className="py-10 text-center text-sm text-faint">
                暂无已完成的任务记录。已入库的文件仍在媒体库中，不受清理影响。
              </div>
            )}
            {doneGroups.map((g) => {
              const expanded = expandedGroups.has(g.key);
              const seasonText = g.kind !== 'movie' ? `S${String(g.season).padStart(2, '0')}` : '';
              return (
                <div key={`done-${g.key}`} className="card overflow-hidden">
                  <button
                    type="button"
                    aria-expanded={expanded}
                    aria-label={`${expanded ? '收起' : '展开'}《${g.title}》的单集任务`}
                    className="w-full flex items-start justify-between gap-2 p-3 text-left hover:bg-hover/40 transition-colors"
                    onClick={() => toggleGroup(g.key)}
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-sm text-content truncate">
                        {g.title}
                        {g.year ? ` (${g.year})` : ''}
                      </p>
                      <p className="text-xs text-faint">
                        {LIBRARY_KIND_LABEL[g.kind]}
                        {seasonText ? ` · ${seasonText}` : ''}
                        {' · '}
                        {libraryGroupSummary(g)}
                        {' · '}共 {g.total} 集
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0 pt-0.5">
                      <span className="text-xs text-faint">{g.progress}%</span>
                      <Icon
                        name="chevronDown"
                        className={cn(
                          'w-4 h-4 text-faint transition-transform duration-200',
                          expanded && 'rotate-180'
                        )}
                      />
                    </div>
                  </button>
                  {expanded && (
                    <div className="border-t border-line divide-y divide-line">
                      {g.tasks.map((t) => (
                        <LibraryTaskRow
                          key={t.id}
                          task={t}
                          compact
                          onRetry={() => void onRetry(t)}
                          onCancel={() => void onPurgeTask(t)}
                        />
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
            {doneMovies.map((t) => (
              <LibraryTaskRow
                key={t.id}
                task={t}
                onRetry={() => void onRetry(t)}
                onCancel={() => void onPurgeTask(t)}
              />
            ))}
          </>
        )}

          </>
        )}

        {/* xu 20261228 清空已完成前确认：明确只清任务记录、不删媒体库文件 */}
        <ConfirmDialog //xu 20261228 清空已完成任务二次确认
          open={clearDoneConfirm}
          title="清空已完成任务记录"
          message={`将清理 ${completedTasks.length} 条已完成任务记录，媒体库中已入库的视频文件、海报与 NFO 全部保留，之后仍可在媒体库页观看与播放。`}
          confirmLabel={clearingDone ? '清空中…' : '清空记录'}
          danger
          onConfirm={() => void onClearCompleted()}
          onCancel={() => setClearDoneConfirm(false)}
        />
      </div>
    </Drawer>
  );
}

/**
 * 单条入库任务行。
 *
 * - 顶层的电影用卡片态（`compact=false`）；
 * - 剧集组展开后的单集用紧凑态（`compact=true`，无独立卡片圆角，靠父容器分隔线）。
 */
function LibraryTaskRow({
  task: t,
  compact = false,
  onRetry,
  onCancel,
}: {
  task: LibraryTask;
  compact?: boolean;
  onRetry: () => void;
  onCancel: () => void;
}) {
  // 处于自动重试退避窗口（status 已是 waiting，但还没到重试时间）：状态文案换成更明确的提示
  const autoRetryWaiting = t.status === 'waiting' && (t.autoRetries ?? 0) > 0;
  const meta = (
    <>
      {compact ? '' : LIBRARY_KIND_LABEL[t.kind]}
      {!compact && t.kind !== 'movie' ? ` · S${String(t.season).padStart(2, '0')}E${String(t.episode).padStart(2, '0')}` : ''}
      {!compact ? ' · ' : ''}
      {autoRetryWaiting
        ? `自动重试中（第 ${t.autoRetries} 次）`
        : t.status === 'processing' && t.progress >= 90
          ? '整理播放索引'
          : LIBRARY_STATUS_LABEL[t.status]}
      {(t.status === 'downloading' || t.status === 'processing') && t.segmentsTotal > 0
        ? ` · ${t.segmentsDone}/${t.segmentsTotal} 分片`
        : ''}
      {(t.status === 'downloading' || t.status === 'processing') && t.progress > 0
        ? ` · ${Math.round(Math.max(0, Math.min(100, t.progress)))}%`
        : ''}
      {t.status === 'completed' && t.durationSeconds
        ? ` · ${Math.floor(t.durationSeconds / 60)}分${String(Math.round(t.durationSeconds % 60)).padStart(2, '0')}秒`
        : ''}
    </>
  );
  return (
    <div className={compact ? 'p-3 space-y-2' : 'card p-3 space-y-2'}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm text-content truncate">
            {compact ? `第 ${t.episode} 集${t.episodeTitle ? ` ${t.episodeTitle}` : ''}` : t.title}
          </p>
          <p className="text-xs text-faint">{meta}</p>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {t.status === 'failed' && (
            <button
              type="button"
              className="px-2 py-1 rounded bg-chip hover:bg-hover text-xs text-content transition-colors"
              onClick={onRetry}
            >
              重试
            </button>
          )}
          <button
            type="button"
            aria-label={t.status === 'completed' || t.status === 'failed' ? '删除记录' : '取消入库'}
            className="p-1.5 rounded bg-chip hover:bg-hover text-content transition-colors"
            onClick={onCancel}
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
      {autoRetryWaiting && t.error && (
        <p className="text-xs text-amber-600 dark:text-amber-400 break-all leading-relaxed">
          上次失败：{t.error}（将自动重试）
        </p>
      )}
      {t.status === 'completed' && (
        <div className="text-xs text-faint space-y-0.5">
          {t.outputPath && <p className="break-all">已保存：{t.outputPath}</p>}
          {t.jellyfinNotified === true && <p>已通知 Jellyfin 刷新</p>}
          {t.jellyfinError && <p className="text-amber-600 dark:text-amber-400">Jellyfin 通知失败：{t.jellyfinError}</p>}
        </div>
      )}
    </div>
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
