import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { checkSubscription } from '@/lib/library-subscriptions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 立即检查单条订阅：重新拉上游详情，把新出现的集加入入库队列 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  const { id } = await ctx.params;
  try {
    const res = await checkSubscription(id);
    return NextResponse.json({ subscription: res.subscription, added: res.added });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '检查订阅失败';
    return jsonError(msg, msg === '订阅不存在' ? 404 : 400);
  }
}
