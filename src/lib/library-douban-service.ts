/**
 * 媒体库 ↔ 豆瓣关联服务（服务端）：
 *
 * - 豆瓣搜索：`movie.douban.com/j/subject_suggest?q=`（与补海报兜底同一接口，实测可用）
 * - 豆瓣条目详情：`m.douban.com/rexxar/api/v2/{movie|tv}/{id}`（带 Referer，电影路径对剧集会 301 到 tv）
 * - 关联落盘：`<LIBRARY_DATA_DIR>/library-douban-links.json`
 *   `{ links: { itemId: 关联 }, attempts: { itemId: 上次自动匹配失败时间 }, unlinked: { itemId: 手动解除时间 } }`
 * - 自动匹配：浏览接口发现未关联条目时后台排队（并发 2），按片名候选 + 年份 + 类型打分挑最匹配的词条；
 *   失败 6 小时内不重复打豆瓣；手动解除的条目不参与自动匹配。
 *
 * 纯匹配 / 解析逻辑在 library-douban.ts（无 node 依赖）。
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import { fetchUpstream, getCache, setCache } from './fetch-utils';
import {
  DOUBAN_UA,
  doubanQueryVariants,
  parseDoubanSuggest,
  parseDoubanSubject,
  rankDoubanCandidates,
  type DoubanCandidate,
  type LibraryDoubanLink,
} from './library-douban';
import type { LibraryKind } from './library-types';

/** 豆瓣 suggest 结果缓存时长 */
const SUGGEST_CACHE_TTL_MS = 10 * 60 * 1000;
/** 豆瓣条目详情缓存时长 */
const SUBJECT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/** 自动匹配失败后的冷却时间（期间浏览不再重复请求豆瓣） */
export const AUTO_MATCH_RETRY_MS = 6 * 60 * 60 * 1000;
/** 自动匹配并发数（豆瓣有频控，不宜过高） */
const AUTO_MATCH_CONCURRENCY = 2;

const SUGGEST_URL = 'https://movie.douban.com/j/subject_suggest';
const REXXAR_BASE = 'https://m.douban.com/rexxar/api/v2';

/** 自动匹配目标（由 browse 条目精简而来） */
export interface LibraryDoubanTarget {
  /** 媒体库条目稳定 ID（movie:<outputPath> / tv:<剧名目录> / variety:<剧名目录>） */
  id: string;
  title: string;
  year?: string;
  kind?: LibraryKind;
}

export interface LibraryDoubanStoreData {
  links: Record<string, LibraryDoubanLink>;
  attempts: Record<string, number>;
  unlinked: Record<string, number>;
}

interface DoubanStoreHolder {
  dir: string;
  loaded: boolean;
  loading: Promise<void> | null;
  data: LibraryDoubanStoreData;
  writeChain: Promise<void>;
  queue: Map<string, LibraryDoubanTarget>;
  running: boolean;
}

const HOLDER_KEY = '__libretv_library_douban_links__';

function currentDataDir(): string {
  return (process.env.LIBRARY_DATA_DIR || '/data').trim().replace(/\/+$/, '') || '/data';
}

/** 关联数据文件路径（与 library-settings.json 同在数据目录） */
export function libraryDoubanLinksFile(dir = currentDataDir()): string {
  return path.join(dir, 'library-douban-links.json');
}

function emptyStoreData(): LibraryDoubanStoreData {
  return { links: {}, attempts: {}, unlinked: {} };
}

function normalizeStoreData(raw: unknown): LibraryDoubanStoreData {
  const out = emptyStoreData();
  if (!raw || typeof raw !== 'object') return out;
  const r = raw as Record<string, unknown>;
  const links = r.links && typeof r.links === 'object' ? (r.links as Record<string, unknown>) : {};
  for (const [key, value] of Object.entries(links)) {
    if (!value || typeof value !== 'object') continue;
    const v = value as Partial<LibraryDoubanLink>;
    if (typeof v.subjectId !== 'string' || !/^\d+$/.test(v.subjectId)) continue;
    if (typeof v.title !== 'string' || !v.title.trim()) continue;
    out.links[key] = {
      ...v,
      subjectId: v.subjectId,
      title: v.title.trim(),
      linkedAt: typeof v.linkedAt === 'number' ? v.linkedAt : 0,
    };
  }
  for (const key of ['attempts', 'unlinked'] as const) {
    const src = r[key] && typeof r[key] === 'object' ? (r[key] as Record<string, unknown>) : {};
    for (const [id, at] of Object.entries(src)) {
      if (typeof at === 'number' && Number.isFinite(at) && at > 0) out[key][id] = at;
    }
  }
  return out;
}

function getHolder(): DoubanStoreHolder {
  const g = globalThis as unknown as Record<string, DoubanStoreHolder | undefined>;
  const dir = currentDataDir();
  let holder = g[HOLDER_KEY];
  if (!holder || holder.dir !== dir) {
    holder = {
      dir,
      loaded: false,
      loading: null,
      data: emptyStoreData(),
      writeChain: Promise.resolve(),
      queue: new Map(),
      running: false,
    };
    g[HOLDER_KEY] = holder;
  }
  return holder;
}

async function ensureStoreLoaded(): Promise<DoubanStoreHolder> {
  const holder = getHolder();
  if (holder.loaded) return holder;
  if (!holder.loading) {
    holder.loading = (async () => {
      try {
        const raw = await fsp.readFile(libraryDoubanLinksFile(holder.dir), 'utf8');
        holder.data = normalizeStoreData(JSON.parse(raw));
      } catch {
        // 文件不存在或损坏：按空数据起步，不影响浏览
        holder.data = emptyStoreData();
      }
      holder.loaded = true;
      holder.loading = null;
    })();
  }
  await holder.loading;
  return holder;
}

/** 串行原子写盘（tmp + rename）；失败只记日志，不打断调用方 */
function persist(holder: DoubanStoreHolder): Promise<void> {
  const run = async () => {
    await fsp.mkdir(holder.dir, { recursive: true });
    const file = libraryDoubanLinksFile(holder.dir);
    const tmp = `${file}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(holder.data, null, 2), 'utf8');
    await fsp.rename(tmp, file);
  };
  holder.writeChain = holder.writeChain.then(run, run);
  return holder.writeChain.catch((err) => {
    console.warn(`[LibreTV] 保存豆瓣关联数据失败：${err instanceof Error ? err.message : String(err)}`);
  });
}

async function mutateStore(mutator: (data: LibraryDoubanStoreData) => void): Promise<void> {
  const holder = await ensureStoreLoaded();
  mutator(holder.data);
  await persist(holder);
}

/** 读取全部关联（itemId → 关联详情）；只读快照 */
export async function listLibraryDoubanLinks(): Promise<Record<string, LibraryDoubanLink>> {
  const holder = await ensureStoreLoaded();
  return { ...holder.data.links };
}

/** 按片名搜索豆瓣候选（suggest 接口，结果缓存 10 分钟） */
export async function searchDoubanSubjects(query: string): Promise<DoubanCandidate[]> {
  const q = (query || '').trim().slice(0, 60);
  if (!q) return [];
  const cacheKey = `libdouban:suggest:${q}`;
  const cached = getCache<DoubanCandidate[]>(cacheKey);
  if (cached) return cached;
  const res = await fetchUpstream(`${SUGGEST_URL}?q=${encodeURIComponent(q)}`, {
    timeoutMs: 8000,
    headers: { 'User-Agent': DOUBAN_UA, Referer: 'https://movie.douban.com/', Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`豆瓣搜索失败（HTTP ${res.status}）`);
  const items = parseDoubanSuggest(await res.json());
  setCache(cacheKey, items, SUGGEST_CACHE_TTL_MS);
  return items;
}

/** 拉取豆瓣条目详情（电影路径对剧集会自动 301 到 tv 路径；失败再试 tv 路径），结果缓存 24 小时 */
export async function fetchDoubanSubject(subjectId: string): Promise<LibraryDoubanLink> {
  const id = String(subjectId || '').trim();
  if (!/^\d{4,12}$/.test(id)) throw new Error('豆瓣条目 ID 不合法');
  const cacheKey = `libdouban:subject:${id}`;
  const cached = getCache<LibraryDoubanLink>(cacheKey);
  if (cached) return cached;
  const headers = { 'User-Agent': DOUBAN_UA, Referer: 'https://m.douban.com/', Accept: 'application/json' };
  let lastError = '';
  for (const type of ['movie', 'tv'] as const) {
    try {
      const res = await fetchUpstream(`${REXXAR_BASE}/${type}/${id}`, { timeoutMs: 8000, headers });
      if (!res.ok) {
        lastError = `HTTP ${res.status}`;
        continue;
      }
      const parsed = parseDoubanSubject(await res.json(), id);
      if (parsed) {
        setCache(cacheKey, parsed, SUBJECT_CACHE_TTL_MS);
        return parsed;
      }
      lastError = '返回内容无法解析';
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  throw new Error(`豆瓣条目详情获取失败${lastError ? `（${lastError}）` : ''}`);
}

/**
 * 为单个媒体库条目匹配最合适的豆瓣词条（不落盘）：
 * 按片名候选顺序搜索 → 打分排序 → 逐个取详情校验类型（电影↔movie，剧集/综艺↔tv）。
 */
export async function matchLibraryDouban(target: LibraryDoubanTarget): Promise<LibraryDoubanLink | null> {
  const variants = doubanQueryVariants(target.title || '');
  for (const variant of variants) {
    let candidates: DoubanCandidate[] = [];
    try {
      candidates = await searchDoubanSubjects(variant);
    } catch (err) {
      console.warn(
        `[LibreTV] 豆瓣搜索失败（${variant}）：${err instanceof Error ? err.message : String(err)}`
      );
      continue;
    }
    if (candidates.length === 0) continue;
    const ranked = rankDoubanCandidates(candidates, { title: variant, year: target.year, kind: target.kind });
    for (const cand of ranked.slice(0, 3)) {
      const detail = await fetchDoubanSubject(cand.id).catch(() => null);
      if (!detail) continue;
      if (detail.kind && target.kind) {
        const wantTv = target.kind !== 'movie';
        if (wantTv !== (detail.kind === 'tv')) continue;
      }
      return { ...detail, manual: false, linkedAt: Date.now() };
    }
  }
  return null;
}

/** 后台自动匹配队列的排空（并发 2；新目标入队可继续追加） */
async function drainAutoMatchQueue(holder: DoubanStoreHolder): Promise<void> {
  const worker = async (): Promise<void> => {
    for (;;) {
      const next = holder.queue.values().next();
      if (next.done) return;
      const target = next.value;
      holder.queue.delete(target.id);
      try {
        const link = await matchLibraryDouban(target);
        await mutateStore((data) => {
          // 匹配期间用户已手动关联 / 解除：以用户操作为准
          if (data.links[target.id] || data.unlinked[target.id]) return;
          if (link) {
            data.links[target.id] = { ...link, manual: false, linkedAt: Date.now() };
            delete data.attempts[target.id];
          } else {
            data.attempts[target.id] = Date.now();
          }
        });
      } catch {
        await mutateStore((data) => {
          if (data.links[target.id] || data.unlinked[target.id]) return;
          data.attempts[target.id] = Date.now();
        });
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: AUTO_MATCH_CONCURRENCY }, () => worker()));
  } finally {
    holder.running = false;
    if (holder.queue.size > 0) {
      holder.running = true;
      void drainAutoMatchQueue(holder);
    }
  }
}

/**
 * 把未关联的条目排进后台自动匹配队列；返回当前是否还有匹配在进行/排队
 * （客户端据此决定是否稍后刷新浏览结果）。不阻塞调用方。
 */
export async function scheduleLibraryDoubanAutoMatch(
  targets: LibraryDoubanTarget[]
): Promise<boolean> {
  const holder = await ensureStoreLoaded();
  const now = Date.now();
  let added = 0;
  for (const t of targets) {
    if (!t || !t.id || !t.title) continue;
    if (holder.queue.has(t.id)) continue;
    if (holder.data.links[t.id]) continue;
    if (holder.data.unlinked[t.id]) continue;
    const attemptedAt = holder.data.attempts[t.id] || 0;
    if (attemptedAt && now - attemptedAt < AUTO_MATCH_RETRY_MS) continue;
    holder.queue.set(t.id, t);
    added += 1;
  }
  if (holder.queue.size > 0 && !holder.running) {
    holder.running = true;
    void drainAutoMatchQueue(holder);
  }
  return holder.running || added > 0;
}

/** 手动关联：按所选豆瓣条目 id 拉详情并落盘（manual=true） */
export async function linkLibraryDoubanSubject(
  itemId: string,
  subjectId: string
): Promise<LibraryDoubanLink> {
  const id = (itemId || '').trim();
  if (!id || id.length > 500) throw new Error('条目 ID 不合法');
  const detail = await fetchDoubanSubject(subjectId);
  const saved: LibraryDoubanLink = { ...detail, manual: true, linkedAt: Date.now() };
  await mutateStore((data) => {
    data.links[id] = saved;
    delete data.unlinked[id];
    delete data.attempts[id];
  });
  return saved;
}

/** 重新自动匹配指定条目并落盘（manual=false）；找不到匹配返回 null */
export async function autoLinkLibraryDouban(
  target: LibraryDoubanTarget
): Promise<LibraryDoubanLink | null> {
  const id = (target.id || '').trim();
  if (!id || id.length > 500) throw new Error('条目 ID 不合法');
  const title = (target.title || '').trim();
  if (!title) throw new Error('缺少条目片名');
  const matched = await matchLibraryDouban({ ...target, id, title });
  if (!matched) return null;
  const saved: LibraryDoubanLink = { ...matched, manual: false, linkedAt: Date.now() };
  await mutateStore((data) => {
    data.links[id] = saved;
    delete data.unlinked[id];
    delete data.attempts[id];
  });
  return saved;
}

/** 手动解除关联：删除关联并记入手动解除名单（自动匹配不再覆盖） */
export async function unlinkLibraryDouban(itemId: string): Promise<void> {
  const id = (itemId || '').trim();
  if (!id) return;
  await mutateStore((data) => {
    delete data.links[id];
    data.unlinked[id] = Date.now();
  });
}

/** 等待后台自动匹配队列清空（测试 / 运维排查用） */
export async function waitLibraryDoubanAutoMatchIdle(timeoutMs = 5000): Promise<void> {
  const holder = getHolder();
  const deadline = Date.now() + timeoutMs;
  while (holder.running || holder.queue.size > 0) {
    if (Date.now() > deadline) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  // 最后一次写盘落定
  await holder.writeChain.catch(() => {});
}
