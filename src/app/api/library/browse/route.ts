import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { getLibraryConfig, isLibraryEnabled, resolveInsideRoot } from '@/lib/library-config';
import { listLibraryTasks } from '@/lib/library-service';
import { getLibraryIndexWithPosters } from '@/lib/library-index';
import { buildLibraryBrowse, emptyBrowseResponse } from '@/lib/library-browse';
import { readNfoFile } from '@/lib/library-nfo-read';
//xu 20261231 方案 C 按需转码：HEVC/MKV 等不能被两端直接播放的文件下发转码播放列表地址
import { resolveLibraryPlaybackUrl } from '@/lib/library-transcode-service';
import { applyDoubanLinkToItem } from '@/lib/library-douban';
import {
  listLibraryDoubanLinks,
  scheduleLibraryDoubanAutoMatch,
} from '@/lib/library-douban-service';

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
  // 豆瓣关联：已关联的条目按豆瓣词条覆盖封面 / 简介 / 演员 / 导演 / 类型 / 地区 / 年份；
  // 未关联的条目排进后台自动匹配队列（不阻塞本次响应），客户端据 autoMatching 稍后刷新。
  const doubanLinks = await listLibraryDoubanLinks().catch(() => ({}) as Record<string, never>);
  const items = result.items.map((it) => applyDoubanLinkToItem(it, doubanLinks[it.id]));
  let autoMatching = false;
  try {
    autoMatching = await scheduleLibraryDoubanAutoMatch(
      result.items.map((it) => ({ id: it.id, title: it.title, year: it.year, kind: it.kind }))
    );
  } catch {
    // 自动匹配调度失败（如数据目录不可写）不影响媒体库浏览
  }
  return NextResponse.json({
    enabled: true,
    items,
    scannedAt: Date.now(),
    autoMatching,
  });
}
