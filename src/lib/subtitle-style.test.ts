import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SUBTITLE_STYLE,
  SUBTITLE_BOTTOM_MAX,
  SUBTITLE_BOTTOM_MIN,
  SUBTITLE_FONT_OPTIONS,
  SUBTITLE_FONT_SIZE_MAX,
  SUBTITLE_FONT_SIZE_MIN,
  buildSubtitleCssVars,
  buildSubtitleInlineStyle,
  buildSubtitleStyleSummary,
  clampSubtitleBackgroundOpacity,
  clampSubtitleBottomPx,
  clampSubtitleFontSize,
  hexToRgba,
  loadSubtitleStyle,
  normalizeSubtitleFontFamily,
  normalizeHexColor,
  normalizeSubtitleStyle,
  resolveSubtitleFontLabel,
  saveSubtitleStyle,
  subtitleColorLabel,
  subtitleEdgeLabel,
  type SubtitleStyle,
} from './subtitle-style';

describe('字幕样式 · 归一化与夹取', () => {
  it('非法输入回落到默认样式', () => {
    expect(normalizeSubtitleStyle(undefined)).toEqual(DEFAULT_SUBTITLE_STYLE);
    expect(normalizeSubtitleStyle(null)).toEqual(DEFAULT_SUBTITLE_STYLE);
    expect(normalizeSubtitleStyle({ fontSizePx: 'x', color: 'red', edgeStyle: 'glow', backgroundOpacity: NaN })).toEqual(
      DEFAULT_SUBTITLE_STYLE
    );
  });

  it('字号 16–48 夹取并取整', () => {
    expect(clampSubtitleFontSize(8)).toBe(SUBTITLE_FONT_SIZE_MIN);
    expect(clampSubtitleFontSize(99)).toBe(SUBTITLE_FONT_SIZE_MAX);
    expect(clampSubtitleFontSize(25.6)).toBe(26);
    expect(clampSubtitleFontSize('30')).toBe(30);
  });

  it('背景透明度与底部位置夹取', () => {
    expect(clampSubtitleBackgroundOpacity(-5)).toBe(0);
    expect(clampSubtitleBackgroundOpacity(180)).toBe(100);
    expect(clampSubtitleBackgroundOpacity(55.5)).toBe(56);
    expect(clampSubtitleBottomPx(-3)).toBe(SUBTITLE_BOTTOM_MIN);
    expect(clampSubtitleBottomPx(800)).toBe(SUBTITLE_BOTTOM_MAX);
  });

  it('颜色归一化为 #rrggbb；三位缩写展开；非法返回 null', () => {
    expect(normalizeHexColor('#FFF')).toBe('#ffffff');
    expect(normalizeHexColor('7dd3fc')).toBe('#7dd3fc');
    expect(normalizeHexColor('  #7DD3FC ')).toBe('#7dd3fc');
    expect(normalizeHexColor('rgba(1,2,3,1)')).toBeNull();
    expect(normalizeHexColor('#12345')).toBeNull();
    expect(normalizeHexColor(123)).toBeNull();
  });

  it('自定义 font-family 去掉可拼 CSS 声明的字符并限长', () => {
    expect(normalizeSubtitleFontFamily('"Microsoft YaHei", sans-serif')).toBe('"Microsoft YaHei", sans-serif');
    expect(normalizeSubtitleFontFamily('Arial; color: red')).toBe('Arial color: red');
    expect(normalizeSubtitleFontFamily('Arial}<style>{x</style>')).toBe('Arialstylexstyle');
    expect(normalizeSubtitleFontFamily('a'.repeat(500)).length).toBeLessThanOrEqual(120);
    expect(normalizeSubtitleFontFamily('  Arial   Black  ')).toBe('Arial Black');
    expect(normalizeSubtitleFontFamily(null)).toBe('');
  });
});

describe('字幕样式 · 渲染输出', () => {
  it('CSS 变量包含字号 / 底部位置 / 行背景', () => {
    const vars = buildSubtitleCssVars({
      ...DEFAULT_SUBTITLE_STYLE,
      fontSizePx: 28,
      bottomPx: 40,
      backgroundColor: '#000000',
      backgroundOpacity: 60,
    });
    expect(vars['--art-subtitle-font-size']).toBe('28px');
    expect(vars['--art-subtitle-bottom']).toBe('40px');
    expect(vars['--happytv-subtitle-bg']).toBe('rgba(0, 0, 0, 0.6)');
  });

  it('背景透明度为 0 时行背景为 transparent', () => {
    expect(hexToRgba('#000000', 0)).toBe('transparent');
    expect(hexToRgba('#ffe066', 50)).toBe('rgba(255, 224, 102, 0.5)');
  });

  it('描边样式映射到 text-shadow', () => {
    const base: SubtitleStyle = { ...DEFAULT_SUBTITLE_STYLE, color: '#ffffff', edgeColor: '#000000' };
    expect(buildSubtitleInlineStyle({ ...base, edgeStyle: 'none' }).textShadow).toBe('none');
    expect(buildSubtitleInlineStyle({ ...base, edgeStyle: 'shadow' }).textShadow).toBe('2px 2px 4px #000000');
    const heavy = buildSubtitleInlineStyle({ ...base, edgeStyle: 'heavy' }).textShadow;
    expect(heavy).toContain('#000000 2px 0 0');
    expect(heavy).toContain('#000000 -2px 0 0');
    const outline = buildSubtitleInlineStyle({ ...base, edgeStyle: 'outline' }).textShadow;
    // 默认描边与 ArtPlayer 自带 8 方向 1px 阴影一致
    expect(outline.split(', ')).toHaveLength(8);
    expect(outline).toContain('#000000 1px 0 1px');
  });

  it('内联样式包含字体族、文字颜色与阴影', () => {
    const inline = buildSubtitleInlineStyle({
      ...DEFAULT_SUBTITLE_STYLE,
      fontFamily: 'Menlo,monospace',
      color: '#ffe066',
      edgeStyle: 'none',
    });
    expect(inline.fontFamily).toBe('Menlo,monospace');
    expect(inline.color).toBe('#ffe066');
    expect(inline.textShadow).toBe('none');
  });

  it('摘要与标签', () => {
    expect(subtitleColorLabel('#ffe066')).toBe('黄色');
    expect(subtitleColorLabel('#123456')).toBe('#123456');
    expect(subtitleEdgeLabel('heavy')).toBe('粗描边');
    expect(resolveSubtitleFontLabel('')).toBe('系统默认');
    expect(resolveSubtitleFontLabel(SUBTITLE_FONT_OPTIONS[1].value)).toBe('黑体');
    expect(buildSubtitleStyleSummary(DEFAULT_SUBTITLE_STYLE)).toBe('20px · 白色 · 描边');
  });
});

describe('字幕样式 · localStorage 持久化', () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    (globalThis as unknown as { localStorage: Storage }).localStorage = {
      getItem: (k: string) => (store.has(k) ? (store.get(k) as string) : null),
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: () => null,
      length: 0,
    } as unknown as Storage;
  });

  it('未保存过或内容损坏时返回默认值', () => {
    expect(loadSubtitleStyle()).toEqual(DEFAULT_SUBTITLE_STYLE);
    store.set('libretv-subtitle-style', '{bad json');
    expect(loadSubtitleStyle()).toEqual(DEFAULT_SUBTITLE_STYLE);
  });

  it('部分更新后合并持久化，读回时归一化', () => {
    const saved = saveSubtitleStyle({ fontSizePx: 34, edgeStyle: 'heavy' });
    expect(saved.fontSizePx).toBe(34);
    expect(saved.edgeStyle).toBe('heavy');
    expect(loadSubtitleStyle().fontSizePx).toBe(34);
    const second = saveSubtitleStyle({ backgroundOpacity: 300 });
    expect(second.fontSizePx).toBe(34);
    expect(second.backgroundOpacity).toBe(100);
  });

  it('存储里被写坏的字段读回时被夹取', () => {
    store.set(
      'libretv-subtitle-style',
      JSON.stringify({ fontSizePx: 999, color: 'nope', edgeStyle: 'weird', bottomPx: -1 })
    );
    const loaded = loadSubtitleStyle();
    expect(loaded.fontSizePx).toBe(SUBTITLE_FONT_SIZE_MAX);
    expect(loaded.color).toBe(DEFAULT_SUBTITLE_STYLE.color);
    expect(loaded.edgeStyle).toBe(DEFAULT_SUBTITLE_STYLE.edgeStyle);
    expect(loaded.bottomPx).toBe(SUBTITLE_BOTTOM_MIN);
  });
});
