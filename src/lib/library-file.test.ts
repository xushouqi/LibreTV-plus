import { describe, expect, it } from 'vitest';
import {
  isLibraryMediaPath,
  isLibraryPosterPath,
  isLibraryPosterFileName,
  isStemPosterFileName,
  isVideoStemPosterFileName,
  libraryPosterContentType,
  normalizeLibraryRelPath,
  parseByteRange,
  videoStemOf,
} from './library-file';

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

  it('movies 允许顶层散文件与合集深层目录；tv/variety 仍要求剧名目录', () => {
    // 顶层散文件（如 movies/The.Housemaid.2025.1080p.mp4）
    expect(isLibraryMediaPath('movies/独居女孩.mp4')).toBe(true);
    // 合集深层目录（第 3/4 段以后的 mp4）
    expect(isLibraryMediaPath('movies/漫威宇宙电影系列合集/第1阶段 无限传奇/01.钢铁侠.mp4')).toBe(true);
    // tv/variety 根目录散文件仍拒绝（不算剧集文件）
    expect(isLibraryMediaPath('variety/节目.mp4')).toBe(false);
  });

  it('支持 MKV 等扩展名白名单（20261231 方案 C 起）', () => {
    expect(isLibraryMediaPath('tv/安娜/S01E01.mkv')).toBe(true);
    expect(isLibraryMediaPath('movies/某片/某片.MKV')).toBe(true);
    expect(isLibraryMediaPath('movies/某片.m4v')).toBe(true);
    expect(isLibraryMediaPath('movies/某片.mov')).toBe(true);
    expect(isLibraryMediaPath('movies/某片.webm')).toBe(true);
    expect(isLibraryMediaPath('movies/某片.avi')).toBe(true);
    expect(isLibraryMediaPath('movies/某片.ts')).toBe(true);
    expect(isLibraryMediaPath('tv/漫威宇宙系列剧集合集/鹰眼/S01E01.mkv')).toBe(true);
    // 仍拒绝非视频扩展名
    expect(isLibraryMediaPath('movies/某片.flv')).toBe(false);
    expect(isLibraryMediaPath('movies/某片.mp3')).toBe(false);
  });

  it('拒绝非媒体目录、非视频、隐藏目录与路径穿越', () => {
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

describe('isLibraryPosterPath / libraryPosterContentType', () => {
  it('只放行媒体目录下的 poster/folder 图片', () => {
    expect(isLibraryPosterPath('tv/两京十五日 (2026)/poster.jpg')).toBe(true);
    expect(isLibraryPosterPath('tv/两京十五日 (2026)/Season 01/poster.png')).toBe(true);
    expect(isLibraryPosterPath('movies/盗梦空间 (2010)/folder.jpg')).toBe(true);
    expect(isLibraryPosterPath('movies/盗梦空间 (2010)/盗梦空间 (2010).mp4')).toBe(false);
    expect(isLibraryPosterPath('tv/剧/poster.gif')).toBe(false);
    expect(isLibraryPosterPath('other/剧/poster.jpg')).toBe(false);
    expect(isLibraryPosterPath('tv/poster.jpg')).toBe(false);
    expect(isLibraryPosterPath('tv/剧/Season 01/../poster.jpg')).toBe(false);
    expect(isLibraryPosterPath('tv/剧/.hidden/poster.jpg')).toBe(false);
    expect(isLibraryPosterPath('')).toBe(false);
  });

  it('视频同名封面：<视频基名>-poster/folder.<ext> 放行，movies 根目录 2 段只放行同名封面', () => {
    expect(isLibraryPosterPath('movies/漫威合集/01.钢铁侠-poster.jpg')).toBe(true);
    expect(isLibraryPosterPath('movies/漫威合集/01.钢铁侠-folder.png')).toBe(true);
    expect(isLibraryPosterPath('movies/独居女孩-poster.jpg')).toBe(true);
    // movies 根目录的目录级 poster 仍拒绝（2 段非同名封面）
    expect(isLibraryPosterPath('movies/poster.jpg')).toBe(false);
    // tv/variety 根目录不放开
    expect(isLibraryPosterPath('tv/剧-poster.jpg')).toBe(false);
    // 非封面扩展名 / 名字里只是含 -poster 字样
    expect(isLibraryPosterPath('movies/漫威合集/01.钢铁侠-poster.gif')).toBe(false);
    expect(isLibraryPosterPath('movies/漫威合集/my-poster-backup.jpg')).toBe(false);
  });

  it('同名封面工具函数：基名去扩展名、忽略大小写', () => {
    expect(videoStemOf('01.钢铁侠.mp4')).toBe('01.钢铁侠');
    expect(isVideoStemPosterFileName('01.钢铁侠-Poster.JPG', '01.钢铁侠')).toBe(true);
    expect(isVideoStemPosterFileName('02.美国队长-poster.jpg', '01.钢铁侠')).toBe(false);
    expect(isVideoStemPosterFileName('x.jpg', '')).toBe(false);
    expect(isStemPosterFileName('片名-folder.webp')).toBe(true);
    expect(isStemPosterFileName('poster.jpg')).toBe(false);
    expect(isLibraryPosterFileName('POSTER.PNG')).toBe(true);
  });

  it('Content-Type 按扩展名映射', () => {
    expect(libraryPosterContentType('a/poster.jpg')).toBe('image/jpeg');
    expect(libraryPosterContentType('a/folder.PNG')).toBe('image/png');
    expect(libraryPosterContentType('a/poster.webp')).toBe('image/webp');
    expect(libraryPosterContentType('a/poster.gif')).toBeNull();
  });
});

describe('normalizeLibraryRelPath', () => {
  it('兼容已编码/未编码、反斜杠与前导斜杠', () => {
    expect(normalizeLibraryRelPath('tv/剧 (2024)/Season 01/a.mp4')).toBe('tv/剧 (2024)/Season 01/a.mp4');
    expect(normalizeLibraryRelPath(encodeURIComponent('tv/剧/a.mp4'))).toBe('tv/剧/a.mp4');
    expect(normalizeLibraryRelPath('/tv/剧/a.mp4')).toBe('tv/剧/a.mp4');
    expect(normalizeLibraryRelPath('tv\\剧\\a.mp4')).toBe('tv/剧/a.mp4');
    expect(normalizeLibraryRelPath('')).toBeNull();
    expect(normalizeLibraryRelPath(null)).toBeNull();
  });
});
