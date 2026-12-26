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

  it('分片 404（确定性缺失）立即失败，不重试且清理临时文件', async () => {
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
    const files = await fsp.readdir(dir);
    expect(files).toEqual([]);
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
