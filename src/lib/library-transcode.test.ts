import { describe, expect, it } from 'vitest';
import {
  audioOrdinalFromUrl,
  buildTranscodePlaylist,
  clampSegmentSeconds,
  isDirectContainerExt,
  isLibraryTranscodePlaylistUrl,
  isLibraryTranscodeUrl,
  libraryMediaExt,
  libraryMediaNeedsTranscode,
  libraryTranscodePlaylistUrl,
  libraryTranscodeSegmentUrl,
  parseLibraryPlaybackPath,
  parseTranscodeAudioParam,
  parseTranscodeSegment,
  pickTranscodeProfile,
  transcodeSegmentCount,
  transcodeSegmentDuration,
  transcodeSegmentDurationAt,
  transcodeSegmentStart,
  urlPathnameOf,
  LIBRARY_TRANSCODE_PLAYLIST_ROUTE,
  LIBRARY_TRANSCODE_SEGMENT_ROUTE,
  TRANSCODE_SEGMENT_SECONDS,
} from './library-transcode';

describe('libraryMediaExt / isDirectContainerExt', () => {
  it('取扩展名并识别 mp4 一族容器', () => {
    expect(libraryMediaExt('movies/某片.mkv')).toBe('mkv');
    expect(libraryMediaExt('movies/某片.MP4')).toBe('mp4');
    expect(libraryMediaExt('movies/noext')).toBe('');
    expect(libraryMediaExt('')).toBe('');
    expect(isDirectContainerExt('mp4')).toBe(true);
    expect(isDirectContainerExt('MOV')).toBe(true);
    expect(isDirectContainerExt('mkv')).toBe(false);
    expect(isDirectContainerExt('')).toBe(false);
  });
});

describe('libraryMediaNeedsTranscode', () => {
  it('非 mp4 容器一律转码（即使探测信息缺失或内部是 h264+aac）', () => {
    expect(libraryMediaNeedsTranscode(null, 'movies/某片.mkv')).toBe(true);
    expect(libraryMediaNeedsTranscode({ vcodec: 'h264', acodec: 'aac' }, 'tv/某剧/S01E01.mkv')).toBe(true);
    expect(libraryMediaNeedsTranscode({ vcodec: 'h264', acodec: 'aac' }, 'movies/某片.avi')).toBe(true);
  });

  it('mp4 容器：h264+aac 直连，其余转码', () => {
    // 直连
    expect(libraryMediaNeedsTranscode({ vcodec: 'h264', acodec: 'aac', pixFmt: 'yuv420p', profile: 'High' }, 'movies/a.mp4')).toBe(false);
    expect(libraryMediaNeedsTranscode({ vcodec: 'h264', acodec: 'mp3', pixFmt: 'yuvj420p' }, 'movies/a.mp4')).toBe(false);
    expect(libraryMediaNeedsTranscode({ vcodec: 'h264' }, 'movies/a.mp4')).toBe(false); // 无音轨也算可直连
    // 探测失败（null）且是 mp4 → 保持旧行为直连
    expect(libraryMediaNeedsTranscode(null, 'movies/a.mp4')).toBe(false);
    // HEVC
    expect(libraryMediaNeedsTranscode({ vcodec: 'hevc', acodec: 'aac' }, 'movies/a.mp4')).toBe(true);
    // h264 10bit / 4:2:2 / 非 420
    expect(libraryMediaNeedsTranscode({ vcodec: 'h264', profile: 'High 10', pixFmt: 'yuv420p', acodec: 'aac' }, 'movies/a.mp4')).toBe(true);
    expect(libraryMediaNeedsTranscode({ vcodec: 'h264', profile: 'High 4:2:2', pixFmt: 'yuv422p', acodec: 'aac' }, 'movies/a.mp4')).toBe(true);
    expect(libraryMediaNeedsTranscode({ vcodec: 'h264', pixFmt: 'yuv420p10le', acodec: 'aac' }, 'movies/a.mp4')).toBe(true);
    // AC-3 / EAC3 / DTS 音频
    expect(libraryMediaNeedsTranscode({ vcodec: 'h264', acodec: 'ac3' }, 'movies/a.mp4')).toBe(true);
    expect(libraryMediaNeedsTranscode({ vcodec: 'h264', acodec: 'eac3' }, 'movies/a.mp4')).toBe(true);
    expect(libraryMediaNeedsTranscode({ vcodec: 'h264', acodec: 'dts' }, 'movies/a.mp4')).toBe(true);
    // 只有音频没有视频信息 → 不贸然转
    expect(libraryMediaNeedsTranscode({ acodec: 'aac' }, 'movies/a.mp4')).toBe(false);
  });

  it('没有传 relPath 时只看编码信息', () => {
    expect(libraryMediaNeedsTranscode({ vcodec: 'hevc' })).toBe(true);
    expect(libraryMediaNeedsTranscode({ vcodec: 'h264', acodec: 'aac' })).toBe(false);
  });
});

describe('pickTranscodeProfile', () => {
  it('4K 源降 720p + ultrafast', () => {
    expect(pickTranscodeProfile({ width: 3840, height: 2160, pixFmt: 'yuv420p10le', profile: 'Main 10' })).toEqual({
      preset: 'ultrafast',
      maxHeight: 720,
      crf: 24,
    });
  });
  it('1080p 10bit 保持 1080p 但 ultrafast', () => {
    expect(pickTranscodeProfile({ height: 1080, pixFmt: 'yuv420p10le', profile: 'Main 10' })).toEqual({
      preset: 'ultrafast',
      maxHeight: 1080,
      crf: 24,
    });
    expect(pickTranscodeProfile({ height: 1080, profile: 'High 10', pixFmt: 'yuv420p' })).toEqual({
      preset: 'ultrafast',
      maxHeight: 1080,
      crf: 24,
    });
  });
  it('常规 8bit 源 1080p + superfast', () => {
    expect(pickTranscodeProfile({ height: 1080, pixFmt: 'yuv420p', profile: 'High' })).toEqual({
      preset: 'superfast',
      maxHeight: 1080,
      crf: 24,
    });
    expect(pickTranscodeProfile(null)).toEqual({ preset: 'superfast', maxHeight: 1080, crf: 24 });
  });
});

describe('clampSegmentSeconds', () => {
  it('非法用默认，越界夹到 2-10', () => {
    expect(clampSegmentSeconds(undefined)).toBe(TRANSCODE_SEGMENT_SECONDS);
    expect(clampSegmentSeconds('abc')).toBe(TRANSCODE_SEGMENT_SECONDS);
    expect(clampSegmentSeconds(1)).toBe(2);
    expect(clampSegmentSeconds('20')).toBe(10);
    expect(clampSegmentSeconds(4)).toBe(4);
    expect(clampSegmentSeconds('6')).toBe(6);
  });
});

describe('分片时长/数量/起始时间', () => {
  it('23.976fps 每段 96 帧 = 4.004s', () => {
    const fps = 24000 / 1001;
    expect(transcodeSegmentDuration(fps, 4)).toBeCloseTo(4.004, 3);
    expect(transcodeSegmentDuration(undefined, 4)).toBe(4);
    expect(transcodeSegmentDuration(0, 4)).toBe(4);
  });

  it('29.97fps 每段 120 帧 = 4.004s', () => {
    expect(transcodeSegmentDuration(29.97, 4)).toBeCloseTo(4.004, 2);
  });

  it('分片数与每段时长/起始时间一致', () => {
    const fps = 24000 / 1001;
    const seg = transcodeSegmentDuration(fps, 4);
    const dur = 100;
    const count = transcodeSegmentCount(dur, fps, 4);
    expect(count).toBe(Math.ceil(dur / seg - 1e-6));
    expect(transcodeSegmentCount(0, fps, 4)).toBe(0);
    expect(transcodeSegmentCount(NaN, fps, 4)).toBe(0);

    // 首段与中间段为整段时长，末段为余数
    expect(transcodeSegmentDurationAt(0, dur, fps, 4)).toBeCloseTo(seg, 6);
    expect(transcodeSegmentDurationAt(count - 1, dur, fps, 4)).toBeLessThanOrEqual(seg + 1e-6);
    expect(transcodeSegmentDurationAt(-1, dur, fps, 4)).toBe(0);
    expect(transcodeSegmentDurationAt(count, dur, fps, 4)).toBe(0);

    expect(transcodeSegmentStart(0, fps, 4)).toBe(0);
    expect(transcodeSegmentStart(3, fps, 4)).toBeCloseTo(3 * seg, 6);
    expect(transcodeSegmentStart(-5, fps, 4)).toBe(0);

    // 各段时长之和 ≈ 总时长
    let sum = 0;
    for (let i = 0; i < count; i += 1) sum += transcodeSegmentDurationAt(i, dur, fps, 4);
    expect(sum).toBeCloseTo(dur, 2);
  });

  it('时长刚好是整段数时不额外多算一段', () => {
    // 30fps 下每段恰好 4s，总长 12s → 3 段
    expect(transcodeSegmentCount(12, 30, 4)).toBe(3);
    expect(transcodeSegmentDurationAt(2, 12, 30, 4)).toBeCloseTo(4, 6);
  });
});

describe('URL 构造与判定', () => {
  it('播放列表地址带 .m3u8 且包含 path/exp/sig', () => {
    const url = libraryTranscodePlaylistUrl('tv/安娜/S01E01.mkv', 1700000000000, 'abc123');
    expect(url.startsWith(`${LIBRARY_TRANSCODE_PLAYLIST_ROUTE}?`)).toBe(true);
    expect(url).toContain('.m3u8?');
    expect(url).toContain('path=tv%2F');
    expect(url).toContain('exp=1700000000000');
    expect(url).toContain('sig=abc123');
    expect(isLibraryTranscodePlaylistUrl(url)).toBe(true);
    expect(isLibraryTranscodeUrl(url)).toBe(true);
  });

  it('分片地址指向 /api/library/transcode', () => {
    const url = libraryTranscodeSegmentUrl('movies/a.mkv', 3, 1700000000000, 'sig');
    expect(url.startsWith(`${LIBRARY_TRANSCODE_SEGMENT_ROUTE}?`)).toBe(true);
    expect(url).toContain('seg=3');
    expect(isLibraryTranscodeUrl(url)).toBe(true);
    expect(isLibraryTranscodePlaylistUrl(url)).toBe(false);
  });

  it('isLibraryTranscodeUrl 也识别绝对地址并排除其它地址', () => {
    expect(isLibraryTranscodeUrl('https://tv.example.com/api/library/transcode.m3u8?path=a')).toBe(true);
    expect(isLibraryTranscodeUrl('https://tv.example.com/api/library/transcode?path=a&seg=0')).toBe(true);
    expect(isLibraryTranscodeUrl('/api/library/file?path=a.mp4')).toBe(false);
    expect(isLibraryTranscodeUrl('https://cdn.example.com/a/index.m3u8')).toBe(false);
    expect(isLibraryTranscodeUrl('/api/proxy?url=https%3A%2F%2Fx%2Ftranscode.m3u8')).toBe(false);
    expect(isLibraryTranscodeUrl('')).toBe(false);
  });

  it('urlPathnameOf 取路径名', () => {
    expect(urlPathnameOf('https://a/b/c.m3u8?x=1#y')).toBe('/b/c.m3u8');
    expect(urlPathnameOf('/api/library/file?path=a')).toBe('/api/library/file');
    expect(urlPathnameOf('/api/library/file')).toBe('/api/library/file');
    expect(urlPathnameOf('')).toBeNull();
    expect(urlPathnameOf(null)).toBeNull();
  });
});

describe('parseLibraryPlaybackPath', () => {
  it('直连 file 与转码地址都能还原 path', () => {
    expect(parseLibraryPlaybackPath('/api/library/file?path=movies%2Fa.mp4')).toBe('movies/a.mp4');
    expect(parseLibraryPlaybackPath('/api/library/transcode.m3u8?path=tv%2Fa%2FS01E01.mkv&exp=1&sig=x')).toBe(
      'tv/a/S01E01.mkv'
    );
    expect(
      parseLibraryPlaybackPath('http://nas:30080/api/library/transcode?path=tv%2Fb.mkv&seg=2&exp=1&sig=x')
    ).toBe('tv/b.mkv');
  });
  it('非媒体库地址或缺少 path 返回 null', () => {
    expect(parseLibraryPlaybackPath('https://cdn.example.com/index.m3u8')).toBeNull();
    expect(parseLibraryPlaybackPath('/api/library/transcode.m3u8')).toBeNull();
    expect(parseLibraryPlaybackPath('/api/library/file?foo=1')).toBeNull();
    expect(parseLibraryPlaybackPath('')).toBeNull();
    expect(parseLibraryPlaybackPath(undefined)).toBeNull();
  });
});

describe('buildTranscodePlaylist', () => {
  it('生成 VOD 播放列表：EXTINF 精确、分片地址复用同一 exp/sig', () => {
    const fps = 24000 / 1001;
    const m3u8 = buildTranscodePlaylist({
      relPath: 'movies/某片.mkv',
      durationSeconds: 10,
      fps,
      exp: 1700000000000,
      sig: 'sigabc',
      segmentSeconds: 4,
    });
    expect(m3u8).toBeTruthy();
    const lines = m3u8!.trim().split('\n');
    expect(lines[0]).toBe('#EXTM3U');
    expect(lines).toContain('#EXT-X-VERSION:3');
    expect(lines).toContain('#EXT-X-PLAYLIST-TYPE:VOD');
    expect(lines).toContain('#EXT-X-TARGETDURATION:5');
    // 10 / 4.004 → 3 段（4.004 + 4.004 + 1.992）
    expect(lines.filter((l) => l.startsWith('#EXTINF:')).length).toBe(3);
    expect(lines.filter((l) => l.includes('/api/library/transcode?'))).toHaveLength(3);
    for (const line of lines.filter((l) => l.startsWith('#EXTINF:'))) {
      expect(line).toMatch(/^#EXTINF:\d+\.\d{3},$/);
    }
    expect(lines[lines.length - 1]).toBe('#EXT-X-ENDLIST');
    // 分片 URL 里 exp/sig 与入参一致
    const segLines = lines.filter((l) => l.startsWith('/api/library/transcode?'));
    expect(segLines[0]).toContain('exp=1700000000000');
    expect(segLines[0]).toContain('sig=sigabc');
    expect(segLines[0]).toContain('seg=0');
    expect(segLines[2]).toContain('seg=2');
    expect(segLines[0]).toContain(`path=${encodeURIComponent('movies/某片.mkv')}`);
  });

  it('时长未知返回 null', () => {
    expect(buildTranscodePlaylist({ relPath: 'a.mkv', durationSeconds: 0, exp: 1, sig: 'x' })).toBeNull();
    expect(buildTranscodePlaylist({ relPath: 'a.mkv', durationSeconds: -3, exp: 1, sig: 'x' })).toBeNull();
  });
});

describe('parseTranscodeSegment', () => {
  it('只接受非负整数', () => {
    expect(parseTranscodeSegment('0')).toBe(0);
    expect(parseTranscodeSegment('12')).toBe(12);
    expect(parseTranscodeSegment(' 3 ')).toBe(3);
    expect(parseTranscodeSegment('-1')).toBeNull();
    expect(parseTranscodeSegment('1.5')).toBeNull();
    expect(parseTranscodeSegment('abc')).toBeNull();
    expect(parseTranscodeSegment('')).toBeNull();
    expect(parseTranscodeSegment(null)).toBeNull();
    expect(parseTranscodeSegment(undefined)).toBeNull();
  });
});

describe('音轨选择（audio 参数）', () => {
  it('parseTranscodeAudioParam 只接受非负整数，缺省返回 null', () => {
    expect(parseTranscodeAudioParam('0')).toBe(0);
    expect(parseTranscodeAudioParam('2')).toBe(2);
    expect(parseTranscodeAudioParam(' 1 ')).toBe(1);
    expect(parseTranscodeAudioParam('-1')).toBeNull();
    expect(parseTranscodeAudioParam('1.5')).toBeNull();
    expect(parseTranscodeAudioParam('abc')).toBeNull();
    expect(parseTranscodeAudioParam('')).toBeNull();
    expect(parseTranscodeAudioParam(null)).toBeNull();
    expect(parseTranscodeAudioParam(undefined)).toBeNull();
  });

  it('分片地址：audio=0 不写 audio 参数，audio>0 才写', () => {
    const u0 = libraryTranscodeSegmentUrl('movies/a.mkv', 0, 1700000000000, 'sig', 0);
    expect(u0).not.toContain('audio=');
    const u1 = libraryTranscodeSegmentUrl('movies/a.mkv', 3, 1700000000000, 'sig', 2);
    expect(u1).toContain('audio=2');
    expect(audioOrdinalFromUrl(u1)).toBe(2);
    expect(audioOrdinalFromUrl(u0)).toBe(0);
    expect(audioOrdinalFromUrl('')).toBe(0);
    expect(audioOrdinalFromUrl(null)).toBe(0);
  });

  it('播放列表地址：audioOrdinal > 0 才带 audio 参数', () => {
    const url0 = libraryTranscodePlaylistUrl('movies/a.mkv', 1700000000000, 'sig');
    expect(url0).not.toContain('audio=');
    expect(audioOrdinalFromUrl(url0)).toBe(0);
    const url2 = libraryTranscodePlaylistUrl('movies/a.mkv', 1700000000000, 'sig', 2);
    expect(url2).toContain('audio=2');
    expect(audioOrdinalFromUrl(url2)).toBe(2);
  });

  it('buildTranscodePlaylist 带 audioOrdinal 时每个分片 URL 都带 audio 参数', () => {
    const m3u8 = buildTranscodePlaylist({
      relPath: 'movies/某片.mkv',
      durationSeconds: 12,
      fps: 30,
      exp: 1700000000000,
      sig: 'sigabc',
      segmentSeconds: 4,
      audioOrdinal: 1,
    });
    expect(m3u8).toBeTruthy();
    const segLines = m3u8!.split('\n').filter((l) => l.startsWith('/api/library/transcode?'));
    expect(segLines).toHaveLength(3);
    for (const line of segLines) expect(line).toContain('audio=1');

    // 缺省 audioOrdinal 不带 audio 参数
    const m3u8Default = buildTranscodePlaylist({
      relPath: 'movies/某片.mkv',
      durationSeconds: 12,
      fps: 30,
      exp: 1,
      sig: 'x',
    });
    expect(m3u8Default).not.toContain('audio=');
  });
});

describe('ffprobe 多音轨/字幕流解析（service）', () => {
  it('解析音轨清单与内嵌字幕流（跳过封面图流），位图字幕标记 bitmap', async () => {
    const { parseFfprobeJson } = await import('./library-transcode-service');
    const raw = JSON.stringify({
      streams: [
        { index: 0, codec_type: 'video', codec_name: 'hevc', profile: 'Main 10', pix_fmt: 'yuv420p10le', width: 1920, height: 1080, avg_frame_rate: '24000/1001' },
        { index: 1, codec_type: 'video', codec_name: 'mjpeg', disposition: { attached_pic: 1 } },
        { index: 2, codec_type: 'audio', codec_name: 'ac3', channels: 6, channel_layout: '5.1(side)', sample_rate: '48000', bit_rate: '384000', disposition: { default: 1 }, tags: { language: 'chi', title: '国语配音' } },
        { index: 3, codec_type: 'audio', codec_name: 'aac', channels: 2, channel_layout: 'stereo', tags: { language: 'eng' } },
        { index: 4, codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'chi', title: '简体' }, disposition: { default: 1 } },
        { index: 5, codec_type: 'subtitle', codec_name: 'ass', tags: { language: 'eng' }, disposition: { forced: 1 } },
        { index: 6, codec_type: 'subtitle', codec_name: 'hdmv_pgs_subtitle', tags: { language: 'jpn' } },
      ],
      format: { duration: '7200.5' },
    });
    const info = parseFfprobeJson(raw)!;
    expect(info).toBeTruthy();
    expect(info.vcodec).toBe('hevc');
    expect(info.width).toBe(1920);
    expect(info.height).toBe(1080);
    expect(info.pixFmt).toBe('yuv420p10le');
    expect(info.acodec).toBe('ac3');
    expect(info.durationSeconds).toBeCloseTo(7200.5, 3);
    expect(info.fps).toBeCloseTo(24000 / 1001, 3);

    expect(info.audioTracks).toHaveLength(2);
    expect(info.audioTracks![0]).toMatchObject({
      index: 2,
      ordinal: 0,
      codec: 'ac3',
      channels: 6,
      channelLayout: '5.1(side)',
      sampleRate: 48000,
      bitrate: 384000,
      language: 'chi',
      title: '国语配音',
      isDefault: true,
    });
    expect(info.audioTracks![1]).toMatchObject({ index: 3, ordinal: 1, codec: 'aac', channels: 2, language: 'eng' });
    expect(info.audioTracks![1].isDefault).toBe(false);

    expect(info.subtitleTracks).toHaveLength(3);
    expect(info.subtitleTracks![0]).toMatchObject({ index: 4, codec: 'subrip', language: 'chi', title: '简体', isDefault: true, isForced: false, bitmap: false });
    expect(info.subtitleTracks![1]).toMatchObject({ index: 5, codec: 'ass', language: 'eng', isDefault: false, isForced: true, bitmap: false });
    expect(info.subtitleTracks![2]).toMatchObject({ index: 6, codec: 'hdmv_pgs_subtitle', language: 'jpn', bitmap: true });
  });

  it('只有字幕流没有音频也算有效探测；und 语言丢弃', async () => {
    const { parseFfprobeJson } = await import('./library-transcode-service');
    const raw = JSON.stringify({
      streams: [
        { index: 0, codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p', width: 1280, height: 720 },
        { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2, tags: { language: 'und' } },
        { index: 2, codec_type: 'subtitle', codec_name: 'mov_text', tags: { language: 'und' } },
      ],
      format: { duration: '120' },
    });
    const info = parseFfprobeJson(raw)!;
    expect(info.acodec).toBe('aac');
    expect(info.audioTracks).toHaveLength(1);
    expect(info.audioTracks![0].language).toBeUndefined();
    expect(info.subtitleTracks).toHaveLength(1);
    expect(info.subtitleTracks![0].language).toBeUndefined();
    // 非 JSON 返回 null
    expect(parseFfprobeJson('not json')).toBeNull();
    expect(parseFfprobeJson('{}')).toBeNull();
  });
});

describe('buildTranscodeArgs 音轨映射', () => {
  const base = {
    absPath: '/media/movies/a.mkv',
    outFile: '/tmp/seg_0.ts.tmp',
    startSeconds: 100,
    durationSeconds: 4.004,
    profile: { preset: 'superfast' as const, maxHeight: 1080, crf: 24 },
    hasAudio: true,
  };

  it('默认取第一路音频：-map 0:a:0?', async () => {
    const { buildTranscodeArgs } = await import('./library-transcode-service');
    const args = buildTranscodeArgs(base);
    expect(args).toContain('0:a:0?');
    expect(args.join(' ')).toContain('-map 0:v:0 -map 0:a:0?');
    expect(args).toContain('-sn');
    expect(args).toContain('-dn');
    expect(args).not.toContain('-an'); // 有音轨时不应有 -an
  });

  it('按音轨序号选择音频流：audioOrdinal=2 → -map 0:a:2?', async () => {
    const { buildTranscodeArgs } = await import('./library-transcode-service');
    const args = buildTranscodeArgs({ ...base, audioOrdinal: 2 });
    expect(args).toContain('0:a:2?');
    expect(args.filter((a) => a === '-map')).toHaveLength(2);
  });

  it('非法 audioOrdinal 回退 0；无音轨时 -an 且不映射音频', async () => {
    const { buildTranscodeArgs } = await import('./library-transcode-service');
    expect(buildTranscodeArgs({ ...base, audioOrdinal: -3 })).toContain('0:a:0?');
    const noAudio = buildTranscodeArgs({ ...base, hasAudio: false, audioOrdinal: 2 });
    expect(noAudio).toContain('-an');
    expect(noAudio.filter((a) => a === '-map')).toHaveLength(1);
  });

  it('缓存路径按音轨分目录：0 在根下，>0 在 a<N> 子目录', async () => {
    const { transcodeCacheKey, transcodeSegmentFile, transcodeFileDir } = await import('./library-transcode-service');
    const rel = 'movies/某片.mkv';
    const key = transcodeCacheKey(rel);
    expect(transcodeFileDir(rel)).toContain(key);
    expect(transcodeFileDir(rel)).not.toContain(`a1`);
    expect(transcodeFileDir(rel, undefined, 1)).toContain(`${key}`);
    expect(transcodeFileDir(rel, undefined, 1)).toContain('a1');
    expect(transcodeSegmentFile(rel, 3)).toContain('seg_3.ts');
    expect(transcodeSegmentFile(rel, 3)).not.toContain('a1');
    expect(transcodeSegmentFile(rel, 3, undefined, 2)).toContain('a2');
    expect(transcodeSegmentFile(rel, 3, undefined, 2)).toMatch(/a2[\\/]+seg_3\.ts$/);
    // 烧录字幕再分一层 s<流索引>（不同字幕/不烧录互不覆盖）
    expect(transcodeFileDir(rel, undefined, 0, 4)).toMatch(/s4$/);
    expect(transcodeFileDir(rel, undefined, 1, 4)).toMatch(/a1[\\/]+s4$/);
    expect(transcodeSegmentFile(rel, 3, undefined, 0, 4)).toMatch(/s4[\\/]+seg_3\.ts$/);
    expect(transcodeFileDir(rel, undefined, 0, 4)).not.toBe(transcodeFileDir(rel));
  });

  it('位图字幕硬烧录参数：主输入不变，另起预滚字幕输入 + setpts/scale2ref/overlay', async () => {
    const { buildTranscodeArgs } = await import('./library-transcode-service');
    const { TRANSCODE_BURN_PREROLL_SECONDS } = await import('./library-transcode');
    expect(TRANSCODE_BURN_PREROLL_SECONDS).toBe(10);
    const args = buildTranscodeArgs({ ...base, audioOrdinal: 1, burnSubStream: 4 });
    const joined = args.join(' ');
    // 主输入保持原样：-ss T -t dur -i SRC；字幕输入预滚 10 秒、时长 dur+10
    expect(args.slice(args.indexOf('-ss'), args.indexOf('-i') + 2)).toEqual([
      '-ss', '100.000', '-t', '4.004', '-i', '/media/movies/a.mkv',
    ]);
    const secondInput = args.indexOf('-i', args.indexOf('-i') + 1);
    expect(args.slice(secondInput - 4, secondInput + 2)).toEqual([
      '-ss', '90.000', '-t', '14.004', '-i', '/media/movies/a.mkv',
    ]);
    expect(joined).toContain('-map [v]');
    expect(joined).toContain("format=yuv420p[base]");
    expect(joined).toContain('[1:4]setpts=PTS-10.000/TB[sub]');
    expect(joined).toContain('[base][sub]scale2ref=w=iw:h=ih:flags=bilinear[bs][ss]');
    expect(joined).toContain('[bs][ss]overlay=eof_action=pass:shortest=0,format=yuv420p[v]');
    // 不再用 -vf（改由 filter_complex 处理），也没有 -sn
    expect(args).not.toContain('-vf');
    expect(args).not.toContain('-sn');
    expect(joined).toContain('-map 0:a:1?');
    expect(joined).toContain('-output_ts_offset 100.000');
    expect(joined).toContain('-c:v libx264');
    // 起点在预滚之内（start < preroll）时不能负 seek：字幕输入从 0 起、setpts 减去实际预滚
    const early = buildTranscodeArgs({ ...base, startSeconds: 3, durationSeconds: 4, burnSubStream: 4 });
    const earlyJoined = early.join(' ');
    expect(earlyJoined).toContain('-ss 0.000 -t 7.000 -i /media/movies/a.mkv');
    expect(earlyJoined).toContain('[1:4]setpts=PTS-3.000/TB[sub]');
  });
});

