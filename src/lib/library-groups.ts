/**
 * 入库任务分组（纯逻辑，前后端无关，可在 vitest 里直接测）：
 *
 * - 剧集 / 综艺（kind !== 'movie'）按「类型 + 片名 + 年份 + 季」聚合成一个剧集组，
 *   组内按集号升序排列；任务面板上以折叠组展示（点组头展开/收起单集详情）。
 * - 电影不分组：一部电影就是一个独立任务，仍按原样平铺；
 *   分组只解决「一部剧几十集撑爆列表」的问题，电影没有这个诉求。
 * - 组按最近更新时间倒序（正在下载的剧自然浮到最上面）。
 */

/** 分组需要的最小任务字段（客户端 `LibraryTask` 与 `library-types` 的 `LibraryTask` 都满足） */
export interface LibraryTaskLike {
  id: string;
  kind: 'movie' | 'tv' | 'variety';
  title: string;
  year?: string;
  season: number;
  episode: number;
  status: string;
  progress: number;
  createdAt: number;
  updatedAt: number;
}

/** 一个剧集/综艺的分组（同一部剧同一季的全部单集任务） */
export interface LibraryTaskGroup<T extends LibraryTaskLike = LibraryTaskLike> {
  /** 分组键：`kind|title(小写去空白)|year|season` */
  key: string;
  /** 剧集 / 综艺（电影不进分组） */
  kind: LibraryTaskLike['kind'];
  title: string;
  year?: string;
  season: number;
  /** 组内单集任务，按集号升序（同集号按创建时间升序） */
  tasks: T[];
  total: number;
  /** 已完成集数 */
  completed: number;
  /** 失败集数 */
  failed: number;
  /** 进行中的集数（waiting + downloading + processing） */
  active: number;
  /** 其中排队中（waiting）的集数 */
  waiting: number;
  /** 汇总进度 0-100：各集进度（完成按 100）的算术平均后四舍五入 */
  progress: number;
  /** 组内最近活跃时间（排序用） */
  latestAt: number;
}

export interface LibraryTaskBuckets<T extends LibraryTaskLike = LibraryTaskLike> {
  /** 剧集/综艺分组（最近活跃在前） */
  groups: LibraryTaskGroup<T>[];
  /** 电影任务（保持服务端返回顺序：最新在前） */
  movies: T[];
}

/** 任务是否已完成（终态之一） */
function isCompleted(t: LibraryTaskLike): boolean {
  return t.status === 'completed';
}

/** 分组键：同名剧同季归一组；电影不参与分组（返回唯一键也便于调试） */
export function libraryTaskGroupKey(
  t: Pick<LibraryTaskLike, 'kind' | 'title' | 'year' | 'season' | 'id'>
): string {
  const title = (t.title || '').trim().toLowerCase();
  if (t.kind === 'movie') return `movie|${title}|${t.id}`;
  return `${t.kind}|${title}|${t.year || ''}|${t.season || 0}`;
}

/** 单集进度百分比（与任务进度条同口径：完成固定 100，越界夹到 0..100） */
function taskProgress(t: LibraryTaskLike): number {
  if (isCompleted(t)) return 100;
  const p = Number.isFinite(t.progress) ? t.progress : 0;
  return Math.max(0, Math.min(100, p));
}

/**
 * 把任务列表分成「剧集分组 + 电影平铺」。
 *
 * 纯函数、不修改入参；同一部剧的多集任务合并为一个组，
 * 组内按集号升序、组间按最近更新时间倒序。
 */
export function groupLibraryTasks<T extends LibraryTaskLike>(tasks: T[]): LibraryTaskBuckets<T> {
  const map = new Map<string, T[]>();
  const movies: T[] = [];
  for (const t of tasks) {
    if (t.kind === 'movie') {
      movies.push(t);
      continue;
    }
    const key = libraryTaskGroupKey(t);
    const arr = map.get(key);
    if (arr) arr.push(t);
    else map.set(key, [t]);
  }

  const groups: LibraryTaskGroup<T>[] = [];
  for (const [key, list] of map) {
    const sorted = [...list].sort((a, b) => a.episode - b.episode || a.createdAt - b.createdAt);
    const first = sorted[0];
    let completed = 0;
    let failed = 0;
    let active = 0;
    let waiting = 0;
    let progressSum = 0;
    let latestAt = 0;
    for (const t of sorted) {
      if (t.status === 'completed') completed++;
      else if (t.status === 'failed') failed++;
      else {
        active++;
        if (t.status === 'waiting') waiting++;
      }
      progressSum += taskProgress(t);
      latestAt = Math.max(latestAt, t.updatedAt || 0, t.createdAt || 0);
    }
    groups.push({
      key,
      kind: first.kind,
      title: first.title,
      year: first.year,
      season: first.season || 0,
      tasks: sorted,
      total: sorted.length,
      completed,
      failed,
      active,
      waiting,
      progress: Math.round(progressSum / sorted.length),
      latestAt,
    });
  }
  groups.sort((a, b) => b.latestAt - a.latestAt || a.title.localeCompare(b.title));
  return { groups, movies };
}

/** 组头摘要文案：`已完成 3/8 · 进行中 1 · 失败 1`（与安卓端逐字一致） */
export function libraryGroupSummary(
  g: Pick<LibraryTaskGroup, 'total' | 'completed' | 'failed' | 'active' | 'waiting'>
): string {
  const parts = [`已完成 ${g.completed}/${g.total}`];
  if (g.active > 0) parts.push(g.waiting === g.active ? `排队 ${g.waiting}` : `进行中 ${g.active}`);
  if (g.failed > 0) parts.push(`失败 ${g.failed}`);
  return parts.join(' · ');
}
