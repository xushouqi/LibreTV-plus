import { afterEach, beforeEach, describe, expect, it } from 'vitest';
//xu 20261228 媒体库文件签名 URL 单测

import {
  buildSignedLibraryFileUrl,
  clampLibrarySignTtl,
  LIBRARY_SIGN_DEFAULT_TTL_SEC,
  LIBRARY_SIGN_MAX_TTL_SEC,
  LIBRARY_SIGN_MIN_TTL_SEC,
  signLibraryFile,
  verifyLibraryFileSignature,
} from './library-sign';

const REL = 'tv/测试剧 (2024)/Season 01/测试剧 (2024) - S01E01.mp4'; //xu 20261228

beforeEach(() => {
  process.env.PASSWORD = 'test-password'; //xu 20261228
  delete process.env.PROXY_SECRET; //xu 20261228
});

afterEach(() => {
  delete process.env.PASSWORD; //xu 20261228
});

describe('clampLibrarySignTtl', () => {
  it('非法/缺省用默认值，越界夹到上下限', () => {
    expect(clampLibrarySignTtl(undefined)).toBe(LIBRARY_SIGN_DEFAULT_TTL_SEC); //xu 20261228
    expect(clampLibrarySignTtl(0)).toBe(LIBRARY_SIGN_DEFAULT_TTL_SEC); //xu 20261228
    expect(clampLibrarySignTtl(30)).toBe(LIBRARY_SIGN_MIN_TTL_SEC); //xu 20261228
    expect(clampLibrarySignTtl(999999)).toBe(LIBRARY_SIGN_MAX_TTL_SEC); //xu 20261228
    expect(clampLibrarySignTtl(600)).toBe(600); //xu 20261228
  });
});

describe('signLibraryFile / verifyLibraryFileSignature', () => {
  it('同路径同过期时间签名稳定，路径或时间变化签名不同', () => {
    const exp = Date.now() + 60_000; //xu 20261228
    const a = signLibraryFile(REL, exp); //xu 20261228
    expect(a).toHaveLength(64); //xu 20261228
    expect(signLibraryFile(REL, exp)).toBe(a); //xu 20261228
    expect(signLibraryFile(REL + 'x', exp)).not.toBe(a); //xu 20261228
    expect(signLibraryFile(REL, exp + 1)).not.toBe(a); //xu 20261228
  });

  it('有效签名通过；过期 / 篡改 / 缺参数 / 换路径均拒绝', () => {
    const now = 1_700_000_000_000; //xu 20261228
    const exp = now + 60_000; //xu 20261228
    const sig = signLibraryFile(REL, exp); //xu 20261228
    expect(verifyLibraryFileSignature(REL, String(exp), sig, now)).toBe(true); //xu 20261228
    expect(verifyLibraryFileSignature(REL, String(exp), sig, exp + 1)).toBe(false); //xu 20261228
    expect(verifyLibraryFileSignature(REL, String(exp), 'deadbeef', now)).toBe(false); //xu 20261228
    expect(verifyLibraryFileSignature(REL, null, sig, now)).toBe(false); //xu 20261228
    expect(verifyLibraryFileSignature(REL, String(exp), null, now)).toBe(false); //xu 20261228
    expect(verifyLibraryFileSignature(REL + 'x', String(exp), sig, now)).toBe(false); //xu 20261228
  });

  it('未配置密钥时一律拒绝', () => {
    delete process.env.PASSWORD; //xu 20261228
    const exp = Date.now() + 60_000; //xu 20261228
    expect(signLibraryFile(REL, exp)).toBe(''); //xu 20261228
    expect(verifyLibraryFileSignature(REL, String(exp), 'x', Date.now())).toBe(false); //xu 20261228
  });

  it('签名与 PROXY_SECRET 绑定：换密钥后旧签名失效', () => {
    const now = 1_700_000_000_000; //xu 20261228
    const exp = now + 60_000; //xu 20261228
    const sig = signLibraryFile(REL, exp); //xu 20261228
    process.env.PROXY_SECRET = 'another-secret'; //xu 20261228
    expect(verifyLibraryFileSignature(REL, String(exp), sig, now)).toBe(false); //xu 20261228
  });
});

describe('buildSignedLibraryFileUrl', () => {
  it('生成相对地址，path 编码、带 exp 与 sig，且可被验签', () => {
    const now = 1_700_000_000_000; //xu 20261228
    const { url, expiresAt, ttlSeconds } = buildSignedLibraryFileUrl(REL, 600, now); //xu 20261228
    expect(ttlSeconds).toBe(600); //xu 20261228
    expect(expiresAt).toBe(now + 600_000); //xu 20261228
    expect(url.startsWith('/api/library/file?')).toBe(true); //xu 20261228
    const sp = new URLSearchParams(url.slice('/api/library/file?'.length)); //xu 20261228
    expect(sp.get('path')).toBe(REL); //xu 20261228
    expect(sp.get('exp')).toBe(String(expiresAt)); //xu 20261228
    expect(verifyLibraryFileSignature(REL, sp.get('exp'), sp.get('sig'), now)).toBe(true); //xu 20261228
  });

  it('未配置密钥时抛错', () => {
    delete process.env.PASSWORD; //xu 20261228
    expect(() => buildSignedLibraryFileUrl(REL)).toThrow(); //xu 20261228
  });
});
