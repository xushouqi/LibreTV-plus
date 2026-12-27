import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { checkAllSubscriptions } from '@/lib/library-subscriptions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 立即检查全部订阅（手动触发；单条失败不影响其它，结果写在各自的 lastError） */
export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  try {
    const res = await checkAllSubscriptions();
    return NextResponse.json(res);
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : '检查订阅失败', 500);
  }
}
