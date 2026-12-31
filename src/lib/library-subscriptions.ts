import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { getLibraryConfig, isLibraryEnabled } from './library-config';
import { fetchCmsDetail } from './cms-detail';
import { baseNameOfShowDir, getLibraryIndex } from './library-index';
import { buildLibraryPaths, sanitizeName } from './library-naming';
import { MAX_LIBRARY_BATCH_EPISODES } from './library-types';
import type {
  CreateLibrarySubscriptionRequest,
  LibraryKind,
  LibrarySourceMeta,
  LibrarySubscription,
} from './library-types';

/**
 * 订阅追更（服务端）：已订阅的剧集/综艺，当前已有的集与之后上游新增的集都会自动入库。
 *
 * 持久化：`<LIBRARY_DATA_DIR>/library-subscriptions.json`（原子写：tmp + rename）。
 * 定时：进程内每小时检查一次（globalThis 单例 + unref 定时器，避免热更重复启动/拖住退出）；
 *       进程重启后若距上次检查已超过 1 小时，启动后稍作延迟补检一次。
 * 检查流程：重新拉上游详情（fetchCmsDetail，不复用 60s 缓存）→ 取最新剧集列表 →
 *       跳过已处理过的集号、任务列表里已存在的集、媒体库目录索引里已有的集 →
 *       剩余新集按 200 集一段调 createLibraryBatch 入队（与手动批量入库同一套校验/水位判断）。
 * 失败只记录在该订阅的 lastError 上，不影响其它订阅；下一次检查自动重试。
 *
 * 刷新恢复（20261229）：每轮检查完订阅后，把任务列表里所有 failed 任务（排除「已取消」与
 * 「任务超时」）自动退回等待队列重试；确定性失败先按片名在配置源中自动换源再重试。
 */

export const SUBSCRIPTION_CHECK_INTERVAL_MS = 60 * 60 * 1000;
/** 启动补检的延迟：给进程启动/任务恢复让路，不抢在首屏之前打上游 */
const STARTUP_CATCH_UP_DELAY_MS = 15_000;

interface SubscriptionState {
  subscriptions: LibrarySubscription[];
  loaded: boolean;
  /** 正在执行全量检查（防止定时器与手动「全部检查」重叠） */
  checkingAll: boolean;
  /** 正在单个检查的订阅 id（防止同一条订阅被并发检查重复入队） */
  checkingIds: Set<string>;
  persistChain: Promise<void>;
}

const GLOBAL_KEY = '__libretv_library_subs_state__';
const TIMER_KEY = '__libretv_library_subs_timer__';
const CATCHUP_KEY = '__libretv_library_subs_catchup__';

function getState(): SubscriptionState {
  const g = globalThis as unknown as Record<string, SubscriptionState | undefined>;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = {
      subscriptions: [],
      loaded: false,
      checkingAll: false,
      checkingIds: new Set(),
      persistChain: Promise.resolve(),
    };
  }
  return g[GLOBAL_KEY]!;
}

/** 测试用：清掉进程内订阅状态（模拟重启） */
export function resetSubscriptionState(): void {
  const g = globalThis as unknown as Record<string, unknown>;
  delete g[GLOBAL_KEY];
}

export function subscriptionFile(dataDir: string): string {
  return path.join(dataDir, 'library-subscriptions.json');
}

async function readSubscriptionsFile(dataDir: string): Promise<LibrarySubscription[]> {
  try {
    const raw = await fsp.readFile(subscriptionFile(dataDir), 'utf8');
    const data = JSON.parse(raw) as { subscriptions?: LibrarySubscription[] };
    return Array.isArray(data.subscriptions) ? data.subscriptions : [];
  } catch {
    return [];
  }
}

async function persistSubscriptions(): Promise<void> {
  if (!isLibraryEnabled()) return;
  const state = getState();
  const cfg = getLibraryConfig();
  const snapshot = JSON.stringify({ subscriptions: state.subscriptions }, null, 2);
  state.persistChain = state.persistChain
    .then(async () => {
      await fsp.mkdir(cfg.dataDir, { recursive: true });
      const file = subscriptionFile(cfg.dataDir);
      const tmp = `${file}.tmp`;
      await fsp.writeFile(tmp, snapshot, 'utf8');
      await fsp.rename(tmp, file);
    })
    .catch((err) => {
      console.warn('[LibreTV] 订阅数据写盘失败：', err instanceof Error ? err.message : err);
    });
  await state.persistChain;
}

async function ensureSubscriptionsLoaded(): Promise<void> {
  const state = getState();
  if (state.loaded) return;
  state.loaded = true;
  if (!isLibraryEnabled()) return;
  const cfg = getLibraryConfig();
  state.subscriptions = await readSubscriptionsFile(cfg.dataDir);
  ensureSubscriptionScheduler();
}

/** 片名归一化：去非法字符、去末尾年份后缀、统一小写（与媒体库目录名可比） */
function normalizeShowTitle(raw: string | undefined): string {
  const cleaned = sanitizeName(raw || '', '');
  if (!cleaned) return '';
  return baseNameOfShowDir(cleaned).trim().toLowerCase();
}

/** 规范化后的创建订阅请求（season 已补默认值，不再是可选） */
export type NormalizedCreateSubscriptionRequest = Omit<CreateLibrarySubscriptionRequest, 'season'> & {
  season: number;
};

/** 校验并规范化创建订阅请求体 */
export function parseCreateSubscriptionRequest(body: unknown): NormalizedCreateSubscriptionRequest {
  if (!body || typeof body !== 'object') throw new Error('请求体必须是 JSON 对象');
  const r = body as Record<string, unknown>;
  const kind = r.kind;
  if (kind !== 'tv' && kind !== 'variety') throw new Error('订阅的 kind 必须是 tv / variety');
  const rawTitle = typeof r.title === 'string' ? r.title.trim() : '';
  const title = sanitizeName(rawTitle, '');
  if (!rawTitle || !title) throw new Error('缺少片名 title');

  const srcRaw = (r.source && typeof r.source === 'object' ? r.source : null) as Record<string, unknown> | null;
  if (!srcRaw) throw new Error('缺少点播源配置 source');
  const sourceUrl = typeof srcRaw.url === 'string' ? srcRaw.url.trim() : '';
  if (!/^https?:\/\//i.test(sourceUrl)) throw new Error('source.url 必须是 http/https 地址');
  const sourceDetail = typeof srcRaw.detail === 'string' && srcRaw.detail.trim() ? srcRaw.detail.trim() : undefined;
  if (sourceDetail && !/^https?:\/\//i.test(sourceDetail)) throw new Error('source.detail 必须是 http/https 地址');
  const source = {
    key: typeof srcRaw.key === 'string' ? srcRaw.key.trim() : '',
    name: typeof srcRaw.name === 'string' ? srcRaw.name.trim() : '',
    url: sourceUrl,
    ...(sourceDetail ? { detail: sourceDetail } : {}),
  };

  const vodId = typeof r.vodId === 'string' ? r.vodId.trim() : String(r.vodId ?? '').trim();
  if (!vodId || !/^[\w-]+$/.test(vodId)) throw new Error('无效的影片 ID（vodId）');

  const toInt = (v: unknown, fallback: number): number => {
    const n = parseInt(String(v ?? ''), 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const season = toInt(r.season, 1);
  const year = typeof r.year === 'string' && r.year.trim() ? r.year.trim() : undefined;

  if (!Array.isArray(r.episodes) || r.episodes.length === 0) throw new Error('缺少集列表 episodes');
  if (r.episodes.length > MAX_LIBRARY_BATCH_EPISODES) {
    throw new Error(`单次最多订阅 ${MAX_LIBRARY_BATCH_EPISODES} 集，当前 ${r.episodes.length} 集`);
  }
  const seen = new Set<number>();
  const episodes: CreateLibrarySubscriptionRequest['episodes'] = [];
  for (let i = 0; i < r.episodes.length; i++) {
    const raw = r.episodes[i];
    if (!raw || typeof raw !== 'object') throw new Error(`第 ${i + 1} 项不是合法的集信息`);
    const e = raw as Record<string, unknown>;
    const episode = toInt(e.episode, 0);
    if (!episode) throw new Error(`第 ${i + 1} 项缺少合法的集号 episode`);
    if (seen.has(episode)) continue; // 重复集号只取第一条，宽容处理
    const url = typeof e.url === 'string' ? e.url.trim() : '';
    if (!/^https?:\/\//i.test(url)) continue; // 缺地址的集跳过（与入库弹窗「跳过缺地址集」一致）
    seen.add(episode);
    episodes.push({ episode, url });
  }
  episodes.sort((a, b) => a.episode - b.episode);
  if (episodes.length === 0) throw new Error('没有可入库的集（缺少合法播放地址）');

  const metaRaw = (r.meta && typeof r.meta === 'object' ? r.meta : {}) as Record<string, unknown>;
  const strOpt = (v: unknown): string | undefined => {
    if (typeof v !== 'string') return undefined;
    const s = v.trim();
    return s || undefined;
  };
  const meta: LibrarySourceMeta = {
    cover: strOpt(metaRaw.cover),
    desc: strOpt(metaRaw.desc),
    typeName: strOpt(metaRaw.typeName),
    area: strOpt(metaRaw.area),
    director: strOpt(metaRaw.director),
    actor: strOpt(metaRaw.actor),
    remarks: strOpt(metaRaw.remarks),
    sourceName: strOpt(metaRaw.sourceName),
  };
  return { kind, title, year, season, source, vodId, episodes, meta };
}

/** 收集「已经处理过」的集号：任务列表同片同季的集 + 媒体库目录索引里已有的集 */
async function collectExistingEpisodes(
  kind: LibraryKind,
  title: string,
  year: string | undefined,
  season: number
): Promise<Set<number>> {
  const set = new Set<number>();
  const titleKey = normalizeShowTitle(title);
  // 动态引入 library-service：避免与 service → subscriptions（启动定时器）形成静态循环依赖
  const service = await import('./library-service');
  const tasks = await service.listLibraryTasks();
  for (const t of tasks) {
    if (t.kind !== kind || t.season !== season || t.episode <= 0) continue;
    if (normalizeShowTitle(t.title) !== titleKey) continue;
    set.add(t.episode);
  }
  const index = await getLibraryIndex();
  for (const e of index) {
    // 20261231：综艺与剧集同存 tv/ 目录，目录扫描只能得到 tv，综艺订阅需同时接受 tv 目录条目
    const kindOk = e.kind === kind || (kind === 'variety' && e.kind === 'tv');
    if (!kindOk || e.season !== season || e.episode <= 0) continue;
    if (normalizeShowTitle(e.baseName) !== titleKey) continue;
    set.add(e.episode);
  }
  void year;
  return set;
}

export async function listSubscriptions(): Promise<LibrarySubscription[]> {
  await ensureSubscriptionsLoaded();
  return getState().subscriptions;
}

export async function getSubscription(id: string): Promise<LibrarySubscription | undefined> {
  await ensureSubscriptionsLoaded();
  return getState().subscriptions.find((s) => s.id === id);
}

/**
 * 创建订阅：把当前上游已有、且还没入库/入队的集先批量入队，
 * 之后的更新由每小时检查补齐。重复订阅（同源同 ID 同季）直接报错。
 */
export async function createSubscription(
  body: unknown
): Promise<{ subscription: LibrarySubscription; created: { episodes: number[] } }> {
  if (!isLibraryEnabled()) throw new Error('服务器未启用媒体库入库（缺少 LIBRARY_ROOT 配置）');
  // 先确保任务队列已加载（订阅入队复用 createLibraryBatch 的校验与磁盘水位判断）
  const service = await import('./library-service');
  await service.ensureLibraryLoaded();
  await ensureSubscriptionsLoaded();

  const req = parseCreateSubscriptionRequest(body);
  const state = getState();
  const dup = state.subscriptions.find(
    (s) => s.vodId === req.vodId && s.season === req.season && s.source.url === req.source.url
  );
  if (dup) throw new Error(`《${req.title}》第 ${req.season} 季已订阅，无需重复订阅`);

  const existing = await collectExistingEpisodes(req.kind, req.title, req.year, req.season);
  const missing = req.episodes.filter((e) => !existing.has(e.episode));
  const createdEpisodes: number[] = [];
  for (let i = 0; i < missing.length; i += MAX_LIBRARY_BATCH_EPISODES) {
    const chunk = missing.slice(i, i + MAX_LIBRARY_BATCH_EPISODES);
    const tasks = await service.createLibraryBatch({
      kind: req.kind,
      title: req.title,
      year: req.year,
      season: req.season,
      episodes: chunk,
      meta: req.meta,
    });
    for (const t of tasks) createdEpisodes.push(t.episode);
  }

  const now = Date.now();
  const subscription: LibrarySubscription = {
    id: crypto.randomUUID(),
    kind: req.kind,
    title: req.title,
    year: req.year,
    season: req.season,
    source: req.source,
    vodId: req.vodId,
    meta: req.meta || {},
    // 已处理的集号 = 本次入队的 + 任务/媒体库里本来就有的（都指向上游现有集号）
    episodes: Array.from(new Set([...createdEpisodes, ...existing])).sort((a, b) => a - b),
    totalEpisodes: req.episodes.length,
    lastCheckedAt: now,
    createdAt: now,
    updatedAt: now,
  };
  state.subscriptions.unshift(subscription);
  await persistSubscriptions();
  console.info(`[LibreTV] 已订阅《${subscription.title}》第 ${subscription.season} 季，当前入队 ${createdEpisodes.length} 集`);
  return { subscription, created: { episodes: createdEpisodes } };
}

/** 取消订阅：只移除订阅记录，已入队/已下载的内容不受影响 */
export async function removeSubscription(id: string): Promise<boolean> {
  await ensureSubscriptionsLoaded();
  const state = getState();
  const idx = state.subscriptions.findIndex((s) => s.id === id);
  if (idx < 0) return false;
  const [removed] = state.subscriptions.splice(idx, 1);
  await persistSubscriptions();
  console.info(`[LibreTV] 已取消订阅《${removed.title}》第 ${removed.season} 季`);
  return true;
}

/**
 * 媒体库整剧删除时调用：取消与「类型 + 剧名目录」匹配的订阅（避免后续新集又自动下回来）。
 * 匹配按入库命名规范算出的剧名目录比对（去重后忽略大小写），返回取消的订阅数。
 */
export async function removeSubscriptionsForShow(kind: LibraryKind, showName: string): Promise<number> {
  await ensureSubscriptionsLoaded();
  const state = getState();
  const target = showName.trim().toLowerCase();
  if (!target) return 0;
  const removed: LibrarySubscription[] = [];
  for (let i = state.subscriptions.length - 1; i >= 0; i--) {
    const s = state.subscriptions[i];
    // 20261231：综艺与剧集同存 tv 目录，整剧删除时按目录只能得到 tv，需同时匹配综艺订阅
    if (s.kind !== kind && !(kind === 'tv' && s.kind === 'variety')) continue;
    let dirName = '';
    try {
      dirName = buildLibraryPaths({ kind: s.kind, title: s.title, year: s.year, season: s.season }).showName;
    } catch {
      dirName = '';
    }
    if (dirName.trim().toLowerCase() !== target) continue;
    removed.push(s);
    state.subscriptions.splice(i, 1);
  }
  if (removed.length === 0) return 0;
  await persistSubscriptions();
  for (const s of removed) {
    console.info(`[LibreTV] 媒体库整剧删除，已取消订阅《${s.title}》第 ${s.season} 季`);
  }
  return removed.length;
}

/** 单条订阅检查：拉上游最新集列表 → 对比已处理集 → 新集批量入队 */
async function runCheck(sub: LibrarySubscription): Promise<{ added: number[]; total: number }> {
  const detail = await fetchCmsDetail(sub.source, sub.vodId, { useCache: false });
  const valid: Array<{ episode: number; url: string }> = [];
  detail.episodes.forEach((raw, idx) => {
    const u = (raw || '').trim();
    if (/^https?:\/\//i.test(u)) valid.push({ episode: idx + 1, url: u });
  });
  const handled = new Set(sub.episodes);
  const existing = await collectExistingEpisodes(sub.kind, sub.title, sub.year, sub.season);
  const missing = valid.filter((e) => !handled.has(e.episode) && !existing.has(e.episode));
  const added: number[] = [];
  if (missing.length > 0) {
    const service = await import('./library-service');
    for (let i = 0; i < missing.length; i += MAX_LIBRARY_BATCH_EPISODES) {
      const chunk = missing.slice(i, i + MAX_LIBRARY_BATCH_EPISODES);
      const tasks = await service.createLibraryBatch({
        kind: sub.kind,
        title: sub.title,
        year: sub.year,
        season: sub.season,
        episodes: chunk,
        meta: sub.meta,
      });
      for (const t of tasks) added.push(t.episode);
    }
  }
  const now = Date.now();
  sub.episodes = Array.from(new Set([...sub.episodes, ...added, ...existing])).sort((a, b) => a - b);
  sub.totalEpisodes = valid.length;
  sub.lastCheckedAt = now;
  sub.lastError = undefined;
  sub.updatedAt = now;
  if (added.length > 0) {
    console.info(`[LibreTV] 订阅《${sub.title}》第 ${sub.season} 季发现 ${added.length} 个新集，已入队：第 ${added.join('、')} 集`);
  }
  return { added, total: valid.length };
}

/** 立即检查单条订阅（手动触发）；检查失败写入 lastError 并原样抛出 */
export async function checkSubscription(id: string): Promise<{ subscription: LibrarySubscription; added: number[] }> {
  await ensureSubscriptionsLoaded();
  const state = getState();
  const sub = state.subscriptions.find((s) => s.id === id);
  if (!sub) throw new Error('订阅不存在');
  if (state.checkingIds.has(id)) throw new Error('该订阅正在检查中，请稍候');
  state.checkingIds.add(id);
  try {
    const { added } = await runCheck(sub);
    await persistSubscriptions();
    return { subscription: sub, added };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    sub.lastError = msg;
    sub.lastCheckedAt = Date.now();
    sub.updatedAt = Date.now();
    await persistSubscriptions();
    console.warn(`[LibreTV] 订阅《${sub.title}》检查失败：${msg}`);
    throw new Error(msg);
  } finally {
    state.checkingIds.delete(id);
  }
}

/**
 * 检查全部订阅（每小时定时 + 启动补检 + 手动「全部检查」）；单条失败不影响其它。
 * 20261229：订阅检查完成后顺带恢复失败任务——所有 failed 任务（排除已取消/任务超时）自动重试，
 * 其中确定性失败先尝试自动换源（见 library-source-fallback）。
 */
export async function checkAllSubscriptions(): Promise<{
  checked: number;
  added: number;
  failed: number;
  retried: number; //xu 20261229 本轮自动重试的失败任务数
  switched: number; //xu 20261229 其中自动换源的任务数
}> {
  if (!isLibraryEnabled()) return { checked: 0, added: 0, failed: 0, retried: 0, switched: 0 };
  await ensureSubscriptionsLoaded();
  const state = getState();
  if (state.checkingAll) return { checked: 0, added: 0, failed: 0, retried: 0, switched: 0 };
  state.checkingAll = true;
  let checked = 0;
  let added = 0;
  let failed = 0;
  let retried = 0;
  let switched = 0;
  try {
    for (const sub of [...state.subscriptions]) {
      if (state.checkingIds.has(sub.id)) continue;
      state.checkingIds.add(sub.id);
      try {
        const r = await runCheck(sub);
        checked++;
        added += r.added.length;
      } catch (err) {
        failed++;
        const msg = err instanceof Error ? err.message : String(err);
        sub.lastError = msg;
        sub.lastCheckedAt = Date.now();
        sub.updatedAt = Date.now();
        console.warn(`[LibreTV] 订阅《${sub.title}》检查失败：${msg}`);
      } finally {
        state.checkingIds.delete(sub.id);
      }
    }
    await persistSubscriptions();
    //xu 20261229 订阅检查完再恢复失败任务：动态引入避免与 library-source-fallback 形成静态循环依赖
    try {
      const fallback = await import('./library-source-fallback');
      const r = await fallback.recoverFailedLibraryTasks();
      retried = r.retried;
      switched = r.switched;
    } catch (err) {
      console.warn(
        '[LibreTV] 失败任务自动重试异常：',
        err instanceof Error ? err.message : err
      );
    }
  } finally {
    state.checkingAll = false;
  }
  return { checked, added, failed, retried, switched };
}

/** 启动补检：距上次检查超过一个周期的订阅补查一次（新建的订阅 lastCheckedAt 是当下，不会重复查） */
async function catchUpStaleSubscriptions(): Promise<void> {
  await ensureSubscriptionsLoaded();
  const state = getState();
  const now = Date.now();
  const stale = state.subscriptions.filter(
    (s) => !s.lastCheckedAt || now - s.lastCheckedAt >= SUBSCRIPTION_CHECK_INTERVAL_MS
  );
  if (stale.length === 0) return;
  console.info(`[LibreTV] 启动补检 ${stale.length} 个过期订阅`);
  await checkAllSubscriptions();
}

/**
 * 启动每小时订阅检查（幂等：globalThis 单例定时器；unref 不拖住进程退出）。
 * 由 ensureLibraryLoaded 调用；进程内只创建一次。
 */
export function ensureSubscriptionScheduler(): void {
  if (!isLibraryEnabled()) return;
  const g = globalThis as unknown as Record<string, unknown>;
  if (g[TIMER_KEY]) return;
  const timer = setInterval(() => {
    void checkAllSubscriptions().catch((err) => {
      console.warn('[LibreTV] 订阅定时检查异常：', err instanceof Error ? err.message : err);
    });
  }, SUBSCRIPTION_CHECK_INTERVAL_MS);
  (timer as unknown as { unref?: () => void }).unref?.();
  g[TIMER_KEY] = timer;
  const catchUp = setTimeout(() => {
    void catchUpStaleSubscriptions().catch((err) => {
      console.warn('[LibreTV] 订阅启动补检异常：', err instanceof Error ? err.message : err);
    });
  }, STARTUP_CATCH_UP_DELAY_MS);
  (catchUp as unknown as { unref?: () => void }).unref?.();
  g[CATCHUP_KEY] = catchUp;
}

/** 测试用：清掉定时器（避免影响其它用例） */
export function stopSubscriptionScheduler(): void {
  const g = globalThis as unknown as Record<string, unknown>;
  const timer = g[TIMER_KEY] as ReturnType<typeof setInterval> | undefined;
  if (timer) clearInterval(timer);
  delete g[TIMER_KEY];
  const catchUp = g[CATCHUP_KEY] as ReturnType<typeof setTimeout> | undefined;
  if (catchUp) clearTimeout(catchUp);
  delete g[CATCHUP_KEY];
}
