import { describe, expect, it, vi } from 'vitest';
import { parseM3u8Playlist } from './m3u8-parse';
import { isProxiedUri, rewriteM3u8, stripAdGroups, stripLeadAdGroup } from './m3u8';

const BASE = 'https://cdn.example.com/live/index.m3u8';

describe('rewriteM3u8', () => {
  it('把分片、嵌套播放列表、key、map 全部改写为代理地址（查询串形式）', () => {
    const input = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=1280000',
      'https://cdn.example.com/live/720p.m3u8',
      '#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example.com/key.bin",IV=0x1',
      '#EXT-X-MAP:URI="init.mp4"',
      '/relative/seg1.ts',
      'seg2.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const out = rewriteM3u8(input, BASE);

    expect(out).toContain('/api/proxy?url=' + encodeURIComponent('https://cdn.example.com/live/720p.m3u8'));
    expect(out).toContain('/api/proxy?url=' + encodeURIComponent('https://cdn.example.com/key.bin'));
    expect(out).toContain('/api/proxy?url=' + encodeURIComponent('https://cdn.example.com/live/init.mp4'));
    expect(out).toContain('/api/proxy?url=' + encodeURIComponent('https://cdn.example.com/relative/seg1.ts'));
    expect(out).toContain('/api/proxy?url=' + encodeURIComponent('https://cdn.example.com/live/seg2.ts'));
    // 非地址行保持不变
    expect(out).toContain('#EXTM3U');
    expect(out).toContain('#EXT-X-ENDLIST');
  });

  it('主播放列表里 EXT-X-MEDIA 音轨/字幕与 I 帧播放列表的 URI 也改写为代理地址', () => {
    const input = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,URI="audio/en.m3u8"',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",NAME="中文",URI="/subs/zh.m3u8"',
      '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=86000,URI="iframe.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1280000,AUDIO="aud",SUBTITLES="sub"',
      '720p.m3u8',
    ].join('\n');

    const out = rewriteM3u8(input, BASE);

    expect(out).toContain('URI="/api/proxy?url=' + encodeURIComponent('https://cdn.example.com/live/audio/en.m3u8') + '"');
    expect(out).toContain('URI="/api/proxy?url=' + encodeURIComponent('https://cdn.example.com/subs/zh.m3u8') + '"');
    expect(out).toContain('URI="/api/proxy?url=' + encodeURIComponent('https://cdn.example.com/live/iframe.m3u8') + '"');
    expect(out).toContain('GROUP-ID="aud",NAME="English",DEFAULT=YES,');
  });

  it('直播前缀改写为 /api/live/stream?url= 形式', () => {
    const out = rewriteM3u8('https://cdn.example.com/live/seg1.ts', BASE, 0, '/api/live/stream?url=');
    expect(out).toBe('/api/live/stream?url=' + encodeURIComponent('https://cdn.example.com/live/seg1.ts'));
  });

  it('已是代理地址的行（新旧两种形式）不重复改写', () => {
    const legacy = '/api/proxy/' + encodeURIComponent('https://x.com/a.ts');
    expect(rewriteM3u8(legacy, BASE)).toBe(legacy);
    const modern = '/api/proxy?url=' + encodeURIComponent('https://x.com/a.ts');
    expect(rewriteM3u8(modern, BASE)).toBe(modern);
    const legacyLive = '/api/live/stream/' + encodeURIComponent('https://x.com/live.m3u8');
    expect(rewriteM3u8(legacyLive, BASE, 0, '/api/live/stream?url=')).toBe(legacyLive);
  });

  it('超过递归深度限制时原样返回', () => {
    const input = 'https://a.ts';
    expect(rewriteM3u8(input, BASE, 6)).toBe(input);
  });
});

describe('isProxiedUri', () => {
  it('新旧两种代理形式均识别', () => {
    expect(isProxiedUri('/api/proxy/' + encodeURIComponent('https://x.com/a.ts'))).toBe(true);
    expect(isProxiedUri('/api/proxy?url=' + encodeURIComponent('https://x.com/a.ts'))).toBe(true);
    expect(isProxiedUri('/api/live/stream?url=' + encodeURIComponent('https://x.com/live.m3u8'))).toBe(true);
    expect(isProxiedUri('https://cdn.example.com/seg1.ts')).toBe(false);
    expect(isProxiedUri('/relative/seg1.ts')).toBe(false);
  });
});

/** 按 dytt 实测结构造播放列表：片头广告段（首个 DISCONTINUITY 段）+ 若干正片段 */
function dyttLike(adCount: number, adDur = 4): string {
  const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:8', '#EXT-X-DISCONTINUITY'];
  for (let i = 0; i < adCount; i++) lines.push(`#EXTINF:${adDur},`, `ad${i}.ts`);
  lines.push('#EXT-X-DISCONTINUITY', '#EXTINF:4,', 'movie0.ts');
  lines.push('#EXT-X-DISCONTINUITY', '#EXTINF:4,', 'movie1.ts', '#EXT-X-ENDLIST');
  return lines.join('\n');
}

describe('stripLeadAdGroup', () => {

  it('dytt 结构：整段剔除片头广告分片，正片与后续 DISCONTINUITY 保留', () => {
    const out = stripLeadAdGroup(dyttLike(3));
    expect(out).not.toContain('ad0.ts');
    expect(out).not.toContain('ad2.ts');
    expect(out).toContain('movie0.ts');
    expect(out).toContain('movie1.ts');
    // 正片段之间的 DISCONTINUITY 必须保留（删标记会破坏时间轴，见 dytt 实测）
    expect(out.match(/#EXT-X-DISCONTINUITY/g)).toHaveLength(1);
    // 正片前导的 DISCONTINUITY（无前文，失去意义）被清掉
    const firstSeg = out.indexOf('movie0.ts');
    expect(out.slice(0, firstSeg)).not.toContain('#EXT-X-DISCONTINUITY');
  });

  it('段时长超过 90s / 分片数超过 20 时不动', () => {
    expect(stripLeadAdGroup(dyttLike(30))).toBe(dyttLike(30)); // 120s
    expect(stripLeadAdGroup(dyttLike(21, 1))).toBe(dyttLike(21, 1)); // 21 片
  });

  it('首个分片之前没有 DISCONTINUITY 时不动', () => {
    const input = ['#EXTM3U', '#EXTINF:4,', 'a.ts', '#EXT-X-DISCONTINUITY', '#EXTINF:4,', 'b.ts'].join('\n');
    expect(stripLeadAdGroup(input)).toBe(input);
  });

  it('片头段之后没有更多分段时不动（无法与正片区分）', () => {
    const input = ['#EXTM3U', '#EXT-X-DISCONTINUITY', '#EXTINF:4,', 'a.ts', '#EXTINF:4,', 'b.ts', '#EXT-X-ENDLIST'].join('\n');
    expect(stripLeadAdGroup(input)).toBe(input);
  });

  it('段内 KEY/MAP 保留（正片可能复用解密配置）', () => {
    const lines = dyttLike(2).split('\n');
    lines.splice(2, 0, '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"', '#EXT-X-MAP:URI="init.mp4"');
    const out = stripLeadAdGroup(lines.join('\n'));
    expect(out).toContain('#EXT-X-KEY:METHOD=AES-128,URI="key.bin"');
    expect(out).toContain('#EXT-X-MAP:URI="init.mp4"');
    expect(out).not.toContain('ad0.ts');
  });

  it('空内容返回空串', () => {
    expect(stripLeadAdGroup('')).toBe('');
  });

  it('周期性 DISCONTINUITY 封装（每 N 片一个标记）：不误杀片头正常分组', () => {
    // 模拟 rycjapi 类源：多分组、每组 5 片、相邻 DISCONTINUITY 间隙均匀（非广告）
    const lines = ['#EXTM3U', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-VERSION:3'];
    const groups = 12;
    for (let g = 0; g < groups; g++) {
      lines.push('#EXT-X-DISCONTINUITY');
      for (let s = 0; s < 5; s++) lines.push('#EXTINF:6,', `g${g}_s${s}.ts`);
    }
    lines.push('#EXT-X-ENDLIST');
    const input = lines.join('\n');
    const out = stripLeadAdGroup(input);
    // 片头第一组（g0_s0.ts）必须保留，整体原样返回
    expect(out).toBe(input);
    expect(out).toContain('g0_s0.ts');
  });

  it('dytt 多分组封装（间隙不均但片头组与其余组同构）：不误杀片头', () => {
    // 按 dytt 第1249集实测结构：64 组，多为 5 片，偶有 10/15/20 片长组
    const sizes = [5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 10, 5, 4, 3, 2, 5, 5, 5, 5, 10, 5, 5, 5, 5, 5,
      15, 5, 15, 5, 5, 5, 5, 5, 10, 5, 5, 5, 5, 5, 5, 5, 5, 5, 20, 5, 15, 5, 5, 5, 5, 5, 5, 5, 5,
      5, 5, 10, 5, 5, 5, 10, 2, 2];
    const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:8'];
    sizes.forEach((n, g) => {
      lines.push('#EXT-X-DISCONTINUITY');
      for (let s = 0; s < n; s++) lines.push('#EXTINF:4.3,', `g${g}_s${s}.ts`);
    });
    lines.push('#EXT-X-ENDLIST');
    const input = lines.join('\n');
    const out = stripLeadAdGroup(input);
    expect(out).toBe(input);
    expect(out).toContain('g0_s0.ts');
  });

  it('多分组但片头组明显异于其余组（疑似真插入段）：照常剔除', () => {
    // 12 组其余均为 5 片，片头组 12 片（54s）——大小显著偏离，视为片头插入段
    const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:8', '#EXT-X-DISCONTINUITY'];
    for (let s = 0; s < 12; s++) lines.push('#EXTINF:4.5,', `ad${s}.ts`);
    for (let g = 0; g < 12; g++) {
      lines.push('#EXT-X-DISCONTINUITY');
      for (let s = 0; s < 5; s++) lines.push('#EXTINF:4.5,', `g${g}_s${s}.ts`);
    }
    lines.push('#EXT-X-ENDLIST');
    const out = stripLeadAdGroup(lines.join('\n'));
    expect(out).not.toContain('ad0.ts');
    expect(out).toContain('g0_s0.ts');
  });
});

describe('stripAdGroups', () => {
  /** 按暴风源实测结构造播放列表：正片(顺序 1s 分片) + adjump 中插广告段 + 正片 */
  function konanLike(): string {
    const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:3'];
    for (let i = 0; i < 312; i++) lines.push('#EXTINF:1,', `${String(i).padStart(7, '0')}.ts`);
    lines.push('#EXT-X-DISCONTINUITY');
    for (let i = 0; i < 3; i++) lines.push('#EXTINF:3,', `/video/adjump/time/1787320001790000000${i}.ts`);
    lines.push('#EXT-X-DISCONTINUITY', '#EXTINF:1,', '0000312.ts', '#EXT-X-ENDLIST');
    return lines.join('\n');
  }

  it('柯南实测结构：剔除 adjump 中插段，正片完整且只保留一个分段边界', () => {
    const out = stripAdGroups(konanLike());
    expect(out).not.toContain('adjump');
    expect(out).toContain('0000311.ts');
    expect(out).toContain('0000312.ts');
    // 段前的 DISCONTINUITY 随段删除、段后的保留为正片分段边界 → 不出现双标记
    expect(out.match(/#EXT-X-DISCONTINUITY/g)).toHaveLength(1);
  });

  it('段内混入正片分片时整段放过（全部分片命中特征才剔除）', () => {
    const lines = [
      '#EXTM3U',
      '#EXTINF:1,',
      'a.ts',
      '#EXT-X-DISCONTINUITY',
      '#EXTINF:3,',
      '/video/adjump/time/x0.ts',
      '#EXTINF:1,',
      'real.ts',
      '#EXT-X-DISCONTINUITY',
      '#EXTINF:1,',
      'b.ts',
    ].join('\n');
    expect(stripAdGroups(lines)).toBe(lines);
  });

  it('组合：URL 无特征的片头插入段仍由片头启发式兜底剔除', () => {
    const out = stripAdGroups(dyttLike(3));
    expect(out).not.toContain('ad0.ts');
    expect(out).toContain('movie0.ts');
  });
});

describe('stripAdGroups · 长片间超短中插（phimgood 结构）', () => {
  /** 生成一组总时长 dur 的分片行 */
  function group(dur: number, name: string, parts = 4): string[] {
    const lines: string[] = [];
    const each = dur / parts;
    for (let i = 0; i < parts; i++) lines.push(`#EXTINF:${each.toFixed(3)},`, `${name}${i}.ts`);
    return lines;
  }

  /** 长正片段之间夹短广告段（按 phimgood 实测比例构造） */
  function phimgoodLike(): string {
    return [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:8',
      '#EXT-X-DISCONTINUITY',
      ...group(298, 'a'),
      '#EXT-X-DISCONTINUITY',
      ...group(19, 'ad1', 3),
      '#EXT-X-DISCONTINUITY',
      ...group(200, 'b'),
      '#EXT-X-DISCONTINUITY',
      ...group(16, 'ad2', 3),
      '#EXT-X-DISCONTINUITY',
      ...group(150, 'c'),
      '#EXT-X-ENDLIST',
    ].join('\n');
  }

  it('两长夹一短：超短中插段剔除，长正片段与分段边界保留', () => {
    const out = stripAdGroups(phimgoodLike());
    expect(out).not.toContain('ad10.ts');
    expect(out).not.toContain('ad20.ts');
    expect(out).toContain('a0.ts');
    expect(out).toContain('b0.ts');
    expect(out).toContain('c0.ts');
    // 4 个边界 DISCONTINUITY 删掉 2 个（各随广告段删除），剩 2 个
    expect(out.match(/#EXT-X-DISCONTINUITY/g)).toHaveLength(2);
  });

  it('dytt 式全短段结构不触发（邻段不满足长段条件）', () => {
    // 首组分片直接开始（无片头 DISCONTINUITY），避开片头启发式，纯测中插规则
    const short = [
      '#EXTM3U',
      ...group(40, 'a'),
      '#EXT-X-DISCONTINUITY',
      ...group(24, 'mid'),
      '#EXT-X-DISCONTINUITY',
      ...group(24, 'b'),
      '#EXT-X-ENDLIST',
    ].join('\n');
    expect(stripAdGroups(short)).toBe(short);
  });

  it('末组短段（无后邻）：前邻够长时视为片尾贴片剔除，保留 EXT-X-ENDLIST', () => {
    const lines = [
      '#EXTM3U',
      ...group(300, 'a'),
      '#EXT-X-DISCONTINUITY',
      ...group(20, 'tail'),
      '#EXT-X-ENDLIST',
    ].join('\n');
    const out = stripAdGroups(lines);
    expect(out).not.toContain('tail0.ts');
    expect(out).toContain('a0.ts');
    // VOD 标记不能随广告段一起被删（否则播放器把点播当直播）
    expect(out).toContain('#EXT-X-ENDLIST');
    expect(out).not.toContain('#EXT-X-DISCONTINUITY');
  });

  it('末组短段但前邻不够长时不剔除（dytt 式全短段源不被本规则误伤）', () => {
    const lines = [
      '#EXTM3U',
      ...group(40, 'a'),
      '#EXT-X-DISCONTINUITY',
      ...group(20, 'tail'),
      '#EXT-X-ENDLIST',
    ].join('\n');
    expect(stripAdGroups(lines)).toBe(lines);
  });

  it('末组只有 1 片时不剔除（正片末尾残片，柯南实测结构）', () => {
    const lines = [
      '#EXTM3U',
      ...group(300, 'a'),
      '#EXT-X-DISCONTINUITY',
      '#EXTINF:1,',
      'last.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');
    expect(stripAdGroups(lines)).toBe(lines);
  });

  it('360 资源结构：AES-128 正片段之间的 METHOD=NONE 明文广告段（含片尾那组）全部剔除', () => {
    // 实测 vod1.maowushi.com（见 E:\Temp\chk_*.m3u8）：每组前先 DISCONTINUITY 再声明 KEY；
    // 正片组 2s/片 AES-128（单组 >120s），中间与片尾夹 4 片明文广告（5+5+5+2.567=17.567s），
    // 片尾那组紧贴 ENDLIST、没有后继组。剔除后后续正片的 AES KEY 仍完整保留。
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-PLAYLIST-TYPE:VOD'];
    const enc = (name: string, leadDisc: boolean) => {
      if (leadDisc) lines.push('#EXT-X-DISCONTINUITY');
      lines.push('#EXT-X-KEY:METHOD=AES-128,URI="/key.bin"');
      for (let i = 0; i < 60; i++) lines.push('#EXTINF:2,', `${name}${i}.ts`); // 120s
    };
    const ad = (name: string) => {
      lines.push('#EXT-X-DISCONTINUITY', '#EXT-X-KEY:METHOD=NONE');
      for (const [i, d] of [5, 5, 5, 2.567].entries()) lines.push(`#EXTINF:${d},`, `${name}${i}.ts`);
    };
    enc('a', false);
    ad('ad1');
    enc('b', true);
    ad('ad2');
    lines.push('#EXT-X-ENDLIST');
    const out = stripAdGroups(lines.join('\n'));
    for (const s of ['ad10.ts', 'ad13.ts', 'ad20.ts', 'ad23.ts']) expect(out).not.toContain(s);
    for (const s of ['a0.ts', 'a59.ts', 'b0.ts', 'b59.ts']) expect(out).toContain(s);
    expect(out).toContain('#EXT-X-ENDLIST');
    // 广告段前的 DISCONTINUITY 随段删除，只剩正片之间的 1 个边界
    expect(out.match(/#EXT-X-DISCONTINUITY/g)).toHaveLength(1);
    // 广告组的 METHOD=NONE 不能留下（否则会清掉后续正片生效的 AES KEY）
    expect(out).not.toContain('METHOD=NONE');
    // 剔除后解析：b 组仍带 AES KEY，明文段全消失
    const keys = out.split('\n').filter((l) => l.startsWith('#EXT-X-KEY'));
    expect(keys).toEqual(['#EXT-X-KEY:METHOD=AES-128,URI="/key.bin"', '#EXT-X-KEY:METHOD=AES-128,URI="/key.bin"']);
  });
});

describe('parseM3u8Playlist · 片头广告剔除', () => {
  it('默认剔除广告段：分片与 totalDuration 均不含广告', async () => {
    const lines = ['#EXTM3U', '#EXT-X-DISCONTINUITY'];
    for (let i = 0; i < 3; i++) lines.push('#EXTINF:5,', `ad${i}.ts`);
    lines.push('#EXT-X-DISCONTINUITY', '#EXTINF:4,', 'movie0.ts', '#EXTINF:4,', 'movie1.ts', '#EXT-X-ENDLIST');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(lines.join('\n'), { status: 200 })));

    const parsed = await parseM3u8Playlist('https://cdn.example.com/a.m3u8');
    expect(parsed.segments.map((s) => s.url)).toEqual([
      'https://cdn.example.com/movie0.ts',
      'https://cdn.example.com/movie1.ts',
    ]);
    expect(parsed.totalDuration).toBe(8);
  });

  it('stripLeadAd=false 保留全部分片', async () => {
    const lines = ['#EXTM3U', '#EXT-X-DISCONTINUITY', '#EXTINF:5,', 'ad.ts', '#EXT-X-DISCONTINUITY', '#EXTINF:4,', 'movie.ts'];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(lines.join('\n'), { status: 200 })));

    const parsed = await parseM3u8Playlist('https://cdn.example.com/a.m3u8', 0, undefined, { stripLeadAd: false });
    expect(parsed.segments).toHaveLength(2);
  });
});

describe('parseM3u8Playlist · 分段加密（AES-128 与 METHOD=NONE 交替）', () => {
  // 实测 360 资源（vod1.maowushi.com）的结构：全片 AES-128，中间与片尾各插入
  // DISCONTINUITY + METHOD=NONE 的明文广告段（4 片 · 17.6s）。旧实现只保留最后一个
  // 加密 KEY 并对全片一刀切解密，遇到明文分片会在 WebCrypto 抛
  // OperationError（The operation failed for an operation-specific reason）。
  const SEGMENTED = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-KEY:METHOD=AES-128,URI="/key.bin",IV=0x00000000000000000000000000000000',
    '#EXTINF:2,', 'a0.ts',
    '#EXTINF:2,', 'a1.ts',
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-KEY:METHOD=NONE',
    '#EXTINF:5,', 'ad0.ts',
    '#EXTINF:5,', 'ad1.ts',
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-KEY:METHOD=AES-128,URI="/key.bin",IV=0x00000000000000000000000000000000',
    '#EXTINF:2,', 'b0.ts',
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-KEY:METHOD=NONE',
    '#EXTINF:5,', 'tail-ad.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');

  it('按分片记录 KEY：加密分片带 key，METHOD=NONE 之后的明文分片不带 key', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(SEGMENTED, { status: 200 })));
    const parsed = await parseM3u8Playlist('https://cdn.example.com/show/index.m3u8', 0, undefined, { stripLeadAd: false });

    expect(parsed.segments.map((s) => s.url)).toEqual([
      'https://cdn.example.com/show/a0.ts',
      'https://cdn.example.com/show/a1.ts',
      'https://cdn.example.com/show/ad0.ts',
      'https://cdn.example.com/show/ad1.ts',
      'https://cdn.example.com/show/b0.ts',
      'https://cdn.example.com/show/tail-ad.ts',
    ]);
    // 加密段（a0/a1/b0）保留绝对化后的 key，明文段（ad0/ad1/tail-ad）无 key
    expect(parsed.segments[0].key?.uri).toBe('https://cdn.example.com/key.bin');
    expect(parsed.segments[1].key?.uri).toBe('https://cdn.example.com/key.bin');
    expect(parsed.segments[2].key).toBeUndefined();
    expect(parsed.segments[3].key).toBeUndefined();
    expect(parsed.segments[4].key?.uri).toBe('https://cdn.example.com/key.bin');
    expect(parsed.segments[5].key).toBeUndefined();
    // 兼容字段仍在（最后一次出现的加密 KEY）
    expect(parsed.aesConf?.uri).toBe('https://cdn.example.com/key.bin');
  });

  it('METHOD=NONE 恢复明文后，后续 AES-128 重新生效（清除旧 KEY 而非忽略该行）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(SEGMENTED, { status: 200 })));
    const parsed = await parseM3u8Playlist('https://cdn.example.com/show/index.m3u8', 0, undefined, { stripLeadAd: false });
    const byUrl = new Map(parsed.segments.map((s) => [s.url.split('/').pop(), s]));
    expect(byUrl.get('a0.ts')?.key).toBeDefined();
    expect(byUrl.get('ad0.ts')?.key).toBeUndefined();
    expect(byUrl.get('b0.ts')?.key).toBeDefined();
    expect(byUrl.get('tail-ad.ts')?.key).toBeUndefined();
  });

  it('collectSegmentKeys 按 URI 去重，明文段不计入', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(SEGMENTED, { status: 200 })));
    const parsed = await parseM3u8Playlist('https://cdn.example.com/show/index.m3u8', 0, undefined, { stripLeadAd: false });
    const { collectSegmentKeys } = await import('./hls-crypto');
    const keys = collectSegmentKeys(parsed.segments);
    expect(keys).toHaveLength(1);
    expect(keys[0].uri).toBe('https://cdn.example.com/key.bin');
    expect(keys[0].method).toBe('AES-128');
  });

  it('全片 AES-128（无 METHOD=NONE）时每个分片都带 key（回归旧行为）', async () => {
    const allEnc = [
      '#EXTM3U',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
      '#EXTINF:4,', 's0.ts',
      '#EXTINF:4,', 's1.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(allEnc, { status: 200 })));
    const parsed = await parseM3u8Playlist('https://cdn.example.com/a.m3u8');
    expect(parsed.segments.every((s) => s.key?.uri === 'https://cdn.example.com/key.bin')).toBe(true);
    expect(parsed.aesConf?.uri).toBe('https://cdn.example.com/key.bin');
  });
});
