import { describe, expect, it } from 'vitest';
import {
  assTimeToVttTime,
  assToVtt,
  decodeSubtitleBytes,
  embeddedSubtitleId,
  externalSubtitleId,
  formatVttTime,
  isBitmapSubtitleCodec,
  isTextSubtitleCodec,
  librarySubtitleUrl,
  normalizeSubtitleFormat,
  normalizeVtt,
  parseExternalSubtitleFileName,
  parseLibrarySubtitleUrl,
  parseSubtitleId,
  parseVttTime,
  resolveLanguageLabel,
  srtToVtt,
  subtitleFormatLabel,
  subtitleToVtt,
} from './library-subtitle';

describe('字幕格式分类', () => {
  it('文本类与位图类编码判定', () => {
    for (const c of ['subrip', 'ass', 'ssa', 'webvtt', 'mov_text', 'srt']) {
      expect(isTextSubtitleCodec(c)).toBe(true);
      expect(isBitmapSubtitleCodec(c)).toBe(false);
    }
    for (const c of ['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle']) {
      expect(isBitmapSubtitleCodec(c)).toBe(true);
      expect(isTextSubtitleCodec(c)).toBe(false);
    }
    expect(isTextSubtitleCodec(undefined)).toBe(false);
    expect(isBitmapSubtitleCodec(null)).toBe(false);
  });

  it('归一化格式与展示名', () => {
    expect(normalizeSubtitleFormat('subrip')).toBe('srt');
    expect(normalizeSubtitleFormat('SSA')).toBe('ssa');
    expect(normalizeSubtitleFormat('webvtt')).toBe('vtt');
    expect(subtitleFormatLabel('hdmv_pgs_subtitle')).toBe('PGS');
    expect(subtitleFormatLabel('dvd_subtitle')).toBe('VobSub');
    expect(subtitleFormatLabel('subrip')).toBe('SRT');
    expect(subtitleFormatLabel('ass')).toBe('ASS');
  });
});

describe('字幕 id 编码/解析', () => {
  it('内嵌 e:<index> 与外挂 f:<文件名>', () => {
    expect(embeddedSubtitleId(2)).toBe('e:2');
    expect(externalSubtitleId('某片.chs.srt')).toBe('f:某片.chs.srt');
    expect(parseSubtitleId('e:2')).toEqual({ kind: 'embedded', streamIndex: 2 });
    expect(parseSubtitleId('e:0')).toEqual({ kind: 'embedded', streamIndex: 0 });
    expect(parseSubtitleId('f:某片.chs.srt')).toEqual({ kind: 'external', fileName: '某片.chs.srt' });
  });

  it('非法 id 返回 null', () => {
    expect(parseSubtitleId('e:-1')).toBeNull();
    expect(parseSubtitleId('e:1.5')).toBeNull();
    expect(parseSubtitleId('e:')).toBeNull();
    expect(parseSubtitleId('f:../evil.srt')).toBeNull();
    expect(parseSubtitleId('f:a/b.srt')).toBeNull();
    expect(parseSubtitleId('f:')).toBeNull();
    expect(parseSubtitleId('x:1')).toBeNull();
    expect(parseSubtitleId('')).toBeNull();
    expect(parseSubtitleId(null)).toBeNull();
  });
});

describe('字幕地址构造/解析', () => {
  it('url 带 path/sub/exp/sig', () => {
    const url = librarySubtitleUrl('movies/某片.mkv', 'f:某片.chs.srt', 1700000000000, 'abc');
    expect(url).toContain('/api/library/subtitle?');
    expect(url).toContain('sub=f%3A');
    expect(parseLibrarySubtitleUrl(url)).toEqual({ relPath: 'movies/某片.mkv', subId: 'f:某片.chs.srt' });
    expect(parseLibrarySubtitleUrl('https://tv.example.com/api/library/subtitle?path=a&sub=e:1')).toEqual({
      relPath: 'a',
      subId: 'e:1',
    });
    expect(parseLibrarySubtitleUrl('/api/library/file?path=a')).toBeNull();
    expect(parseLibrarySubtitleUrl('')).toBeNull();
  });
});

describe('字幕字节解码', () => {
  const enc = (s: string, encName: string) => {
    if (encName === 'utf-8') return new TextEncoder().encode(s);
    if (encName === 'utf-8-bom') {
      const body = new TextEncoder().encode(s);
      const out = new Uint8Array(body.length + 3);
      out.set([0xef, 0xbb, 0xbf]);
      out.set(body, 3);
      return out;
    }
    if (encName === 'utf-16le') {
      const body = new Uint8Array(s.length * 2 + 2);
      body[0] = 0xff;
      body[1] = 0xfe;
      for (let i = 0; i < s.length; i += 1) {
        const code = s.charCodeAt(i);
        body[2 + i * 2] = code & 0xff;
        body[2 + i * 2 + 1] = (code >> 8) & 0xff;
      }
      return body;
    }
    if (encName === 'gbk') {
      // GBK「你好」= C4 E3 BA C3
      return new Uint8Array([0xc4, 0xe3, 0xba, 0xc3]);
    }
    throw new Error('unsupported');
  };

  it('UTF-8 / UTF-8 BOM / UTF-16LE BOM', () => {
    expect(decodeSubtitleBytes(enc('hello 你好', 'utf-8'))).toBe('hello 你好');
    expect(decodeSubtitleBytes(enc('hello 你好', 'utf-8-bom'))).toBe('hello 你好');
    expect(decodeSubtitleBytes(enc('hi 你好', 'utf-16le'))).toBe('hi 你好');
  });

  it('GBK 兜底解码', () => {
    expect(decodeSubtitleBytes(enc('你好', 'gbk'))).toBe('你好');
  });

  it('空数据返回空串', () => {
    expect(decodeSubtitleBytes(null)).toBe('');
    expect(decodeSubtitleBytes(new Uint8Array())).toBe('');
  });
});

describe('VTT 时间工具', () => {
  it('formatVttTime / parseVttTime', () => {
    expect(formatVttTime(3_723_004)).toBe('01:02:03.004');
    expect(parseVttTime('01:02:03.004')).toBe(3_723_004);
    expect(parseVttTime('02:03.5')).toBe(123_500);
    expect(parseVttTime('00:00:01,500')).toBe(1500);
    expect(parseVttTime('bad')).toBeNull();
    expect(parseVttTime('')).toBeNull();
    expect(parseVttTime(null)).toBeNull();
  });

  it('assTimeToVttTime 百分秒', () => {
    expect(assTimeToVttTime('0:00:01.50')).toBe('00:00:01.500');
    expect(assTimeToVttTime('1:02:03.04')).toBe('01:02:03.040');
    expect(assTimeToVttTime('bad')).toBeNull();
  });
});

describe('SRT → WebVTT', () => {
  it('去掉序号、逗号改点、午夜延长、丢空块', () => {
    const srt = [
      '1',
      '00:00:01,000 --> 00:00:03,500',
      '你好',
      '',
      '2',
      '00:00:04,000 --> 00:00:06,000',
      '第二行',
      '',
      '3',
      '00:00:09,000 --> 00:00:02,000',
      '无效时间',
      '',
    ].join('\n');
    const vtt = srtToVtt(srt);
    expect(vtt.startsWith('WEBVTT\n\n')).toBe(true);
    expect(vtt).toContain('00:00:01.000 --> 00:00:03.500\n你好');
    expect(vtt).toContain('00:00:04.000 --> 00:00:06.000\n第二行');
    expect(vtt).not.toContain('无效时间');
  });

  it('保留时间轴后的定位设置，转义 --> 文本', () => {
    const vtt = srtToVtt('1\r\n00:00:01,000 --> 00:00:02,000 align:start position:10%\r\nA --> B\r\n');
    expect(vtt).toContain('00:00:01.000 --> 00:00:02.000 align:start position:10%');
    expect(vtt).toContain('A --&gt; B');
  });

  it('空内容仍返回合法 WEBVTT', () => {
    expect(srtToVtt('')).toBe('WEBVTT\n\n');
    expect(srtToVtt('garbage')).toBe('WEBVTT\n\n');
  });
});

describe('ASS/SSA → WebVTT', () => {
  it('解析 Format、去样式标签、跳过 Comment、按开始时间排序', () => {
    const ass = [
      '[Script Info]',
      'Title: test',
      '',
      '[V4+ Styles]',
      'Format: Name, Fontname',
      'Style: Default,Arial',
      '',
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      'Dialogue: 0,0:00:05.00,0:00:07.50,Default,,0,0,0,,{\\an8}第二句\\N换行',
      'Comment: 0,0:00:06.00,0:00:08.00,Default,,0,0,0,,注释不显示',
      'Dialogue: 0,0:00:01.20,0:00:03.00,Default,,0,0,0,,第一句',
    ].join('\n');
    const vtt = assToVtt(ass);
    expect(vtt.startsWith('WEBVTT')).toBe(true);
    expect(vtt).toContain('00:00:01.200 --> 00:00:03.000\n第一句');
    expect(vtt).toContain('00:00:05.000 --> 00:00:07.500\n第二句\n换行');
    expect(vtt).not.toContain('注释不显示');
    expect(vtt.indexOf('第一句')).toBeLessThan(vtt.indexOf('第二句'));
  });

  it('跳过 [Script Info] 段里的无效行', () => {
    expect(assToVtt('[Script Info]\nTitle: x\n')).toBe('WEBVTT\n\n');
  });
});

describe('normalizeVtt / subtitleToVtt', () => {
  it('已是 VTT 则规范化（去 BOM、修逗号时间轴）', () => {
    const vtt = normalizeVtt('\uFEFFWEBVTT\n\n00:00:01,000 --> 00:00:02,000\nhello\n');
    expect(vtt.startsWith('WEBVTT')).toBe(true);
    expect(vtt).toContain('00:00:01.000 --> 00:00:02.000');
  });

  it('非 VTT 内容按 SRT 处理', () => {
    const vtt = normalizeVtt('1\n00:00:01,000 --> 00:00:02,000\nhi\n');
    expect(vtt.startsWith('WEBVTT')).toBe(true);
    expect(vtt).toContain('hi');
  });

  it('按格式名分派', () => {
    expect(subtitleToVtt('ass', '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,D,,0,0,0,,hi')).toContain('hi');
    expect(subtitleToVtt('srt', '1\n00:00:01,000 --> 00:00:02,000\nhi')).toContain('00:00:01.000');
    expect(subtitleToVtt('vtt', 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nhi')).toContain('hi');
    expect(subtitleToVtt('unknown', 'WEBVTT\n\nhi')).toContain('WEBVTT');
  });
});

describe('语言解析', () => {
  it('中文/英文/日文等常见标签', () => {
    expect(resolveLanguageLabel('chs')).toEqual({ label: '简体中文', code: 'zh-CN' });
    expect(resolveLanguageLabel('chi')).toEqual({ label: '中文', code: 'zh' });
    expect(resolveLanguageLabel('zh-CN')).toEqual({ label: '简体中文', code: 'zh-CN' });
    expect(resolveLanguageLabel('cht')).toEqual({ label: '繁体中文', code: 'zh-TW' });
    expect(resolveLanguageLabel('eng')).toEqual({ label: '英语', code: 'en' });
    expect(resolveLanguageLabel('jpn')).toEqual({ label: '日语', code: 'ja' });
    expect(resolveLanguageLabel('kor')).toEqual({ label: '韩语', code: 'ko' });
    expect(resolveLanguageLabel('pt-BR')).toEqual({ label: '葡萄牙语', code: 'pt' });
    expect(resolveLanguageLabel('und')).toBeNull();
    expect(resolveLanguageLabel('xx')).toBeNull();
    expect(resolveLanguageLabel('')).toBeNull();
  });
});

describe('外挂字幕文件名解析', () => {
  it('语言/格式/强制/默认/标题', () => {
    expect(parseExternalSubtitleFileName('某片.chs.srt', '某片')).toEqual({
      format: 'srt',
      languageLabel: '简体中文',
      languageCode: 'zh-CN',
    });
    expect(parseExternalSubtitleFileName('某片.en.forced.ass', '某片')).toMatchObject({
      format: 'ass',
      languageLabel: '英语',
      isForced: true,
    });
    expect(parseExternalSubtitleFileName('某片.导演评论.vtt', '某片')).toMatchObject({
      format: 'vtt',
      title: '导演评论',
    });
    expect(parseExternalSubtitleFileName('某片.default.srt', '某片')).toMatchObject({ isDefault: true });
    expect(parseExternalSubtitleFileName('某片.srt', '某片')).toEqual({ format: 'srt' });
  });

  it('非该视频字幕或非字幕扩展名返回 null', () => {
    expect(parseExternalSubtitleFileName('别的片.chs.srt', '某片')).toBeNull();
    expect(parseExternalSubtitleFileName('某片 2.chs.srt', '某片')).toBeNull();
    expect(parseExternalSubtitleFileName('某片.nfo', '某片')).toBeNull();
    expect(parseExternalSubtitleFileName('某片.sup', '某片')).toBeNull();
  });
});

describe('视频解析与路径校验（library-file）', () => {
  it('isSidecarSubtitleFileName / isSidecarSubtitleForVideo', async () => {
    const m = await import('./library-file');
    expect(m.isSidecarSubtitleFileName('某片.chs.srt', '某片')).toBe(true);
    expect(m.isSidecarSubtitleFileName('某片.en.forced.ass', '某片')).toBe(true);
    expect(m.isSidecarSubtitleFileName('某片.srt.bak', '某片')).toBe(false);
    expect(m.isSidecarSubtitleFileName('某片.nfo', '某片')).toBe(false);
    expect(m.isSidecarSubtitleFileName('别的.chs.srt', '某片')).toBe(false);
    expect(m.isSidecarSubtitleForVideo('movies/某片.chs.srt', 'movies/某片.mp4')).toBe(true);
    expect(m.isSidecarSubtitleForVideo('movies/某片.chs.srt', 'movies/某片.mkv')).toBe(true);
    expect(m.isSidecarSubtitleForVideo('tv/x/某剧.S01E01.chs.srt', 'tv/x/某剧.S01E01.mp4')).toBe(true);
    // 不同目录 / 不同基名 / 非法段
    expect(m.isSidecarSubtitleForVideo('tv/y/某剧.S01E01.chs.srt', 'tv/x/某剧.S01E01.mp4')).toBe(false);
    expect(m.isSidecarSubtitleForVideo('movies/other.srt', 'movies/某片.mp4')).toBe(false);
    expect(m.isSidecarSubtitleForVideo('movies/../evil.srt', 'movies/某片.mp4')).toBe(false);
    expect(m.isSidecarSubtitleForVideo('movies/某片.chs.txt', 'movies/某片.mp4')).toBe(false);
  });
});
