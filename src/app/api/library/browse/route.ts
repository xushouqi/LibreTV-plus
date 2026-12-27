import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { getLibraryConfig, isLibraryEnabled, resolveInsideRoot } from '@/lib/library-config';
import { listLibraryTasks } from '@/lib/library-service';
import { getLibraryIndexWithPosters } from '@/lib/library-index';
import { buildLibraryBrowse, emptyBrowseResponse } from '@/lib/library-browse';
import { readNfoFile } from '@/lib/library-nfo-read';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 媒体库浏览列表（登录鉴权）：
 *   GET /api/library/browse
 * 返回 { enabled, items: LibraryBrowseItem[], scannedAt }
 *
 * 数据来源 = 入库任务记录（已完成且有 outputPath，带原始元数据与集标题）
 *          + 媒体库目录扫描（movies/tv/variety 下的 mp4，含手动整理的文件）
 * 归并逻辑见 src/lib/library-browse.ts。mkv 等浏览器无法直接播放的格式不收录。
 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  if (!isLibraryEnabled()) {
    return NextResponse.json(emptyBrowseResponse());
  }
  const root = getLibraryConfig().root;
  const [tasks, snapshot] = await Promise.all([
    listLibraryTasks(),
    getLibraryIndexWithPosters(),
  ]);
  const result = await buildLibraryBrowse({
    tasks,
    entries: snapshot.entries,
    posters: snapshot.posters,
    resolveAbs: (relPath) => {
      try {
        return resolveInsideRoot(root, relPath);
      } catch {
        return null;
      }
    },
    readNfo: readNfoFile,
    now: Date.now(),
  });
  return NextResponse.json({
    enabled: true,
    items: result.items,
    scannedAt: Date.now(),
  });
}
