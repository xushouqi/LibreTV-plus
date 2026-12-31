import { describe, expect, it } from 'vitest';
import {
  buildLibraryPaths,
  displayName,
  episodeDisplayTitle,
  inferKind,
  normalizeYear,
  pad2,
  sanitizeName,
} from './library-naming';

describe('sanitizeName', () => {
  it('去除路径非法字符并折叠空白', () => {
    expect(sanitizeName(' 三体: 黑暗 / 森林  ')).toBe('三体 黑暗 森林');
  });

  it('去除首尾点与空格，空名回落占位', () => {
    expect(sanitizeName('...')).toBe('未命名');
    expect(sanitizeName('')).toBe('未命名');
    expect(sanitizeName('  ', '兜底')).toBe('兜底');
  });

  it('超长名称截断到 80 字符内', () => {
    const long = '影'.repeat(200);
    const out = sanitizeName(long);
    expect([...out].length).toBeLessThanOrEqual(80);
    expect(out.startsWith('影')).toBe(true);
  });
});

describe('normalizeYear / pad2 / displayName', () => {
  it('仅合法四位年份保留', () => {
    expect(normalizeYear('2024')).toBe('2024');
    expect(normalizeYear('1999')).toBe('1999');
    expect(normalizeYear('24')).toBeUndefined();
    expect(normalizeYear('1700')).toBeUndefined();
    expect(normalizeYear('')).toBeUndefined();
  });

  it('pad2 补零', () => {
    expect(pad2(1)).toBe('01');
    expect(pad2(12)).toBe('12');
    expect(pad2(123)).toBe('123');
  });

  it('displayName 有年份拼 (年)', () => {
    expect(displayName('流浪地球 2', '2023')).toBe('流浪地球 2 (2023)');
    expect(displayName('流浪地球 2')).toBe('流浪地球 2');
  });
});

describe('buildLibraryPaths', () => {
  it('电影路径：movies/片名 (年份)/片名 (年份).mp4 + movie.nfo', () => {
    const p = buildLibraryPaths({ kind: 'movie', title: '盗梦空间', year: '2010' });
    expect(p.episodic).toBe(false);
    expect(p.relDir).toBe('movies/盗梦空间 (2010)');
    expect(p.relVideoFile).toBe('movies/盗梦空间 (2010)/盗梦空间 (2010).mp4');
    expect(p.relNfoFile).toBe('movies/盗梦空间 (2010)/movie.nfo');
  });

  it('剧集路径：tv/剧名 (年份)/Season 01/剧名 - S01E01.mp4', () => {
    const p = buildLibraryPaths({ kind: 'tv', title: '三体', year: '2023', season: 1, episode: 5 });
    expect(p.episodic).toBe(true);
    expect(p.relDir).toBe('tv/三体 (2023)/Season 01');
    expect(p.relVideoFile).toBe('tv/三体 (2023)/Season 01/三体 (2023) - S01E05.mp4');
    expect(p.relNfoFile).toBe('tv/三体 (2023)/Season 01/三体 (2023) - S01E05.nfo');
  });

  it('综艺路径（20261231 起与剧集同存 tv 目录）：tv/节目名 (年份)/Season 01/节目名 - S01E01.mp4', () => {
    const p = buildLibraryPaths({ kind: 'variety', title: '欢乐喜剧人', year: '2024', season: 2, episode: 18 });
    expect(p.episodic).toBe(true);
    expect(p.relDir).toBe('tv/欢乐喜剧人 (2024)/Season 02');
    expect(p.relVideoFile).toBe('tv/欢乐喜剧人 (2024)/Season 02/欢乐喜剧人 (2024) - S02E18.mp4');
  });

  it('非法集号回落为 1', () => {
    const p = buildLibraryPaths({ kind: 'tv', title: '剧名', season: NaN, episode: 0 });
    expect(p.relVideoFile).toContain('Season 01');
    expect(p.relVideoFile).toContain('S01E01');
  });
});

describe('episodeDisplayTitle', () => {
  it('有集标题则用标题，否则按集号', () => {
    expect(episodeDisplayTitle({ kind: 'variety', title: '节目', season: 1, episode: 3, episodeTitle: '总决赛' }, 3)).toBe('总决赛');
    expect(episodeDisplayTitle({ kind: 'tv', title: '剧', season: 1, episode: 12 }, 12)).toBe('第12集');
  });
});

describe('inferKind', () => {
  it('综艺关键词优先', () => {
    expect(inferKind('大陆综艺', 10)).toBe('variety');
    expect(inferKind('综艺', 1)).toBe('variety');
    expect(inferKind('真人秀', 1)).toBe('variety');
  });

  it('剧集类关键词归 tv，即使只有一集', () => {
    expect(inferKind('国产剧', 1)).toBe('tv');
    expect(inferKind('日本动漫', 12)).toBe('tv');
    expect(inferKind('纪录片', 1)).toBe('tv');
  });

  it('电影类关键词归 movie', () => {
    expect(inferKind('动作片', 1)).toBe('movie');
    expect(inferKind('科幻片', 1)).toBe('movie');
    expect(inferKind('电影', 1)).toBe('movie');
  });

  it('无类型时按集数判断', () => {
    expect(inferKind(undefined, 1)).toBe('movie');
    expect(inferKind(undefined, 5)).toBe('tv');
    expect(inferKind('', 3)).toBe('tv');
  });
});
