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
    // 合集目录里的影片：片名从文件名解析，不能用集合目录名（此前 50 部全叫「漫威宇宙电影系列合集」）
    expect(deep.title).toBe('旺达');
  });

  it('合集目录：每部电影用自己的文件名作片名（不再统一成集合目录名）', async () => {
    const entries: LibraryIndexEntry[] = [
      entry({
        kind: 'movie',
        showName: '漫威宇宙电影系列合集',
        baseName: '漫威宇宙电影系列合集',
        outputPath: 'movies/漫威宇宙电影系列合集/第3阶段 无限传奇/22.复仇者联盟：终局之战.Avengers：Endgame.2019.酷漫译制.mp4',
      }),
      entry({
        kind: 'movie',
        showName: '漫威宇宙电影系列合集',
        baseName: '漫威宇宙电影系列合集',
        outputPath: 'movies/漫威宇宙电影系列合集/第1阶段 无限传奇/01.钢铁侠.Iron Man.2008.mp4',
      }),
      // 合集根目录直接放片（1 层目录，但顶层是合集名）
      entry({
        kind: 'movie',
        showName: '漫威宇宙电影系列合集',
        baseName: '漫威宇宙电影系列合集',
        outputPath: 'movies/漫威宇宙电影系列合集/雷霆特工队.Thunderbolts.2025.1080p中英字幕.mp4',
      }),
    ];
    const res = await buildLibraryBrowse({ tasks: [], entries, posters: [], resolveAbs, readNfo });
    const byPath = new Map(res.items.map((i) => [i.episodes[0].outputPath, i]));
    const endgame = byPath.get(
      'movies/漫威宇宙电影系列合集/第3阶段 无限传奇/22.复仇者联盟：终局之战.Avengers：Endgame.2019.酷漫译制.mp4'
    )!;
    expect(endgame.title).toBe('复仇者联盟：终局之战');
    expect(endgame.year).toBe('2019');
    expect(endgame.folder).toBe('漫威宇宙电影系列合集/第3阶段 无限传奇');

    const ironman = byPath.get('movies/漫威宇宙电影系列合集/第1阶段 无限传奇/01.钢铁侠.Iron Man.2008.mp4')!;
    expect(ironman.title).toBe('钢铁侠');
    expect(ironman.year).toBe('2008');

    const rootMovie = byPath.get('movies/漫威宇宙电影系列合集/雷霆特工队.Thunderbolts.2025.1080p中英字幕.mp4')!;
    expect(rootMovie.title).toBe('雷霆特工队');
    expect(rootMovie.year).toBe('2025');
  });

  it('电影文件名解析：序号/清晰度/字幕组被清掉，片名内部间隔号保留', async () => {
    const entries: LibraryIndexEntry[] = [
      entry({
        kind: 'movie',
        outputPath: 'movies/漫威宇宙电影系列合集/第2阶段 无限传奇/09.美国队长：冬日战士.Captain America：The Winter Soldier.2014.mp4',
      }),
      entry({
        kind: 'movie',
        outputPath: 'movies/The.Housemaid.2025.1080p.远鉴字幕组.mp4',
      }),
      entry({
        kind: 'movie',
        outputPath: 'movies/漫威宇宙电影系列合集/第5阶段 多元宇宙传奇/35.美国队长4：新世界秩序.4K.中文字幕.mp4',
      }),
    ];
    const res = await buildLibraryBrowse({ tasks: [], entries, posters: [], resolveAbs, readNfo });
    const byPath = new Map(res.items.map((i) => [i.episodes[0].outputPath, i]));
    expect(byPath.get('movies/漫威宇宙电影系列合集/第2阶段 无限传奇/09.美国队长：冬日战士.Captain America：The Winter Soldier.2014.mp4')!.title).toBe(
      '美国队长：冬日战士'
    );
    expect(byPath.get('movies/The.Housemaid.2025.1080p.远鉴字幕组.mp4')!.title).toBe('The Housemaid');
    expect(byPath.get('movies/The.Housemaid.2025.1080p.远鉴字幕组.mp4')!.year).toBe('2025');
    expect(byPath.get('movies/漫威宇宙电影系列合集/第5阶段 多元宇宙传奇/35.美国队长4：新世界秩序.4K.中文字幕.mp4')!.title).toBe(
      '美国队长4：新世界秩序'
    );
  });

  it('任务记录的片名优先于文件名解析（入库时用户确认过的片名）', async () => {
    const tasks: LibraryTask[] = [
      task({
        id: 'm2',
        kind: 'movie',
        title: '我确认过的片名',
        year: '2025',
        outputPath: 'movies/漫威宇宙电影系列合集/第5阶段 多元宇宙传奇/36.雷霆特攻队.Thunderbolts.2025.1080p中英字幕.mp4',
        finishedAt: 100,
      }),
    ];
    const res = await buildLibraryBrowse({
      tasks,
      entries: [
        entry({
          kind: 'movie',
          outputPath: 'movies/漫威宇宙电影系列合集/第5阶段 多元宇宙传奇/36.雷霆特攻队.Thunderbolts.2025.1080p中英字幕.mp4',
        }),
      ],
      posters: [],
      resolveAbs,
      readNfo,
    });
    expect(res.items[0].title).toBe('我确认过的片名');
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

    // 20261231：综艺与剧集同存 tv/ 目录时，靠任务记录反推类型（无综艺任务仍按剧集）
    const tvDirEntries: LibraryIndexEntry[] = [
      entry({
        kind: 'tv',
        showName: '同目录综艺 (2026)',
        baseName: '同目录综艺',
        season: 1,
        episode: 1,
        outputPath: 'tv/同目录综艺 (2026)/Season 01/同目录综艺 (2026) - S01E01.mp4',
      }),
      entry({
        kind: 'tv',
        showName: '同目录剧集 (2026)',
        baseName: '同目录剧集',
        season: 1,
        episode: 1,
        outputPath: 'tv/同目录剧集 (2026)/Season 01/同目录剧集 (2026) - S01E01.mp4',
      }),
    ];
    const tvDirTasks: LibraryTask[] = [
      task({ id: 't-var', kind: 'variety', title: '同目录综艺', year: '2026', season: 1, episode: 1 }),
      task({ id: 't-tv', kind: 'tv', title: '同目录剧集', year: '2026', season: 1, episode: 1 }),
    ];
    const res2 = await buildLibraryBrowse({
      tasks: tvDirTasks,
      entries: tvDirEntries,
      posters: [],
      resolveAbs,
      readNfo,
    });
    expect(res2.items.find((i) => i.title === '同目录综艺')?.kind).toBe('variety');
    expect(res2.items.find((i) => i.title === '同目录剧集')?.kind).toBe('tv');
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

  it('合集目录封面：每部电影用自己的同名封面，目录级 poster 不套给合集里的所有影片', async () => {
    const entries: LibraryIndexEntry[] = [
      entry({
        kind: 'movie',
        showName: '漫威合集',
        outputPath: 'movies/漫威合集/01.钢铁侠.mp4',
        posterPath: 'movies/漫威合集/01.钢铁侠-poster.jpg',
      }),
      entry({
        kind: 'movie',
        showName: '漫威合集',
        outputPath: 'movies/漫威合集/02.黑寡妇.mp4',
        // 没轮到它补海报/没同名封面：即使目录里有 poster.jpg 也不能套用它
      }),
    ];
    const res = await buildLibraryBrowse({
      tasks: [],
      entries,
      posters: [{ dir: 'movies/漫威合集', relPath: 'movies/漫威合集/poster.jpg' }],
      resolveAbs,
      readNfo,
    });
    const byPath = new Map(res.items.map((i) => [i.episodes[0].outputPath, i]));
    expect(byPath.get('movies/漫威合集/01.钢铁侠.mp4')!.posterUrl).toBe(
      '/api/library/poster?path=' + encodeURIComponent('movies/漫威合集/01.钢铁侠-poster.jpg')
    );
    expect(byPath.get('movies/漫威合集/02.黑寡妇.mp4')!.posterUrl).toBeUndefined();
  });

  it('单片目录与剧集目录：目录级封面照常生效（含 folder.jpg 回退）', async () => {
    const entries: LibraryIndexEntry[] = [
      entry({
        kind: 'movie',
        showName: '盗梦空间 (2010)',
        outputPath: 'movies/盗梦空间 (2010)/盗梦空间 (2010).mp4',
        posterPath: 'movies/盗梦空间 (2010)/folder.jpg',
      }),
      entry({
        kind: 'tv',
        showName: '安娜',
        season: 1,
        episode: 1,
        outputPath: 'tv/安娜/8集版/Anna.S01E01.mp4',
      }),
    ];
    const res = await buildLibraryBrowse({
      tasks: [],
      entries,
      posters: [
        { dir: 'tv/安娜', relPath: 'tv/安娜/poster.jpg' },
        { dir: 'movies/盗梦空间 (2010)', relPath: 'movies/盗梦空间 (2010)/folder.jpg' },
      ],
      resolveAbs,
      readNfo,
    });
    const movie = res.items.find((i) => i.kind === 'movie')!;
    expect(movie.posterUrl).toContain('folder.jpg');
    const show = res.items.find((i) => i.kind === 'tv')!;
    expect(decodeURIComponent(show.posterUrl!)).toContain('tv/安娜/poster.jpg');
  });

  it('从 tv 挪进 movies 的剧集结构（八仙）：片名「八仙！」、年份 2026、用顶层目录 poster.jpg 显示封面', async () => {
    const res = await buildLibraryBrowse({
      tasks: [],
      entries: [
        entry({
          kind: 'movie',
          showName: '八仙！ (2026)',
          outputPath: 'movies/八仙！ (2026)/Season 01/八仙！ (2026) - S01E01.mp4',
          posterPath: 'movies/八仙！ (2026)/poster.jpg',
        }),
      ],
      posters: [{ dir: 'movies/八仙！ (2026)', relPath: 'movies/八仙！ (2026)/poster.jpg' }],
      resolveAbs,
      readNfo,
    });
    const movie = res.items.find((i) => i.kind === 'movie')!;
    expect(movie.title).toBe('八仙！');
    expect(movie.year).toBe('2026');
    expect(movie.posterUrl).toBe(
      '/api/library/poster?path=' + encodeURIComponent('movies/八仙！ (2026)/poster.jpg')
    );
  });

  it('合集目录下的多部剧各自成条（不再混成一部剧互相覆盖集号）', async () => {
    // tv/漫威宇宙系列剧集合集/ 下每个子目录各是一部剧
    const entries: LibraryIndexEntry[] = [
      entry({
        kind: 'tv',
        showName: '假如',
        showDir: 'tv/漫威宇宙系列剧集合集/假如',
        baseName: '假如',
        season: 2,
        episode: 1,
        outputPath: 'tv/漫威宇宙系列剧集合集/假如/假如 S02/What If S02E01.VINEnc.mp4',
      }),
      entry({
        kind: 'tv',
        showName: '鹰眼',
        showDir: 'tv/漫威宇宙系列剧集合集/鹰眼',
        baseName: '鹰眼',
        season: 1,
        episode: 1,
        outputPath: 'tv/漫威宇宙系列剧集合集/鹰眼/S01E01.mp4',
      }),
      entry({
        kind: 'tv',
        showName: '鹰眼',
        showDir: 'tv/漫威宇宙系列剧集合集/鹰眼',
        baseName: '鹰眼',
        season: 1,
        episode: 2,
        outputPath: 'tv/漫威宇宙系列剧集合集/鹰眼/S01E02.mp4',
      }),
      // 普通剧（无 showDir 的旧索引条目也要能兜底推导）
      entry({
        kind: 'tv',
        showName: '安娜',
        baseName: '安娜',
        season: 1,
        episode: 1,
        outputPath: 'tv/安娜/8集版/Anna.S01E01.mp4',
      }),
      // 合集下同名两集（不同剧同季同集号）不应互相覆盖
      entry({
        kind: 'tv',
        showName: '洛基',
        showDir: 'tv/漫威宇宙系列剧集合集/洛基',
        baseName: '洛基',
        season: 2,
        episode: 1,
        outputPath: 'tv/漫威宇宙系列剧集合集/洛基/洛基 S02/S02E01.mp4',
      }),
    ];
    const res = await buildLibraryBrowse({
      tasks: [],
      entries,
      posters: [{ dir: 'tv/漫威宇宙系列剧集合集', relPath: 'tv/漫威宇宙系列剧集合集/poster.jpg' }],
      resolveAbs,
      readNfo,
    });
    // 假如、鹰眼、安娜、洛基 各一条
    expect(res.stats.shows).toBe(4);
    const whatIf = res.items.find((i) => i.title === '假如')!;
    expect(whatIf.id).toBe('tv:tv/漫威宇宙系列剧集合集/假如');
    expect(whatIf.episodes.map((e) => `${e.season}-${e.episode}`)).toEqual(['2-1']);
    // 合集子剧无自己的封面时，回退使用上级合集目录的封面
    expect(decodeURIComponent(whatIf.posterUrl || '')).toContain('tv/漫威宇宙系列剧集合集/poster.jpg');

    const hawkeye = res.items.find((i) => i.title === '鹰眼')!;
    expect(hawkeye.episodes.map((e) => e.episode)).toEqual([1, 2]);

    const anna = res.items.find((i) => i.title === '安娜')!;
    expect(anna.id).toBe('tv:安娜');
    expect(anna.episodes).toHaveLength(1);

    const loki = res.items.find((i) => i.title === '洛基')!;
    expect(loki.id).toBe('tv:tv/漫威宇宙系列剧集合集/洛基');
    expect(loki.episodes).toHaveLength(1);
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

describe('多季分组数据（20270101）：seasonDir 透传 / 推导 / 同季多目录取最短', () => {
  it('季目录名优先取索引值；索引缺失时从 outputPath 推导；同季多目录名取最短统一', async () => {
    const entries: LibraryIndexEntry[] = [
      // 老友记：索引已带 seasonDir
      entry({
        kind: 'tv',
        showName: '老友记.Friends',
        showDir: 'tv/老友记.Friends',
        baseName: '老友记.Friends',
        season: 1,
        episode: 1,
        seasonDir: '老友记第1季',
        outputPath: 'tv/老友记.Friends/老友记第1季/老友记.friends.s01e01.mp4',
      }),
      entry({
        kind: 'tv',
        showName: '老友记.Friends',
        showDir: 'tv/老友记.Friends',
        baseName: '老友记.Friends',
        season: 2,
        episode: 1,
        seasonDir: '老友记第2季',
        outputPath: 'tv/老友记.Friends/老友记第2季/老友记.friends.s02e01.mp4',
      }),
      // 生活大爆炸：同季两个目录名（短名 + 长名），应统一成最短的短名
      entry({
        kind: 'tv',
        showName: '生活大爆炸',
        showDir: 'tv/生活大爆炸',
        baseName: '生活大爆炸',
        season: 1,
        episode: 1,
        seasonDir: '生活大爆炸第01季',
        outputPath: 'tv/生活大爆炸/生活大爆炸第01季/The.Big.Bang.Theory.S01E01.mkv',
      }),
      entry({
        kind: 'tv',
        showName: '生活大爆炸',
        showDir: 'tv/生活大爆炸',
        baseName: '生活大爆炸',
        season: 1,
        episode: 2,
        seasonDir: '生活大爆炸 第一季[全17集][中文字幕].The.Big.Bang.Theory.2007.1080p.BluRay.x265.AC3-BitsTV',
        outputPath:
          'tv/生活大爆炸/生活大爆炸 第一季[全17集][中文字幕].The.Big.Bang.Theory.2007.1080p.BluRay.x265.AC3-BitsTV/The.Big.Bang.Theory.S01E02.mkv',
      }),
      // 索引未带 seasonDir 时从 outputPath 的季目录段推导（旧索引/手工条目兼容）
      entry({
        kind: 'tv',
        showName: '太空堡垒 (1985)',
        showDir: 'tv/太空堡垒 (1985)',
        baseName: '太空堡垒',
        season: 1,
        episode: 1,
        outputPath: 'tv/太空堡垒 (1985)/season 1/[01]诱敌深入.mkv',
      }),
    ];
    const res = await buildLibraryBrowse({ tasks: [], entries, posters: [], resolveAbs, readNfo });
    const friends = res.items.find((i) => i.title === '老友记.Friends')!;
    expect(friends.episodes.map((e) => e.seasonDir)).toEqual(['老友记第1季', '老友记第2季']);

    const tbbt = res.items.find((i) => i.title === '生活大爆炸')!;
    const s1 = tbbt.episodes.filter((e) => e.season === 1);
    expect(s1).toHaveLength(2);
    expect(s1.map((e) => e.seasonDir)).toEqual(['生活大爆炸第01季', '生活大爆炸第01季']);

    const sb = res.items.find((i) => i.title === '太空堡垒')!;
    expect(sb.episodes[0].seasonDir).toBe('season 1');
  });
});

describe('同季多目录取最短：短名目录的集被去重掉时也要生效（线上复现）', () => {
  it('长名目录先出现占住同季同集，短名目录的重复集被丢弃，季标题仍是短名', async () => {
    const longDir = '生活大爆炸 第一季[全17集][中文字幕].The.Big.Bang.Theory.2007.1080p.BluRay.x265.AC3-BitsTV';
    const shortDir = '生活大爆炸第01季';
    const mk = (seasonDir: string, ep: number) =>
      entry({
        kind: 'tv',
        showName: '生活大爆炸',
        showDir: 'tv/生活大爆炸',
        baseName: '生活大爆炸',
        season: 1,
        episode: ep,
        seasonDir,
        outputPath: `tv/生活大爆炸/${seasonDir}/The.Big.Bang.Theory.S01E${String(ep).padStart(2, '0')}.mkv`,
      });
    // 长名目录在前（占住第 1 集），短名目录的第 1 集重复被丢弃；短名目录还有独有的第 2 集
    const entries: LibraryIndexEntry[] = [mk(longDir, 1), mk(shortDir, 1), mk(shortDir, 2)];
    const res = await buildLibraryBrowse({ tasks: [], entries, posters: [], resolveAbs, readNfo });
    const tbbt = res.items.find((i) => i.title === '生活大爆炸')!;
    expect(tbbt.episodes.map((e) => e.episode)).toEqual([1, 2]);
    expect(tbbt.episodes.map((e) => e.seasonDir)).toEqual([shortDir, shortDir]);
  });
});
