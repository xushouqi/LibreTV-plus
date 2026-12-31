import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { getLibraryConfig, isLibraryEnabled, resolveInsideRoot } from '@/lib/library-config';
import { listLibraryTasks } from '@/lib/library-service';
import { getLibraryIndexWithPosters } from '@/lib/library-index';
import { buildLibraryBrowse, emptyBrowseResponse } from '@/lib/library-browse';
import { readNfoFile } from '@/lib/library-nfo-read';
//xu 20261231 方案 C 按需转码：HEVC/MKV 等不能被两端直接播放的文件下发转码播放列表地址
import { resolveLibraryPlaybackUrl } from '@/lib/library-transcode-service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 媒体库浏览列表（登录鉴权）：
 *   GET /api/library/browse
 * 返回 { enabled, items: LibraryBrowseItem[], scannedAt }
 *
 * 数据来源 = 入库任务记录（已完成且有 outputPath，带原始元数据与集标题）
 *          + 媒体库目录扫描（movies/tv/variety 下的视频文件，含手动整理的文件）
 * 归并逻辑见 src/lib/library-browse.ts。
 * 20261231 方案 C：mkv 等非 mp4 容器也收录，播放地址由 resolveLibraryPlaybackUrl
 * 统一下发——可直接播放的 mp4 给 /api/library/file，需要转码的给转码 m3u8 播放列表。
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
    //xu 20261231 需转码（HEVC/AC-3/MKV 等）的文件返回带签名的转码 m3u8，其余保持直连
    resolvePlaybackUrl: (relPath, directUrl) => resolveLibraryPlaybackUrl(relPath, directUrl),
    now: Date.now(),
  });
  return NextResponse.json({
    enabled: true,
    items: result.items,
    scannedAt: Date.now(),
  });
}
