'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '@/lib/client-api';
import type { LibraryBrowseItem, LibraryDoubanCandidate } from '@/lib/library-client';
import { cn } from '@/lib/utils';

/**
 * 媒体库条目「豆瓣关联」弹窗（电影 / 剧集 / 综艺通用）：
 * - 展示当前关联的豆瓣词条（标题 / 年份 / 评分 / 自动匹配或手动关联）；
 * - 打开即按条目片名搜索豆瓣候选，可修改关键词重新搜索，点击候选手动关联；
 * - 「自动匹配」由服务端按片名 / 年份 / 类型重新挑最匹配的一条；
 * - 「解除关联」删除关联并记入手动解除名单（后台自动匹配不再覆盖）。
 *
 * 关联 / 解除成功后调用 [onChanged] 让外层刷新媒体库列表（封面、简介、演员等随关联更新）。
 */

/** 豆瓣封面走本站代理（图床有 Referer 防盗链）；非法地址返回 undefined */
function coverProxyUrl(cover: string | undefined): string | undefined {
  const u = (cover || '').trim().replace(/^http:\/\//i, 'https://');
  if (!/^https:\/\/[a-z0-9.-]+\.doubanio\.com\//i.test(u)) return undefined;
  return `/api/library/douban/cover?url=${encodeURIComponent(u)}`;
}

function sourceLabel(manual: boolean): string {
  return manual ? '手动关联' : '自动匹配';
}

export function LibraryDoubanDialog({
  item,
  onClose,
  onChanged,
}: {
  item: LibraryBrowseItem;
  onClose: () => void;
  /** 关联变化后的提示文案（外层负责 toast 与刷新列表） */
  onChanged: (message: string) => void;
}) {
  const [query, setQuery] = useState(item.title);
  const [results, setResults] = useState<LibraryDoubanCandidate[]>([]);
  const [recommendedId, setRecommendedId] = useState<string | undefined>(undefined);
  const [searching, setSearching] = useState(false);
  const [searched, setSearched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);

  const runSearch = useCallback(
    async (raw: string) => {
      const q = raw.trim().slice(0, 60);
      if (!q) {
        setError('请输入要搜索的片名');
        return;
      }
      const seq = ++seqRef.current;
      setSearching(true);
      setError(null);
      try {
        const res = await api.libraryDoubanSearch(q, item.kind, item.year);
        if (seq !== seqRef.current) return;
        const list = res.items || [];
        setResults(list);
        setRecommendedId(res.recommendedId);
        setSearched(true);
        if (list.length === 0) setError(`豆瓣没有搜到「${q}」相关词条，换个关键词试试`);
      } catch (err) {
        if (seq !== seqRef.current) return;
        setResults([]);
        setSearched(true);
        setError(err instanceof ApiError ? err.message : '豆瓣搜索失败，请稍后重试');
      } finally {
        if (seq === seqRef.current) setSearching(false);
      }
    },
    [item.kind, item.year]
  );

  // 打开 / 切换条目时重置状态并按条目片名搜一次
  useEffect(() => {
    setQuery(item.title);
    setResults([]);
    setRecommendedId(undefined);
    setSearched(false);
    setError(null);
    seqRef.current += 1;
    void runSearch(item.title);
    // 只在条目 id 变化时重置；runSearch 的依赖（kind/year）对同一条目稳定
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.id]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [onClose]);

  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  const pickCandidate = async (candidate: LibraryDoubanCandidate) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.libraryDoubanLink(item.id, candidate.id);
      onChanged(`已关联豆瓣《${res.link?.title || candidate.title}》`);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '关联失败，请稍后重试');
    } finally {
      setBusy(false);
    }
  };

  const runAuto = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.libraryDoubanAuto({
        itemId: item.id,
        title: item.title,
        year: item.year,
        kind: item.kind,
      });
      onChanged(`已自动匹配豆瓣《${res.link?.title || item.title}》`);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '自动匹配失败，请稍后重试');
    } finally {
      setBusy(false);
    }
  };

  const runUnlink = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.libraryDoubanUnlink(item.id);
      onChanged('已解除豆瓣关联');
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '解除关联失败，请稍后重试');
    } finally {
      setBusy(false);
    }
  };

  const link = item.douban;

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/70 animate-fade-in" onClick={onClose} aria-hidden />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`豆瓣关联 · ${item.title}`}
        className="relative w-full max-w-lg max-h-[88vh] flex flex-col bg-surface-raised rounded-xl shadow-2xl p-5 animate-slide-up"
      >
        <div className="flex items-start justify-between gap-3">
          <h2 className="text-base font-semibold text-content truncate" title={item.title}>
            豆瓣关联 · {item.title}
          </h2>
          <button type="button" className="btn-ghost btn-sm shrink-0" onClick={onClose}>
            关闭
          </button>
        </div>

        <p className="text-xs text-muted mt-2">
          {link && link.title ? (
            <>
              当前关联：
              <span className="text-content font-medium">{link.title}</span>
              <span className="text-faint">
                {link.year ? ` · ${link.year}` : ''}
                {link.rating ? ` · 豆瓣 ${link.rating}` : ''} · {sourceLabel(link.manual)}
              </span>
            </>
          ) : (
            '当前未关联豆瓣词条（默认会自动匹配最匹配的一条）'
          )}
        </p>

        <div className="mt-3 flex items-center gap-2">
          <input
            className="input flex-1 h-9"
            value={query}
            maxLength={60}
            placeholder="搜索豆瓣词条（如去掉季数 / 英文名）"
            aria-label="搜索豆瓣词条"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void runSearch(query);
              }
            }}
          />
          <button
            type="button"
            className="btn btn-sm btn-primary shrink-0"
            disabled={searching}
            onClick={() => void runSearch(query)}
          >
            {searching ? '搜索中…' : '搜索'}
          </button>
        </div>

        <div className="mt-2 flex items-center gap-2">
          <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void runAuto()}>
            自动匹配
          </button>
          {link && (
            <button
              type="button"
              className="btn btn-sm btn-ghost text-danger hover:bg-danger/10"
              disabled={busy}
              onClick={() => void runUnlink()}
            >
              解除关联
            </button>
          )}
          {error && <span className="text-xs text-danger truncate" title={error}>{error}</span>}
        </div>

        <div className="mt-3 flex-1 min-h-0 overflow-y-auto scrollbar-thin space-y-1.5 pr-1">
          {searching && results.length === 0 && (
            <p className="text-xs text-faint py-6 text-center">正在搜索豆瓣…</p>
          )}
          {!searching && searched && results.length === 0 && (
            <p className="text-xs text-faint py-6 text-center">可修改关键词（如去掉季数 / 英文名）后重新搜索</p>
          )}
          {results.map((c) => {
            const cover = coverProxyUrl(c.cover);
            const isCurrent = Boolean(link && link.id && link.id === c.id);
            const isRecommended = c.id === recommendedId;
            return (
              <button
                key={c.id}
                type="button"
                disabled={busy}
                onClick={() => void pickCandidate(c)}
                className={cn(
                  'w-full flex items-center gap-3 rounded-lg border border-line px-2.5 py-2 text-left transition-colors',
                  'hover:border-accent/60 hover:bg-surface disabled:opacity-60'
                )}
                title={`关联豆瓣《${c.title}》`}
              >
                <span className="w-10 h-14 rounded bg-chip overflow-hidden shrink-0">
                  {cover && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={cover}
                      alt={c.title}
                      loading="lazy"
                      className="w-full h-full object-cover"
                      onError={(e) => {
                        e.currentTarget.style.visibility = 'hidden';
                      }}
                    />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="text-sm text-content font-medium truncate">{c.title}</span>
                    {isRecommended && (
                      <span className="shrink-0 rounded bg-accent/20 px-1 py-0.5 text-[10px] text-accent">推荐</span>
                    )}
                    {isCurrent && (
                      <span className="shrink-0 rounded bg-accent px-1 py-0.5 text-[10px] text-white">当前</span>
                    )}
                  </span>
                  {(c.originalTitle || c.year) && (
                    <span className="block text-[11px] text-faint truncate">
                      {[c.originalTitle && c.originalTitle !== c.title ? c.originalTitle : '', c.year || '']
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  )}
                </span>
                <span className="text-xs shrink-0 text-accent">{isCurrent ? '已关联' : '选择'}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
