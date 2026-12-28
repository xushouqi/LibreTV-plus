import type fs from 'node:fs';
import { Readable } from 'node:stream';

/**
 * 把 Node 可读流转换成带**背压**的 Web ReadableStream（供 NextResponse 响应体）。
 *
 * 为什么需要：直接 `nodeStream.on('data', c => controller.enqueue(c))` 没有任何背压——
 * <video> 用一个大 Range（例如 `bytes=0-` 整集 1.4GB）拉流时，浏览器消费不动，
 * 所有块都堆在 Node 内存里，很快撞上容器 768MB 内存上限被 OOM 杀掉
 * （2026-12-28 实测：每次播放 1GB+ 剧集都触发一次 OOM，容器重启导致重建进度丢失）。
 *
 * 这里直接用 Node 内置的 `Readable.toWeb()`：它内部按 web 流的 desiredSize
 * 暂停/恢复底层 Node 流（真正的背压），并且 web 流被 cancel 时会销毁底层文件流。
 * 另外挂上 `req.signal` 的 abort：客户端提前断开（切集/关页）时立刻销毁文件句柄。
 */
export function nodeToWebStream(
  nodeStream: fs.ReadStream,
  reqSignal?: AbortSignal | null
): ReadableStream<Uint8Array> {
  // Node 的 Readable.toWeb 返回 web ReadableStream（chunk 类型为 any，强制收窄为 Uint8Array）
  const web = Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
  if (reqSignal) {
    const onAbort = () => {
      nodeStream.destroy();
    };
    if (reqSignal.aborted) onAbort();
    else {
      reqSignal.addEventListener('abort', onAbort, { once: true });
      // 流正常结束后移除监听，避免长连接/大量请求下监听器泄漏
      nodeStream.once('close', () => reqSignal.removeEventListener('abort', onAbort));
    }
  }
  return web;
}
