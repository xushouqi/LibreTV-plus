import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { createSubscription, listSubscriptions } from '@/lib/library-subscriptions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 订阅列表（最新的在前） */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  try {
    const subscriptions = await listSubscriptions();
    return NextResponse.json({ subscriptions });
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : '读取订阅失败', 500);
  }
}

/**
 * 创建订阅：{ kind, title, year?, season?, source:{key,name,url,detail?}, vodId, episodes:[{episode,url}], meta? }
 * 当前已有的集先批量入队，后续新集由后台每小时检查自动入库。
 */
export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonError('请求体不是合法 JSON', 400);
  }
  try {
    const res = await createSubscription(body);
    return NextResponse.json(res, { status: 201 });
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : '创建订阅失败', 400);
  }
}
