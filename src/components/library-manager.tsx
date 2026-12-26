'use client';

import { useCallback, useEffect, useState } from 'react';
import { Drawer } from './drawer';
import { Icon } from './icon';
import { useToast } from './toast';
import { api, ApiError } from '@/lib/client-api';
import {
  LIBRARY_KIND_LABEL,
  LIBRARY_STATUS_LABEL,
  SHOW_LIBRARY_MANAGER_EVENT,
  type LibraryTask,
} from '@/lib/library-client';

/**
 * 入库任务抽屉：列出服务端入库任务（动画式进度），支持取消/重试/删除记录。
 * 数据来自服务端 /api/library/tasks（轮询：有活动任务时 1.5s，否则 10s）。
 */
export function LibraryManager({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const { toast } = useToast();
  const [tasks, setTasks] = useState<LibraryTask[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const res = await api.libraryTasks();
      setTasks(res.tasks);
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

  // 轮询：打开抽屉或有活动任务时更频繁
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

  return (
    <Drawer open={isOpen} onClose={onClose} title="媒体库入库" width="max-w-lg">
      <div className="space-y-3">
        <p className="text-xs text-faint leading-relaxed">
          服务端把选中的那集下载为 MP4，写入 Jellyfin 媒体库并生成 NFO / 海报，完成后自动通知 Jellyfin 刷新。
          同一时间只下载 1 个任务，其余排队。
        </p>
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
