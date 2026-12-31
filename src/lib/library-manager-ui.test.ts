import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
//xu 20261228 入库抽屉结构契约测试（源码文本断言，避免引入 jsdom/React 测试依赖）

const src = readFileSync(path.resolve(__dirname, '../components/library-manager.tsx'), 'utf8'); //xu 20261228

describe('入库抽屉 · 订阅/下载标签页与已完成清理', () => {
  it('分「下载 / 订阅」两个标签页，默认打开下载', () => {
    expect(src).toContain("useState<'subscriptions' | 'downloads'>('downloads')"); //xu 20261228 默认下载
    expect(src).toContain("{tab === 'subscriptions' && ("); //xu 20261228 订阅标签页
    expect(src).toContain("{tab === 'downloads' && ("); //xu 20261228 下载标签页
    expect(src).toContain("['downloads', '下载'"); //xu 20261228 标签文案
    expect(src).toContain("['subscriptions', '订阅'"); //xu 20261228 标签文案
  });

  it('下载标签页内「下载中 / 已完成」分开显示', () => {
    expect(src).toContain("useState<'active' | 'completed'>('active')"); //xu 20261228 默认下载中
    expect(src).toContain("['active', '下载中'"); //xu 20261228
    expect(src).toContain("['completed', '已完成'"); //xu 20261228
    expect(src).toContain("{downloadView === 'active' && ("); //xu 20261228
    expect(src).toContain("{downloadView === 'completed' && ("); //xu 20261228
    expect(src).toContain('groupLibraryTasks(activeTasks)'); //xu 20261228 下载中视图只分组非终态
    expect(src).toContain('groupLibraryTasks(completedTasks)'); //xu 20261228 已完成视图单独分组
  });

  it('已完成任务支持单个清理与全部清空（均只删记录，有二次确认）', () => {
    expect(src).toContain('const onPurgeTask = async'); //xu 20261228 单个清理
    expect(src).toContain('api.libraryPurgeTask(t.id)'); //xu 20261228 单个清理走 purge=1
    expect(src).toContain('const onClearCompleted = async'); //xu 20261228 全部清空
    expect(src).toContain('api.libraryClearCompletedTasks()'); //xu 20261228 全部清空接口
    expect(src).toContain('<ConfirmDialog'); //xu 20261228 清空前确认
    expect(src).toContain('媒体库中已入库的视频文件、海报与 NFO 全部保留'); //xu 20261228 明确不删文件
    expect(src).toContain('清空已完成'); //xu 20261228 按钮文案
  });

  it('自动补全封面开关：走 autoPosterFill 设置接口，展示下次巡检与冷却信息', () => {
    expect(src).toContain('自动补全封面'); // 开关标题
    expect(src).toContain('api.libraryUpdateSettings({ autoPosterFill: next })'); // 走设置接口
    expect(src).toContain('role="switch"'); // 开关语义
    expect(src).toContain('自动补全封面'); // aria-label
    expect(src).toContain('posterFill.nextCheckAt'); // 下次巡检时间
    expect(src).toContain('posterFill.retryAt'); // 失败冷却条目数
  });
});
