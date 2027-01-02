import { describe, expect, it } from 'vitest';
import {
  applyDoubanLinkToItem,
  doubanCoverProxyUrl,
  doubanQueryVariants,
  isAllowedDoubanCoverUrl,
  parseDoubanSuggest,
  parseDoubanSubject,
  pickBestDoubanCandidate,
  rankDoubanCandidates,
  sanitizeDoubanCoverUrl,
  scoreDoubanCandidate,
  toLibraryDoubanInfo,
  type LibraryDoubanLink,
} from './library-douban';
import type { LibraryBrowseItem } from './library-types';

const suggestRaw = [
  {
    title: '绝命毒师 第一季',
    img: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p2886443948.jpg',
    sub_title: 'Breaking Bad',
    year: '2008',
    url: 'https://movie.douban.com/subject/2373195/?suggest=x',
    id: '2373195',
    type: 'movie',
  },
  {
    title: '绝命毒师  第五季',
    img: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p1579021082.jpg',
    sub_title: 'Breaking Bad ',
    year: '2012',
    id: '6952149',
    type: 'movie',
  },
  {
    title: '绝命毒师 第二季',
    img: 'https://img9.doubanio.com/view/photo/s_ratio_poster/public/p2872295944.jpg',
    sub_title: 'Breaking Bad',
    year: '2009',
    id: '3586996',
    type: 'movie',
  },
  { title: '周杰伦', img: 'https://img9.doubanio.com/view/celebrity/m/public/p18606.jpg', id: '1048000', type: 'celebrity' },
  { title: '坏数据', img: 'https://evil.example.com/x.jpg', id: 'not-numeric' },
];

const rexxarTvRaw = {
  id: '2373195',
  title: '绝命毒师 第一季',
  original_title: 'Breaking Bad Season 1',
  year: '2008',
  type: 'tv',
  subtitle: '',
  pic: {
    large: 'https://img3.doubanio.com/view/photo/m_ratio_poster/public/p2886443948.jpg',
    normal: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p2886443948.jpg',
  },
  rating: { count: 399587, max: 10, value: 9.2 },
  genres: ['剧情', '犯罪'],
  directors: [{ name: '亚当·伯恩斯坦' }, { name: '文斯·吉利根' }],
  actors: [{ name: '布莱恩·克兰斯顿' }, { name: '亚伦·保尔' }],
  countries: ['美国'],
  intro: '新墨西哥州的高中化学老师…',
};

describe('豆瓣候选打分与挑选', () => {
  const cand = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
    id,
    title,
    ...extra,
  });

  it('完全同名得分最高；剧集追加季后缀（第一季 / Season 1）算同一部作品', () => {
    const exact = scoreDoubanCandidate(cand('1', '让子弹飞'), { title: '让子弹飞' });
    const season = scoreDoubanCandidate(cand('2', '绝命毒师 第一季'), { title: '绝命毒师' });
    const seasonEn = scoreDoubanCandidate(
      cand('3', 'Breaking Bad Season 1', { originalTitle: 'Breaking Bad Season 1' }),
      { title: 'Breaking Bad' }
    );
    expect(exact).toBeGreaterThan(season);
    expect(season).toBeGreaterThan(0);
    expect(seasonEn).toBeGreaterThan(0);
  });

  it('续集编号不算同名命中（钢铁侠 vs 钢铁侠3 / 钢铁侠4）', () => {
    expect(scoreDoubanCandidate(cand('1', '钢铁侠3'), { title: '钢铁侠' })).toBe(-1);
    expect(scoreDoubanCandidate(cand('2', '钢铁侠4：新世界'), { title: '钢铁侠' })).toBe(-1);
    // 年份写在片名里的不算续集编号
    expect(scoreDoubanCandidate(cand('3', '黑寡妇2021'), { title: '黑寡妇' })).toBeGreaterThan(0);
  });

  it('年份一致加分、类型一致加分、类型不符大幅降权', () => {
    const base = { title: '绝命毒师', kind: 'tv' as const };
    const rightYear = scoreDoubanCandidate(cand('1', '绝命毒师', { year: '2008' }), { ...base, year: '2008' });
    const wrongYear = scoreDoubanCandidate(cand('1', '绝命毒师', { year: '2019' }), { ...base, year: '2008' });
    expect(rightYear).toBeGreaterThan(wrongYear);
    const tv = scoreDoubanCandidate(cand('1', '绝命毒师', { kind: 'tv' }), base);
    const movie = scoreDoubanCandidate(cand('1', '绝命毒师', { kind: 'movie' }), base);
    expect(tv).toBeGreaterThan(movie);
    // 同名电影不会被当成剧集选走
    expect(movie).toBeLessThan(tv - 10);
  });

  it('从候选里挑出最匹配的一条：剧名不带年份时取排序靠前的季（第一季）', () => {
    const items = parseDoubanSuggest(suggestRaw);
    expect(items.map((i) => i.id)).toEqual(['2373195', '6952149', '3586996']);
    expect(items[0].cover).toContain('doubanio.com');
    expect(items[0].originalTitle).toBe('Breaking Bad');

    const best = pickBestDoubanCandidate(items, { title: '绝命毒师', kind: 'tv' });
    expect(best?.id).toBe('2373195');

    // 带年份 2012 时命中第五季
    const withYear = pickBestDoubanCandidate(items, { title: '绝命毒师', year: '2012', kind: 'tv' });
    expect(withYear?.id).toBe('6952149');

    // 排序：同分保持原顺序
    const ranked = rankDoubanCandidates(items, { title: '绝命毒师', kind: 'tv' });
    expect(ranked[0].id).toBe('2373195');
    // 无关查询返回空
    expect(pickBestDoubanCandidate(items, { title: '完全无关的片子' })).toBeNull();
  });

  it('查询名比候选长（带副标题）也算相关', () => {
    const s = scoreDoubanCandidate(cand('1', '美国队长4'), { title: '美国队长4：新世界秩序' });
    expect(s).toBeGreaterThan(0);
  });
});

describe('doubanQueryVariants', () => {
  it('去掉年份、合集季数尾巴、取中文段', () => {
    expect(doubanQueryVariants('老友记.Friends')).toContain('老友记');
    expect(doubanQueryVariants('小谢尔顿 S1-S7 七季合集')).toContain('小谢尔顿');
    expect(doubanQueryVariants('绝命毒师全5季')).toContain('绝命毒师');
    expect(doubanQueryVariants('基地第三季')).toContain('基地');
    expect(doubanQueryVariants('两京十五日 (2026)')).toContain('两京十五日');
    expect(doubanQueryVariants('  ')).toEqual([]);
  });
});

describe('parseDoubanSuggest', () => {
  it('过滤非影视条目、非法 id 与非法封面地址', () => {
    const items = parseDoubanSuggest(suggestRaw);
    expect(items.some((i) => i.id === '1048000')).toBe(false);
    expect(items.some((i) => i.title === '坏数据')).toBe(false);
    for (const it of items) {
      expect(it.cover === undefined || /^https:\/\/[a-z0-9.-]+\.doubanio\.com\//.test(it.cover)).toBe(true);
      expect(it.url).toBe(`https://movie.douban.com/subject/${it.id}/`);
    }
    expect(parseDoubanSuggest(null)).toEqual([]);
    expect(parseDoubanSuggest({})).toEqual([]);
  });
});

describe('parseDoubanSubject', () => {
  it('解析 rexxar 详情：标题/原名/年份/封面/评分/类型/导演/演员/地区/简介', () => {
    const link = parseDoubanSubject(rexxarTvRaw, '2373195')!;
    expect(link.subjectId).toBe('2373195');
    expect(link.title).toBe('绝命毒师 第一季');
    expect(link.originalTitle).toBe('Breaking Bad Season 1');
    expect(link.year).toBe('2008');
    expect(link.cover).toBe('https://img3.doubanio.com/view/photo/m_ratio_poster/public/p2886443948.jpg');
    expect(link.rating).toBe('9.2');
    expect(link.kind).toBe('tv');
    expect(link.genres).toEqual(['剧情', '犯罪']);
    expect(link.director).toBe('亚当·伯恩斯坦 / 文斯·吉利根');
    expect(link.actors).toEqual(['布莱恩·克兰斯顿', '亚伦·保尔']);
    expect(link.area).toBe('美国');
    expect(link.desc).toContain('新墨西哥州');
    expect(link.url).toBe('https://movie.douban.com/subject/2373195/');
  });

  it('评分缺失时不给 rating；无效输入返回 null', () => {
    const link = parseDoubanSubject({ id: 1292052, title: '肖申克的救赎', type: 'movie', rating: { value: 0 } })!;
    expect(link.rating).toBeUndefined();
    expect(link.kind).toBe('movie');
    expect(parseDoubanSubject(null)).toBeNull();
    expect(parseDoubanSubject({ id: 'abc', title: 'x' })).toBeNull();
    expect(parseDoubanSubject({ id: '123', title: '' })).toBeNull();
  });
});

describe('封面代理与应用关联', () => {
  it('封面只允许豆瓣图床域名并走本站代理地址', () => {
    expect(isAllowedDoubanCoverUrl('https://img3.doubanio.com/view/photo/a.jpg')).toBe(true);
    expect(isAllowedDoubanCoverUrl('https://evil.com/a.jpg')).toBe(false);
    expect(isAllowedDoubanCoverUrl('https://doubanio.com.evil.com/a.jpg')).toBe(false);
    expect(isAllowedDoubanCoverUrl('file:///etc/passwd')).toBe(false);
    expect(sanitizeDoubanCoverUrl('http://img1.doubanio.com/a.jpg')).toBe('https://img1.doubanio.com/a.jpg');
    expect(doubanCoverProxyUrl('https://img3.doubanio.com/view/photo/a.jpg')).toBe(
      `/api/library/douban/cover?url=${encodeURIComponent('https://img3.doubanio.com/view/photo/a.jpg')}`
    );
    expect(doubanCoverProxyUrl('https://evil.com/a.jpg')).toBeUndefined();
  });

  it('关联套用到条目：封面/简介/演员/导演/类型/地区/年份以豆瓣为准，标题保持媒体库自身片名', () => {
    const base: LibraryBrowseItem = {
      id: 'tv:绝命毒师 (2008)',
      kind: 'tv',
      title: '绝命毒师',
      year: '2008',
      desc: '本地简介',
      actors: ['本地演员'],
      director: '本地导演',
      genres: ['本地类型'],
      area: '本地地区',
      posterUrl: '/api/library/poster?path=tv%2F%E7%BB%9D%E5%91%BD%E6%AF%92%E5%B8%88%2Fposter.jpg',
      size: 0,
      episodes: [],
    };
    const link: LibraryDoubanLink = {
      subjectId: '2373195',
      title: '绝命毒师 第一季',
      originalTitle: 'Breaking Bad Season 1',
      year: '2008',
      cover: 'https://img3.doubanio.com/view/photo/m_ratio_poster/public/p2886443948.jpg',
      rating: '9.2',
      kind: 'tv',
      url: 'https://movie.douban.com/subject/2373195/',
      desc: '豆瓣简介',
      genres: ['剧情', '犯罪'],
      director: '文斯·吉利根',
      actors: ['布莱恩·克兰斯顿'],
      area: '美国',
      manual: false,
      linkedAt: 1,
    };
    const applied = applyDoubanLinkToItem(base, link);
    expect(applied.title).toBe('绝命毒师');
    expect(applied.id).toBe(base.id);
    expect(applied.posterUrl).toContain('/api/library/douban/cover?url=');
    expect(decodeURIComponent(applied.posterUrl!)).toContain('m_ratio_poster/public/p2886443948.jpg');
    expect(applied.desc).toBe('豆瓣简介');
    expect(applied.actors).toEqual(['布莱恩·克兰斯顿']);
    expect(applied.director).toBe('文斯·吉利根');
    expect(applied.genres).toEqual(['剧情', '犯罪']);
    expect(applied.area).toBe('美国');
    expect(applied.douban).toEqual(toLibraryDoubanInfo(link));
    expect(applied.douban?.manual).toBe(false);

    // 关联缺封面时保留本地封面；未关联条目原样返回
    const noCover = applyDoubanLinkToItem(base, { ...link, cover: undefined, desc: undefined });
    expect(noCover.posterUrl).toBe(base.posterUrl);
    expect(noCover.desc).toBe('本地简介');
    expect(applyDoubanLinkToItem(base, undefined)).toBe(base);
  });
});
