/**
 * 媒体库字幕（外挂字幕 + 内嵌字幕）的纯逻辑：
 *   - 各种文本字幕格式统一转成 WebVTT（srt / ass / ssa / vtt），两端播放器直接吃 VTT；
 *   - 字幕文件字节解码（UTF-8 / UTF-16 BOM / GB18030 兜底，中文字幕常见 GBK）；
 *   - 字幕 id 编码（内嵌 `e:<流索引>`，外挂 `f:<文件名>`）与字幕地址构造；
 *   - ffprobe 字幕编码分类（文本类可转 WebVTT；位图类 PGS/VobSub 需 OCR，暂不支持）。
 *
 * 不依赖 node 模块（TextDecoder 为全局 API），便于单测。
 * 进程与磁盘相关（ffmpeg 提取、读文件、缓存）在 library-tracks-service.ts。
 */
import { isSidecarSubtitleFileName, videoStemOf } from './library-file';

/** 媒体库轨道清单接口（音轨 + 字幕轨） */
export const LIBRARY_TRACKS_ROUTE = '/api/library/tracks';

/** 字幕后端接口（统一返回 WebVTT 文本） */
export const LIBRARY_SUBTITLE_ROUTE = '/api/library/subtitle';

/** 位图字幕编码（无法直接转文本，需要 OCR） */
const BITMAP_SUBTITLE_CODECS = new Set([
  'hdmv_pgs_subtitle',
  'dvd_subtitle',
  'dvb_subtitle',
  'xsub',
  'dvb_teletext',
]);

/** 文本类字幕编码（ffmpeg 可以转成 WebVTT） */
const TEXT_SUBTITLE_CODECS = new Set([
  'subrip',
  'srt',
  'subriper',
  'ass',
  'ssa',
  'webvtt',
  'vtt',
  'mov_text',
  'text',
  'sami',
  'microdvd',
  'jacosub',
  'mpl2',
  'pjs',
  'realtext',
  'stl',
  'subviewer',
  'subviewer1',
  'vplayer',
]);

/** 该字幕编码是否是文本类（可转 WebVTT） */
export function isTextSubtitleCodec(codec: string | null | undefined): boolean {
  return TEXT_SUBTITLE_CODECS.has((codec || '').toLowerCase());
}

/** 该字幕编码是否是位图类（需要 OCR，不支持直接转文本） */
export function isBitmapSubtitleCodec(codec: string | null | undefined): boolean {
  return BITMAP_SUBTITLE_CODECS.has((codec || '').toLowerCase());
}

/** 把 ffprobe/扩展名的字幕格式归一到 srt/ass/ssa/vtt 便于展示与转换 */
export function normalizeSubtitleFormat(codec: string | null | undefined): string {
  const c = (codec || '').toLowerCase();
  if (c === 'subrip' || c === 'srt' || c === 'subriper') return 'srt';
  if (c === 'ass') return 'ass';
  if (c === 'ssa') return 'ssa';
  if (c === 'webvtt' || c === 'vtt') return 'vtt';
  return c;
}

/* ============================================================================
 * 字幕 id 编码：内嵌 e:<ffprobe 流索引>；外挂 f:<同目录文件名>
 * ========================================================================== */

export type SubtitleId =
  | { kind: 'embedded'; streamIndex: number }
  | { kind: 'external'; fileName: string };

export function embeddedSubtitleId(streamIndex: number): string {
  return `e:${streamIndex}`;
}

export function externalSubtitleId(fileName: string): string {
  return `f:${fileName}`;
}

/** 解析字幕 id；非法（未知前缀、非整数索引、文件名带路径分隔符）返回 null */
export function parseSubtitleId(raw: string | null | undefined): SubtitleId | null {
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim();
  if (s.startsWith('e:')) {
    const n = s.slice(2);
    if (!/^\d+$/.test(n)) return null;
    const idx = Number(n);
    if (!Number.isSafeInteger(idx) || idx < 0) return null;
    return { kind: 'embedded', streamIndex: idx };
  }
  if (s.startsWith('f:')) {
    const name = s.slice(2);
    if (!name || name.includes('/') || name.includes('\\') || name.includes('\0') || name === '.' || name === '..') {
      return null;
    }
    return { kind: 'external', fileName: name };
  }
  return null;
}

/* ============================================================================
 * 字幕地址构造与解析
 * ========================================================================== */

/** 生成字幕后端地址：/api/library/subtitle?path=<视频>&sub=<id>&exp=..&sig=.. */
export function librarySubtitleUrl(
  relPath: string,
  subId: string,
  exp: string | number,
  sig: string
): string {
  const params = new URLSearchParams();
  params.set('path', relPath);
  params.set('sub', subId);
  params.set('exp', String(exp));
  params.set('sig', sig);
  return `${LIBRARY_SUBTITLE_ROUTE}?${params.toString()}`;
}

/** 取 URL 的路径名（绝对地址用 URL 解析，相对地址截掉 query/hash） */
function subtitleUrlPathname(url: string): string {
  if (/^https?:\/\//i.test(url)) {
    try {
      return new URL(url).pathname;
    } catch {
      return '';
    }
  }
  const q = url.indexOf('?');
  const h = url.indexOf('#');
  let end = url.length;
  if (q >= 0) end = Math.min(end, q);
  if (h >= 0) end = Math.min(end, h);
  return url.slice(0, end);
}

/** 从字幕地址还原 path 与 sub（供前端判断/调试） */
export function parseLibrarySubtitleUrl(
  url: string | null | undefined
): { relPath: string; subId: string } | null {
  if (!url || typeof url !== 'string') return null;
  if (subtitleUrlPathname(url) !== LIBRARY_SUBTITLE_ROUTE) return null;
  const q = url.indexOf('?');
  if (q < 0) return null;
  const params = new URLSearchParams(url.slice(q + 1).split('#')[0]);
  const relPath = params.get('path');
  const subId = params.get('sub');
  if (!relPath || !subId) return null;
  return { relPath, subId };
}

/* ============================================================================
 * 字幕文件字节解码
 * ========================================================================== */

/**
 * 解码字幕文件字节：
 * - 带 BOM：按 BOM 识别 UTF-8 / UTF-16LE / UTF-16BE；
 * - 无 BOM：先按严格 UTF-8（失败会抛错），失败后依次尝试 GB18030 / Big5（中文字幕常见）；
 * - 都不行退回 latin1（不丢字节，至少可展示）。
 */
export function decodeSubtitleBytes(bytes: Uint8Array | null | undefined): string {
  if (!bytes || bytes.length === 0) return '';
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    /* 非 UTF-8：按中文常见编码再试 */
  }
  for (const enc of ['gb18030', 'big5']) {
    try {
      return new TextDecoder(enc, { fatal: true }).decode(bytes);
    } catch {
      /* 继续尝试下一个编码 */
    }
  }
  return new TextDecoder('latin1').decode(bytes);
}

/* ============================================================================
 * 文本字幕 → WebVTT 转换
 * ========================================================================== */

function normalizeNewlines(s: string): string {
  return s.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function stripBom(s: string): string {
  return s.replace(/^\uFEFF/, '');
}

/** VTT 文本内不允许出现 `-->`（会被当作时间轴分隔），转义掉 */
function escapeVttText(text: string): string {
  return text.replace(/-->/g, '--&gt;').replace(/\u0000/g, '');
}

function pad2(n: number): string {
  return String(Math.floor(n)).padStart(2, '0');
}

/** 毫秒 → `HH:MM:SS.mmm` */
export function formatVttTime(ms: number): string {
  const total = Math.max(0, Math.round(ms));
  const h = Math.floor(total / 3_600_000);
  const m = Math.floor((total % 3_600_000) / 60_000);
  const s = Math.floor((total % 60_000) / 1000);
  const milli = total % 1000;
  return `${pad2(h)}:${pad2(m)}:${pad2(s)}.${String(milli).padStart(3, '0')}`;
}

/** `HH:MM:SS.mmm` / `MM:SS.mmm` → 毫秒；非法返回 null */
export function parseVttTime(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const m = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/.exec(raw.trim());
  if (!m) return null;
  const h = Number(m[1] ?? 0);
  const mi = Number(m[2]);
  const s = Number(m[3]);
  const milli = Math.round(Number(`0.${m[4]}`) * 1000);
  return ((h * 60 + mi) * 60 + s) * 1000 + milli;
}

/** 把 SRT/ASS 的时间写法归一成 `HH:MM:SS.mmm`；非法返回 null */
export function normalizeSubtitleTime(raw: string | null | undefined): string | null {
  const ms = parseVttTime(raw);
  return ms === null ? null : formatVttTime(ms);
}

/** ASS 时间（`h:mm:ss.cc`，百分秒）→ `HH:MM:SS.mmm`；非法返回 null */
export function assTimeToVttTime(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const m = /^(\d+):(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(raw.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  const s = Number(m[3]);
  const milli = m[4] ? Math.round(Number(`0.${m[4]}`) * 1000) : 0;
  return `${String(h).padStart(2, '0')}:${pad2(mi)}:${pad2(s)}.${String(Math.min(999, milli)).padStart(3, '0')}`;
}

/** 组装 WebVTT 文档 */
function buildVttDocument(blocks: string[]): string {
  return `WEBVTT\n\n${blocks.join('\n\n')}${blocks.length ? '\n' : ''}`;
}

/**
 * SRT → WebVTT。
 * - 序号行去掉；时间轴 `,` → `.`（小时缺省补 00）；保留时间轴后的定位设置（如 align:start）；
 * - 无效块跳过；始终返回合法以 `WEBVTT` 开头的文档（即使没有一条字幕）。
 */
export function srtToVtt(raw: string): string {
  const text = normalizeNewlines(stripBom(raw || ''));
  const blocks = text.split(/\n{2,}/);
  const out: string[] = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    let i = 0;
    while (i < lines.length && /^\d+$/.test(lines[i].trim())) i += 1;
    if (i >= lines.length) continue;
    const timeLine = lines[i].trim();
    if (!timeLine.includes('-->')) continue;
    const parts = timeLine.split('-->');
    const start = normalizeSubtitleTime(parts[0]);
    if (!start) continue;
    const endAndSettings = (parts[1] || '').trim();
    const m = /^(\S+)(?:\s+(.*))?$/.exec(endAndSettings);
    if (!m) continue;
    const end = normalizeSubtitleTime(m[1]);
    if (!end) continue;
    // 结束时间不晚于开始时间的块是无效字幕，跳过（否则播放器按空区间处理）
    if ((parseVttTime(end) ?? 0) <= (parseVttTime(start) ?? 0)) continue;
    const settings = (m[2] || '').trim();
    const body = lines.slice(i + 1).join('\n').trim();
    if (!body) continue;
    const timeLineOut = `${start} --> ${end}${settings ? ` ${settings}` : ''}`;
    out.push(`${timeLineOut}\n${escapeVttText(body)}`);
  }
  return buildVttDocument(out);
}

/** ASS/SSA 的 Dialogue 文本清理：去 `{...}` 样式标签，`\N` 换行、`\h` 空格 */
function cleanAssText(raw: string): string {
  let s = raw.replace(/\{[^}]*\}/g, '');
  s = s.replace(/\\[Nn]/g, '\n').replace(/\\h/g, ' ');
  s = s.replace(/\uFEFF/g, '');
  return s
    .split('\n')
    .map((l) => l.trim())
    .join('\n')
    .trim();
}

/** 按 Format 字段数切分 Dialogue 行（Text 字段在最后且可能含逗号，只切前 n-1 次） */
function splitAssFields(rest: string, count: number): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < count - 1; i += 1) {
    const idx = rest.indexOf(',', start);
    if (idx < 0) break;
    out.push(rest.slice(start, idx));
    start = idx + 1;
  }
  out.push(rest.slice(start));
  return out;
}

/**
 * ASS/SSA → WebVTT。
 * - 只读 `[Events]` 段：`Format:` 决定字段顺序（缺省用标准 10 字段顺序）；
 * - `Dialogue:` 取 Start / End / Text，跳过 `Comment:`；
 * - 去掉 `{\...}` 样式标签；按开始时间排序。
 */
export function assToVtt(raw: string): string {
  const text = normalizeNewlines(stripBom(raw || ''));
  const lines = text.split('\n');
  let inEvents = false;
  let fields: string[] = [];
  const cues: Array<{ startMs: number; endMs: number; text: string }> = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(';')) continue;
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      inEvents = trimmed.toLowerCase() === '[events]';
      fields = [];
      continue;
    }
    if (!inEvents) continue;
    const colon = trimmed.indexOf(':');
    if (colon < 0) continue;
    const key = trimmed.slice(0, colon).trim().toLowerCase();
    const rest = trimmed.slice(colon + 1);
    if (key === 'format') {
      fields = rest.split(',').map((s) => s.trim().toLowerCase());
      continue;
    }
    if (key !== 'dialogue') continue;
    const count = Math.max(fields.length, 10);
    const parts = splitAssFields(rest, count);
    const idxStart = fields.length ? fields.indexOf('start') : 1;
    const idxEnd = fields.length ? fields.indexOf('end') : 2;
    const idxText = fields.length ? fields.indexOf('text') : 9;
    if (idxStart < 0 || idxEnd < 0 || idxText < 0) continue;
    const start = parseVttTime(assTimeToVttTime(parts[idxStart]));
    const end = parseVttTime(assTimeToVttTime(parts[idxEnd]));
    if (start === null || end === null || end <= start) continue;
    const cueText = cleanAssText(parts[idxText] || '');
    if (!cueText) continue;
    cues.push({ startMs: start, endMs: end, text: cueText });
  }
  cues.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const out = cues.map(
    (c) => `${formatVttTime(c.startMs)} --> ${formatVttTime(c.endMs)}\n${escapeVttText(c.text)}`
  );
  return buildVttDocument(out);
}

/**
 * 任意 VTT 文本规范化：统一换行/去 BOM/保证 `WEBVTT` 头；
 * 非 VTT（没有 WEBVTT 头）按 SRT 处理；VTT 时间轴里的逗号改成点。
 */
export function normalizeVtt(raw: string): string {
  const text = normalizeNewlines(stripBom(raw || '')).replace(/^\s+/, '');
  if (!/^WEBVTT(?:[ \t\n]|$)/.test(text)) return srtToVtt(text);
  const idx = text.indexOf('\n');
  const header = idx < 0 ? text : text.slice(0, idx);
  const rest = idx < 0 ? '' : text.slice(idx + 1);
  // 不合规的 VTT：时间轴用了逗号（有些转换工具会写错），只改时间轴行
  const fixedRest = rest
    .split('\n')
    .map((line) =>
      line.includes('-->')
        ? line.replace(/(\d{2}:\d{2}:\d{2}),(\d{1,3})/g, '$1.$2')
        : line
    )
    .join('\n');
  return `${header}\n${fixedRest}`.replace(/\s+$/, '') + '\n';
}

/** 按格式名把字幕原文转成 WebVTT（`srt` / `ass` / `ssa` / `vtt`） */
export function subtitleToVtt(format: string | null | undefined, raw: string): string {
  const f = normalizeSubtitleFormat(format);
  if (f === 'vtt') return normalizeVtt(raw);
  if (f === 'ass' || f === 'ssa') return assToVtt(raw);
  if (f === 'srt') return srtToVtt(raw);
  // 未知格式：按内容猜（有 WEBVTT 头当 VTT，否则当 SRT）
  return /^\s*WEBVTT/.test(stripBom(raw || '')) ? normalizeVtt(raw) : srtToVtt(raw);
}

/* ============================================================================
 * 外挂字幕文件名解析（语言 / 标题 / 强制 / 默认）
 * ========================================================================== */

export interface ExternalSubtitleFileMeta {
  /** 展示用语言名（如「简体中文」）；无法识别时缺省 */
  languageLabel?: string;
  /** BCP-47 风格语言码（如 zh-CN / en / ja）；无法识别时缺省 */
  languageCode?: string;
  /** 额外标题（文件名里语言之外的标识，如「导演评论」） */
  title?: string;
  /** 强制字幕（`.forced.` / `强制`） */
  isForced?: boolean;
  /** 默认字幕（`.default.` / `默认`） */
  isDefault?: boolean;
  /** 字幕格式（小写扩展名：srt / ass / ssa / vtt） */
  format: string;
}

/** 语言别名 → { label, code }（小写；兼容 ISO 639-1/2 与常见发布命名） */
const LANGUAGE_ALIASES: Record<string, { label: string; code: string }> = {
  // 中文
  zh: { label: '中文', code: 'zh' },
  zho: { label: '中文', code: 'zh' },
  chi: { label: '中文', code: 'zh' },
  chinese: { label: '中文', code: 'zh' },
  '中文': { label: '中文', code: 'zh' },
  chs: { label: '简体中文', code: 'zh-CN' },
  sc: { label: '简体中文', code: 'zh-CN' },
  gb: { label: '简体中文', code: 'zh-CN' },
  zhcn: { label: '简体中文', code: 'zh-CN' },
  'zh-cn': { label: '简体中文', code: 'zh-CN' },
  hans: { label: '简体中文', code: 'zh-CN' },
  'zh-hans': { label: '简体中文', code: 'zh-CN' },
  '简体': { label: '简体中文', code: 'zh-CN' },
  '简体中文': { label: '简体中文', code: 'zh-CN' },
  '简中': { label: '简体中文', code: 'zh-CN' },
  '国语': { label: '国语', code: 'zh-CN' },
  cht: { label: '繁体中文', code: 'zh-TW' },
  tc: { label: '繁体中文', code: 'zh-TW' },
  big5: { label: '繁体中文', code: 'zh-TW' },
  zhtw: { label: '繁体中文', code: 'zh-TW' },
  'zh-tw': { label: '繁体中文', code: 'zh-TW' },
  hant: { label: '繁体中文', code: 'zh-TW' },
  'zh-hant': { label: '繁体中文', code: 'zh-TW' },
  '繁体': { label: '繁体中文', code: 'zh-HK' },
  '繁体中文': { label: '繁体中文', code: 'zh-HK' },
  '繁中': { label: '繁体中文', code: 'zh-HK' },
  '香港': { label: '繁体中文（香港）', code: 'zh-HK' },
  // 英语
  en: { label: '英语', code: 'en' },
  eng: { label: '英语', code: 'en' },
  english: { label: '英语', code: 'en' },
  '英文': { label: '英语', code: 'en' },
  '英语': { label: '英语', code: 'en' },
  // 日语 / 韩语
  ja: { label: '日语', code: 'ja' },
  jpn: { label: '日语', code: 'ja' },
  jp: { label: '日语', code: 'ja' },
  japanese: { label: '日语', code: 'ja' },
  '日语': { label: '日语', code: 'ja' },
  '日文': { label: '日语', code: 'ja' },
  ko: { label: '韩语', code: 'ko' },
  kor: { label: '韩语', code: 'ko' },
  kr: { label: '韩语', code: 'ko' },
  korean: { label: '韩语', code: 'ko' },
  '韩语': { label: '韩语', code: 'ko' },
  '韩文': { label: '韩语', code: 'ko' },
  // 其它常见语言
  fr: { label: '法语', code: 'fr' },
  fre: { label: '法语', code: 'fr' },
  fra: { label: '法语', code: 'fr' },
  de: { label: '德语', code: 'de' },
  ger: { label: '德语', code: 'de' },
  deu: { label: '德语', code: 'de' },
  es: { label: '西班牙语', code: 'es' },
  spa: { label: '西班牙语', code: 'es' },
  ru: { label: '俄语', code: 'ru' },
  rus: { label: '俄语', code: 'ru' },
  it: { label: '意大利语', code: 'it' },
  ita: { label: '意大利语', code: 'it' },
  pt: { label: '葡萄牙语', code: 'pt' },
  por: { label: '葡萄牙语', code: 'pt' },
  ar: { label: '阿拉伯语', code: 'ar' },
  ara: { label: '阿拉伯语', code: 'ar' },
  th: { label: '泰语', code: 'th' },
  tha: { label: '泰语', code: 'th' },
  vi: { label: '越南语', code: 'vi' },
  vie: { label: '越南语', code: 'vi' },
  id: { label: '印尼语', code: 'id' },
  ind: { label: '印尼语', code: 'id' },
  hi: { label: '印地语', code: 'hi' },
  hin: { label: '印地语', code: 'hi' },
  tr: { label: '土耳其语', code: 'tr' },
  tur: { label: '土耳其语', code: 'tr' },
  pl: { label: '波兰语', code: 'pl' },
  pol: { label: '波兰语', code: 'pl' },
  nl: { label: '荷兰语', code: 'nl' },
  dut: { label: '荷兰语', code: 'nl' },
  nld: { label: '荷兰语', code: 'nl' },
  sv: { label: '瑞典语', code: 'sv' },
  swe: { label: '瑞典语', code: 'sv' },
  da: { label: '丹麦语', code: 'da' },
  dan: { label: '丹麦语', code: 'da' },
  no: { label: '挪威语', code: 'no' },
  nor: { label: '挪威语', code: 'no' },
  fi: { label: '芬兰语', code: 'fi' },
  fin: { label: '芬兰语', code: 'fi' },
  el: { label: '希腊语', code: 'el' },
  gre: { label: '希腊语', code: 'el' },
  ell: { label: '希腊语', code: 'el' },
  he: { label: '希伯来语', code: 'he' },
  heb: { label: '希伯来语', code: 'he' },
  cs: { label: '捷克语', code: 'cs' },
  cze: { label: '捷克语', code: 'cs' },
  ces: { label: '捷克语', code: 'cs' },
  hu: { label: '匈牙利语', code: 'hu' },
  hun: { label: '匈牙利语', code: 'hu' },
  uk: { label: '乌克兰语', code: 'uk' },
  ukr: { label: '乌克兰语', code: 'uk' },
  ms: { label: '马来语', code: 'ms' },
  may: { label: '马来语', code: 'ms' },
  msa: { label: '马来语', code: 'ms' },
  // 常见字幕标记
  und: { label: '', code: '' },
};

/**
 * 把语言标签（ffprobe 的 `chi`/`eng` 或外挂文件名 token）翻译成展示语言名/语言码。
 * 识别不了返回 null（调用方可用原始标签兜底）。
 */
export function resolveLanguageLabel(
  raw: string | null | undefined
): { label: string; code: string } | null {
  if (!raw) return null;
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  const hit = LANGUAGE_ALIASES[key];
  if (hit) return hit.label ? { label: hit.label, code: hit.code } : null;
  // `zh-CN` / `pt-BR` 这类带地区码的：取主语言再试
  const primary = key.split(/[-_]/)[0];
  if (primary && primary !== key) {
    const pHit = LANGUAGE_ALIASES[primary];
    if (pHit && pHit.label) return { label: pHit.label, code: pHit.code };
  }
  return null;
}

const FORCED_TOKENS = new Set(['forced', 'force', '强制', '强制字幕']);
const DEFAULT_TOKENS = new Set(['default', '默认', '默认字幕']);

/**
 * 解析外挂字幕文件名（`<视频基名>.chs.forced.srt`）：
 * 不是该视频的同基名外挂字幕返回 null；否则给出语言/标题/强制/默认标记与格式。
 */
export function parseExternalSubtitleFileName(
  fileName: string,
  videoStem: string
): ExternalSubtitleFileMeta | null {
  if (!fileName || !videoStem) return null;
  if (!isSidecarSubtitleFileName(fileName, videoStem)) return null;
  const lower = fileName.toLowerCase();
  const stemLower = videoStem.toLowerCase();
  const rest = lower.slice(stemLower.length + 1); // 去掉 `<stem>.`
  const dot = rest.lastIndexOf('.');
  // `某片.srt`（没有语言/标题段）时 rest 就是扩展名本身
  const format = dot >= 0 ? rest.slice(dot + 1) : rest;
  const tokenPart = dot >= 0 ? rest.slice(0, dot) : '';
  const tokens = tokenPart.split(/[\s._\-[\]()]+/).filter(Boolean);
  const meta: ExternalSubtitleFileMeta = { format };
  const titleParts: string[] = [];
  for (const token of tokens) {
    if (FORCED_TOKENS.has(token)) {
      meta.isForced = true;
      continue;
    }
    if (DEFAULT_TOKENS.has(token)) {
      meta.isDefault = true;
      continue;
    }
    if (!meta.languageLabel) {
      const lang = resolveLanguageLabel(token);
      if (lang) {
        meta.languageLabel = lang.label;
        meta.languageCode = lang.code;
        continue;
      }
    }
    titleParts.push(token);
  }
  // 原始大小写保留标题（如「导演评论」在 tokenPart 里的大小写）
  if (titleParts.length > 0) {
    meta.title = tokenPart
      .split(/[\s._\-[\]()]+/)
      .filter(Boolean)
      .filter((t) => {
        const lowerT = t.toLowerCase();
        if (FORCED_TOKENS.has(lowerT) || DEFAULT_TOKENS.has(lowerT)) return false;
        if (meta.languageLabel && !meta.title && resolveLanguageLabel(lowerT)) return false;
        return true;
      })
      .join(' ');
    if (!meta.title) meta.title = titleParts.join(' ');
  }
  return meta;
}

/** 字幕格式展示名（srt → SRT，ass → ASS，hdmv_pgs_subtitle → PGS） */
export function subtitleFormatLabel(format: string | null | undefined): string {
  const f = normalizeSubtitleFormat(format);
  if (f === 'hdmv_pgs_subtitle') return 'PGS';
  if (f === 'dvd_subtitle') return 'VobSub';
  if (f === 'dvb_subtitle') return 'DVB';
  return (f || '').toUpperCase();
}

/** 把视频基名（去扩展名）取出来，供外挂字幕文件名校验 */
export function subtitleVideoStem(fileName: string): string {
  return videoStemOf(fileName);
}
