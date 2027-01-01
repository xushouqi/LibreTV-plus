/**
 * 媒体库浏览（GET /api/library/browse）的数据归并纯逻辑（无 Next 依赖，便于单测）：
 * 目录扫描索引是「目录实况」，入库任务记录带「原始元数据（简介/演员/封面）与集标题」。
 * 这里把两边按 outputPath 对齐，归并成前端展示用的 LibraryBrowseItem 列表：
 *   - 电影：每个 mp4 一条（同片多版本/合集深层目录各算一条）；
 *   - 剧集/综艺：按「类型 + 剧名目录」聚合，每集一条 episode（集号可缺号）。
 */

import { baseNameOfShowDir, parseSeasonDirName, type LibraryIndexEntry } from './library-index';
import { isCollectionShowDirName, isLibraryPosterFileName, isSeasonOrEditionDirName, isStemPosterFileName, resolveLibraryShowRoot } from './library-file';
import { libraryFileUrl, libraryPosterUrl } from './library-match';
import { parseMovieFileName, resolveMovieFolder } from './library-movie-title';
import { sanitizeName } from './library-naming';
import type { ParsedNfo } from './library-nfo-read';
import type {
  LibraryBrowseEpisode,
  LibraryBrowseItem,
  LibraryBrowseResponse,
  LibraryKind,
  LibrarySourceMeta,
  LibraryTask,
} from './library-types';

export interface LibraryBrowseBuildInput {
  tasks: LibraryTask[];
  entries: LibraryIndexEntry[];
  /** 各目录发现的封面文件（目录相对路径 → 封面相对路径） */
  posters: Array<{ dir: string; relPath: string }>;
  /**
   * 解析相对 LIBRARY_ROOT 的路径为绝对路径；非法/越界返回 null。
   * 由路由层传入（真实实现用 resolveInsideRoot）。
   */
  resolveAbs: (relPath: string) => string | null;
  /** 读取一份 NFO 并解析；测试可注入替身 */
  readNfo: (absPath: string) => Promise<ParsedNfo | null>;
  /**
   * 可选的播放地址改写（20261231 方案 C 转码）：
   * 传入相对路径与默认直连地址，返回实际交给播放器的地址（需转码时为带签名的 m3u8 地址）。
   * 缺省（或返回空）时保持直连 `/api/library/file?path=...`。
   * 注入而不是在纯逻辑里直接探测文件：本文件无 node 依赖、便于单测。
   */
  resolvePlaybackUrl?: (relPath: string, directUrl: string) => Promise<string>;
  /** 当前时间（毫秒） */
  now?: number;
}

const POSTER_EXT_PRIORITY = [
  'poster.jpg',
  'poster.jpeg',
  'poster.png',
  'poster.webp',
  'folder.jpg',
  'folder.jpeg',
  'folder.png',
  'folder.webp',
];

function normPathKey(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
}

function dirOf(relPath: string): string {
  const i = relPath.lastIndexOf('/');
  return i >= 0 ? relPath.slice(0, i) : '';
}

function fileBaseName(pathOrName: string): string {
  const name = pathOrName.split('/').pop() || pathOrName;
  return name.replace(/\.[a-z0-9]+$/i, '');
}

/** 电影文件名清洗：去扩展名、点/下划线换空格、去掉括号组与常见压制尾巴 */
export function cleanMovieFileName(fileName: string): string {
  const base = fileBaseName(fileName);
  let s = base
    .split('.').join(' ')
    .split('_').join(' ')
    .replace(/[\[【(（][^\]】)）]*[\]】)）]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) s = base.trim();
  return s;
}

/** 从目录名/标题里拆出片名与年份（如「两京十五日 (2026)」→ { base: '两京十五日', year: '2026' }） */
export function splitTitleYear(raw: string): { base: string; year?: string } {
  const text = (raw || '').trim();
  const m = /^(.*?)\s*[\(（\[【]((?:19|20)\d{2})[\)）\]】]\s*$/.exec(text);
  if (m && m[1]?.trim()) return { base: sanitizeName(m[1], m[1]), year: m[2] };
  return { base: sanitizeName(text, text), year: undefined };
}

function splitList(value: string | undefined): string[] {
  if (!value) return [];
  return Array.from(
    new Set(
      value
        .split(/[,，、/|]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    )
  );
}

function metaActors(meta: LibrarySourceMeta | undefined): string[] {
  return splitList(meta?.actor).filter((s) => s.length <= 40).slice(0, 30);
}

function metaGenres(meta: LibrarySourceMeta | undefined): string[] {
  return splitList(meta?.typeName).slice(0, 10);
}

function pickPosterUrl(localRelPath: string | undefined, metaCover: string | undefined): string | undefined {
  if (localRelPath) return libraryPosterUrl(localRelPath);
  const cover = (metaCover || '').trim();
  if (/^https?:\/\//i.test(cover)) return cover;
  return undefined;
}

/** 每个目录取一张封面（同目录多张按文件名优先级） */
function buildPosterDirMap(posters: Array<{ dir: string; relPath: string }>): Map<string, string> {
  const map = new Map<string, string>();
  const rank = (relPath: string) => {
    const lower = (relPath.split('/').pop() || '').toLowerCase();
    const i = POSTER_EXT_PRIORITY.indexOf(lower);
    return i >= 0 ? i : 99;
  };
  for (const p of posters) {
    const key = normPathKey(p.dir);
    const prev = map.get(key);
    if (!prev || rank(p.relPath) < rank(prev)) map.set(key, p.relPath);
  }
  return map;
}

function normalizeTitle(v: string): string {
  return sanitizeName(v, '').toLowerCase();
}

export interface LibraryBrowseResult {
  items: LibraryBrowseItem[];
  /** 统计信息（日志/调试用） */
  stats: { movies: number; shows: number; episodes: number };
}

/**
 * 归并媒体库浏览数据。
 */
export async function buildLibraryBrowse(input: LibraryBrowseBuildInput): Promise<LibraryBrowseResult> {
  const { tasks, entries, posters, resolveAbs, readNfo } = input;
  const now = input.now ?? Date.now();
  /**
   * 播放地址解析：需转码的文件换成带签名的转码 m3u8，其它保持直连（失败回退直连）。
   * 20261231：先按去重后的文件路径并发（上限 4）解析完再进字段归并循环 —— mp4 需要 ffprobe
   * 才能判断编码，串行探测几十上百个文件会让首页浏览等十几秒；非 mp4 容器不探测，几乎零成本。
   */
  const playbackUrlMap = new Map<string, string>();
  const mediaUrl = (relPath: string): string => playbackUrlMap.get(relPath) || libraryFileUrl(relPath);
  const posterDirMap = buildPosterDirMap(posters);

  // —— 1. 已完成的入库任务（按 outputPath 建索引） ——
  const completedByPath = new Map<string, LibraryTask>();
  for (const t of tasks) {
    if (t.status !== 'completed' || !t.outputPath) continue;
    const key = normPathKey(t.outputPath);
    if (!completedByPath.has(key)) completedByPath.set(key, t);
  }

  // 目录扫描漏掉、但任务记录里有的文件补进来（例如手动整理的文件在 TTL 内刚出现）
  const indexKeys = new Set(entries.map((e) => normPathKey(e.outputPath)));
  const allEntries: LibraryIndexEntry[] = [...entries];
  for (const t of tasks) {
    if (t.status !== 'completed' || !t.outputPath) continue;
    if (indexKeys.has(normPathKey(t.outputPath))) continue;
    const outPath = t.outputPath;
    let size = 0;
    let mtimeMs = t.finishedAt || t.updatedAt || 0;
    const abs = resolveAbs(outPath);
    if (abs) {
      try {
        const fsp = await import('node:fs/promises');
        const stat = await fsp.stat(abs);
        if (stat.isFile()) {
          size = stat.size;
          mtimeMs = stat.mtimeMs;
        }
      } catch {
        /* 文件已不在磁盘上：保留记录（点击播放时再报错），大小按 0 */
      }
    }
    const segments = outPath.split('/');
    const taskRoot = t.kind === 'movie' ? null : resolveLibraryShowRoot(outPath);
    allEntries.push({
      kind: t.kind,
      showName: t.kind === 'movie' ? (segments.length > 2 ? segments[1] : '') : (taskRoot?.showName || segments[1] || t.title),
      ...(t.kind !== 'movie' ? { showDir: taskRoot?.rootRel || `${segments[0]}/${segments[1]}` } : {}),
      baseName: sanitizeName(t.title, t.title),
      season: t.kind === 'movie' ? 0 : t.season,
      episode: t.kind === 'movie' ? 0 : t.episode,
      outputPath: outPath,
      size,
      mtimeMs: mtimeMs || now,
    });
  }

  // 并发解析播放地址（去重 + 上限 4，避免一次性 spawn 太多 ffprobe）
  if (input.resolvePlaybackUrl) {
    const resolveFn = input.resolvePlaybackUrl;
    const uniquePaths = Array.from(new Set(allEntries.map((e) => e.outputPath).filter(Boolean)));
    let cursor = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const i = cursor++;
        if (i >= uniquePaths.length) return;
        const relPath = uniquePaths[i];
        const direct = libraryFileUrl(relPath);
        let url = direct;
        try {
          url = (await resolveFn(relPath, direct)) || direct;
        } catch {
          url = direct;
        }
        playbackUrlMap.set(relPath, url);
      }
    };
    const workers: Array<Promise<void>> = [];
    for (let w = 0; w < Math.min(4, uniquePaths.length); w += 1) workers.push(worker());
    await Promise.all(workers);
  }

  const movieItems: LibraryBrowseItem[] = [];
  // 每个电影目录下的影片数：合集目录（>1）不套用目录级封面兜底，避免所有影片同图
  const movieDirCount = new Map<string, number>();
  for (const e of allEntries) {
    if (e.kind !== 'movie') continue;
    const key = normPathKey(dirOf(e.outputPath));
    movieDirCount.set(key, (movieDirCount.get(key) || 0) + 1);
  }
  // 剧集结构被挪进 movies 的目录（movies/<片名 (年份)>/Season 01/SxxExx.mp4）：
  // 顶层目录的 poster.jpg 就是这部剧的封面（该目录下只有这一部剧，不算共享合集目录）。
  // 收集这些顶层目录，供其下任意深度的 mp4 回退目录级封面。
  const movieShowRoots = new Set<string>();
  for (const e of allEntries) {
    if (e.kind !== 'movie') continue;
    const rel = dirOf(e.outputPath);
    const inner = rel.replace(/^movies\/?/i, '');
    const segs = inner.split('/').filter(Boolean);
    if (segs.length < 2) continue; // 至少 movies/<片名目录>/<Season …>
    if (segs.slice(1).some((s) => isSeasonOrEditionDirName(s))) {
      movieShowRoots.add(normPathKey(`movies/${segs[0]}`));
    }
  }
  interface EpisodicGroup {
    id: string;
    kind: LibraryKind;
    showName: string;
    dir: string;
  }
  const episodic = new Map<string, LibraryBrowseItem & EpisodicGroup>();
  /**
   * 剧名 → 该剧各集的全部季目录名（20270101 补丁）：
   * 同季去重只保留先到的一条，之后「同季取最短季目录名」若只看去重后的 episodes，
   * 短名目录里的集恰好被长名目录先占位时会取不到短名（线上生活大爆炸复现）。
   * 这里在去重前把每个季目录出现过的所有名字都记下来，收尾取最短。
   */
  const seasonDirsByShow = new Map<string, Map<number, string[]>>();
  /**
   * 20261231：综艺与剧集同存 tv/ 目录，目录本身不再能区分剧集/综艺。
   * 以入库任务记录反推类型：同一剧名只有综艺任务、没有剧集任务时仍按综艺展示，
   * 这样媒体库分类筛选、计数与 NFO/订阅逻辑保持原有语义；无任务记录的手动文件按剧集处理。
   */
  const showKindCache = new Map<string, LibraryKind>();
  const resolveShowKind = (dirKind: LibraryKind, showName: string, dir?: string): LibraryKind => {
    if (dirKind !== 'tv') return dirKind;
    const cacheKey = `${dirKind}|${showName}|${dir || ''}`;
    const cached = showKindCache.get(cacheKey);
    if (cached) return cached;
    const parsed = splitTitleYear(showName);
    const nameKeys = new Set([
      normalizeTitle(showName),
      normalizeTitle(parsed.base),
    ]);
    let hasTv = false;
    let hasVariety = false;
    for (const t of tasks) {
      if (t.kind !== 'tv' && t.kind !== 'variety') continue;
      // 合集目录下的子剧按「剧根目录」优先匹配任务，避免同名剧任务串台
      if (dir && t.outputPath) {
        const tr = resolveLibraryShowRoot(t.outputPath);
        if (tr && normPathKey(tr.rootRel) === normPathKey(dir)) {
          if (t.kind === 'tv') hasTv = true;
          else hasVariety = true;
          continue;
        }
      }
      const keysToTry = [
        normalizeTitle(t.title),
        normalizeTitle(baseNameOfShowDir(t.title)),
      ];
      if (!keysToTry.some((k) => k && nameKeys.has(k))) continue;
      if (t.kind === 'tv') hasTv = true;
      else hasVariety = true;
    }
    const resolved: LibraryKind = !hasTv && hasVariety ? 'variety' : 'tv';
    showKindCache.set(cacheKey, resolved);
    return resolved;
  };

  for (const e of allEntries) {
    const task = completedByPath.get(normPathKey(e.outputPath));
    const taskMeta = task?.meta;

    if (e.kind === 'movie') {
      const relDir = dirOf(e.outputPath); // movies/<...>（顶层散文件为空串）
      const innerDir = relDir.replace(/^movies\/?/i, ''); // 相对 movies 的目录
      const plan = resolveMovieFolder(innerDir);
      const topDir = innerDir.split('/')[0] || '';
      // 文件名是电影片名的最可靠来源（合集目录里的顶层目录是集合名，不能当片名）
      const fromFile = parseMovieFileName(e.outputPath.split('/').pop() || e.outputPath);
      // 顶层单片目录（movies/盗梦空间 (2010)/），目录名可作片名回退
      const fromDir = !plan.collection && topDir ? splitTitleYear(topDir) : null;
      // NFO：影片目录下的 movie.nfo，其次与视频同名的 .nfo（合集场景优先用同名 nfo）
      const nfoCandidates = plan.collection
        ? [e.outputPath.replace(/\.[a-z0-9]+$/i, '.nfo'), relDir ? `${relDir}/movie.nfo` : '']
        : [relDir ? `${relDir}/movie.nfo` : '', e.outputPath.replace(/\.[a-z0-9]+$/i, '.nfo')];
      let nfo: ParsedNfo | null = null;
      for (const rel of nfoCandidates.filter(Boolean)) {
        const abs = resolveAbs(rel);
        if (!abs) continue;
        nfo = await readNfo(abs);
        if (nfo) break;
      }

      const rawFileTitle = cleanMovieFileName(e.outputPath);
      // 标题优先级：任务记录（用户入库时确认过的片名）→ 文件名解析 → 目录名 → NFO → 原文件名
      // 合集场景下目录名是集合名，直接跳过不用
      const title =
        task?.title?.trim() ||
        (!plan.collection ? nfo?.title : undefined) ||
        fromFile.title ||
        fromDir?.base ||
        nfo?.title ||
        rawFileTitle ||
        fileBaseName(e.outputPath);
      const year =
        task?.year ||
        fromFile.year ||
        (!plan.collection ? nfo?.year : undefined) ||
        fromDir?.year ||
        nfo?.year ||
        /(?:19|20)\d{2}/.exec(rawFileTitle)?.[0] ||
        undefined;
      // 电影封面只认索引扫描为这部电影定位到的封面（目录级 poster/folder 或它自己的
      // <视频基名>-poster.jpg）。合集目录里多部电影共享的目录级封面不会套到每部电影上
      //（索引扫描只在「单片目录」时把目录封面下传）；这种目录里各片用自己的同名封面。
      const posterBaseName = (e.posterPath || '').split('/').pop() || '';
      const sharedDir = (movieDirCount.get(normPathKey(relDir)) || 0) > 1;
      const localPoster =
        e.posterPath && (isLibraryPosterFileName(posterBaseName) || isStemPosterFileName(posterBaseName))
          ? e.posterPath
          : !sharedDir
            ? posterDirMap.get(normPathKey(relDir))
            : undefined;
      // 封面兜底：剧集结构被挪进 movies 的目录（movies/八仙！ (2026)/Season 01/SxxExx.mp4），
      // mp4 在 Season 子目录里拿不到顶层目录的 poster.jpg → 回退该剧根的目录级封面。
      // 仅对确认是剧集结构的顶层目录生效，合集目录（movies/合集/第1阶段/xx.mp4）不会套用集合封面。
      const showRootPoster =
        innerDir && movieShowRoots.has(normPathKey(`movies/${topDir}`))
          ? posterDirMap.get(normPathKey(`movies/${topDir}`))
          : undefined;
      const finalPoster = localPoster || showRootPoster;
      const desc = taskMeta?.desc || nfo?.plot || undefined;
      const metaActorList = metaActors(taskMeta);
      const metaGenreList = metaGenres(taskMeta);
      movieItems.push({
        id: `movie:${e.outputPath}`,
        kind: 'movie',
        title: sanitizeName(title, rawFileTitle || '未命名'),
        year,
        folder: innerDir || undefined,
        desc,
        actors: metaActorList.length > 0 ? metaActorList : (nfo?.actors ?? []),
        director: taskMeta?.director || nfo?.director || undefined,
        genres: metaGenreList.length > 0 ? metaGenreList : (nfo?.genres ?? []),
        area: taskMeta?.area || nfo?.country || undefined,
        posterUrl: pickPosterUrl(finalPoster, taskMeta?.cover),
        updatedAt: Math.round(task?.finishedAt || task?.updatedAt || e.mtimeMs || 0) || undefined,
        size: e.size,
        episodes: [
          {
            episode: 1,
            season: 0,
            url: mediaUrl(e.outputPath),
            outputPath: e.outputPath,
            title: task?.episodeTitle || undefined,
            size: e.size,
            durationSeconds: task?.durationSeconds,
          },
        ],
      });
      continue;
    }

    // —— 剧集 / 综艺：按「类型 + 剧根目录」聚合（合集目录下每个子目录各算一部剧） ——
    const showName = e.showName || '';
    const showDirKey = (e.showDir || `${e.kind}/${showName}`).replace(/\/+$/, '');
    const showKind = resolveShowKind(e.kind, showName, showDirKey);
    // 剧根目录：优先用索引里记录的 showDir（合集目录下的子剧为 tv/<合集>/<剧名>），
    // 否则按命名规范 `tv/<剧名>` 推导，保证同一部剧的文件聚在一起
    const dir = (e.showDir || `${e.kind}/${showName}`).replace(/\/+$/, '');
    const groupKey = `${showKind}|${normPathKey(dir)}`;
    let group = episodic.get(groupKey);
    if (!group) {
      const parsed = splitTitleYear(showName);
      // 该剧的任务记录（任务 title 可能带/不带年份，用归一化片名比对；合集下的子剧按片名即可）
      const showTasks = tasks
        .filter((t) => t.kind === showKind)
        .filter((t) => {
          const nt = normalizeTitle(t.title);
          return nt === normalizeTitle(showName) || nt === normalizeTitle(parsed.base) || normalizeTitle(baseNameOfShowDir(t.title)) === normalizeTitle(parsed.base);
        });
      const firstWithCover = showTasks.find((t) => t.meta?.cover);
      const metaShow: LibrarySourceMeta = {
        ...(showTasks[0]?.meta || {}),
        ...(firstWithCover?.meta || {}),
      };
      // tvshow.nfo（剧目录下）
      let tvNfo: ParsedNfo | null = null;
      const tvNfoAbs = resolveAbs(`${dir}/tvshow.nfo`);
      if (tvNfoAbs) tvNfo = await readNfo(tvNfoAbs);
      const localPoster = posterDirMap.get(normPathKey(dir));
      // 合集目录下的子剧若无自己的封面，回退用上级合集目录的封面（如漫威合集统一海报）。
      // 只对「合集目录下的剧根」（dir 段数 > 2）回退，普通剧（tv/<剧名>）不跨层。
      let fallbackPoster: string | undefined;
      const dirSegCount = dir.split('/').length;
      if (!localPoster && dirSegCount > 2) {
        const parentDir = dir.slice(0, dir.lastIndexOf('/'));
        if (isCollectionShowDirName(parentDir.split('/').pop() || '')) {
          fallbackPoster = posterDirMap.get(normPathKey(parentDir));
        }
      }
      const metaActorList = metaActors(metaShow);
      const metaGenreList = metaGenres(metaShow);
      group = {
        // 普通剧沿用 `<kind>:<剧名目录>`（保持已有 id 与播放历史稳定）；合集下的子剧用 `<kind>:<合集>/<剧名>`
        id: dir === `${e.kind}/${showName}` ? `${showKind}:${showName}` : `${showKind}:${dir}`,
        kind: showKind,
        showName,
        dir,
        title: sanitizeName(
          parsed.base || (showTasks[0]?.title ? showTasks[0].title.replace(/\s*\((?:19|20)\d{2}\)\s*$/, '') : '') || tvNfo?.title || tvNfo?.showTitle || showName,
          showName || '未命名'
        ),
        year: showTasks[0]?.year || tvNfo?.year || parsed.year || undefined,
        desc: metaShow.desc || tvNfo?.plot || undefined,
        actors: metaActorList.length > 0 ? metaActorList : (tvNfo?.actors ?? []),
        director: metaShow.director || tvNfo?.director || undefined,
        genres: metaGenreList.length > 0 ? metaGenreList : (tvNfo?.genres ?? []),
        area: metaShow.area || tvNfo?.country || undefined,
        posterUrl: pickPosterUrl(localPoster || fallbackPoster, metaShow.cover),
        updatedAt: undefined,
        size: 0,
        episodes: [],
      };
      episodic.set(groupKey, group);
    }

    // 季子目录名：优先用索引记录的 seasonDir；旧索引/任务回填条目没有时，从文件路径相对剧根
    // 推导（tv/<剧>/<季目录>/… 或 tv/<合集>/<剧>/<季目录>/…）。
    const derivedSeasonDir = (() => {
      if (e.seasonDir) return e.seasonDir;
      const rootPrefix = `${dir}/`;
      const normOut = e.outputPath.replace(/\\/g, '/');
      if (!normOut.toLowerCase().startsWith(rootPrefix.toLowerCase())) return undefined;
      const segs = normOut.slice(rootPrefix.length).split('/');
      segs.pop(); // 去掉文件名
      const hit = segs.map((s) => parseSeasonDirName(s)).find(Boolean);
      return hit?.dirName;
    })();
    const episode: LibraryBrowseEpisode = {
      episode: e.episode || 1,
      season: e.season || 1,
      url: mediaUrl(e.outputPath),
      outputPath: e.outputPath,
      title: task?.episodeTitle || undefined,
      size: e.size,
      durationSeconds: task?.durationSeconds,
      seasonDir: derivedSeasonDir,
    };
    const sameEpisode = group.episodes.some(
      (x) => x.season === episode.season && x.episode === episode.episode
    );
    if (derivedSeasonDir) {
      let bySeason = seasonDirsByShow.get(groupKey);
      if (!bySeason) {
        bySeason = new Map<number, string[]>();
        seasonDirsByShow.set(groupKey, bySeason);
      }
      const names = bySeason.get(episode.season) || [];
      if (!names.includes(derivedSeasonDir)) {
        names.push(derivedSeasonDir);
        bySeason.set(episode.season, names);
      }
    }
    if (!sameEpisode) group.episodes.push(episode);
    group.size += e.size;
    const updated = Math.round(task?.finishedAt || task?.updatedAt || e.mtimeMs || 0);
    if (updated > (group.updatedAt || 0)) group.updatedAt = updated || undefined;
  }

  const showItems: LibraryBrowseItem[] = [];
  for (const [groupKey, g] of episodic.entries()) {
    g.episodes.sort((a, b) => a.season - b.season || a.episode - b.episode);
    // 同一季有多个季目录（如 生活大爆炸：短名「生活大爆炸第01季」+ 长名「生活大爆炸 第一季[全17集]…」，
    // 同季同集去重只保留先到的一条）：季标题取该季**所有出现过**的季目录名里最短的那个，
    // 避免拼接满屏压制信息的长目录名；去重后 episodes 里只剩其中一个名字，不能只看 episodes。
    const seasonDirOf = new Map<number, string>();
    for (const [season, names] of seasonDirsByShow.get(groupKey) || []) {
      for (const name of names) {
        const prev = seasonDirOf.get(season);
        if (!prev || name.length < prev.length) seasonDirOf.set(season, name);
      }
    }
    for (const ep of g.episodes) {
      if (!ep.seasonDir) continue;
      const prev = seasonDirOf.get(ep.season);
      if (!prev || ep.seasonDir.length < prev.length) seasonDirOf.set(ep.season, ep.seasonDir);
    }
    for (const ep of g.episodes) {
      const best = seasonDirOf.get(ep.season);
      if (best && best !== ep.seasonDir) ep.seasonDir = best;
    }
    const { dir: _dir, ...rest } = g;
    void _dir;
    showItems.push(rest);
  }

  const all = [...movieItems, ...showItems];
  all.sort((a, b) => {
    const ta = a.updatedAt || 0;
    const tb = b.updatedAt || 0;
    if (tb !== ta) return tb - ta;
    return a.title.localeCompare(b.title, 'zh-Hans-CN');
  });

  return {
    items: all,
    stats: {
      movies: movieItems.length,
      shows: showItems.length,
      episodes: showItems.reduce((n, it) => n + it.episodes.length, 0),
    },
  };
}

/** 未启用的空响应 */
export function emptyBrowseResponse(now = Date.now()): LibraryBrowseResponse {
  return { enabled: false, items: [], scannedAt: now };
}
