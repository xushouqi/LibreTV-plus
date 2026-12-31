import { gunzipSync } from 'node:zlib';
import type { EpgProgram } from './types';
import { channelIdentityKey } from './live-channel-merge';

/**
 * XMLTV 节目单解析。
 *
 * XMLTV 文件常达数十 MB，这里不做完整 DOM 解析，而是单趟正则扫描
 * `<programme ...>` 节点，解析后按频道索引、按时间窗裁剪并丢弃原始文本，
 * 避免内存中同时持有原始 XML 与解析结果。
 *
 * 时间格式：`20240101120000 +0800`（秒可带毫秒小数，时区可省略或为 Z / ±hhmm）。
 */

const PROGRAMME_RE = /<programme\s+([^>]*?)\/>|<programme\s+([^>]*?)>([\s\S]*?)<\/programme>/g;
const CHANNEL_RE = /<channel\s+([^>]*?)>([\s\S]*?)<\/channel>/g;
const DISPLAY_NAME_RE = /<display-name(?:\s[^>]*)?>([\s\S]*?)<\/display-name>/gi;
const ATTR_RE = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
const TITLE_RE = /<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/i;
const DESC_RE = /<desc(?:\s[^>]*)?>([\s\S]*?)<\/desc>/i;

const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;

/** 安全解码码点：畸形实体（越界/NaN）返回空串而非抛 RangeError，避免单条脏数据毁掉整份 EPG */
function safeCodePoint(n: number): string {
  return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
}

/** 解析 XMLTV 实体（含 CDATA 与数字实体） */
function decodeXmlText(raw: string): string {
  let text = raw.trim();
  const cdata = text.match(/^<!\[CDATA\[([\s\S]*)\]\]>$/);
  if (cdata) text = cdata[1];
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => safeCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** 解析 `YYYYMMDDHHmmss(.fff)?( +hhmm | Z)?` 为 epoch ms；无法解析返回 NaN */
export function parseXmltvTime(raw: string): number {
  const m = raw
    .trim()
    .match(/^(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?(?:\.(\d{1,3}))?(?:\s*([+-])(\d{2})(\d{2})|Z)?$/);
  if (!m) return NaN;
  const [, y, mo, d, h, mi, s, frac, sign, tzh, tzm] = m;
  const utcMs = Date.UTC(
    +y,
    +mo - 1,
    +d,
    +(h || 0),
    +(mi || 0),
    +(s || 0),
    frac ? +(frac.padEnd(3, '0')) : 0
  );
  if (!sign) return utcMs; // 无时区按 UTC 处理
  const offsetMin = (+tzh) * 60 + (+tzm);
  const offsetMs = offsetMin * 60 * 1000 * (sign === '-' ? -1 : 1);
  return utcMs - offsetMs;
}

function extractAttrs(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(attrText))) attrs[m[1].toLowerCase()] = m[2];
  return attrs;
}

/** 把 XMLTV 文本解码为字符串（Buffer 自动识别 gzip 魔数） */
function decodeXmltvSource(content: string | Buffer): string {
  if (!Buffer.isBuffer(content)) return content;
  return content.length >= 2 && content[0] === 0x1f && content[1] === 0x8b
    ? gunzipSync(content).toString('utf8')
    : content.toString('utf8');
}

/** 解析 `<channel id="..."><display-name>名称</display-name></channel>`，建立「归一化名称 → 频道 id」别名索引 */
function buildChannelAliases(text: string): Map<string, string> {
  const aliases = new Map<string, string>();
  CHANNEL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CHANNEL_RE.exec(text))) {
    const attrs = extractAttrs(m[1] ?? '');
    const id = attrs['id']?.trim();
    if (!id) continue;
    const inner = m[2] ?? '';
    DISPLAY_NAME_RE.lastIndex = 0;
    let dm: RegExpExecArray | null;
    let first = true;
    while ((dm = DISPLAY_NAME_RE.exec(inner))) {
      const raw = decodeXmlText(dm[1]);
      if (!raw) continue;
      // 同名条目保留首个映射（通常是主台名），避免被别名/地区后缀覆盖
      const key = channelIdentityKey(raw);
      if (key && !aliases.has(key)) aliases.set(key, id);
      // 顺带把 id 本身也做归一化索引（如 tvg-id="CCTV3" 命中 display-name CCTV3，
      // 或数字 id 与 M3U 数值 tvg-id 对齐）
      if (first) {
        const idKey = channelIdentityKey(id);
        if (idKey && !aliases.has(idKey)) aliases.set(idKey, id);
        first = false;
      }
    }
  }
  return aliases;
}

export interface XmltvDocument {
  /** 频道 id → 节目列表（已按时间窗裁剪并排序） */
  programs: Map<string, EpgProgram[]>;
  /** 归一化名称/id → 频道 id（解决 51zmt 数字 id 与 M3U tvg-id/tvg-name 不对齐的问题） */
  aliases: Map<string, string>;
}

/**
 * 解析 XMLTV 文档：节目按频道索引 + 频道别名索引。
 * string 直接入扫描；Buffer 自动识别 gzip（1f 8b 魔数）解压。
 * 只保留 `[now, now + windowMs]` 窗口内的节目，按频道分组并按开播时间排序。
 */
export function parseXmltvDocument(
  content: string | Buffer,
  windowMs: number = DEFAULT_WINDOW_MS,
  now: number = Date.now()
): XmltvDocument {
  const text = decodeXmltvSource(content);
  const result = new Map<string, EpgProgram[]>();
  const windowEnd = now + windowMs;

  PROGRAMME_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PROGRAMME_RE.exec(text))) {
    const attrText = m[1] ?? m[2] ?? '';
    const inner = m[3] ?? '';
    const attrs = extractAttrs(attrText);
    const channelId = attrs['channel']?.trim();
    if (!channelId) continue;
    const start = parseXmltvTime(attrs['start'] || '');
    const stop = parseXmltvTime(attrs['stop'] || '');
    if (!Number.isFinite(start) || !Number.isFinite(stop)) continue;
    // 窗口裁剪：节目已完全播完或完全在未来窗口之外则丢弃
    if (stop <= now || start >= windowEnd) continue;

    const titleMatch = inner.match(TITLE_RE);
    const descMatch = inner.match(DESC_RE);
    const program: EpgProgram = {
      channelId,
      start,
      stop,
      title: titleMatch ? decodeXmlText(titleMatch[1]) : '',
    };
    if (descMatch) program.desc = decodeXmlText(descMatch[1]);
    if (!program.title) continue;

    const list = result.get(channelId);
    if (list) list.push(program);
    else result.set(channelId, [program]);
  }

  // 按开播时间排序（XMLTV 不保证顺序）
  for (const list of result.values()) list.sort((a, b) => a.start - b.start);
  return { programs: result, aliases: buildChannelAliases(text) };
}

/**
 * 兼容入口：仅返回「频道 id → 节目列表」，不提供别名索引。
 */
export function parseXmltv(
  content: string | Buffer,
  windowMs: number = DEFAULT_WINDOW_MS,
  now: number = Date.now()
): Map<string, EpgProgram[]> {
  return parseXmltvDocument(content, windowMs, now).programs;
}

/**
 * 按 tvg-id / 台名查找某频道的节目。
 *
 * 解析顺序（越靠前越可信）：
 * 1. 台名归一化后的别名（`CCTV-1 HD (1080p)` → `cctv1` → 51zmt 的 `<display-name>CCTV1</display-name>`）；
 * 2. 台名经英文别名表映射（`Hunan TV` → `湖南卫视`）后再查别名；
 * 3. tvg-id 归一化后查别名（`CCTV3` / `cctv3`）；
 * 4. tvg-id 原样命中节目表（非数字 id 或节目表确实用该 id）。
 *
 * tvg-id 是纯数字且与台名解析结果冲突时以台名优先：部分源直接抄了 51zmt 的数值 id
 * 却对应错频道（如把 CCTV15 写成 59 = 青海卫视），按 id 直查会串台。
 */
export function findChannelPrograms(
  doc: Pick<XmltvDocument, 'programs' | 'aliases'>,
  channel: string,
  name?: string
): EpgProgram[] {
  const tryKey = (raw?: string): EpgProgram[] | undefined => {
    const trimmed = raw?.trim();
    if (!trimmed) return undefined;
    const key = channelIdentityKey(trimmed);
    if (key) {
      const mapped = doc.aliases.get(key) ?? (ENGLISH_ALIASES.has(key) ? doc.aliases.get(channelIdentityKey(ENGLISH_ALIASES.get(key)!)) : undefined);
      if (mapped) {
        const list = doc.programs.get(mapped);
        if (list && list.length > 0) return list;
      }
    }
    // 原名直查（保留 XMLTV 原生 id 语义，如 "cctv1" / "1"）
    const direct = doc.programs.get(trimmed);
    return direct && direct.length > 0 ? direct : undefined;
  };

  const fromName = tryKey(name);
  if (fromName) return fromName;
  const fromChannel = tryKey(channel);
  if (fromChannel) return fromChannel;
  return [];
}

/**
 * 常见英文台名 → 中文台名（XMLTV display-name）映射。
 * iptv-org 等国际源的频道名是英文（Hunan TV / Zhejiang Satellite TV），
 * 而国内 XMLTV（51zmt）用中文 display-name，这里补一层常见卫视/央视频道的对照。
 */
const ENGLISH_ALIASES = new Map<string, string>([
  ['hunantv', '湖南卫视'],
  ['zhejiangsatellitetv', '浙江卫视'],
  ['jiangsusatellitetv', '江苏卫视'],
  ['beijingsatellitetv', '北京卫视'],
  ['anhuitv', '安徽卫视'],
  ['guangdongsatellitetv', '广东卫视'],
  ['shenzhensatellitetv', '深圳卫视'],
  ['liaoningtv', '辽宁卫视'],
  ['shandongsatellitetv', '山东卫视'],
  ['tianjintv', '天津卫视'],
  ['guizhoutv', '贵州卫视'],
  ['heilongjiangtv', '黑龙江卫视'],
  ['jiangxitv', '江西卫视'],
  ['neimonggoltv', '内蒙古卫视'],
  ['sichuansatellitetv', '四川卫视'],
  ['yunnansatellitetv', '云南卫视'],
  ['qinghaitv', '青海卫视'],
  ['bingtuansatellitetv', '兵团卫视'],
  ['kangbatv', '康巴卫视'],
  ['goldeneaglecartoon', '金鹰卡通'],
  ['cetv1', '中国教育1台'],
  ['cetv2', '中国教育2台'],
  ['phoenixchinesechannel', '凤凰中文'],
  ['phoenixinfonewschannel', '凤凰资讯'],
  ['cctv4america', 'CCTV4AME'],
  ['cctv4europe', 'CCTV4EUO'],
  ['xinjiangtv', '新疆卫视'],
]);

/** 取某频道当前正在播出的节目与下一个节目 */
export function currentAndNext(
  programs: EpgProgram[],
  at: number = Date.now()
): { current?: EpgProgram; next?: EpgProgram } {
  let current: EpgProgram | undefined;
  let next: EpgProgram | undefined;
  for (const p of programs) {
    if (p.start <= at && p.stop > at) {
      current = p;
      continue; // 同一时刻可能有重叠节目，取最后一个命中者
    }
    if (p.start > at) {
      next = p;
      break;
    }
  }
  return { current, next };
}
