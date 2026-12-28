import crypto from 'node:crypto';
//xu 20261228 媒体库文件短期签名 URL：供电视/机顶盒等无法携带登录 Cookie 的设备投屏拉流

import { getSigningSecret } from './auth'; //xu 20261228 复用会话密钥体系做域分离签名
import { LIBRARY_FILE_ROUTE } from './library-match';

/** 默认有效期：30 分钟（足够看完一集/一本电影，过期后客户端重新签发即可） */
export const LIBRARY_SIGN_DEFAULT_TTL_SEC = 30 * 60; //xu 20261228 默认签名有效期

/** 允许签发的有效期上下限（秒） */
export const LIBRARY_SIGN_MIN_TTL_SEC = 60; //xu 20261228
export const LIBRARY_SIGN_MAX_TTL_SEC = 6 * 60 * 60; //xu 20261228 上限 6 小时

/**
 * 把请求的 TTL 夹到合法区间（非法按默认值处理）。
 * //xu 20261228 防止调用方签出超长/负数有效期
 */
export function clampLibrarySignTtl(ttlSeconds: unknown): number {
  //xu 20261228 非法（非数字 / NaN / 非正数）按默认值处理
  if (typeof ttlSeconds !== 'number' || !Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    return LIBRARY_SIGN_DEFAULT_TTL_SEC;
  }
  const n = Math.floor(ttlSeconds);
  return Math.min(Math.max(n, LIBRARY_SIGN_MIN_TTL_SEC), LIBRARY_SIGN_MAX_TTL_SEC);
}

/**
 * 计算媒体库文件签名。
 * //xu 20261228 用独立域前缀 "library-file:" 做域分离，避免与登录会话签名互相冒用
 */
export function signLibraryFile(relPath: string, expiresAtMs: number): string {
  const secret = getSigningSecret(); //xu 20261228 无密钥时返回空串，调用方一律拒绝
  if (!secret) return '';
  return crypto
    .createHmac('sha256', secret)
    .update(`library-file:${relPath}:${expiresAtMs}`)
    .digest('hex');
}

/** 恒定时间比较两个签名串 */
function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/**
 * 校验签名是否有效（含有效期判断）。
 * //xu 20261228 供文件路由与单测复用
 */
export function verifyLibraryFileSignature(
  relPath: string,
  expRaw: string | null | undefined,
  sigRaw: string | null | undefined,
  nowMs: number = Date.now()
): boolean {
  const exp = Number(expRaw);
  if (!expRaw || !Number.isFinite(exp) || exp <= nowMs) return false;
  if (!sigRaw) return false;
  const expected = signLibraryFile(relPath, exp);
  if (!expected) return false;
  return safeEqual(sigRaw, expected);
}

/** 从查询参数里校验签名（relPath 必须是规范化后的相对路径） */
export function verifyLibraryFileUrlParams(
  relPath: string,
  params: URLSearchParams,
  nowMs: number = Date.now()
): boolean {
  return verifyLibraryFileSignature(relPath, params.get('exp'), params.get('sig'), nowMs);
}

/**
 * 生成带签名的媒体库文件相对地址（`/api/library/file?path=..&exp=..&sig=..`）。
 * //xu 20261228 相对地址由客户端拼当前服务端地址，适配内网/外网多入口
 */
export function buildSignedLibraryFileUrl(
  relPath: string,
  ttlSeconds?: number,
  nowMs: number = Date.now()
): { url: string; expiresAt: number; ttlSeconds: number } {
  const ttl = clampLibrarySignTtl(ttlSeconds);
  const expiresAt = nowMs + ttl * 1000;
  const sig = signLibraryFile(relPath, expiresAt);
  if (!sig) throw new Error('服务器未配置签名密钥（PASSWORD / PROXY_SECRET）');
  const params = new URLSearchParams();
  params.set('path', relPath);
  params.set('exp', String(expiresAt));
  params.set('sig', sig);
  return { url: `${LIBRARY_FILE_ROUTE}?${params.toString()}`, expiresAt, ttlSeconds: ttl };
}
