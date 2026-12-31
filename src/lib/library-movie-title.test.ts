import { describe, expect, it } from 'vitest';
import {
  isCollectionDirName,
  parseMovieFileName,
  resolveMovieFolder,
  stripLeadingIndex,
  yearFromFileName,
} from './library-movie-title';

describe('stripLeadingIndex', () => {
  it('去掉各类序号前缀', () => {
    expect(stripLeadingIndex('01.钢铁侠.Iron Man.2008')).toBe('钢铁侠.Iron Man.2008');
    expect(stripLeadingIndex('22.1.终局之战花絮')).toBe('终局之战花絮');
    expect(stripLeadingIndex('S01E09：黑寡妇')).toBe('黑寡妇');
    expect(stripLeadingIndex('S01E012：掠夺者')).toBe('掠夺者');
  });

  it('不误伤纯数字片名', () => {
    expect(stripLeadingIndex('1917')).toBe('1917');
    expect(stripLeadingIndex('2012')).toBe('2012');
    expect(stripLeadingIndex('1917.2019.1080p')).toBe('1917.2019.1080p');
  });
});

describe('parseMovieFileName', () => {
  it('合集目录里的中文片名 + 年份（序号 / 英文名 / 压制组都被去掉）', () => {
    expect(parseMovieFileName('22.复仇者联盟：终局之战.Avengers：Endgame.2019.酷漫译制.mp4')).toEqual({
      title: '复仇者联盟：终局之战',
      year: '2019',
    });
    expect(parseMovieFileName('01.钢铁侠.Iron Man.2008.mp4')).toEqual({ title: '钢铁侠', year: '2008' });
  });

  it('夹在文件名中间的中文片名（「美国队长：奥创纪元Avengers…」不拆）', () => {
    expect(parseMovieFileName('11.复仇者联盟：奥创纪元Avengers：Age of Ultron.2015.mp4').title).toBe(
      '复仇者联盟：奥创纪元Avengers：Age of Ultron'
    );
  });

  it('连续续集数字保留（钢铁侠2 / 死侍3 / 银河护卫队3）', () => {
    expect(parseMovieFileName('03.钢铁侠2.Iron Man 2.2010.mp4').title).toBe('钢铁侠2');
    expect(parseMovieFileName('34.死侍3.4K.中英双字.mp4').title).toBe('死侍3');
    expect(parseMovieFileName('32.银河护卫队3.HD1080P中字.mp4').title).toBe('银河护卫队3');
  });

  it('无年份时只去序号与清晰度标记', () => {
    expect(parseMovieFileName('25.尚气.mp4')).toEqual({ title: '尚气', year: undefined });
    expect(parseMovieFileName('35.美国队长4：新世界秩序.4K.中文字幕.mp4')).toEqual({
      title: '美国队长4：新世界秩序',
      year: undefined,
    });
  });

  it('英文片名：冠词开头的整句保留；字幕组标记被清掉', () => {
    expect(parseMovieFileName('The.Housemaid.2025.1080p.远鉴字幕组.mp4')).toEqual({
      title: 'The Housemaid',
      year: '2025',
    });
    expect(parseMovieFileName('The.Avengers.2012.1080p.mp4').title).toBe('The Avengers');
    expect(parseMovieFileName('雷霆特工队.Thunderbolts.2025.1080p中英字幕.mp4')).toEqual({
      title: '雷霆特工队',
      year: '2025',
    });
  });

  it('内部间隔号不拆（佩吉·卡特 / 旺达·马克西莫夫）', () => {
    expect(parseMovieFileName('S01E10：佩吉·卡特.mp4').title).toBe('佩吉·卡特');
    expect(parseMovieFileName('S01E01：旺达·马克西莫夫.mp4').title).toBe('旺达·马克西莫夫');
  });

  it('中文紧贴分辨率标记也能截断（暗夜狼人2160p）', () => {
    expect(parseMovieFileName('暗夜狼人2160p.Werewolf by Night.中英双语.mp4').title).toBe('暗夜狼人');
  });

  it('书名号片名去掉外层书名号（带「合集」保留说明）', () => {
    expect(parseMovieFileName('《集结：洛基幕后制作》花絮特辑.mp4').title).toBe('集结：洛基幕后制作');
    expect(parseMovieFileName('《无限传奇》23部MCU电影1小时删减合集.mp4').title).toBe(
      '无限传奇 23部MCU电影1小时删减合集'
    );
  });

  it('纯中文片名目录里的「揭秘日.2026（4K+1080P）中字」', () => {
    expect(parseMovieFileName('揭秘日.2026（4K+1080P）中字.mp4')).toEqual({ title: '揭秘日', year: '2026' });
  });

  it('兜底：无法解析时回退原文件名（去扩展名）', () => {
    expect(parseMovieFileName('D.D.2026.2160p.4K.SDR（官中）星晴.mp4').title).toBe('D.D');
  });

  it('从 tv 挪进 movies 的单集式文件名：去掉末尾 SxxExx，不残留悬空左括号', () => {
    expect(parseMovieFileName('八仙！ (2026) - S01E01.mp4')).toEqual({ title: '八仙！', year: '2026' });
    expect(parseMovieFileName('八仙！ (2026) - S01E02 (1).mp4').title).toBe('八仙！');
    expect(parseMovieFileName('基地 第三季 (2026) - S03E01.mp4').title).toBe('基地 第三季');
  });
});

describe('yearFromFileName', () => {
  it('取最后一个合理年份', () => {
    expect(yearFromFileName('The.Housemaid.2025.1080p.mp4')).toBe('2025');
    expect(yearFromFileName('无年份.mp4')).toBeUndefined();
    expect(yearFromFileName('片名.1080p.mp4')).toBeUndefined();
  });
});

describe('resolveMovieFolder / isCollectionDirName', () => {
  it('顶层单片目录不算合集；合集/纪录片/多层目录算合集', () => {
    expect(resolveMovieFolder('')).toEqual({ folder: '', collection: false });
    expect(resolveMovieFolder('盗梦空间 (2010)')).toEqual({ folder: '盗梦空间 (2010)', collection: false });
    expect(resolveMovieFolder('漫威宇宙电影系列合集')).toEqual({
      folder: '漫威宇宙电影系列合集',
      collection: true,
    });
    expect(resolveMovieFolder('漫威宇宙电影系列合集/第3阶段 无限传奇')).toEqual({
      folder: '漫威宇宙电影系列合集/第3阶段 无限传奇',
      collection: true,
    });
    expect(isCollectionDirName('漫威纪录片')).toBe(true);
    expect(isCollectionDirName('盗梦空间 (2010)')).toBe(false);
  });
});
