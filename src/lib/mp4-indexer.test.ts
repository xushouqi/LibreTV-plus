import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { indexFragmentedMp4, isFragmentedMp4File } from './mp4-indexer';

/* —— 合成 fMP4 / MP4 的最小盒构造器（与 mp4-indexer 的输出独立实现，避免同源错误互相掩盖） —— */

const u32 = (v: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(v >>> 0, 0);
  return b;
};
const i32 = (v: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(v, 0);
  return b;
};
const u64 = (v: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(v), 0);
  return b;
};

function box(type: string, ...parts: Buffer[]): Buffer {
  const len = 8 + parts.reduce((n, p) => n + p.length, 0);
  const out = Buffer.alloc(len);
  out.writeUInt32BE(len, 0);
  out.write(type, 4, 'latin1');
  let o = 8;
  for (const p of parts) {
    p.copy(out, o);
    o += p.length;
  }
  return out;
}

function fbox(type: string, version: number, flags: number, ...parts: Buffer[]): Buffer {
  const vf = Buffer.alloc(4);
  vf[0] = version;
  vf.writeUIntBE(flags, 1, 3);
  return box(type, vf, ...parts);
}

interface TrackDef {
  tid: number;
  timescale: number;
  handler: 'vide' | 'soun';
  entry: string;
}

const VIDEO: TrackDef = { tid: 1, timescale: 90_000, handler: 'vide', entry: 'avc1' };
const AUDIO: TrackDef = { tid: 2, timescale: 48_000, handler: 'soun', entry: 'mp4a' };

function hdlrBox(handler: string): Buffer {
  // vf(4) + pre_defined(4) + handler_type(4) + reserved(12) + name("\0")
  return fbox('hdlr', 0, 0, u32(0), Buffer.from(handler, 'latin1'), Buffer.alloc(12), Buffer.from([0]));
}

/** mux.js 风格 init moov：mvhd + 每轨 trak + mvex(需要被丢弃) */
function initSegment(movieTimescale = 1000, defs: TrackDef[] = [VIDEO, AUDIO]): Buffer {
  const ftyp = box('ftyp', Buffer.from('isom\0\0\0\0isomavc1', 'latin1'));
  const mvhd = fbox(
    'mvhd',
    0,
    0,
    u32(0),
    u32(0),
    u32(movieTimescale),
    u32(0), // duration 占位
    u32(0x00010000),
    Buffer.alloc(2 + 2 + 8 + 36 + 24), // volume, reserved, matrix, pre_defined
    u32(1) // next_track_ID 占位
  );
  const traks = defs.map((d) => {
    const tkhd = fbox(
      'tkhd',
      0, // v0：track_ID 在 payload+12，duration 在 payload+20
      0,
      u32(0),
      u32(0),
      u32(d.tid),
      u32(0),
      u32(0), // duration 占位
      Buffer.alloc(8 + 2 + 2 + 2 + 2 + 36 + 4 + 4)
    );
    const mdhd = fbox('mdhd', 0, 0, u32(0), u32(0), u32(d.timescale), u32(0), Buffer.alloc(4));
    const stsd = fbox('stsd', 0, 0, u32(1), box(d.entry, Buffer.alloc(8)));
    const mediaHeader =
      d.handler === 'vide'
        ? fbox('vmhd', 0, 1, u32(0), Buffer.alloc(8))
        : fbox('smhd', 0, 0, u32(0), u32(0));
    const dinf = box('dinf', fbox('dref', 0, 0, u32(1), fbox('url ', 0, 1)));
    const minf = box('minf', mediaHeader, dinf, box('stbl', stsd));
    const mdia = box('mdia', mdhd, hdlrBox(d.handler), minf);
    return box('trak', tkhd, mdia);
  });
  const mvex = box(
    'mvex',
    ...defs.map((d) => fbox('trex', 0, 0, u32(d.tid), u32(1), u32(0), u32(0), u32(0)))
  );
  const moov = box('moov', mvhd, ...traks, mvex);
  return Buffer.concat([ftyp, moov]);
}

interface SampleSpec {
  dur: number;
  size: number;
  /** 样本标志位：bit 0x10000 = sample_is_non_sync_sample */
  flags: number;
  /** 组合时间偏移（trun 0x800），绝对值 */
  cto?: number;
}

interface MoofSpec {
  seq: number;
  video: SampleSpec[];
  audio: SampleSpec[];
  /** tfhd：true=default-base-is-moof；false=mux.js 的「首个 traf 以 moof 起点、后续以 tfd 末尾」 */
  useDefaultBase: boolean;
  /** 视频每个样本的填充字节基值（样本 i 填 fill + i） */
  videoFill: number;
  audioFill: number;
}

/** 构造一个 moof + 紧随其后的 mdat；返回 moof+mdat 拼接缓冲与其 payload 字节 */
function makeFragment(spec: MoofSpec): { bytes: Buffer; payload: Buffer } {
  const videoBytes = spec.video.reduce((n, s) => n + s.size, 0);
  const audioBytes = spec.audio.reduce((n, s) => n + s.size, 0);
  const payload = Buffer.alloc(videoBytes + audioBytes);
  {
    let o = 0;
    spec.video.forEach((s, i) => {
      payload.fill((spec.videoFill + i) & 0xff, o, o + s.size);
      o += s.size;
    });
    spec.audio.forEach((s, i) => {
      payload.fill((spec.audioFill + i) & 0xff, o, o + s.size);
      o += s.size;
    });
  }

  const buildTrun = (flags: number, samples: SampleSpec[], dataOffset: number, firstFlags: number) =>
    fbox(
      'trun',
      0,
      flags,
      u32(samples.length),
      u32(dataOffset),
      ...(flags & 0x4 ? [u32(firstFlags)] : []),
      ...samples.flatMap((s) => [
        u32(s.dur),
        u32(s.size),
        u32(s.flags),
        ...(flags & 0x800 ? [i32(s.cto ?? 0)] : []),
      ])
    );

  const videoFlags = 0x1 | 0x4 | 0x100 | 0x200 | 0x400 | 0x800; // 各字段齐全
  const audioFlags = 0x1 | 0x100 | 0x200 | 0x400; // 不带 cto
  const build = (vOff: number, aOff: number, tfFlags: number) => {
    const trafV = box(
      'traf',
      fbox('tfhd', 0, tfFlags, u32(VIDEO.tid)),
      fbox('tfdt', 1, 0, u64(0)),
      buildTrun(videoFlags, spec.video, vOff, spec.video[0].flags)
    );
    const trafA = box(
      'traf',
      fbox('tfhd', 0, tfFlags, u32(AUDIO.tid)),
      fbox('tfdt', 1, 0, u64(0)),
      buildTrun(audioFlags, spec.audio, aOff, 0)
    );
    return box('moof', fbox('mfhd', 0, 0, u32(spec.seq)), trafV, trafA);
  };

  const tfFlags = spec.useDefaultBase ? 0x20000 : 0;
  const probe = build(0, 0, tfFlags);
  const moofLen = probe.length;
  // mdat 头 8 字节紧跟在 moof 之后
  const vOff = moofLen + 8;
  const aOff = spec.useDefaultBase ? moofLen + 8 + videoBytes : 0;
  const moof = build(vOff, aOff, tfFlags);
  const mdat = box('mdat', payload);
  const bytes = Buffer.concat([moof, mdat]);
  return { bytes, payload };
}

const VIDEO_NON_SYNC = 0x01010000;
const VIDEO_SYNC = 0x02000000;

// moof1：default-base-is-moof 布局；视频 3 个样本（首样本 sync）、带 cto；音频 2 个样本
const MOOF1: MoofSpec = {
  seq: 1,
  useDefaultBase: true,
  videoFill: 0xa1,
  audioFill: 0xb1,
  video: [
    { dur: 90_000, size: 4, flags: VIDEO_SYNC, cto: 0 },
    { dur: 90_000, size: 5, flags: VIDEO_NON_SYNC, cto: 3000 },
    { dur: 90_000, size: 6, flags: VIDEO_NON_SYNC, cto: 0 },
  ],
  audio: [
    { dur: 48_000, size: 10, flags: 0 },
    { dur: 48_000, size: 11, flags: 0 },
  ],
};

// moof2：mux.js 风格（无 default-base-is-moof）；视频 2 个样本，最后一个是非整时长；cto 含负值
const MOOF2: MoofSpec = {
  seq: 2,
  useDefaultBase: false,
  videoFill: 0xc1,
  audioFill: 0xd1,
  video: [
    { dur: 90_000, size: 3, flags: VIDEO_SYNC, cto: -1000 },
    { dur: 45_000, size: 7, flags: VIDEO_NON_SYNC, cto: 0 },
  ],
  audio: [{ dur: 48_000, size: 12, flags: 0 }],
};

function buildFmp4(): Buffer {
  const f1 = makeFragment(MOOF1);
  const f2 = makeFragment(MOOF2);
  return Buffer.concat([initSegment(1000), f1.bytes, f2.bytes]);
}

/** 普通 MP4（ftyp + moov + mdat），用于 isFragmentedMp4File 的否定用例 */
function buildPlainMp4(): Buffer {
  return Buffer.concat([initSegment(1000), box('mdat', Buffer.alloc(16, 0x5a))]);
}

/* —— 输出解析辅助 —— */

interface ParsedBox {
  type: string;
  pos: number;
  size: number;
  hdr: number;
}

function topBoxes(buf: Buffer, start = 0, end = buf.length): ParsedBox[] {
  const out: ParsedBox[] = [];
  let p = start;
  while (p + 8 <= end) {
    let size = buf.readUInt32BE(p);
    const type = buf.toString('latin1', p + 4, p + 8);
    let hdr = 8;
    if (size === 1) {
      size = Number(buf.readBigUInt64BE(p + 8));
      hdr = 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < hdr || p + size > end) break;
    out.push({ type, pos: p, size, hdr });
    p += size;
  }
  return out;
}

function childrenOf(buf: Buffer, parent: { pos: number; hdr: number; size: number }): ParsedBox[] {
  return topBoxes(buf, parent.pos + parent.hdr, parent.pos + parent.size);
}

interface ParsedTrack {
  tid: number;
  handler: string;
  tkhdDuration: number;
  mdhdDuration: number;
  stbl: Map<string, ParsedBox>;
}

interface ParsedMoov {
  mvhd: ParsedBox;
  mvhdDuration: number;
  nextTrackId: number;
  maxDuration: number;
  hasMvex: boolean;
  tracks: ParsedTrack[];
}

function parseMoov(out: Buffer): ParsedMoov {
  const top = topBoxes(out);
  const moov = top.find((b) => b.type === 'moov')!;
  const kids = childrenOf(out, moov);
  const mvhd = kids.find((b) => b.type === 'mvhd')!;
  const tracks: ParsedTrack[] = [];
  for (const trak of kids.filter((b) => b.type === 'trak')) {
    const tc = childrenOf(out, trak);
    const tkhd = tc.find((b) => b.type === 'tkhd')!;
    const mdia = tc.find((b) => b.type === 'mdia')!;
    const mdiaKids = childrenOf(out, mdia);
    const mdhd = mdiaKids.find((b) => b.type === 'mdhd')!;
    const hdlr = mdiaKids.find((b) => b.type === 'hdlr')!;
    const minf = mdiaKids.find((b) => b.type === 'minf')!;
    const stbl = childrenOf(out, minf).find((b) => b.type === 'stbl')!;
    const tables = new Map<string, ParsedBox>();
    for (const c of childrenOf(out, stbl)) tables.set(c.type, c);
    tracks.push({
      tid: out.readUInt32BE(tkhd.pos + tkhd.hdr + 12),
      handler: out.toString('latin1', hdlr.pos + hdlr.hdr + 8, hdlr.pos + hdlr.hdr + 12),
      tkhdDuration: out.readUInt32BE(tkhd.pos + tkhd.hdr + 20),
      mdhdDuration: out.readUInt32BE(mdhd.pos + mdhd.hdr + 16),
      stbl: tables,
    });
  }
  return {
    mvhd,
    mvhdDuration: out.readUInt32BE(mvhd.pos + mvhd.hdr + 16),
    nextTrackId: out.readUInt32BE(mvhd.pos + mvhd.hdr + 96),
    maxDuration: 0,
    hasMvex: kids.some((b) => b.type === 'mvex'),
    tracks,
  };
}

/** 从 stbl 还原每个样本的字节（验证 stsc/stsz/co64 能完整寻址） */
function extractSamples(out: Buffer, track: ParsedTrack, mdatPayloadStart: number, mdatPayloadEnd: number): Buffer[] {
  const t = track.stbl;
  const co64 = t.get('co64')!;
  const stsc = t.get('stsc')!;
  const stsz = t.get('stsz')!;
  const nChunks = out.readUInt32BE(co64.pos + co64.hdr + 4);
  const chunkOffsets: number[] = [];
  for (let i = 0; i < nChunks; i++) {
    const p = co64.pos + co64.hdr + 8 + i * 8;
    chunkOffsets.push(Number(out.readBigUInt64BE(p)));
  }
  const nStsc = out.readUInt32BE(stsc.pos + stsc.hdr + 4);
  const stscRuns: Array<{ firstChunk: number; spc: number }> = [];
  for (let i = 0; i < nStsc; i++) {
    const p = stsc.pos + stsc.hdr + 8 + i * 12;
    stscRuns.push({ firstChunk: out.readUInt32BE(p), spc: out.readUInt32BE(p + 4) });
  }
  const sampleSize = out.readUInt32BE(stsz.pos + stsz.hdr + 4);
  const nSamples = out.readUInt32BE(stsz.pos + stsz.hdr + 8);
  const sizeOf = (i: number) =>
    sampleSize !== 0 ? sampleSize : out.readUInt32BE(stsz.pos + stsz.hdr + 12 + i * 4);

  const samples: Buffer[] = [];
  for (let chunk = 1; chunk <= nChunks; chunk++) {
    let spc = stscRuns[0].spc;
    for (const r of stscRuns) if (r.firstChunk <= chunk) spc = r.spc;
    let off = chunkOffsets[chunk - 1];
    expect(off).toBeGreaterThanOrEqual(mdatPayloadStart);
    for (let k = 0; k < spc; k++) {
      const sz = sizeOf(samples.length);
      expect(off + sz).toBeLessThanOrEqual(mdatPayloadEnd);
      samples.push(Buffer.from(out.subarray(off, off + sz)));
      off += sz;
    }
  }
  expect(samples.length).toBe(nSamples);
  return samples;
}

function readPairs(out: Buffer, b: ParsedBox, signed = false): Array<[number, number]> {
  const n = out.readUInt32BE(b.pos + b.hdr + 4);
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) {
    const p = b.pos + b.hdr + 8 + i * 8;
    pairs.push([out.readUInt32BE(p), signed ? out.readInt32BE(p + 4) : out.readUInt32BE(p + 4)]);
  }
  return pairs;
}

let dir: string;

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mp4-indexer-'));
});

afterEach(async () => {
  await fsp.rm(dir, { recursive: true, force: true });
});

describe('isFragmentedMp4File', () => {
  it('ftyp + moov + moof/mdat 的分片文件判定为 true', async () => {
    const f = path.join(dir, 'frag.mp4');
    await fsp.writeFile(f, buildFmp4());
    expect(await isFragmentedMp4File(f)).toBe(true);
  });

  it('普通 MP4（ftyp + moov + mdat）判定为 false', async () => {
    const f = path.join(dir, 'plain.mp4');
    await fsp.writeFile(f, buildPlainMp4());
    expect(await isFragmentedMp4File(f)).toBe(false);
  });

  it('内容过短/非 MP4/文件不存在 一律返回 false', async () => {
    const tiny = path.join(dir, 'tiny.mp4');
    await fsp.writeFile(tiny, Buffer.from('FMP4'));
    expect(await isFragmentedMp4File(tiny)).toBe(false);
    expect(await isFragmentedMp4File(path.join(dir, 'nope.mp4'))).toBe(false);
  });
});

describe('indexFragmentedMp4', () => {
  it('把分片 fMP4 重写为 faststart 标准 MP4（ftyp + moov(stbl) + 单个 mdat）', async () => {
    const input = path.join(dir, 'in.mp4');
    const output = path.join(dir, 'out.mp4');
    const src = buildFmp4();
    await fsp.writeFile(input, src);

    const progress: Array<{ ratio: number; phase: string }> = [];
    const result = await indexFragmentedMp4(input, output, { onProgress: (p) => progress.push(p) });
    const out = await fsp.readFile(output);

    // 顶层只有 ftyp/moov/mdat；原来的 moof/mvex 都不复存在
    const top = topBoxes(out);
    expect(top.map((b) => b.type)).toEqual(['ftyp', 'moov', 'mdat']);
    const mdat = top[2];
    // ftyp 原样保留，moov 紧跟在 ftyp 后（faststart：索引在数据之前）
    expect(out.subarray(top[0].pos, top[0].pos + top[0].size).equals(src.subarray(0, top[0].size))).toBe(true);

    const moov = parseMoov(out);
    expect(moov.hasMvex).toBe(false);
    expect(moov.tracks.length).toBe(2);
    expect(moov.tracks.map((t) => t.handler)).toEqual(['vide', 'soun']);
    // 视频 5 个样本 × 90000×4 + 45000 = 405000 ticks = 4.5s；音频 3 × 48000 = 3s
    expect(moov.mvhdDuration).toBe(4500);
    expect(moov.nextTrackId).toBe(3);
    expect(moov.tracks[0].mdhdDuration).toBe(405_000);
    expect(moov.tracks[0].tkhdDuration).toBe(4500);
    expect(moov.tracks[1].mdhdDuration).toBe(144_000);
    expect(moov.tracks[1].tkhdDuration).toBe(3000);

    // —— 视频轨 ——
    const v = moov.tracks[0].stbl;
    expect(v.has('stsd')).toBe(true);
    expect(v.has('stts')).toBe(true);
    expect(v.has('ctts')).toBe(true);
    expect(v.has('stsc')).toBe(true);
    expect(v.has('stsz')).toBe(true);
    expect(v.has('co64')).toBe(true);
    expect(v.has('stss')).toBe(true);
    // stsd 单条 avc1
    const stsd = v.get('stsd')!;
    expect(out.readUInt32BE(stsd.pos + stsd.hdr + 4)).toBe(1);
    expect(out.toString('latin1', stsd.pos + stsd.hdr + 8 + 4, stsd.pos + stsd.hdr + 8 + 8)).toBe('avc1');
    // stts 跨 moof 合并游程：4×90000 + 1×45000
    expect(readPairs(out, v.get('stts')!)).toEqual([
      [4, 90_000],
      [1, 45_000],
    ]);
    // ctts 含负值 → version 1（有符号）
    const ctts = v.get('ctts')!;
    expect(out[ctts.pos + ctts.hdr]).toBe(1);
    expect(readPairs(out, ctts, true)).toEqual([
      [1, 0],
      [1, 3000],
      [1, 0],
      [1, -1000],
      [1, 0],
    ]);
    // stsc：两个 chunk（各对应一个 mdat），样本数分别 3 与 2
    const stsc = v.get('stsc')!;
    const stscRuns: Array<[number, number, number]> = [];
    for (let i = 0; i < out.readUInt32BE(stsc.pos + stsc.hdr + 4); i++) {
      const p = stsc.pos + stsc.hdr + 8 + i * 12;
      stscRuns.push([out.readUInt32BE(p), out.readUInt32BE(p + 4), out.readUInt32BE(p + 8)]);
    }
    expect(stscRuns).toEqual([
      [1, 3, 1],
      [2, 2, 1],
    ]);
    // stsz 逐样本大小
    const stsz = v.get('stsz')!;
    expect(out.readUInt32BE(stsz.pos + stsz.hdr + 4)).toBe(0);
    expect(out.readUInt32BE(stsz.pos + stsz.hdr + 8)).toBe(5);
    const sizes = [0, 1, 2, 3, 4].map((i) => out.readUInt32BE(stsz.pos + stsz.hdr + 12 + i * 4));
    expect(sizes).toEqual([4, 5, 6, 3, 7]);
    // stss：sync 样本为第 1、第 4（1-based）
    const stss = v.get('stss')!;
    expect(out.readUInt32BE(stss.pos + stss.hdr + 4)).toBe(2);
    expect([0, 1].map((i) => out.readUInt32BE(stss.pos + stss.hdr + 8 + i * 4))).toEqual([1, 4]);

    // —— 音频轨：无 ctts / 无 stss ——
    const a = moov.tracks[1].stbl;
    expect(a.has('ctts')).toBe(false);
    expect(a.has('stss')).toBe(false);
    expect(readPairs(out, a.get('stts')!)).toEqual([[3, 48_000]]);

    // —— 数据完整性：按 stbl 还原出的样本字节与输入完全一致 ——
    const payloadStart = mdat.pos + mdat.hdr;
    const payloadEnd = mdat.pos + mdat.size;
    const vSamples = extractSamples(out, moov.tracks[0], payloadStart, payloadEnd);
    const aSamples = extractSamples(out, moov.tracks[1], payloadStart, payloadEnd);
    const expectBytes = (fill: number, size: number) => Buffer.alloc(size, fill);
    expect(vSamples).toEqual([
      expectBytes(0xa1, 4),
      expectBytes(0xa2, 5),
      expectBytes(0xa3, 6),
      expectBytes(0xc1, 3),
      expectBytes(0xc2, 7),
    ]);
    expect(aSamples).toEqual([expectBytes(0xb1, 10), expectBytes(0xb2, 11), expectBytes(0xd1, 12)]);

    // co64 首样本偏移 = mdat payload 起点（faststart）；第二 chunk 在第一个 mdat 负载之后
    const co64 = v.get('co64')!;
    const second = Number(out.readBigUInt64BE(co64.pos + co64.hdr + 8 + 8));
    expect(second).toBe(payloadStart + 4 + 5 + 6 + 10 + 11);

    // 返回值
    expect(result.moofCount).toBe(2);
    expect(result.mdatCount).toBe(2);
    expect(result.durationSeconds).toBeCloseTo(4.5, 6);
    expect(result.tracks).toEqual([
      { timescale: 90_000, samples: 5, handler: 'vide' },
      { timescale: 48_000, samples: 3, handler: 'soun' },
    ]);
    expect(result.outputBytes).toBe(out.length);
    expect(result.inputBytes).toBe(src.length);

    // 进度：scan → write，最后到 1
    expect(progress.some((p) => p.phase === 'scan')).toBe(true);
    expect(progress.some((p) => p.phase === 'write')).toBe(true);
    expect(progress[progress.length - 1].ratio).toBeCloseTo(1, 6);

    // 临时文件不残留
    await expect(fsp.access(`${output}.tmp`)).rejects.toThrow();
  });

  it('全部 cto 非零且为正时 ctts 用 version 0（无符号）', async () => {
    const input = path.join(dir, 'pos.mp4');
    const output = path.join(dir, 'pos-out.mp4');
    const positive: MoofSpec = {
      ...MOOF1,
      video: [
        { dur: 90_000, size: 4, flags: VIDEO_SYNC, cto: 1000 },
        { dur: 90_000, size: 5, flags: VIDEO_NON_SYNC, cto: 2000 },
      ],
    };
    const f1 = makeFragment(positive);
    const f2 = makeFragment({ ...MOOF2, video: [{ dur: 90_000, size: 3, flags: VIDEO_SYNC, cto: 500 }] });
    await fsp.writeFile(input, Buffer.concat([initSegment(), f1.bytes, f2.bytes]));
    await indexFragmentedMp4(input, output);
    const out = await fsp.readFile(output);
    const moov = parseMoov(out);
    const ctts = moov.tracks[0].stbl.get('ctts')!;
    expect(out[ctts.pos + ctts.hdr]).toBe(0);
    expect(readPairs(out, ctts, false)).toEqual([
      [1, 1000],
      [1, 2000],
      [1, 500],
    ]);
  });

  it('末尾带残缺数据（下载中断的残片）时容忍并正常产出', async () => {
    const input = path.join(dir, 'tail.mp4');
    const output = path.join(dir, 'tail-out.mp4');
    const f1 = makeFragment(MOOF1);
    const f2 = makeFragment(MOOF2);
    // 最后一个 mdat 砍掉一半：该分片扫描时被丢弃，前面的分片仍可用
    const truncated = f2.bytes.subarray(0, f2.bytes.length - 10);
    await fsp.writeFile(input, Buffer.concat([initSegment(), f1.bytes, truncated]));
    const result = await indexFragmentedMp4(input, output);
    expect(result.tracks[0].samples).toBe(3);
    expect(result.tracks[1].samples).toBe(2);
    const out = await fsp.readFile(output);
    expect(topBoxes(out).map((b) => b.type)).toEqual(['ftyp', 'moov', 'mdat']);
  });

  it('输入不是 fMP4（缺少 moof）时抛错且不留下输出/tmp', async () => {
    const input = path.join(dir, 'plain.mp4');
    const output = path.join(dir, 'plain-out.mp4');
    await fsp.writeFile(input, buildPlainMp4());
    await expect(indexFragmentedMp4(input, output)).rejects.toThrow(/moof/);
    await expect(fsp.access(output)).rejects.toThrow();
    await expect(fsp.access(`${output}.tmp`)).rejects.toThrow();
  });

  it('已取消的 signal 立即抛错且不产出文件', async () => {
    const input = path.join(dir, 'abort.mp4');
    const output = path.join(dir, 'abort-out.mp4');
    await fsp.writeFile(input, buildFmp4());
    const ctrl = new AbortController();
    ctrl.abort(new Error('用户取消'));
    await expect(indexFragmentedMp4(input, output, { signal: ctrl.signal })).rejects.toThrow('用户取消');
    await expect(fsp.access(output)).rejects.toThrow();
    await expect(fsp.access(`${output}.tmp`)).rejects.toThrow();
    // 原文件未被改动
    expect((await fsp.readFile(input)).equals(buildFmp4())).toBe(true);
  });
});
