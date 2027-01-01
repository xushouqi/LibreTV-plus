import { describe, expect, it } from 'vitest';
import {
  audioChannelsLabel,
  audioCodecLabel,
  buildAudioTrackItems,
  buildAudioTrackLabel,
  buildEmbeddedSubtitleItems,
  buildExternalSubtitleItems,
  mergeSubtitleTracks,
} from './library-tracks';

describe('音轨标签', () => {
  it('编码与声道展示名', () => {
    expect(audioCodecLabel('ac3')).toBe('AC-3');
    expect(audioCodecLabel('eac3')).toBe('E-AC-3');
    expect(audioCodecLabel('dts')).toBe('DTS');
    expect(audioCodecLabel('aac')).toBe('AAC');
    expect(audioCodecLabel('weird')).toBe('WEIRD');
    expect(audioCodecLabel(undefined)).toBe('');
    expect(audioChannelsLabel(2)).toBe('立体声');
    expect(audioChannelsLabel(1)).toBe('单声道');
    expect(audioChannelsLabel(6)).toBe('5.1');
    expect(audioChannelsLabel(8)).toBe('7.1');
    expect(audioChannelsLabel(4)).toBe('4 声道');
    expect(audioChannelsLabel(6, '5.1(side)')).toBe('5.1');
    expect(audioChannelsLabel(undefined)).toBe('');
  });

  it('语言/标题 + 技术信息；多音轨标默认', () => {
    const label = buildAudioTrackLabel(
      { index: 1, ordinal: 0, codec: 'ac3', channels: 6, language: 'chi', isDefault: true },
      2
    );
    expect(label).toContain('中文');
    expect(label).toContain('AC-3');
    expect(label).toContain('5.1');
    expect(label).toContain('默认');
    // 单音轨不标默认
    expect(buildAudioTrackLabel({ index: 1, ordinal: 0, codec: 'aac', channels: 2, language: 'eng' }, 1)).toBe(
      '英语 · AAC · 立体声'
    );
    // 标题优先于语言名
    const t = buildAudioTrackLabel({ index: 2, ordinal: 1, codec: 'aac', channels: 2, language: 'chi', title: '国语配音' }, 2);
    expect(t).toContain('国语配音');
    expect(t).not.toContain('中文');
    // 无任何信息兜底
    expect(buildAudioTrackLabel({ index: 3, ordinal: 0 }, 1)).toBe('默认音轨');
    expect(buildAudioTrackLabel({ index: 3, ordinal: 2 }, 3)).toBe('音轨 3');
  });

  it('buildAudioTrackItems 带上 playbackUrl 回调', () => {
    const items = buildAudioTrackItems(
      [
        { index: 1, ordinal: 0, codec: 'ac3', channels: 6, language: 'chi', isDefault: true },
        { index: 2, ordinal: 1, codec: 'aac', channels: 2, language: 'eng' },
      ],
      (ordinal) => `/api/library/transcode.m3u8?path=a&audio=${ordinal}`.replace('&audio=0', '')
    );
    expect(items).toHaveLength(2);
    expect(items[0].ordinal).toBe(0);
    expect(items[1].ordinal).toBe(1);
    expect(items[0].playbackUrl).not.toContain('audio=');
    expect(items[1].playbackUrl).toContain('audio=1');
    expect(items[0].codecLabel).toBe('AC-3');
    expect(items[0].languageLabel).toBe('中文');
  });
});

describe('字幕清单条目', () => {
  it('内嵌：文本类 supported，位图类 2.25.31 起也 supported 并标烧录、带烧录地址', () => {
    const items = buildEmbeddedSubtitleItems(
      [
        { index: 3, codec: 'subrip', language: 'chi', title: '简体', isDefault: true },
        { index: 4, codec: 'ass', language: 'eng', isForced: true },
        { index: 5, codec: 'hdmv_pgs_subtitle', language: 'jpn', bitmap: true },
      ],
      (streamIndex) => `/api/library/transcode.m3u8?path=a.mkv&sub=${streamIndex}&exp=1&sig=2`
    );
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({
      id: 'e:3',
      kind: 'embedded',
      format: 'srt',
      formatLabel: 'SRT',
      supported: true,
      isDefault: true,
    });
    expect(items[0].label).toContain('简体');
    expect(items[0].label).toContain('SRT');
    expect(items[1]).toMatchObject({ id: 'e:4', format: 'ass', isForced: true, supported: true });
    expect(items[1].label).toContain('强制');
    expect(items[2]).toMatchObject({ id: 'e:5', bitmap: true, supported: true });
    expect(items[2].label).toContain('PGS');
    expect(items[2].label).toContain('烧录');
    expect(items[2].label).not.toContain('暂不支持');
    expect(items[2].playbackUrl).toContain('sub=5');
    // 文本字幕不下发烧录地址（仍走 /api/library/subtitle）
    expect(items[0].playbackUrl).toBeUndefined();
  });

  it('外挂：语言/格式/标题', () => {
    const items = buildExternalSubtitleItems(['某片.chs.srt', '某片.en.forced.ass', '某片.sup'], '某片');
    expect(items).toHaveLength(2); // .sup 不在白名单
    expect(items[0]).toMatchObject({
      id: 'f:某片.chs.srt',
      kind: 'external',
      fileName: '某片.chs.srt',
      format: 'srt',
      languageLabel: '简体中文',
      supported: true,
    });
    expect(items[1]).toMatchObject({
      id: 'f:某片.en.forced.ass',
      format: 'ass',
      languageLabel: '英语',
      isForced: true,
    });
    expect(items[1].label).toContain('强制');
  });

  it('合并：外挂在前，内嵌在后', () => {
    const ext = buildExternalSubtitleItems(['某片.chs.srt'], '某片');
    const emb = buildEmbeddedSubtitleItems([{ index: 3, codec: 'subrip', language: 'eng' }]);
    const merged = mergeSubtitleTracks(ext, emb);
    expect(merged.map((s) => s.id)).toEqual(['f:某片.chs.srt', 'e:3']);
  });
});
