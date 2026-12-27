import { describe, expect, it } from 'vitest';
import type { LibraryTask } from './library-types';
import { groupLibraryTasks, libraryGroupSummary, libraryTaskGroupKey } from './library-groups';

function task(patch: Partial<LibraryTask>): LibraryTask {
  return {
    id: patch.id ?? `t-${Math.random().toString(36).slice(2, 8)}`,
    kind: 'tv',
    title: '两京十五日',
    season: 1,
    episode: 1,
    url: 'https://x/a.m3u8',
    meta: {},
    status: 'waiting',
    progress: 0,
    segmentsDone: 0,
    segmentsTotal: 0,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  } as LibraryTask;
}

describe('libraryTaskGroupKey', () => {
  it('同名剧同季归同一组（片名大小写/首尾空白归一）', () => {
    const a = task({ title: '安娜', season: 1, episode: 1 });
    const b = task({ title: ' 安娜 ', season: 1, episode: 2 });
    expect(libraryTaskGroupKey(a)).toBe(libraryTaskGroupKey(b));
  });

  it('不同季、不同年份、不同片名分组不同', () => {
    const s1 = libraryTaskGroupKey(task({ title: '安娜', season: 1, episode: 1 }));
    const s2 = libraryTaskGroupKey(task({ title: '安娜', season: 2, episode: 1 }));
    const y = libraryTaskGroupKey(task({ title: '安娜', year: '2024', season: 1, episode: 1 }));
    const other = libraryTaskGroupKey(task({ title: '安娜2', season: 1, episode: 1 }));
    expect(s1).not.toBe(s2);
    expect(s1).not.toBe(y);
    expect(s1).not.toBe(other);
  });

  it('电影不进分组（键带 id 唯一）', () => {
    const a = task({ kind: 'movie', title: '某电影', id: 'm1' });
    const b = task({ kind: 'movie', title: '某电影', id: 'm2' });
    expect(libraryTaskGroupKey(a)).not.toBe(libraryTaskGroupKey(b));
  });
});

describe('groupLibraryTasks', () => {
  it('剧集按剧聚合、组内按集号升序；电影平铺且保持原顺序', () => {
    const tasks = [
      task({ id: 'a1', title: '两京十五日', episode: 3, status: 'waiting', progress: 0 }),
      task({ id: 'a2', title: '两京十五日', episode: 1, status: 'completed', progress: 100 }),
      task({ id: 'm1', kind: 'movie', title: '某电影' }),
      task({ id: 'a3', title: '两京十五日', episode: 2, status: 'failed', progress: 30 }),
      task({ id: 'v1', kind: 'variety', title: '某综艺', episode: 1, status: 'downloading', progress: 40 }),
      task({ id: 'm2', kind: 'movie', title: '另一电影' }),
    ];
    const { groups, movies } = groupLibraryTasks(tasks);
    expect(groups.map((g) => g.title)).toEqual(['两京十五日', '某综艺']);
    // 组内集号 1,2,3（入参是乱序的）
    expect(groups[0].tasks.map((t) => t.episode)).toEqual([1, 2, 3]);
    // 统计：3 集 1 完成 1 失败 1 排队
    expect(groups[0].total).toBe(3);
    expect(groups[0].completed).toBe(1);
    expect(groups[0].failed).toBe(1);
    expect(groups[0].active).toBe(1);
    expect(groups[0].waiting).toBe(1);
    // 汇总进度：(100 + 30 + 0)/3 = 43.33 → 43
    expect(groups[0].progress).toBe(43);
    // 电影平铺，不混入分组
    expect(movies.map((t) => t.id)).toEqual(['m1', 'm2']);
  });

  it('组按最近活跃时间倒序', () => {
    const { groups } = groupLibraryTasks([
      task({ title: '老剧', episode: 1, updatedAt: 100 }),
      task({ title: '新剧', episode: 1, updatedAt: 500 }),
      task({ title: '中剧', episode: 1, updatedAt: 300 }),
    ]);
    expect(groups.map((g) => g.title)).toEqual(['新剧', '中剧', '老剧']);
  });

  it('空列表返回空分组', () => {
    expect(groupLibraryTasks([])).toEqual({ groups: [], movies: [] });
  });

  it('组内进度夹到 0..100，完成固定 100', () => {
    const { groups } = groupLibraryTasks([
      task({ title: '剧', episode: 1, status: 'downloading', progress: 140 }),
      task({ title: '剧', episode: 2, status: 'downloading', progress: -20 }),
      task({ title: '剧', episode: 3, status: 'completed', progress: 10 }),
    ]);
    // (100 + 0 + 100)/3 = 66.67 → 67
    expect(groups[0].progress).toBe(67);
  });
});

describe('libraryGroupSummary', () => {
  it('摘要文案含已完成/进行中/失败', () => {
    expect(
      libraryGroupSummary({ total: 8, completed: 3, failed: 1, active: 1, waiting: 0 })
    ).toBe('已完成 3/8 · 进行中 1 · 失败 1');
  });

  it('全是排队时叫「排队 N」而非「进行中」', () => {
    expect(
      libraryGroupSummary({ total: 5, completed: 0, failed: 0, active: 5, waiting: 5 })
    ).toBe('已完成 0/5 · 排队 5');
  });

  it('没有进行中与失败时只显示已完成', () => {
    expect(
      libraryGroupSummary({ total: 5, completed: 5, failed: 0, active: 0, waiting: 0 })
    ).toBe('已完成 5/5');
  });
});
