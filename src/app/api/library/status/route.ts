import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { getLibraryConfig } from '@/lib/library-config';
import { getLibraryStatus } from '@/lib/library-service';
import { testJellyfinConnection } from '@/lib/jellyfin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 入库能力状态：是否启用、磁盘水位、队列统计、Jellyfin 配置与连通性 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  const url = new URL(req.url);
  const check = url.searchParams.get('checkJellyfin') === '1';
  const status = await getLibraryStatus({ checkJellyfin: check });
  return NextResponse.json(status);
}

/** 测试 Jellyfin 连接：返回服务器信息与虚拟库列表（不改变状态） */
export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  const cfg = getLibraryConfig();
  const result = await testJellyfinConnection(cfg);
  return NextResponse.json(result, { status: result.ok ? 200 : 502 });
}
