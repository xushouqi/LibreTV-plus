/**
 * Web 播放页「音轨/字幕」客户端纯逻辑：
 *   - 从当前播放地址解析媒体库相对路径与 exp/sig（直连 file / 转码 m3u8）；
 *   - 轨道清单响应类型与「当前选中的音轨/字幕」状态推导；
 *   - 字幕地址组装（复用当前 exp/sig 或带 Cookie 的登录态地址）；
 *   - 字幕选择项构建（关闭字幕 + 各字幕语言）与音轨选择项构建。
 *
 * 不依赖 DOM / React，便于单测。player-shell.tsx 负责把这里的选项挂到
 * ArtPlayer 的设置面板并驱动 hls / 字幕切换。
 */
import type { LibraryAudioTrackItem, LibrarySubtitleTrackItem } from '@/lib/library-tracks';

/** 轨道清单接口响应（/api/library/tracks） */
export interface LibraryTracksResponse {
  audio: LibraryAudioTrackItem[];
  subtitles: LibrarySubtitleTrackItem[];
}

/** 从播放地址里取出媒体库路径与签名参数 */
export function extractLibrarySignParams(url: string | null | undefined): {
  relPath: string;
  exp: string | null;
  sig: string | null;
} | null {
  if (!url || typeof url !== 'string') return null;
  const q = url.indexOf('?');
  if (q < 0) return null;
  const params = new URLSearchParams(url.slice(q + 1).split('#')[0]);
  const relPath = params.get('path');
  if (!relPath) return null;
  const pathname = url.slice(0, q);
  // 只认媒体库播放地址（直连 file / 转码 playlist / 分片）
  if (
    !pathname.endsWith('/api/library/file') &&
    !pathname.endsWith('/api/library/transcode.m3u8') &&
    !pathname.endsWith('/api/library/transcode')
  ) {
    return null;
  }
  return { relPath, exp: params.get('exp'), sig: params.get('sig') };
}

/** 轨道清单请求地址：带 path，若当前播放地址有 exp/sig 则一并带上（避免 Cookie 缺失时 401） */
export function buildLibraryTracksUrl(playbackUrl: string | null | undefined): string | null {
  const info = extractLibrarySignParams(playbackUrl);
  if (!info) return null;
  const params = new URLSearchParams();
  params.set('path', info.relPath);
  if (info.exp && info.sig) {
    params.set('exp', info.exp);
    params.set('sig', info.sig);
  }
  return `/api/library/tracks?${params.toString()}`;
}

/** 字幕后端地址（sub 为字幕 id：e:<index> / f:<文件名>） */
export function buildLibrarySubtitleUrl(
  relPath: string,
  subId: string,
  exp: string | null | undefined,
  sig: string | null | undefined
): string {
  const params = new URLSearchParams();
  params.set('path', relPath);
  params.set('sub', subId);
  if (exp && sig) {
    params.set('exp', exp);
    params.set('sig', sig);
  }
  return `/api/library/subtitle?${params.toString()}`;
}

/** 字幕选择项（ArtPlayer setting selector 用） */
export interface SubtitleChoiceItem {
  /** 字幕 id；空串表示关闭字幕 */
  value: string;
  /** 展示名称 */
  html: string;
  /** 是否当前选中 */
  default: boolean;
  /** 是否可用（仅 supported=false 的服务端旧响应会置 true，正常不再出现） */
  disabled?: boolean;
}

/** 关闭字幕的固定值 */
export const SUBTITLE_OFF_VALUE = '__off__';

/**
 * 构建字幕选择列表：第一项「关闭字幕」，其后每个字幕轨一项（带语言/格式标签）。
 * 2.25.31 起位图字幕也可选（服务端硬烧录），只有 supported=false 的异常项才标 disabled。
 */
export function buildSubtitleChoices(
  subtitles: LibrarySubtitleTrackItem[] | null | undefined,
  selectedId: string | null | undefined
): SubtitleChoiceItem[] {
  const list = Array.isArray(subtitles) ? subtitles : [];
  const current = selectedId || '';
  const choices: SubtitleChoiceItem[] = [
    {
      value: SUBTITLE_OFF_VALUE,
      html: '关闭字幕',
      default: !current,
    },
  ];
  for (const s of list) {
    const label = s.label || s.languageLabel || s.title || s.formatLabel || s.id;
    choices.push({
      value: s.id,
      html: s.supported === false ? `${label}（不可用）` : label,
      default: current === s.id,
      ...(s.supported === false ? { disabled: true } : {}),
    });
  }
  return choices;
}

/** 音轨选择项（与字幕选择项同构） */
export interface AudioChoiceItem {
  value: string;
  html: string;
  default: boolean;
}

/** 构建音轨选择列表（value = String(ordinal)） */
export function buildAudioChoices(
  audio: LibraryAudioTrackItem[] | null | undefined,
  selectedOrdinal: number
): AudioChoiceItem[] {
  const list = Array.isArray(audio) ? audio : [];
  return list.map((t) => ({
    value: String(t.ordinal),
    html: t.label || `音轨 ${t.ordinal + 1}`,
    default: t.ordinal === selectedOrdinal,
  }));
}

/**
 * 选中的音轨序号是否有效：无效（越界/未选）回退 0；没有音轨返回 0。
 */
export function resolveAudioOrdinal(
  audio: LibraryAudioTrackItem[] | null | undefined,
  wanted: number | null | undefined
): number {
  const list = Array.isArray(audio) ? audio : [];
  if (list.length === 0) return 0;
  if (typeof wanted === 'number' && list.some((t) => t.ordinal === wanted)) return wanted;
  const def = list.find((t) => t.isDefault)?.ordinal;
  return typeof def === 'number' ? def : list[0].ordinal;
}

/**
 * 选中的字幕 id 是否有效：有效则返回它，否则返回空串（关闭字幕）。
 * 注意不自动选字幕：保持「默认关闭」，由用户主动选择（避免外挂字幕与内嵌字幕重复显示）。
 */
export function resolveSubtitleId(
  subtitles: LibrarySubtitleTrackItem[] | null | undefined,
  wanted: string | null | undefined
): string {
  const list = Array.isArray(subtitles) ? subtitles : [];
  if (!wanted) return '';
  const hit = list.find((s) => s.id === wanted && s.supported !== false);
  return hit ? hit.id : '';
}

/** 字幕偏移量夹取（秒，ArtPlayer 内置范围 -10..10，步进 0.1） */
export function clampSubtitleOffset(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  return Math.round(Math.min(10, Math.max(-10, raw)) * 10) / 10;
}

/**
 * 设置面板里展示的标签文本转义：ArtPlayer 把设置项的 html/tooltip 直接写进
 * innerHTML，而标签可能来自用户媒体库的文件名/标题标签，需按 HTML 文本转义。
 */
export function escapeSettingHtml(text: string | null | undefined): string {
  const map: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  };
  return String(text ?? '').replace(/[&<>"']/g, (ch) => map[ch] || ch);
}

/**
 * 根据选中的音轨序号，计算「切换音轨后的播放地址」：
 *   - 0 号音轨 → 去掉 audio 参数（与旧地址兼容）；
 *   - >0 → 带 `audio=<ordinal>`（沿用原地址其它参数与签名）。
 * 返回 null 表示该地址不是媒体库转码播放列表（直连地址无法切音轨）。
 */
export function withAudioOrdinalInUrl(
  playlistUrl: string | null | undefined,
  ordinal: number
): string | null {
  if (!playlistUrl || typeof playlistUrl !== 'string') return null;
  const q = playlistUrl.indexOf('?');
  if (q < 0) return null;
  const pathname = playlistUrl.slice(0, q);
  if (!pathname.endsWith('/api/library/transcode.m3u8')) return null;
  const params = new URLSearchParams(playlistUrl.slice(q + 1).split('#')[0]);
  if (ordinal > 0) params.set('audio', String(ordinal));
  else params.delete('audio');
  return `${pathname}?${params.toString()}`;
}

/**
 * 位图字幕的硬烧录流索引：字幕 id 为 `e:<流索引>` 且 bitmap=true 时返回该流索引，
 * 其余（文本字幕、外挂字幕、关闭字幕）返回 null。
 *
 * 位图字幕不走 `/api/library/subtitle`（那是文本→WebVTT），而是切换带 `sub=<索引>` 的
 * 转码播放列表地址，由服务端把字幕烧进 HLS 分片画面。
 */
export function burnSubtitleStreamOf(
  item: Pick<LibrarySubtitleTrackItem, 'id' | 'bitmap'> | null | undefined
): number | null {
  if (!item || !item.bitmap) return null;
  const m = /^e:(\d+)$/.exec(item.id || '');
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** 从转码播放地址里取烧录字幕流索引（`sub=<非负整数>`）；缺省/非法返回 null */
export function burnSubStreamFromUrl(url: string | null | undefined): number | null {
  if (!url || typeof url !== 'string') return null;
  const q = url.indexOf('?');
  if (q < 0) return null;
  const raw = new URLSearchParams(url.slice(q + 1).split('#')[0]).get('sub');
  if (raw === null) return null;
  const s = raw.trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/**
 * 改写转码播放列表地址的 `sub` 参数（位图字幕硬烧录）：
 *   - stream 为数字 → 设置 `sub=<stream>`；
 *   - stream 为 null → 删除 `sub`（取消烧录 / 切回文本字幕）。
 * 保留 path/audio/exp/sig 等其余参数。非转码播放列表地址返回 null。
 */
export function withBurnSubStreamInUrl(
  playlistUrl: string | null | undefined,
  stream: number | null
): string | null {
  if (!playlistUrl || typeof playlistUrl !== 'string') return null;
  const q = playlistUrl.indexOf('?');
  if (q < 0) return null;
  const pathname = playlistUrl.slice(0, q);
  if (!pathname.endsWith('/api/library/transcode.m3u8')) return null;
  const params = new URLSearchParams(playlistUrl.slice(q + 1).split('#')[0]);
  if (typeof stream === 'number' && Number.isInteger(stream) && stream >= 0) {
    params.set('sub', String(stream));
  } else {
    params.delete('sub');
  }
  return `${pathname}?${params.toString()}`;
}

/**
 * 以「当前播放地址」为准对齐字幕选择与烧录状态（拉取清单 / 重建链路后调用）：
 *   - 地址带 `sub=<流>` → 选中项必须是该流对应的位图字幕（找不到则该流无效 → 取消选择）；
 *   - 地址不带 `sub` → 若之前选中的是位图字幕，说明已不在烧录（例如换集回到裸地址）→ 清空选择。
 * 文本字幕选择保持原值（由 resolveSubtitleId 校验有效性）。
 */
export function alignSubtitleSelectionWithUrl(
  subtitles: LibrarySubtitleTrackItem[] | null | undefined,
  selectedId: string | null | undefined,
  url: string | null | undefined
): { subtitleId: string; burnSubStream: number | null } {
  const list = Array.isArray(subtitles) ? subtitles : [];
  const burn = burnSubStreamFromUrl(url);
  let id = resolveSubtitleId(list, selectedId);
  if (burn !== null) {
    const hit = list.find((s) => burnSubtitleStreamOf(s) === burn);
    id = hit ? hit.id : '';
  } else {
    const sel = list.find((s) => s.id === id);
    if (sel && sel.bitmap) id = '';
  }
  return { subtitleId: id, burnSubStream: burn };
}
