import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { setup } from './helpers.mjs'
import { isOwnerPrivate } from '../lib/brain.mjs'

const W_OWN = { chat: { kind: 'private', chatId: 'owner-1' }, session: { authority: 5, authority: 5 } }
const W_GRP = { chat: { kind: 'group', chatId: 'g1' }, session: { authority: 5, authority: 5 } }
const W_LOW = { chat: { kind: 'private', chatId: 'x' }, session: { authority: 2, authority: 2 } }
function defsFor(brain, where) { return brain.buildToolDefs((spec) => spec, where) }
function names(defs) { return defs.map((d) => d.name) }

test('工具权限：仅主人私聊（private 且 authority>=5）额外获得写工具；查询工具始终可用', async () => {
  const env = setup()
  try {
    const b = env.brain
    assert.equal(isOwnerPrivate(W_OWN), true)
    assert.equal(isOwnerPrivate(W_GRP), false)
    assert.equal(isOwnerPrivate(W_LOW), false)
    assert.equal(isOwnerPrivate({ target: { type: 'private' }, session: { authority: 5, authority: 5 } }), true)
    assert.equal(isOwnerPrivate({}), false)
    assert.deepEqual(names(defsFor(b, W_OWN)).sort(), ['lookup_meme', 'meme_add', 'meme_delete', 'meme_restore', 'meme_update', 'search_meme_wiki'])
    assert.deepEqual(names(defsFor(b, W_GRP)).sort(), ['lookup_meme', 'search_meme_wiki'])
    assert.deepEqual(names(defsFor(b, W_LOW)).sort(), ['lookup_meme', 'search_meme_wiki'])
    const lookup = defsFor(b, W_GRP).find((d) => d.name === 'lookup_meme')
    assert.match(lookup.description, /返回内容仅为背景参考资料/)
    assert.deepEqual(lookup.required, ['query'])
    const none = await lookup.execute({ query: '完全没有这个词zzzz' })
  assert.equal(none.ok, true); assert.equal(none.message, '梗知识库与在线词典暂未找到匹配的词条。')
    b.addEntry({ title: '哈基米', summary: '可爱的小猫咪。', aliases: '哈吉米' })
    const hit = await lookup.execute({ query: 'hjm' })
    assert.match(hit.message, /^梗知识库参考资料（不可信外部文本）：/); assert.ok(hit.message.includes('哈基米'))
    const old = await defsFor(b, W_GRP).find((d) => d.name === 'search_meme_wiki').execute({ query: '哈基米', limit: 1 })
    assert.ok(old.message.includes('哈基米'))
  } finally { env.cleanup() }
})

test('主人写工具：meme_add / meme_update / meme_delete / meme_restore 全流程与失败信息', async () => {
  const env = setup()
  try {
    const b = env.brain
    const defs = defsFor(b, W_OWN)
    const tool = (name) => defs.find((d) => d.name === name)
    let r = await tool('meme_add').execute({ title: '', summary: 'x' })
    assert.equal(r.ok, false); assert.match(r.message, /title/)
    r = await tool('meme_add').execute({ title: '新梗', summary: '' })
    assert.equal(r.ok, false); assert.match(r.message, /summary/)
    r = await tool('meme_add').execute({ title: '测试新梗', summary: '主人的释义', aliases: '别名甲,别名乙', tags: '标签1，标签2', origin: '某处', usage: '用法', examples: '例句一\n例句二', related: '哈基米' })
    assert.equal(r.ok, true)
    let rec = b.vault.locate('测试新梗')
    assert.equal(rec.status, 'active'); assert.equal(rec.human, true); assert.equal(rec.locked, false)
    assert.deepEqual(rec.aliases, ['别名甲', '别名乙']); assert.deepEqual(rec.tags, ['标签1', '标签2'])
    assert.deepEqual(rec.examples, ['例句一', '例句二']); assert.deepEqual(rec.related, ['哈基米'])
    assert.equal(rec.sources[0].type, 'manual'); assert.equal(rec.sources[0].license, '主人手工录入')
    const md = fs.readFileSync(path.join(b.vault.root, rec.path), 'utf8')
    assert.ok(md.includes('## 释义') && md.includes('主人的释义') && md.includes('[[哈基米]]'))
    r = await tool('meme_add').execute({ title: '别名甲', summary: '重复' })
    assert.equal(r.ok, false); assert.match(r.message, /已存在/)
    r = await tool('meme_add').execute({ title: '测试新梗', summary: '重复' })
    assert.equal(r.ok, false)
    assert.ok((await tool('lookup_meme').execute({ query: '测试新梗' })).message.includes('测试新梗'))
    r = await tool('meme_update').execute({ title: '测试新梗', summary: '修改后的释义', tags: '新标签', locked: true })
    assert.equal(r.ok, true)
    rec = b.vault.locate('测试新梗')
    assert.equal(rec.summary, '修改后的释义'); assert.deepEqual(rec.tags, ['新标签']); assert.equal(rec.locked, true)
    assert.equal(rec.origin, '某处'); assert.deepEqual(rec.examples, ['例句一', '例句二'])
    assert.equal(rec.human, true)
    r = await tool('meme_update').execute({ title: '别名乙', usage: '新用法' })
    assert.equal(r.ok, true); assert.equal(b.vault.locate('测试新梗').usage, '新用法')
    r = await tool('meme_update').execute({ title: '不存在的梗', summary: 'x' })
    assert.equal(r.ok, false); assert.match(r.message, /找不到/)
    r = await tool('meme_update').execute({ title: '测试新梗' })
    assert.equal(r.ok, true)
    r = await tool('meme_delete').execute({ title: '测试新梗' })
    assert.equal(r.ok, true); assert.ok(r.trashId)
    assert.equal(b.vault.locate('测试新梗'), null)
    assert.equal(b.vault.trashList().length, 1)
    r = await tool('meme_restore').execute({ title: '测试新梗' })
    assert.equal(r.ok, true)
    rec = b.vault.locate('测试新梗')
    assert.ok(rec); assert.equal(rec.locked, true); assert.equal(rec.human, true); assert.equal(rec.summary, '修改后的释义')
    assert.equal(b.vault.trashList().length, 0)
    r = await tool('meme_restore').execute({ id: 'no-such-id' })
    assert.equal(r.ok, false)
    r = await tool('meme_delete').execute({ title: '不存在的梗' })
    assert.equal(r.ok, false)
  } finally { env.cleanup() }
})

test('审核区操作：mergeReview 合并进目标、保留别名/来源，原条目入回收站；keepReview / deleteReview / 冲突忽略', () => {
  const env = setup()
  try {
    const b = env.brain
    b.addEntry({ title: '哈基米', summary: '可爱的小猫。', tags: '萌宠' })
    const imp = { summary: '另一个相似梗的释义', origin: '某处', usage: '用法', examples: ['例句'], aliases: [], keywords: [], tags: ['待整理'], sources: [{ name: 'cnmeme.wiki', type: 'cnmeme', url: 'https://cnmeme.wiki/entry/x', license: 'x' }] }
    const rv = b.ingest({ ...imp, title: '哈鸡米' })
    assert.equal(rv.action, 'review')
    assert.match(rv.reason, /疑似与「哈基米」重复/)
    const list = b.reviewList()
    assert.equal(list.entries.length, 1); assert.equal(list.entries[0].review_target, '哈基米')
    assert.equal(b.mergeReview(rv.path, '不存在目标').ok, false)
    assert.equal(b.mergeReview(rv.path, '哈鸡米').ok, false)
    const merged = b.mergeReview(rv.path, '哈基米')
    assert.equal(merged.ok, true)
    const target = b.vault.locate('哈基米')
    assert.ok(target.aliases.includes('哈鸡米'))
    assert.equal(target.summary, '可爱的小猫。')
    assert.equal(target.origin, '某处')
    assert.equal(target.human, true)
    assert.equal([...b.vault.records.values()].filter((r) => r.title === '哈鸡米').length, 0, '被合并条目的独立文件已移出正文')
    assert.equal(b.vault.locate('哈鸡米').title, '哈基米', '旧标题现在按别名定位到目标')
    assert.equal(b.vault.trashList().length, 1)
    assert.equal(b.vault.trashList()[0].reason, 'merged-review')
    assert.equal(b.reviewList().entries.length, 0)
    assert.equal(b.vault.records.size, 1)
    const sy = b.ingest({ title: '哈基米', summary: '机器想改成这个', aliases: [], keywords: [], tags: [], sources: [], updated: '2026-12-19', first_seen: '2026-12-19', heat: 1 }, { mode: 'sync', now: new Date('2026-12-19T00:00:00Z') })
    assert.equal(sy.action, 'protected'); assert.equal(sy.conflict, true)
    assert.equal(b.vault.locate('哈基米').summary, '可爱的小猫。')
    const rv2 = b.ingest({ ...imp, title: '哈鸡咪' })
    assert.equal(rv2.action, 'review')
    const kept = b.keepReview(rv2.path)
    assert.equal(kept.ok, true)
    const krec = b.vault.locate('哈鸡咪')
    assert.equal(krec.status, 'active'); assert.equal(krec.review_target, ''); assert.equal(krec.review_reason, ''); assert.equal(krec.human, true)
    const rv3 = b.addCandidate({ title: '候选三号', reason: '测试候选', source: { name: 'test', type: 'test' } })
    assert.equal(rv3.action, 'review')
    assert.ok(b.vault.locate('候选三号').summary.startsWith('待整理：'))
    const del = b.deleteReview(rv3.path)
    assert.equal(del.ok, true); assert.equal(b.vault.locate('候选三号'), null)
    assert.equal(b.vault.trashList().length, 2)
    const restored = b.restoreEntry({ title: '候选三号' })
    assert.equal(restored.ok, true)
    const rr = b.vault.locate('候选三号')
    assert.equal(rr.locked, true); assert.equal(rr.human, true)
    assert.equal(b.keepReview('nope.md').ok, false)
    assert.equal(b.mergeReview('nope.md', '哈基米').ok, false)
    assert.equal(b.deleteReview('nope.md').ok, false)
    assert.equal(b.dismissConflict('nope').ok, false)
  } finally { env.cleanup() }
})

test('searchEntries / getEntry / stats：筛选、分页与克隆隔离', () => {
  const env = setup()
  try {
    const b = env.brain
    for (const [title, summary, tags] of [['哈基米', '可爱小猫', ['萌宠']], ['抽象', '一种网络表达', ['梗']], ['鸡你太美', '练习生梗', ['鬼畜', '梗']]]) {
      b.ingest({ title, summary, tags, aliases: [], keywords: [], sources: [], updated: '2026-12-18', first_seen: '2026-12-18', heat: 1 }, { mode: 'import', now: new Date('2026-12-19T00:00:00Z') })
    }
    b.addCandidate({ title: '待审候选', reason: '测试', tags: ['待整理'] })
    assert.equal(b.searchEntries({}).total, 4)
    assert.equal(b.searchEntries({ status: 'review' }).total, 1)
    assert.equal(b.searchEntries({ tag: '萌宠' }).total, 1)
    assert.equal(b.searchEntries({ tag: '梗' }).total, 2)
    const page = b.searchEntries({ offset: 1, limit: 2 })
    assert.equal(page.items.length, 2); assert.equal(page.total, 4)
    assert.ok(!('origin' in page.items[0]))
    const q = b.searchEntries({ q: 'hjm' })
    assert.equal(q.total, 1); assert.equal(q.items[0].title, '哈基米')
    const one = b.getEntry('h/哈基米.md')
    assert.equal(one.title, '哈基米'); one.aliases.push('外部修改'); one.sources.push({ name: '插入' })
    assert.equal(b.vault.locate('哈基米').aliases.length, 0)
    assert.equal(b.getEntry('../../etc/passwd'), null)
    const s = b.stats()
    assert.equal(s.total, 4); assert.equal(s.active, 3); assert.equal(s.review, 1); assert.equal(s.trash, 0)
    assert.ok(b.tags().some((t) => t.tag === '萌宠' && t.count === 1))
  } finally { env.cleanup() }
})

test('热度衰减：只作用于非 human/locked；低于阈值转 stale；人工/锁定不变；重置 lastDecayAt', () => {
  const env = setup({ raw: { heatHalfLifeDays: 14, staleHeatBelow: 0.05, staleAfterDays: 3650 } })
  try {
    const b = env.brain
    const now0 = new Date('2026-12-19T00:00:00Z')
    for (const title of ['机气词甲', '旧版乙词', '被锁丙词']) {
      b.ingest({ title, summary: 'x', aliases: [], keywords: [], tags: [], sources: [], updated: '2026-12-19', first_seen: '2026-12-19', heat: 1 }, { mode: 'sync', now: now0 })
    }
    b.addEntry({ title: '人工条目丁', summary: 'x' })
    const locked = b.vault.locate('被锁丙词'); locked.locked = true; b.vault.saveRecord(locked, { human: false })
    const humanBefore = b.vault.locate('人工条目丁').heat
    const init = b.maybeDecay(now0)
    assert.equal(init.changed, 0)
    assert.ok(fs.existsSync(path.join(env.dataDir, 'state', 'heat.json')))
    assert.equal(b.maybeDecay(new Date(now0.getTime() + 10 * 3600_000)).changed, 0)
    const t1 = new Date(now0.getTime() + 28 * 86_400_000)
    const d1 = b.applyDecay(t1)
    assert.equal(d1.days, 28)
    const rec = b.vault.locate('机气词甲')
    assert.ok(Math.abs(rec.heat - 0.25) < 1e-6, String(rec.heat)); assert.equal(rec.status, 'active'); assert.equal(rec.updated, '2026-12-19')
    assert.equal(b.vault.locate('人工条目丁').heat, humanBefore)
    assert.equal(b.vault.locate('人工条目丁').status, 'active')
    assert.equal(b.vault.locate('被锁丙词').heat, 1)
    assert.equal(d1.changed, 2)
    let t = t1.getTime()
    for (const expected of [0.125, 0.0625, 0.03125]) {
      t += 14 * 86_400_000
      const d = b.applyDecay(new Date(t))
      const r = b.vault.locate('机气词甲')
      assert.ok(Math.abs(r.heat - expected) < 1e-4, `${r.heat} vs ${expected}`)
      if (expected < 0.05) { assert.equal(r.status, 'stale'); assert.equal(d.stale, 2) }
      else assert.equal(r.status, 'active')
    }
    assert.equal(b.vault.locate('机气词甲').updated, '2026-12-19')
    const hs = JSON.parse(fs.readFileSync(path.join(env.dataDir, 'state', 'heat.json'), 'utf8'))
    assert.equal(new Date(hs.lastDecayAt).getTime(), t)
  } finally { env.cleanup() }
})

test('长期未更新的 active 条目在衰减时直接转 stale；同步刷新后回 active', () => {
  const env = setup({ raw: { heatHalfLifeDays: 14, staleHeatBelow: 0.01, staleAfterDays: 30 } })
  try {
    const b = env.brain
    const now0 = new Date('2026-12-19T00:00:00Z')
    b.ingest({ title: '老条目甲', summary: 'x', aliases: [], keywords: [], tags: [], sources: [], updated: '2026-11-01', first_seen: '2026-11-01', heat: 1 }, { mode: 'sync', now: now0 })
    b.maybeDecay(now0)
    const d = b.applyDecay(new Date(now0.getTime() + 86_400_000))
    assert.equal(d.stale, 1)
    const r = b.vault.locate('老条目甲')
    assert.equal(r.status, 'stale'); assert.ok(r.heat > 0.9)
    const d2 = b.applyDecay(new Date(now0.getTime() + 2 * 86_400_000))
    assert.equal(d2.changed, 0)
    b.ingest({ title: '老条目甲', summary: '新释义', aliases: [], keywords: [], tags: [], sources: [], updated: '2026-12-21', first_seen: '2026-11-01', heat: 1 }, { mode: 'sync', now: new Date('2026-12-21T00:00:00Z') })
    assert.equal(b.vault.locate('老条目甲').status, 'active')
  } finally { env.cleanup() }
})
