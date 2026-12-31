import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getLibraryIndexWithPosters, invalidateLibraryIndex } from './library-index';

let root = '';

async function write(rel: string, content = 'FAKE'): Promise<void> {
  const abs = path.join(root, rel);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, content, 'utf8');
}

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-index-'));
  process.env.LIBRARY_ROOT = root;
  invalidateLibraryIndex();
  const g = globalThis as unknown as Record<string, unknown>;
  delete g['__libretv_library_index__'];
});

afterEach(async () => {
  delete process.env.LIBRARY_ROOT;
  const g = globalThis as unknown as Record<string, unknown>;
  delete g['__libretv_library_index__'];
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
});

describe('scanLibrary 封面归属', () => {
  it('单片影片目录：目录级 poster 归属这部片（含 folder.jpg 别名）', async () => {
    await write('movies/盗梦空间 (2010)/盗梦空间 (2010).mp4');
    await write('movies/盗梦空间 (2010)/folder.jpg');
    const snap = await getLibraryIndexWithPosters({ force: true });
    const byPath = new Map(snap.entries.map((e) => [e.outputPath, e.posterPath]));
    expect(byPath.get('movies/盗梦空间 (2010)/盗梦空间 (2010).mp4')).toBe('movies/盗梦空间 (2010)/folder.jpg');
  });

  it('合集目录：每部电影用自己的同名封面，目录级 poster 不套给没有同名封面的影片', async () => {
    await write('movies/合集/分类/01.钢铁侠.mp4');
    await write('movies/合集/分类/02.黑寡妇.mp4');
    await write('movies/合集/分类/01.钢铁侠-poster.jpg');
    await write('movies/合集/分类/poster.jpg');

    const snap = await getLibraryIndexWithPosters({ force: true });
    const byPath = new Map(snap.entries.map((e) => [e.outputPath, e.posterPath]));
    expect(byPath.get('movies/合集/分类/01.钢铁侠.mp4')).toBe('movies/合集/分类/01.钢铁侠-poster.jpg');
    expect(byPath.get('movies/合集/分类/02.黑寡妇.mp4')).toBeUndefined();
    // 目录级封面清单仍被扫描到（目录本身有封面）
    expect(snap.posters).toContainEqual({ dir: 'movies/合集/分类', relPath: 'movies/合集/分类/poster.jpg' });
  });

  it('movies 根目录散文件：用同名封面', async () => {
    await write('movies/独居女孩.mp4');
    await write('movies/独居女孩-poster.jpg');
    const snap = await getLibraryIndexWithPosters({ force: true });
    const entry = snap.entries.find((e) => e.outputPath === 'movies/独居女孩.mp4')!;
    expect(entry.posterPath).toBe('movies/独居女孩-poster.jpg');
  });

  it('目录里同时有 mp4 与子目录时不继承目录级封面（防范未归类目录）', async () => {
    await write('movies/嵌套/嵌套.mp4');
    await write('movies/嵌套/花絮/花絮.mp4');
    await write('movies/嵌套/poster.jpg');
    const snap = await getLibraryIndexWithPosters({ force: true });
    const byPath = new Map(snap.entries.map((e) => [e.outputPath, e.posterPath]));
    expect(byPath.get('movies/嵌套/嵌套.mp4')).toBeUndefined();
    expect(byPath.get('movies/嵌套/花絮/花絮.mp4')).toBeUndefined();
  });

  it('剧集结构挪进 movies（八仙）：顶层目录的 poster 下传给 Season 目录里的 mp4', async () => {
    await write('movies/八仙！ (2026)/Season 01/八仙！ (2026) - S01E01.mp4');
    await write('movies/八仙！ (2026)/Season 01/八仙！ (2026) - S01E02.mp4');
    await write('movies/八仙！ (2026)/poster.jpg');
    await write('movies/八仙！ (2026)/tvshow.nfo', '<tvshow><title>八仙！</title></tvshow>');
    const snap = await getLibraryIndexWithPosters({ force: true });
    const byPath = new Map(snap.entries.map((e) => [e.outputPath, e.posterPath]));
    expect(byPath.get('movies/八仙！ (2026)/Season 01/八仙！ (2026) - S01E01.mp4')).toBe('movies/八仙！ (2026)/poster.jpg');
    expect(byPath.get('movies/八仙！ (2026)/Season 01/八仙！ (2026) - S01E02.mp4')).toBe('movies/八仙！ (2026)/poster.jpg');
  });

  it('剧集结构目录识别：带 SxxExx 文件但无子目录时目录级 poster 也生效；普通嵌套目录不误判', async () => {
    await write('movies/某剧 (2024)/某剧 S01E01.mp4');
    await write('movies/某剧 (2024)/poster.jpg');
    await write('movies/某剧 (2024)/花絮/花絮.mp4');
    const snap = await getLibraryIndexWithPosters({ force: true });
    const byPath = new Map(snap.entries.map((e) => [e.outputPath, e.posterPath]));
    expect(byPath.get('movies/某剧 (2024)/某剧 S01E01.mp4')).toBe('movies/某剧 (2024)/poster.jpg');
    // 子目录「花絮」不是 Season 结构：其下 mp4 继承顶层 poster（剧集结构目录下子级拿顶层封面）
    expect(byPath.get('movies/某剧 (2024)/花絮/花絮.mp4')).toBe('movies/某剧 (2024)/poster.jpg');
  });

  it('movies 根目录的 poster.jpg 不登记、也不归属散文件（避免所有散文件共用一张封面）', async () => {
    await write('movies/散文件.mp4');
    await write('movies/另一部.mp4');
    await write('movies/poster.jpg');
    const snap = await getLibraryIndexWithPosters({ force: true });
    expect(snap.posters.some((p) => p.dir === 'movies')).toBe(false);
    const byPath = new Map(snap.entries.map((e) => [e.outputPath, e.posterPath]));
    expect(byPath.get('movies/散文件.mp4')).toBeUndefined();
    expect(byPath.get('movies/另一部.mp4')).toBeUndefined();
  });

  it('剧集目录封面进入 posters 清单', async () => {
    await write('tv/两京十五日 (2026)/Season 01/两京十五日 (2026) - S01E01.mp4');
    await write('tv/两京十五日 (2026)/poster.jpg');
    const snap = await getLibraryIndexWithPosters({ force: true });
    expect(snap.posters).toContainEqual({
      dir: 'tv/两京十五日 (2026)',
      relPath: 'tv/两京十五日 (2026)/poster.jpg',
    });
  });

  it('综艺入库落 tv 目录可被扫描；历史 variety/ 目录仍兼容扫描', async () => {
    await write('tv/某综艺 (2026)/Season 01/某综艺 (2026) - S01E01.mp4');
    await write('variety/老综艺 (2025)/Season 01/老综艺 (2025) - S01E01.mp4');
    const snap = await getLibraryIndexWithPosters({ force: true });
    const paths = snap.entries.map((e) => e.outputPath);
    expect(paths).toContain('tv/某综艺 (2026)/Season 01/某综艺 (2026) - S01E01.mp4');
    expect(paths).toContain('variety/老综艺 (2025)/Season 01/老综艺 (2025) - S01E01.mp4');
  });

  it('合集目录下的子目录各算一部剧（漫威系列合集）；分季/版本目录不拆分', async () => {
    // 合集目录：tv/漫威宇宙系列剧集合集/<剧名>/...
    await write('tv/漫威宇宙系列剧集合集/假如/假如 S02/What If S02E01.VINEnc.mp4');
    await write('tv/漫威宇宙系列剧集合集/假如/假如 S02/What If S02E02.VINEnc.mp4');
    await write('tv/漫威宇宙系列剧集合集/鹰眼/S01E01.mkv'); // 20261231：mkv 也收录（方案 C 转码播放）
    await write('tv/漫威宇宙系列剧集合集/鹰眼/S01E02.mp4');
    await write('tv/漫威宇宙系列剧集合集/洛基/洛基 S02/S02E01.mp4');
    await write('tv/漫威宇宙系列剧集合集/洛基/洛基 S01/S01E01.mp4');
    // 合集目录自身的封面
    await write('tv/漫威宇宙系列剧集合集/poster.jpg');
    // 普通剧的分季目录、版本目录不拆分
    await write('tv/老友记.Friends/老友记第1季/老友记.friends.s01e01.mp4');
    await write('tv/安娜/8集版/Anna.S01E01.mp4');
    await write('tv/小谢尔顿 S1-S7 七季合集/S01/S01E01.mp4');

    const snap = await getLibraryIndexWithPosters({ force: true });
    const byPath = new Map(snap.entries.map((e) => [e.outputPath, e]));

    // 合集下每部子剧各自独立：showName=子目录名，showDir=合集/子剧
    const whatIf = byPath.get('tv/漫威宇宙系列剧集合集/假如/假如 S02/What If S02E01.VINEnc.mp4')!;
    expect(whatIf.showName).toBe('假如');
    expect(whatIf.showDir).toBe('tv/漫威宇宙系列剧集合集/假如');
    expect(whatIf.season).toBe(2);
    expect(whatIf.episode).toBe(1);

    const hawkeye = byPath.get('tv/漫威宇宙系列剧集合集/鹰眼/S01E02.mp4')!;
    expect(hawkeye.showName).toBe('鹰眼');
    expect(hawkeye.showDir).toBe('tv/漫威宇宙系列剧集合集/鹰眼');
    expect(hawkeye.season).toBe(1);
    expect(hawkeye.episode).toBe(2);

    const loki = byPath.get('tv/漫威宇宙系列剧集合集/洛基/洛基 S02/S02E01.mp4')!;
    expect(loki.showName).toBe('洛基');
    expect(loki.showDir).toBe('tv/漫威宇宙系列剧集合集/洛基');
    expect(loki.season).toBe(2);

    // 同一合集下不同子剧的集互不覆盖（同一季同一集号也各算各的）
    const lokiEp = snap.entries.filter((e) => e.showDir === 'tv/漫威宇宙系列剧集合集/洛基');
    expect(lokiEp).toHaveLength(2);

    // 分季目录、版本目录仍归原来的剧
    expect(byPath.get('tv/老友记.Friends/老友记第1季/老友记.friends.s01e01.mp4')!.showName).toBe('老友记.Friends');
    expect(byPath.get('tv/老友记.Friends/老友记第1季/老友记.friends.s01e01.mp4')!.showDir).toBe('tv/老友记.Friends');
    expect(byPath.get('tv/安娜/8集版/Anna.S01E01.mp4')!.showName).toBe('安娜');
    expect(byPath.get('tv/安娜/8集版/Anna.S01E01.mp4')!.showDir).toBe('tv/安娜');
    expect(byPath.get('tv/小谢尔顿 S1-S7 七季合集/S01/S01E01.mp4')!.showName).toBe('小谢尔顿 S1-S7 七季合集');

    // 合集目录封面保留在 posters 清单里（供子剧无封面时兜底）
    expect(snap.posters).toContainEqual({
      dir: 'tv/漫威宇宙系列剧集合集',
      relPath: 'tv/漫威宇宙系列剧集合集/poster.jpg',
    });
  });
});
