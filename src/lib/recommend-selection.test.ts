import { describe, expect, it } from 'vitest';
import type { DoubanCategory } from './douban-categories';
import {
  doubanSelectionParams,
  homeUrlWithParams,
  hotListParams,
  resolveDoubanSelection,
  resolveHotListId,
  resolveWeekday,
  weekdayParams,
} from './recommend-selection';

const customCategories: DoubanCategory[] = [
  { id: 'movie:热门', name: '电影推荐', type: 'movie', tag: '热门' },
  { id: 'tv:美剧', name: '美剧', type: 'tv', tag: '美剧' },
  { id: 'show:热门', name: '综艺', type: 'show', tag: '热门' },
];

describe('resolveDoubanSelection', () => {
  it('无参数时回到默认的电影 / 热门', () => {
    expect(resolveDoubanSelection({}, [])).toEqual({ type: 'movie', tag: '热门', activeId: null });
    expect(resolveDoubanSelection({ type: null, tag: null, cat: null }, [])).toEqual({
      type: 'movie',
      tag: '热门',
      activeId: null,
    });
  });

  it('剧集与合法二级标签原样还原（浏览器返回的核心场景）', () => {
    expect(resolveDoubanSelection({ type: 'tv', tag: '美剧' }, [])).toEqual({
      type: 'tv',
      tag: '美剧',
      activeId: null,
    });
    expect(resolveDoubanSelection({ type: 'show' }, [])).toEqual({
      type: 'show',
      tag: '热门',
      activeId: null,
    });
  });

  it('非法 type 回退 movie，与当前分类不匹配的 tag 回退热门', () => {
    expect(resolveDoubanSelection({ type: 'anime', tag: '美剧' }, [])).toEqual({
      type: 'movie',
      tag: '热门',
      activeId: null,
    });
    expect(resolveDoubanSelection({ type: 'tv', tag: '科幻' }, [])).toEqual({
      type: 'tv',
      tag: '热门',
      activeId: null,
    });
    expect(resolveDoubanSelection({ type: 'show', tag: '美剧' }, [])).toEqual({
      type: 'show',
      tag: '热门',
      activeId: null,
    });
  });

  it('自定义栏目：cat 命中时取对应栏目，缺失或失效时回到第一个栏目', () => {
    expect(resolveDoubanSelection({ cat: 'tv:美剧' }, customCategories)).toEqual({
      type: 'tv',
      tag: '美剧',
      activeId: 'tv:美剧',
    });
    expect(resolveDoubanSelection({}, customCategories)).toEqual({
      type: 'movie',
      tag: '热门',
      activeId: 'movie:热门',
    });
    expect(resolveDoubanSelection({ cat: '不存在' }, customCategories)).toEqual({
      type: 'movie',
      tag: '热门',
      activeId: 'movie:热门',
    });
  });

  it('自定义模式下忽略内置 type/tag 参数', () => {
    expect(resolveDoubanSelection({ type: 'tv', tag: '美剧' }, customCategories)).toEqual({
      type: 'movie',
      tag: '热门',
      activeId: 'movie:热门',
    });
  });
});

describe('doubanSelectionParams', () => {
  it('默认选中不写入参数，非默认才写', () => {
    expect(doubanSelectionParams({ type: 'movie', tag: '热门', activeId: null }, false)).toEqual({});
    expect(doubanSelectionParams({ type: 'tv', tag: '热门', activeId: null }, false)).toEqual({
      type: 'tv',
    });
    expect(doubanSelectionParams({ type: 'tv', tag: '韩剧', activeId: null }, false)).toEqual({
      type: 'tv',
      tag: '韩剧',
    });
  });

  it('自定义栏目只写 cat', () => {
    expect(doubanSelectionParams({ type: 'tv', tag: '美剧', activeId: 'tv:美剧' }, true)).toEqual({
      cat: 'tv:美剧',
    });
    expect(doubanSelectionParams({ type: 'movie', tag: '热门', activeId: null }, true)).toEqual({});
  });

  it('与 homeUrlWithParams 组合后可无损往返', () => {
    const selection = { type: 'tv' as const, tag: '韩剧', activeId: null };
    const url = homeUrlWithParams(doubanSelectionParams(selection, false));
    expect(url).toBe('/?type=tv&tag=%E9%9F%A9%E5%89%A7');
    const sp = new URLSearchParams(url.split('?')[1] || '');
    expect(
      resolveDoubanSelection({ type: sp.get('type'), tag: sp.get('tag'), cat: sp.get('cat') }, [])
    ).toEqual(selection);
  });
});

describe('Bangumi 星期筛选', () => {
  it('解析 1-7 与 all，其余回落 all', () => {
    expect(resolveWeekday('1')).toBe(1);
    expect(resolveWeekday('7')).toBe(7);
    expect(resolveWeekday('all')).toBe('all');
    expect(resolveWeekday(null)).toBe('all');
    expect(resolveWeekday('0')).toBe('all');
    expect(resolveWeekday('8')).toBe('all');
    expect(resolveWeekday('abc')).toBe('all');
  });

  it('全部（all）不写参数', () => {
    expect(weekdayParams('all')).toEqual({});
    expect(weekdayParams(3)).toEqual({ weekday: '3' });
  });
});

describe('热榜 chip', () => {
  const ids = ['douban_movie_weekly', 'douban_tv_chinese', 'baidu_teleplay'];

  it('已知 id 原样返回，未知或缺失回到第一个', () => {
    expect(resolveHotListId('baidu_teleplay', ids)).toBe('baidu_teleplay');
    expect(resolveHotListId('unknown', ids)).toBe(ids[0]);
    expect(resolveHotListId(null, ids)).toBe(ids[0]);
  });

  it('第一个榜单（默认）不写参数', () => {
    expect(hotListParams(ids[0], ids)).toEqual({});
    expect(hotListParams('baidu_teleplay', ids)).toEqual({ list: 'baidu_teleplay' });
  });
});
