import { describe, expect, it } from 'vitest';
import {
  LIBRARY_PLAYBACK_SOURCE_KEY,
  buildLibraryWatchUrl,
  collectSubscribedItemIds,
  countLibraryBrowseByKind,
  describeEpisodeNumbers,
  filterLibraryBrowseItems,
  findLibraryBrowseItemByEpisodeUrl,
  groupLibraryEpisodesBySeason,
  formatEpisodeDuration,
  formatLibrarySize,
  isLibraryLocalPosterUrl,
  isSameLibraryPlaybackUrl,
  libraryPlaybackTitle,
  normalizeLibraryBrowseResponse,
  normalizeSubscriptionTitle,
  resolveLibraryEpisodeIndex,
  shouldShowSeasonGroups,
  sortLibraryBrowseItems,
  type LibraryBrowseFilterKind,
} from './library-browse-client';
import { LIBRARY_POSTER_ROUTE } from './library-match';
import type { LibraryBrowseItem } from './library-client';

function item(partial: Partial<LibraryBrowseItem> & Pick<LibraryBrowseItem, 'id' | 'kind' | 'title'>): LibraryBrowseItem {
  return {
    actors: [],
    genres: [],
    size: 0,
    episodes: [],
    ...partial,
  };
}

const MOVIE = item({
  id: 'movie:movies/盗梦空间 (2010)/盗梦空间 (2010).mp4',
  kind: 'movie',
  title: '盗梦空间',
  year: '2010',
  genres: ['科幻', '动作'],
  actors: ['莱昂纳多'],
  desc: '梦境窃贼',
  updatedAt: 2000,
  episodes: [
    {
      episode: 1,
      season: 0,
      url: '/api/library/file?path=' + encodeURIComponent('movies/盗梦空间 (2010)/盗梦空间 (2010).mp4'),
      outputPath: 'movies/盗梦空间 (2010)/盗梦空间 (2010).mp4',
      size: 100,
    },
  ],
});

const TV = item({
  id: 'tv:两京十五日 (2026)',
  kind: 'tv',
  title: '两京十五日',
  year: '2026',
  showName: '两京十五日 (2026)',
  updatedAt: 5000,
  actors: ['张三'],
  episodes: [1, 2, 3, 5].map((ep) => ({
    episode: ep,
    season: 1,
    url: '/api/library/file?path=' + encodeURIComponent(`tv/两京十五日 (2026)/Season 01/两京十五日 (2026) - S01E0${ep}.mp4`),
    outputPath: `tv/两京十五日 (2026)/Season 01/两京十五日 (2026) - S01E0${ep}.mp4`,
    size: 10,
    title: ep === 1 ? '第一回' : undefined,
  })),
});

const VARIETY = item({
  id: 'variety:某综艺 (2026)',
  kind: 'variety',
  title: '某综艺',
  year: '2026',
  updatedAt: 3000,
  episodes: [
    { episode: 1, season: 1, url: '/api/library/file?path=v', outputPath: 'variety/a.mp4', size: 1 },
  ],
});

describe('filterLibraryBrowseItems', () => {
  const items = [MOVIE, TV, VARIETY];

  it('按类型筛选（all 返回全部）', () => {
    expect(filterLibraryBrowseItems(items, 'all', '').map((i) => i.id)).toEqual([MOVIE.id, TV.id, VARIETY.id]);
    expect(filterLibraryBrowseItems(items, 'movie', '').map((i) => i.id)).toEqual([MOVIE.id]);
    expect(filterLibraryBrowseItems(items, 'tv', '').map((i) => i.id)).toEqual([TV.id]);
    expect(filterLibraryBrowseItems(items, 'variety', '').map((i) => i.id)).toEqual([VARIETY.id]);
  });

  it('按关键词匹配标题、年份、演员、类型、简介（忽略大小写与空白）', () => {
    expect(filterLibraryBrowseItems(items, 'all', ' 盗梦 ').map((i) => i.id)).toEqual([MOVIE.id]);
    expect(filterLibraryBrowseItems(items, 'all', '张三').map((i) => i.id)).toEqual([TV.id]);
    expect(filterLibraryBrowseItems(items, 'all', '科幻').map((i) => i.id)).toEqual([MOVIE.id]);
    expect(filterLibraryBrowseItems(items, 'all', '梦境').map((i) => i.id)).toEqual([MOVIE.id]);
    expect(filterLibraryBrowseItems(items, 'all', '2026').map((i) => i.id)).toEqual([TV.id, VARIETY.id]);
    expect(filterLibraryBrowseItems(items, 'all', '不存在')).toEqual([]);
  });

  it('空列表与 null 容错', () => {
    expect(filterLibraryBrowseItems([], 'all', 'x')).toEqual([]);
    expect(filterLibraryBrowseItems(null as unknown as LibraryBrowseItem[], 'all', 'x')).toEqual([]);
  });

  it('订阅筛选：只保留在库的订阅剧集，不受电影/综艺干扰', () => {
    const ids = new Set<string>([TV.id, VARIETY.id]);
    expect(filterLibraryBrowseItems(items, 'subscribed', '', ids).map((i) => i.id)).toEqual([TV.id, VARIETY.id]);
    // 关键词与订阅条件同时生效
    expect(filterLibraryBrowseItems(items, 'subscribed', '综艺', ids).map((i) => i.id)).toEqual([VARIETY.id]);
    // 没有订阅命中时返回空
    expect(filterLibraryBrowseItems(items, 'subscribed', '', new Set())).toEqual([]);
  });
});

describe('collectSubscribedItemIds / normalizeSubscriptionTitle', () => {
  it('片名归一化：去年份后缀、去非法字符、统一小写', () => {
    expect(normalizeSubscriptionTitle('两京十五日 (2026)')).toBe(normalizeSubscriptionTitle('两京十五日'));
    expect(normalizeSubscriptionTitle('两京十五日(2026)')).toBe('两京十五日');
    expect(normalizeSubscriptionTitle('  ')).toBe('');
    expect(normalizeSubscriptionTitle(undefined)).toBe('');
  });

  it('按片名或剧目录名匹配剧集/综艺，电影不参与订阅', () => {
    const movieSub = item({ id: 'movie:x', kind: 'movie', title: '某电影' });
    const ids = collectSubscribedItemIds(
      [MOVIE, TV, VARIETY, movieSub],
      [{ title: '两京十五日 (2026)' }, { title: '某综艺' }, { title: '某电影' }]
    );
    expect(ids.has(TV.id)).toBe(true);
    expect(ids.has(VARIETY.id)).toBe(true);
    expect(ids.has(MOVIE.id)).toBe(false);
    expect(ids.has(movieSub.id)).toBe(false);
  });

  it('无订阅或空输入时返回空集合', () => {
    expect(collectSubscribedItemIds([MOVIE, TV], []).size).toBe(0);
    expect(collectSubscribedItemIds([MOVIE, TV], null).size).toBe(0);
    expect(collectSubscribedItemIds([], [{ title: '两京十五日' }]).size).toBe(0);
  });
});

describe('countLibraryBrowseByKind', () => {
  it('统计各类型数量', () => {
    const counts = countLibraryBrowseByKind([MOVIE, TV, VARIETY, item({ id: 'x', kind: 'movie', title: 'x' })]);
    expect(counts).toEqual<Record<LibraryBrowseFilterKind, number>>({
      all: 4,
      movie: 2,
      tv: 1,
      variety: 1,
      subscribed: 0,
    });
  });

  it('订阅栏计数只算命中订阅的条目', () => {
    const ids = new Set<string>([TV.id]);
    const counts = countLibraryBrowseByKind([MOVIE, TV, VARIETY], ids);
    expect(counts.subscribed).toBe(1);
    expect(counts.all).toBe(3);
    expect(counts.tv).toBe(1);
  });
});

describe('describeEpisodeNumbers', () => {
  it('连续段合并，去重并升序', () => {
    expect(describeEpisodeNumbers([1, 2, 3, 5, 6, 9])).toBe('1-3, 5-6, 9');
    expect(describeEpisodeNumbers([3, 1, 2, 2])).toBe('1-3');
    expect(describeEpisodeNumbers([2])).toBe('2');
    expect(describeEpisodeNumbers([])).toBe('');
    expect(describeEpisodeNumbers([0, -1, Number.NaN])).toBe('');
  });
});

describe('formatEpisodeDuration / formatLibrarySize', () => {
  it('时长格式', () => {
    expect(formatEpisodeDuration(45)).toBe('45秒');
    expect(formatEpisodeDuration(125)).toBe('2分钟');
    expect(formatEpisodeDuration(3600)).toBe('1小时');
    expect(formatEpisodeDuration(4980)).toBe('1小时23分');
    expect(formatEpisodeDuration(undefined)).toBeUndefined();
    expect(formatEpisodeDuration(0)).toBeUndefined();
  });

  it('文件大小格式', () => {
    expect(formatLibrarySize(512)).toBe('512 B');
    expect(formatLibrarySize(1536)).toBe('1.5 KB');
    expect(formatLibrarySize(1024 * 1024 * 2.5)).toBe('2.5 MB');
    expect(formatLibrarySize(1024 * 1024 * 1024 * 1.2)).toBe('1.2 GB');
    expect(formatLibrarySize(1024 * 1024 * 1024 * 6.3)).toBe('6.3 GB');
    expect(formatLibrarySize(undefined)).toBeUndefined();
    expect(formatLibrarySize(0)).toBeUndefined();
  });
});

describe('sortLibraryBrowseItems', () => {
  it('最近更新倒序 / 按名称', () => {
    expect(sortLibraryBrowseItems([MOVIE, TV, VARIETY], 'updated').map((i) => i.id)).toEqual([
      TV.id,
      VARIETY.id,
      MOVIE.id,
    ]);
    // 名称排序按拼音（盗 dào 在 两 liǎng 之前）
    expect(sortLibraryBrowseItems([TV, MOVIE], 'title').map((i) => i.title)).toEqual(['盗梦空间', '两京十五日']);
  });
});

describe('buildLibraryWatchUrl', () => {
  it('电影：source=library，url 带文件地址，不带 ep', () => {
    const url = buildLibraryWatchUrl({
      kind: 'movie',
      title: '盗梦空间',
      episode: 1,
      url: MOVIE.episodes[0].url,
      index: 0,
    });
    const sp = new URL(url, 'http://localhost').searchParams;
    expect(url.startsWith('/watch?')).toBe(true);
    expect(sp.get('source')).toBe(LIBRARY_PLAYBACK_SOURCE_KEY);
    expect(sp.get('url')).toBe(MOVIE.episodes[0].url);
    expect(sp.get('id')).toBe(MOVIE.episodes[0].url);
    expect(sp.get('title')).toBe('盗梦空间');
    expect(sp.get('index')).toBe('0');
    expect(sp.get('ep')).toBeNull();
    expect(sp.get('sourceUrl')).toBe('https://library.local');
  });

  it('剧集：带 ep 集号；中文与特殊字符正确编码', () => {
    const rel = 'tv/两京十五日 (2026)/Season 01/两京十五日 (2026) - S01E02.mp4';
    const fileUrl = '/api/library/file?path=' + encodeURIComponent(rel);
    const url = buildLibraryWatchUrl({
      kind: 'tv',
      title: '两京十五日',
      season: 1,
      episode: 2,
      url: fileUrl,
      index: 1,
    });
    // 手动编码的 url 作为参数值会被 URLSearchParams 再编码一次，解析回来应与原值一致
    const parsed = new URL(url, 'http://localhost');
    expect(parsed.searchParams.get('url')).toBe(fileUrl);
    expect(parsed.searchParams.get('ep')).toBe('2');
    expect(parsed.searchParams.get('index')).toBe('1');
    expect(parsed.searchParams.get('title')).toBe('两京十五日');
    // 双编码后能还原出原相对路径
    expect(decodeURIComponent(parsed.searchParams.get('url')!)).toContain(rel);
  });
});

describe('libraryPlaybackTitle', () => {
  it('剧集多集拼第 N 集，电影/第 1 集不拼', () => {
    expect(libraryPlaybackTitle('两京十五日', 'tv', 3)).toBe('两京十五日 第3集');
    expect(libraryPlaybackTitle('两京十五日', 'tv', 1)).toBe('两京十五日');
    expect(libraryPlaybackTitle('盗梦空间', 'movie', 1)).toBe('盗梦空间');
    expect(libraryPlaybackTitle('盗梦空间', undefined, 2)).toBe('盗梦空间');
  });
});

describe('findLibraryBrowseItemByEpisodeUrl', () => {
  it('按当前集的文件地址反查所属条目', () => {
    const items = [MOVIE, TV, VARIETY];
    expect(findLibraryBrowseItemByEpisodeUrl(items, TV.episodes[2].url)?.id).toBe(TV.id);
    expect(findLibraryBrowseItemByEpisodeUrl(items, MOVIE.episodes[0].url)?.id).toBe(MOVIE.id);
    expect(findLibraryBrowseItemByEpisodeUrl(items, '/api/library/file?path=不存在')).toBeNull();
    expect(findLibraryBrowseItemByEpisodeUrl(items, undefined)).toBeNull();
    expect(findLibraryBrowseItemByEpisodeUrl([], TV.episodes[0].url)).toBeNull();
  });

  it('方案 C：转码 m3u8 地址带 exp/sig 也能按 path 反查到同一条目', () => {
    const transcoded = item({
      ...TV,
      episodes: [
        {
          ...TV.episodes[0],
          url:
            '/api/library/transcode.m3u8?path=' +
            encodeURIComponent('tv/两京十五日 (2026)/Season 01/两京十五日 (2026) - S01E01.mkv') +
            '&exp=1700000000000&sig=abc',
        },
        ...TV.episodes.slice(1),
      ],
    });
    const items = [MOVIE, transcoded, VARIETY];
    const signedUrl = transcoded.episodes[0].url;
    const otherSig =
      '/api/library/transcode.m3u8?path=' +
      encodeURIComponent('tv/两京十五日 (2026)/Season 01/两京十五日 (2026) - S01E01.mkv') +
      '&exp=1700000999999&sig=xyz';
    expect(findLibraryBrowseItemByEpisodeUrl(items, signedUrl)?.id).toBe(transcoded.id);
    expect(findLibraryBrowseItemByEpisodeUrl(items, otherSig)?.id).toBe(transcoded.id);
    expect(resolveLibraryEpisodeIndex(transcoded.episodes, { url: otherSig, hasIndex: false })).toBe(0);
    // 不同 path 不误判
    expect(
      findLibraryBrowseItemByEpisodeUrl(
        items,
        '/api/library/transcode.m3u8?path=' + encodeURIComponent('tv/别剧/S01E01.mkv') + '&exp=1&sig=x'
      )
    ).toBeNull();
  });

  it('isSameLibraryPlaybackUrl：直连与转码地址按 path 等价，非媒体库地址退回全等', () => {
    expect(
      isSameLibraryPlaybackUrl(
        '/api/library/file?path=' + encodeURIComponent('tv/a/S01E01.mkv'),
        '/api/library/transcode.m3u8?path=' + encodeURIComponent('tv/a/S01E01.mkv') + '&exp=1&sig=x'
      )
    ).toBe(true);
    expect(isSameLibraryPlaybackUrl('/api/library/file?path=a.mp4', '/api/library/file?path=a.mp4')).toBe(true);
    expect(isSameLibraryPlaybackUrl('/api/library/file?path=a.mp4', '/api/library/file?path=b.mp4')).toBe(false);
    expect(isSameLibraryPlaybackUrl('https://cdn/a.m3u8', 'https://cdn/a.m3u8')).toBe(true);
    expect(isSameLibraryPlaybackUrl('https://cdn/a.m3u8', 'https://cdn/b.m3u8')).toBe(false);
    expect(isSameLibraryPlaybackUrl(undefined, 'x')).toBe(false);
  });
});

describe('resolveLibraryEpisodeIndex', () => {
  const episodes = TV.episodes; // 集号 1/2/3/5，共 4 个下标

  it('显式 index 合法时以它为准（即使 url 指向别集）', () => {
    expect(resolveLibraryEpisodeIndex(episodes, { url: episodes[0].url, index: 2, hasIndex: true })).toBe(2);
    expect(resolveLibraryEpisodeIndex(episodes, { index: 0, hasIndex: true })).toBe(0);
  });

  it('缺 index 或 index 越界时按文件地址定位', () => {
    expect(resolveLibraryEpisodeIndex(episodes, { url: episodes[2].url, hasIndex: false })).toBe(2);
    expect(resolveLibraryEpisodeIndex(episodes, { url: episodes[1].url, index: 0, hasIndex: false })).toBe(1);
    // 越界的显式 index 会被夹到末尾，不会按 url 反查（换集后 URL 的 index 与 url 始终同步）
    expect(resolveLibraryEpisodeIndex(episodes, { url: episodes[0].url, index: 99, hasIndex: true })).toBe(3);
    expect(resolveLibraryEpisodeIndex(episodes, { index: -3, hasIndex: true })).toBe(0);
  });

  it('空白/越界容错', () => {
    expect(resolveLibraryEpisodeIndex([], { url: 'x', index: 2, hasIndex: true })).toBe(0);
    expect(resolveLibraryEpisodeIndex(episodes, { url: '不存在', index: 1, hasIndex: false })).toBe(1);
    expect(resolveLibraryEpisodeIndex(episodes, { url: '不存在' })).toBe(0);
  });
});

describe('isLibraryLocalPosterUrl', () => {
  it('只把本地封面路由识别为本地（外链封面走代理）', () => {
    expect(isLibraryLocalPosterUrl(`${LIBRARY_POSTER_ROUTE}?path=tv%2Fa%2Fposter.jpg`)).toBe(true);
    // 豆瓣封面经本站代理（/api/library/douban/cover?url=...）同属本地鉴权路由
    expect(
      isLibraryLocalPosterUrl('/api/library/douban/cover?url=' + encodeURIComponent('https://img3.doubanio.com/a.jpg'))
    ).toBe(true);
    expect(isLibraryLocalPosterUrl('https://img.example.com/a.jpg')).toBe(false);
    expect(isLibraryLocalPosterUrl(undefined)).toBe(false);
  });
});

describe('normalizeLibraryBrowseResponse', () => {
  it('缺失字段补默认值', () => {
    const r = normalizeLibraryBrowseResponse({
      enabled: true,
      items: [{ id: 'a', kind: 'tv', title: 'x' }],
      scannedAt: 123,
    });
    expect(r.enabled).toBe(true);
    expect(r.scannedAt).toBe(123);
    expect(r.items[0]).toMatchObject({ actors: [], genres: [], episodes: [], size: 0 });

    expect(normalizeLibraryBrowseResponse(null)).toEqual({ enabled: false, items: [], scannedAt: 0 });
    // 后台自动匹配标记：仅 true 时带出
    expect(
      normalizeLibraryBrowseResponse({ enabled: true, items: [], scannedAt: 1, autoMatching: true }).autoMatching
    ).toBe(true);
    expect(normalizeLibraryBrowseResponse({ enabled: true, items: [], scannedAt: 1 }).autoMatching).toBeUndefined();
  });
});


describe('groupLibraryEpisodesBySeason（多季分组）', () => {
  const ep = (season: number, episode: number, seasonDir?: string) => ({
    episode,
    season,
    url: `/api/library/file?path=s${season}e${episode}`,
    outputPath: `tv/x/s${season}e${episode}.mp4`,
    size: 10,
    ...(seasonDir !== undefined ? { seasonDir } : {}),
  });

  it('按季升序分组、组标题用季目录名、组内保留全局下标', () => {
    const episodes = [
      ep(1, 2, '老友记第1季'),
      ep(1, 1, '老友记第1季'),
      ep(2, 2, '老友记第2季'),
      ep(2, 1, '老友记第2季'),
    ];
    const groups = groupLibraryEpisodesBySeason(episodes);
    expect(groups.map((g) => g.key)).toEqual([1, 2]);
    expect(groups.map((g) => g.title)).toEqual(['老友记第1季', '老友记第2季']);
    expect(groups[0].episodes.map((x) => x.index)).toEqual([0, 1]);
    expect(groups[1].episodes.map((x) => x.index)).toEqual([2, 3]);
    // 全局下标回指原始 episodes 数组，选集/播放定位不变
    expect(groups[1].episodes[0].index).toBe(2);
    expect(episodes[groups[1].episodes[0].index].episode).toBe(2);
    expect(shouldShowSeasonGroups(groups)).toBe(true);
  });

  it('输入无序时仍按季号升序分组；组内保持传入顺序', () => {
    const episodes = [ep(3, 1, 'S03'), ep(1, 1, 'S01'), ep(2, 1, 'S02'), ep(1, 2, 'S01')];
    const groups = groupLibraryEpisodesBySeason(episodes);
    expect(groups.map((g) => g.title)).toEqual(['S01', 'S02', 'S03']);
    expect(groups[0].episodes.map((x) => x.ep)).toMatchObject([{ episode: 1 }, { episode: 2 }]);
    expect(groups[0].episodes.map((x) => x.index)).toEqual([1, 3]);
  });

  it('缺失季目录名回退「第 N 季」；同季多个目录名取最短', () => {
    const groups = groupLibraryEpisodesBySeason([
      ep(1, 1),
      ep(1, 2, '生活大爆炸 第一季[全17集][中文字幕].The.Big.Bang.Theory.2007'),
      ep(1, 3, '生活大爆炸第01季'),
      ep(2, 1),
    ]);
    expect(groups[0].title).toBe('生活大爆炸第01季');
    const noDir = ep(2, 1);
    delete (noDir as { seasonDir?: string }).seasonDir;
    expect(groupLibraryEpisodesBySeason([noDir])[0].title).toBe('第 2 季');
  });

  it('单季时 shouldShowSeasonGroups 返回 false（仍平铺）', () => {
    const groups = groupLibraryEpisodesBySeason([ep(1, 1, 'Season 01'), ep(1, 2, 'Season 01')]);
    expect(groups).toHaveLength(1);
    expect(shouldShowSeasonGroups(groups)).toBe(false);
    expect(groupLibraryEpisodesBySeason([])).toEqual([]);
  });

  it('normalizeLibraryBrowseResponse：seasonDir 去空白保留、空串剔除', () => {
    const r = normalizeLibraryBrowseResponse({
      enabled: true,
      items: [
        {
          id: 'tv:x',
          kind: 'tv',
          title: 'x',
          episodes: [
            { episode: 1, season: 1, seasonDir: ' 老友记第1季 ', url: 'u1', outputPath: 'p1', size: 1 },
            { episode: 2, season: 1, seasonDir: '   ', url: 'u2', outputPath: 'p2', size: 1 },
            { episode: 3, season: 1, url: 'u3', outputPath: 'p3', size: 1 },
          ],
        },
      ],
      scannedAt: 1,
    });
    const eps = r.items[0].episodes;
    expect(eps[0].seasonDir).toBe('老友记第1季');
    expect('seasonDir' in eps[1]).toBe(false);
    expect('seasonDir' in eps[2]).toBe(false);
  });
});
