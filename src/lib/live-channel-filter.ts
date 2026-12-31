/**
 * 直播频道列表的纯函数过滤/排序工具。
 * 从 live-channel-list 组件中抽出为可测试的纯逻辑：
 * - 搜索归一化：忽略分隔符差异（cctv1 可命中 CCTV-1 综合）；
 * - 可用性两档筛选：仅绿点（分片级验证）/ 含琥珀（弱验证或超时）；
 * - 排序：默认 / 名称 / 分组 / 可用性优先 / 最近观看。
 */

/** 与 store 的 LiveProbeEntry 结构兼容的测活结果子集（避免 lib 依赖 client store 类型） */
export interface ProbeLike {
  ok: boolean;
  ms?: number;
  level?: 'segment' | 'manifest' | 'head';
  timedOut?: boolean;
  kbps?: number;
}

export type LiveSortMode = 'default' | 'name' | 'group' | 'probe' | 'recent';
export type AliveFilter = 'off' | 'ok' | 'green';

/**
 * 「源限速」阈值（kbps）：分片可达但吞吐低于该值的源无法流畅缓冲。
 * 低于 1Mbps 的直播流基本必然卡顿，标记为琥珀色（介于绿点与不可达之间）。
 */
export const SLOW_SOURCE_KBPS = 1000;

/** 分片可达但吞吐不足（测活绿点却播不了的主因） */
export function isSlowSource(probe: ProbeLike | undefined): boolean {
  return Boolean(
    probe?.ok &&
      probe.level === 'segment' &&
      probe.kbps != null &&
      probe.kbps < SLOW_SOURCE_KBPS
  );
}

/** 常见台名分隔符（空格、连字符、下划线、点、竖线、括号等），搜索时忽略 */
const SEPARATOR_RE = /[\s\-_./·|+()（）[\]【】]/g;

export function normalizeForSearch(input: string): string {
  return input.toLowerCase().replace(SEPARATOR_RE, '');
}

export interface KeywordMatchable {
  name: string;
  tvgId?: string;
  group?: string;
}

/** 关键字匹配台名 / tvg-id / 分组名（三者都做分隔符归一化）；空关键字恒匹配 */
export function matchesKeyword(channel: KeywordMatchable, normalizedKeyword: string): boolean {
  if (!normalizedKeyword) return true;
  if (normalizeForSearch(channel.name).includes(normalizedKeyword)) return true;
  if (channel.tvgId && normalizeForSearch(channel.tvgId).includes(normalizedKeyword)) return true;
  if (channel.group && normalizeForSearch(channel.group).includes(normalizedKeyword)) return true;
  return false;
}

/**
 * 可用性筛选：
 * - 'ok'：任何验证级别通过（绿点、限速源或琥珀中的弱验证）
 * - 'green'：仅「分片级验证通过且吞吐达标」（真实可流畅播放置信度最高）
 */
export function matchesAlive(probe: ProbeLike | undefined, mode: AliveFilter): boolean {
  if (mode === 'off') return true;
  if (!probe?.ok) return false;
  if (mode === 'green') return probe.level === 'segment' && !isSlowSource(probe);
  return true;
}

/** 探测状态排序权重：绿点 → 限速分片 → 弱验证 → 超时 → 失败 → 未测 */
export function probeRank(probe: ProbeLike | undefined): number {
  if (!probe) return 5;
  if (probe.ok) {
    if (probe.level !== 'segment') return 2;
    return isSlowSource(probe) ? 1 : 0;
  }
  return probe.timedOut ? 3 : 4;
}

/** 多线路频道涉及的全部 URL（去重；未合并的单线路频道即自身 url） */
function lineUrlsOf(channel: { url: string; lines?: Array<{ url: string }> }): string[] {
  const set = new Set<string>();
  if (channel.url) set.add(channel.url);
  for (const l of channel.lines ?? []) {
    if (l.url) set.add(l.url);
  }
  return [...set];
}

/**
 * 多线路频道取「最佳线路」的测活结果：按 probeRank 最优，
 * 同级优先吞吐更高（kbps）。单线路频道等价于直接取自身结果。
 */
export function bestLineProbe<T extends ProbeLike>(
  channel: { url: string; lines?: Array<{ url: string }> },
  probeOf: (url: string) => T | undefined
): T | undefined {
  let best: T | undefined;
  for (const url of lineUrlsOf(channel)) {
    const p = probeOf(url);
    if (!p) continue;
    if (!best) {
      best = p;
      continue;
    }
    const rank = probeRank(p) - probeRank(best);
    if (rank < 0) best = p;
    else if (rank === 0) {
      const pk = p.kbps ?? -1;
      const bk = best.kbps ?? -1;
      if (pk > bk) best = p;
    }
  }
  return best;
}

/**
 * 多线路频道里挑一条「首选线路」：未测活时取主线路；
 * 已测活时按 probeRank 选最优线路（绿点优先），返回其 URL 与测活结果。
 * 供切台时在有可用线路的情况下自动避开已失效的线路。
 */
export function pickPreferredLine<T extends ProbeLike>(
  channel: { url: string; lines?: Array<{ url: string }> },
  probeOf: (url: string) => T | undefined
): { url: string; probe?: T; switched: boolean } {
  const urls = lineUrlsOf(channel);
  let bestUrl = channel.url;
  let best: T | undefined;
  for (const url of urls) {
    const p = probeOf(url);
    if (!p) continue;
    if (!best) {
      best = p;
      bestUrl = url;
      continue;
    }
    const rank = probeRank(p) - probeRank(best);
    if (rank < 0 || (rank === 0 && (p.kbps ?? -1) > (best.kbps ?? -1))) {
      best = p;
      bestUrl = url;
    }
  }
  return { url: bestUrl, probe: best, switched: bestUrl !== channel.url };
}

export interface SortContext {
  /** url → 最近观看序（liveRecent 下标，越小越近） */
  recentOrder?: Map<string, number>;
  probeOf?: (url: string) => ProbeLike | undefined;
}

export function sortChannels<T extends KeywordMatchable & { url: string }>(
  list: T[],
  mode: LiveSortMode,
  ctx: SortContext = {}
): T[] {
  const out = [...list];
  switch (mode) {
    case 'name':
      out.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
      break;
    case 'group':
      out.sort(
        (a, b) =>
          (a.group ?? '').localeCompare(b.group ?? '', 'zh') ||
          a.name.localeCompare(b.name, 'zh')
      );
      break;
    case 'probe': {
      const probeOf = ctx.probeOf;
      out.sort((a, b) => {
        const pa = probeOf?.(a.url);
        const pb = probeOf?.(b.url);
        const rank = probeRank(pa) - probeRank(pb);
        if (rank !== 0) return rank;
        // 同级内：有吞吐数据的按带宽降序，否则按分片延迟升序
        if (pa?.kbps != null && pb?.kbps != null && pa.kbps !== pb.kbps) return pb.kbps - pa.kbps;
        return (pa?.ms ?? Number.POSITIVE_INFINITY) - (pb?.ms ?? Number.POSITIVE_INFINITY);
      });
      break;
    }
    case 'recent': {
      const recentOrder = ctx.recentOrder;
      out.sort(
        (a, b) =>
          (recentOrder?.get(a.url) ?? Number.POSITIVE_INFINITY) -
          (recentOrder?.get(b.url) ?? Number.POSITIVE_INFINITY)
      );
      break;
    }
    default:
      break;
  }
  return out;
}
