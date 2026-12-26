/**
 * Jellyfin/Kodi 兼容 NFO 生成（纯逻辑，无 node 依赖，便于单测与前后端复用）。
 *
 * 取名与字段：
 *   movie.nfo  —— 电影
 *   tvshow.nfo —— 剧集/综艺（目录级）
 *   <剧集名>.nfo —— 单集（同上基名，Jellyfin 按文件名前缀关联）
 *
 * 字段顺序遵循 Kodi 规范；缺省字段直接省略，避免写入空标签干扰刮削。
 */

import type { LibrarySourceMeta } from './library-types';
import { episodeDisplayTitle, type LibraryNamingInput } from './library-naming';

export function escapeXml(s: string): string {
  return (s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function tag(name: string, value: string | undefined, attrs = ''): string {
  if (value === undefined || value === null) return '';
  const v = String(value).trim();
  if (!v) return '';
  return `  <${name}${attrs}>${escapeXml(v)}</${name}>\n`;
}

/** 去 HTML 标签与多余空白（采集站 desc 常含 <p>/<br>） */
export function cleanDescription(desc: string | undefined): string | undefined {
  if (!desc) return undefined;
  const s = desc
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return s || undefined;
}

function actorsXml(actorField: string | undefined): string {
  if (!actorField) return '';
  // 采集站演员字段多为 "张三,李四,王五" 或斜杠/空格分隔
  const names = actorField
    .split(/[,，、/|]+/)
    .map((s) => s.trim())
    .filter((s) => s && s.length <= 40);
  return names
    .slice(0, 30)
    .map((name) => `  <actor>\n    <name>${escapeXml(name)}</name>\n  </actor>\n`)
    .join('');
}

function genresXml(typeName: string | undefined): string {
  if (!typeName) return '';
  return typeName
    .split(/[,，、/|]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((g) => `  <genre>${escapeXml(g)}</genre>\n`)
    .join('');
}

function yearXml(year: string | undefined): string {
  const y = (year || '').trim();
  return /^(19|20)\d{2}$/.test(y) ? `  <year>${y}</year>\n` : '';
}

/**
 * 电影 NFO。
 * meta 来自采集站详情；没有的字段直接不写。
 */
export function buildMovieNfo(input: { title: string; year?: string; meta: LibrarySourceMeta }): string {
  const { title, year, meta } = input;
  let out = '<?xml version="1.0" encoding="utf-8" standalone="yes"?>\n<movie>\n';
  out += `  <title>${escapeXml(title)}</title>\n`;
  out += `  <originaltitle>${escapeXml(title)}</originaltitle>\n`;
  out += '  <sorttitle>' + escapeXml(title) + '</sorttitle>\n';
  out += yearXml(year);
  out += tag('plot', cleanDescription(meta.desc));
  out += tag('outline', cleanDescription(meta.desc));
  if (meta.remarks) out += tag('tagline', meta.remarks);
  if (meta.director) {
    out += `  <director>${escapeXml(meta.director.split(/[,，、/]/)[0].trim())}</director>\n`;
  }
  out += actorsXml(meta.actor);
  out += genresXml(meta.typeName);
  out += meta.area ? `  <country>${escapeXml(meta.area)}</country>\n` : '';
  out += '  <studio>LibreTV</studio>\n';
  out += '  <language>zh</language>\n';
  out += '</movie>\n';
  return out;
}

/** 剧集/综艺的剧集级 NFO（tvshow.nfo，放在剧名目录） */
export function buildTvShowNfo(input: { showName: string; year?: string; meta: LibrarySourceMeta }): string {
  const { showName, year, meta } = input;
  let out = '<?xml version="1.0" encoding="utf-8" standalone="yes"?>\n<tvshow>\n';
  out += `  <title>${escapeXml(showName)}</title>\n`;
  out += `  <originaltitle>${escapeXml(showName)}</originaltitle>\n`;
  out += yearXml(year);
  out += tag('plot', cleanDescription(meta.desc));
  out += actorsXml(meta.actor);
  out += genresXml(meta.typeName);
  out += meta.area ? `  <country>${escapeXml(meta.area)}</country>\n` : '';
  out += '  <studio>LibreTV</studio>\n';
  out += '  <language>zh</language>\n';
  out += '</tvshow>\n';
  return out;
}

/** 单集 NFO（文件基名 .nfo，与视频同目录同前缀） */
export function buildEpisodeNfo(input: {
  naming: LibraryNamingInput;
  meta: LibrarySourceMeta;
  episode: number;
}): string {
  const { naming, meta, episode } = input;
  const showName = naming.title;
  const title = episodeDisplayTitle(naming, episode);
  const season = Math.max(0, Math.floor(naming.season ?? 1));
  const kind = naming.kind;
  let out = '<?xml version="1.0" encoding="utf-8" standalone="yes"?>\n<episodedetails>\n';
  out += `  <title>${escapeXml(title)}</title>\n`;
  out += `  <showtitle>${escapeXml(showName)}</showtitle>\n`;
  out += `  <season>${season}</season>\n`;
  out += `  <episode>${episode}</episode>\n`;
  out += yearXml(naming.year);
  out += tag('plot', cleanDescription(meta.desc));
  if (kind === 'variety') out += '  <genre>综艺</genre>\n';
  if (meta.remarks) out += tag('tagline', meta.remarks);
  out += '  <studio>LibreTV</studio>\n';
  out += '</episodedetails>\n';
  return out;
}
