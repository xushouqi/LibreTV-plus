import type { LibraryConfig } from './library-types';

/**
 * Jellyfin 客户端（仅服务端调用）。
 *
 * 鉴权：Jellyfin 12.4 只认 `Authorization: MediaBrowser Token=<apiKey>`；
 * `X-Emby-Token` 与 `?api_key=` 查询参数会被 401（除非开了旧版兼容）。
 *
 * 入库后的库刷新（新版 10.11+ 局部刷新行为不稳，多级回退）：
 *  1. POST /Library/Media/Updated，body {"Updates":[{"Path":"<容器内路径>","UpdateType":"Created"}]}
 *  2. 若 1 失败或无效：按路径查条目 GET /Items?Recursive=true&Path=... 取 Id 后 POST /Items/{id}/Refresh
 *  3. 再失败：POST /Library/Refresh（全库扫描，慢但可靠）
 */

export interface JellyfinResult {
  ok: boolean;
  status?: number;
  error?: string;
}

export interface JellyfinUpdateItem {
  /** Jellyfin 容器内看到的绝对路径（与 LIBRARY_ROOT_JELLYFIN 对齐后的路径） */
  path: string;
  updateType?: 'Created' | 'Modified' | 'Deleted';
}

function authHeaders(apiKey: string): Record<string, string> {
  return {
    Accept: 'application/json',
    Authorization: `MediaBrowser Token=${apiKey}`,
  };
}

async function jfFetch(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** 测试连接：GET /System/Info + GET /Library/VirtualFolders */
export async function testJellyfinConnection(cfg: LibraryConfig): Promise<{
  ok: boolean;
  serverName?: string;
  version?: string;
  virtualFolders?: string[];
  error?: string;
}> {
  const { url, apiKey, timeoutMs } = cfg.jellyfin;
  if (!url || !apiKey) return { ok: false, error: '未配置 JELLYFIN_URL 或 JELLYFIN_API_KEY' };
  try {
    const res = await jfFetch(`${url}/System/Info`, { headers: authHeaders(apiKey) }, timeoutMs);
    if (!res.ok) return { ok: false, error: `Jellyfin 返回 HTTP ${res.status}（检查 API Key 与地址）` };
    const info = (await res.json()) as { ServerName?: string; Version?: string };
    let virtualFolders: string[] | undefined;
    try {
      const vfRes = await jfFetch(`${url}/Library/VirtualFolders`, { headers: authHeaders(apiKey) }, timeoutMs);
      if (vfRes.ok) {
        const list = (await vfRes.json()) as Array<{ Name?: string }>;
        virtualFolders = list.map((v) => v.Name || '').filter(Boolean);
      }
    } catch { /* 库列表只是附加信息 */ }
    return {
      ok: true,
      serverName: info.ServerName,
      version: info.Version,
      virtualFolders,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error && err.name === 'AbortError'
        ? '连接 Jellyfin 超时'
        : `连接 Jellyfin 失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** 通知 Jellyfin 媒体库有新文件，返回是否处理成功（失败不抛异常） */
export async function notifyJellyfinUpdate(
  cfg: LibraryConfig,
  updates: JellyfinUpdateItem[]
): Promise<JellyfinResult & { method?: string }> {
  const { url, apiKey, timeoutMs } = cfg.jellyfin;
  if (!url || !apiKey) return { ok: false, error: '未配置 Jellyfin' };
  if (!updates.length) return { ok: true };

  const paths = updates.map((u) => u.path);
  let lastError = '';

  // 1) 局部更新（最快；12.x 部分版本不生效）
  try {
    const body = {
      Updates: updates.map((u) => ({ Path: u.path, UpdateType: u.updateType || 'Created' })),
    };
    const res = await jfFetch(
      `${url}/Library/Media/Updated`,
      {
        method: 'POST',
        headers: { ...authHeaders(apiKey), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      timeoutMs
    );
    // 204/200 视为已受理，但新版可能「受理却无效」，继续用查条目验证
    if (res.ok) {
      return { ok: true, status: res.status, method: 'MediaUpdated' };
    }
    lastError = `Media/Updated HTTP ${res.status}`;
  } catch (err) {
    lastError = `Media/Updated 请求失败：${err instanceof Error ? err.message : String(err)}`;
  }

  // 2) 按路径查条目再逐个 Refresh
  try {
    let refreshed = 0;
    for (const p of paths) {
      const qs = new URLSearchParams({ Recursive: 'true', Path: p, Fields: 'Path' });
      const res = await jfFetch(
        `${url}/Items?${qs.toString()}`,
        { headers: authHeaders(apiKey) },
        timeoutMs
      );
      if (!res.ok) continue;
      const data = (await res.json()) as { Items?: Array<{ Id?: string }> };
      const items = data.Items || [];
      for (const item of items) {
        if (!item.Id) continue;
        const r = await jfFetch(
          `${url}/Items/${encodeURIComponent(item.Id)}/Refresh`,
          { method: 'POST', headers: authHeaders(apiKey) },
          timeoutMs
        );
        if (r.ok || r.status === 204) refreshed += 1;
      }
    }
    if (refreshed > 0) {
      return { ok: true, method: 'ItemRefresh' };
    }
  } catch (err) {
    lastError = `按路径刷新失败：${err instanceof Error ? err.message : String(err)}`;
  }

  // 3) 全库扫描兜底
  try {
    const res = await jfFetch(
      `${url}/Library/Refresh`,
      { method: 'POST', headers: authHeaders(apiKey) },
      timeoutMs
    );
    if (res.ok || res.status === 204) return { ok: true, status: res.status, method: 'LibraryRefresh' };
    return { ok: false, status: res.status, error: `${lastError}；全库刷新 HTTP ${res.status}` };
  } catch (err) {
    return {
      ok: false,
      error: `${lastError}；全库刷新失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
