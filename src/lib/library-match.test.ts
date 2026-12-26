import { describe, expect, it } from 'vitest';
import {
  findLibraryCache,
  isDirectMediaUrl,
  isLibraryFileUrl,
  libraryFileUrl,
  parseLibraryFilePath,
  resolveLibraryCacheForEpisodes,
  type LibraryCacheTask,
} from './library-match';

function task(over: Partial<LibraryCacheTask> & { episode: number }): LibraryCacheTask {
  const episode = over.episode;
  return {
    id: `t-${over.kind ?? 'tv'}-${over.season ?? 1}-${episode}`,
    kind: 'tv',
    title: '三体 (2023)',
    season: 1,
    url: '',
    status: 'completed',
    outputPath: `tv/三体 (2023)/Season 01/三体 (2023) - S01E0${episode}.mp4`,
    ...over,
  };
}

describe('libraryFileUrl / isLibraryFileUrl / isDirectMediaUrl', () => {
  it('相对路径编码为可播放地址，地址可被识别为媒体库文件', () => {
    const u = libraryFileUrl('tv/三体 (2023)/Season 01/三体 (2023) - S01E01.mp4');
    expect(u).toBe('/api/library/file?path=tv%2F%E4%B8%89%E4%BD%93%20(2023)%2FSeason%2001%2F%E4%B8%89%E4%BD%93%20(2023)%20-%20S01E01.mp4');
    expect(isLibraryFileUrl(u)).toBe(true);
    expect(isDirectMediaUrl(u)).toBe(true);
    expect(isLibraryFileUrl('https://cdn.example.com/a.mp4')).toBe(false);
  });

  it('parseLibraryFilePath 能从地址还原相对路径，非媒体库地址返回 null', () => {
    const rel = 'tv/三体 (2023)/Season 01/三体 (2023) - S01E01.mp4';
    expect(parseLibraryFilePath(libraryFileUrl(rel))).toBe(rel);
    expect(parseLibraryFilePath('/api/library/file')).toBeNull();
    expect(parseLibraryFilePath('/api/library/file?path=')).toBeNull();
    expect(parseLibraryFilePath('https://cdn.example.com/a.mp4')).toBeNull();
  });

  it('按扩展名判定是否直连（忽略查询串与锚点），m3u8 仍走 HLS', () => {
    expect(isDirectMediaUrl('https://cdn.example.com/v.mp4')).toBe(true);
    expect(isDirectMediaUrl('https://cdn.example.com/v.MP4?token=1#t=3')).toBe(true);
    expect(isDirectMediaUrl('https://cdn.example.com/v.webm')).toBe(true);
    expect(isDirectMediaUrl('https://cdn.example.com/index.m3u8')).toBe(false);
    expect(isDirectMediaUrl('https://cdn.example.com/index.m3u8?x=.mp4')).toBe(false);
    expect(isDirectMediaUrl('/api/proxy?url=https%3A%2F%2Fcdn%2Findex.m3u8')).toBe(false);
    expect(isDirectMediaUrl('')).toBe(false);
  });
});

describe('findLibraryCache', () => {
  const tasks = [
    task({ episode: 1, url: 'https://cdn1/1.m3u8', outputPath: 'tv/三体 (2023)/Season 01/三体 (2023) - S01E01.mp4' }),
    task({ episode: 2, url: 'https://cdn1/2.m3u8', outputPath: 'tv/三体 (2023)/Season 01/三体 (2023) - S01E02.mp4' }),
    task({ episode: 3, status: 'downloading', outputPath: undefined }),
    task({ episode: 4, status: 'failed' }),
    task({ kind: 'movie', title: '盗梦空间 (2010)', season: 0, episode: 0, outputPath: 'movies/盗梦空间 (2010)/盗梦空间 (2010).mp4' }),
  ];

  it('优先按播放地址精确匹配（要求 completed 且带 outputPath）', () => {
    const hit = findLibraryCache(tasks, {
      url: 'https://cdn1/2.m3u8',
      titles: ['完全无关的名字'],
      season: 1,
      episode: 2,
    });
    expect(hit?.url).toBe('https://cdn1/2.m3u8');
  });

  it('地址不一致时按归一化片名 + 季 + 集匹配（换源仍命中）', () => {
    const hit = findLibraryCache(tasks, {
      url: 'https://cdn2/1.m3u8',
      titles: ['三体（2023）', '三体 (2023)'],
      season: 1,
      episode: 1,
    });
    expect(hit?.episode).toBe(1);
  });

  it('片名年份后缀归一化：任务标题带 (2023) 与不带年份的播放页标题可互配', () => {
    const hit = findLibraryCache(
      [task({ episode: 1, title: '三体', outputPath: 'tv/三体/Season 01/三体 - S01E01.mp4' })],
      { titles: ['三体 (2023)'], season: 1, episode: 1 }
    );
    expect(hit?.episode).toBe(1);
    const hit2 = findLibraryCache(tasks, { titles: ['三体'], season: 1, episode: 1 });
    expect(hit2?.episode).toBe(1);
  });

  it('未完成（downloading/failed）或缺少 outputPath 的任务不算缓存', () => {
    expect(findLibraryCache(tasks, { titles: ['三体 (2023)'], season: 1, episode: 3 })).toBeNull();
    expect(findLibraryCache(tasks, { titles: ['三体 (2023)'], season: 1, episode: 4 })).toBeNull();
    expect(findLibraryCache(tasks, { titles: ['三体 (2023)'], season: 1, episode: 9 })).toBeNull();
    // 季不一致不命中
    expect(findLibraryCache(tasks, { titles: ['三体 (2023)'], season: 2, episode: 1 })).toBeNull();
  });

  it('电影任务：单集影片（不传 episode）或剧集列表只有第 1 集时可命中；第 2 集不命中', () => {
    expect(findLibraryCache(tasks, { titles: ['盗梦空间 (2010)'] })?.kind).toBe('movie');
    expect(findLibraryCache(tasks, { titles: ['盗梦空间 (2010)'], season: 1, episode: 1 })?.kind).toBe('movie');
    expect(findLibraryCache(tasks, { titles: ['盗梦空间 (2010)'], season: 1, episode: 2 })).toBeNull();
  });

  it('空列表 / 无标题 / 标题不匹配返回 null', () => {
    expect(findLibraryCache(undefined, { titles: ['三体 (2023)'], episode: 1 })).toBeNull();
    expect(findLibraryCache([], { titles: ['三体 (2023)'], episode: 1 })).toBeNull();
    expect(findLibraryCache(tasks, { episode: 1 })).toBeNull();
    expect(findLibraryCache(tasks, { titles: ['别的剧'], episode: 1 })).toBeNull();
  });
});

describe('resolveLibraryCacheForEpisodes', () => {
  const tasks = [
    task({ episode: 1, url: 'https://cdn1/1.m3u8' }),
    task({ episode: 3, url: 'https://cdn1/3.m3u8' }),
  ];

  it('逐集输出缓存地址（未命中的为 null），并统计命中数', () => {
    const episodes = [
      { url: 'https://cdn2/1.m3u8', episode: 1 },
      { url: 'https://cdn2/2.m3u8', episode: 2 },
      { url: 'https://cdn2/3.m3u8', episode: 3 },
    ];
    const r = resolveLibraryCacheForEpisodes(tasks, episodes, ['三体 (2023)']);
    expect(r.hitCount).toBe(2);
    expect(r.urls[0]).toBe(libraryFileUrl('tv/三体 (2023)/Season 01/三体 (2023) - S01E01.mp4'));
    expect(r.urls[1]).toBeNull();
    expect(r.urls[2]).toBe(libraryFileUrl('tv/三体 (2023)/Season 01/三体 (2023) - S01E03.mp4'));
  });

  it('空剧集列表返回空数组', () => {
    expect(resolveLibraryCacheForEpisodes(tasks, [], ['三体 (2023)'])).toEqual({ urls: [], hitCount: 0 });
  });
});
