import { describe, expect, it } from 'vitest';
import { isLibraryMediaPath, parseByteRange } from './library-file';

describe('parseByteRange', () => {
  it('无 Range / 语法非法 / 多区间 → none（按规范忽略，返回完整内容）', () => {
    expect(parseByteRange(null, 1000)).toEqual({ kind: 'none' });
    expect(parseByteRange('', 1000)).toEqual({ kind: 'none' });
    expect(parseByteRange('items=0-10', 1000)).toEqual({ kind: 'none' });
    expect(parseByteRange('bytes=0-10, 20-30', 1000)).toEqual({ kind: 'none' });
    expect(parseByteRange('bytes=-', 1000)).toEqual({ kind: 'none' });
    expect(parseByteRange('bytes=50-10', 1000)).toEqual({ kind: 'none' });
  });

  it('bytes=a-b / bytes=a- / bytes=-n 三种区间', () => {
    expect(parseByteRange('bytes=0-99', 1000)).toEqual({ kind: 'range', start: 0, end: 99 });
    expect(parseByteRange('bytes=900-', 1000)).toEqual({ kind: 'range', start: 900, end: 999 });
    expect(parseByteRange('bytes=-100', 1000)).toEqual({ kind: 'range', start: 900, end: 999 });
  });

  it('end 超出文件末尾时夹到 size-1', () => {
    expect(parseByteRange('bytes=0-99999', 1000)).toEqual({ kind: 'range', start: 0, end: 999 });
  });

  it('起点越界或空文件 → unsatisfiable（416）', () => {
    expect(parseByteRange('bytes=1000-', 1000)).toEqual({ kind: 'unsatisfiable' });
    expect(parseByteRange('bytes=0-10', 0)).toEqual({ kind: 'unsatisfiable' });
    expect(parseByteRange('bytes=-0', 1000)).toEqual({ kind: 'unsatisfiable' });
  });
});

describe('isLibraryMediaPath', () => {
  it('放行 LIBRARY_ROOT 下 movies/tv/variety 里的 mp4（含中文、括号、空格）', () => {
    expect(isLibraryMediaPath('tv/剧 (2024)/Season 01/剧 (2024) - S01E01.mp4')).toBe(true);
    expect(isLibraryMediaPath('movies/盗梦空间 (2010)/盗梦空间 (2010).mp4')).toBe(true);
    expect(isLibraryMediaPath('variety/节目/Season 01/节目 - S01E01.MP4')).toBe(true);
  });

  it('拒绝非媒体目录、非 mp4、隐藏目录与路径穿越', () => {
    expect(isLibraryMediaPath('other/剧/Season 01/剧 - S01E01.mp4')).toBe(false);
    expect(isLibraryMediaPath('tv/剧/Season 01/剧 - S01E01.nfo')).toBe(false);
    expect(isLibraryMediaPath('tv/剧/Season 01/poster.jpg')).toBe(false);
    expect(isLibraryMediaPath('tv/剧/.libretv-tmp/x.mp4')).toBe(false);
    expect(isLibraryMediaPath('tv/../../etc/passwd.mp4')).toBe(false);
    expect(isLibraryMediaPath('/tv/a/xxxx.mp4')).toBe(false);
    expect(isLibraryMediaPath('tv\\a\\x.mp4')).toBe(false);
    expect(isLibraryMediaPath('tv/a.mp4')).toBe(false);
    expect(isLibraryMediaPath('')).toBe(false);
  });
});
