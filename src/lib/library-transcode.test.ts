import { describe, expect, it } from 'vitest';
import {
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
