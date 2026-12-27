import { describe, expect, it } from 'vitest';
import { decodeXmlEntities, parseNfoXml } from './library-nfo-read';

describe('decodeXmlEntities', () => {
  it('解码命名实体、十进制与十六进制字符引用', () => {
    expect(decodeXmlEntities('A &amp; B &lt;C&gt; &quot;D&quot; &apos;E&apos;')).toBe('A & B <C> "D" \'E\'');
    expect(decodeXmlEntities('&#20004;&#x4EAC;')).toBe('两京');
  });

  it('非法字符引用返回空串而不抛错', () => {
    expect(decodeXmlEntities('&#999999999;')).toBe('');
  });
});

describe('parseNfoXml', () => {
  it('解析电影 NFO 的标题/年份/简介/导演/国家/演员/类型', () => {
    const xml = `<movie>
  <title>盗梦空间</title>
  <year>2010</year>
  <plot>梦境中的窃贼 &amp; 建筑师</plot>
  <director>克里斯托弗·诺兰</director>
  <country>美国</country>
  <genre>科幻</genre>
  <genre>动作</genre>
  <actor><name>莱昂纳多</name></actor>
  <actor><name>约瑟夫</name></actor>
  <actor><name>莱昂纳多</name></actor>
</movie>`;
    const parsed = parseNfoXml(xml);
    expect(parsed).not.toBeNull();
    expect(parsed!.title).toBe('盗梦空间');
    expect(parsed!.year).toBe('2010');
    expect(parsed!.plot).toBe('梦境中的窃贼 & 建筑师');
    expect(parsed!.director).toBe('克里斯托弗·诺兰');
    expect(parsed!.country).toBe('美国');
    expect(parsed!.actors).toEqual(['莱昂纳多', '约瑟夫']);
    expect(parsed!.genres).toEqual(['科幻', '动作']);
  });

  it('解析剧集 NFO（tvshow.nfo / 单集 .nfo）', () => {
    const tv = `<tvshow>
  <title>两京十五日</title>
  <year>2026</year>
  <plot>明朝故事</plot>
  <actor><name>张三</name></actor>
</tvshow>`;
    const parsed = parseNfoXml(tv);
    expect(parsed?.title).toBe('两京十五日');
    expect(parsed?.actors).toEqual(['张三']);

    const ep = `<episodedetails>
  <title>第一集</title>
  <showtitle>两京十五日</showtitle>
  <season>1</season>
  <episode>1</episode>
</episodedetails>`;
    const e = parseNfoXml(ep);
    expect(e?.showTitle).toBe('两京十五日');
    expect(e?.title).toBe('第一集');
  });

  it('CDATA 与嵌套标签被清洗；空内容返回 null', () => {
    const xml = `<movie><plot><![CDATA[<b>粗体</b> 剧情]]></plot></movie>`;
    expect(parseNfoXml(xml)?.plot).toBe('粗体 剧情');
    expect(parseNfoXml('')).toBeNull();
    expect(parseNfoXml('<movie></movie>')).toBeNull();
  });

  it('容错：属性、大小写与空白不影响字段提取', () => {
    const xml = `<MOVIE><TITLE lang="zh"> 测试 影片 </TITLE><YEAR>2024</YEAR></MOVIE>`;
    const parsed = parseNfoXml(xml);
    expect(parsed?.title).toBe('测试 影片');
    expect(parsed?.year).toBe('2024');
  });
});
