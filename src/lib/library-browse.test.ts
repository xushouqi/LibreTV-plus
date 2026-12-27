import { describe, expect, it } from 'vitest';
import { buildLibraryBrowse, cleanMovieFileName, splitTitleYear } from './library-browse';
import type { LibraryIndexEntry } from './library-index';
import type { ParsedNfo } from './library-nfo-read';
import type { LibraryTask, LibraryTaskStatus } from './library-types';

function entry(partial: Partial<LibraryIndexEntry> & Pick<LibraryIndexEntry, 'kind' | 'outputPath'>): LibraryIndexEntry {
  return {
    showName: '',
    baseName: '',
    season: 0,
    episode: 0,
    size: 1000,
    mtimeMs: 1_700_000_000_000,
    ...partial,
  };
}

function task(partial: Partial<LibraryTask> & Pick<LibraryTask, 'id' | 'kind' | 'title'>): LibraryTask {
  const status: LibraryTaskStatus = partial.status ?? 'completed';
  return {
    season: 1,
    episode: 1,
    url: 'https://example.com/1.m3u8',
    meta: {},
    status,
    progress: 100,
    segmentsDone: 0,
    segmentsTotal: 0,
    createdAt: 1,
    updatedAt: 2,
    ...partial,
  };
}

const nfoMap: Record<string, ParsedNfo> = {};
const readNfo = async (abs: string): Promise<ParsedNfo | null> => nfoMap[abs] ?? null;
const resolveAbs = (rel: string) => `/root/${rel}`;

describe('cleanMovieFileName / splitTitleYear', () => {
  it('清洗文件名里的点、括号与字幕组标记', () => {
    expect(cleanMovieFileName('movies/The.Housemaid.2025.1080p.mp4')).toBe('The Housemaid 2025 1080p');
    expect(cleanMovieFileName('movies/漫威宇宙电影系列合集/第1阶段 无限传奇/01.钢铁侠.mp4')).toBe('01 钢铁侠');
    expect(cleanMovieFileName('movies/雷霆特工队.Thunderbolts.2025.1080p中英字幕.mp4')).toBe(
      '雷霆特工队 Thunderbolts 2025 1080p中英字幕'
    );
  });

  it('拆分目录名的片名与年份', () => {
    expect(splitTitleYear('两京十五日 (2026)')).toEqual({ base: '两京十五日', year: '2026' });
    expect(splitTitleYear('安娜')).toEqual({ base: '安娜', year: undefined });
  });
});

describe('buildLibraryBrowse', () => {
  it('电影：顶层散文件、普通影片目录（带 NFO 与本地封面）、合集深层目录都能成条', async () => {
    nfoMap['/root/movies/盗梦空间 (2010)/movie.nfo'] = {
      title: '盗梦空间',
      year: '2010',
      plot: '梦境窃贼',
      director: '诺兰',
      actors: ['莱昂纳多'],
      genres: ['科幻'],
      country: '美国',
    };
    const entries: LibraryIndexEntry[] = [
      entry({ kind: 'movie', outputPath: 'movies/独居女孩.mp4', size: 500 }),
      entry({
        kind: 'movie',
        showName: '盗梦空间 (2010)',
        baseName: '盗梦空间',
        outputPath: 'movies/盗梦空间 (2010)/盗梦空间 (2010).mp4',
        size: 4000,
      }),
      entry({
        kind: 'movie',
        showName: '漫威宇宙电影系列合集',
        baseName: '漫威宇宙电影系列合集',
        outputPath: 'movies/漫威宇宙电影系列合集/漫威纪录片/《传奇》/S01E01：旺达.mp4',
        size: 2000,
      }),
    ];
    const res = await buildLibraryBrowse({
      tasks: [],
      entries,
      posters: [{ dir: 'movies/盗梦空间 (2010)', relPath: 'movies/盗梦空间 (2010)/poster.jpg' }],
      resolveAbs,
      readNfo,
    });
    expect(res.stats.movies).toBe(3);
    const byPath = new Map(res.items.map((i) => [i.episodes[0].outputPath, i]));
    const dream = byPath.get('movies/盗梦空间 (2010)/盗梦空间 (2010).mp4')!;
    expect(dream.title).toBe('盗梦空间');
    expect(dream.year).toBe('2010');
    expect(dream.desc).toBe('梦境窃贼');
    expect(dream.actors).toEqual(['莱昂纳多']);
    expect(dream.director).toBe('诺兰');
    expect(dream.genres).toEqual(['科幻']);
    expect(dream.area).toBe('美国');
    expect(dream.posterUrl).toBe('/api/library/poster?path=' + encodeURIComponent('movies/盗梦空间 (2010)/poster.jpg'));
    expect(dream.episodes).toHaveLength(1);
    expect(dream.episodes[0].url).toContain('/api/library/file?path=');
    expect(dream.episodes[0].episode).toBe(1);
    expect(dream.folder).toBe('盗梦空间 (2010)');

    const loose = byPath.get('movies/独居女孩.mp4')!;
    expect(loose.title).toBe('独居女孩');
    expect(loose.folder).toBeUndefined();
    expect(loose.posterUrl).toBeUndefined();

    const deep = byPath.get('movies/漫威宇宙电影系列合集/漫威纪录片/《传奇》/S01E01：旺达.mp4')!;
    expect(deep.folder).toBe('漫威宇宙电影系列合集/漫威纪录片/《传奇》');
    expect(deep.title).toBe('漫威宇宙电影系列合集');
  });

  it('剧集/综艺：按剧聚合并集号排序，任务记录提供原标题/元数据/封面，目录扫描提供手动文件', async () => {
    const tasks: LibraryTask[] = [
      task({
        id: 't1',
        kind: 'tv',
        title: '两京十五日',
        year: '2026',
        season: 1,
        episode: 1,
        outputPath: 'tv/两京十五日 (2026)/Season 01/两京十五日 (2026) - S01E01.mp4',
        episodeTitle: '第1集',
        finishedAt: 1000,
        meta: { desc: '明朝故事', actor: '张三,李四', typeName: '国产剧,古装', area: '大陆', cover: 'https://img/cover.jpg' },
      }),
      task({
        id: 't2',
        kind: 'tv',
        title: '两京十五日',
        year: '2026',
        season: 1,
        episode: 2,
        outputPath: 'tv/两京十五日 (2026)/Season 01/两京十五日 (2026) - S01E02.mp4',
        finishedAt: 2000,
        meta: {},
      }),
    ];
    const entries: LibraryIndexEntry[] = [
      entry({
        kind: 'tv',
        showName: '两京十五日 (2026)',
        baseName: '两京十五日',
        season: 1,
        episode: 2,
        outputPath: 'tv/两京十五日 (2026)/Season 01/两京十五日 (2026) - S01E02.mp4',
      }),
      entry({
        kind: 'tv',
        showName: '两京十五日 (2026)',
        baseName: '两京十五日',
        season: 1,
        episode: 1,
        outputPath: 'tv/两京十五日 (2026)/Season 01/两京十五日 (2026) - S01E01.mp4',
        mtimeMs: 1,
      }),
      entry({
        kind: 'tv',
        showName: '安娜',
        baseName: '安娜',
        season: 1,
        episode: 1,
        outputPath: 'tv/安娜/8集版/Anna.S01E01.mp4',
      }),
      entry({
        kind: 'variety',
        showName: '某综艺 (2026)',
        baseName: '某综艺',
        season: 1,
        episode: 3,
        outputPath: 'variety/某综艺 (2026)/Season 01/某综艺 (2026) - S01E03.mp4',
      }),
    ];
    const res = await buildLibraryBrowse({
      tasks,
      entries,
      posters: [{ dir: 'tv/两京十五日 (2026)', relPath: 'tv/两京十五日 (2026)/poster.jpg' }],
      resolveAbs,
      readNfo,
    });
    expect(res.stats.shows).toBe(3);
    const show = res.items.find((i) => i.id === 'tv:两京十五日 (2026)')!;
    expect(show.title).toBe('两京十五日');
    expect(show.year).toBe('2026');
    expect(show.desc).toBe('明朝故事');
    expect(show.actors).toEqual(['张三', '李四']);
    expect(show.genres).toEqual(['国产剧', '古装']);
    expect(show.area).toBe('大陆');
    // 本地海报优先于外链封面
    expect(show.posterUrl).toBe('/api/library/poster?path=' + encodeURIComponent('tv/两京十五日 (2026)/poster.jpg'));
    expect(show.episodes.map((e) => e.episode)).toEqual([1, 2]);
    expect(show.episodes[0].title).toBe('第1集');
    expect(show.episodes[1].title).toBeUndefined();
    expect(show.size).toBe(2000);

    const anna = res.items.find((i) => i.id === 'tv:安娜')!;
    expect(anna.title).toBe('安娜');
    expect(anna.episodes).toHaveLength(1);
    expect(anna.episodes[0].outputPath).toBe('tv/安娜/8集版/Anna.S01E01.mp4');

    const variety = res.items.find((i) => i.id === 'variety:某综艺 (2026)')!;
    expect(variety.kind).toBe('variety');
    expect(variety.title).toBe('某综艺');
  });

  it('手动整理文件无任务记录时回退到目录名/文件名；缺号集不补空；任务有但目录漏掉的文件也会出现', async () => {
    nfoMap['/root/tv/手整理剧 (2025)/tvshow.nfo'] = {
      title: '手整理剧',
      plot: '目录 NFO 简介',
      actors: ['演员甲'],
      genres: ['剧情'],
    };
    const entries: LibraryIndexEntry[] = [
      entry({
        kind: 'tv',
        showName: '手整理剧 (2025)',
        baseName: '手整理剧',
        season: 1,
        episode: 1,
      outputPath: 'tv/手整理剧 (2025)/Season 01/手整理剧 (2025) - S01E01.mp4',
      }),
      entry({
        kind: 'tv',
        showName: '手整理剧 (2025)',
        baseName: '手整理剧',
        season: 1,
        episode: 3,
        outputPath: 'tv/手整理剧 (2025)/Season 01/手整理剧 (2025) - S01E03.mp4',
      }),
    ];
    const tasks: LibraryTask[] = [
      task({
        id: 't9',
        kind: 'tv',
        title: '只有任务没有目录文件',
        season: 1,
        episode: 5,
        outputPath: 'tv/只有任务没有目录文件 (2024)/Season 01/只有任务没有目录文件 (2024) - S01E05.mp4',
        finishedAt: 5000,
      }),
    ];
    const res = await buildLibraryBrowse({ tasks, entries, posters: [], resolveAbs, readNfo });
    const manual = res.items.find((i) => i.id === 'tv:手整理剧 (2025)')!;
    expect(manual.title).toBe('手整理剧');
    expect(manual.year).toBe('2025');
    expect(manual.desc).toBe('目录 NFO 简介');
    expect(manual.actors).toEqual(['演员甲']);
    expect(manual.episodes.map((e) => e.episode)).toEqual([1, 3]);
    const fromTask = res.items.find((i) => i.id === 'tv:只有任务没有目录文件 (2024)')!;
    expect(fromTask.episodes.map((e) => e.episode)).toEqual([5]);
    expect(fromTask.updatedAt).toBe(5000);
  });

  it('电影优先用任务记录的片名与元数据（含外链封面）', async () => {
    const tasks: LibraryTask[] = [
      task({
        id: 'm1',
        kind: 'movie',
        title: '雷霆特工队',
        year: '2025',
        outputPath: 'movies/漫威宇宙电影系列合集/雷霆特工队.Thunderbolts.2025.mp4',
        finishedAt: 9000,
        meta: { cover: 'https://img/tb.jpg', desc: '反英雄小队', actor: '弗洛伦丝', typeName: '动作/科幻' },
      }),
    ];
    const res = await buildLibraryBrowse({
      tasks,
      entries: [
        entry({
          kind: 'movie',
          showName: '漫威宇宙电影系列合集',
          outputPath: 'movies/漫威宇宙电影系列合集/雷霆特工队.Thunderbolts.2025.mp4',
        }),
      ],
      posters: [],
      resolveAbs,
      readNfo,
    });
    const item = res.items[0];
    expect(item.title).toBe('雷霆特工队');
    expect(item.year).toBe('2025');
    expect(item.posterUrl).toBe('https://img/tb.jpg');
    expect(item.desc).toBe('反英雄小队');
    expect(item.actors).toEqual(['弗洛伦丝']);
    expect(item.genres).toEqual(['动作', '科幻']);
    expect(item.updatedAt).toBe(9000);
  });

  it('排序：最近更新倒序', async () => {
    const res = await buildLibraryBrowse({
      tasks: [],
      entries: [
        entry({ kind: 'movie', outputPath: 'movies/旧片.mp4', mtimeMs: 1000 }),
        entry({ kind: 'movie', outputPath: 'movies/新片.mp4', mtimeMs: 5000 }),
      ],
      posters: [],
      resolveAbs,
      readNfo,
    });
    expect(res.items.map((i) => i.title)).toEqual(['新片', '旧片']);
  });
});
