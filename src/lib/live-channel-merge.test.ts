import { describe, expect, it } from 'vitest';
import {
  channelHasUrl,
  channelIdentityKey,
  channelUrls,
  isJunkChannel,
  mergeChannels,
  type LiveChannelItem,
} from './live-channel-merge';

const ch = (over: Partial<LiveChannelItem> & { name: string; url: string }): LiveChannelItem => ({
  id: over.id ?? over.url,
  ...over,
});

describe('channelIdentityKey', () => {
  it('忽略画质后缀、括号补充信息与分隔符', () => {
    expect(channelIdentityKey('CCTV-1 HD (1080p)')).toBe('cctv1');
    expect(channelIdentityKey('CCTV-1 [Geo-blocked]')).toBe('cctv1');
    expect(channelIdentityKey('CCTV1')).toBe('cctv1');
    expect(channelIdentityKey('Beijing Satellite TV HD (2160p)')).toBe(channelIdentityKey('Beijing Satellite TV [Not 24/7]'));
  });

  it('加号保留：CCTV-5 与 CCTV-5+ 不混并', () => {
    expect(channelIdentityKey('CCTV-5+ (1080p)')).toBe('cctv5+');
    expect(channelIdentityKey('CCTV-5')).toBe('cctv5');
    expect(channelIdentityKey('CCTV-5+')).not.toBe(channelIdentityKey('CCTV-5'));
    // CCTV+ 1 与 CCTV-1 也不能混并
    expect(channelIdentityKey('CCTV+ 1 (600p)')).not.toBe(channelIdentityKey('CCTV-1 (720p)'));
  });

  it('4K 属于频道身份，不当作画质后缀剥离', () => {
    expect(channelIdentityKey('东方卫视4K')).not.toBe(channelIdentityKey('东方卫视'));
    expect(channelIdentityKey('CCTV-4K HD (1080p)')).toBe('cctv4k');
  });
});

describe('isJunkChannel', () => {
  it('识别推广占位条目', () => {
    expect(isJunkChannel('支持作者')).toBe(true);
    expect(isJunkChannel('请收藏本站')).toBe(true);
    expect(isJunkChannel('CCTV1')).toBe(false);
  });
});

describe('mergeChannels', () => {
  it('跨源同名频道合并为多线路，首条为主线路并保留 EPG', () => {
    const merged = mergeChannels([
      ch({ name: 'CCTV3', url: 'https://a/3.m3u8', group: '央视频道', epg: 'https://epg/a.xml', sourceUrl: 'https://a/list.m3u' }),
      ch({ name: 'CCTV-3 (720p)', url: 'https://b/3.m3u8', group: 'General', epg: 'https://epg/b.xml', sourceUrl: 'https://b/list.m3u' }),
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0].url).toBe('https://a/3.m3u8');
    expect(merged[0].epg).toBe('https://epg/a.xml');
    expect(merged[0].lines?.map((l) => l.url)).toEqual(['https://a/3.m3u8', 'https://b/3.m3u8']);
  });

  it('同源内画质变体（720p / HD 1080p）合并为多线路', () => {
    const merged = mergeChannels([
      ch({ name: 'CCTV-1 (720p)', url: 'u1' }),
      ch({ name: 'CCTV-9 (576i)', url: 'u2' }),
      ch({ name: 'CCTV-1 HD (1080p)', url: 'u3' }),
    ]);
    expect(merged).toHaveLength(2);
    const cctv1 = merged.find((c) => c.name === 'CCTV-1 (720p)')!;
    expect(cctv1.lines?.map((l) => l.url)).toEqual(['u1', 'u3']);
  });

  it('不同频道但名称相近不误合并', () => {
    const merged = mergeChannels([
      ch({ name: 'CCTV-4 Asia', url: 'u1' }),
      ch({ name: 'CCTV-4 Europe', url: 'u2' }),
      ch({ name: 'CCTV-5', url: 'u3' }),
      ch({ name: 'CCTV-5+', url: 'u4' }),
      ch({ name: '东方卫视', url: 'u5' }),
      ch({ name: '东方卫视4K', url: 'u6' }),
    ]);
    expect(merged).toHaveLength(6);
  });

  it('重复 URL 只保留首次出现，不产生重复线路', () => {
    const merged = mergeChannels([
      ch({ name: '湖南卫视', url: 'same' }),
      ch({ name: '湖南卫视 HD', url: 'same' }),
      ch({ name: '湖南卫视', url: 'other' }),
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0].lines?.map((l) => l.url)).toEqual(['same', 'other']);
  });

  it('过滤推广占位类伪频道', () => {
    const merged = mergeChannels([
      ch({ name: '支持作者', url: 'https://vd2.bdstatic.com/x.mp4', group: '央视频道' }),
      ch({ name: 'CCTV1', url: 'u1' }),
    ]);
    expect(merged.map((c) => c.name)).toEqual(['CCTV1']);
  });

  it('推广条目被过滤后，同 URL 若以正常台名再次出现仍保留；空台名不互相合并', () => {
    const merged = mergeChannels([
      ch({ name: '支持作者', url: 'dup' }),
      ch({ name: '', url: 'dup' }),
      ch({ name: '', url: 'u2' }),
    ]);
    expect(merged.map((c) => c.url)).toEqual(['dup', 'u2']);
  });
});

describe('channelHasUrl / channelUrls', () => {
  it('多线路频道任一线路都算当前播放', () => {
    const c = ch({ name: 'A', url: 'u1', lines: [{ url: 'u1' }, { url: 'u2' }] });
    expect(channelHasUrl(c, 'u1')).toBe(true);
    expect(channelHasUrl(c, 'u2')).toBe(true);
    expect(channelHasUrl(c, 'u3')).toBe(false);
    expect(channelUrls(c)).toEqual(['u1', 'u2']);
  });

  it('未合并的单线路频道回退到自身 url', () => {
    const c = ch({ name: 'A', url: 'u1' });
    expect(channelUrls(c)).toEqual(['u1']);
  });
});
