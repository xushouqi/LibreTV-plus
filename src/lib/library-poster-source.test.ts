import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** 上游请求替身：按 URL 匹配返回预置响应；未命中抛网络错误 */
const upstream = {
  handler: null as null | ((url: string) => Promise<Response>),
  imageInits: [] as Array<RequestInit | undefined>,
};

vi.mock('./fetch-utils', () => ({
  fetchUpstream: vi.fn(async (url: string) => {
    if (!upstream.handler) throw new Error('fetch mock 未配置');
    return upstream.handler(url);
  }),
  fetchWithSafeRedirects: vi.fn(async (url: string, init?: RequestInit) => {
    if (!upstream.handler) throw new Error('fetch mock 未配置');
    upstream.imageInits.push(init);
    return { res: await upstream.handler(url), finalUrl: url };
  }),
}));

const {
  downloadPosterImage,
  downloadPosterImageDetailed,
  pickBestSearchResult,
  pickDoubanSuggestCover,
  searchPosterCover,
} = await import('./library-poster-source');

import type { SearchResultItem, SourceConfig } from './types';

function item(partial: Partial<SearchResultItem> & Pick<SearchResultItem, 'name'>): SearchResultItem {
  return {
    sourceKey: 's1',
    sourceName: '源一',
    vodId: '1',
    ...partial,
  };
}

beforeEach(() => {
  upstream.handler = null;
  upstream.imageInits.length = 0;
});

/** 采集站搜索响应 */
function cmsResponse(list: Array<Record<string, unknown>>): Response {
  return Response.json({ list });
}

/** 封面图响应 */
function imageResponse(bytes: number, contentType = 'image/jpeg'): Response {
  return new Response(new Uint8Array(bytes).fill(7), {
    status: 200,
    headers: { 'content-type': contentType },
  });
}

describe('pickBestSearchResult', () => {
  it('归一化后完全相等优先，忽略标点与大小写', () => {
    const results = [
      item({ name: '黑寡妇（夺命黑寡妇）', pic: 'https://img/a.jpg' }),
      item({ name: '黑寡妇', pic: 'https://img/b.jpg' }),
      item({ name: '黑寡妇2021', pic: 'https://img/c.jpg' }),
    ];
    const best = pickBestSearchResult(results, { title: '黑寡妇', kind: 'movie' });
    expect(best?.pic).toBe('https://img/b.jpg');
  });

  it('续作编号不命中原片名，但年份后缀不当作续作', () => {
    // 「钢铁侠3」不匹配「钢铁侠」
    expect(
      pickBestSearchResult([item({ name: '钢铁侠3', pic: 'https://img/3.jpg' })], { title: '钢铁侠' })
    ).toBeNull();
    // 「美国队长4：新世界秩序」不匹配「美国队长」
    expect(
      pickBestSearchResult([item({ name: '美国队长4：新世界秩序', pic: 'https://img/4.jpg' })], {
        title: '美国队长',
      })
    ).toBeNull();
    // 采集站片名带年份（归一化后是四位数字）仍算命中
    const withYear = pickBestSearchResult([item({ name: '黑寡妇 2021', pic: 'https://img/y.jpg' })], {
      title: '黑寡妇',
    });
    expect(withYear?.pic).toBe('https://img/y.jpg');
  });

  it('库内片名带副标题时可匹配源站的短名；源站多续作编号时须年份一致', () => {
    // 库内「美国队长4：新世界秩序」→ 源站「美国队长4」
    const short = pickBestSearchResult(
      [item({ name: '美国队长4', pic: 'https://img/c4.jpg', year: '2025' })],
      { title: '美国队长4：新世界秩序', kind: 'movie' }
    );
    expect(short?.pic).toBe('https://img/c4.jpg');
    // 库内「无限传奇 23部合集」不应匹配到「无限传奇」（多出来的是续作编号/非副标题场景）
    expect(
      pickBestSearchResult([item({ name: '无限传奇', pic: 'https://img/x.jpg' })], {
        title: '无限传奇 23部MCU电影1小时删减合集',
      })
    ).toBeNull();
    // 源站带续作编号、年份一致才认：「复仇者联盟：终局之战」+2019 → 「复仇者联盟4：终局之战」
    const sequel = pickBestSearchResult(
      [item({ name: '复仇者联盟4：终局之战', pic: 'https://img/a4.jpg', year: '2019' })],
      { title: '复仇者联盟：终局之战', year: '2019', kind: 'movie' }
    );
    expect(sequel?.pic).toBe('https://img/a4.jpg');
    // 年份不一致时不认（无年份查询也不认）
    expect(
      pickBestSearchResult([item({ name: '复仇者联盟4：终局之战', pic: 'https://img/a4.jpg', year: '1999' })], {
        title: '复仇者联盟：终局之战',
        year: '2019',
      })
    ).toBeNull();
    expect(
      pickBestSearchResult([item({ name: '复仇者联盟4：终局之战', pic: 'https://img/a4.jpg', year: '2019' })], {
        title: '复仇者联盟：终局之战',
      })
    ).toBeNull();
  });

  it('前缀命中优先于包含命中，年份一致与类型相符加分', () => {
    const prefix = item({ name: '安娜（2024）', pic: 'https://img/p.jpg', year: '2024', typeName: '电影' });
    const contains = item({ name: '关于安娜', pic: 'https://img/c.jpg', year: '2024', typeName: '电影' });
    expect(pickBestSearchResult([contains, prefix], { title: '安娜', kind: 'movie', year: '2024' })?.pic).toBe(
      'https://img/p.jpg'
    );
    // 年份一致让完全相等条目挤掉同名但不同年的条目
    const old = item({ name: '安娜', pic: 'https://img/old.jpg', year: '1999' });
    const exact = item({ name: '安娜', pic: 'https://img/new.jpg', year: '2024' });
    expect(pickBestSearchResult([old, exact], { title: '安娜', year: '2024' })?.pic).toBe('https://img/new.jpg');
  });

  it('过滤无封面、非 http(s) 封面与成人分类', () => {
    const results = [
      item({ name: '安娜', pic: '' }),
      item({ name: '安娜', pic: 'ftp://img/a.jpg' }),
      item({ name: '安娜', pic: 'https://img/adult.jpg', typeName: '伦理片' }),
      item({ name: '安娜', pic: 'https://img/ok.jpg', typeName: '剧情片' }),
    ];
    expect(pickBestSearchResult(results, { title: '安娜' })?.pic).toBe('https://img/ok.jpg');
  });

  it('空片名或无匹配返回 null', () => {
    expect(pickBestSearchResult([item({ name: '安娜', pic: 'https://img/a.jpg' })], { title: '' })).toBeNull();
    expect(pickBestSearchResult([item({ name: '别的片', pic: 'https://img/a.jpg' })], { title: '安娜' })).toBeNull();
    expect(pickBestSearchResult([], { title: '安娜' })).toBeNull();
  });
});

describe('pickDoubanSuggestCover', () => {
  it('中英文名都参与匹配，按类型加分', () => {
    const raw = [
      { title: '家佣', sub_title: 'The Housemaid', year: '2025', img: 'https://img/hm.jpg', type: 'movie' },
      { title: '无关条目', sub_title: '', year: '2025', img: 'https://img/x.jpg', type: 'movie' },
    ];
    expect(pickDoubanSuggestCover(raw, { title: 'The Housemaid', kind: 'movie', year: '2025' })).toBe(
      'https://img/hm.jpg'
    );
  });

  it('非数组 / 无有效图片 / 不匹配 → null', () => {
    expect(pickDoubanSuggestCover(null, { title: '安娜' })).toBeNull();
    expect(pickDoubanSuggestCover({}, { title: '安娜' })).toBeNull();
    expect(pickDoubanSuggestCover([{ title: '安娜', img: '' }], { title: '安娜' })).toBeNull();
    expect(pickDoubanSuggestCover([{ title: '别的片', img: 'https://img/a.jpg' }], { title: '安娜' })).toBeNull();
  });
});

describe('searchPosterCover', () => {
  const source = (key: string, extra: Partial<SourceConfig> = {}): SourceConfig => ({
    key,
    name: key,
    url: `https://${key}.test/api.php/provide/vod`,
    ...extra,
  });

  it('按源顺序找到封面即返回，不继续请求后面的源', async () => {
    const calls: string[] = [];
    upstream.handler = async (url) => {
      calls.push(url);
      if (url.includes('s1.test')) return cmsResponse([]); // 搜不到 → 换下一个源
      return cmsResponse([{ vod_id: '1', vod_name: '安娜', vod_pic: 'https://img/an.jpg', vod_year: '2024' }]);
    };
    const res = await searchPosterCover({ title: '安娜', year: '2024' }, [source('s1'), source('s2'), source('s3')]);
    expect(res.coverUrl).toBe('https://img/an.jpg');
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('s1.test/api.php/provide/vod?ac=videolist&wd=');
    expect(calls[1]).toContain('s2.test');
  });

  it('源请求失败/非 2xx 记入 failedSourceKeys，并继续尝试下一个源', async () => {
    upstream.handler = async (url) => {
      if (url.includes('s1.test')) throw new Error('connect timeout');
      if (url.includes('s2.test')) return new Response('error', { status: 502 });
      return cmsResponse([{ vod_id: '1', vod_name: '安娜', vod_pic: 'https://img/an.jpg' }]);
    };
    const res = await searchPosterCover({ title: '安娜' }, [source('s1'), source('s2'), source('s3')]);
    expect(res.coverUrl).toBe('https://img/an.jpg');
    expect(res.failedSourceKeys).toEqual(['s1', 's2']);
  });

  it('跳过熔断源与成人源；全部失败时兜底豆瓣 suggest', async () => {
    const calls: string[] = [];
    upstream.handler = async (url) => {
      calls.push(url);
      if (url.includes('douban')) {
        return Response.json([{ title: '安娜', img: 'https://img/db.jpg', year: '2024', type: 'movie' }]);
      }
      throw new Error('boom');
    };
    const res = await searchPosterCover(
      { title: '安娜', year: '2024' },
      [source('s1'), source('s2'), source('adult', { isAdult: true })],
      { skipSourceKeys: new Set(['s1']) }
    );
    expect(res.coverUrl).toBe('https://img/db.jpg');
    expect(res.failedSourceKeys).toEqual(['s2']);
    expect(calls.some((c) => c.includes('s1.test'))).toBe(false);
    expect(calls.some((c) => c.includes('adult.test'))).toBe(false);
    expect(calls.at(-1)).toContain('movie.douban.com/j/subject_suggest?q=');
  });

  it('空片名不发任何请求', async () => {
    upstream.handler = async () => {
      throw new Error('不应发起请求');
    };
    const res = await searchPosterCover({ title: '   ' }, [source('s1')]);
    expect(res).toEqual({ coverUrl: null, failedSourceKeys: [] });
  });

  it('主片名搜不到时按备选片名继续检索，并返回实际命中的 matchedTitle', async () => {
    const calls: string[] = [];
    upstream.handler = async (url) => {
      calls.push(url);
      const wd = decodeURIComponent(new URL(url).searchParams.get('wd') || '');
      if (wd === '老友记.Friends') return cmsResponse([]);
      if (wd === '老友记') {
        return cmsResponse([{ vod_id: '1', vod_name: '老友记', vod_pic: 'https://img/friends.jpg' }]);
      }
      return cmsResponse([]);
    };
    const res = await searchPosterCover(
      { title: '老友记.Friends', kind: 'tv' },
      [source('s1')],
      { fallbackTitles: ['老友记.Friends', '老友记'] }
    );
    expect(res.coverUrl).toBe('https://img/friends.jpg');
    expect(res.matchedTitle).toBe('老友记');
    expect(calls.some((c) => c.includes(encodeURIComponent('老友记.Friends')))).toBe(true);
    expect(calls.some((c) => c.includes(encodeURIComponent('老友记')))).toBe(true);
  });

  it('点播源全部搜不到时，豆瓣兜底同样按备选片名顺序尝试', async () => {
    const calls: string[] = [];
    upstream.handler = async (url) => {
      calls.push(url);
      if (url.includes('s1.test')) return cmsResponse([]);
      const q = decodeURIComponent(new URL(url).searchParams.get('q') || '');
      if (q === '老友记') {
        return Response.json([{ title: '老友记', img: 'https://img/douban-friends.jpg', type: 'tv' }]);
      }
      return Response.json([]);
    };
    const res = await searchPosterCover(
      { title: '老友记.Friends', kind: 'tv' },
      [source('s1')],
      { fallbackTitles: ['老友记.Friends', '老友记'] }
    );
    expect(res.coverUrl).toBe('https://img/douban-friends.jpg');
    expect(res.matchedTitle).toBe('老友记');
    const doubanQ = calls
      .filter((c) => c.includes('subject_suggest'))
      .map((c) => decodeURIComponent(new URL(c).searchParams.get('q') || ''));
    expect(doubanQ).toEqual(['老友记.Friends', '老友记']);
  });
});

describe('posterQueryVariants', () => {
  it('中文.英文 目录名取中文段；前导年份与合集/季数尾巴被清掉', async () => {
    const { posterQueryVariants } = await import('./library-poster-source');
    expect(posterQueryVariants('老友记.Friends')).toContain('老友记');
    expect(posterQueryVariants('小谢尔顿 S1-S7 七季合集')).toContain('小谢尔顿');
    expect(posterQueryVariants('基地第三季')).toContain('基地');
    const eva = posterQueryVariants('1995.EVA 新世纪福音战士.全26集+电影');
    expect(eva).toContain('新世纪福音战士');
    // 原本的片名始终排在第一（优先按原名检索）
    expect(posterQueryVariants('老友记.Friends')[0]).toBe('老友记.Friends');
    expect(posterQueryVariants('   ')).toEqual([]);
  });
});

describe('downloadPosterImage', () => {
  let dir = '';

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-poster-dl-'));
  });

  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it('按 Content-Type 写 poster.jpg / poster.png，无临时文件残留', async () => {
    upstream.handler = async () => imageResponse(4096, 'image/jpeg');
    const jpg = await downloadPosterImage('https://img.test/a.jpg', dir);
    expect(jpg?.fileName).toBe('poster.jpg');
    expect((await fsp.readdir(dir)).sort()).toEqual(['poster.jpg']);

    upstream.handler = async () => imageResponse(4096, 'image/png');
    const png = await downloadPosterImage('https://img.test/a.png', dir);
    expect(png?.fileName).toBe('poster.png');
    expect((await fsp.readdir(dir)).sort()).toEqual(['poster.jpg', 'poster.png']);
  });

  it('指定文件名时写到 <stem>-poster.jpg，并按扩展名保留 png', async () => {
    upstream.handler = async () => imageResponse(4096, 'image/jpeg');
    const res = await downloadPosterImage('https://img.test/a.jpg', dir, { fileName: '01.钢铁侠-poster.jpg' });
    expect(res?.fileName).toBe('01.钢铁侠-poster.jpg');
    expect(await fsp.readdir(dir)).toEqual(['01.钢铁侠-poster.jpg']);

    upstream.handler = async () => imageResponse(4096, 'image/png');
    const png = await downloadPosterImage('https://img.test/a.png', dir, { fileName: '片名-poster.png' });
    expect(png?.fileName).toBe('片名-poster.png');
  });

  it('下载请求带浏览器 UA；豆瓣图床必须带 Referer（无 Referer 会回 418），其它图床不带', async () => {
    upstream.handler = async () => imageResponse(4096, 'image/jpeg');
    await downloadPosterImage('https://img3.doubanio.com/view/photo/s_ratio_poster/public/p2196695849.jpg', dir);
    const doubanHeaders = upstream.imageInits[0]?.headers as Record<string, string>;
    expect(doubanHeaders.Referer).toBe('https://movie.douban.com/');
    expect(doubanHeaders['User-Agent']).toContain('Mozilla/5.0');

    await downloadPosterImage('https://hongniuzyimage.com/upload/vod/a.jpg', dir);
    const otherHeaders = upstream.imageInits[1]?.headers as Record<string, string>;
    expect(otherHeaders.Referer).toBeUndefined();
    expect(otherHeaders['User-Agent']).toContain('Mozilla/5.0');
  });

  it('过小/过大/非图片/非 2xx 一律返回 null 且不落盘', async () => {
    upstream.handler = async () => imageResponse(100, 'image/jpeg'); // 太小
    expect(await downloadPosterImage('https://img.test/a.jpg', dir)).toBeNull();

    upstream.handler = async () => imageResponse(2048, 'text/html'); // 非图片
    expect(await downloadPosterImage('https://img.test/a.jpg', dir)).toBeNull();

    upstream.handler = async () => new Response('not found', { status: 404, headers: { 'content-type': 'image/jpeg' } });
    expect(await downloadPosterImage('https://img.test/a.jpg', dir)).toBeNull();

    upstream.handler = async () => {
      throw new Error('network');
    };
    expect(await downloadPosterImage('https://img.test/a.jpg', dir)).toBeNull();

    expect(await downloadPosterImage('not-a-url', dir)).toBeNull();
    expect(await fsp.readdir(dir)).toEqual([]);
  });
});

describe('downloadPosterImageDetailed（失败原因可区分）', () => {
  let dir = '';

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-poster-detail-'));
  });

  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it('成功时只返回文件名、无 error', async () => {
    upstream.handler = async () => imageResponse(4096, 'image/jpeg');
    const out = await downloadPosterImageDetailed('https://img.test/a.jpg', dir);
    expect(out).toEqual({ fileName: 'poster.jpg' });
  });

  it('下载阶段失败：非 2xx / 非图片 / 过小 / 网络异常 各自带可读原因', async () => {
    upstream.handler = async () => new Response('nope', { status: 404, headers: { 'content-type': 'image/jpeg' } });
    expect((await downloadPosterImageDetailed('https://img.test/a.jpg', dir)).error).toBe('封面下载失败：HTTP 404');

    upstream.handler = async () => imageResponse(2048, 'text/html');
    expect((await downloadPosterImageDetailed('https://img.test/a.jpg', dir)).error).toContain('返回的不是图片');

    upstream.handler = async () => imageResponse(100, 'image/jpeg');
    expect((await downloadPosterImageDetailed('https://img.test/a.jpg', dir)).error).toContain('图片过小');

    upstream.handler = async () => {
      throw new Error('connect ECONNREFUSED');
    };
    expect((await downloadPosterImageDetailed('https://img.test/a.jpg', dir)).error).toContain('connect ECONNREFUSED');
  });

  it('写盘失败单独标为「封面写入失败」而不是「下载失败」（目标目录只读模拟 EACCES）', async () => {
    upstream.handler = async () => imageResponse(4096, 'image/jpeg');
    // 目标目录不存在 → 写入临时文件 ENOENT，应归类为写入失败
    const missing = path.join(dir, 'not-exist-dir');
    const out = await downloadPosterImageDetailed('https://img.test/a.jpg', missing);
    expect(out.fileName).toBeNull();
    expect(out.error).toContain('封面写入失败');
    expect(out.error).toContain('目标目录不存在');
  });
});
