import { describe, expect, it } from 'vitest';
import { buildEpisodeNfo, buildMovieNfo, buildTvShowNfo, cleanDescription, escapeXml } from './library-nfo';

describe('escapeXml', () => {
  it('转义五个 XML 特殊字符', () => {
    expect(escapeXml(`<a & "b">'c'`)).toBe('&lt;a &amp; &quot;b&quot;&gt;&apos;c&apos;');
  });
});

describe('cleanDescription', () => {
  it('去 HTML 标签并保留段落换行', () => {
    expect(cleanDescription('<p>第一段<br/>第二段</p><p>第三段 &amp; 结束</p>')).toBe('第一段\n第二段\n第三段 & 结束');
  });

  it('空白描述返回 undefined', () => {
    expect(cleanDescription('   ')).toBeUndefined();
    expect(cleanDescription(undefined)).toBeUndefined();
  });
});

describe('buildMovieNfo', () => {
  it('包含标题/年份/简介/导演/演员/类型并转义', () => {
    const xml = buildMovieNfo({
      title: '流浪地球 <2>',
      year: '2023',
      meta: {
        desc: '<p>太阳即将毁灭</p>',
        typeName: '科幻片, 冒险',
        director: '郭帆',
        actor: '吴京, 刘德华',
        area: '中国大陆',
        remarks: 'HD',
      },
    });
    expect(xml).toContain('<?xml version="1.0" encoding="utf-8" standalone="yes"?>');
    expect(xml).toContain('<movie>');
    expect(xml).toContain('<title>流浪地球 &lt;2&gt;</title>');
    expect(xml).toContain('<year>2023</year>');
    expect(xml).toContain('<plot>太阳即将毁灭</plot>');
    expect(xml).toContain('<director>郭帆</director>');
    expect(xml).toContain('<actor>\n    <name>吴京</name>\n  </actor>');
    expect(xml).toContain('<actor>\n    <name>刘德华</name>\n  </actor>');
    expect(xml).toContain('<genre>科幻片</genre>');
    expect(xml).toContain('<country>中国大陆</country>');
  });

  it('缺失字段不输出空标签，非法年份不写 year', () => {
    const xml = buildMovieNfo({ title: '无名', year: '老电影', meta: {} });
    expect(xml).not.toContain('<plot>');
    expect(xml).not.toContain('<year>');
    expect(xml).not.toContain('<actor>');
    expect(xml).not.toContain('<tagline>');
  });
});

describe('buildTvShowNfo', () => {
  it('剧集级 NFO 使用剧名与目录展示名', () => {
    const xml = buildTvShowNfo({
      showName: '三体 (2023)',
      year: '2023',
      meta: { desc: '科幻剧', typeName: '国产剧', actor: '张鲁一' },
    });
    expect(xml).toContain('<tvshow>');
    expect(xml).toContain('<title>三体 (2023)</title>');
    expect(xml).toContain('<year>2023</year>');
    expect(xml).toContain('<genre>国产剧</genre>');
  });
});

describe('buildEpisodeNfo', () => {
  it('剧集单集 NFO 写季/集号与集标题', () => {
    const xml = buildEpisodeNfo({
      naming: { kind: 'tv', title: '三体', year: '2023', season: 1, episode: 3 },
      meta: { desc: '这一集的简介' },
      episode: 3,
    });
    expect(xml).toContain('<episodedetails>');
    expect(xml).toContain('<title>第3集</title>');
    expect(xml).toContain('<showtitle>三体</showtitle>');
    expect(xml).toContain('<season>1</season>');
    expect(xml).toContain('<episode>3</episode>');
  });

  it('综艺单集 NFO 带综艺 genre', () => {
    const xml = buildEpisodeNfo({
      naming: { kind: 'variety', title: '节目', year: '2024', season: 2, episode: 8, episodeTitle: '半决赛' },
      meta: {},
      episode: 8,
    });
    expect(xml).toContain('<title>半决赛</title>');
    expect(xml).toContain('<genre>综艺</genre>');
    expect(xml).toContain('<season>2</season>');
    expect(xml).toContain('<episode>8</episode>');
  });
});
