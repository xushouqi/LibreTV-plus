/**
 * 媒体库条目 ↔ 豆瓣词条关联的纯逻辑（无 node/网络依赖，便于单测）：
 *
 * 1. 解析豆瓣 suggest / rexxar 接口返回，得到候选词条与关联详情；
 * 2. 片名 + 年份 + 类型的匹配打分（自动关联挑「最匹配」的那一条）；
 * 3. 把关联到的豆瓣词条套用到媒体库浏览条目上（封面、简介、演员、导演、类型、地区、年份）。
 *
 * 网络请求与落盘见 library-douban-service.ts；接口见 /api/library/douban/*。
 */

import { normalizeTitle } from './cms-parser';
import type { LibraryBrowseItem, LibraryDoubanInfo, LibraryKind } from './library-types';

/** 请求豆瓣时统一的浏览器 UA（与豆瓣推荐 / 补海报一致） */
export const DOUBAN_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

/** 搜索候选项（豆瓣 suggest 返回的条目，字段可能不全） */
export interface DoubanCandidate {
  id: string;
  title: string;
  originalTitle?: string;
  year?: string;
  cover?: string;
  url?: string;
  /** 可选：条目类型 / 评分（suggest 不返回，精化打分时可由调用方补齐） */
  kind?: 'movie' | 'tv';
  rating?: string;
}

/** 落盘的关联详情（来自豆瓣 rexxar 条目详情） */
export interface LibraryDoubanLink {
  /** 豆瓣条目 id（subject id） */
  subjectId: string;
  title: string;
  originalTitle?: string;
  year?: string;
  /** 豆瓣封面原图地址（img*.doubanio.com） */
  cover?: string;
  /** 评分（一位小数字符串，如 "9.1"） */
  rating?: string;
  /** 豆瓣条目类型：movie / tv（综艺在豆瓣也归 tv） */
  kind?: 'movie' | 'tv';
  url?: string;
  desc?: string;
  genres?: string[];
  director?: string;
  actors?: string[];
  area?: string;
  /** true = 手动选择；false/缺省 = 自动匹配 */
  manual?: boolean;
  /** 关联建立时间（毫秒） */
  linkedAt: number;
}

/** 匹配查询条件（自动关联 / 搜索推荐共用） */
export interface DoubanMatchQuery {
  title: string;
  year?: string;
  /** 媒体库条目类型：决定电影 / 剧集（含综艺）的类型加分 */
  kind?: LibraryKind;
}

/**
 * 归一化后的季后缀（空白与标点已被 normalizeTitle 去掉）：
 * 「第一季」「第2季」「第二部」「season1」「s01」。
 * 不把裸数字当季后缀——「钢铁侠3」是续集电影，不是第三季。
 */
const SEASON_SUFFIX_RE = /^(?:第[0-9一二三四五六七八九十百零两]+[季部]|season\d+|s\d{1,2})$/i;

function isSeasonSuffix(rest: string): boolean {
  return Boolean(rest) && SEASON_SUFFIX_RE.test(rest);
}

/**
 * 查询名之后的紧跟内容是不是「续作编号」：
 * `钢铁侠3` 与 `钢铁侠` 是不同作品（不算同名命中）；`xx2021` 是年份，不算续作。
 */
function isSequelNumber(rest: string): boolean {
  if (!/^\d/.test(rest)) return false;
  return !/^(?:19|20)\d{2}(?!\d)/.test(rest);
}

/**
 * 单个候选词条与查询的匹配打分；返回 -1 表示不相关。
 *
 * 规则（对中文名与原名取较高分）：
 *   - 归一化后完全相等 → 100；
 *   - 候选名 = 查询名 + 季后缀（「绝命毒师」vs「绝命毒师 第一季」）→ 88；
 *   - 候选名以查询名开头 → 72（紧跟续作编号的视为不同续作，不命中）；
 *   - 查询名以候选名开头（「美国队长4：新世界秩序」vs「美国队长4」）→ 60；
 *   - 包含查询名 → 50（紧跟续作编号不算）；
 *   - 年份一致 +12，相差 1 年 +2（跨年上映），电影年份相差较大 -4；
 *   - 类型一致（电影↔movie，剧集/综艺↔tv）+8，不一致 -15；
 *   - 有评分加 rating*0.1（仅用于同分破平）。
 */
export function scoreDoubanCandidate(candidate: DoubanCandidate, query: DoubanMatchQuery): number {
  const qt = normalizeTitle(query.title || '');
  if (!qt) return -1;
  let best = -1;
  for (const rawName of [candidate.title, candidate.originalTitle]) {
    if (!rawName) continue;
    const n = normalizeTitle(rawName);
    if (!n) continue;
    let score: number;
    if (n === qt) {
      score = 100;
    } else if (n.startsWith(qt)) {
      const rest = n.slice(qt.length);
      if (isSeasonSuffix(rest)) score = 88;
      else if (isSequelNumber(rest)) continue;
      else score = 72;
    } else if (qt.startsWith(n) && n.length >= 2) {
      const rest = qt.slice(n.length);
      if (isSeasonSuffix(rest)) score = 74;
      else if (isSequelNumber(rest)) continue;
      else score = 60;
    } else {
      const idx = n.indexOf(qt);
      if (idx < 0) continue;
      const rest = n.slice(idx + qt.length);
      if (isSequelNumber(rest)) continue;
      score = 50;
    }
    const qy = (query.year || '').trim();
    const cy = (candidate.year || '').trim();
    if (qy && cy && /^\d{4}$/.test(qy) && /^\d{4}$/.test(cy)) {
      if (qy === cy) score += 12;
      else if (Math.abs(Number(qy) - Number(cy)) === 1) score += 2;
      else if (query.kind === 'movie') score -= 4;
    }
    if (candidate.kind && query.kind) {
      const expectTv = query.kind !== 'movie';
      if (expectTv === (candidate.kind === 'tv')) score += 8;
      else score -= 15;
    }
    if (score > best) best = score;
  }
  if (best <= 0) return -1;
  const r = parseFloat(candidate.rating || '');
  if (Number.isFinite(r) && r > 0) best += Math.min(r, 10) * 0.1;
  return best;
}

/** 按匹配分从高到低排序（只保留有相关性的候选；同分保持原顺序） */
export function rankDoubanCandidates(
  candidates: DoubanCandidate[],
  query: DoubanMatchQuery
): DoubanCandidate[] {
  return candidates
    .map((c, index) => ({ c, index, score: scoreDoubanCandidate(c, query) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((x) => x.c);
}

/** 从候选里挑出最匹配的一条；没有相关候选返回 null */
export function pickBestDoubanCandidate(
  candidates: DoubanCandidate[],
  query: DoubanMatchQuery
): DoubanCandidate | null {
  return rankDoubanCandidates(candidates, query)[0] ?? null;
}

/**
 * 由媒体库条目标题生成豆瓣检索片名候选（按可靠度去重）：
 * 人工整理的目录名常带年份、合集/季数尾巴、中英文混排，直接搜常一无所获。
 * 例：「老友记.Friends」→「老友记」；「绝命毒师全5季」→「绝命毒师」；「小谢尔顿 S1-S7」→「小谢尔顿」。
 */
export function doubanQueryVariants(rawTitle: string): string[] {
  const raw = (rawTitle || '').trim();
  if (!raw) return [];
  const out: string[] = [];
  const push = (s: string) => {
    const t = (s || '').replace(/\s+/g, ' ').trim();
    if (t && !out.includes(t)) out.push(t);
  };
  push(raw);
  const cleaned = raw
    .replace(/^\s*(?:19|20)\d{2}\s*[.\-_]\s*/, '')
    .replace(/\s*[（(]\s*(?:19|20)\d{2}\s*[)）]\s*$/, '')
    .trim();
  push(cleaned);
  const noPack = cleaned
    .replace(/\s*(?:S\d{1,2}\s*[-~]\s*S?\d{1,2})?\s*(?:[0-9一二三四五六七八九十]+季)?\s*(?:合集|全集|套装|系列)\s*$/i, '')
    .replace(/\s*全\s*\d+\s*季.*$/u, '')
    .replace(/\s*\+\s*电影.*$/u, '')
    .replace(/\s*S\d{1,2}(?:\s*[-~]\s*S?\d{1,2})?\s*$/i, '')
    .replace(/\s*第\s*[0-9一二三四五六七八九十]+\s*季\s*$/u, '')
    .trim();
  push(noPack);
  const parts = noPack
    .split(/\s*[.|｜]\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  const cjkPart = parts.find((p) => /[\u4e00-\u9fff]/.test(p));
  if (cjkPart) {
    push(cjkPart);
    const pureCjk = cjkPart.replace(/^[A-Za-z0-9\s:：\-_]+(?=[\u4e00-\u9fff])/, '').trim();
    if (pureCjk && pureCjk !== cjkPart) push(pureCjk);
  }
  return out.slice(0, 5);
}

/** 只接受豆瓣图床（img*.doubanio.com）的 http(s) 封面地址；其余返回 undefined */
export function sanitizeDoubanCoverUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim().replace(/^http:\/\//i, 'https://');
  if (!/^https:\/\/[a-z0-9.-]+\.doubanio\.com\/[^\s]+$/i.test(s)) return undefined;
  return s;
}

/**
 * 封面代理地址：浏览器 / 客户端统一走本站 `/api/library/douban/cover?url=...`
 * （豆瓣图床有 Referer 防盗链，服务端补 Referer 后转发）。
 */
export function doubanCoverProxyUrl(cover: string | undefined): string | undefined {
  const u = sanitizeDoubanCoverUrl(cover);
  if (!u) return undefined;
  return `/api/library/douban/cover?url=${encodeURIComponent(u)}`;
}

/** 是否为允许服务端代理拉取的豆瓣封面地址 */
export function isAllowedDoubanCoverUrl(raw: string): boolean {
  return sanitizeDoubanCoverUrl(raw) !== undefined;
}

function optionalText(v: unknown, maxLen: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  if (!t) return undefined;
  return t.length > maxLen ? t.slice(0, maxLen) : t;
}

/** 解析豆瓣 suggest 接口（`j/subject_suggest?q=`）返回的候选数组 */
export function parseDoubanSuggest(raw: unknown): DoubanCandidate[] {
  if (!Array.isArray(raw)) return [];
  const out: DoubanCandidate[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const idRaw = typeof r.id === 'string' ? r.id.trim() : typeof r.id === 'number' ? String(r.id) : '';
    if (!/^\d+$/.test(idRaw) || seen.has(idRaw)) continue;
    // 豆瓣 suggest 也会返回演员等非影视条目（type=celebrity），只保留影视条目
    const typeRaw = typeof r.type === 'string' ? r.type.trim().toLowerCase() : '';
    if (typeRaw && typeRaw !== 'movie' && typeRaw !== 'tv') continue;
    const title = optionalText(r.title, 120);
    if (!title) continue;
    seen.add(idRaw);
    const cover = sanitizeDoubanCoverUrl(r.img);
    const originalTitle = optionalText(r.sub_title, 120);
    const year = optionalText(r.year, 4);
    out.push({
      id: idRaw,
      title,
      ...(originalTitle ? { originalTitle } : {}),
      ...(year && /^(?:19|20)\d{2}$/.test(year) ? { year } : {}),
      ...(cover ? { cover } : {}),
      url: `https://movie.douban.com/subject/${idRaw}/`,
    });
  }
  return out;
}

/** 解析豆瓣 rexxar 条目详情（`m.douban.com/rexxar/api/v2/{movie|tv}/{id}`）为关联详情 */
export function parseDoubanSubject(raw: unknown, fallbackId = ''): LibraryDoubanLink | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const idRaw = typeof r.id === 'string' ? r.id.trim() : typeof r.id === 'number' ? String(r.id) : fallbackId;
  if (!/^\d+$/.test(idRaw)) return null;
  const title = optionalText(r.title, 120);
  if (!title) return null;

  const pic = r.pic && typeof r.pic === 'object' ? (r.pic as Record<string, unknown>) : {};
  const cover = sanitizeDoubanCoverUrl(pic.large ?? pic.normal ?? r.cover_url);

  const ratingRaw =
    r.rating && typeof r.rating === 'object'
      ? (r.rating as Record<string, unknown>).value
      : r.rating;
  let rating: string | undefined;
  const ratingNum =
    typeof ratingRaw === 'number' ? ratingRaw : typeof ratingRaw === 'string' ? Number(ratingRaw) : NaN;
  if (Number.isFinite(ratingNum) && ratingNum > 0) rating = ratingNum.toFixed(1);

  const nameList = (v: unknown): string[] =>
    Array.isArray(v)
      ? v
          .map((x) => (x && typeof x === 'object' ? (x as Record<string, unknown>).name : x))
          .map((s) => (typeof s === 'string' ? s.trim() : ''))
          .filter(Boolean)
      : [];
  const strList = (v: unknown): string[] =>
    Array.isArray(v)
      ? v.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean)
      : [];

  const genres = Array.from(new Set(strList(r.genres))).slice(0, 8);
  const countries = Array.from(new Set(strList(r.countries))).slice(0, 3);
  const directors = Array.from(new Set(nameList(r.directors))).slice(0, 6);
  const actors = Array.from(new Set(nameList(r.actors))).slice(0, 24);
  const typeRaw = (typeof r.type === 'string' ? r.type : typeof r.subtype === 'string' ? r.subtype : '')
    .trim()
    .toLowerCase();
  const kind: 'movie' | 'tv' | undefined = typeRaw === 'tv' ? 'tv' : typeRaw === 'movie' ? 'movie' : undefined;
  const originalTitle = optionalText(r.original_title, 120);
  const yearRaw = typeof r.year === 'number' ? String(r.year) : optionalText(r.year, 4);
  const year = yearRaw && /^(?:19|20)\d{2}$/.test(yearRaw) ? yearRaw : undefined;
  const intro = optionalText(r.intro, 2000);

  return {
    subjectId: idRaw,
    title,
    ...(originalTitle ? { originalTitle } : {}),
    ...(year ? { year } : {}),
    ...(cover ? { cover } : {}),
    ...(rating ? { rating } : {}),
    ...(kind ? { kind } : {}),
    url: `https://movie.douban.com/subject/${idRaw}/`,
    ...(intro ? { desc: intro } : {}),
    ...(genres.length ? { genres } : {}),
    ...(directors.length ? { director: directors.join(' / ') } : {}),
    ...(actors.length ? { actors } : {}),
    ...(countries.length ? { area: countries.join(' / ') } : {}),
    linkedAt: Date.now(),
  };
}

/** 关联详情 → 下发给客户端的摘要（不含简介/演员等大字段，那些已并入条目字段） */
export function toLibraryDoubanInfo(link: LibraryDoubanLink): LibraryDoubanInfo {
  return {
    id: link.subjectId,
    title: link.title,
    ...(link.originalTitle ? { originalTitle: link.originalTitle } : {}),
    ...(link.year ? { year: link.year } : {}),
    ...(link.cover ? { cover: link.cover } : {}),
    ...(link.rating ? { rating: link.rating } : {}),
    ...(link.url ? { url: link.url } : {}),
    manual: Boolean(link.manual),
  };
}

/**
 * 把豆瓣关联应用到媒体库浏览条目：
 * 关联存在时，封面优先用豆瓣封面（经本站代理），简介 / 演员 / 导演 / 类型 / 地区 / 年份
 * 以豆瓣词条为准，缺失字段回退原值；标题保持媒体库自身片名不变（稳定 ID 与搜索依赖它）。
 */
export function applyDoubanLinkToItem(
  item: LibraryBrowseItem,
  link: LibraryDoubanLink | undefined
): LibraryBrowseItem {
  if (!link) return item;
  const cover = doubanCoverProxyUrl(link.cover);
  return {
    ...item,
    ...(cover ? { posterUrl: cover } : {}),
    ...(link.year ? { year: link.year } : {}),
    ...(link.desc ? { desc: link.desc } : {}),
    ...(link.actors && link.actors.length > 0 ? { actors: link.actors } : {}),
    ...(link.director ? { director: link.director } : {}),
    ...(link.genres && link.genres.length > 0 ? { genres: link.genres } : {}),
    ...(link.area ? { area: link.area } : {}),
    douban: toLibraryDoubanInfo(link),
  };
}
