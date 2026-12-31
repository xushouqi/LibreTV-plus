/**
 * 媒体库「按片名补海报」的封面检索（服务端）：
 *
 * 用于给没有本地海报（poster/folder 图片）的媒体库条目补图：
 *   1) 先按片名搜索部署者配置的点播源（sources.json 热更新文件 / DEFAULT_SOURCES），
 *      复用采集站搜索接口返回的 vod_pic，按片名匹配度挑最合适的一条；
 *   2) 所有点播源都搜不到时，兜底查豆瓣 suggest 接口；
 *   3) 把封面下载为条目目录下的 poster.jpg / poster.png（与入库命名规范一致）。
 *
 * 匹配打分都是纯函数（便于单测）；网络请求统一走 fetchUpstream / fetchWithSafeRedirects，
 * 自带 SSRF 校验与超时控制。
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import { cmsRequestHeaders, filterAdultResults, normalizeTitle, parseSearchList } from './cms-parser';
import { getEnvSources } from './env-sources';
import { fetchUpstream, fetchWithSafeRedirects } from './fetch-utils';
import { readSourcesFile } from './sources-store';
import type { LibraryKind } from './library-types';
import type { SearchResultItem, SourceConfig } from './types';

/** 海报检索的查询条件 */
export interface PosterQuery {
  title: string;
  year?: string;
  /** 条目类型：用于给匹配结果加分（电影优先「电影/片」类，剧集期优先「剧/综艺/动漫」类） */
  kind?: LibraryKind;
  /** 备选检索片名（片名清洗后的候选，主片名搜不到时依次再试；见 posterQueryVariants） */
  candidates?: string[];
}

/**
 * 由媒体库目录名/片名生成「海报检索片名」候选（按可靠度从高到低去重）：
 * 人工整理的目录名常带英文名、年份、合集/季数尾巴，直接搜会一无所获。
 * 例：「老友记.Friends」→「老友记」；「小谢尔顿 S1-S7 七季合集」→「小谢尔顿」；
 *     「基地第三季」→「基地」；「绝命毒师全5季+电影续命之徒」→「绝命毒师」；
 *     「1995.EVA 新世纪福音战士.95版+…」→「新世纪福音战士」。
 * 只做片名清洗，不改变匹配口径（仍由 scoreTitle 判定相关性）。
 */
export function posterQueryVariants(rawTitle: string): string[] {
  const raw = (rawTitle || '').trim();
  if (!raw) return [];
  const out: string[] = [];
  const push = (s: string) => {
    const t = (s || '').replace(/\s+/g, ' ').trim();
    if (t && !out.includes(t)) out.push(t);
  };
  push(raw);
  const cleaned = raw
    .replace(/^\s*(?:19|20)\d{2}\s*[.\-_]\s*/, '') // 前导年份：1995.EVA…
    .replace(/\s*[（(]\s*(?:19|20)\d{2}\s*[)）]\s*$/, '') // 末尾年份：（2026）
    .trim();
  push(cleaned);
  // 合集/季数/续集说明尾巴
  const noPack = cleaned
    .replace(/\s*(?:S\d{1,2}\s*[-~]\s*S?\d{1,2})?\s*(?:[0-9一二三四五六七八九十]+季)?\s*(?:合集|全集|套装|系列)\s*$/i, '')
    .replace(/\s*全\s*\d+\s*季.*$/u, '')
    .replace(/\s*\+\s*电影.*$/u, '')
    .replace(/\s*S\d{1,2}(?:\s*[-~]\s*S?\d{1,2})?\s*$/i, '')
    .replace(/\s*第\s*[0-9一二三四五六七八九十]+\s*季\s*$/u, '')
    .trim();
  push(noPack);
  // 「中文名.英文名」/「中文名.版本说明」：取第一段中文
  const parts = noPack
    .split(/\s*[.|｜]\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  const cjkPart = parts.find((p) => /[\u4e00-\u9fff]/.test(p));
  if (cjkPart) {
    push(cjkPart);
    // 「EVA 新世纪福音战士」这类中文前带英文缩写：去掉前导拉丁串再试一次
    const pureCjk = cjkPart.replace(/^[A-Za-z0-9\s:：\-_]+(?=[\u4e00-\u9fff])/, '').trim();
    if (pureCjk && pureCjk !== cjkPart) push(pureCjk);
  }
  return out.slice(0, 5);
}

/** 一次「按片名找封面」的结果：封面地址 + 请求失败的源 key（供外层做熔断） */
export interface PosterSearchResult {
  coverUrl: string | null;
  failedSourceKeys: string[];
  /** 实际命中的检索片名（用了备选片名时与 query.title 不同） */
  matchedTitle?: string;
}

/** 点播源搜索超时（毫秒） */
const SOURCE_SEARCH_TIMEOUT_MS = 8000;
/** 豆瓣 suggest 超时（毫秒） */
const DOUBAN_SUGGEST_TIMEOUT_MS = 6000;
/** 封面图片下载超时（毫秒） */
const POSTER_DOWNLOAD_TIMEOUT_MS = 20_000;
/** 封面图片大小上下限：太小多半是占位图/错误页，太大不是海报 */
const POSTER_MIN_BYTES = 1024;
const POSTER_MAX_BYTES = 10 * 1024 * 1024;

const DOUBAN_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

/**
 * 当前配置的点播源（热更新文件优先，未保存过回退 DEFAULT_SOURCES）。
 * 过滤掉成人源：补海报只面向正常影片。
 */
export function resolvePosterSources(): SourceConfig[] {
  const list = readSourcesFile() ?? getEnvSources();
  return list.filter((s) => !s.isAdult);
}

/**
 * 查询名之后的紧跟内容是不是「续作编号」：
 *   - `钢铁侠3`、`美国队长4：新世界秩序` → 续作，不算命中；
 *   - `黑寡妇2021`、`钢铁侠(2008)` 归一化后是四位年份 → 不算续作（采集站常把年份写进片名）。
 */
function isSequelNumber(rest: string): boolean {
  if (!/^\d/.test(rest)) return false;
  return !/^(?:19|20)\d{2}(?!\d)/.test(rest);
}

/**
 * 去掉标题里紧跟片名的续作编号（如「复仇者联盟4终局之战」→「复仇者联盟终局之战」）：
 * 仅去掉片名根之后的第一组数字，找不到可去数字时返回原串。
 */
function stripSequelNumber(normalized: string): string {
  return normalized.replace(/^([^\d]+?)\d+/, '$1');
}

/**
 * 单个搜索结果与查询的匹配打分；返回 -1 表示不相关。
 *
 * 规则：
 *   - 归一化后完全相等 → 100（最可信）；
 *   - 以查询名为前缀 → 70（如「黑寡妇（夺命黑寡妇）」）；
 *   - 包含查询名 → 50；
 *   - 查询名后紧邻续作编号（「钢铁侠」vs「钢铁侠3」）视为不同续作，不算前缀/包含命中；
 *   - 查询名比源站片名长、且多出的是副标题（「美国队长4：新世界秩序」vs「美国队长4」）→ 60；
 *   - 源站片名多一个续作编号、其余完全相同且年份一致（「复仇者联盟：终局之战」vs「复仇者联盟4：终局之战」）
 *     → 90（必须年份一致，否则宁可不出图也不认错片子）；
 *   - 年份一致 +10，类型与条目类型相符 +5。
 */
export function scoreTitle( //xu 20261229 导出供自动换源复用同一套片名匹配打分
  name: string,
  targetNormalized: string,
  year: string | undefined,
  query: PosterQuery,
  typeHint: string
): number {
  const n = normalizeTitle(name || '');
  if (!n || !targetNormalized) return -1;
  const y = (year || '').trim();
  const qy = (query.year || '').trim();
  const yearMatches = Boolean(qy && y && y === qy);
  let score: number;
  if (n === targetNormalized) {
    score = 100;
  } else if (n.startsWith(targetNormalized)) {
    const rest = n.slice(targetNormalized.length);
    if (isSequelNumber(rest)) return -1;
    score = 70;
  } else if (targetNormalized.startsWith(n) && n.length >= 2) {
    // 库内片名比源站长：多出来的是副标题（「美国队长4：新世界秩序」→「美国队长4」），
    // 若紧跟的是续作编号（「无限传奇 23部合集」→「无限传奇」）则不认
    const rest = targetNormalized.slice(n.length);
    if (isSequelNumber(rest)) return -1;
    score = 60;
  } else if (yearMatches && stripSequelNumber(n) !== n && stripSequelNumber(n) === targetNormalized) {
    // 源站片名带续作编号（「雷神2：黑暗世界」）而库内没有，且年份一致才认
    score = 90;
  } else {
    const idx = n.indexOf(targetNormalized);
    if (idx < 0) return -1;
    const rest = n.slice(idx + targetNormalized.length);
    if (isSequelNumber(rest)) return -1;
    score = 50;
  }
  if (yearMatches) score += 10;
  if (typeHint) {
    const t = typeHint.toLowerCase();
    if (query.kind === 'movie' && /(电影|片)/.test(t)) score += 5;
    if (query.kind && query.kind !== 'movie' && /(剧|综艺|动漫|动画|番剧)/.test(t)) score += 5;
  }
  return score;
}

/** 从采集站搜索结果里挑出最匹配且带封面地址的一条；没有返回 null */
export function pickBestSearchResult(results: SearchResultItem[], query: PosterQuery): SearchResultItem | null {
  const target = normalizeTitle(query.title || '');
  if (!target) return null;
  const usable = filterAdultResults(results, true).filter((r) => /^https?:\/\//i.test((r.pic || '').trim()));
  let best: SearchResultItem | null = null;
  let bestScore = -1;
  for (const item of usable) {
    const score = scoreTitle(item.name || '', target, item.year, query, item.typeName || '');
    if (score > bestScore) {
      best = item;
      bestScore = score;
    }
  }
  return bestScore > 0 ? best : null;
}

/** 从豆瓣 suggest 的返回数组里挑出最匹配的封面地址；没有返回 null */
export function pickDoubanSuggestCover(raw: unknown, query: PosterQuery): string | null {
  if (!Array.isArray(raw)) return null;
  const target = normalizeTitle(query.title || '');
  if (!target) return null;
  let best: string | null = null;
  let bestScore = -1;
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const img = typeof r.img === 'string' ? r.img.trim() : '';
    if (!/^https?:\/\//i.test(img)) continue;
    const title = typeof r.title === 'string' ? r.title : '';
    const sub = typeof r.sub_title === 'string' ? r.sub_title : '';
    const year = typeof r.year === 'string' ? r.year : '';
    // 豆瓣 type：movie / tv，映射成类型提示参与加分
    const rawType = typeof r.type === 'string' ? r.type.toLowerCase() : '';
    let typeHint = '';
    if (rawType === 'movie') typeHint = '电影';
    else if (rawType === 'tv') typeHint = '剧集';
    const score = Math.max(
      // 中文名与英文名（sub_title）都参与匹配：如实测的 The Housemaid
      scoreTitle(title, target, year, query, typeHint),
      scoreTitle(sub, target, year, query, typeHint)
    );
    if (score > bestScore) {
      best = img;
      bestScore = score;
    }
  }
  return bestScore > 0 ? best : null;
}

/** 豆瓣 suggest 兜底：按片名查封面（失败/无结果返回 null，不抛错） */
export async function searchPosterFromDouban(
  query: PosterQuery,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<string | null> {
  const title = (query.title || '').trim();
  if (!title) return null;
  try {
    const url = `https://movie.douban.com/j/subject_suggest?q=${encodeURIComponent(title)}`;
    const res = await fetchUpstream(url, {
      timeoutMs: opts.timeoutMs ?? DOUBAN_SUGGEST_TIMEOUT_MS,
      headers: { 'User-Agent': DOUBAN_UA, Referer: 'https://movie.douban.com/', Accept: 'application/json' },
      signal: opts.signal,
    });
    if (!res.ok) return null;
    return pickDoubanSuggestCover(await res.json(), query);
  } catch {
    return null;
  }
}

/**
 * 按片名找封面：先依次尝试点播源（跳过被熔断的源），都搜不到再兜底豆瓣 suggest。
 * 返回的 failedSourceKeys 是本次「请求失败」的源，供调用方累计后熔断。
 */
export async function searchPosterCover(
  query: PosterQuery,
  sources: SourceConfig[],
  opts: {
    signal?: AbortSignal;
    skipSourceKeys?: Set<string>;
    timeoutMs?: number;
    /** 备选检索片名（清洗后的片名候选，主片名搜不到时按顺序再试） */
    fallbackTitles?: string[];
  } = {}
): Promise<PosterSearchResult> {
  const failedSourceKeys: string[] = [];
  const timeoutMs = opts.timeoutMs ?? SOURCE_SEARCH_TIMEOUT_MS;
  const title = (query.title || '').trim();
  if (!title) return { coverUrl: null, failedSourceKeys };

  // 候选片名：主片名优先，其次备选（去重、去空）
  const titles: string[] = [title];
  for (const t of opts.fallbackTitles || []) {
    const v = (t || '').trim();
    if (v && !titles.includes(v)) titles.push(v);
  }

  const trySources = async (candidateTitle: string): Promise<string | null> => {
    const candidateQuery: PosterQuery = { ...query, title: candidateTitle };
    for (const source of sources) {
      if (opts.signal?.aborted) break;
      if (!source?.url || !/^https?:\/\//i.test(source.url)) continue;
      if (source.isAdult) continue;
      if (opts.skipSourceKeys?.has(source.key)) continue;
      try {
        const api = `${source.url.replace(/\/+$/, '')}?ac=videolist&wd=${encodeURIComponent(candidateTitle)}`;
        const res = await fetchUpstream(api, {
          timeoutMs,
          headers: cmsRequestHeaders(),
          signal: opts.signal,
        });
        if (!res.ok) {
          failedSourceKeys.push(source.key);
          continue;
        }
        const data: unknown = await res.json();
        const list = parseSearchList(data, source);
        const best = pickBestSearchResult(list, candidateQuery);
        const pic = (best?.pic || '').trim();
        if (best && /^https?:\/\//i.test(pic)) return pic;
      } catch {
        // 网络错误 / 超时 / JSON 解析失败：记入失败源，继续尝试下一个
        failedSourceKeys.push(source.key);
      }
    }
    return null;
  };

  for (const candidateTitle of titles) {
    if (opts.signal?.aborted) break;
    const hit = await trySources(candidateTitle);
    if (hit) {
      return {
        coverUrl: hit,
        failedSourceKeys,
        ...(candidateTitle !== title ? { matchedTitle: candidateTitle } : {}),
      };
    }
  }
  if (opts.signal?.aborted) return { coverUrl: null, failedSourceKeys };
  // 点播源全部没结果 → 豆瓣 suggest 兜底（同样按候选片名顺序试）
  for (const candidateTitle of titles) {
    if (opts.signal?.aborted) break;
    const douban = await searchPosterFromDouban(
      { ...query, title: candidateTitle },
      { signal: opts.signal, timeoutMs: DOUBAN_SUGGEST_TIMEOUT_MS }
    );
    if (douban) {
      return {
        coverUrl: douban,
        failedSourceKeys,
        ...(candidateTitle !== title ? { matchedTitle: candidateTitle } : {}),
      };
    }
  }
  return { coverUrl: null, failedSourceKeys };
}

/** 取 URL 的 host（非法 URL 返回空串） */
function safeHostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/** 下载封面时的请求头：统一浏览器 UA，豆瓣图床额外带 Referer */
function posterDownloadHeaders(isDouban: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': DOUBAN_UA,
    Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
  };
  if (isDouban) {
    headers.Referer = 'https://movie.douban.com/';
  }
  return headers;
}

/** 下载封面的详细结果：失败时带上可读原因，便于补海报任务记录到逐条错误里 */
export interface PosterDownloadOutcome {
  fileName: string | null;
  /** 失败原因（中文）；成功时缺省 */
  error?: string;
}

/** 把写入文件阶段的 errno 翻译成运维能直接看懂的中文原因 */
function describeWriteError(err: unknown): string {
  const e = err as NodeJS.ErrnoException;
  const code = e?.code || '';
  if (code === 'EACCES' || code === 'EPERM') return `目标目录不可写（权限不足，${code}）`;
  if (code === 'ENOSPC') return '磁盘空间不足（ENOSPC）';
  if (code === 'EROFS') return '目标目录只读（EROFS）';
  if (code === 'ENOENT') return '目标目录不存在（ENOENT）';
  const detail = [code, e?.message].filter(Boolean).join(' ');
  return detail || '写入文件失败';
}

/**
 * 下载封面并写入条目目录（poster.jpg / poster.png，先写临时文件再原子 rename）。
 * 返回详细结果：下载阶段失败（网络/非 2xx/非图片/尺寸不符）给出原因；
 * 写盘阶段失败（权限不足/磁盘满等）单独标注为「封面写入失败」，不再被吞成一句「下载失败」。
 */
export async function downloadPosterImageDetailed(
  coverUrl: string,
  dirAbs: string,
  opts: { signal?: AbortSignal; timeoutMs?: number; fileName?: string } = {}
): Promise<PosterDownloadOutcome> {
  if (!coverUrl || !/^https?:\/\//i.test(coverUrl)) return { fileName: null, error: '封面地址无效' };
  try {
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? POSTER_DOWNLOAD_TIMEOUT_MS);
    const merged = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    // 豆瓣图床（img*.doubanio.com）对无 Referer 的请求直接回 418 + 14 字节错误页，
    // 必须带豆瓣来源页；其它图床部分也校验 UA，统一带浏览器 UA。
    const isDouban = /(^|\.)doubanio\.com$/i.test(safeHostOf(coverUrl));
    const { res } = await fetchWithSafeRedirects(
      coverUrl,
      { signal: merged, headers: posterDownloadHeaders(isDouban) },
      {}
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { fileName: null, error: `封面下载失败：HTTP ${res.status}` };
    }
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct && !ct.startsWith('image/')) {
      await res.body?.cancel().catch(() => {});
      return { fileName: null, error: `封面下载失败：返回的不是图片（${ct}）` };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < POSTER_MIN_BYTES) {
      return { fileName: null, error: `封面下载失败：图片过小（${buf.length} 字节）` };
    }
    if (buf.length > POSTER_MAX_BYTES) {
      return { fileName: null, error: `封面下载失败：图片过大（${buf.length} 字节）` };
    }
    const defaultName = ct.includes('png') ? 'poster.png' : 'poster.jpg';
    // 指定文件名时按目标扩展名纠正（如 <视频基名>-poster.jpg），保证 Content-Type 与扩展名一致
    const baseName =
      opts.fileName && /\.(jpe?g|png)$/i.test(opts.fileName)
        ? opts.fileName.replace(/\.(jpe?g|png)$/i, '')
        : 'poster';
    const ext = opts.fileName && /\.(jpe?g|png)$/i.test(opts.fileName)
      ? (opts.fileName.toLowerCase().endsWith('.png') ? '.png' : '.jpg')
      : defaultName.replace(/^poster/, '');
    const fileName = `${baseName}${ext}`;
    const dest = path.join(dirAbs, fileName);
    const tmp = path.join(dirAbs, `.${path.basename(dest)}.tmp`);
    try {
      await fsp.writeFile(tmp, buf);
      await fsp.rename(tmp, dest);
    } catch (writeErr) {
      await fsp.unlink(tmp).catch(() => {});
      return { fileName: null, error: `封面写入失败：${describeWriteError(writeErr)}` };
    }
    return { fileName };
  } catch (err) {
    // 网络错误 / 超时 / 重定向被拒 / SSRF 拦截等
    const detail = err instanceof Error ? err.message : String(err);
    return { fileName: null, error: `封面下载失败：${detail || '网络请求异常'}` };
  }
}

/**
 * 下载封面并写入条目目录（poster.jpg / poster.png，先写临时文件再原子 rename）。
 * 失败返回 null（不抛错）；只需区分成功/失败时用它，需要失败原因用 downloadPosterImageDetailed。
 */
export async function downloadPosterImage(
  coverUrl: string,
  dirAbs: string,
  opts: { signal?: AbortSignal; timeoutMs?: number; fileName?: string } = {}
): Promise<{ fileName: string } | null> {
  const out = await downloadPosterImageDetailed(coverUrl, dirAbs, opts);
  return out.fileName ? { fileName: out.fileName } : null;
}
