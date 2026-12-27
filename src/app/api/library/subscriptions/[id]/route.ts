import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { getSubscription, removeSubscription } from '@/lib/library-subscriptions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 单条订阅详情 */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  const { id } = await ctx.params;
  const subscription = await getSubscription(id);
  if (!subscription) return jsonError('订阅不存在', 404);
  return NextResponse.json({ subscription });
}

/** 取消订阅（只删订阅记录，已入队/已入库的内容不受影响） */
export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  const { id } = await ctx.params;
  const ok = await removeSubscription(id);
  if (!ok) return jsonError('订阅不存在', 404);
  return NextResponse.json({ success: true });
}
