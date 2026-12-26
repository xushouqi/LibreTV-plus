import { describe, expect, it } from 'vitest';
import { MAX_LIBRARY_BATCH_EPISODES, resolveLibraryEpisodes } from './library-client';

describe('resolveLibraryEpisodes', () => {
  it('单集：取下标 (集号-1) 对应的地址，集号夹到 >=1', () => {
    const urls = ['https://cdn.example.com/1.m3u8', 'https://cdn.example.com/2.m3u8', 'https://cdn.example.com/3.m3u8'];
    expect(
      resolveLibraryEpisodes({
        mode: 'current',
        episode: 2,
        startEpisode: 1,
        endEpisode: 3,
        episodeUrls: urls,
      })
    ).toEqual({ mode: 'current', episodes: [{ episode: 2, url: urls[1] }], skipped: [] });

    // 集号 0 / 负数 一律按 1 处理
    expect(
      resolveLibraryEpisodes({ mode: 'current', episode: 0, startEpisode: 1, endEpisode: 3, episodeUrls: urls })
        .episodes[0]
    ).toEqual({ episode: 1, url: urls[0] });
  });

  it('单集：改集号越界时回退 fallbackUrl（重编号场景），地址都不可用则返回空 url', () => {
    const urls = ['https://cdn.example.com/1.m3u8'];
    // 用户手动把集号改成 9，列表里没有第 9 集地址 → 回退当前集地址，集号保留 9
    expect(
      resolveLibraryEpisodes({
        mode: 'current',
        episode: 9,
        startEpisode: 1,
        endEpisode: 1,
        episodeUrls: urls,
        fallbackUrl: 'https://cdn.example.com/current.m3u8',
      })
    ).toEqual({ mode: 'current', episodes: [{ episode: 9, url: 'https://cdn.example.com/current.m3u8' }], skipped: [] });

    expect(
      resolveLibraryEpisodes({ mode: 'current', episode: 9, startEpisode: 1, endEpisode: 1, episodeUrls: [] })
    ).toEqual({ mode: 'current', episodes: [{ episode: 9, url: '' }], skipped: [] });
  });

  it('单集：fallbackUrl 不是 http/https 时视为不可用', () => {
    expect(
      resolveLibraryEpisodes({
        mode: 'current',
        episode: 1,
        startEpisode: 1,
        endEpisode: 1,
        episodeUrls: [],
        fallbackUrl: 'javascript:alert(1)',
      }).episodes[0].url
    ).toBe('');
  });

  it('全集：范围 1..N，按集号升序，跳过缺失/非法地址并列出集号', () => {
    const urls = [
      'https://cdn.example.com/1.m3u8',
      '', // 第 2 集缺地址
      'https://cdn.example.com/3.m3u8',
      'ftp://cdn.example.com/4.m3u8', // 第 4 集非法协议
      'https://cdn.example.com/5.m3u8',
    ];
    const r = resolveLibraryEpisodes({
      mode: 'all',
      episode: 1,
      startEpisode: 1,
      endEpisode: 5,
      episodeUrls: urls,
    });
    expect(r.mode).toBe('all');
    expect(r.episodes).toEqual([
      { episode: 1, url: urls[0] },
      { episode: 3, url: urls[2] },
      { episode: 5, url: urls[4] },
    ]);
    expect(r.skipped).toEqual([2, 4]);
  });

  it('全集：起止越界自动夹到 [1, N]，颠倒时自动交换', () => {
    const urls = ['https://a.com/1', 'https://a.com/2', 'https://a.com/3'];
    // 起点 0、终点 99 → 1..3
    expect(
      resolveLibraryEpisodes({ mode: 'all', episode: 1, startEpisode: 0, endEpisode: 99, episodeUrls: urls })
        .episodes.map((e) => e.episode)
    ).toEqual([1, 2, 3]);
    // 起止颠倒：5 / 2 → 2..3（5 被夹到 3）
    expect(
      resolveLibraryEpisodes({ mode: 'all', episode: 1, startEpisode: 5, endEpisode: 2, episodeUrls: urls })
        .episodes.map((e) => e.episode)
    ).toEqual([2, 3]);
    // 起止颠倒：3 / 1 → 1..3
    expect(
      resolveLibraryEpisodes({ mode: 'all', episode: 1, startEpisode: 3, endEpisode: 1, episodeUrls: urls })
        .episodes.map((e) => e.episode)
    ).toEqual([1, 2, 3]);
  });

  it('全集：空列表返回空结果（调用方据此提示没有可用地址）', () => {
    expect(
      resolveLibraryEpisodes({ mode: 'all', episode: 1, startEpisode: 1, endEpisode: 10, episodeUrls: [] })
    ).toEqual({ mode: 'all', episodes: [], skipped: [] });
  });

  it('全集：列表长度超过批量上限时上游可据 MAX_LIBRARY_BATCH_EPISODES 拦截', () => {
    const urls = Array.from({ length: MAX_LIBRARY_BATCH_EPISODES + 5 }, (_, i) => `https://a.com/${i + 1}.m3u8`);
    const r = resolveLibraryEpisodes({
      mode: 'all',
      episode: 1,
      startEpisode: 1,
      endEpisode: urls.length,
      episodeUrls: urls,
    });
    expect(r.episodes).toHaveLength(MAX_LIBRARY_BATCH_EPISODES + 5);
    expect(r.episodes.length > MAX_LIBRARY_BATCH_EPISODES).toBe(true);
  });
});
