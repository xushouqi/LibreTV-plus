import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { checkLiveUrlAllowed } from '@/lib/ssrf';
import { fetchUpstream } from '@/lib/fetch-utils';
import { getLiveCache, setLiveCache } from '@/lib/live-cache';
import { currentAndNext, findChannelPrograms, parseXmltvDocument, type XmltvDocument } from '@/lib/xmltv';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
/** XMLTV 文件较大，放宽抓取超时 */
const FETCH_TIMEOUT_MS = 30_000;
const WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * 拉取并解析 XMLTV 节目单（支持 gzip）。
 * GET /api/live/epg?url=<xmltv>&channel=<tvgId>&name=<台名>&force=1
 * 解析结果（按频道索引 + 频道名别名索引、24h 时间窗裁剪）整体缓存 6 小时；单频道按需查询。
 * 匹配规则见 findChannelPrograms：台名归一化 → 英文别名 → tvg-id 归一化 → 原 id 直查，
 * 解决 51zmt 等节目单使用数字频道 id、与 M3U 的 tvg-id/台名不对齐导致节目单永远为空的问题。
 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const sp = new URL(req.url).searchParams;
  const url = sp.get('url')?.trim();
  const name = sp.get('name')?.trim() || undefined;
  // channel 可缺省：无 tvg-id 的频道仅凭台名也允许查节目单
  const channel = sp.get('channel')?.trim() || name;
  if (!url || !channel) return jsonError('缺少 url 或 channel 参数', 400);
  const force = sp.get('force') === '1';

  // 直播专用校验 + allowPrivate：与 playlist/stream/probe 同一把尺子，
  // LIVE_ALLOW_PRIVATE=1 时内网自建 IPTV 的 XMLTV 节目单才能拉取
  const verdict = await checkLiveUrlAllowed(url);
  if (!verdict.ok) return jsonError(verdict.reason, 403);

  const key = `live:epg:${url}`;
  let doc: XmltvDocument | undefined = force ? undefined : getLiveCache<XmltvDocument>(key);
  if (!doc) {
    try {
      const res = await fetchUpstream(url, { timeoutMs: FETCH_TIMEOUT_MS, retries: 0, allowPrivate: true });
      if (!res.ok) {
        return jsonError(`节目单地址请求失败: ${res.status}`, 502);
      }
      // gzip 由 parseXmltvDocument 内识别（fetch 对 .gz 不会自动解压）
      const buf = Buffer.from(await res.arrayBuffer());
      doc = parseXmltvDocument(buf, WINDOW_MS);
      setLiveCache(key, doc, CACHE_TTL_MS, buf.byteLength * 2);
    } catch (err) {
      return jsonError(`节目单地址请求失败: ${err instanceof Error ? err.message : '未知错误'}`, 502);
    }
  }

  const programs = findChannelPrograms(doc, channel, name);
  const { current, next } = currentAndNext(programs);

  return NextResponse.json(
    { channelId: channel, current, next, programs },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
