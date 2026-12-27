import fsp from 'node:fs/promises';

/**
 * 媒体库 NFO 的轻量读取/解析（纯逻辑 + 文件读取，不依赖第三方 XML 库）。
 *
 * 入库时由 library-nfo.ts 生成的 movie.nfo / tvshow.nfo / 单集 .nfo 都是简单扁平的 XML，
 * 手动整理的媒体库里也可能是 Jellyfin/Kodi 写出的常见字段；这里只提取展示需要的字段：
 *   title / showtitle / year / plot / director / country / genre / actor/name。
 * 缺字段就缺省，解析失败返回 null（调用方回退到任务 meta 或文件名）。
 */

export interface ParsedNfo {
  title?: string;
  showTitle?: string;
  year?: string;
  plot?: string;
  director?: string;
  country?: string;
  actors: string[];
  genres: string[];
}

/** 单份 NFO 读取上限，避免读到异常大文件 */
const MAX_NFO_BYTES = 512 * 1024;

/** 解码 XML 实体（含数字/十六进制字符引用） */
export function decodeXmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      try {
        return String.fromCodePoint(parseInt(hex, 16));
      } catch {
        return '';
      }
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      try {
        return String.fromCodePoint(parseInt(dec, 10));
      } catch {
        return '';
      }
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function cleanXmlText(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let s = raw.trim();
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(s);
  if (cdata) s = cdata[1];
  // 去 CDATA 包裹、去嵌套标签后再解码实体
  s = s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '');
  s = decodeXmlEntities(s).replace(/\s+/g, ' ').trim();
  return s || undefined;
}

function firstTag(xml: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i');
  return cleanXmlText(re.exec(xml)?.[1]);
}

function allTags(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'gi');
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const v = cleanXmlText(m[1]);
    if (v) out.push(v);
  }
  return out;
}

/** 解析一份 NFO 文本；空内容返回 null */
export function parseNfoXml(xml: string): ParsedNfo | null {
  if (!xml || !xml.trim()) return null;
  const actors: string[] = [];
  const actorBlocks = (() => {
    const re = /<actor(?:\s[^>]*)?>([\s\S]*?)<\/actor>/gi;
    const blocks: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml))) blocks.push(m[1]);
    return blocks;
  })();
  for (const block of actorBlocks) {
    const name = firstTag(block, 'name');
    if (name && !actors.includes(name) && actors.length < 30) actors.push(name);
  }
  const genres = Array.from(new Set(allTags(xml, 'genre'))).slice(0, 10);
  const nfo: ParsedNfo = {
    title: firstTag(xml, 'title'),
    showTitle: firstTag(xml, 'showtitle'),
    year: firstTag(xml, 'year'),
    plot: firstTag(xml, 'plot'),
    director: firstTag(xml, 'director'),
    country: firstTag(xml, 'country'),
    actors,
    genres,
  };
  if (!nfo.title && !nfo.showTitle && !nfo.year && !nfo.plot && actors.length === 0 && genres.length === 0) {
    return null;
  }
  return nfo;
}

/** 读取并解析一份 NFO 文件；不存在、读不了或解析为空返回 null */
export async function readNfoFile(absPath: string): Promise<ParsedNfo | null> {
  try {
    const stat = await fsp.stat(absPath).catch(() => null);
    if (!stat?.isFile()) return null;
    if (stat.size === 0) return null;
    if (stat.size <= MAX_NFO_BYTES) {
      return parseNfoXml(await fsp.readFile(absPath, 'utf8'));
    }
    // 超大文件只读开头一段（字段都在文件前半部分）
    const fh = await fsp.open(absPath, 'r');
    try {
      const buf = Buffer.alloc(MAX_NFO_BYTES);
      const { bytesRead } = await fh.read(buf, 0, MAX_NFO_BYTES, 0);
      return parseNfoXml(buf.toString('utf8', 0, bytesRead));
    } finally {
      await fh.close().catch(() => {});
    }
  } catch {
    return null;
  }
}
