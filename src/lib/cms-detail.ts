import { cmsRequestHeaders, parseDetail, parseDetailPageHtml } from './cms-parser';
import { fetchUpstream, getCache, setCache } from './fetch-utils';
import { checkUpstreamAllowed } from './ssrf';
import type { SourceConfig, VideoDetail } from './types';

/**
 * 采集站详情解析（服务端共用）：/api/detail 路由与订阅追更的后台刷新都走这里。
 *
 * 优先走列表接口 `?ac=videolist&ids=`，拿不到播放地址时（部分源需要爬详情页）
 * 降级到 detail 页 HTML 提取。把这段逻辑抽出来是为了避免订阅检查直接 HTTP
 * 自调 /api/detail（该接口需要登录 cookie，服务端内部无法携带）。
 */

/** 详情结果短缓存：换源测速/多人观看同一影片时避免重复打上游 */
const DETAIL_CACHE_TTL = 60 * 1000;

/** 带 HTTP 状态码的详情解析错误（路由层据此返回 400 / 404 / 502） */
export class CmsDetailError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'CmsDetailError';
    this.status = status;
  }
}

/** 解析客户端传来的 source 参数（整段 JSON），非法返回 null */
export function parseSourceConfig(raw: string | null | undefined): SourceConfig | null {
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as SourceConfig;
    if (!obj || !/^https?:\/\//.test(obj.url || '')) return null;
    return obj;
  } catch {
    return null;
  }
}

/**
 * 拉取某部片的详情（剧集地址列表 + 元数据）。
 *
 * @param source 点播源配置（key/name/url/detail）
 * @param id     采集站影片 ID
 * @param opts.baseUrl  可选：详情页根地址（不传时按 source.detail → 接口 origin 推导）
 * @param opts.useCache 是否读写 60 秒短缓存（默认 true；订阅手动检查传 false 拿最新）
 */
export async function fetchCmsDetail(
  source: SourceConfig,
  id: string,
  opts: { baseUrl?: string; useCache?: boolean } = {}
): Promise<VideoDetail> {
  const useCache = opts.useCache !== false;
  const baseUrl = (opts.baseUrl || '').trim();
  // 详情页根地址：显式 detail 优先，其次 baseUrl 参数，最后用接口地址的 origin 推导
  // （Apple CMS 的详情页通常与接口同域）。脏 URL 会让 new URL 抛错，已被 validate 拦截
  let detailRoot: string;
  try {
    detailRoot = (source.detail || baseUrl || new URL(source.url).origin).replace(/\/+$/, '');
  } catch {
    throw new CmsDetailError('无效的点播源配置', 400);
  }
  const cacheKey = `detail:${source.url}|${detailRoot}|${id}`;
  if (useCache) {
    const cached = getCache<VideoDetail>(cacheKey);
    if (cached) return cached;
  }

  // 用户可控地址发起服务端请求，先过 SSRF 校验（协议白名单 + 内网/保留地址）
  const listVerdict = await checkUpstreamAllowed(source.url);
  if (!listVerdict.ok) {
    throw new CmsDetailError(listVerdict.reason, 400);
  }

  let resolved: VideoDetail | null = null;

  // 1) 标准列表接口
  const api = `${source.url.replace(/\/+$/, '')}?ac=videolist&ids=${encodeURIComponent(id)}`;
  const res = await fetchUpstream(api, { timeoutMs: 10000, headers: cmsRequestHeaders() });
  if (res.ok) {
    const data = await res.json();
    try {
      const detail = parseDetail(data, source);
      if (detail.episodes.length > 0) {
        resolved = detail;
      }
      // 有详情但无播放地址 → 继续尝试详情页
    } catch {
      // 列表接口无内容 → 继续尝试详情页
    }
  }

  // 2) 详情页 HTML 提取
  if (!resolved && /^https?:\/\//.test(detailRoot)) {
    const detailVerdict = await checkUpstreamAllowed(detailRoot);
    if (!detailVerdict.ok) {
      throw new CmsDetailError(detailVerdict.reason, 400);
    }
    const detailUrl = `${detailRoot}/index.php/vod/detail/id/${id}.html`;
    const detailRes = await fetchUpstream(detailUrl, {
      timeoutMs: 10000,
      headers: { 'User-Agent': cmsRequestHeaders()['User-Agent'] },
    });
    if (detailRes.ok) {
      const html = await detailRes.text();
      resolved = parseDetailPageHtml(html, source);
    }
  }

  if (!resolved || resolved.episodes.length === 0) {
    throw new CmsDetailError('未找到播放资源', 404);
  }
  if (useCache) setCache(cacheKey, resolved, DETAIL_CACHE_TTL);
  return resolved;
}
