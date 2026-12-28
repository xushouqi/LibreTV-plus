import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// 独立替身：避免依赖真实 mux.js 对 TS 字节的强校验，只验证入库下载器的流程编排
vi.mock('./mp4-transmuxer', () => {
  class FakeTransmuxer {
    private writer: { write: (d: Uint8Array) => Promise<void>; close?: () => Promise<void>; abort?: () => Promise<void> };
    private chunks: Uint8Array[] = [];
    constructor(writer: { write: (d: Uint8Array) => Promise<void>; close?: () => Promise<void>; abort?: () => Promise<void> }, opts?: { durationSeconds?: number }) {
      this.writer = writer;
      this.opts = opts;
    }
    opts?: { durationSeconds?: number };
    async pushAndTransmux(data: Uint8Array): Promise<void> {
      this.chunks.push(data);
      await this.writer.write(new Uint8Array([0x46, 0x4d, 0x50, 0x34])); // "FMP4" 标记
    }
    async finish(): Promise<void> {
      await this.writer.close?.();
    }
    async abort(): Promise<void> {
      await this.writer.abort?.();
    }
  }
  return { StreamingTransmuxer: FakeTransmuxer };
});

// 绕过 SSRF 校验（测试用 URL 为公网占位域名，仅需要 fetch 替身）
vi.mock('./fetch-utils', () => ({
  fetchWithSafeRedirects: vi.fn(async (url: string, init?: RequestInit) => {
    const res = await (globalThis.fetch as typeof fetch)(url, init);
    return { res, finalUrl: url };
  }),
}));

import { downloadToFile } from './library-downloader';

const PLAYLIST = [
  '#EXTM3U',
  '#EXT-X-VERSION:3',
  '#EXT-X-TARGETDURATION:6',
  '#EXT-X-PLAYLIST-TYPE:VOD',
  '#EXTINF:4.0,',
  'seg0.ts',
  '#EXTINF:4.0,',
  'seg1.ts',
  '#EXT-X-ENDLIST',
].join('\n');

function okResponse(body: BodyInit | null, headers: Record<string, string> = {}) {
  return new Response(body, { status: 200, headers });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('downloadToFile · 直链 MP4', () => {
  it('Content-Type 为 video/mp4 时流式落盘并返回 direct', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-dl-'));
    const out = path.join(dir, 'video.mp4');
    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === 'https://cdn.example.com/movie.mp4') {
          return okResponse(payload, { 'content-type': 'video/mp4' });
        }
        throw new Error('unexpected url ' + url);
      })
    );
    const result = await downloadToFile({ url: 'https://cdn.example.com/movie.mp4', outputFile: out });
    expect(result.kind).toBe('direct');
    expect(new Uint8Array(await fsp.readFile(out))).toEqual(payload);
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('源站返回 404 时报错且不产生文件', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-dl-'));
    const out = path.join(dir, 'video.mp4');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not found', { status: 404 })));
    await expect(
      downloadToFile({ url: 'https://cdn.example.com/movie.mp4', outputFile: out })
    ).rejects.toThrow(/HTTP 404/);
    await expect(fsp.stat(out)).rejects.toThrow();
    await fsp.rm(dir, { recursive: true, force: true });
  });
});

describe('downloadToFile · HLS', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === 'https://cdn.example.com/show/index.m3u8') {
          return okResponse(PLAYLIST, { 'content-type': 'application/vnd.apple.mpegurl' });
        }
        if (url === 'https://cdn.example.com/show/seg0.ts' || url === 'https://cdn.example.com/show/seg1.ts') {
          return okResponse(new Uint8Array([0x47, 0x00, 0x00]), { 'content-type': 'video/mp2t' });
        }
        return new Response('not found', { status: 404 });
      })
    );
  });

  it('两分片 HLS 转封装成功，按序推送并上报进度', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-dl-'));
    const out = path.join(dir, 'video.mp4');
    const reports: Array<{ current: number; total: number; percentage: number }> = [];
    const result = await downloadToFile({
      url: 'https://cdn.example.com/show/index.m3u8',
      outputFile: out,
      onProgress: (p) => reports.push({ current: p.current, total: p.total, percentage: p.percentage }),
    });
    expect(result.kind).toBe('hls');
    expect(result.durationSeconds).toBe(8);
    const written = new Uint8Array(await fsp.readFile(out));
    // 两个分片各产出 4 字节 "FMP4"
    expect(written.length).toBe(8);
    expect(reports.at(-1)).toMatchObject({ current: 2, total: 2, percentage: 100 });
    // 无 .part 残留
    const leftovers = (await fsp.readdir(dir)).filter((f) => f.includes('.part'));
    expect(leftovers).toEqual([]);
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('分片 404（确定性缺失）立即失败，不重试且清理临时文件（保留已缓存分片）', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-dl-'));
    const out = path.join(dir, 'video.mp4');
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('index.m3u8')) return okResponse(PLAYLIST, { 'content-type': 'application/vnd.apple.mpegurl' });
      if (url.endsWith('seg0.ts')) return okResponse(new Uint8Array([0x47]), { 'content-type': 'video/mp2t' });
      return new Response('missing', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      downloadToFile({ url: 'https://cdn.example.com/show/index.m3u8', outputFile: out })
    ).rejects.toThrow(/分片 2 源站缺失（HTTP 404）/);
    // 分片 2 只请求了一次（4xx 不重试）
    const seg1Calls = fetchMock.mock.calls.filter(([u]) => String(u).endsWith('seg1.ts'));
    expect(seg1Calls.length).toBe(1);
    // 不完整的 .part 视频已清掉，已成功的分片 1 留在分段缓存里（断点续传用）
    const files = await fsp.readdir(dir);
    expect(files.filter((f) => f.includes('.part'))).toEqual([]);
    expect(files.filter((f) => !f.endsWith('.segs'))).toEqual([]);
    // 缓存按分片 URL 的 sha1 命名（`<sha1>.seg`）：1 片成功落盘，第 2 片（404）未入缓存
    const cached = (await fsp.readdir(`${out}.segs`)).filter((f) => f.endsWith('.seg'));
    expect(cached).toHaveLength(1);
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('EXT-X-MAP（fMP4 分片）明确报错不支持', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-dl-'));
    const out = path.join(dir, 'video.mp4');
    const fmp4Playlist = [
      '#EXTM3U',
      '#EXT-X-MAP:URI="init.mp4"',
      '#EXTINF:4.0,',
      'seg0.m4s',
    ].join('\n');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('index.m3u8')
          ? okResponse(fmp4Playlist, { 'content-type': 'application/vnd.apple.mpegurl' })
          : new Response('x', { status: 404 })
      )
    );
    await expect(
      downloadToFile({ url: 'https://cdn.example.com/show/index.m3u8', outputFile: out })
    ).rejects.toThrow(/EXT-X-MAP/);
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('EXT-X-BYTERANGE 明确报错不支持', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-dl-'));
    const out = path.join(dir, 'video.mp4');
    const brPlaylist = ['#EXTM3U', '#EXT-X-BYTERANGE:1000@0', '#EXTINF:4.0,', 'all.ts'].join('\n');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => okResponse(brPlaylist, { 'content-type': 'application/vnd.apple.mpegurl' }))
    );
    await expect(
      downloadToFile({ url: 'https://cdn.example.com/show/index.m3u8', outputFile: out })
    ).rejects.toThrow(/BYTERANGE/);
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('分片级断点续传：失败续跑跳过已缓存分片，不重下', async () => {
    // 3 分片列表：第一次下载在分片 2 失败（已缓存 1 片），第二次只应请求 seg1/seg2
    const list = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:6',
      '#EXTINF:4.0,', 'seg0.ts',
      '#EXTINF:4.0,', 'seg1.ts',
      '#EXTINF:4.0,', 'seg2.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-dl-'));
    const out = path.join(dir, 'video.mp4');
    let failSeg1 = true;
    const fetchCalls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        fetchCalls.push(url);
        if (url.endsWith('index.m3u8')) return okResponse(list, { 'content-type': 'application/vnd.apple.mpegurl' });
        if (url.endsWith('seg1.ts') && failSeg1) return new Response('busy', { status: 503 });
        if (url.endsWith('.ts')) return okResponse(new Uint8Array([0x47, 0x00, 0x01]), { 'content-type': 'video/mp2t' });
        return new Response('not found', { status: 404 });
      })
    );
    // 第一次：seg0 成功入缓存，seg1 503 重试后失败
    await expect(
      downloadToFile({ url: 'https://cdn.example.com/show/index.m3u8', outputFile: out, segmentTimeoutMs: 1000 })
    ).rejects.toThrow(/分片 2 下载失败/);
    expect(fetchCalls.filter((u) => u.endsWith('seg0.ts'))).toHaveLength(1);
    // 缓存目录里有 1 片（解密后 TS，按 URL 哈希命名 `<sha1>.seg`）且无 .part 残留
    const segDir = `${out}.segs`;
    const segFiles = (await fsp.readdir(segDir)).filter((f) => f.endsWith('.seg'));
    expect(segFiles).toHaveLength(1);
    expect(await fsp.readdir(segDir)).not.toContain('meta.json');
    expect((await fsp.readdir(dir)).filter((f) => f.includes('.part'))).toEqual([]);

    // 第二次：seg0 命中缓存不再请求，只下 seg1、seg2
    failSeg1 = false;
    fetchCalls.length = 0;
    const reports: Array<{ current: number; total: number; percentage: number }> = [];
    const result = await downloadToFile({
      url: 'https://cdn.example.com/show/index.m3u8',
      outputFile: out,
      onProgress: (p) => reports.push({ current: p.current, total: p.total, percentage: p.percentage }),
    });
    expect(result.kind).toBe('hls');
    expect(fetchCalls.filter((u) => u.endsWith('seg0.ts'))).toHaveLength(0);
    expect(fetchCalls.filter((u) => u.endsWith('seg1.ts'))).toHaveLength(1);
    expect(fetchCalls.filter((u) => u.endsWith('seg2.ts'))).toHaveLength(1);
    // 3 片都推送了（含缓存命中的 seg0），进度最终 100%
    expect(reports.at(-1)).toMatchObject({ current: 3, total: 3, percentage: 100 });
    expect((await fsp.readFile(out)).length).toBe(3 * 4);
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('分段缓存按分片 URL 哈希索引：不属于当前清单的旧 .seg / .seg.tmp 被清理（prune），当前分片正常下载缓存', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-dl-'));
    const out = path.join(dir, 'video.mp4');
    const segDir = `${out}.segs`;
    await fsp.mkdir(segDir, { recursive: true });
    // 模拟「换源/清单删段」后遗留的旧缓存分片与上次崩溃残留的 .tmp
    await fsp.writeFile(path.join(segDir, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef.seg'), Buffer.from('STALE'));
    await fsp.writeFile(path.join(segDir, 'cafebabecafebabecafebabecafebabecafebabe.seg.tmp'), Buffer.from('PART'));
    const fetchCalls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        fetchCalls.push(url);
        if (url.endsWith('index.m3u8')) return okResponse(PLAYLIST, { 'content-type': 'application/vnd.apple.mpegurl' });
        return okResponse(new Uint8Array([0x47]), { 'content-type': 'video/mp2t' });
      })
    );
    await downloadToFile({ url: 'https://cdn.example.com/show/index.m3u8', outputFile: out });
    // 两个分片都真实下载（旧缓存不属于当前清单，不会误命中）
    expect(fetchCalls.filter((u) => u.endsWith('seg0.ts'))).toHaveLength(1);
    expect(fetchCalls.filter((u) => u.endsWith('seg1.ts'))).toHaveLength(1);
    const entries = await fsp.readdir(segDir);
    expect(entries).not.toContain('deadbeefdeadbeefdeadbeefdeadbeefdeadbeef.seg');
    expect(entries).not.toContain('cafebabecafebabecafebabecafebabecafebabe.seg.tmp');
    expect(entries.filter((f) => f.endsWith('.seg'))).toHaveLength(2);
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('清单每次随机插广告（360 源实测）：总段数与下标漂移，已缓存的正片仍按 URL 命中不重下', async () => {
    // 360 源同一 URL 每次返回的清单都会随机插入/移动 METHOD=NONE 明文广告组：
    // 旧实现按「整份清单指纹 + 下标」缓存，重试时指纹必然不同 → 整目录作废重下。
    // 现按分片 URL 的 sha1 缓存，广告组被 strip 掉且不影响正片复用。
    const segs = Array.from({ length: 20 }, (_, i) => `v${i}.ts`);
    const main = (from: number, to: number) =>
      segs.slice(from, to).flatMap((s) => ['#EXTINF:12.0,', s]);
    const ads = ['ad0.ts', 'ad1.ts', 'ad2.ts', 'ad3.ts'].flatMap((s) => ['#EXTINF:5.0,', s]);
    const playlistA = ['#EXTM3U', '#EXT-X-TARGETDURATION:13', '#EXT-X-PLAYLIST-TYPE:VOD', ...main(0, 20), '#EXT-X-ENDLIST'].join('\n');
    // 第二次清单：正片 0-9 后插入一组 4 片 20s 明文广告（前邻/后邻各 120s ≥ 120s → 被 stripAdGroups 剔除）
    const playlistB = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:13',
      '#EXT-X-PLAYLIST-TYPE:VOD',
      ...main(0, 10),
      '#EXT-X-DISCONTINUITY',
      '#EXT-X-KEY:METHOD=NONE',
      ...ads,
      '#EXT-X-DISCONTINUITY',
      ...main(10, 20),
      '#EXT-X-ENDLIST',
    ].join('\n');

    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-dl-'));
    const out = path.join(dir, 'video.mp4');
    let currentPlaylist = playlistA;
    let failV10 = true;
    const fetchCalls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        fetchCalls.push(url);
        if (url.endsWith('index.m3u8')) return okResponse(currentPlaylist, { 'content-type': 'application/vnd.apple.mpegurl' });
        if (url.endsWith('v10.ts') && failV10) return new Response('busy', { status: 503 });
        if (url.endsWith('.ts')) return okResponse(new Uint8Array([0x47, 0x00]), { 'content-type': 'video/mp2t' });
        return new Response('not found', { status: 404 });
      })
    );

    // 第一次：v0..v9 成功入缓存，v10 503 重试后失败
    await expect(
      downloadToFile({ url: 'https://cdn.example.com/show/index.m3u8', outputFile: out, segmentTimeoutMs: 1000 })
    ).rejects.toThrow(/分片 11 下载失败/);
    expect((await fsp.readdir(`${out}.segs`)).filter((f) => f.endsWith('.seg'))).toHaveLength(10);

    // 第二次：清单变了（插了广告组、位置/总量都不同）
    currentPlaylist = playlistB;
    failV10 = false;
    fetchCalls.length = 0;
    const reports: Array<{ current: number; total: number; percentage: number }> = [];
    const result = await downloadToFile({
      url: 'https://cdn.example.com/show/index.m3u8',
      outputFile: out,
      onProgress: (p) => reports.push({ current: p.current, total: p.total, percentage: p.percentage }),
    });
    expect(result.kind).toBe('hls');
    // 正片前 10 片全部命中缓存（按 URL 哈希），只补下 v10..v19
    for (let i = 0; i < 10; i++) {
      expect(fetchCalls.filter((u) => u.endsWith(`/v${i}.ts`))).toHaveLength(0);
    }
    for (let i = 10; i < 20; i++) {
      expect(fetchCalls.filter((u) => u.endsWith(`/v${i}.ts`))).toHaveLength(1);
    }
    // 广告组已被 strip 掉，不会被请求也不会入缓存
    for (let i = 0; i < 4; i++) {
      expect(fetchCalls.filter((u) => u.endsWith(`/ad${i}.ts`))).toHaveLength(0);
    }
    expect(reports.at(-1)).toMatchObject({ current: 20, total: 20, percentage: 100 });
    expect((await fsp.readFile(out)).length).toBe(20 * 4);
    expect((await fsp.readdir(`${out}.segs`)).filter((f) => f.endsWith('.seg'))).toHaveLength(20);
    await fsp.rm(dir, { recursive: true, force: true });
    // 本用例含一次真实 1s 分片超时 + 重试等待，并行跑全量时接近默认 5s 上限，放宽超时避免偶发失败
  }, 20000);

  it('响应不是 m3u8 也不是视频（例如错误页 HTML）时报错', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-dl-'));
    const out = path.join(dir, 'video.mp4');
    vi.stubGlobal('fetch', vi.fn(async () => okResponse('<html>error</html>', { 'content-type': 'text/html' })));
    await expect(
      downloadToFile({ url: 'https://cdn.example.com/show/index.m3u8', outputFile: out })
    ).rejects.toThrow(/无法识别的播放地址/);
    await fsp.rm(dir, { recursive: true, force: true });
  });
});

describe('downloadToFile · 分段加密（AES-128 段 + METHOD=NONE 明文段）', () => {
  // 复刻 360 资源实测结构：正片分片 AES-128 加密，中间/片尾夹 METHOD=NONE 明文广告段。
  // 旧实现只认整份清单最后一个 KEY 并全片解密 → 遇到明文分片 WebCrypto 抛
  // "The operation failed for an operation-specific reason"（任务失败的原始文案）。
  const KEY_BYTES = new Uint8Array(16).fill(0x11);
  const IV_HEX = '00'.repeat(16);
  const PLAIN_TS = new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00, 0x42, 0xf0, 0x25, 0x00, 0x01, 0xc1, 0x00, 0x00, 0xff, 0x01, 0xff]); // 明文 TS 片段
  const PLAIN_AD = new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00, 0x42, 0xf0, 0x25]); // 明文广告 TS 片段

  /** 用真实 WebCrypto 加密一段明文，返回密文 ArrayBuffer */
  async function encryptTs(): Promise<ArrayBuffer> {
    const cryptoKey = await crypto.subtle.importKey('raw', KEY_BYTES, 'AES-CBC', false, ['encrypt']);
    return crypto.subtle.encrypt({ name: 'AES-CBC', iv: new Uint8Array(16) }, cryptoKey, PLAIN_TS);
  }

  function segmentedPlaylist(): string {
    return [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:6',
      '#EXT-X-PLAYLIST-TYPE:VOD',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x' + IV_HEX,
      '#EXTINF:4.0,',
      'enc.ts',
      '#EXT-X-DISCONTINUITY',
      '#EXT-X-KEY:METHOD=NONE',
      '#EXTINF:5.0,',
      'plain-ad.ts',
      '#EXT-X-DISCONTINUITY',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x' + IV_HEX,
      '#EXTINF:4.0,',
      'enc2.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');
  }

  it('明文段不被解密（旧实现会在此抛 OperationError），整集下载成功', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-dl-'));
    const out = path.join(dir, 'video.mp4');
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(url);
        if (url.endsWith('index.m3u8')) return okResponse(segmentedPlaylist(), { 'content-type': 'application/vnd.apple.mpegurl' });
        if (url.endsWith('key.bin')) return okResponse(KEY_BYTES);
        if (url.endsWith('enc.ts') || url.endsWith('enc2.ts')) return okResponse(await encryptTs(), { 'content-type': 'video/mp2t' });
        if (url.endsWith('plain-ad.ts')) return okResponse(PLAIN_AD, { 'content-type': 'video/mp2t' });
        return new Response('not found', { status: 404 });
      })
    );

    const reports: number[] = [];
    const result = await downloadToFile({
      url: 'https://cdn.example.com/show/index.m3u8',
      outputFile: out,
      onProgress: (p) => reports.push(p.current),
    });
    expect(result.kind).toBe('hls');
    expect(reports.at(-1)).toBe(3);
    // 关键：包含明文段的这一集全程无异常，且三个分片都被推送（明文段原样推送）
    const written = new Uint8Array(await fsp.readFile(out));
    expect(written.length).toBe(3 * 4); // 假转封装器每片写 4 字节
    // 密钥只按 URI 预取一次
    expect(calls.filter((u) => u.endsWith('key.bin'))).toHaveLength(1);
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('反证：同一批数据若把明文段也标成 AES-128（旧行为），必然解密失败并给出中文错误', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-dl-'));
    const out = path.join(dir, 'video.mp4');
    const broken = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:6',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x' + IV_HEX,
      '#EXTINF:4.0,',
      'plain-ad.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('index.m3u8')) return okResponse(broken, { 'content-type': 'application/vnd.apple.mpegurl' });
        if (url.endsWith('key.bin')) return okResponse(KEY_BYTES);
        return okResponse(PLAIN_AD, { 'content-type': 'video/mp2t' });
      })
    );
    await expect(
      downloadToFile({ url: 'https://cdn.example.com/show/index.m3u8', outputFile: out })
    ).rejects.toThrow(/分片 1 解密失败/);
    // 失败后清理临时文件
    const files = (await fsp.readdir(dir)).filter((f) => f.includes('.part'));
    expect(files).toEqual([]);
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('分段加密 + 断点续传：已解密分片入缓存，续跑不再请求、不再解密，整集仍完整', async () => {
    // 加密 2 片 + 明文 1 片；第一次在第 2 片（加密段）失败，第 1 片（解密后）应留着
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-dl-'));
    const out = path.join(dir, 'video.mp4');
    const cipher = new Uint8Array(await encryptTs());
    let failEnc2 = true;
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(url);
        if (url.endsWith('index.m3u8')) return okResponse(segmentedPlaylist(), { 'content-type': 'application/vnd.apple.mpegurl' });
        if (url.endsWith('key.bin')) return okResponse(KEY_BYTES);
        if (url.endsWith('enc.ts')) return okResponse(cipher, { 'content-type': 'video/mp2t' });
        if (url.endsWith('enc2.ts')) return failEnc2 ? new Response('busy', { status: 503 }) : okResponse(cipher, { 'content-type': 'video/mp2t' });
        if (url.endsWith('plain-ad.ts')) return okResponse(PLAIN_AD, { 'content-type': 'video/mp2t' });
        return new Response('not found', { status: 404 });
      })
    );
    await expect(
      downloadToFile({ url: 'https://cdn.example.com/show/index.m3u8', outputFile: out, segmentTimeoutMs: 1000 })
    ).rejects.toThrow(/分片 3 下载失败/);
    // 第 1 片（enc.ts）与第 2 片（明文广告 plain-ad.ts）已入缓存：按 URL 哈希命名 `<sha1>.seg`，
    // 其中 enc.ts 存的是解密后的明文 TS（不是密文）
    const cachedFiles = (await fsp.readdir(`${out}.segs`)).filter((f) => f.endsWith('.seg'));
    expect(cachedFiles).toHaveLength(2);
    const cachedContents = await Promise.all(
      cachedFiles.map(async (f) => new Uint8Array(await fsp.readFile(path.join(`${out}.segs`, f))))
    );
    expect(cachedContents).toContainEqual(PLAIN_TS);

    failEnc2 = false;
    calls.length = 0;
    const result = await downloadToFile({ url: 'https://cdn.example.com/show/index.m3u8', outputFile: out });
    expect(result.kind).toBe('hls');
    // enc.ts 与 plain-ad.ts 都已入缓存不再请求，只补下失败的第 3 片 enc2.ts
    expect(calls.filter((u) => u.endsWith('enc.ts'))).toHaveLength(0);
    expect(calls.filter((u) => u.endsWith('enc2.ts'))).toHaveLength(1);
    expect(calls.filter((u) => u.endsWith('plain-ad.ts'))).toHaveLength(0);
    expect((await fsp.readFile(out)).length).toBe(3 * 4);
    await fsp.rm(dir, { recursive: true, force: true });
  });
});

describe('downloadToFile · 元数据请求重试（360 源间歇 504 / 超时）', () => {
  // 360 源（vod1.maowushi.com）实测会间歇性返回 HTTP 504 或响应超时：
  // 旧实现主清单 probe / 子清单 fetchText / AES key 预取都只发一次，一次抖动整集任务直接失败。
  // 现与分片同口径：5xx/408/429 + 连接层错误 + 单次超时可重试（最多 3 次），4xx 立即失败。
  it('主清单 probe 先 504 两次、第三次 200 → 重试后正常下载整集（主清单共请求 3 次）', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-dl-'));
    const out = path.join(dir, 'video.mp4');
    let probeCalls = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('index.m3u8')) {
        probeCalls++;
        if (probeCalls <= 2) return new Response('gateway timeout', { status: 504 });
        return okResponse(PLAYLIST, { 'content-type': 'application/vnd.apple.mpegurl' });
      }
      if (url.endsWith('.ts')) return okResponse(new Uint8Array([0x47]), { 'content-type': 'video/mp2t' });
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const result = await downloadToFile({ url: 'https://cdn.example.com/show/index.m3u8', outputFile: out });
    expect(result.kind).toBe('hls');
    expect(probeCalls).toBe(3);
    expect((await fsp.readFile(out)).length).toBe(2 * 4);
    await fsp.rm(dir, { recursive: true, force: true });
  }, 20_000);

  it('主清单 probe 连续 3 次 504 → 抛出中文错误「源站返回 HTTP 504，无法下载」，恰好 3 次请求', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-dl-'));
    const out = path.join(dir, 'video.mp4');
    const fetchMock = vi.fn(async () => new Response('gateway timeout', { status: 504 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      downloadToFile({ url: 'https://cdn.example.com/show/index.m3u8', outputFile: out })
    ).rejects.toThrow('源站返回 HTTP 504，无法下载');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await fsp.rm(dir, { recursive: true, force: true });
  }, 20_000);

  it('主清单 404（确定性缺失）→ 立即失败不重试，只请求 1 次', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-dl-'));
    const out = path.join(dir, 'video.mp4');
    const fetchMock = vi.fn(async () => new Response('not found', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      downloadToFile({ url: 'https://cdn.example.com/show/index.m3u8', outputFile: out })
    ).rejects.toThrow(/HTTP 404/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('子清单（master m3u8）504 两次后成功 → 递归解析出 media 清单并下载完成', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-dl-'));
    const out = path.join(dir, 'video.mp4');
    const master = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360',
      'low/index.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1920x1080',
      'high/index.m3u8',
    ].join('\n');
    let childCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/master.m3u8')) return okResponse(master, { 'content-type': 'application/vnd.apple.mpegurl' });
        if (url.endsWith('/high/index.m3u8')) {
          childCalls++;
          if (childCalls <= 2) return new Response('gateway timeout', { status: 504 });
          return okResponse(PLAYLIST, { 'content-type': 'application/vnd.apple.mpegurl' });
        }
        if (url.endsWith('.ts')) return okResponse(new Uint8Array([0x47]), { 'content-type': 'video/mp2t' });
        return new Response('not found', { status: 404 });
      })
    );
    const result = await downloadToFile({ url: 'https://cdn.example.com/show/master.m3u8', outputFile: out });
    expect(result.kind).toBe('hls');
    expect(childCalls).toBe(3);
    expect((await fsp.readFile(out)).length).toBe(2 * 4);
    await fsp.rm(dir, { recursive: true, force: true });
  }, 20_000);

  it('AES key 预取 504 两次后成功 → 正常解密下载完成（key 共请求 3 次）', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-dl-'));
    const out = path.join(dir, 'video.mp4');
    const keyBytes = new Uint8Array(16).fill(0x22);
    const ivHex = '00'.repeat(16);
    const plist = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:6',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x' + ivHex,
      '#EXTINF:4.0,',
      'enc.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');
    // 服务端加密（与 hls-crypto 的 AES-CBC 解密对应）
    const cryptoKey = await crypto.subtle.importKey('raw', keyBytes, 'AES-CBC', false, ['encrypt']);
    const plain = new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00, 0x42, 0xf0, 0x25]);
    const cipher = await crypto.subtle.encrypt({ name: 'AES-CBC', iv: new Uint8Array(16) }, cryptoKey, plain);
    let keyCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('index.m3u8')) return okResponse(plist, { 'content-type': 'application/vnd.apple.mpegurl' });
        if (url.endsWith('key.bin')) {
          keyCalls++;
          if (keyCalls <= 2) return new Response('gateway timeout', { status: 504 });
          return okResponse(keyBytes);
        }
        if (url.endsWith('enc.ts')) return okResponse(cipher, { 'content-type': 'video/mp2t' });
        return new Response('not found', { status: 404 });
      })
    );
    const result = await downloadToFile({ url: 'https://cdn.example.com/show/index.m3u8', outputFile: out });
    expect(result.kind).toBe('hls');
    expect(keyCalls).toBe(3);
    expect((await fsp.readFile(out)).length).toBe(4);
    await fsp.rm(dir, { recursive: true, force: true });
  }, 20_000);

  it('主清单响应超时（单次超时）→ 重试后抛中文「源站响应超时，无法下载」，不暴露英文 TimeoutError', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-dl-'));
    const out = path.join(dir, 'video.mp4');
    const timeoutErr = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    const fetchMock = vi.fn(async () => {
      throw timeoutErr;
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      downloadToFile({ url: 'https://cdn.example.com/show/index.m3u8', outputFile: out })
    ).rejects.toThrow('源站响应超时，无法下载');
    // 超时属于瞬时错误：重试到上限（3 次）
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await fsp.rm(dir, { recursive: true, force: true });
  }, 30_000);

  it('任务被取消（signal aborted）→ 元数据请求立即中止，不重试', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-dl-'));
    const out = path.join(dir, 'video.mp4');
    const controller = new AbortController();
    const fetchMock = vi.fn(async () => {
      controller.abort();
      throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      downloadToFile({ url: 'https://cdn.example.com/show/index.m3u8', outputFile: out, signal: controller.signal })
    ).rejects.toThrow('任务已取消');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await fsp.rm(dir, { recursive: true, force: true });
  });
});
