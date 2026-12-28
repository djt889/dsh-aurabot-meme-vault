import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { setup } from './helpers.mjs'
import { looksLikeHeadline, isDictOffTopic, planCleanup, dictTagMap, clueNoiseRule } from '../lib/quality.mjs'
import { buildEnrichPrompt, enrichPending, AUTO_ACCEPT, AUTO_ACCEPT_CLUE } from '../lib/enrich.mjs'
import { createBuiltinAdapters } from '../lib/adapters.mjs'

const rec = (title, extra = {}) => ({
  title, summary: '释义', aliases: [], keywords: [], tags: [], examples: [], origin: '', usage: '',
  sources: [{ name: 'x', type: 'cnmeme', url: '', license: 'x' }], first_seen: '2026-12-20', updated: '2026-12-20', heat: 1, status: 'active', locked: false, ...extra,
})

test('质量判定：新闻标题式句子 / 词库跑题标签', () => {
  for (const t of ['金正恩：朝鲜进入应对威胁的战备态势', '黄蜂107:96战胜76人', '冬至大如年 人间小团圆', '存12万元被点钞机震落1700元', '初一男生不想上学被爸爸带出海打渔']) assert.equal(looksLikeHeadline(t), true, t)
  for (const t of ['显眼包', '哈基米', 'yyds', '996', '10w+', '545', '绝绝子', '我真的会谢']) assert.equal(looksLikeHeadline(t), false, t)
  assert.equal(isDictOffTopic(['公司', '大模型']), true)
  assert.equal(isDictOffTopic(['股市', '散户']), true)
  assert.equal(isDictOffTopic(['显卡', '吐槽']), false, '带梗味标签的留下')
  assert.equal(isDictOffTopic(['人物', '事件']), false, '人物/事件里真梗多，不算跑题')
  assert.equal(isDictOffTopic(undefined), false)
})

test('清理清单：别名重复、线索、词库跑题；human/locked/多来源/加过热的不进清单', () => {
  const dictTags = dictTagMap({ data: { entries: [{ t: '某公司', tag: ['公司'] }, { t: '热过的公司', tag: ['公司'] }, { t: '吐槽显卡', tag: ['显卡', '吐槽'] }] } })
  const dict = [{ name: 'd', type: 'platform:memeDict', url: '', license: 'x' }]
  const hot = [{ name: 'b', type: 'platform:baiduHot', url: '', license: 'x' }]
  const list = [
    rec('断亲', { path: 'd/断亲.md', aliases: ['断亲现象'] }),
    rec('断亲现象', { path: 'd/断亲现象.md', sources: dict }),
    rec('房叔', { path: 'f/房叔.md', sources: [...dict, ...hot] }),
    rec('房姐', { path: 'f/房姐.md', aliases: ['房叔'] }),
    rec('冬至吃饺子要注意这些事', { path: 'd/冬至.md', sources: hot, status: 'review' }),
    rec('百度主人锁定', { path: 'b/锁.md', sources: hot, status: 'review', locked: true }),
    rec('百度主人手写', { path: 'b/手.md', sources: hot, status: 'review', human: true }),
    rec('某公司', { path: 'm/某公司.md', sources: dict }),
    rec('热过的公司', { path: 'r/热过.md', sources: dict, heat: 3 }),
    rec('吐槽显卡', { path: 't/吐槽显卡.md', sources: dict }),
  ]
  const plan = planCleanup(list, { dictTags })
  const got = Object.fromEntries(plan.map((p) => [p.title, p.reason]))
  assert.deepEqual(got, { 断亲现象: 'dup-alias', 冬至吃饺子要注意这些事: 'clue-only', 某公司: 'dict-off-topic' })
  assert.equal(planCleanup(list).some((p) => p.reason === 'dict-off-topic'), false, '没有词库标签就跳过这一类')
})

test('清理执行：dry-run 不动任何文件；execute 移进回收站、可恢复；主人改过/锁定的不动', () => {
  const env = setup()
  try {
    const b = env.brain
    const hot = { name: '平台源:百度热搜', type: 'platform:baiduHot', url: '', license: 'x' }
    b.addCandidate({ title: '普通热词', source: hot, reason: '线索' })
    const kept = b.addCandidate({ title: '另一个热词', source: hot, reason: '线索' })
    const lockedRec = b.vault.records.get(kept.path); lockedRec.locked = true; b.vault.saveRecord(lockedRec, { human: false })
    b.ingest(rec('正经梗'), { mode: 'import' })
    const root = b.vault.root
    const snap = () => fs.readdirSync(root, { recursive: true }).sort().join('|') + fs.readFileSync(path.join(root, '.meme-vault', 'manifest.json'), 'utf8').length
    const before = snap()
    const dry = b.cleanupQuality()
    assert.equal(dry.executed, false); assert.deepEqual(dry.plan.map((p) => p.title), ['普通热词'])
    assert.equal(snap(), before, 'dry-run 不写盘')
    const r = b.cleanupQuality({ execute: true })
    assert.equal(r.moved, 1)
    assert.equal(b.vault.locate('普通热词'), null)
    assert.ok(b.vault.locate('另一个热词'), '锁定的不动'); assert.ok(b.vault.locate('正经梗'))
    const entry = b.vault.trashList().find((t) => t.title === '普通热词')
    assert.equal(entry.reason, 'quality-cleanup:clue-only'); assert.equal(entry.by, 'quality')
    b.vault.restoreTrash(entry.id)
    assert.ok(b.vault.locate('普通热词'), '能从回收站恢复')
  } finally { env.cleanup() }
})

test('收紧收录：热搜里的新闻标题不进审核区，短词照常进', () => {
  const env = setup()
  try {
    const b = env.brain
    const hot = { name: '平台源:百度热搜', type: 'platform:baiduHot', url: '', license: 'x' }
    assert.equal(b.addCandidate({ title: '俄罗斯已邀请泽连斯基赴莫斯科', source: hot }).action, 'skipped')
    assert.equal(b.addCandidate({ title: '黄蜂107:96战胜76人', source: hot }).action, 'skipped')
    assert.equal(b.addCandidate({ title: '热词乙', source: hot }).action, 'review')
    // 非线索来源（例如主人/站点）不受这条规则影响
    assert.equal(b.addCandidate({ title: '一个很长很长的站点采集来的梗名字呀', source: { name: 's', type: 'site:geng8' } }).action, 'review')
  } finally { env.cleanup() }
})

test('收紧收录：词库里产品/公司/财经类词条不再导入', async () => {
  const ad = createBuiltinAdapters().find((a) => a.id === 'memeDict')
  const dataset = { entries: [{ t: '某大模型公司', m: '一家公司。', tag: ['公司'] }, { t: '韭菜', m: '散户自嘲。', tag: ['股市', '自嘲'] }, { t: '哈基米', m: '小猫。', tag: ['萌宠'] }] }
  const fake = async () => ({ ok: true, status: 200, json: async () => dataset })
  const env = setup()
  try {
    const p = await ad.fetchCandidates({ cursor: null, limit: 10, fetch: fake, cacheDir: path.join(env.dataDir, 'c'), now: new Date('2026-12-23T00:00:00Z') })
    assert.deepEqual(p.candidates.map((c) => c.term), ['韭菜', '哈基米'])
    assert.equal(p.cursor, '3', '跳过的也算进游标，不会反复拉')
  } finally { env.cleanup() }
})

test('入库前预筛：线索类来源里一眼不算梗的不进审核区，真梗和非线索来源不受影响', () => {
  // 2026-12-24 线上审核区真实样本
  const noise = [
    ['《反向入侵》第一集', 'bilibili-hot', 'work-title'], ['BLG官宣Diable签约三年', 'tieba-hot', 'news'],
    ['温瑞博全锦赛男单夺冠', 'platform:douyinHot', 'news'], ['东契奇受伤提前退赛', 'platform:douyinHot', 'news'],
    ['自永高速拆迁款引讨论', 'platform:douyinHot', 'news'], ['窗外摇曳着紫色的风铃', 'platform:douyinHot', 'long-phrase'],
    ['Anthropic全球搜罗纸质书', 'platform:baiduHot', 'brand-news'], ['到底', 'group-chat', 'chat-fragment'],
    ['是不是', 'group-chat', 'chat-fragment'], ['我已经', 'group-chat', 'chat-fragment'], ['我不', 'group-chat', 'chat-fragment'],
  ]
  for (const [t, type, rule] of noise) assert.equal(clueNoiseRule(t, type), rule, t)
  for (const t of ['显眼包', '哈基米', 'yyds', '996', '10w+', '545', '绝绝子', '我真的会谢', '普通热词', '热词乙', '线索词', '追不上风的男人', '芭比Q了', 'CPU我']) {
    assert.equal(clueNoiseRule(t, 'group-chat'), '', t)
  }
  assert.equal(clueNoiseRule('我是', 'platform:baiduHot'), '', '虚词碎片只对群聊生词生效')
  const env = setup()
  try {
    const b = env.brain
    const r = b.addCandidate({ title: '东契奇受伤提前退赛', source: { name: 'd', type: 'platform:douyinHot' } })
    assert.equal(r.action, 'skipped'); assert.equal(r.reason, 'prefilter'); assert.equal(r.rule, 'news')
    assert.equal(b.addCandidate({ title: '到底', source: { name: 'group-chat', type: 'group-chat' } }).action, 'skipped')
    assert.equal(b.prefilteredToday(), 2)
    assert.equal(b.addCandidate({ title: '显眼包', source: { name: 'd', type: 'platform:douyinHot' } }).action, 'review')
    // 非线索来源（站点、词库）一律不预筛
    assert.equal(b.addCandidate({ title: '《某作品》里的名台词', source: { name: 's', type: 'site:geng8' } }).action, 'review')
    assert.equal(b.addCandidate({ title: '某选手夺冠名场面', source: { name: 'm', type: 'platform:memeDict' } }).action, 'review')
  } finally { env.cleanup() }
})

test('AI 审核更严：提示词列出不算梗的类别；线索类来源门槛更高', async () => {
  const { system, text } = buildEnrichPrompt('任务', { clue: true })
  for (const w of ['日常用语', '公司', '新闻标题', '财经', '拿不准就填 false']) assert.ok(system.includes(w), w)
  assert.match(text, /热搜\/热榜\/搜索联想\/群聊高频词/)
  assert.doesNotMatch(buildEnrichPrompt('任务').text, /群聊高频词，这类线索/)
  assert.ok(AUTO_ACCEPT >= 0.7 && AUTO_ACCEPT_CLUE > AUTO_ACCEPT)
  const env = setup({ raw: { llmEnabled: true, llmDailyTokenCap: 100000, llmMaxTermsPerRun: 5 } })
  try {
    const b = env.brain
    b.addCandidate({ title: '线索词', source: { name: 'b', type: 'platform:baiduHot' }, reason: '线索' })
    b.addCandidate({ title: '普通候选', source: { name: 's', type: 'site:geng8' }, reason: '站点' })
    const mid = (AUTO_ACCEPT + AUTO_ACCEPT_CLUE) / 2
    const llm = { generate: async () => JSON.stringify({ is_slang: true, definition: '释义', usage: '用法', confidence: mid }) }
    const out = await enrichPending({ brain: b, llm, now: new Date() })
    assert.deepEqual(out.rejectedTitles, ['线索词']); assert.deepEqual(out.enrichedTitles, ['普通候选'])
    assert.equal(b.vault.locate('普通候选').status, 'active')
  } finally { env.cleanup() }
})
