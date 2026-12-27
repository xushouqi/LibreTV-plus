import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { CmsDetailError, fetchCmsDetail, parseSourceConfig } from '@/lib/cms-detail';

export const runtime = 'nodejs';

/**
 * 视频详情：优先走列表接口 ?ac=videolist&ids=，
 * 拿不到播放地址时（部分源需要爬详情页）降级到 detail 页 HTML 提取。
 * 解析逻辑在 @/lib/cms-detail（订阅追更的后台检查复用同一份实现）。
 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const url = new URL(req.url);
  const id = (url.searchParams.get('id') || '').trim();
  const source = parseSourceConfig(url.searchParams.get('source'));
  const baseUrl = (url.searchParams.get('baseUrl') || '').trim(); // 可选：详情页根地址

  if (!id || !/^[\w-]+$/.test(id)) {
    return NextResponse.json({ error: '无效的视频ID' }, { status: 400 });
  }
  if (!source) {
    return NextResponse.json({ error: '无效的点播源配置' }, { status: 400 });
  }

  try {
    const detail = await fetchCmsDetail(source, id, { baseUrl });
    return NextResponse.json(detail);
  } catch (err) {
    const status = err instanceof CmsDetailError ? err.status : 502;
    return NextResponse.json(
      { error: err instanceof Error ? err.message : '获取详情失败' },
      { status }
    );
  }
}
