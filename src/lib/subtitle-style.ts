/**
 * 文本字幕样式设置（Web 端）。
 *
 * 纯逻辑模块，不依赖 DOM / React：默认值、归一化与夹取、localStorage 读写、
 * 以及把样式转成 ArtPlayer 需要的 CSS 变量 / 内联样式 / 文本阴影。
 * 位图字幕走服务端硬烧录，不参与这里的样式（烧录态设置项隐藏）。
 */

export type SubtitleEdgeStyle = 'none' | 'outline' | 'shadow' | 'heavy';

export interface SubtitleStyle {
  /** CSS font-family 值；空串 = 跟随播放器默认字体 */
  fontFamily: string;
  /** 字号（px），16–48 */
  fontSizePx: number;
  /** 文字颜色 #rrggbb */
  color: string;
  /** 描边样式：无 / 描边 / 阴影 / 粗描边 */
  edgeStyle: SubtitleEdgeStyle;
  /** 描边 / 阴影颜色 #rrggbb */
  edgeColor: string;
  /** 背景色 #rrggbb（仅在透明度 > 0 时可见） */
  backgroundColor: string;
  /** 背景透明度 0–100（百分比整数） */
  backgroundOpacity: number;
  /** 字幕底部间距（px），0–120；默认 15 与 ArtPlayer 自带 --art-subtitle-bottom 一致 */
  bottomPx: number;
}

const STYLE_KEY = 'libretv-subtitle-style';

export const SUBTITLE_FONT_SIZE_MIN = 16;
export const SUBTITLE_FONT_SIZE_MAX = 48;
export const SUBTITLE_BOTTOM_MIN = 0;
export const SUBTITLE_BOTTOM_MAX = 120;

export const DEFAULT_SUBTITLE_STYLE: SubtitleStyle = {
  fontFamily: '',
  fontSizePx: 20,
  color: '#ffffff',
  edgeStyle: 'outline',
  edgeColor: '#000000',
  backgroundColor: '#000000',
  backgroundOpacity: 0,
  bottomPx: 15,
};

export interface SubtitleOptionPreset {
  value: string;
  label: string;
}

/** 预设字体族：只使用系统字体栈，不加载任何字体文件 */
export const SUBTITLE_FONT_OPTIONS: SubtitleOptionPreset[] = [
  { value: '', label: '系统默认' },
  {
    value: '"PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif',
    label: '黑体',
  },
  {
    value: '"Songti SC","SimSun","Noto Serif CJK SC",serif',
    label: '宋体',
  },
  {
    value: '"Kaiti SC","KaiTi","STKaiti","Noto Serif CJK SC",serif',
    label: '楷体',
  },
  { value: 'Menlo,Consolas,"Courier New",monospace', label: '等宽' },
];

export const SUBTITLE_COLOR_PRESETS: SubtitleOptionPreset[] = [
  { value: '#ffffff', label: '白色' },
  { value: '#000000', label: '黑色' },
  { value: '#d1d5db', label: '浅灰' },
  { value: '#ffe066', label: '黄色' },
  { value: '#7dd3fc', label: '天蓝' },
  { value: '#86efac', label: '浅绿' },
  { value: '#fca5a5', label: '浅红' },
];

export const SUBTITLE_EDGE_OPTIONS: { value: SubtitleEdgeStyle; label: string }[] = [
  { value: 'none', label: '无' },
  { value: 'outline', label: '描边' },
  { value: 'shadow', label: '阴影' },
  { value: 'heavy', label: '粗描边' },
];

/** 字幕行背景样式：由 applySubtitleStyle 通过 CSS 变量 --happytv-subtitle-bg 驱动 */
export const SUBTITLE_LINE_CSS =
  '.art-video-player .art-subtitle .art-subtitle-line{background-color:var(--happytv-subtitle-bg, transparent);padding:0 .35em;border-radius:4px;-webkit-box-decoration-break:clone;box-decoration-break:clone;}';

/** 颜色归一化为 #rrggbb（小写）；非法输入返回 null */
export function normalizeHexColor(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const raw = input.trim().toLowerCase();
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/.exec(raw);
  if (!m) return null;
  const hex = m[1];
  if (hex.length === 3) {
    return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
  }
  return `#${hex}`;
}

/** 清洗自定义 font-family：禁止可拼出额外 CSS 声明的字符，限制长度 */
export function normalizeSubtitleFontFamily(input: unknown): string {
  if (typeof input !== 'string') return '';
  return input
    .slice(0, 160)
    .replace(/[\u0000-\u001f\u007f;{}<>()\\*/]/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 120);
}

function clampNumber(value: unknown, min: number, max: number, fallback: number, integer = true): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  return integer ? Math.round(clamped) : clamped;
}

export function clampSubtitleFontSize(input: unknown): number {
  return clampNumber(input, SUBTITLE_FONT_SIZE_MIN, SUBTITLE_FONT_SIZE_MAX, DEFAULT_SUBTITLE_STYLE.fontSizePx);
}

export function clampSubtitleBackgroundOpacity(input: unknown): number {
  return clampNumber(input, 0, 100, DEFAULT_SUBTITLE_STYLE.backgroundOpacity);
}

export function clampSubtitleBottomPx(input: unknown): number {
  return clampNumber(input, SUBTITLE_BOTTOM_MIN, SUBTITLE_BOTTOM_MAX, DEFAULT_SUBTITLE_STYLE.bottomPx);
}

function normalizeEdgeStyle(input: unknown): SubtitleEdgeStyle {
  return SUBTITLE_EDGE_OPTIONS.some((o) => o.value === input)
    ? (input as SubtitleEdgeStyle)
    : DEFAULT_SUBTITLE_STYLE.edgeStyle;
}

export function normalizeSubtitleStyle(input: unknown): SubtitleStyle {
  const raw = (input ?? {}) as Partial<SubtitleStyle>;
  return {
    fontFamily: normalizeSubtitleFontFamily(raw.fontFamily),
    fontSizePx: clampSubtitleFontSize(raw.fontSizePx),
    color: normalizeHexColor(raw.color) ?? DEFAULT_SUBTITLE_STYLE.color,
    edgeStyle: normalizeEdgeStyle(raw.edgeStyle),
    edgeColor: normalizeHexColor(raw.edgeColor) ?? DEFAULT_SUBTITLE_STYLE.edgeColor,
    backgroundColor: normalizeHexColor(raw.backgroundColor) ?? DEFAULT_SUBTITLE_STYLE.backgroundColor,
    backgroundOpacity: clampSubtitleBackgroundOpacity(raw.backgroundOpacity),
    bottomPx: clampSubtitleBottomPx(raw.bottomPx),
  };
}

export function loadSubtitleStyle(): SubtitleStyle {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(STYLE_KEY) : null;
    return normalizeSubtitleStyle(raw ? JSON.parse(raw) : undefined);
  } catch {
    return { ...DEFAULT_SUBTITLE_STYLE };
  }
}

export function saveSubtitleStyle(next: Partial<SubtitleStyle>): SubtitleStyle {
  const merged = normalizeSubtitleStyle({ ...loadSubtitleStyle(), ...next });
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STYLE_KEY, JSON.stringify(merged));
    }
  } catch {
    /* 隐私模式等场景忽略 */
  }
  return merged;
}

/** #rrggbb + 百分比透明度 → rgba()；透明度 <= 0 返回 transparent */
export function hexToRgba(hex: string, opacityPercent: number): string {
  const color = normalizeHexColor(hex) ?? '#000000';
  const opacity = clampSubtitleBackgroundOpacity(opacityPercent);
  if (opacity <= 0) return 'transparent';
  const r = parseInt(color.slice(1, 3), 16);
  const g = parseInt(color.slice(3, 5), 16);
  const b = parseInt(color.slice(5, 7), 16);
  const a = Number((opacity / 100).toFixed(2));
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

/** 描边样式 → CSS text-shadow（与 ArtPlayer 默认 8 方向 1px 阴影保持同一外观） */
export function buildSubtitleTextBoxShadow(style: SubtitleStyle): string {
  const c = normalizeHexColor(style.edgeColor) ?? DEFAULT_SUBTITLE_STYLE.edgeColor;
  switch (style.edgeStyle) {
    case 'none':
      return 'none';
    case 'shadow':
      return `2px 2px 4px ${c}`;
    case 'heavy':
      return [
        `${c} 2px 0 0`,
        `${c} -2px 0 0`,
        `${c} 0 2px 0`,
        `${c} 0 -2px 0`,
        `${c} 2px 2px 0`,
        `${c} -2px -2px 0`,
        `${c} 2px -2px 0`,
        `${c} -2px 2px 0`,
        `${c} 0 0 6px`,
      ].join(', ');
    case 'outline':
    default:
      return [
        `${c} 1px 0 1px`,
        `${c} 0 1px 1px`,
        `${c} -1px 0 1px`,
        `${c} 0 -1px 1px`,
        `${c} 1px 1px 1px`,
        `${c} -1px -1px 1px`,
        `${c} 1px -1px 1px`,
        `${c} -1px 1px 1px`,
      ].join(', ');
  }
}

/**
 * 需要写到播放器根元素（art.cssVar）的 CSS 变量：
 * 字号与底部位置沿用 ArtPlayer 自带变量，保留「控制栏显示时字幕上移」的既有行为。
 */
export function buildSubtitleCssVars(style: SubtitleStyle): Record<string, string> {
  const s = normalizeSubtitleStyle(style);
  return {
    '--art-subtitle-font-size': `${s.fontSizePx}px`,
    '--art-subtitle-bottom': `${s.bottomPx}px`,
    '--happytv-subtitle-bg': hexToRgba(s.backgroundColor, s.backgroundOpacity),
  };
}

/** 需要写到字幕层（art.subtitle.style）的内联样式 */
export function buildSubtitleInlineStyle(style: SubtitleStyle): Record<string, string> {
  const s = normalizeSubtitleStyle(style);
  return {
    fontFamily: s.fontFamily,
    color: s.color,
    textShadow: buildSubtitleTextBoxShadow(s),
  };
}

export function subtitleColorLabel(hex: string): string {
  const normalized = normalizeHexColor(hex);
  if (!normalized) return hex;
  const preset = SUBTITLE_COLOR_PRESETS.find((p) => p.value === normalized);
  return preset ? preset.label : normalized.toUpperCase();
}

export function subtitleEdgeLabel(edge: SubtitleEdgeStyle): string {
  const preset = SUBTITLE_EDGE_OPTIONS.find((o) => o.value === edge);
  return preset ? preset.label : '描边';
}

export function resolveSubtitleFontLabel(fontFamily: string): string {
  const normalized = normalizeSubtitleFontFamily(fontFamily);
  if (!normalized) return '系统默认';
  const preset = SUBTITLE_FONT_OPTIONS.find((o) => o.value === normalized);
  if (preset) return preset.label;
  return normalized.length > 14 ? `${normalized.slice(0, 12)}…` : normalized;
}

/** 设置项右侧摘要文案 */
export function buildSubtitleStyleSummary(style: SubtitleStyle): string {
  const s = normalizeSubtitleStyle(style);
  return `${s.fontSizePx}px · ${subtitleColorLabel(s.color)} · ${subtitleEdgeLabel(s.edgeStyle)}`;
}
