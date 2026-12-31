import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getEnvLiveSources } from './env-live-sources';

describe('getEnvLiveSources', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    process.env.DEFAULT_LIVE_SOURCES = undefined;
    vi.restoreAllMocks();
  });

  it('未配置时返回空数组', () => {
    process.env.DEFAULT_LIVE_SOURCES = '';
    expect(getEnvLiveSources()).toEqual([]);
  });

  it('按序生成 key，前缀为 envlive3_（升级前缀使调整后的预置源对所有客户端重新自动启用）', () => {
    process.env.DEFAULT_LIVE_SOURCES = JSON.stringify([
      { name: 'zbds 国内直播', url: 'https://live.zbds.top/tv/iptv4.m3u/' },
      { name: 'iptv-org 中国', url: 'https://iptv-org.github.io/iptv/countries/cn.m3u', epg: ' https://epg.example.com/e.xml ' },
    ]);

    expect(getEnvLiveSources()).toEqual([
      {
        key: 'envlive3_0',
        name: 'zbds 国内直播',
        url: 'https://live.zbds.top/tv/iptv4.m3u',
        epg: undefined,
      },
      {
        key: 'envlive3_1',
        name: 'iptv-org 中国',
        url: 'https://iptv-org.github.io/iptv/countries/cn.m3u',
        epg: 'https://epg.example.com/e.xml',
      },
    ]);
  });

  it('所有 key 前缀必须是 envlive3_，不得回退到旧前缀 envlive2_/envlive_', () => {
    process.env.DEFAULT_LIVE_SOURCES = JSON.stringify([
      { name: 'A', url: 'https://a.example.com/a.m3u' },
      { name: 'B', url: 'https://b.example.com/b.m3u' },
      { name: 'C', url: 'https://c.example.com/c.m3u' },
    ]);

    const keys = getEnvLiveSources().map((s) => s.key);
    expect(keys).toEqual(['envlive3_0', 'envlive3_1', 'envlive3_2']);
    expect(keys.every((k) => k.startsWith('envlive3_'))).toBe(true);
    expect(keys.some((k) => k.startsWith('envlive2_') || k.startsWith('envlive_'))).toBe(false);
  });

  it('解析失败时告警并整体忽略', () => {
    process.env.DEFAULT_LIVE_SOURCES = '{not json';
    expect(getEnvLiveSources()).toEqual([]);
    expect(console.warn).toHaveBeenCalled();
  });
});
