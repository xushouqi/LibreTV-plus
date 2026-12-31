/**
 * 电影展示名的解析（纯逻辑，无 I/O，便于单测）。
 *
 * 媒体库里手动整理的电影经常放在「合集目录」里，例如：
 *   movies/漫威宇宙电影系列合集/第3阶段 无限传奇/22.复仇者联盟：终局之战.Avengers：Endgame.2019.酷漫译制.mp4
 * 此时顶层目录（漫威宇宙电影系列合集）只是集合名，不能当片名。
 * 规则：
 *   - 影片有「自己的目录」（如 movies/盗梦空间 (2010)/xxx.mp4）时，目录名才是片名；
 *   - 视频在集合目录的更深子目录（或散落在集合根）时，从文件名解析片名；
 *   - 年份优先取文件名里最后一个合理的 19xx/20xx，取不到再用目录名。
 */

import { sanitizeName } from './library-naming';

/** 年份识别：19xx / 20xx，且不能是 1080/2160 之类的分辨率（分辨率不会以 19/20 开头，天然安全） */
const YEAR_RE = /(?<!\d)((?:19|20)\d{2})(?!\d)/g;

/** 合集目录特征：命中则不能作为影片单片目录名（用于判断「顶层目录是集合」） */
const COLLECTION_HINT_RE =
  /(合集|系列|全集|套装|系列合集|电影系列|纪录片|collection|saga|trilogy|anthology|one[\s._-]?shot|短片集|阶段|phase|未分类|待整理|新建文件夹|downloads|new folder)/i;

/** 文件名里「片名结束」的常见标记：年份、分辨率、来源、编码、语言/字幕组 */
const CUT_MARKERS = [
  /(?<!\d)(?:19|20)\d{2}(?!\d)/,
  /(?:4K|8K|UHD|FHD)/i,
  // 分辨率数字：可能出现「暗夜狼人2160p」这种中文紧贴无边界的情况，故不用 \b
  /(?:480|576|720|1080|1440|2160|4320)[pi]/i,
  /\b(?:BluRay|BDRip|BRRip|WEB-?DL|WEBRip|HDTV|HDRip|DVDRip|Remux|WEBDL)\b/i,
  /\b(?:x265|x264|H\.?264|H\.?265|HEVC|AVC|10bit|DDP|DD5\.?1|AAC|AC3|DTS|Atmos|HDR10\+?|DV|IMAX)\b/i,
];

/**
 * 去掉文件名开头的序号：`01.` / `01、` / `S01E01：` / `22.` 之类。
 * 注意不能误伤片名本身以数字开头的（如「1917」「2012」）——只有数字后跟分隔符才当序号。
 */
export function stripLeadingIndex(name: string): string {
  let s = name.trim();
  // S01E01 / S01E012 形式（注意 S01E012 是 1 季 12 集，不能只吃掉 S01E01）
  s = s.replace(/^S\d{1,2}E\d{1,4}[\s.:：、_-]*/i, '');
  // 01. / 01、 / 01 - / 01_（可多个，如「22.1.」）
  s = s.replace(/^(?:\d{1,3}\s*[.、_\-]\s*)+/, '');
  // 01 空格开头（后跟非数字内容；不能把纯数字片名「1917」切掉）
  s = s.replace(/^\d{1,3}(?=\s+[^\d\s])[\s]+/, '');
  return s.trim();
}

/** 片名末尾常见的状态词（「未删减版」「中字」等），仅在片名被标记切分后尾部清理 */
const TAIL_NOISE_RE =
  /(?:[\s._-]*(?:中英字幕|中英双字|中文字幕|官方中英?字幕|内封简繁|特效中英字幕|酷漫译制|远鉴字幕组|国英双语|中字|双语|中英))+\s*$/i;

/** 把文件名的「主标题段」截到第一个质量/年份标记之前 */
function titleHeadOf(stem: string): string {
  let cut = stem.length;
  for (const re of CUT_MARKERS) {
    const m = re.exec(stem);
    if (m && m.index > 0 && m.index < cut) cut = m.index;
  }
  let head = stem.slice(0, cut);
  head = head.replace(/[\[【(（][^\]】)）]*[\]】)）]\s*$/g, ' ').trim();
  // 年份紧跟在未闭合的左括号后（「八仙！ (2026)」被年份截断后留下「八仙！ (」）：去掉悬空括号
  head = head.replace(/[\[【(（]\s*$/, '').trim();
  head = head.replace(/[.\-_]+$/g, '').trim();
  head = head.replace(TAIL_NOISE_RE, '').trim();
  // 文件名里中文片名与英文片名常用「.」连接：取第一段（中文优先）。
  // 但英文冠词（The / A / An）开头时，第一段只是冠词，保留完整片名；
  // 间隔号「·」是片名内部字符（佩吉·卡特），绝不能拆。
  const parts = head
    .split(/\s*[.|｜]\s*/)
    .map((x) => x.trim())
    .filter(Boolean);
  if (parts.length > 1) {
    const first = parts[0];
    if (first.length >= 2 && !/^(?:the|a|an)$/i.test(first)) {
      head = first;
    } else if (/^(?:the|a|an)$/i.test(first)) {
      // 英文片名以冠词开头：把后面的词用空格拼回去（The.Housemaid → The Housemaid）
      head = parts.slice(0, 4).join(' ');
    }
  }
  return head.replace(/[.\-_]+$/g, '').replace(/\s+/g, ' ').trim();
}

/** 从文件名里取最后一个合理年份（避开 1080p 之类，已在 YEAR_RE 天然规避） */
export function yearFromFileName(fileName: string): string | undefined {
  const stem = fileName.replace(/\.[a-z0-9]+$/i, '');
  let found: string | undefined;
  let m: RegExpExecArray | null;
  YEAR_RE.lastIndex = 0;
  while ((m = YEAR_RE.exec(stem))) found = m[1];
  return found;
}

/**
 * 从电影文件名解析片名 + 年份。
 *
 * 例：
 *   「22.复仇者联盟：终局之战.Avengers：Endgame.2019.酷漫译制」→ { title: '复仇者联盟：终局之战', year: '2019' }
 *   「01.钢铁侠.Iron Man.2008」→ { title: '钢铁侠', year: '2008' }
 *   「The.Housemaid.2025.1080p.远鉴字幕组」→ { title: 'The Housemaid', year: '2025' }
 *   「揭秘日.2026（4K+1080P）中字」→ { title: '揭秘日', year: '2026' }
 */
export function parseMovieFileName(fileName: string): { title: string; year?: string } {
  const rawStem = fileName.replace(/\.[a-z0-9]+$/i, '');
  // 单集式文件名（如从 tv 挪进 movies 的「八仙！ (2026) - S01E01.mp4」）：去掉末尾的 SxxExx 单集标记，
  // 否则片名会被解析成「八仙！ (」这种残缺串
  const stem =
    rawStem.replace(/[\s._\-]*S\d{1,2}E\d{1,4}\s*$/i, '').replace(/[\s._\-]+$/, '').trim() || rawStem;
  const stripped = stripLeadingIndex(stem);
  let title = titleHeadOf(stripped);
  if (!title) title = titleHeadOf(stem);
  if (!title) title = stripped || stem;
  // 书名号包起来的片名（《集结：洛基幕后制作》花絮特辑）：去掉外层书名号与后面紧跟的说明词
  // 注意：《无限传奇》23部MCU电影... 是合集性质条目，保留完整名以便区分
  const bookTitle = /^《([^》]+)》\s*(.*)$/.exec(title);
  if (bookTitle) {
    const inner = bookTitle[1].trim();
    const rest = bookTitle[2].trim();
    if (rest && /(合集|合集|部|全集|套装)/.test(rest)) {
      title = `${inner} ${rest}`.replace(/[·.\-_]+$/g, '').trim();
    } else {
      title = inner;
    }
  }
  return { title: sanitizeName(title, title), year: yearFromFileName(fileName) };
}

/** 目录名是否为「集合/合集」性质的容器目录（不能当单片片名） */
export function isCollectionDirName(name: string): boolean {
  return COLLECTION_HINT_RE.test(name || '');
}

/** 电影目录结构判定结果 */
export interface MovieDirPlan {
  /**
   * 影片「自己的目录」相对 movies 的路径；为空表示顶层散文件。
   * 合集深层文件返回该文件所在的直接目录（不是集合顶层目录）。
   */
  folder: string;
  /** 是否是合集场景（顶层目录是集合，片名应来自文件名） */
  collection: boolean;
}

/**
 * 判断一部电影的 folder 归属：
 *   - 顶层散文件：folder = ''；
 *   - movies/<片名>（1 层目录，如「盗梦空间 (2010)/」）→ 该目录就是影片目录，目录名可作片名；
 *   - 2 层及以上：多为合集/分类结构（如「漫威宇宙电影系列合集/第3阶段 无限传奇/」），
 *     顶层目录是集合名，片名必须从文件名解析；
 *   - 1 层目录但目录名明显是合集（「漫威宇宙电影系列合集/」直接放片，或「漫威纪录片/」放花絮）：
 *     目录名也不是片名，同样从文件名解析。
 */
export function resolveMovieFolder(innerDir: string): MovieDirPlan {
  const segs = innerDir.split('/').filter(Boolean);
  if (segs.length === 0) return { folder: '', collection: false };
  if (segs.length === 1 && !isCollectionDirName(segs[0])) {
    return { folder: innerDir, collection: false };
  }
  // 2 层及以上，或顶层就是合集/纪录片目录
  return { folder: innerDir, collection: true };
}
