/**
 * 媒体库「音轨 / 字幕轨」清单的纯逻辑（类型 + 展示标签生成）：
 *   - 音轨条目：序号（-map 0:a:<ordinal>）、编码/声道/语言/标题、展示标签；
 *   - 字幕条目：内嵌（e:<流索引>）与外挂（f:<文件名>）统一结构、展示标签、是否可用。
 *
 * 服务端只负责把 ffprobe 结果 + 目录扫描结果整理成这里的结构；两端 UI 用同一套语义。
 */
import type { LibraryAudioTrack, LibraryEmbeddedSubtitle } from './library-transcode';
import {
  embeddedSubtitleId,
  externalSubtitleId,
  normalizeSubtitleFormat,
  parseExternalSubtitleFileName,
  resolveLanguageLabel,
  subtitleFormatLabel,
  type ExternalSubtitleFileMeta,
} from './library-subtitle';

/** 音轨清单条目（audio.ordinal 即 `-map 0:a:<ordinal>` 与播放地址 `audio=<ordinal>`） */
export interface LibraryAudioTrackItem {
  ordinal: number;
  index: number;
  codec?: string;
  codecLabel: string;
  channels?: number;
  channelLayout?: string;
  sampleRate?: number;
  language?: string;
  languageLabel?: string;
  title?: string;
  isDefault: boolean;
  /** 展示用完整名称（如「国语 · AC-3 · 5.1」） */
  label: string;
  /** 切换该音轨的转码播放列表地址（带 audio 参数与签名） */
  playbackUrl?: string;
}

/** 字幕清单条目（embedded 用 e:<index>；external 用 f:<文件名>） */
export interface LibrarySubtitleTrackItem {
  id: string;
  kind: 'embedded' | 'external';
  /** 归一化格式：srt / ass / ssa / vtt / mov_text / hdmv_pgs_subtitle … */
  format: string;
  formatLabel: string;
  language?: string;
  languageLabel?: string;
  title?: string;
  isDefault: boolean;
  isForced: boolean;
  /** 位图字幕（PGS / VobSub 等）：不转 WebVTT，选中后由服务端硬烧进转码画面 */
  bitmap: boolean;
  /**
   * 是否可以在播放器里选择。2.25.31 起位图字幕也可选（走服务端硬烧录）：
   * 文本字幕经 `/api/library/subtitle` 以 WebVTT 渲染；位图字幕切换带 `sub=` 的转码播放地址。
   */
  supported: boolean;
  /** 位图字幕硬烧进画面的转码播放列表地址（带 sub=<流索引> 与签名；文本字幕/无签名时缺省） */
  playbackUrl?: string;
  /** 外挂字幕文件名（embedded 为空） */
  fileName?: string;
  /** 展示用完整名称 */
  label: string;
}

export interface LibraryTracksManifest {
  audio: LibraryAudioTrackItem[];
  subtitles: LibrarySubtitleTrackItem[];
}

const AUDIO_CODEC_LABELS: Record<string, string> = {
  aac: 'AAC',
  mp3: 'MP3',
  ac3: 'AC-3',
  eac3: 'E-AC-3',
  dts: 'DTS',
  truehd: 'TrueHD',
  flac: 'FLAC',
  opus: 'Opus',
  vorbis: 'Vorbis',
  pcm_s16le: 'PCM',
  pcm_s24le: 'PCM',
  pcm_s16be: 'PCM',
  pcm_alaw: 'PCM',
  pcm_mulaw: 'PCM',
  wmav2: 'WMA',
  wmapro: 'WMA Pro',
  cook: 'Cook',
};

/** 音频编码展示名（不认识的原样大写返回） */
export function audioCodecLabel(codec: string | null | undefined): string {
  const c = (codec || '').toLowerCase();
  return AUDIO_CODEC_LABELS[c] || (c ? c.toUpperCase() : '');
}

/** 声道数展示名：1 单声道 / 2 立体声 / 6 → 5.1 / 8 → 7.1 / 其它 N 声道 */
export function audioChannelsLabel(
  channels: number | null | undefined,
  layout?: string | null
): string {
  const lay = (layout || '').trim();
  if (lay) {
    if (/^mono$/i.test(lay)) return '单声道';
    if (/^stereo$/i.test(lay)) return '立体声';
    const m = /^(\d)\.(\d)/.exec(lay);
    if (m) return `${m[1]}.${m[2]}`;
  }
  const n = Number(channels);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n === 1) return '单声道';
  if (n === 2) return '立体声';
  if (n === 6) return '5.1';
  if (n === 8) return '7.1';
  if (n === 7) return '6.1';
  return `${n} 声道`;
}

/** 组装音轨展示标签：语言/标题 + 编码 + 声道（都缺省时为「音轨 N」） */
export function buildAudioTrackLabel(track: LibraryAudioTrack, total = 0): string {
  const parts: string[] = [];
  const lang = resolveLanguageLabel(track.language);
  const title = (track.title || '').trim();
  // 标题优先（如「国语配音」「导演评论」），否则用语言名
  if (title) parts.push(title);
  else if (lang?.label) parts.push(lang.label);
  else if (track.language && track.language !== 'und') parts.push(track.language.toUpperCase());

  const tech: string[] = [];
  const codec = audioCodecLabel(track.codec);
  if (codec) tech.push(codec);
  const ch = audioChannelsLabel(track.channels, track.channelLayout);
  if (ch) tech.push(ch);
  if (tech.length) parts.push(tech.join(' · '));

  if (parts.length === 0) return total > 1 ? `音轨 ${track.ordinal + 1}` : '默认音轨';
  if (track.isDefault && total > 1 && !/默认/.test(parts[0])) parts[0] = `${parts[0]}（默认）`;
  return parts.join(' · ');
}

/** 组装内嵌字幕展示标签 */
export function buildEmbeddedSubtitleLabel(
  track: LibraryEmbeddedSubtitle,
  ordinal = 0
): string {
  const lang = resolveLanguageLabel(track.language);
  const parts: string[] = [];
  const title = (track.title || '').trim();
  if (title) parts.push(title);
  if (lang?.label && !parts.includes(lang.label)) parts.push(lang.label);
  if (!parts.length && track.language && track.language !== 'und') {
    parts.push(track.language.toUpperCase());
  }
  if (!parts.length) parts.push(`内嵌字幕 ${ordinal + 1}`);
  const fmt = subtitleFormatLabel(track.codec);
  let label = fmt ? `${parts.join(' · ')} · ${fmt}` : parts.join(' · ');
  if (track.isForced) label += ' · 强制';
  if (track.bitmap) label += '（图片字幕 · 烧录）';
  return label;
}

/** 组装外挂字幕展示标签 */
export function buildExternalSubtitleLabel(meta: ExternalSubtitleFileMeta, fileName = ''): string {
  const parts: string[] = [];
  if (meta.languageLabel) parts.push(meta.languageLabel);
  if (meta.title && !parts.includes(meta.title)) parts.push(meta.title);
  if (!parts.length) parts.push('外挂字幕');
  const fmt = subtitleFormatLabel(meta.format);
  let label = fmt ? `${parts.join(' · ')} · ${fmt}` : parts.join(' · ');
  if (meta.isForced) label += ' · 强制';
  if (!meta.languageLabel && !meta.title && fileName) label = `${label}（${fileName}）`;
  return label;
}

/** 把 ffprobe 的音轨数组转成清单条目（默认排序：默认音轨在前保持原 ordinal 不变） */
export function buildAudioTrackItems(
  tracks: LibraryAudioTrack[] | null | undefined,
  playbackUrlFor?: (ordinal: number) => string | undefined
): LibraryAudioTrackItem[] {
  const list = Array.isArray(tracks) ? tracks : [];
  return list.map((t) => {
    const lang = resolveLanguageLabel(t.language);
    return {
      ordinal: t.ordinal,
      index: t.index,
      codec: t.codec,
      codecLabel: audioCodecLabel(t.codec),
      channels: t.channels,
      channelLayout: t.channelLayout,
      sampleRate: t.sampleRate,
      language: t.language,
      languageLabel: lang?.label,
      title: t.title,
      isDefault: Boolean(t.isDefault),
      label: buildAudioTrackLabel(t, list.length),
      ...(playbackUrlFor ? { playbackUrl: playbackUrlFor(t.ordinal) } : {}),
    };
  });
}

/** 把 ffprobe 的内嵌字幕流转成清单条目 */
export function buildEmbeddedSubtitleItems(
  streams: LibraryEmbeddedSubtitle[] | null | undefined,
  playbackUrlFor?: (streamIndex: number) => string | undefined
): LibrarySubtitleTrackItem[] {
  const list = Array.isArray(streams) ? streams : [];
  return list.map((s, i) => {
    const lang = resolveLanguageLabel(s.language);
    const fmt = normalizeSubtitleFormat(s.codec);
    const bitmap = Boolean(s.bitmap);
    const playbackUrl = bitmap && playbackUrlFor ? playbackUrlFor(s.index) : undefined;
    return {
      id: embeddedSubtitleId(s.index),
      kind: 'embedded' as const,
      format: fmt,
      formatLabel: subtitleFormatLabel(s.codec),
      language: s.language,
      languageLabel: lang?.label,
      title: s.title,
      isDefault: Boolean(s.isDefault),
      isForced: Boolean(s.isForced),
      bitmap,
      supported: true,
      ...(playbackUrl ? { playbackUrl } : {}),
      label: buildEmbeddedSubtitleLabel(s, i),
    };
  });
}

/** 把外挂字幕文件名列表转成清单条目（文件名需已确认属于该视频） */
export function buildExternalSubtitleItems(
  fileNames: string[],
  videoStem: string
): LibrarySubtitleTrackItem[] {
  const out: LibrarySubtitleTrackItem[] = [];
  for (const fileName of fileNames) {
    const meta = parseExternalSubtitleFileName(fileName, videoStem);
    if (!meta) continue;
    const lang = resolveLanguageLabel(meta.languageCode || meta.languageLabel);
    out.push({
      id: externalSubtitleId(fileName),
      kind: 'external',
      format: meta.format,
      formatLabel: subtitleFormatLabel(meta.format),
      language: meta.languageCode,
      languageLabel: meta.languageLabel || lang?.label,
      title: meta.title,
      isDefault: Boolean(meta.isDefault),
      isForced: Boolean(meta.isForced),
      bitmap: false,
      supported: true,
      fileName,
      label: buildExternalSubtitleLabel(meta, fileName),
    });
  }
  return out;
}

/** 合并外挂 + 内嵌字幕清单：外挂在前（通常用户自己放的优先），再内嵌 */
export function mergeSubtitleTracks(
  external: LibrarySubtitleTrackItem[],
  embedded: LibrarySubtitleTrackItem[]
): LibrarySubtitleTrackItem[] {
  return [...external, ...embedded];
}
