import fs from 'node:fs';
import fsp from 'node:fs/promises';

/**
 * fMP4 → 标准 MP4 索引化（Node 运行时）。
 *
 * 背景（实测根因，2026-12-27）：
 *   入库下载器用 mux.js Transmuxer 转封装产出的文件是 **fragmented MP4**：
 *   `ftyp + moov(含 mvex) + 3280×(moof + mdat)`（音视频各自独立分片，moov 里没有 stbl 样本索引）。
 *   Chrome 的 <video>（FFmpegDemuxer）打开这种文件时拿不到样本索引，只能从头顺序扫描
 *   全部 moof/mdat 才能建立 seek 索引 —— 实测局域网打开一集 964MB 的剧集要 ~18 秒起播、
 *   发出 1400+ 个 Range 请求把整个文件扫一遍；外网（上行有限）必然表现为「播放不出来」。
 *   对照：手工放入的普通 MP4（moov 带 stbl）只需 3~5 个请求、<300ms 起播。
 *
 * 修复思路：
 *   把 fMP4 重写为一枚**标准的、faststart 的单 mdat MP4**：
 *     ftyp + moov(mvhd + 每轨 trak[stbl: stsd/stts(/ctts)/stsc/stsz/co64(/stss)] + 无 mvex) + mdat
 *   其中所有 mdat 负载（各 moof 的数据区）按原顺序拼接到一个 mdat 里，样本表用 co64 给出精确偏移。
 *   不能用「原文件头部 moov 改 free、尾部追加 moov」的原地补丁：那种文件里 free/mdat 分散交错，
 *   实测 Chrome 仍会全文件扫描（2700+ 次请求）；只有单一 mdat 的标准布局才恢复秒开。
 *
 * 实现约束：
 *   - 不整文件读入内存：输入按顶层盒流式扫描（moof 整盒读入解析，mdat 只记范围），
 *     输出按 8MB 分块拷贝；容器内存上限 768MB，电影可达 2~3 小时、数十万样本；
 *   - 输入输出不同文件：先写 `<output>.tmp` 再 rename，失败不残留半截成果；
 *   - 进度回调 `onProgress(0..1)` 由调用方转成任务进度（页面可见「正在整理索引」）。
 *
 * 参考：ISO/IEC 14496-12（box 结构、stbl 样本表、trun/tfhd/tfdt）。
 */

/** 单次读取/拷贝块大小（8MB） */
const CHUNK = 8 * 1024 * 1024;
/** 顶层扫描时一次读入的头部缓冲（fMP4 单个 moof 远小于此值；超出则按需单独读取） */
const SCAN_BUF = 1024 * 1024;
/** u32 写 64 位偏移时，超过此阈值改用 64 位 largesize mdat 头 */
const MDAT_32BIT_LIMIT = 0xfffffff0;

function fcc(buf: Buffer, off: number): string {
  return buf.toString('latin1', off, off + 4);
}

interface TopBox {
  type: string;
  /** 盒起始偏移（含头） */
  pos: number;
  /** 盒总长度（含头；unknown size 已按文件尾计算） */
  size: number;
  /** 头长度：8 或 16（largesize） */
  hdr: number;
}

function parseTopHeader(buf: Buffer, fileSize: number, pos: number): TopBox | null {
  if (pos + 8 > fileSize) return null;
  let size = buf.readUInt32BE(0);
  const type = fcc(buf, 4);
  let hdr = 8;
  if (size === 1) {
    if (pos + 16 > fileSize) return null;
    size = Number(buf.readBigUInt64BE(8));
    hdr = 16;
  } else if (size === 0) {
    size = fileSize - pos;
  }
  if (size < hdr || pos + size > fileSize) return null;
  return { type, pos, size, hdr };
}

interface ChildBox {
  type: string;
  /** 盒起始偏移（相对传入的缓冲起点） */
  pos: number;
  /** 盒总长度 */
  size: number;
  /** 头长度 */
  hdr: number;
}

function childBoxes(buf: Buffer, start: number, end: number): ChildBox[] {
  const out: ChildBox[] = [];
  let p = start;
  while (p + 8 <= end) {
    let size = buf.readUInt32BE(p);
    const type = fcc(buf, p + 4);
    let hdr = 8;
    if (size === 1) {
      if (p + 16 > end) break;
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

/** 把多段写入一个盒（size + type + payloads） */
function box(type: string, parts: Buffer[]): Buffer {
  let len = 8;
  for (const p of parts) len += p.length;
  const out = Buffer.allocUnsafe(len);
  out.writeUInt32BE(len >>> 0, 0);
  out.write(type, 4, 'latin1');
  let o = 8;
  for (const p of parts) {
    p.copy(out, o);
    o += p.length;
  }
  return out;
}

function fullBox(type: string, version: number, flags: number, parts: Buffer[]): Buffer {
  const vf = Buffer.alloc(4);
  vf[0] = version;
  vf.writeUIntBE(flags, 1, 3);
  return box(type, [vf, ...parts]);
}

function u32(v: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(v >>> 0, 0);
  return b;
}

function u32arr(arr: number[]): Buffer {
  const b = Buffer.allocUnsafe(arr.length * 4);
  for (let i = 0; i < arr.length; i++) b.writeUInt32BE(arr[i] >>> 0, i * 4);
  return b;
}

function u64arr(arr: number[]): Buffer {
  const b = Buffer.allocUnsafe(arr.length * 8);
  for (let i = 0; i < arr.length; i++) b.writeBigUInt64BE(BigInt(arr[i]), i * 8);
  return b;
}

interface Sample {
  /** 在输入文件中的绝对偏移 */
  off: number;
  size: number;
  dur: number;
  /** 组合时间偏移（B 帧重排；trun 0x800） */
  cto: number;
  sync: boolean;
  /** 所属 mdat 在 mdat 列表中的下标 */
  mdatIndex: number;
}

interface TrackInfo {
  tid: number;
  handler: string;
  /** 媒体 timescale（mdhd） */
  timescale: number;
  tkhdRaw: Buffer;
  mdhdRaw: Buffer;
  hdlrRaw: Buffer;
  /** vmhd/smhd/dinf 原始盒 */
  mediaHeader: Buffer;
  dinf: Buffer;
  stsdEntry: Buffer;
  samples: Sample[];
}

interface MdatRange {
  /** 输入文件中的 payload 起点/终点 */
  oldStart: number;
  oldEnd: number;
  /** 输出 mdat payload 内的相对起点 */
  newStart: number;
}

export interface IndexMp4Progress {
  /** 0..1 总体进度（扫描 0~0.6，写出 0.6~1） */
  ratio: number;
  /** 阶段：scan（解析样本） / write（写出） */
  phase: 'scan' | 'write';
}

export interface IndexMp4Options {
  onProgress?: (p: IndexMp4Progress) => void;
  signal?: AbortSignal;
}

export interface IndexMp4Result {
  inputBytes: number;
  outputBytes: number;
  moofCount: number;
  mdatCount: number;
  tracks: Array<{ timescale: number; samples: number; handler: string }>;
  /** 总时长（秒，按最长轨计） */
  durationSeconds: number;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const reason = signal.reason;
    throw new Error(reason instanceof Error ? reason.message : '任务已取消');
  }
}

/**
 * 让出事件循环：索引化用的是同步文件读写（fs.readSync/writeSync），
 * 若一路同步跑完，单集 1GB 会把整个 Node 进程卡住 ~10 秒（期间所有 HTTP 请求、播放流全部无响应）。
 * 在扫描/拷贝循环中周期性 await 一次，把 CPU/IO 切片还给其它请求。
 */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** 同步读指定区间（fd 已打开）；处理短读 */
function readExact(fd: number, buf: Buffer, len: number, pos: number): number {
  let got = 0;
  while (got < len) {
    const n = fs.readSync(fd, buf, got, len - got, pos + got);
    if (n <= 0) break;
    got += n;
  }
  return got;
}

/** 写满区间（处理短写） */
function writeExact(fd: number, buf: Buffer, len: number, pos: number): void {
  let done = 0;
  while (done < len) {
    const n = fs.writeSync(fd, buf, done, len - done, pos + done);
    if (n <= 0) throw new Error('写入索引化 MP4 失败：短写');
    done += n;
  }
}

/**
 * 判断文件是否为「可分片 fMP4」（ftyp + moov + 至少一个 moof）。
 * 只看开头少量字节，供存量修复扫描与播放前检查用；非 mp4 / 普通 mp4 返回 false。
 */
export async function isFragmentedMp4File(file: string): Promise<boolean> {
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(file, 'r');
    const stat = await fh.stat();
    const headLen = Math.min(4096, stat.size);
    const buf = Buffer.alloc(headLen);
    await fh.read(buf, 0, headLen, 0);
    let pos = 0;
    let seenMoov = false;
    while (pos + 8 <= headLen) {
      const b = parseTopHeader(buf.subarray(pos), stat.size, pos);
      if (!b) break;
      if (b.type === 'moof') return seenMoov;
      if (b.type === 'moov') seenMoov = true;
      // 普通 mp4：moov 后紧跟 mdat/free 且无 moof → 不是分片
      if (seenMoov && (b.type === 'mdat' || b.type === 'free')) return false;
      pos += b.size;
    }
    return false;
  } catch {
    return false;
  } finally {
    await fh?.close().catch(() => {});
  }
}

/**
 * 把 fMP4 索引化为标准 faststart MP4。
 * 输入：`inputFile`（mux.js 的 fMP4，允许带部分下载时已存在的尾部残缺数据——遇到非法盒即停止扫描）；
 * 输出：`outputFile`（先写 `${outputFile}.tmp` 再原子改名）。
 */
export async function indexFragmentedMp4(
  inputFile: string,
  outputFile: string,
  opts?: IndexMp4Options
): Promise<IndexMp4Result> {
  const fd = fs.openSync(inputFile, 'r');
  try {
    const fileSize = fs.fstatSync(fd).size;
    const scanBuf = Buffer.allocUnsafe(SCAN_BUF);
    const readScan = () => readExact(fd, scanBuf, Math.min(SCAN_BUF, fileSize), 0);

    // ---- 1) 顶层盒扫描：找出 ftyp / init moov / 所有 moof 与 mdat ----
    const top: TopBox[] = [];
    {
      let pos = 0;
      let cachedPos = -1;
      while (pos + 8 <= fileSize) {
        throwIfAborted(opts?.signal);
        if (top.length % 256 === 0) await yieldToEventLoop();
        let boxBuf: Buffer;
        if (pos + 16 <= SCAN_BUF) {
          if (cachedPos !== 0) {
            readScan();
            cachedPos = 0;
          }
          boxBuf = scanBuf.subarray(pos);
        } else {
          const small = Buffer.allocUnsafe(16);
          const n = readExact(fd, small, Math.min(16, fileSize - pos), pos);
          if (n < 8) break;
          boxBuf = small;
        }
        const bh = parseTopHeader(boxBuf, fileSize, pos);
        if (!bh) break;
        top.push(bh);
        pos += bh.size;
      }
    }

    const ftypBox = top.find((b) => b.type === 'ftyp');
    const moovBox = top.find((b) => b.type === 'moov');
    if (!moovBox) throw new Error('不是有效的 fMP4：缺少 moov');
    if (!top.some((b) => b.type === 'moof')) {
      // 没有 moof：可能已经是普通 mp4（调用方应先判断 isFragmentedMp4File），直接报错
      throw new Error('不是分片 fMP4：缺少 moof');
    }

    const ftyp = Buffer.allocUnsafe(ftypBox ? ftypBox.size : 0);
    if (ftypBox) readExact(fd, ftyp, ftypBox.size, ftypBox.pos);

    // 读入 init moov（通常 ~1KB；异常大也允许）
    const initMoov = Buffer.allocUnsafe(moovBox.size);
    readExact(fd, initMoov, moovBox.size, moovBox.pos);

    // ---- 2) 解析 init moov：mvhd + 每轨基础信息（不含样本表） ----
    let mvhdRaw: Buffer | null = null;
    const tracks: TrackInfo[] = [];
    for (const k of childBoxes(initMoov, 8, initMoov.length)) {
      if (k.type === 'mvhd') {
        mvhdRaw = Buffer.from(initMoov.subarray(k.pos, k.pos + k.size));
        continue;
      }
      if (k.type !== 'trak') continue;
      let tkhdRaw: Buffer | null = null;
      let mdhdRaw: Buffer | null = null;
      let hdlrRaw: Buffer | null = null;
      let vmhd: Buffer | null = null;
      let smhd: Buffer | null = null;
      let dinf: Buffer | null = null;
      let stsdEntry: Buffer | null = null;
      let tid = 0;
      let timescale = 0;
      let handler = '';
      for (const c of childBoxes(initMoov, k.pos + 8, k.pos + k.size)) {
        if (c.type === 'tkhd') {
          tkhdRaw = Buffer.from(initMoov.subarray(c.pos, c.pos + c.size));
          // tkhd track_ID：v0 在 payload+12，v1 在 payload+20（多出 64 位 creation/modification time）
          const tv = initMoov[c.pos + c.hdr];
          tid = initMoov.readUInt32BE(c.pos + c.hdr + (tv === 1 ? 20 : 12));
        } else if (c.type === 'mdia') {
          for (const d of childBoxes(initMoov, c.pos + 8, c.pos + c.size)) {
            if (d.type === 'mdhd') {
              mdhdRaw = Buffer.from(initMoov.subarray(d.pos, d.pos + d.size));
              const v = initMoov[d.pos + d.hdr];
              timescale = initMoov.readUInt32BE(d.pos + d.hdr + (v === 1 ? 20 : 12));
            } else if (d.type === 'hdlr') {
              hdlrRaw = Buffer.from(initMoov.subarray(d.pos, d.pos + d.size));
              handler = initMoov.toString('latin1', d.pos + d.hdr + 8, d.pos + d.hdr + 12);
            } else if (d.type === 'minf') {
              for (const e of childBoxes(initMoov, d.pos + 8, d.pos + d.size)) {
                if (e.type === 'vmhd') vmhd = Buffer.from(initMoov.subarray(e.pos, e.pos + e.size));
                else if (e.type === 'smhd') smhd = Buffer.from(initMoov.subarray(e.pos, e.pos + e.size));
                else if (e.type === 'dinf') dinf = Buffer.from(initMoov.subarray(e.pos, e.pos + e.size));
                else if (e.type === 'stbl') {
                  for (const f of childBoxes(initMoov, e.pos + 8, e.pos + e.size)) {
                    if (f.type === 'stsd') {
                      // stsd: version/flags(4) + entry_count(4) + entries
                      const es = f.pos + f.hdr + 8;
                      const esz = initMoov.readUInt32BE(es);
                      stsdEntry = Buffer.from(initMoov.subarray(es, es + esz));
                    }
                  }
                }
              }
            }
          }
        }
      }
      if (!tkhdRaw || !mdhdRaw || !hdlrRaw || !stsdEntry || !timescale) continue;
      tracks.push({
        tid,
        handler,
        timescale,
        tkhdRaw,
        mdhdRaw,
        hdlrRaw,
        mediaHeader: (vmhd || smhd || Buffer.alloc(0)) as Buffer,
        dinf: dinf || Buffer.alloc(0),
        stsdEntry,
        samples: [],
      });
    }
    if (!mvhdRaw || tracks.length === 0) throw new Error('fMP4 的 moov 缺少必要轨道信息');
    const trackByTid = new Map<number, TrackInfo>();
    for (const t of tracks) trackByTid.set(t.tid, t);

    // ---- 3) 扫描所有 moof：按轨采集样本表 ----
    const mdats: MdatRange[] = [];
    let payloadTotal = 0;
    let moofCount = 0;
    for (const b of top) {
      if (b.type !== 'mdat') continue;
      const oldStart = b.pos + b.hdr;
      const oldEnd = b.pos + b.size;
      mdats.push({ oldStart, oldEnd, newStart: payloadTotal });
      payloadTotal += oldEnd - oldStart;
    }
    if (mdats.length === 0) throw new Error('fMP4 中没有 mdat 数据');

    // 二分定位样本所在 mdat：样本偏移必然落在某个 mdat payload 内
    const mdatIndexFromOffset = (offset: number): number => {
      let lo = 0;
      let hi = mdats.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (mdats[mid].oldStart <= offset) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    };

    const moofs = top.filter((b) => b.type === 'moof');
    const totalMoofs = moofs.length;
    for (let mi = 0; mi < totalMoofs; mi++) {
      throwIfAborted(opts?.signal);
      const mb = moofs[mi];
      const moof = Buffer.allocUnsafe(mb.size);
      readExact(fd, moof, mb.size, mb.pos);
      // 本 moof 之前各轨的样本数：末尾残缺分片回滚用
      const beforeCounts = tracks.map((t) => t.samples.length);
      let truncated = false;
      let trafBase = mb.pos;
      for (const mf of childBoxes(moof, 8, moof.length)) {
        if (mf.type !== 'traf') continue;
        let tfhd: ChildBox | null = null;
        const truns: ChildBox[] = [];
        for (const t of childBoxes(moof, mf.pos + 8, mf.pos + mf.size)) {
          if (t.type === 'tfhd') tfhd = t;
          else if (t.type === 'trun') truns.push(t);
        }
        if (!tfhd) continue;
        const tfp = tfhd.pos + tfhd.hdr;
        const tfFlags = moof.readUInt32BE(tfp) & 0xffffff;
        const tid = moof.readUInt32BE(tfp + 4);
        let q = tfp + 8;
        // 基准偏移（ISO 14496-12 §8.8.7.2）：
        //   base-data-offset-present → 显式 64 位偏移；default-base-is-moof → moof 起点；
        //   都没有时：该 moof 的第一个 traf 以 moof 起点为基准，后续 traf 以前一 traf 数据末尾为基准（mux.js 实际布局）
        let base = tfFlags & 0x20000 ? mb.pos : trafBase;
        if (tfFlags & 0x1) {
          base = Number(moof.readBigUInt64BE(q));
          q += 8;
        }
        if (tfFlags & 0x2) q += 4; // sample_description_index
        let defDur = 0;
        let defSize = 0;
        let defFlags = 0;
        if (tfFlags & 0x8) {
          defDur = moof.readUInt32BE(q);
          q += 4;
        }
        if (tfFlags & 0x10) {
          defSize = moof.readUInt32BE(q);
          q += 4;
        }
        if (tfFlags & 0x20) {
          defFlags = moof.readUInt32BE(q);
          q += 4;
        }
        const track = trackByTid.get(tid);
        if (!track) continue; // 未知轨道：跳过（其 mdat 数据仍会原样拷入新 mdat，不影响其它轨）
        for (const run of truns) {
          const rp = run.pos + run.hdr;
          const tFlags = moof.readUInt32BE(rp) & 0xffffff;
          const count = moof.readUInt32BE(rp + 4);
          let x = rp + 8;
          let dataOffset = 0;
          let firstFlags = 0;
          if (tFlags & 0x1) {
            dataOffset = moof.readUInt32BE(x);
            x += 4;
          }
          if (tFlags & 0x4) {
            firstFlags = moof.readUInt32BE(x);
            x += 4;
          }
          let cur = base + dataOffset;
          const samples = track.samples;
          for (let i = 0; i < count; i++) {
            let dur = defDur;
            let size = defSize;
            let flags = defFlags;
            let cto = 0;
            if (tFlags & 0x100) {
              dur = moof.readUInt32BE(x);
              x += 4;
            }
            if (tFlags & 0x200) {
              size = moof.readUInt32BE(x);
              x += 4;
            }
            if (tFlags & 0x400) {
              flags = moof.readUInt32BE(x);
              x += 4;
            }
            if (tFlags & 0x800) {
              cto = moof.readInt32BE(x);
              x += 4;
            }
            if (i === 0 && tFlags & 0x4) flags = firstFlags;
            // 样本必须完整落在某个已扫描到的 mdat 负载内；越界说明该分片的 mdat 不完整
            // （下载中断留下的残缺尾部）→ 标记本 moof 作废并停止扫描后续分片
            const mdatIndex = mdatIndexFromOffset(cur);
            const m = mdats[mdatIndex];
            if (!m || cur < m.oldStart || cur + size > m.oldEnd || size <= 0) {
              truncated = true;
              break;
            }
            // sample_flags: bit 0x10000 = sample_is_non_sync_sample，置位表示非关键帧（不可 seek 落点）
            const sync = (flags & 0x10000) === 0;
            samples.push({ off: cur, size, dur, cto, sync, mdatIndex });
            cur += size;
          }
          if (truncated) break;
          trafBase = cur;
        }
        if (truncated) break;
      }
      if (truncated) {
        tracks.forEach((t, idx) => {
          t.samples.length = beforeCounts[idx];
        });
        console.warn(`[LibreTV] fMP4 末尾分片不完整，已忽略其余 ${totalMoofs - mi} 个 moof（文件可能下载不完整）`);
        break;
      }
      moofCount += 1;
      if (mi % 64 === 0) {
        if (opts?.onProgress) {
          opts.onProgress({ ratio: ((mi + 1) / totalMoofs) * 0.6, phase: 'scan' });
        }
        await yieldToEventLoop();
      }
      if (opts?.onProgress && mi === totalMoofs - 1) {
        opts.onProgress({ ratio: 0.6, phase: 'scan' });
      }
    }

    // ---- 4) 构建标准 moov（stbl 索引）----
    // 先按最长轨算总时长（movie timescale 取 90000 与源 mvhd 一致；若 mvhd 里给了 timescale 优先用之）
    const mvV = mvhdRaw[8];
    const movieTimescale = mvhdRaw.readUInt32BE(8 + (mvV === 1 ? 20 : 12)) || 90_000;
    let maxMovieDur = 0;
    const durInfo = new Map<number, { ticks: number; movieDur: number }>();
    let durationSeconds = 0;
    for (const tr of tracks) {
      let ticks = 0;
      for (const s of tr.samples) ticks += s.dur;
      const movieDur = Math.round((ticks / tr.timescale) * movieTimescale);
      durInfo.set(tr.tid, { ticks, movieDur });
      if (movieDur > maxMovieDur) maxMovieDur = movieDur;
      durationSeconds = Math.max(durationSeconds, ticks / tr.timescale);
    }

    // mvhd 补时长与 next_track_ID
    const mvhdCopy = Buffer.from(mvhdRaw);
    {
      const hdr = 8; // 盒头
      if (mvV === 0) {
        mvhdCopy.writeUInt32BE(maxMovieDur, hdr + 16);
        mvhdCopy.writeUInt32BE(tracks.length + 1, hdr + 96);
      } else {
        mvhdCopy.writeBigUInt64BE(BigInt(maxMovieDur), hdr + 24);
        // v1 mvhd：next_track_ID 在 payload 偏移 108（比 v0 多出的两个 64 位时间字段）
        mvhdCopy.writeUInt32BE(tracks.length + 1, hdr + 108);
      }
    }

    // mdat 头：输入总负载超过 32 位时用 64 位 largesize（16 字节头），否则常规 8 字节头
    const useLargeMdat = payloadTotal + 16 > MDAT_32BIT_LIMIT;
    const mdatHeaderLen = useLargeMdat ? 16 : 8;

    // 构建 moov（已知前缀长度后填入最终 co64 偏移；先算大小再填充）
    const buildMoov = (payloadBase: number): Buffer => {
      const trakBufs: Buffer[] = [];
      for (const tr of tracks) {
        const d = durInfo.get(tr.tid)!;
        // tkhd 时长（v0: hdr+20；v1: hdr+28）
        const tkhd = Buffer.from(tr.tkhdRaw);
        if (tkhd[8] === 0) tkhd.writeUInt32BE(d.movieDur, 8 + 20);
        else tkhd.writeBigUInt64BE(BigInt(d.movieDur), 8 + 28);
        // mdhd 时长
        const mdhd = Buffer.from(tr.mdhdRaw);
        if (mdhd[8] === 0) mdhd.writeUInt32BE(d.ticks, 8 + 16);
        else mdhd.writeBigUInt64BE(BigInt(d.ticks), 8 + 24);

        const samples = tr.samples;
        // stsd：只保留首个样本描述（mux.js 恒为单条 avc1/mp4a）
        const stsd = fullBox('stsd', 0, 0, [u32(1), tr.stsdEntry]);
        // stts：按 duration 游程压缩
        const sttsRuns: number[] = [];
        {
          let lastDur = -1;
          let cnt = 0;
          for (const s of samples) {
            if (s.dur === lastDur) cnt += 1;
            else {
              if (cnt > 0) sttsRuns.push(cnt, lastDur);
              lastDur = s.dur;
              cnt = 1;
            }
          }
          if (cnt > 0) sttsRuns.push(cnt, lastDur);
        }
        const stts = fullBox('stts', 0, 0, [u32(sttsRuns.length / 2), u32arr(sttsRuns)]);

        // ctts：只有存在非零组合偏移（B 帧）时才写；有负值则用 version 1（有符号）
        let ctts: Buffer | null = null;
        if (samples.some((s) => s.cto !== 0)) {
          const neg = samples.some((s) => s.cto < 0);
          const runs: number[] = [];
          {
            let lastCto = Number.MIN_SAFE_INTEGER;
            let cnt = 0;
            for (const s of samples) {
              if (s.cto === lastCto) cnt += 1;
              else {
                if (cnt > 0) runs.push(cnt, lastCto);
                lastCto = s.cto;
                cnt = 1;
              }
            }
            if (cnt > 0) runs.push(cnt, lastCto);
          }
          const body = Buffer.allocUnsafe((runs.length / 2) * 8);
          for (let i = 0; i < runs.length; i += 2) {
            body.writeUInt32BE(runs[i] >>> 0, (i / 2) * 8);
            if (neg) body.writeInt32BE(runs[i + 1], (i / 2) * 8 + 4);
            else body.writeUInt32BE(runs[i + 1] >>> 0, (i / 2) * 8 + 4);
          }
          ctts = fullBox('ctts', neg ? 1 : 0, 0, [u32(runs.length / 2), body]);
        }

        // 分块：同一 mdat 内物理连续的样本合并为一个 chunk
        const chunks: Array<{ first: number; count: number; off: number; mdatIndex: number }> = [];
        for (let i = 0; i < samples.length; ) {
          let j = i + 1;
          while (
            j < samples.length &&
            samples[j].mdatIndex === samples[i].mdatIndex &&
            samples[j].off === samples[j - 1].off + samples[j - 1].size
          ) {
            j += 1;
          }
          chunks.push({ first: i, count: j - i, off: samples[i].off, mdatIndex: samples[i].mdatIndex });
          i = j;
        }
        // stsc：按「每 chunk 样本数」游程压缩
        const stscRuns: number[] = [];
        for (let c = 0; c < chunks.length; c++) {
          const prev = stscRuns.length > 0 ? stscRuns[stscRuns.length - 2] : -1;
          if (prev !== chunks[c].count) stscRuns.push(c + 1, chunks[c].count, 1);
        }
        const stsc = fullBox('stsc', 0, 0, [u32(stscRuns.length / 3), u32arr(stscRuns)]);

        // stsz：逐样本大小（sample_size=0）
        const stsz = fullBox('stsz', 0, 0, [u32(0), u32(samples.length), u32arr(samples.map((s) => s.size))]);

        // co64：每个 chunk 的绝对文件偏移（输入偏移 → 输出偏移）
        const co64Offsets = chunks.map((c) => {
          const m = mdats[c.mdatIndex];
          return payloadBase + m.newStart + (c.off - m.oldStart);
        });
        const co64 = fullBox('co64', 0, 0, [u32(co64Offsets.length), u64arr(co64Offsets)]);

        // stss：视频轨关键帧表（1-based 样本序号）；音频轨不需要
        let stss: Buffer | null = null;
        if (tr.handler === 'vide') {
          const syncs: number[] = [];
          for (let i = 0; i < samples.length; i++) if (samples[i].sync) syncs.push(i + 1);
          stss = fullBox('stss', 0, 0, [u32(syncs.length), u32arr(syncs)]);
        }

        const stblParts: Buffer[] = [stsd, stts];
        if (ctts) stblParts.push(ctts);
        stblParts.push(stsc, stsz, co64);
        if (stss) stblParts.push(stss);
        const stbl = box('stbl', stblParts);
        const minfParts: Buffer[] = [];
        if (tr.mediaHeader.length > 0) minfParts.push(tr.mediaHeader);
        if (tr.dinf.length > 0) minfParts.push(tr.dinf);
        minfParts.push(stbl);
        const minf = box('minf', minfParts);
        const mdia = box('mdia', [mdhd, tr.hdlrRaw, minf]);
        trakBufs.push(box('trak', [tkhd, mdia]));
      }
      return box('moov', [mvhdCopy, ...trakBufs]);
    };

    // 两遍：先算 moov 大小（payloadBase=0），再填真实偏移
    const moovSize = buildMoov(0).length;
    const payloadBase = ftyp.length + moovSize + mdatHeaderLen;
    const moov = buildMoov(payloadBase);

    // ---- 5) 写出：ftyp + moov + 单个 mdat + 所有 mdat payload（顺序拼接）----
    const tmpFile = `${outputFile}.tmp`;
    let outFd: number | null = null;
    try {
      outFd = fs.openSync(tmpFile, 'w');
      let wpos = 0;
      writeExact(outFd, ftyp, ftyp.length, wpos);
      wpos += ftyp.length;
      writeExact(outFd, moov, moov.length, wpos);
      wpos += moov.length;
      // mdat 头
      const mdatHdr = Buffer.alloc(mdatHeaderLen);
      if (useLargeMdat) {
        mdatHdr.writeUInt32BE(1, 0);
        mdatHdr.write('mdat', 4, 'latin1');
        mdatHdr.writeBigUInt64BE(BigInt(payloadTotal + 16), 8);
      } else {
        mdatHdr.writeUInt32BE((payloadTotal + 8) >>> 0, 0);
        mdatHdr.write('mdat', 4, 'latin1');
      }
      writeExact(outFd, mdatHdr, mdatHeaderLen, wpos);
      wpos += mdatHeaderLen;

      const copyBuf = Buffer.allocUnsafe(CHUNK);
      let copied = 0;
      for (const m of mdats) {
        let p = m.oldStart;
        while (p < m.oldEnd) {
          throwIfAborted(opts?.signal);
          const n = Math.min(CHUNK, m.oldEnd - p);
          readExact(fd, copyBuf, n, p);
          writeExact(outFd, copyBuf, n, wpos);
          p += n;
          wpos += n;
          copied += n;
          if (opts?.onProgress) {
            opts.onProgress({ ratio: 0.6 + (copied / payloadTotal) * 0.4, phase: 'write' });
          }
          // 每拷完一个 8MB 块让出事件循环，避免长时间独占进程
          await yieldToEventLoop();
        }
      }
      fs.fsyncSync(outFd);
      fs.closeSync(outFd);
      outFd = null;
      await fsp.rename(tmpFile, outputFile);
    } catch (err) {
      if (outFd !== null) {
        try {
          fs.closeSync(outFd);
        } catch {
          /* 忽略 */
        }
      }
      await fsp.rm(tmpFile, { force: true }).catch(() => {});
      throw err;
    }

    return {
      inputBytes: fileSize,
      outputBytes: ftyp.length + moov.length + mdatHeaderLen + payloadTotal,
      moofCount,
      mdatCount: mdats.length,
      tracks: tracks.map((t) => ({ timescale: t.timescale, samples: t.samples.length, handler: t.handler })),
      durationSeconds,
    };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* 忽略 */
    }
  }
}
