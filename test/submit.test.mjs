// 2026-12-25 主人：开个接口，别的模块（鱼游记刷视频）顺手把看到的梗送进来。
import test from 'node:test'
import assert from 'node:assert/strict'
import { setup } from './helpers.mjs'

test('submit：别的模块送梗进审核区；已有的不重复、新闻标题预筛掉、每个模块每天限 30 条、没署名不收', () => {
  const env = setup()
  try {
    const b = env.brain
    const now = new Date('2026-12-25T10:00:00+08:00')
    const r = b.submit({ from: 'fish-diary', title: '遥遥领先', url: 'https://www.douyin.com/video/1', evidence: '视频弹幕刷屏', now })
    assert.equal(r.action, 'review')
    const rec = b.vault.locate('遥遥领先')
    assert.equal(rec.status, 'review')
    assert.equal(rec.sources[0].type, 'module')
    assert.equal(rec.sources[0].name, 'fish-diary')
    assert.ok(rec.tags.includes('待整理'), '等 AI 补写')
    assert.equal(b.submit({ from: 'fish-diary', title: '遥遥领先', now }).action, 'exists')
    assert.equal(b.submit({ from: 'fish-diary', title: '《某某剧》定档官宣', now }).reason, 'prefilter')
    assert.equal(b.submit({ title: '没署名', now }).reason, 'no-from')
    for (let i = 0; i < 29; i++) assert.equal(b.submit({ from: 'fish-diary', title: `测试梗${i}号`, now }).action, 'review')
    assert.equal(b.submit({ from: 'fish-diary', title: '第三十一个', now }).reason, 'daily-limit')
    assert.equal(b.submit({ from: 'other', title: '别家的梗', now }).action, 'review', '限额按模块分开')
    assert.equal(b.submit({ from: 'fish-diary', title: '第二天的梗', now: new Date('2026-12-26T10:00:00+08:00') }).action, 'review', '第二天重新计')
  } finally { env.cleanup() }
})
