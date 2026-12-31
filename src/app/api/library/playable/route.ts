import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { isLibraryEnabled } from '@/lib/library-config';
import { listLibraryTasks } from '@/lib/library-service';
import { getLibraryIndex } from '@/lib/library-index';
import { findLibraryCache, libraryFileUrl, type LibraryCacheTask } from '@/lib/library-match';
//xu 20261231 方案 C 按需转码：需转码文件返回带签名的转码播放列表地址
import { resolveLibraryPlaybackUrl } from '@/lib/library-transcode-service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 查询某部影片/某几集的媒体库缓存（已入库即视为缓存，播放页据此自动改用本地文件）。
 *
 * POST /api/library/playable
 *   { titles: string[], season?: number, episodes?: Array<number | { episode: number; url?: string }>, url?: string }
 * 返回 { enabled, byEpisode: Record<集号, 文件地址>, matched: number, active: boolean }
 *   - byEpisode 的键是集号（1 起），值是可直接播放的 `/api/library/file?path=...`；
 *   - active 表示该片是否还有排队中/下载中的入库任务（播放页据此轮询，完成后自动切缓存）。
 *
 * 两份数据合并匹配：
 *   1) 入库任务记录（completed 且有 outputPath）——可按播放地址精确命中；
 *   2) 媒体库目录索引（movies/tv/variety 下的 mp4）——任务记录被清理/截断或手动放入的文件也能命中。
 */

const MAX_EPISODES = 500;

interface EpisodeQuery {
  episode: number;
  url?: string;
}

function parseBody(body: unknown): {
  titles: string[];
  season: number;
  episodes: EpisodeQuery[];
  url?: string;
} {
  if (!body || typeof body !== 'object') throw new Error('请求体必须是 JSON 对象');
  const r = body as Record<string, unknown>;
  const titles = Array.isArray(r.titles)
    ? r.titles
        .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
        .slice(0, 5)
    : [];
  if (titles.length === 0) throw new Error('缺少片名 titles');
  const toPositiveInt = (v: unknown): number => {
    const n = parseInt(String(v ?? ''), 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const season = toPositiveInt(r.season) || 1;
  const episodesRaw = Array.isArray(r.episodes) ? r.episodes : [];
  const episodes: EpisodeQuery[] = [];
  for (const raw of episodesRaw) {
    if (episodes.length >= MAX_EPISODES) break;
    if (raw && typeof raw === 'object') {
      const e = raw as Record<string, unknown>;
      const ep = toPositiveInt(e.episode);
      if (!ep) continue;
      const u = typeof e.url === 'string' && e.url.trim() ? e.url.trim() : undefined;
      episodes.push({ episode: ep, url: u });
    } else {
      const ep = toPositiveInt(raw);
      if (ep) episodes.push({ episode: ep });
    }
  }
  const url = typeof r.url === 'string' && r.url.trim() ? r.url.trim() : undefined;
  return { titles, season, episodes, url };
}

export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  if (!isLibraryEnabled()) {
    return NextResponse.json({ enabled: false, byEpisode: {}, matched: 0, active: false });
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonError('请求体不是合法 JSON', 400);
  }
  let parsed: ReturnType<typeof parseBody>;
  try {
    parsed = parseBody(body);
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : '参数非法', 400);
  }

  const [tasks, indexEntries] = await Promise.all([listLibraryTasks(), getLibraryIndex()]);

  // 任务记录优先（带准确的 outputPath）；目录索引作为兜底补进来
  const candidates: LibraryCacheTask[] = [];
  const seenPaths = new Set<string>();
  for (const t of tasks) {
    if (t.status !== 'completed' || !t.outputPath) continue;
    if (seenPaths.has(t.outputPath)) continue;
    seenPaths.add(t.outputPath);
    candidates.push({
      id: t.id,
      kind: t.kind,
      // 任务标题是入库时的原始片名（可能不带年份），而目录索引的标题是目录名（带年份）。
      // 这里同时提供两种形态：匹配函数内部会对两边做年份归一化，两种都能命中。
      title: t.title,
      year: t.year,
      season: t.season,
      episode: t.episode,
      url: t.url,
      status: t.status,
      outputPath: t.outputPath,
    });
  }
  for (const e of indexEntries) {
    if (seenPaths.has(e.outputPath)) continue;
    seenPaths.add(e.outputPath);
    candidates.push({
      id: `idx:${e.outputPath}`,
      kind: e.kind,
      title: e.showName,
      season: e.season,
      episode: e.episode,
      url: '',
      status: 'completed',
      outputPath: e.outputPath,
    });
  }

  // 该片是否还有进行中的入库任务（只在配置了片名/目录名都能对上的情况下判断，宽松即可）
  const active = tasks.some(
    (t) =>
      (t.status === 'waiting' || t.status === 'downloading' || t.status === 'processing') &&
      parsed.titles.some((title) => {
        const a = title.trim();
        const b = t.title.trim();
        return a === b || a.startsWith(b) || b.startsWith(a);
      })
  );

  const byEpisode: Record<string, string> = {};
  const episodes: EpisodeQuery[] =
    parsed.episodes.length > 0 ? parsed.episodes : [{ episode: 1, url: parsed.url }];
  const hits: Array<{ episode: string; outputPath: string }> = [];
  for (const q of episodes) {
    const hit = findLibraryCache(candidates, {
      url: q.url ?? parsed.url,
      titles: parsed.titles,
      season: parsed.season,
      episode: q.episode,
    });
    if (hit?.outputPath) hits.push({ episode: String(q.episode), outputPath: hit.outputPath });
  }
  //xu 20261231 需转码（HEVC/AC-3/MKV 等）的文件给转码 m3u8，其余仍是直连文件地址；
  // 并发上限 4 解析（mp4 需 ffprobe 判断编码，整季 20 集串行会拖到几秒；非 mp4 容器不探测）
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = cursor++;
      if (i >= hits.length) return;
      const { episode, outputPath } = hits[i];
      const direct = libraryFileUrl(outputPath);
      byEpisode[episode] = await resolveLibraryPlaybackUrl(outputPath, direct).catch(() => direct);
    }
  };
  const workers: Array<Promise<void>> = [];
  for (let w = 0; w < Math.min(4, hits.length); w += 1) workers.push(worker());
  await Promise.all(workers);
  return NextResponse.json({
    enabled: true,
    byEpisode,
    matched: Object.keys(byEpisode).length,
    active,
  });
}
