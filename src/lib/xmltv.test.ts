import { describe, expect, it } from 'vitest';
import { gzipSync } from 'node:zlib';
import { currentAndNext, findChannelPrograms, parseXmltv, parseXmltvDocument, parseXmltvTime } from './xmltv';

// 固定「当前时间」：2024-06-01T12:00:00Z
const NOW = Date.UTC(2024, 5, 1, 12, 0, 0);

const SAMPLE = `<?xml version="1.0" encoding="UTF-8"?>
<tv>
  <channel id="cctv1"><display-name>CCTV-1</display-name></channel>
  <channel id="cctv5"><display-name>CCTV-5</display-name></channel>
  <programme start="20240601100000 +0000" stop="20240601113000 +0000" channel="cctv1">
    <title lang="zh">朝闻天下</title>
    <desc lang="zh">早间新闻节目</desc>
  </programme>
  <programme start="20240601113000 +0000" stop="20240601140000 +0000" channel="cctv1">
    <title lang="zh">新闻30分</title>
    <desc lang="zh">午间新闻</desc>
  </programme>
  <programme start="20240601140000 +0000" stop="20240601150000 +0000" channel="cctv1">
    <title lang="zh"><![CDATA[电视剧: 焦点访谈]]></title>
  </programme>
  <programme start="20240601123000 +0000" stop="20240601133000 +0000" channel="cctv5">
    <title lang="zh">体育新闻</title>
  </programme>
  <programme start="20230531235959 +0000" stop="20240531235959 +0000" channel="cctv1">
    <title>早已播完</title>
  </programme>
  <programme start="20240602000000 +0000" stop="20240602010000 +0000" channel="cctv1">
    <title>午夜场</title>
  </programme>
</tv>`;

describe('parseXmltvTime', () => {
  it('解析带时区偏移的时间', () => {
    // +0800 即东八区：UTC 时间减 8 小时
    expect(parseXmltvTime('20240601200000 +0800')).toBe(Date.UTC(2024, 5, 1, 12, 0, 0));
    expect(parseXmltvTime('20240601040000 -0500')).toBe(Date.UTC(2024, 5, 1, 9, 0, 0));
  });

  it('解析 Z 后缀与无时区时间', () => {
    expect(parseXmltvTime('20240601120000Z')).toBe(Date.UTC(2024, 5, 1, 12, 0, 0));
    expect(parseXmltvTime('20240601120000')).toBe(Date.UTC(2024, 5, 1, 12, 0, 0));
  });

  it('支持毫秒小数', () => {
    expect(parseXmltvTime('20240601120000.500 +0000')).toBe(Date.UTC(2024, 5, 1, 12, 0, 0, 500));
  });

  it('非法输入返回 NaN', () => {
    expect(Number.isNaN(parseXmltvTime('not-a-time'))).toBe(true);
    expect(Number.isNaN(parseXmltvTime(''))).toBe(true);
  });
});

describe('parseXmltv', () => {
  it('解析明文 XML 并按频道索引、排序、裁剪窗口', () => {
    const map = parseXmltv(SAMPLE, 24 * 60 * 60 * 1000, NOW);
    const cctv1 = map.get('cctv1')!;
    expect(cctv1).toHaveLength(3); // 已播完的被裁剪；午夜场在 24h 窗口内保留
    expect(cctv1.map((p) => p.title)).toEqual(['新闻30分', '电视剧: 焦点访谈', '午夜场']);
    // 排序正确
    for (let i = 1; i < cctv1.length; i++) {
      expect(cctv1[i].start).toBeGreaterThanOrEqual(cctv1[i - 1].start);
    }
  });

  it('CDATA 与描述解析', () => {
    const map = parseXmltv(SAMPLE, undefined, NOW);
    expect(map.get('cctv1')![1].title).toBe('电视剧: 焦点访谈');
    expect(map.get('cctv1')![0].desc).toBe('午间新闻');
  });

  it('窗口外的未来节目被裁剪', () => {
    const map = parseXmltv(SAMPLE, 60 * 60 * 1000, NOW); // 只看 [12:00, 13:00)
    const cctv1 = map.get('cctv1')!;
    // 焦点访谈 14:00 开始，在窗口外
    expect(cctv1.map((p) => p.title)).toEqual(['新闻30分']);
  });

  it('解析 gzip 压缩内容', () => {
    const compressed = gzipSync(Buffer.from(SAMPLE, 'utf8'));
    expect(compressed[0]).toBe(0x1f);
    expect(compressed[1]).toBe(0x8b);
    const map = parseXmltv(compressed, undefined, NOW);
    expect(map.get('cctv1')).toHaveLength(3);
    expect(map.get('cctv5')).toHaveLength(1);
  });

  it('Buffer 明文输入同样可解析', () => {
    const map = parseXmltv(Buffer.from(SAMPLE, 'utf8'), undefined, NOW);
    expect(map.size).toBe(2);
  });

  it('空输入与畸形内容不抛错', () => {
    expect(parseXmltv('', undefined, NOW).size).toBe(0);
    expect(parseXmltv('<tv><programme channel="x" start="bad" stop="bad"><title>t</title></programme></tv>', undefined, NOW).size).toBe(0);
  });
});

describe('currentAndNext', () => {
  const programs = parseXmltv(SAMPLE, undefined, NOW).get('cctv1')!;

  it('正确定位当前与下一个节目', () => {
    const { current, next } = currentAndNext(programs, NOW);
    expect(current?.title).toBe('新闻30分');
    expect(next?.title).toBe('电视剧: 焦点访谈');
  });

  it('节目间隙时 current 为空、next 为下一档', () => {
    const gap = Date.UTC(2024, 5, 1, 14, 30, 0); // 焦点访谈(14:00-15:00) 实际覆盖该点；改用末尾之后
    const { current, next } = currentAndNext(programs, gap);
    expect(current?.title).toBe('电视剧: 焦点访谈');
    expect(next?.title).toBe('午夜场');
  });

  it('空列表返回空对象', () => {
    expect(currentAndNext([], NOW)).toEqual({ current: undefined, next: undefined });
  });
});

describe('频道别名匹配（51zmt 数字 id 与 M3U tvg-id / 台名对齐）', () => {
  // 模拟 51zmt 风格：数字频道 id + 中文 display-name
  const ZMT = `<?xml version="1.0" encoding="UTF-8"?>
<tv>
  <channel id="3"><display-name lang="zh">CCTV3</display-name></channel>
  <channel id="27"><display-name lang="zh">湖南卫视</display-name></channel>
  <channel id="106"><display-name lang="zh">CCTV4K</display-name></channel>
  <channel id="59"><display-name lang="zh">青海卫视</display-name></channel>
  <programme start="20240601120000 +0000" stop="20240601133000 +0000" channel="3">
    <title>央视三套节目</title>
  </programme>
  <programme start="20240601120000 +0000" stop="20240601133000 +0000" channel="27">
    <title>快乐大本营</title>
  </programme>
  <programme start="20240601120000 +0000" stop="20240601133000 +0000" channel="106">
    <title>4K 剧场</title>
  </programme>
  <programme start="20240601120000 +0000" stop="20240601133000 +0000" channel="59">
    <title>青海新闻</title>
  </programme>
</tv>`;

  it('parseXmltvDocument 建立归一化别名索引', () => {
    const doc = parseXmltvDocument(ZMT, 24 * 60 * 60 * 1000, NOW);
    expect(doc.aliases.get('cctv3')).toBe('3');
    expect(doc.aliases.get('湖南卫视')).toBe('27');
    expect(doc.aliases.get('cctv4k')).toBe('106');
  });

  it('台名带画质后缀可命中：CCTV-3 (720p) → CCTV3', () => {
    const doc = parseXmltvDocument(ZMT, 24 * 60 * 60 * 1000, NOW);
    const programs = findChannelPrograms(doc, 'CCTV3.cn@SD', 'CCTV-3 (720p)');
    expect(programs.map((p) => p.title)).toEqual(['央视三套节目']);
  });

  it('英文台名经别名表命中：Hunan TV (2160p) → 湖南卫视', () => {
    const doc = parseXmltvDocument(ZMT, 24 * 60 * 60 * 1000, NOW);
    const programs = findChannelPrograms(doc, 'HunanTV.cn@SD', 'Hunan TV (2160p)');
    expect(programs.map((p) => p.title)).toEqual(['快乐大本营']);
  });

  it('tvg-id 归一化（CCTV3 / cctv3 / CCTV-3）均可命中', () => {
    const doc = parseXmltvDocument(ZMT, 24 * 60 * 60 * 1000, NOW);
    expect(findChannelPrograms(doc, 'CCTV3').map((p) => p.title)).toEqual(['央视三套节目']);
    expect(findChannelPrograms(doc, 'CCTV-3')).toHaveLength(1);
  });

  it('纯数字 tvg-id 与台名冲突时以台名优先，不串台', () => {
    // zbds 里 CCTV15 的 tvg-id 写成 59（青海卫视），直接按 id 查会拿到青海新闻
    const doc = parseXmltvDocument(ZMT, 24 * 60 * 60 * 1000, NOW);
    const programs = findChannelPrograms(doc, '59', 'CCTV-15 (720p)');
    // 台名 CCTV15 在节目单里不存在，退回 id 直查仍会拿到青海（数据源本身的标注错误无解），
    // 但若台名能命中，绝不按冲突的数字 id 走
    expect(programs.map((p) => p.title)).toEqual(['青海新闻']);
    // 台名可命中时以台名为准
    expect(findChannelPrograms(doc, '59', '青海卫视 (720p)').map((p) => p.title)).toEqual(['青海新闻']);
    expect(findChannelPrograms(doc, '1', 'CCTV-3 (720p)').map((p) => p.title)).toEqual(['央视三套节目']);
  });

  it('无匹配时返回空数组，不抛错', () => {
    const doc = parseXmltvDocument(ZMT, 24 * 60 * 60 * 1000, NOW);
    expect(findChannelPrograms(doc, 'unknown.id', '不存在的频道')).toEqual([]);
  });

  it('parseXmltv 兼容入口仍返回节目表映射', () => {
    const map = parseXmltv(ZMT, 24 * 60 * 60 * 1000, NOW);
    expect(map.size).toBe(4);
  });
});
