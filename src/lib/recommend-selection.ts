/**
 * 首页推荐区的选中状态与 URL 查询参数互转。
 *
 * 选中状态放进 URL 而不是组件内部 state：从推荐卡片点进搜索结果（/?s=…）后
 * 推荐区会卸载，浏览器返回时若只靠 state 会退回默认的「电影 / 热门」。同步到
 * URL 后，返回 / 前进 / 刷新都能回到刚才的栏目与标签。
 */
import { tagsOfType, type DoubanCategory, type DoubanCategoryType } from './douban-categories';

export interface DoubanSelection {
  type: DoubanCategoryType;
  tag: string;
  /** 自定义栏目 id；使用内置分类时为 null */
  activeId: string | null;
}

export interface DoubanSelectionQuery {
  type?: string | null;
  tag?: string | null;
  cat?: string | null;
}

/** 从查询参数解析豆瓣推荐当前选中的栏目/标签，非法值回退到默认 */
export function resolveDoubanSelection(
  query: DoubanSelectionQuery,
  categories: DoubanCategory[]
): DoubanSelection {
  if (categories.length > 0) {
    const matched = query.cat ? categories.find((c) => c.id === query.cat) : undefined;
    const picked = matched ?? categories[0];
    return { type: picked.type, tag: picked.tag, activeId: picked.id };
  }
  const type: DoubanCategoryType =
    query.type === 'tv' || query.type === 'show' ? query.type : 'movie';
  const tags = tagsOfType(type);
  const tag = query.tag && tags.includes(query.tag) ? query.tag : '热门';
  return { type, tag, activeId: null };
}

/** 把豆瓣推荐选中状态转成查询参数；默认选中（电影 / 热门）不写入，保持地址干净 */
export function doubanSelectionParams(
  selection: DoubanSelection,
  custom: boolean
): Record<string, string> {
  if (custom) return selection.activeId ? { cat: selection.activeId } : {};
  const params: Record<string, string> = {};
  if (selection.type !== 'movie') params.type = selection.type;
  if (selection.tag !== '热门') params.tag = selection.tag;
  return params;
}

export type BangumiWeekday = number | 'all';

/** 解析 Bangumi 星期筛选（1-7 或 all），非法值回到 all */
export function resolveWeekday(raw: string | null | undefined): BangumiWeekday {
  if (raw === 'all') return 'all';
  const n = raw ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= 7 ? n : 'all';
}

export function weekdayParams(weekday: BangumiWeekday): Record<string, string> {
  return weekday === 'all' ? {} : { weekday: String(weekday) };
}

/** 解析热榜 chip（必须是已知榜单 id），非法值回到第一个榜单 */
export function resolveHotListId(raw: string | null | undefined, validIds: readonly string[]): string {
  return raw && validIds.includes(raw) ? raw : validIds[0];
}

export function hotListParams(listId: string, validIds: readonly string[]): Record<string, string> {
  return listId === validIds[0] ? {} : { list: listId };
}

/** 拼首页地址：无参数返回 '/'，有参数返回 '/?a=b' */
export function homeUrlWithParams(params: Record<string, string>): string {
  const qs = new URLSearchParams(params).toString();
  return qs ? `/?${qs}` : '/';
}
