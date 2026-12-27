import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  cancelLibraryReindex,
  getLibraryReindexStatus,
  startLibraryReindex,
} from './library-reindex';

/* —— 最小 fMP4 构造（视频单轨，足够覆盖 fMP4 判定与索引化） —— */

const u32 = (v: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(v >>> 0, 0);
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

function tinyInit(): Buffer {
  const ftyp = box('ftyp', Buffer.from('isom\0\0\0\0isomavc1', 'latin1'));
  const mvhd = fbox(
    'mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(0),
    u32(0x00010000), Buffer.alloc(2 + 2 + 8 + 36 + 24), u32(2)
  );
  const tkhd = fbox(
    'tkhd', 0, 0, u32(0), u32(0), u32(1), u32(0), u32(0),
    Buffer.alloc(8 + 2 + 2 + 2 + 2 + 36 + 4 + 4)
  );
  const mdhd = fbox('mdhd', 0, 0, u32(0), u32(0), u32(90_000), u32(0), Buffer.alloc(4));
  const hdlr = fbox('hdlr', 0, 0, u32(0), Buffer.from('vide', 'latin1'), Buffer.alloc(12), Buffer.from([0]));
  const stsd = fbox('stsd', 0, 0, u32(1), box('avc1', Buffer.alloc(8)));
  const vmhd = fbox('vmhd', 0, 1, u32(0), Buffer.alloc(8));
  const dinf = box('dinf', fbox('dref', 0, 0, u32(1), fbox('url ', 0, 1)));
  const minf = box('minf', vmhd, dinf, box('stbl', stsd));
  const mdia = box('mdia', mdhd, hdlr, minf);
  const trak = box('trak', tkhd, mdia);
  const mvex = box('mvex', fbox('trex', 0, 0, u32(1), u32(1), u32(0), u32(0), u32(0)));
  return Buffer.concat([ftyp, box('moov', mvhd, trak, mvex)]);
}

/** 一个 moof + mdat：3 个样本（2+3+4 字节），首样本 sync */
function tinyFragment(seq: number, fill: number): Buffer {
  const payload = Buffer.concat([
    Buffer.alloc(2, fill),
    Buffer.alloc(3, fill + 1),
    Buffer.alloc(4, fill + 2),
  ]);
  const trunFlags = 0x1 | 0x4 | 0x100 | 0x200 | 0x400;
  const build = (dataOffset: number) =>
    box(
      'moof',
      fbox('mfhd', 0, 0, u32(seq)),
      box(
        'traf',
        fbox('tfhd', 0, 0x20000, u32(1)),
        fbox('tfdt', 1, 0, u64(0)),
        fbox(
          'trun', 0, trunFlags, u32(3), u32(dataOffset), u32(0x02000000),
          u32(90_000), u32(2), u32(0x01010000),
          u32(90_000), u32(3), u32(0x01010000),
          u32(90_000), u32(4), u32(0x01010000)
        )
      )
    );
  const moofLen = build(0).length;
  return Buffer.concat([build(moofLen + 8), box('mdat', payload)]);
}

function tinyFmp4(): Buffer {
  return Buffer.concat([tinyInit(), tinyFragment(1, 0x10), tinyFragment(2, 0x20)]);
}

function plainMp4(): Buffer {
  return Buffer.concat([tinyInit(), box('mdat', Buffer.alloc(9, 0x77))]);
}

function topTypes(buf: Buffer): string[] {
  const types: string[] = [];
  let p = 0;
  while (p + 8 <= buf.length) {
    const size = buf.readUInt32BE(p);
    if (size < 8 || p + size > buf.length) break;
    types.push(buf.toString('latin1', p + 4, p + 8));
    p += size;
  }
  return types;
}

let root = '';
let dataDir = '';
let fragPath = '';
let plainPath = '';

async function waitIdle(timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!getLibraryReindexStatus().running) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('等待索引重建结束超时');
}

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-reindex-root-'));
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lib-reindex-data-'));
  process.env.LIBRARY_ROOT = root;
  process.env.LIBRARY_DATA_DIR = dataDir;
  process.env.LIBRARY_MIN_FREE_GB = '0';
  // 存量样本：一集 fMP4 剧集 + 一部普通 MP4 电影
  const showDir = path.join(root, 'tv', '示例剧 (2024)');
  await fsp.mkdir(showDir, { recursive: true });
  await fsp.mkdir(path.join(root, 'movies'), { recursive: true });
  fragPath = path.join(showDir, '示例剧 S01E01.mp4');
  plainPath = path.join(root, 'movies', '普通电影 (2020).mp4');
  await fsp.writeFile(fragPath, tinyFmp4());
  await fsp.writeFile(plainPath, plainMp4());
  const g = globalThis as unknown as Record<string, unknown>;
  delete g['__libretv_library_index__'];
  delete g['__libretv_library_reindex__'];
});

afterEach(async () => {
  const g = globalThis as unknown as Record<string, unknown>;
  delete g['__libretv_library_index__'];
  delete g['__libretv_library_reindex__'];
  delete process.env.LIBRARY_ROOT;
  delete process.env.LIBRARY_DATA_DIR;
  delete process.env.LIBRARY_MIN_FREE_GB;
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
});

describe('library-reindex', () => {
  it('只改写 fMP4 存量文件为 faststart MP4，普通 MP4 跳过，mtime 保留，无临时文件残留', async () => {
    const oldTime = new Date('2024-05-06T07:08:09Z');
    await fsp.utimes(fragPath, oldTime, oldTime);

    const initial = startLibraryReindex();
    expect(initial.running).toBe(true);
    await waitIdle();

    const state = getLibraryReindexStatus();
    expect(state.running).toBe(false);
    expect(state.total).toBe(2);
    expect(state.done).toBe(2);
    expect(state.fixed).toBe(1);
    expect(state.skipped).toBe(1);
    expect(state.failed).toBe(0);
    expect(state.errors).toEqual([]);
    expect(state.startedAt).toBeTypeOf('number');
    expect(state.finishedAt).toBeTypeOf('number');

    // fMP4 已被重写为标准 faststart MP4
    const out = await fsp.readFile(fragPath);
    expect(topTypes(out)).toEqual(['ftyp', 'moov', 'mdat']);
    // 保留原 mtime（不打乱媒体库排序）
    const stat = await fsp.stat(fragPath);
    expect(Math.round(stat.mtimeMs)).toBe(Math.round(oldTime.getTime()));
    // 普通 MP4 原样未动
    expect((await fsp.readFile(plainPath)).equals(plainMp4())).toBe(true);
    // 临时文件清理干净
    const dirItems = await fsp.readdir(path.dirname(fragPath));
    expect(dirItems.filter((n) => n.includes('.reindex.'))).toEqual([]);
    // 原文件体积：输入比输出多两个 moof 头
    expect(out.length).toBeLessThan(tinyFmp4().length);

    // 再次触发：全部跳过，幂等
    startLibraryReindex();
    await waitIdle();
    const again = getLibraryReindexStatus();
    expect(again.fixed).toBe(0);
    expect(again.skipped).toBe(2);
    expect(again.failed).toBe(0);
  });

  it('未启用媒体库（缺少 LIBRARY_ROOT）时拒绝启动', () => {
    delete process.env.LIBRARY_ROOT;
    expect(() => startLibraryReindex()).toThrow(/未启用/);
    expect(getLibraryReindexStatus().running).toBe(false);
  });

  it('取消：立即中止并返回非运行态', async () => {
    const s = cancelLibraryReindex();
    expect(s.running).toBe(false);
  });
});
