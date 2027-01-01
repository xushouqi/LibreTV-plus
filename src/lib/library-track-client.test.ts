import { describe, expect, it } from 'vitest';
import {
  SUBTITLE_OFF_VALUE,
  alignSubtitleSelectionWithUrl,
  buildAudioChoices,
  buildLibrarySubtitleUrl,
  buildLibraryTracksUrl,
  buildSubtitleChoices,
  burnSubStreamFromUrl,
  burnSubtitleStreamOf,
  clampSubtitleOffset,
  escapeSettingHtml,
  extractLibrarySignParams,
  resolveAudioOrdinal,
  resolveSubtitleId,
  withAudioOrdinalInUrl,
  withBurnSubStreamInUrl,
} from './library-track-client';
import type { LibrarySubtitleTrackItem } from './library-tracks';

describe('extractLibrarySignParams', () => {
  it('直连 file 与转码 m3u8 都能取 path/exp/sig', () => {
    expect(extractLibrarySignParams('/api/library/file?path=movies%2Fa.mp4&exp=1&sig=x')).toEqual({
      relPath: 'movies/a.mp4',
      exp: '1',
      sig: 'x',
    });
    expect(
      extractLibrarySignParams('https://tv.example.com/api/library/transcode.m3u8?path=tv%2Fb.mkv&exp=2&sig=y&audio=1')
    ).toEqual({ relPath: 'tv/b.mkv', exp: '2', sig: 'y' });
  });
  it('非媒体库地址或无 path 返回 null', () => {
    expect(extractLibrarySignParams('/api/library/file?exp=1')).toBeNull();
    expect(extractLibrarySignParams('/api/proxy?url=x')).toBeNull();
    expect(extractLibrarySignParams('https://cdn/x.m3u8?path=a')).toBeNull();
    expect(extractLibrarySignParams('')).toBeNull();
    expect(extractLibrarySignParams(null)).toBeNull();
  });
});

describe('buildLibraryTracksUrl', () => {
  it('带 path 且复用 exp/sig', () => {
    const url = buildLibraryTracksUrl('/api/library/transcode.m3u8?path=tv%2Fb.mkv&exp=2&sig=y');
    expect(url).toBe('/api/library/tracks?path=tv%2Fb.mkv&exp=2&sig=y');
  });
  it('无签名时只带 path', () => {
    expect(buildLibraryTracksUrl('/api/library/file?path=movies%2Fa.mp4')).toBe(
      '/api/library/tracks?path=movies%2Fa.mp4'
    );
  });
  it('非媒体库地址返回 null', () => {
    expect(buildLibraryTracksUrl('/api/proxy?url=x')).toBeNull();
  });
});

describe('buildLibrarySubtitleUrl', () => {
  it('带 path/sub 与可选签名', () => {
    expect(buildLibrarySubtitleUrl('movies/a.mkv', 'f:a.chs.srt', '1', 'sig')).toBe(
      '/api/library/subtitle?path=movies%2Fa.mkv&sub=f%3Aa.chs.srt&exp=1&sig=sig'
    );
    expect(buildLibrarySubtitleUrl('movies/a.mkv', 'e:3', null, null)).toBe(
      '/api/library/subtitle?path=movies%2Fa.mkv&sub=e%3A3'
    );
  });
});

describe('buildSubtitleChoices', () => {
  const subs = [
    { id: 'f:a.chs.srt', kind: 'external' as const, format: 'srt', formatLabel: 'SRT', languageLabel: '简体中文', isDefault: false, isForced: false, bitmap: false, supported: true, label: '简体中文 · SRT' },
    { id: 'e:4', kind: 'embedded' as const, format: 'hdmv_pgs_subtitle', formatLabel: 'PGS', isDefault: false, isForced: false, bitmap: true, supported: true, label: '日语 · PGS（图片字幕 · 烧录）' },
  ];
  it('首项关闭字幕，选中项标 default，位图项可正常选择', () => {
    const off = buildSubtitleChoices(subs, '');
    expect(off[0]).toMatchObject({ value: SUBTITLE_OFF_VALUE, html: '关闭字幕', default: true });
    expect(off).toHaveLength(3);
    expect(off[1]).toMatchObject({ value: 'f:a.chs.srt', default: false });
    expect(off[1].disabled).toBeUndefined();
    expect(off[2].disabled).toBeUndefined();
    expect(off[2].html).toContain('烧录');

    const on = buildSubtitleChoices(subs, 'f:a.chs.srt');
    expect(on[0].default).toBe(false);
    expect(on[1].default).toBe(true);

    const bit = buildSubtitleChoices(subs, 'e:4');
    expect(bit[2].default).toBe(true);
    // 旧服务端仍返回 supported=false 的异常项时才 disabled
    const legacy = buildSubtitleChoices([{ ...subs[1], supported: false }], '');
    expect(legacy[1].disabled).toBe(true);
  });
  it('空清单只有关闭字幕', () => {
    expect(buildSubtitleChoices(null, 'x')).toHaveLength(1);
  });
});

describe('buildAudioChoices / resolveAudioOrdinal', () => {
  const audio = [
    { ordinal: 0, index: 1, codec: 'ac3', codecLabel: 'AC-3', isDefault: true, label: '中文 · AC-3 · 5.1' },
    { ordinal: 1, index: 2, codec: 'aac', codecLabel: 'AAC', isDefault: false, label: '英语 · AAC · 立体声' },
  ];
  it('选择项按 ordinal 标记 default', () => {
    const choices = buildAudioChoices(audio, 1);
    expect(choices).toHaveLength(2);
    expect(choices[0]).toMatchObject({ value: '0', default: false });
    expect(choices[1]).toMatchObject({ value: '1', default: true });
  });
  it('无效选择回退默认音轨或第 0 路', () => {
    expect(resolveAudioOrdinal(audio, 1)).toBe(1);
    expect(resolveAudioOrdinal(audio, 9)).toBe(0);
    expect(resolveAudioOrdinal(audio, null)).toBe(0);
    expect(resolveAudioOrdinal([], 1)).toBe(0);
    expect(resolveAudioOrdinal([{ ...audio[1] }, { ...audio[0], ordinal: 2 }], null)).toBe(2);
  });
});

describe('resolveSubtitleId', () => {
  const subs = [
    { id: 'f:a.chs.srt', kind: 'external' as const, format: 'srt', formatLabel: 'SRT', isDefault: false, isForced: false, bitmap: false, supported: true, label: 'x' },
    { id: 'e:4', kind: 'embedded' as const, format: 'pgs', formatLabel: 'PGS', isDefault: false, isForced: false, bitmap: true, supported: true, label: 'y' },
  ];
  it('有效返回原 id（含位图字幕），未选/不存在返回空串', () => {
    expect(resolveSubtitleId(subs, 'f:a.chs.srt')).toBe('f:a.chs.srt');
    expect(resolveSubtitleId(subs, 'e:4')).toBe('e:4');
    expect(resolveSubtitleId(subs, 'nope')).toBe('');
    expect(resolveSubtitleId(subs, null)).toBe('');
    // 旧服务端 supported=false 的项仍不可选
    expect(resolveSubtitleId([{ ...subs[1], supported: false }], 'e:4')).toBe('');
  });
});

describe('clampSubtitleOffset', () => {
  it('夹到 -10..10 并保留 1 位小数', () => {
    expect(clampSubtitleOffset(12)).toBe(10);
    expect(clampSubtitleOffset(-13)).toBe(-10);
    expect(clampSubtitleOffset(0.26)).toBe(0.3);
    expect(clampSubtitleOffset(NaN)).toBe(0);
    expect(clampSubtitleOffset(1.5)).toBe(1.5);
  });
});

describe('escapeSettingHtml', () => {
  it('转义 HTML 特殊字符，普通文本保持不变', () => {
    expect(escapeSettingHtml('中文 · AC-3 · 5.1')).toBe('中文 · AC-3 · 5.1');
    expect(escapeSettingHtml('<img onerror="x">&\'')).toBe('&lt;img onerror=&quot;x&quot;&gt;&amp;&#39;');
    expect(escapeSettingHtml(null)).toBe('');
  });
});

describe('withAudioOrdinalInUrl', () => {
  it('切 0 去 audio 参数；切 >0 加 audio 参数；保留 exp/sig/path', () => {
    const base = '/api/library/transcode.m3u8?path=tv%2Fb.mkv&exp=2&sig=y';
    expect(withAudioOrdinalInUrl(base, 1)).toBe(
      '/api/library/transcode.m3u8?path=tv%2Fb.mkv&exp=2&sig=y&audio=1'
    );
    const withAudio = `${base}&audio=1`;
    expect(withAudioOrdinalInUrl(withAudio, 0)).toBe(base);
    expect(withAudioOrdinalInUrl(withAudio, 2)).toContain('audio=2');
  });
  it('非转码列表地址返回 null', () => {
    expect(withAudioOrdinalInUrl('/api/library/file?path=a.mp4', 1)).toBeNull();
    expect(withAudioOrdinalInUrl('/api/proxy?url=x', 1)).toBeNull();
    expect(withAudioOrdinalInUrl(null, 1)).toBeNull();
  });
});

describe('位图字幕烧录地址（burn helpers）', () => {
  it('burnSubtitleStreamOf 只认位图内嵌字幕', () => {
    expect(burnSubtitleStreamOf({ id: 'e:4', bitmap: true })).toBe(4);
    expect(burnSubtitleStreamOf({ id: 'e:4', bitmap: false })).toBeNull();
    expect(burnSubtitleStreamOf({ id: 'f:a.sup', bitmap: true })).toBeNull();
    expect(burnSubtitleStreamOf(null)).toBeNull();
  });
  it('withBurnSubStreamInUrl 设置/删除 sub 并保留其余参数', () => {
    const base = '/api/library/transcode.m3u8?path=tv%2Fb.mkv&exp=2&sig=y';
    expect(withBurnSubStreamInUrl(base, 4)).toBe(
      '/api/library/transcode.m3u8?path=tv%2Fb.mkv&exp=2&sig=y&sub=4'
    );
    const withAudio = `${base}&audio=1&sub=4`;
    expect(withBurnSubStreamInUrl(withAudio, 2)).toContain('audio=1');
    expect(withBurnSubStreamInUrl(withAudio, 2)).toContain('sub=2');
    expect(withBurnSubStreamInUrl(withAudio, null)).toBe(
      '/api/library/transcode.m3u8?path=tv%2Fb.mkv&exp=2&sig=y&audio=1'
    );
    expect(withBurnSubStreamInUrl('/api/library/file?path=a.mp4', 1)).toBeNull();
    expect(withBurnSubStreamInUrl(null, 1)).toBeNull();
  });
  it('burnSubStreamFromUrl 解析 sub 参数', () => {
    expect(burnSubStreamFromUrl('/api/library/transcode.m3u8?path=a&sub=3')).toBe(3);
    expect(burnSubStreamFromUrl('/api/library/transcode.m3u8?path=a')).toBeNull();
    expect(burnSubStreamFromUrl('/api/library/transcode.m3u8?path=a&sub=x')).toBeNull();
  });
  it('alignSubtitleSelectionWithUrl 以地址 sub 为准对齐字幕选择', () => {
    const sub = (
      id: string,
      bitmap: boolean
    ): LibrarySubtitleTrackItem => ({
      id,
      kind: id.startsWith('f:') ? 'external' : 'embedded',
      format: bitmap ? 'hdmv_pgs_subtitle' : 'subrip',
      formatLabel: bitmap ? 'PGS' : 'SRT',
      isDefault: false,
      isForced: false,
      label: id,
      bitmap,
      supported: true,
    });
    const subs = [sub('f:a.srt', false), sub('e:4', true), sub('e:5', true)];
    expect(alignSubtitleSelectionWithUrl(subs, '', '/x/api/library/transcode.m3u8?path=a&sub=4')).toEqual({
      subtitleId: 'e:4',
      burnSubStream: 4,
    });
    expect(alignSubtitleSelectionWithUrl(subs, 'e:4', '/x/api/library/transcode.m3u8?path=a')).toEqual({
      subtitleId: '',
      burnSubStream: null,
    });
    expect(alignSubtitleSelectionWithUrl(subs, 'f:a.srt', '/x/api/library/transcode.m3u8?path=a')).toEqual({
      subtitleId: 'f:a.srt',
      burnSubStream: null,
    });
    expect(alignSubtitleSelectionWithUrl(subs, '', '/x/api/library/transcode.m3u8?path=a&sub=9')).toEqual({
      subtitleId: '',
      burnSubStream: 9,
    });
  });
});
