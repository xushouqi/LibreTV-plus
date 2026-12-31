import type { LiveChannel } from './types';

/**
 * 直播频道跨源合并（纯函数）：
 * - 同一频道在不同源 / 不同画质（HD、1080p、[Not 24/7] 等）下会重复出现，
 *   按归一化台名合并为一个频道，把各条流地址收进 `lines`（多线路）；
 * - 保留首次出现的条目为主线路（名称、分组、台标、tvg-id、EPG 取自它）；
 * - 过滤推广 / 占位类伪频道（如「支持作者」直链）；
 * - 仅按 URL 去重的旧逻辑保留在合并内部：同一条流不会在 lines 里重复。
 */

export interface ChannelLine {
  /** 流地址 */
  url: string;
  /** 所属直播源（M3U 订阅）地址 */
  sourceUrl?: string;
  /** 节目单地址（来源于该线路所属直播源） */
  epg?: string;
  /** 线路展示名（所属源名或 hostname，由调用方/合并时写入） */
  label?: string;
}

/** 合并后的频道条目：额外携带 EPG / 来源 / 多线路 */
export interface LiveChannelItem extends LiveChannel {
  /** 来源订阅的 EPG 地址（用于节目单查询） */
  epg?: string;
  /** 所属直播源地址（M3U 订阅 URL），写入最近观看以便订阅删除时清理 */
  sourceUrl?: string;
  /** 所属直播源展示名（线路选择器里显示「来源」） */
  sourceName?: string;
  /** 线路列表（至少一条；首条与频道 url 相同） */
  lines?: ChannelLine[];
}

const BRACKET_TAG_RE = /\[[^\]]*\]/g;
const PAREN_TAG_RE = /[（(][^）)]*[）)]/g;
/** 仅剥离画质/清晰度后缀；4K/8K 视为频道身份的一部分（如 东方卫视4K 与 东方卫视 是不同频道） */
const QUALITY_SUFFIX_RE = /\s+(?:FHD|UHD|HD|SD|超清|高清|标清|蓝光)\s*$/i;
/** 归一化时忽略的分隔符；加号 `+` 保留（CCTV-5 与 CCTV-5+ 不能混并） */
const SEPARATOR_RE = /[\s\-_·.|]/g;
/** 非频道内容：推广、占位、测试类条目 */
const JUNK_NAME_RE = /(支持作者|请收藏|收藏本站|发布页|公众号|广告位|测试频道|占位)/;

/**
 * 频道身份键：忽略中英文括号补充信息、画质后缀与常见分隔符后的小写台名。
 * 例如：`CCTV-1 HD (1080p)`、`CCTV1`、`CCTV-1 [Geo-blocked]` 均归并为 `cctv1`；
 * `CCTV-5+` 归并为 `cctv5+`，不会与 `CCTV-5` 混并；台名为空时返回空串（不做合并）。
 */
export function channelIdentityKey(name: string): string {
  let s = name.replace(BRACKET_TAG_RE, ' ').replace(PAREN_TAG_RE, ' ').trim();
  // 括号去掉后可能连续出现多个画质后缀（如 "CCTV-1 HD 超清"）
  for (let i = 0; i < 3; i++) {
    const next = s.replace(QUALITY_SUFFIX_RE, '');
    if (next === s) break;
    s = next.trim();
  }
  return s.replace(SEPARATOR_RE, '').toLowerCase();
}

/** 是否为推广 / 占位类伪频道（如 zbds 里的「支持作者」） */
export function isJunkChannel(name: string): boolean {
  return JUNK_NAME_RE.test(name);
}

/**
 * 合并频道列表：
 * - 输入按来源优先级排列（首个启用源在前），先出现的条目作为主线路；
 * - 同名但归一化身份键不同（如 CCTV-4 Asia / CCTV-4 Europe / CCTV-4 America）不会合并；
 * - 同一 URL 重复出现时只保留首次出现的那条，不产生多余线路；
 * - 合并发生在跨源之间；同源内的多条线路也一并收进 lines（按来源顺序）。
 */
export function mergeChannels(input: LiveChannelItem[]): LiveChannelItem[] {
  const byKey = new Map<string, LiveChannelItem>();
  const seenUrls = new Set<string>();
  const out: LiveChannelItem[] = [];

  const lineOf = (ch: LiveChannelItem): ChannelLine => ({
    url: ch.url,
    sourceUrl: ch.sourceUrl,
    epg: ch.epg,
    label: ch.sourceName,
  });

  for (const ch of input) {
    const url = ch.url;
    if (!url || seenUrls.has(url)) continue;
    if (isJunkChannel(ch.name)) continue;
    seenUrls.add(url);

    const key = channelIdentityKey(ch.name);
    const existing = key ? byKey.get(key) : undefined;
    if (existing) {
      existing.lines = [...(existing.lines ?? [lineOf(existing)]), lineOf(ch)];
      continue;
    }
    const merged: LiveChannelItem = {
      ...ch,
      lines: [lineOf(ch)],
    };
    if (key) byKey.set(key, merged);
    out.push(merged);
  }
  return out;
}

/** 频道是否正在播放该 URL（含多线路的任一线路） */
export function channelHasUrl(channel: Pick<LiveChannelItem, 'url' | 'lines'>, url: string): boolean {
  if (!url) return false;
  if (channel.url === url) return true;
  return Boolean(channel.lines?.some((l) => l.url === url));
}

/** 频道对应的全部线路 URL（未合并的单线路频道即自身 url） */
export function channelUrls(channel: Pick<LiveChannelItem, 'url' | 'lines'>): string[] {
  if (!channel.lines || channel.lines.length === 0) return [channel.url];
  const list = channel.lines.map((l) => l.url);
  if (!list.includes(channel.url)) list.unshift(channel.url);
  return list;
}
