'use client';

import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { Header } from '@/components/header';
import { SiteFooter } from '@/components/site-footer';
import { Icon } from '@/components/icon';
import { SmartImage } from '@/components/smart-image';
import { Drawer } from '@/components/drawer';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { LibraryDoubanDialog } from '@/components/library-douban-dialog';
import { EmptyState, ErrorState, LoadingState } from '@/components/states';
import { useToast } from '@/components/toast';
import { useAuth } from '@/components/auth';
import { api, ApiError, STATUS_QUERY_KEY } from '@/lib/client-api';
import { useAppStore } from '@/lib/store';
import { LIBRARY_KIND_LABEL, type LibraryBrowseItem } from '@/lib/library-client';
import {
  buildLibraryWatchUrl,
  collectSubscribedItemIds,
  countLibraryBrowseByKind,
  describeEpisodeNumbers,
  formatEpisodeDuration,
  formatLibrarySize,
  groupLibraryEpisodesBySeason,
  isLibraryLocalPosterUrl,
  normalizeLibraryBrowseResponse,
  sortLibraryBrowseItems,
  filterLibraryBrowseItems,
  type LibraryBrowseFilterKind,
  type LibraryBrowseSort,
} from '@/lib/library-browse-client';
import { cn } from '@/lib/utils';

/**
 * 独立媒体库页面（/library）：
 * 展示媒体库里所有可播放内容 —— 入库任务产出的 + 手动整理进 movies/tv/variety 的 mp4。
 * 数据来自 GET /api/library/browse（服务端合并任务记录与目录扫描）；点播/电影直接进 /watch 播放，
 * 剧集/综艺先开抽屉选集号。
 */
export default function LibraryPage() {
  const { verified } = useAuth();
  const router = useRouter();
  const { toast } = useToast();
  const imageProxyMode = useAppStore((s) => s.imageProxyMode);
  const customImageProxy = useAppStore((s) => s.customImageProxy);

  const [kind, setKind] = useState<LibraryBrowseFilterKind>('all');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<LibraryBrowseSort>('updated');
  const [openItemId, setOpenItemId] = useState<string | null>(null);
  /** 豆瓣关联弹窗的目标条目 id；null 表示未打开 */
  const [doubanItemId, setDoubanItemId] = useState<string | null>(null);
  /** 海报加载失败的条目 id 集合（回退占位） */
  const [failedPoster, setFailedPoster] = useState<Set<string>>(new Set());
  /** 待确认的删除操作（整条 / 单集）；null 表示无 */
  const [deleteTarget, setDeleteTarget] = useState<{
    scope: 'item' | 'episode';
    outputPath: string;
    title: string;
    /** 提示用的对象名（《片名》 / 《片名》第 N 集） */
    name: string;
    message: string;
    itemId?: string;
  } | null>(null);
  const [deleting, setDeleting] = useState(false);

  const statusQuery = useQuery({
    queryKey: STATUS_QUERY_KEY,
    queryFn: () => api.status(),
    enabled: verified,
  });
  const libraryEnabled = Boolean((statusQuery.data as { libraryEnabled?: boolean } | undefined)?.libraryEnabled);

  const browseQuery = useQuery({
    queryKey: ['library-browse'],
    queryFn: ({ signal }) => api.libraryBrowse(signal),
    enabled: verified,
    staleTime: 15_000,
    // 服务端在后台为新条目自动匹配豆瓣词条时（autoMatching=true），每 2.5s 静默重拉一次，
    // 匹配完成后封面 / 简介 / 评分随关联关系自动更新
    refetchInterval: (query) =>
      (query.state.data as { autoMatching?: boolean } | undefined)?.autoMatching ? 2500 : false,
    select: normalizeLibraryBrowseResponse,
  });
  const items = useMemo(() => browseQuery.data?.items ?? [], [browseQuery.data]);

  /**
   * 订阅列表：用于媒体库页「订阅」栏目（只保留在库的订阅剧集）。
   * 失败时静默降级为空列表 —— 订阅接口异常不应影响媒体库浏览本身。
   */
  const subsQuery = useQuery({
    queryKey: ['library-subscriptions'],
    queryFn: async () => {
      try {
        const res = await api.librarySubscriptions();
        return res.subscriptions;
      } catch {
        return [];
      }
    },
    enabled: verified,
    staleTime: 30_000,
  });
  const subscribedIds = useMemo(
    () => collectSubscribedItemIds(items, subsQuery.data),
    [items, subsQuery.data]
  );

  const counts = useMemo(() => countLibraryBrowseByKind(items, subscribedIds), [items, subscribedIds]);
  const visible = useMemo(() => {
    const filtered = filterLibraryBrowseItems(items, kind, query, subscribedIds);
    return sortLibraryBrowseItems(filtered, sort);
  }, [items, kind, query, sort, subscribedIds]);

  const openItem = useMemo(() => items.find((it) => it.id === openItemId) ?? null, [items, openItemId]);
  /** 豆瓣关联弹窗的目标条目（从最新列表取，关联后刷新自动带上新封面/评分） */
  const doubanItem = useMemo(
    () => items.find((it) => it.id === doubanItemId) ?? null,
    [items, doubanItemId]
  );
  /** 抽屉选集按季分组（groups[index] 保留该集在 openItem.episodes 的全局下标） */
  const openSeasonGroups = useMemo(
    () => groupLibraryEpisodesBySeason(openItem?.episodes ?? []),
    [openItem]
  );
  const showSeasonTitles = openItem?.kind !== 'movie' && openSeasonGroups.length > 1;

  const playEpisode = (item: LibraryBrowseItem, episodeIndex: number) => {
    const ep = item.episodes[episodeIndex];
    if (!ep) return;
    setOpenItemId(null);
    router.push(
      buildLibraryWatchUrl({
        kind: item.kind,
        title: item.title,
        season: ep.season,
        episode: ep.episode,
        url: ep.url,
        index: episodeIndex,
      })
    );
  };

  const onItemClick = (item: LibraryBrowseItem) => {
    if (item.kind === 'movie') {
      if (item.episodes.length === 0) {
        toast('该影片没有可播放文件', 'error');
        return;
      }
      playEpisode(item, 0);
      return;
    }
    if (item.episodes.length === 0) {
      toast('该条目没有可播放的剧集文件', 'error');
      return;
    }
    setOpenItemId(item.id);
  };

  /** 删除整条（电影文件 / 整部剧目录）前确认 */
  const askDeleteItem = (item: LibraryBrowseItem) => {
    const first = item.episodes[0];
    if (!first) {
      toast('该条目没有可删除的视频文件', 'error');
      return;
    }
    const sizeLabel = formatLibrarySize(item.size);
    const message =
      item.kind === 'movie'
        ? `将永久删除《${item.title}》的视频文件${sizeLabel ? `（约 ${sizeLabel}）` : ''}及关联的 NFO / 海报，同时清理对应的入库任务记录，并从 Jellyfin 移除。此操作不可恢复。`
        : `将永久删除《${item.title}》整个媒体库目录（共 ${item.episodes.length} 集${sizeLabel ? `，约 ${sizeLabel}` : ''}）及关联元数据，同时清理该剧的入库任务记录并取消匹配的订阅追踪（追更），并从 Jellyfin 移除。此操作不可恢复。`;
    setDeleteTarget({
      scope: 'item',
      outputPath: first.outputPath,
      title: `删除《${item.title}》？`,
      name: `《${item.title}》`,
      message,
      itemId: item.id,
    });
  };

  /** 删除单集前确认 */
  const askDeleteEpisode = (item: LibraryBrowseItem, ep: LibraryBrowseItem['episodes'][number]) => {
    const sizeLabel = formatLibrarySize(ep.size);
    setDeleteTarget({
      scope: 'episode',
      outputPath: ep.outputPath,
      title: `删除《${item.title}》第 ${ep.episode} 集？`,
      name: `《${item.title}》第 ${ep.episode} 集`,
      message: `将永久删除第 ${ep.episode} 集的文件${sizeLabel ? `（约 ${sizeLabel}）` : ''}及同名的 NFO / 字幕文件；若这是最后一集，整部剧的目录与元数据也会一并清理。此操作不可恢复。`,
      itemId: item.id,
    });
  };

  const confirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      const res = await api.libraryDeleteMedia({ scope: deleteTarget.scope, outputPath: deleteTarget.outputPath });
      const freed = res.freedBytes > 0 ? formatLibrarySize(res.freedBytes) : '';
      const extra = [
        freed ? `释放 ${freed}` : '',
        res.removedSubscriptions > 0 ? `取消订阅 ${res.removedSubscriptions} 个` : '',
        res.jellyfin && !res.jellyfin.ok ? `Jellyfin 通知失败：${res.jellyfin.error || '未知错误'}` : '',
      ]
        .filter(Boolean)
        .join('，');
      toast(`已删除${deleteTarget.name}${extra ? `（${extra}）` : ''}`, res.jellyfin && !res.jellyfin.ok ? 'info' : 'success');
      // 整条被删（或单集删掉后整剧已空）：关掉抽屉
      if (deleteTarget.itemId && (deleteTarget.scope === 'item' || res.itemRemoved)) {
        setOpenItemId((prev) => (prev === deleteTarget.itemId ? null : prev));
      }
      setDeleteTarget(null);
      await Promise.all([browseQuery.refetch(), subsQuery.refetch()]);
    } catch (err) {
      toast(err instanceof ApiError ? err.message : '删除失败', 'error');
    } finally {
      setDeleting(false);
    }
  };

  if (!verified) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <p className="text-faint text-sm">等待访问验证...</p>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col">
      <Header />
      <main className="flex-1 max-w-6xl w-full mx-auto px-4 py-6 space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold text-content">媒体库</h1>
            <p className="text-xs text-faint mt-1">
              已入库与手动整理的影片、剧集、综艺；点开即可直接播放，不需要联网找源。
              {browseQuery.dataUpdatedAt > 0 && (
                <span className="ml-2 text-faint/80">
                  共 {items.length} 项 · {counts.movie} 部电影 · {counts.tv} 部剧集
                  {counts.variety > 0 && ` · ${counts.variety} 部综艺`}
                  {counts.subscribed > 0 && ` · ${counts.subscribed} 部订阅中`}
                </span>
              )}
            </p>
          </div>
          <button
            className="btn-ghost btn-sm"
            onClick={() => {
              void browseQuery.refetch();
              void subsQuery.refetch();
            }}
            disabled={browseQuery.isFetching}
            title="重新扫描媒体库目录"
          >
            <Icon name="refresh" className={cn('w-4 h-4', browseQuery.isFetching && 'animate-spin')} />
            刷新
          </button>
        </div>

        {/* 筛选：类型 + 订阅 + 关键词 + 排序 */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 rounded-lg bg-surface-raised p-1" role="tablist" aria-label="按类型筛选">
            {(
              [
                ['all', '全部'],
                ['movie', LIBRARY_KIND_LABEL.movie],
                ['tv', LIBRARY_KIND_LABEL.tv],
                ['variety', LIBRARY_KIND_LABEL.variety],
                ['subscribed', '订阅'],
              ] as Array<[LibraryBrowseFilterKind, string]>
            ).map(([value, label]) => (
              <button
                key={value}
                role="tab"
                aria-selected={kind === value}
                className={cn(
                  'px-3 py-1.5 rounded-md text-sm transition-colors',
                  kind === value ? 'bg-surface text-content shadow-sm' : 'text-muted hover:text-content'
                )}
                onClick={() => setKind(value)}
              >
                {label}
                <span className="ml-1 text-[11px] text-faint">{counts[value]}</span>
              </button>
            ))}
          </div>
          <div className="relative flex-1 min-w-[180px] max-w-sm">
            <Icon name="search" className="w-4 h-4 text-faint absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              className="input w-full h-9 pl-8"
              placeholder="搜索片名 / 演员 / 类型..."
              aria-label="搜索媒体库"
              value={query}
              maxLength={100}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <div className="ml-auto flex items-center gap-1.5">
            <span className="text-xs text-faint">排序</span>
            <select
              className="input h-9 text-sm"
              aria-label="排序方式"
              value={sort}
              onChange={(e) => setSort(e.target.value as LibraryBrowseSort)}
            >
              <option value="updated">最近更新</option>
              <option value="title">按名称</option>
            </select>
          </div>
        </div>

        {/* 未启用媒体库 */}
        {!statusQuery.isLoading && !libraryEnabled ? (
          <EmptyState
            icon="archive"
            title="服务器未启用媒体库入库"
            description="需要在服务端配置 LIBRARY_ROOT 指向媒体库目录后，才能使用入库与媒体库浏览。"
          />
        ) : browseQuery.isLoading ? (
          <LoadingState label="正在读取媒体库..." />
        ) : browseQuery.isError ? (
          <ErrorState
            message={
              browseQuery.error instanceof Error ? browseQuery.error.message : '读取媒体库失败，请稍后重试'
            }
            onRetry={() => {
              void browseQuery.refetch();
            }}
          />
        ) : items.length === 0 ? (
          <EmptyState
            icon="archive"
            title="媒体库还是空的"
            description="可以先去搜索页把想看的影片「入库」，或把已有的 mp4 放进媒体库的 movies / tv / variety 目录。"
            action={
              <button className="btn-primary btn-sm" onClick={() => router.push('/')}>
                去搜索影片
              </button>
            }
          />
        ) : visible.length === 0 ? (
          kind === 'subscribed' && subsQuery.isLoading ? (
            // 订阅列表还在加载：先不展示「没有订阅」空态，避免一闪而过的误判
            <LoadingState label="正在读取订阅..." />
          ) : kind === 'subscribed' ? (
            <EmptyState
              icon="clock"
              title="没有订阅中的剧集"
              description="订阅一部剧后，它的已入库剧集会自动出现在这里。可以先去搜索页打开详情，点「订阅」或在「入库」弹窗里勾选订阅追更。"
              variant="boxed"
              action={
                <button className="btn-primary btn-sm" onClick={() => router.push('/')}>
                  去搜索影片
                </button>
              }
            />
          ) : (
            <EmptyState icon="search" title="没有匹配的媒体库条目" description="换个关键词或切换类型试试。" variant="boxed" />
          )
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3 sm:gap-4">
            {visible.map((item) => (
              <LibraryCard
                key={item.id}
                item={item}
                posterFailed={failedPoster.has(item.id)}
                onPosterFail={() => setFailedPoster((prev) => new Set(prev).add(item.id))}
                onClick={() => onItemClick(item)}
                onDelete={() => askDeleteItem(item)}
                onDouban={() => setDoubanItemId(item.id)}
                subscribed={subscribedIds.has(item.id)}
                imageProxyMode={imageProxyMode}
                customImageProxy={customImageProxy}
              />
            ))}
          </div>
        )}
      </main>

      <Drawer
        open={Boolean(openItem)}
        onClose={() => setOpenItemId(null)}
        title={openItem ? `${openItem.title}${openItem.year ? ` (${openItem.year})` : ''}` : ''}
        width="max-w-xl"
        mobileFull
      >
        {openItem && (
          <div className="space-y-4">
            <LibraryDetailHead
              item={openItem}
              posterFailed={failedPoster.has(openItem.id)}
              onPosterFail={() => setFailedPoster((prev) => new Set(prev).add(openItem.id))}
              imageProxyMode={imageProxyMode}
              customImageProxy={customImageProxy}
            />
            <div>
              <div className="flex items-center justify-between gap-2 mb-2">
                <h3 className="text-sm font-semibold text-content">
                  选集（共 {openItem.episodes.length} 集）
                </h3>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => setDoubanItemId(openItem.id)}
                    title="搜索并关联豆瓣词条（封面 / 简介等随关联更新）"
                  >
                    <Icon name="link" className="w-3.5 h-3.5" />
                    {openItem.douban?.rating ? `豆瓣 ${openItem.douban.rating}` : '豆瓣关联'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost text-danger hover:bg-danger/10"
                    onClick={() => askDeleteItem(openItem)}
                    title="删除整部（含目录内全部剧集与元数据）"
                  >
                    <Icon name="trash" className="w-3.5 h-3.5" />
                    删除整部
                  </button>
                </div>
              </div>
              <div className="max-h-[45vh] overflow-y-auto scrollbar-thin pr-1 space-y-3">
                {openSeasonGroups.map((group) => (
                  <div key={group.key}>
                    {showSeasonTitles && (
                      <div className="flex items-center justify-between gap-2 mb-1.5">
                        <h4 className="text-xs font-semibold text-muted truncate" title={group.title}>
                          {group.title}
                        </h4>
                        <span className="text-[11px] text-faint shrink-0">{group.episodes.length} 集</span>
                      </div>
                    )}
                    <div className="grid grid-cols-5 sm:grid-cols-8 gap-2">
                      {group.episodes.map(({ ep, index: i }) => (
                        <div key={`${ep.season}-${ep.episode}`} className="relative group/ep">
                          <button
                            type="button"
                            className="btn btn-sm !px-1 btn-ghost w-full"
                            title={
                              ep.title
                                ? `${showSeasonTitles && group.title ? `${group.title} · ` : ''}第 ${ep.episode} 集 · ${ep.title}${ep.durationSeconds ? ` · ${formatEpisodeDuration(ep.durationSeconds)}` : ''}`
                                : `${showSeasonTitles && group.title ? `${group.title} · ` : ''}第 ${ep.episode} 集`
                            }
                            onClick={() => playEpisode(openItem, i)}
                          >
                            {ep.episode}
                          </button>
                          <button
                            type="button"
                            className="absolute -right-1 -top-1 z-10 rounded-full bg-danger p-0.5 text-white shadow transition-opacity opacity-100 sm:opacity-0 sm:group-hover/ep:opacity-100 focus-visible:opacity-100"
                            onClick={() => askDeleteEpisode(openItem, ep)}
                            title={`删除第 ${ep.episode} 集`}
                            aria-label={`删除第 ${ep.episode} 集`}
                          >
                            <Icon name="close" className="w-2.5 h-2.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
              <p className="text-[11px] text-faint mt-2">
                鼠标悬停集号可单独删除该集（触屏下直接显示删除按钮）。
              </p>
            </div>
          </div>
        )}
      </Drawer>

      {doubanItem && (
        <LibraryDoubanDialog
          item={doubanItem}
          onClose={() => setDoubanItemId(null)}
          onChanged={(msg) => {
            toast(msg, 'success');
            void browseQuery.refetch();
          }}
        />
      )}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={deleteTarget?.title ?? ''}
        message={deleteTarget?.message}
        confirmLabel={deleting ? '删除中…' : '删除'}
        danger
        onConfirm={() => {
          if (!deleting) void confirmDelete();
        }}
        onCancel={() => {
          if (!deleting) setDeleteTarget(null);
        }}
      />
      <SiteFooter />
    </div>
  );
}

function LibraryCard({
  item,
  posterFailed,
  onPosterFail,
  onClick,
  onDelete,
  onDouban,
  subscribed,
  imageProxyMode,
  customImageProxy,
}: {
  item: LibraryBrowseItem;
  posterFailed: boolean;
  onPosterFail: () => void;
  onClick: () => void;
  onDelete: () => void;
  /** 打开豆瓣关联弹窗 */
  onDouban: () => void;
  /** 该条目是否命中订阅追更（卡片角标「订阅中」） */
  subscribed: boolean;
  imageProxyMode: 'direct' | 'proxy' | 'custom';
  customImageProxy: string;
}) {
  const sizeLabel = formatLibrarySize(item.size);
  const episodeSummary =
    item.kind === 'movie'
      ? item.year
      : `全 ${item.episodes.length} 集${item.episodes.length > 0 ? ` · ${describeEpisodeNumbers(item.episodes.map((e) => e.episode))}` : ''}`;
  return (
    <div className="group relative rounded-lg overflow-hidden bg-surface-raised border border-line hover:border-accent/60 transition-colors">
      <button
        type="button"
        onClick={onClick}
        className="block w-full text-left"
        title={item.title}
      >
        <div className="relative aspect-[2/3] bg-chip overflow-hidden">
          {item.posterUrl && !posterFailed ? (
            isLibraryLocalPosterUrl(item.posterUrl) ? (
              // 本地媒体库封面走鉴权路由，不能被图片代理包一层
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={item.posterUrl}
                alt={item.title}
                loading="lazy"
                className="w-full h-full object-cover group-hover:scale-[1.03] transition-transform"
                onError={onPosterFail}
              />
            ) : (
              <SmartImage
                url={item.posterUrl}
                mode={imageProxyMode}
                customProxy={customImageProxy}
                alt={item.title}
                className="w-full h-full object-cover group-hover:scale-[1.03] transition-transform"
                onExhausted={onPosterFail}
              />
            )
          ) : (
            <PosterPlaceholder item={item} />
          )}
          <span className="absolute left-1.5 top-1.5 rounded bg-black/65 px-1.5 py-0.5 text-[10px] text-white">
            {LIBRARY_KIND_LABEL[item.kind]}
          </span>
          {item.kind !== 'movie' && (
            <span className="absolute left-1.5 top-8 rounded bg-black/65 px-1.5 py-0.5 text-[10px] text-white">
              {item.episodes.length} 集
            </span>
          )}
          {subscribed && (
            <span
              className="absolute left-1.5 top-[60px] rounded bg-accent/85 px-1.5 py-0.5 text-[10px] text-white"
              title="已订阅追更"
            >
              订阅中
            </span>
          )}
        </div>
        <div className="p-2 space-y-0.5">
          <p className="text-sm text-content font-medium truncate">{item.title}</p>
          <p className="text-[11px] text-faint truncate">{episodeSummary}</p>
          {sizeLabel && <p className="text-[11px] text-faint truncate">{sizeLabel}</p>}
        </div>
      </button>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onDelete();
        }}
        className="absolute right-1.5 top-1.5 z-10 rounded-md bg-black/65 p-1 text-white hover:bg-danger transition-colors"
        title={item.kind === 'movie' ? `删除《${item.title}》` : `删除整部《${item.title}》`}
        aria-label={item.kind === 'movie' ? `删除《${item.title}》` : `删除整部《${item.title}》`}
      >
        <Icon name="trash" className="w-3.5 h-3.5" />
      </button>
      {/* 豆瓣关联入口 / 评分徽标：已关联显示「豆瓣 9.1」，未关联显示「豆瓣」 */}
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onDouban();
        }}
        className={cn(
          'absolute right-1.5 top-9 z-10 rounded-md px-1.5 py-0.5 text-[10px] text-white transition-colors',
          item.douban?.rating ? 'bg-accent/90 hover:bg-accent' : 'bg-black/65 hover:bg-black/85'
        )}
        title="搜索并关联豆瓣词条"
        aria-label={`${item.douban?.rating ? `豆瓣 ${item.douban.rating}` : '豆瓣关联'}：${item.title}`}
      >
        {item.douban?.rating ? `豆瓣 ${item.douban.rating}` : '豆瓣'}
      </button>
    </div>
  );
}

function PosterPlaceholder({ item }: { item: LibraryBrowseItem }) {
  return (
    <div className="w-full h-full flex flex-col items-center justify-center gap-2 px-2 text-center">
      <Icon name={item.kind === 'movie' ? 'film' : 'archive'} className="w-8 h-8 text-faint" />
      <span className="text-[11px] text-faint line-clamp-2">{item.title}</span>
    </div>
  );
}

function LibraryDetailHead({
  item,
  posterFailed,
  onPosterFail,
  imageProxyMode,
  customImageProxy,
}: {
  item: LibraryBrowseItem;
  posterFailed: boolean;
  onPosterFail: () => void;
  imageProxyMode: 'direct' | 'proxy' | 'custom';
  customImageProxy: string;
}) {
  const sizeLabel = formatLibrarySize(item.size);
  return (
    <div className="flex gap-3">
      <div className="w-20 sm:w-24 aspect-[2/3] rounded-lg overflow-hidden bg-chip shrink-0">
        {item.posterUrl && !posterFailed ? (
          isLibraryLocalPosterUrl(item.posterUrl) ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={item.posterUrl}
              alt={item.title}
              className="w-full h-full object-cover"
              onError={onPosterFail}
            />
          ) : (
            <SmartImage
              url={item.posterUrl}
              mode={imageProxyMode}
              customProxy={customImageProxy}
              alt={item.title}
              className="w-full h-full object-cover"
              onExhausted={onPosterFail}
            />
          )
        ) : (
          <PosterPlaceholder item={item} />
        )}
      </div>
      <div className="min-w-0 flex-1 space-y-1 text-xs text-muted">
        <p className="text-sm text-content font-medium">{item.title}</p>
        <p className="text-faint">
          {LIBRARY_KIND_LABEL[item.kind]}
          {item.year ? ` · ${item.year}` : ''}
          {item.area ? ` · ${item.area}` : ''}
          {sizeLabel ? ` · ${sizeLabel}` : ''}
        </p>
        {item.genres.length > 0 && <p>类型：{item.genres.join(' / ')}</p>}
        {item.director && <p>导演：{item.director}</p>}
        {item.actors.length > 0 && <p className="line-clamp-2">演员：{item.actors.join(' / ')}</p>}
        {item.folder && <p className="text-faint truncate" title={item.folder}>目录：{item.folder}</p>}
        {item.desc && <p className="text-muted leading-relaxed line-clamp-4 pt-1">{item.desc}</p>}
      </div>
    </div>
  );
}
