import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { nodeToWebStream } from './web-stream';

let dir = '';
let file = '';

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'web-stream-'));
  file = path.join(dir, 'big.bin');
  // 8MB 文件：远超流内部高水位，用来验证背压不会一次性全部读入内存
  const buf = Buffer.allocUnsafe(8 * 1024 * 1024);
  for (let i = 0; i < buf.length; i++) buf[i] = i & 0xff;
  await fsp.writeFile(file, buf);
});

afterEach(async () => {
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
});

describe('nodeToWebStream', () => {
  it('完整读出全部字节且顺序正确', async () => {
    const rs = fs.createReadStream(file);
    const web = nodeToWebStream(rs);
    const reader = web.getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const total = chunks.reduce((n, c) => n + c.length, 0);
    expect(total).toBe(8 * 1024 * 1024);
    const all = Buffer.concat(chunks.map((c) => Buffer.from(c)));
    expect(all[0]).toBe(0);
    expect(all[1]).toBe(1);
    expect(all[255]).toBe(255);
    expect(all[all.length - 1]).toBe(255); // 8MB % 256 === 0 → 最后一个是 255
  });

  it('背压：消费缓慢时不会把整个大文件一次性读进内存（暂停 reader 后 pid 堆增长远小于文件）', async () => {
    const rs = fs.createReadStream(file, { highWaterMark: 64 * 1024 });
    let bytesRead = 0;
    rs.on('data', (c) => {
      bytesRead += c.length;
    });
    rs.pause();
    const web = nodeToWebStream(rs);
    const reader = web.getReader();
    // 只消费 1 个块后停住：底层读取不得继续把 8MB 全部读出来
    await reader.read();
    await new Promise((r) => setTimeout(r, 150));
    expect(bytesRead).toBeLessThan(1024 * 1024);
    await reader.cancel();
    await new Promise((r) => setTimeout(r, 50));
  });

  it('客户端断开（AbortSignal）时取消读取并销毁底层文件流', async () => {
    const rs = fs.createReadStream(file);
    const ctrl = new AbortController();
    const web = nodeToWebStream(rs, ctrl.signal);
    const reader = web.getReader();
    await reader.read(); // 先拉一块，确保流已开始读
    ctrl.abort();
    await new Promise((r) => setTimeout(r, 100));
    expect(rs.destroyed).toBe(true);
    // 后续再读应结束或抛错，不会一直挂着（AbortError/Premature close 都属正常终止）
    const next = await Promise.race([
      reader.read().then(
        (r) => (r.done ? 'done' : 'chunk'),
        () => 'error'
      ),
      new Promise((r) => setTimeout(() => r('timeout'), 500)),
    ]);
    expect(next).not.toBe('timeout');
  });
});
