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

  it('剧集目录封面进入 posters 清单', async () => {
    await write('tv/两京十五日 (2026)/Season 01/两京十五日 (2026) - S01E01.mp4');
    await write('tv/两京十五日 (2026)/poster.jpg');
    const snap = await getLibraryIndexWithPosters({ force: true });
    expect(snap.posters).toContainEqual({
      dir: 'tv/两京十五日 (2026)',
      relPath: 'tv/两京十五日 (2026)/poster.jpg',
    });
  });
});
