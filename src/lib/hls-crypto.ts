/**
 * HLS AES-128 分片解密（浏览器下载器与服务器入库下载共用）。
 *
 * 浏览器侧用 WebCrypto（crypto.subtle），Node 22 同样提供全局 WebCrypto，
 * 因此两端一份实现即可，避免两套 IV 推导逻辑产生分歧。
 */

import type { AesConf, ParsedSegment } from './m3u8-parse';

/**
 * 收集清单里各分片实际用到的加密配置（按 key URI 去重，保持首次出现顺序）。
 *
 * 同一集可能既有 AES-128 段又有 METHOD=NONE 明文段（360 资源等采集站的
 * 分段加密 + 中插/片尾明文广告），因此密钥预取与「不支持的加密方式」校验
 * 都必须按分片逐个收集，不能再只看整份清单的 `aesConf`。
 */
export function collectSegmentKeys(segments: ParsedSegment[]): AesConf[] {
  const seen = new Set<string>();
  const keys: AesConf[] = [];
  for (const seg of segments) {
    const key = seg.key;
    if (!key || seen.has(key.uri)) continue;
    seen.add(key.uri);
    keys.push(key);
  }
  return keys;
}

/**
 * HLS 无 IV 属性时的分片 IV：媒体序列号（16 字节大端）。
 * RFC 8216 §4.3.2.4：KEY 带 IV 属性时全部分片共用；**无 IV 属性时
 * IV = 分片的媒体序列号（16 字节大端）**，逐分片递增——恒用零向量会导致
 * 首片恰好正确、后续全部解密失败。
 */
export function ivForSegment(mediaSequence: number, segmentIndexZeroBased: number): Uint8Array {
  const seq = BigInt(mediaSequence + segmentIndexZeroBased);
  const iv = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    iv[15 - i] = Number((seq >> BigInt(8 * i)) & 0xffn);
  }
  return iv;
}

export function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.padStart(32, '0').slice(0, 32).match(/.{2}/g)!.map((h) => parseInt(h, 16)));
}

/**
 * 解密单个分片（AES-CBC / PKCS7）。
 * @param data 密文
 * @param key 16 字节 AES 密钥
 * @param ivHex KEY 的 IV 属性（十六进制，可带 0x 前缀）；缺省按媒体序列号推导
 * @param mediaSequence EXT-X-MEDIA-SEQUENCE
 * @param segmentIndexZeroBased 分片在清单中的 0 基序号
 */
export async function decryptSegment(
  data: ArrayBuffer,
  key: BufferSource,
  ivHex: string | undefined,
  mediaSequence: number,
  segmentIndexZeroBased: number
): Promise<ArrayBuffer> {
  const iv = ivHex ? hexToBytes(ivHex) : ivForSegment(mediaSequence, segmentIndexZeroBased);
  const cryptoKey = await crypto.subtle.importKey('raw', key, 'AES-CBC', false, ['decrypt']);
  return crypto.subtle.decrypt({ name: 'AES-CBC', iv: iv as BufferSource }, cryptoKey, data);
}

/**
 * 分片解密（带序号的中文错误包装）。
 *
 * WebCrypto 解密失败只会抛出 `OperationError`（文案
 * `The operation failed for an operation-specific reason`，对用户毫无信息量），
 * 这里统一包上分片序号与可能原因，方便任务面板直接展示。
 */
export async function decryptSegmentAtIndex(
  data: ArrayBuffer,
  key: BufferSource,
  ivHex: string | undefined,
  mediaSequence: number,
  segmentIndexZeroBased: number
): Promise<ArrayBuffer> {
  try {
    return await decryptSegment(data, key, ivHex, mediaSequence, segmentIndexZeroBased);
  } catch (err) {
    const detail = err instanceof Error && err.message ? err.message : String(err);
    const index = segmentIndexZeroBased + 1;
    throw new Error(`分片 ${index} 解密失败（${detail}）：该分片可能是未加密的明文段，或密钥/IV 与源站不匹配`);
  }
}
