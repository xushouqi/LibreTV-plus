'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/client-api';
import { useAppStore } from '@/lib/store';
import { cn } from '@/lib/utils';
import type { DoubanItem } from '@/lib/types';
import {
  normalizeDoubanCategories,
  tagsOfType,
  type DoubanCategory,
  type DoubanCategoryType,
} from '@/lib/douban-categories';
import { mergeRecommendationPages, nextRecommendationOffset, RECOMMEND_PAGE_SIZE } from '@/lib/recommendation-pages';
import {
  doubanSelectionParams,
  homeUrlWithParams,
  hotListParams,
  resolveDoubanSelection,
  resolveHotListId,
  resolveWeekday,
  weekdayParams,
} from '@/lib/recommend-selection';
import { DoubanCard } from './video-card';

const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

/** 推荐区可能写入首页地址的查询参数，切换时统一清理，互不残留 */
const RECOMMEND_QUERY_KEYS = ['type', 'tag', 'cat', 'weekday', 'list'] as const;

/**
 * 推荐区选中状态 → 首页 URL（router.replace，不新增历史记录，也不触发滚动）。
 *
 * 从推荐卡片点进搜索结果（/?s=…）后推荐区会卸载，浏览器返回时若只靠组件内部
 * state 会退回默认的「电影 / 热门」。选中状态写进地址后，返回 / 刷新都会带着
 * 同样的查询参数回来，组件挂载时从地址还原即可。
 */
function useRecommendQuerySync(next: Record<string, string>, enabled = true) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const nextKey = RECOMMEND_QUERY_KEYS.map((k) => `${k}=${next[k] ?? ''}`).join('&');
  const currentKey = RECOMMEND_QUERY_KEYS.map((k) => `${k}=${searchParams.get(k) ?? ''}`).join('&');
  // next 每次渲染都是新对象：放进 ref，effect 只依赖序列化后的键，避免无效重复执行
  const nextRef = useRef(next);
  nextRef.current = next;
  useEffect(() => {
    if (!enabled) return;
    // 地址已经与目标一致就不再跳转，避免挂载后多余的 router.replace
    if (currentKey === nextKey) return;
    const merged: Record<string, string> = {};
    // 保留地址里与推荐区无关的参数，只覆盖推荐区自己的几个
    searchParams.forEach((value, key) => {
      if (!(RECOMMEND_QUERY_KEYS as readonly string[]).includes(key)) merged[key] = value;
    });
    for (const key of RECOMMEND_QUERY_KEYS) {
      const value = nextRef.current[key];
      if (value) merged[key] = value;
    }
    router.replace(homeUrlWithParams(merged), { scroll: false });
  }, [router, searchParams, currentKey, nextKey, enabled]);
}

/** 首页推荐区：数据源由设置决定（豆瓣热门 / Bangumi 新番放送 / 影视热榜），二选一展示 */
export function RecommendSection({ onPick }: { onPick: (title: string) => void }) {
  const doubanEnabled = useAppStore((s) => s.doubanEnabled);
  const recommendSource = useAppStore((s) => s.recommendSource);

  if (!doubanEnabled) return null;
  if (recommendSource === 'bangumi') return <BangumiView onPick={onPick} />;
  if (recommendSource === 'hot-list') return <HotListView onPick={onPick} />;
  return <DoubanView onPick={onPick} />;
}

/**
 * 豆瓣推荐：电影 / 剧集 / 综艺 三个一级栏目 + 二级标签筛选；
 * 设置里配置了自定义栏目时改为按栏目切换。
 * 首批 50 条，滚动接近列表末尾时获取下一批真实数据；分类之间隔离缓存。
 * 空页/完全重复页停止；下一页失败时保留现有卡片，用户可以重试。
 *
 * 选中的栏目/标签由首页 URL 驱动（type/tag/cat），浏览器返回或刷新后仍保持原样。
 */
function DoubanView({ onPick }: { onPick: (title: string) => void }) {
  const rawCategories = useAppStore((s) => s.doubanCategories);
  // 编辑中的空名称/空标签条目不会进入首页；填完即自动生效
  const categories = useMemo(() => normalizeDoubanCategories(rawCategories), [rawCategories]);
  const custom = categories.length > 0;
  const searchParams = useSearchParams();
  const [initialSelection] = useState(() =>
    resolveDoubanSelection(
      {
        type: searchParams.get('type'),
        tag: searchParams.get('tag'),
        cat: searchParams.get('cat'),
      },
      categories
    )
  );
  const [activeId, setActiveId] = useState<string | null>(initialSelection.activeId);
  const [type, setType] = useState(initialSelection.type);
  const [tag, setTag] = useState(initialSelection.tag);
  const loadMoreRef = useRef<HTMLDivElement>(null);

  // 设置里增删/重排栏目后，保证当前选中项仍然有效：
  // 优先按 URL 的 cat 恢复（store 持久化在挂载后才恢复，此时 categories 才出现），
  // URL 里没有或已失效则回到第一个栏目
  useEffect(() => {
    if (!custom) {
      if (activeId !== null) setActiveId(null);
      return;
    }
    if (!categories.some((c) => c.id === activeId)) {
      const next = resolveDoubanSelection({ cat: searchParams.get('cat') }, categories);
      setActiveId(next.activeId);
      setType(next.type);
      setTag(next.tag);
    }
  }, [custom, categories, activeId, searchParams]);

  // 选中状态 → URL：切栏目/标签后更新地址，浏览器返回/刷新可恢复。
  // 自定义栏目由 zustand 持久化恢复（挂载后才完成），在这之前 categories 为空：
  // 若地址里带着自定义栏目的 cat 参数，先不要写回，否则会把 cat 抹掉导致返回后回不到原栏目。
  const urlParams = doubanSelectionParams({ type, tag, activeId }, custom);
  // 自定义模式下选中第一个栏目即默认状态，不写入参数保持地址干净
  if (custom && activeId === categories[0]?.id) delete urlParams.cat;
  useRecommendQuerySync(urlParams, custom || !searchParams.get('cat'));

  const query = useInfiniteQuery({
    queryKey: ['douban-scroll', type, tag, RECOMMEND_PAGE_SIZE],
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => api.douban(type, tag, pageParam, RECOMMEND_PAGE_SIZE, signal),
    getNextPageParam: (last, pages, offset) => nextRecommendationOffset(last, pages, offset),
    retry: false,
  });

  const tags = tagsOfType(type);
  const items = useMemo(() => mergeRecommendationPages(query.data?.pages ?? []), [query.data]);
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = query;

  useEffect(() => {
    const target = loadMoreRef.current;
    if (!target || !hasNextPage || isFetching || isFetchNextPageError || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void fetchNextPage({ cancelRefetch: false });
    }, { rootMargin: '600px 0px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, [hasNextPage, isFetching, isFetchNextPageError, fetchNextPage, type, tag]);

  const switchType = (t: DoubanCategoryType) => {
    if (t === type) return;
    setType(t);
    // 综艺没有二级标签，tag 用「热门」；服务端会忽略并固定走综艺周榜
    setTag('热门');
  };

  const selectCategory = (c: DoubanCategory) => {
    if (c.id === activeId) return;
    setActiveId(c.id);
    setType(c.type);
    setTag(c.tag);
  };

  return (
    <section aria-label="影视推荐">
      {!custom && (
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <div className="flex bg-chip rounded-lg p-0.5">
              <TypeButton active={type === 'movie'} onClick={() => switchType('movie')}>
                电影
              </TypeButton>
              <TypeButton active={type === 'tv'} onClick={() => switchType('tv')}>
                剧集
              </TypeButton>
              <TypeButton active={type === 'show'} onClick={() => switchType('show')}>
                综艺
              </TypeButton>
            </div>
          </div>
        </div>
      )}

      {custom ? (
        <div className="flex flex-wrap gap-1.5 mb-4">
          {categories.map((c) => (
            <button
              key={c.id}
              className={cn(
                'px-2.5 py-1 rounded-full text-xs transition-colors',
                c.id === activeId ? 'bg-accent text-on-accent' : 'bg-chip text-muted hover:text-content hover:bg-hover'
              )}
              onClick={() => selectCategory(c)}
            >
              {c.name}
            </button>
          ))}
        </div>
      ) : tags.length > 0 ? (
        <div className="flex flex-wrap gap-1.5 mb-4">
          {tags.map((t) => (
            <button
              key={t}
              className={cn(
                'px-2.5 py-1 rounded-full text-xs transition-colors',
                t === tag ? 'bg-accent text-on-accent' : 'bg-chip text-muted hover:text-content hover:bg-hover'
              )}
              onClick={() => setTag(t)}
            >
              {t}
            </button>
          ))}
        </div>
      ) : null}

      {query.isError && items.length === 0 ? (
        <div className="text-center text-sm text-faint py-8">
          <p>推荐内容加载失败</p>
          <button className="btn-ghost btn-sm mt-2" onClick={() => void query.refetch()}>重试</button>
        </div>
      ) : query.isLoading ? (
        <GridSkeleton />
      ) : items.length === 0 ? (
        <p className="text-center text-sm text-faint py-8">该分类暂无推荐内容</p>
      ) : (
        <div data-recommendation-grid className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 gap-2.5">
          {items.map((item) => (
            <DoubanCard key={item.id} item={item} onClick={() => onPick(item.title)} />
          ))}
        </div>
      )}
      {items.length > 0 && (
        <div ref={loadMoreRef} data-recommendation-more className="text-center text-sm text-muted py-6">
          {query.isFetchingNextPage ? (
            <p role="status">正在加载更多推荐...</p>
          ) : query.isFetchNextPageError ? (
            <div role="status">
              <p>加载更多失败，已加载内容仍可浏览</p>
              <button className="btn-ghost btn-sm mt-2" onClick={() => void query.fetchNextPage({ cancelRefetch: false })}>重试加载更多</button>
            </div>
          ) : query.hasNextPage ? (
            <button className="btn-ghost btn-sm" onClick={() => void query.fetchNextPage({ cancelRefetch: false })}>加载更多</button>
          ) : (
            <p role="status">已显示全部 {items.length} 部推荐</p>
          )}
        </div>
      )}
    </section>
  );
}

/** Bangumi 每日放送：星期筛选（同步到 URL 的 weekday 参数），一次拉全量无分页 */
function BangumiView({ onPick }: { onPick: (title: string) => void }) {
  const searchParams = useSearchParams();
  const [weekday, setWeekday] = useState<number | 'all'>(() => resolveWeekday(searchParams.get('weekday')));
  useRecommendQuerySync(weekdayParams(weekday));

  const query = useQuery({
    queryKey: ['bangumi-calendar'],
    queryFn: ({ signal }) => api.bangumiCalendar(signal),
  });

  let items: DoubanItem[] = [];
  if (query.data) {
    items = weekday === 'all'
      ? query.data.days.flatMap((d) => d.items)
      : (query.data.days.find((d) => d.weekday === weekday)?.items ?? []);
  }

  return (
    <section aria-label="新番放送推荐">
      <div className="flex flex-wrap gap-1.5 mb-4">
        <ChipButton active={weekday === 'all'} onClick={() => setWeekday('all')}>
          全部
        </ChipButton>
        {WEEKDAYS.map((name, i) => (
          <ChipButton key={name} active={weekday === i + 1} onClick={() => setWeekday(i + 1)}>
            {name}
          </ChipButton>
        ))}
      </div>

      {query.isError ? (
        <p className="text-center text-sm text-faint py-8">推荐内容加载失败，可稍后重试或在设置中关闭</p>
      ) : query.isLoading ? (
        <GridSkeleton />
      ) : (
        <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 gap-2.5">
          {items.map((item) => (
            <DoubanCard key={item.id} item={item} onClick={() => onPick(item.title)} />
          ))}
        </div>
      )}
    </section>
  );
}

const HOT_LISTS = [
  { id: 'douban_movie_weekly', label: '电影周榜' },
  { id: 'douban_tv_chinese', label: '国产剧周榜' },
  { id: 'douban_tv_global', label: '海外剧周榜' },
  { id: 'douban_show_chinese', label: '国内综艺' },
  { id: 'douban_show_global', label: '海外综艺' },
  { id: 'baidu_teleplay', label: '百度热播剧' },
];

/** 影视热榜（60s API）：豆瓣五个周榜 + 百度热播剧，chips 切换（同步到 URL 的 list 参数） */
function HotListView({ onPick }: { onPick: (title: string) => void }) {
  const searchParams = useSearchParams();
  const listIds = useMemo(() => HOT_LISTS.map((l) => l.id), []);
  const [listId, setListId] = useState(() => resolveHotListId(searchParams.get('list'), listIds));
  useRecommendQuerySync(hotListParams(listId, listIds));

  const query = useQuery({
    queryKey: ['hot-list', listId],
    queryFn: ({ signal }) => api.hotList(listId, signal),
  });

  const items = query.data?.items ?? [];

  return (
    <section aria-label="影视榜单推荐">
      <div className="flex flex-wrap gap-1.5 mb-4">
        {HOT_LISTS.map((l) => (
          <ChipButton key={l.id} active={listId === l.id} onClick={() => setListId(l.id)}>
            {l.label}
          </ChipButton>
        ))}
      </div>

      {query.isError ? (
        <p className="text-center text-sm text-faint py-8">推荐内容加载失败，可稍后重试或在设置中关闭</p>
      ) : query.isLoading ? (
        <GridSkeleton />
      ) : (
        <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 gap-2.5">
          {items.map((item) => (
            <DoubanCard key={item.id} item={item} onClick={() => onPick(item.title)} />
          ))}
        </div>
      )}
    </section>
  );
}

function GridSkeleton() {
  return (
    <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 gap-2.5">
      {Array.from({ length: 16 }).map((_, i) => (
        <div key={i}>
          <div className="aspect-[2/3] rounded-lg bg-chip animate-pulse" />
          <div className="h-3 mt-2 rounded bg-chip animate-pulse" />
        </div>
      ))}
    </div>
  );
}

function ChipButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      className={cn(
        'px-2.5 py-1 rounded-full text-xs transition-colors',
        active ? 'bg-accent text-on-accent' : 'bg-chip text-muted hover:text-content hover:bg-hover'
      )}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function TypeButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      className={cn('px-3.5 py-1.5 rounded-md text-sm transition-colors', active ? 'bg-accent text-on-accent' : 'text-muted hover:text-content')}
      onClick={onClick}
      aria-pressed={active}
    >
      {children}
    </button>
  );
}
