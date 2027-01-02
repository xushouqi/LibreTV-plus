import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 媒体库播放器「音轨 / 字幕」接入契约测试（源码文本断言，不引入 jsdom）。
 * 锁住几个容易回归的点：
 *   - 字幕走 ArtPlayer 的 subtitle.switch，必须显式 { type: 'vtt' }（接口地址无扩展名，
 *     按扩展名猜类型会失败）；关闭字幕必须用空 WebVTT 替换轨道（空 URL 不清 cues）；
 *   - 音轨切换必须重建播放链路并在恢复回调里接续位置与播放状态；
 *   - 换集时重置音轨/字幕并重新拉取清单；
 *   - 设置项名称与文案固定（音轨 / 字幕 / 字幕偏移）。
 */
const src = readFileSync(path.resolve(__dirname, '../components/player-shell.tsx'), 'utf8');

describe('媒体库播放器 · 音轨/字幕设置项', () => {
  it('设置项名称与中文文案固定', () => {
    expect(src).toContain("const LIBRARY_AUDIO_SETTING = 'library-audio'");
    expect(src).toContain("const LIBRARY_SUBTITLE_SETTING = 'library-subtitle'");
    expect(src).toContain("const LIBRARY_SUBTITLE_OFFSET_SETTING = 'library-subtitle-offset'");
    expect(src).toContain("html: '音轨'");
    expect(src).toContain("html: '字幕'");
    expect(src).toContain("html: '字幕偏移'");
  });

  it('通过 setting.update 动态注入，没有轨道时移除', () => {
    expect(src).toContain('setting.update({');
    expect(src).toContain('setting.remove(LIBRARY_AUDIO_SETTING)');
    expect(src).toContain('setting.remove(LIBRARY_SUBTITLE_SETTING)');
    expect(src).toContain('setting.remove(LIBRARY_SUBTITLE_OFFSET_SETTING)');
    // 多于 1 条音轨才显示音轨项
    expect(src).toContain('if (audio.length > 1)');
    // 有字幕才显示字幕项与偏移项
    expect(src).toContain('if (subtitles.length > 0)');
  });

  it('字幕标签经 HTML 转义（避免文件名/标题注入设置面板 innerHTML）', () => {
    expect(src).toContain('escapeSettingHtml(');
  });
});

describe('媒体库播放器 · 字幕切换', () => {
  it('无扩展名字幕地址必须显式传 type: vtt 给 subtitle.switch', () => {
    expect(src).toContain("await art.subtitle.switch(tempBlobUrl, { type: 'vtt', name: label })");
  });

  it('关闭字幕用空 WebVTT 替换轨道，并清空字幕层', () => {
    expect(src).toContain('EMPTY_SUBTITLE_VTT_URL');
    expect(src).toContain('art.subtitle?.switch?.(EMPTY_SUBTITLE_VTT_URL, { type: \'vtt\' })');
    expect(src).toContain('art.template.$subtitle.innerHTML');
    expect(src).toContain('SUBTITLE_OFF_VALUE');
  });

  it('先用 fetch 自检响应状态，失败回退并提示中文原因', () => {
    expect(src).toContain('buildLibrarySubtitleUrl(lib.relPath, id, lib.exp, lib.sig)');
    expect(src).toContain("showHint(`字幕加载失败：");
    expect(src).toContain("showHint(`已切换字幕：");
  });

  it('字幕提取期间常驻加载提示，超 1.5s 追加耗时说明（大文件首次约 1 分钟）', () => {
    expect(src).toContain("showHint(`字幕加载中：${label}…`, true)");
    expect(src).toContain("showHint(`字幕提取中：${label}（大文件首次提取约需 1 分钟，请稍候）…`, true)");
    expect(src).toContain('clearTimeout(slowTimer)');
  });

  it('字幕偏移夹取并记住；新字幕 cues 载入后恢复偏移', () => {
    expect(src).toContain('clampSubtitleOffset(');
    expect(src).toContain("art.on('subtitleLoad'");
    expect(src).toContain('applySubtitleOffset(subtitleOffsetRef.current)');
  });
});

describe('媒体库播放器 · 音轨切换与清单刷新', () => {
  it('切音轨重建播放链路并记录续播位置/播放状态', () => {
    expect(src).toContain('switchSeekRef.current = { time, play }');
    expect(src).toContain('const pendingSwitch = switchSeekRef.current');
    expect(src).toContain("showHint(`已切换音轨：");
    expect(src).toContain('resolveAudioOrdinal(lib.audio, ordinal)');
  });

  it('从播放地址解析媒体库路径与签名，拉取轨道清单', () => {
    expect(src).toContain("extractLibrarySignParams(mediaUrl)");
    expect(src).toContain('buildLibraryTracksUrl(mediaUrl)');
    expect(src).toContain("fetch(tracksUrl, { credentials: 'same-origin' })");
  });

  it('换集重置音轨/字幕并重新拉取清单；广告过滤重建链路保留选择', () => {
    expect(src).toContain('if (!opts?.preserveTracks) resetLibraryTrackState()');
    expect(src).toContain('void refreshLibraryTracks(targetUrl)');
    expect(src).toContain('{ preserveTracks: true }');
    expect(src).toContain('void refreshLibraryTracks(initialUrl)');
  });

  it('音轨地址切换走 withAudioOrdinalInUrl 或清单 playbackUrl', () => {
    expect(src).toContain('withAudioOrdinalInUrl(current, target)');
    expect(src).toContain('audioOrdinalFromUrl(');
  });
});

describe('媒体库播放器 · 位图字幕硬烧录（2.25.31）', () => {
  it('位图字幕切换带 sub 参数的转码地址并重建播放链路', () => {
    expect(src).toContain('burnSubtitleStreamOf(item)');
    expect(src).toContain('withBurnSubStreamInUrl(current, stream)');
    expect(src).toContain('burnSubStreamRef.current = stream');
    expect(src).toContain('switchBurnSubStream(');
    expect(src).toContain('currentMediaUrlRef.current = nextUrl');
  });

  it('烧录期间切音轨保留 sub 参数、按地址对齐选择、偏移项隐藏', () => {
    expect(src).toContain('withBurnSubStreamInUrl(nextUrl, burnSubStreamRef.current)');
    expect(src).toContain('alignSubtitleSelectionWithUrl(subtitles, subtitleIdRef.current, mediaUrl)');
    expect(src).toContain('burnSubStreamRef.current === null');
    // 烧录时不叠加文本字幕轨（切回文本字幕时再挂）
    expect(src).toContain('void attachTextSubtitle(id, label)');
    expect(src).toContain('该字幕暂不支持');
  });
});

describe('媒体库播放器 · 字幕样式设置（2.25.34）', () => {
  it('样式模块提供默认值、归一化、持久化与 CSS 生成', () => {
    expect(src).toContain("from '@/lib/subtitle-style'");
    expect(src).toContain('loadSubtitleStyle()');
    expect(src).toContain('saveSubtitleStyle(');
    expect(src).toContain('DEFAULT_SUBTITLE_STYLE');
  });

  it('设置项名称与文案固定，并挂在 setting.update', () => {
    expect(src).toContain("const LIBRARY_SUBTITLE_STYLE_SETTING = 'library-subtitle-style'");
    expect(src).toContain("html: '字幕样式'");
    expect(src).toContain('setting.remove(LIBRARY_SUBTITLE_STYLE_SETTING)');
    expect(src).toContain('buildSubtitleStyleMenu()');
  });

  it('二级菜单覆盖 6 项样式 + 恢复默认', () => {
    for (const label of [
      "html: '字体'",
      "html: '字号'",
      "html: '文字颜色'",
      "html: '描边样式'",
      "html: '描边颜色'",
      "html: '背景颜色'",
      "html: '背景透明度'",
      "html: '底部位置'",
      "html: '恢复默认'",
    ]) {
      expect(src).toContain(label);
    }
    // 二级面板叶子项点击走父项 onSelect，样式写入不可放在叶子 onClick 里
    expect(src).toContain("if (item.value === '__custom__')");
    expect(src).toContain('changeSubtitleStyle(');
  });

  it('样式即时生效：CSS 变量 + subtitle.style 内联样式 + 行背景样式表', () => {
    expect(src).toContain('buildSubtitleCssVars(style)');
    expect(src).toContain("art.cssVar(name, value)");
    expect(src).toContain('buildSubtitleInlineStyle(style)');
    expect(src).toContain('subtitle.style(inline)');
    expect(src).toContain('SUBTITLE_LINE_CSS');
    expect(src).toContain('ensureSubtitleStyleElement()');
  });

  it('换集/切字幕/烧录态切回保持样式；烧录位图时不提供样式项', () => {
    expect(src).toContain('applySubtitleStyle();');
    expect(src).toContain('const hasTextSubtitle = subtitles.some((s) => !s.bitmap)');
    expect(src).toContain('burnSubStreamRef.current === null && hasTextSubtitle');
  });

  it('滑块拖动/子菜单选择不重建面板（setting.update 会打断交互）', () => {
    expect(src).toContain('updateSubtitleStyleTooltip()');
    expect(src).toContain('subtitleStyleMenuSnapshotRef');
    // 所有 range onChange 走 rebuildUi=false
    expect(src).not.toMatch(/fontSizePx: v \}, true/);
  });
});
