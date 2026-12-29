import { cmsRequestHeaders, filterAdultResults, normalizeTitle, parseSearchList } from './cms-parser';
import { fetchCmsDetail } from './cms-detail';
import { fetchUpstream } from './fetch-utils';
import { ensureLibraryLoaded, isRetryableLibraryFailure, listLibraryTasks, retryLibraryTask } from './library-service';
import { resolvePosterSources, scoreTitle } from './library-poster-source';
import type { LibraryKind, LibraryTask } from './library-types';
import type { SearchResultItem, SourceConfig } from './types';

/**
 * 自动换源（20261229）：
 *
 * 订阅每小时刷新时，把「下载失败停止」的任务退回队列重试；对确定性失败
 * （如分片 404「源站缺失」、加密方式不支持、无法识别地址、fMP4 等）自动在当前
 * 配置的点播源里按片名搜索同一部片，换一个可用的来源重下。
 *
 * 匹配复用补海报的 scoreTitle 打分（片名完全相等 / 前缀 / 包含 / 续作 / 年份 / 类型加分），
 * 但不要求结果带封面；每换一次源就把新旧来源名记进 task.triedSources，避免每小时在
 * 同几个源之间来回横跳。
 */

/** 单次上游搜索超时（毫秒） */
const SEARCH_TIMEOUT_MS = 8000;
/** 每轮刷新最多为多少个失败任务做「换源搜索」（避免一轮打几百次上游） */
export const MAX_FALLBACK_SEARCH_PER_REFRESH = 20;
/** 候选搜索结果最低匹配分（低于此分视为认错片子） */
const MIN_MATCH_SCORE = 50;
/** 自动换源搜索的冷却时间：同一任务搜无结果后 6 小时内不再重复打上游 */
export const FALLBACK_SEARCH_COOLDOWN_MS = 6 * 60 * 60 * 1000;

/** 换源目标：失败任务里与匹配相关的字段 */
export interface FallbackTarget {
  kind: LibraryKind;
  title: string;
  year?: string;
  season: number;
  /** 集号（从 1 开始；电影为 0/1 均按第 1 集处理） */
  episode: number;
  /** 当前播放地址：换源结果与它相同则不算换源 */
  currentUrl?: string;
  /** 当前来源名（补海报同一张脸：meta.sourceName） */
  currentSourceName?: string;
  /** 已尝试过的来源名 */
  triedSources?: string[];
}

/** 换源结果：新来源配置 + 该集的新播放地址 */
export interface FallbackSourceResult {
  source: SourceConfig;
  vodId: string;
  episodeUrl: string;
}

/** 解析「第 N 季 / Season N / 片名 N」里的季号（中文数字只支持到 99） */
function detectTitleSeason(name: string): number | undefined {
  const n = (name || '').trim();
  if (!n) return undefined;
  const cn = n.match(/第\s*([一二两三四五六七八九十\d]+)\s*季/);
  if (cn) {
    const raw = cn[1].replace('两', '二');
    if (/^\d+$/.test(raw)) return parseInt(raw, 10);
    const digits = '零一二三四五六七八九';
    if (raw.length === 1) {
      const v = digits.indexOf(raw);
      if (v > 0) return v;
    } else if (/^[一二三四五六七八九]?十[一二三四五六七八九]?$/.test(raw)) {
      const [tens, units] = raw.split('十');
      const t = tens ? digits.indexOf(tens) : 1;
      const u = units ? digits.indexOf(units) : 0;
      if (t >= 0 && u >= 0) return t * 10 + u;
    }
  }
  const en = n.match(/season\s*(\d+)/i);
  if (en) return parseInt(en[1], 10);
  const tail = n.match(/[\s　](\d{1,2})$/);
  if (tail) return parseInt(tail[1], 10);
  return undefined;
}

/**
 * 从采集站搜索结果里挑出最匹配、用于「换源」的候选（不要求带封面）。
 * 过滤成人分类与非法结果；剧集/综艺第 2 季起若结果标题带季号但不一致则跳过。
 */
export function pickFallbackCandidates(
  results: SearchResultItem[],
  target: FallbackTarget
): SearchResultItem[] {
  const normalized = normalizeTitle(target.title || '');
  if (!normalized) return [];
  const scored: Array<{ item: SearchResultItem; score: number }> = [];
  for (const item of filterAdultResults(results, true)) {
    if (!item || !item.vodId) continue;
    if (item.isAdult) continue;
    if (target.kind !== 'movie' && target.season > 1) {
      //xu 20261229 多季剧集：结果标题明确写了别的季号就不要（未标季号的放宽）
      const s = detectTitleSeason(item.name || '');
      if (s && s !== target.season) continue;
    }
    const score = scoreTitle(
      item.name || '',
      normalized,
      item.year,
      { title: target.title, year: target.year, kind: target.kind },
      item.typeName || ''
    );
    if (score >= MIN_MATCH_SCORE) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.item);
}

/** 该来源是否已被当前任务尝试过（按来源名或来源地址判断） */
function sourceAlreadyTried(source: SourceConfig, target: FallbackTarget): boolean {
  const tried = new Set<string>();
  for (const n of target.triedSources ?? []) {
    if (n && n.trim()) tried.add(n.trim());
  }
  if (target.currentSourceName && target.currentSourceName.trim()) {
    tried.add(target.currentSourceName.trim());
  }
  if (tried.has(source.name.trim())) return true;
  // 未记来源名时按 API 地址兜底：与当前播放地址同域视为同源
  if (!target.currentSourceName && target.currentUrl) {
    try {
      const a = new URL(source.url);
      const b = new URL(target.currentUrl);
      if (a.hostname === b.hostname) return true;
    } catch {
      /* 非法地址忽略 */
    }
  }
  return false;
}

/**
 * 为失败任务找出一个可用的替代来源：按配置源顺序搜索 → 匹配最佳候选 → 拉详情取同集地址。
 * 找不到返回 null（不抛错）。`fetchDetail` 可注入便于测试。
 */
export async function findFallbackEpisodeSource(
  target: FallbackTarget,
  opts: {
    sources?: SourceConfig[];
    signal?: AbortSignal;
    fetchDetail?: typeof fetchCmsDetail; //xu 20261229 单测注入
  } = {}
): Promise<FallbackSourceResult | null> {
  //xu 20261229 候选来源：调用方显式指定优先，否则取当前配置的点播源（过滤成人）
  const sources = (opts.sources ?? resolvePosterSources()).filter((s) => s && s.url && /^https?:\/\//i.test(s.url));
  const title = (target.title || '').trim();
  if (!sources.length || !title) return null;
  const detailFn = opts.fetchDetail ?? fetchCmsDetail; //xu 20261229 单测可注入详情拉取实现
  const episodeIdx = target.kind === 'movie' ? 0 : Math.max(1, target.episode) - 1;

  for (const source of sources) {
    if (opts.signal?.aborted) return null;
    if (source.isAdult) continue;
    if (sourceAlreadyTried(source, target)) continue;
    try {
      const api = `${source.url.replace(/\/+$/, '')}?ac=videolist&wd=${encodeURIComponent(title)}`;
      const res = await fetchUpstream(api, {
        timeoutMs: SEARCH_TIMEOUT_MS,
        headers: cmsRequestHeaders(),
        signal: opts.signal,
      });
      if (!res.ok) continue;
      const data: unknown = await res.json();
      const list = parseSearchList(data, source);
      const candidates = pickFallbackCandidates(list, target);
      // 最多试前 3 个候选：同名不同年的条目往往在列表里相邻
      for (const cand of candidates.slice(0, 3)) {
        if (opts.signal?.aborted) return null;
        try {
          const detail = await detailFn(source, cand.vodId, { useCache: false });
          const ep = (detail.episodes[episodeIdx] || '').trim();
          if (!/^https?:\/\//i.test(ep)) continue;
          if (target.currentUrl && ep === target.currentUrl) continue; //xu 20261229 同地址不算换源
          return { source, vodId: cand.vodId, episodeUrl: ep };
        } catch {
          // 该候选详情拉不到：试下一个候选
        }
      }
    } catch {
      // 该源搜索异常：试下一个源
    }
  }
  return null;
}

/** 失败任务是否属于「用户取消 / 任务超时」等绝不自动重试的类型 */
export function isExcludedFromAutoRetry(error: string | undefined): boolean {
  return error === '已取消' || error === '任务已取消' || error === '任务超时';
}

/** 把失败任务整理成换源目标 */
function toFallbackTarget(t: LibraryTask): FallbackTarget {
  return {
    kind: t.kind,
    title: t.title,
    year: t.year,
    season: t.season,
    episode: t.episode,
    currentUrl: t.url,
    currentSourceName: t.meta?.sourceName,
    triedSources: t.triedSources,
  };
}

/**
 * 刷新时恢复失败任务（20261229）：
 * 1) 扫描所有 status='failed' 且非「已取消 / 任务超时」的任务；
 * 2) 确定性失败（非瞬时性）先尝试自动换源（每轮最多换 MAX_FALLBACK_SEARCH_PER_REFRESH 个），
 *    找到其他可用来源就改写地址后重试；找不到或瞬时性失败按原地址重试；
 * 3) 返回本轮重试任务数与被换源的任务数。单个任务异常不影响其它任务。
 */
export async function recoverFailedLibraryTasks(
  opts: { sources?: SourceConfig[]; signal?: AbortSignal } = {}
): Promise<{ retried: number; switched: number; ids: string[] }> {
  await ensureLibraryLoaded();
  const tasks = await listLibraryTasks();
  const failed = tasks.filter((t) => t.status === 'failed' && !isExcludedFromAutoRetry(t.error));
  const retriedIds: string[] = [];
  let switched = 0;
  let searchBudget = MAX_FALLBACK_SEARCH_PER_REFRESH;

  for (const t of failed) {
    if (opts.signal?.aborted) break;
    //xu 20261229 瞬时性失败直接按原地址重试，省掉一轮上游搜索
    let switchedUrl: { url: string; sourceName?: string } | null = null;
    const deterministic = !isRetryableLibraryFailure(t.error);
    const now = Date.now();
    //xu 20261229 冷却期内的任务不再重复搜上游（避免每轮刷新都为找不到替代源的片名浪费时间）
    const searchAllowed = !t.fallbackSearchAt || now - t.fallbackSearchAt >= FALLBACK_SEARCH_COOLDOWN_MS;
    if (deterministic && searchBudget > 0 && searchAllowed) {
      searchBudget--;
      t.fallbackSearchAt = now;
      try {
        const alt = await findFallbackEpisodeSource(toFallbackTarget(t), {
          sources: opts.sources,
          signal: opts.signal,
        });
        if (alt) {
          switchedUrl = { url: alt.episodeUrl, sourceName: alt.source.name };
        }
      } catch {
        // 换源搜索异常按原地址重试
      }
    }
    try {
      //xu 20261229 先记下原来源名（retryLibraryTask 换源会改写 meta.sourceName）
      const prevSourceName = t.meta?.sourceName || '原来源';
      const r = await retryLibraryTask(
        t.id,
        switchedUrl ? { switchSource: switchedUrl } : { keepTriedSources: true } //xu 20261229 刷新重试保留已尝试来源
      );
      //xu 20261229 retryLibraryTask 内部已 schedulePump，返回时任务可能已被 pump 抢占为 downloading
      if (r && (r.status === 'waiting' || r.status === 'downloading' || r.status === 'processing')) {
        retriedIds.push(t.id);
        if (switchedUrl) {
          switched++;
          console.info(
            `[LibreTV] 入库任务自动换源：${t.title}${t.kind !== 'movie' ? ` 第 ${t.episode} 集` : ''}，` +
              `${prevSourceName} → ${switchedUrl.sourceName || '新来源'}`
          );
        }
      }
    } catch (err) {
      console.warn(
        `[LibreTV] 失败任务自动重试异常：${t.title}`,
        err instanceof Error ? err.message : err
      );
    }
  }
  if (retriedIds.length > 0) {
    console.info(`[LibreTV] 订阅刷新：自动重试 ${retriedIds.length} 个失败任务，其中换源 ${switched} 个`);
  }
  return { retried: retriedIds.length, switched, ids: retriedIds };
}
