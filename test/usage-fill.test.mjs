// 1.5.0 补用法：按热度排队、只填空字段、human/locked 不碰、解析失败整批重试、预算不够停、断点续跑。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { setup, reopen } from './helpers.mjs'
import { buildUsagePrompt, parseUsageOutput } from '../lib/enrich.mjs'
import { resolveConfig } from '../lib/config.mjs'
import { USAGE_BATCH } from '../lib/brain.mjs'
import { memeCard } from '../lib/play.mjs'

const titlesOf = (text) => [...String(text).matchAll(/\d+\. (.+?)：/g)].map((m) => m[1])
const RAW = { llmEnabled: true, llmDailyTokenCap: 1000000 }

function addActive(b, title, extra = {}) {
  assert.equal(b.addEntry({ title, summary: title + '的释义', ...extra }).ok, true)
  const rec = b.vault.locate(title)
  if (extra.heat != null) rec.heat = extra.heat
  b.vault.saveRecord(rec, { human: false })
  return rec
}

/** 给本批每条都写上用法和例句。 */
const fillAll = (seen = []) => ({
  generate: async ({ text }) => {
    const titles = titlesOf(text)
    seen.push(...titles)
    return JSON.stringify({ items: titles.map((t, i) => ({ n: i + 1, usage: t + '的用法', examples: [t + '的例句'] })) })
  },
})

test('补用法：按热度从高到低排队，只填空字段，已有用法/例句、human、locked 都不碰', async () => {
  const env = setup({ raw: RAW })
  try {
    const b = env.brain
    addActive(b, '冷梗', { heat: 1 })
    addActive(b, '热梗', { heat: 9 })
    addActive(b, '只写年代', { heat: 5, usage: '约 2021 年流行' })
    addActive(b, '有用法', { heat: 8, usage: '夸人时用' })
    addActive(b, '有例句', { heat: 7, examples: ['你个老六'] })
    assert.equal(b.addEntry({ title: '人工梗', summary: '主人写的' }).ok, true) // addEntry = 人工
    const locked = addActive(b, '锁定梗', { heat: 6 })
    locked.locked = true
    b.vault.saveRecord(locked, { human: false })
    const seen = []
    const out = await b.runUsageFill({ llm: fillAll(seen) })
    assert.deepEqual(seen, ['热梗', '只写年代', '冷梗'], '按热度排，只挑缺用法的')
    assert.deepEqual(out, { checked: 3, filled: 3, failed: 0, batches: 1 })
    const hot = b.vault.locate('热梗')
    assert.equal(hot.usage, '热梗的用法')
    assert.deepEqual(hot.examples, ['热梗的例句'])
    assert.equal(hot.human, false, '写回不算人工')
    assert.equal(b.vault.locate('只写年代').usage, '只写年代的用法', '「约某年流行」不算用法，会被替换')
    assert.equal(b.vault.locate('有用法').usage, '夸人时用')
    assert.equal(b.vault.locate('人工梗').usage || '', '')
    assert.equal(b.vault.locate('锁定梗').usage || '', '')
    assert.match(memeCard(hot), /怎么用：热梗的用法 ｜例：热梗的例句/, '注入里能用上')
    assert.deepEqual(b.usageStats(), { done: 3, total: 3, filled: 3 })
    assert.ok(fs.existsSync(b._state('usage-fill.json')))
    b.close()
  } finally { env.cleanup() }
})

test('补用法容错：模型报错或答非所问整批挪队尾重试；模型没写的条目算看过；预算不够就停', async () => {
  const env = setup({ raw: RAW })
  try {
    const b = env.brain
    for (let i = 0; i < 3; i++) addActive(b, '容错词' + i, { heat: 3 - i })
    const boom = { generate: async () => { throw new Error('网络错误') } }
    assert.deepEqual(await b.runUsageFill({ llm: boom, maxBatches: 1 }), { checked: 0, filled: 0, failed: 1, batches: 0 })
    const junk = { generate: async () => '都挺好的' }
    assert.deepEqual(await b.runUsageFill({ llm: junk, maxBatches: 1 }), { checked: 0, filled: 0, failed: 1, batches: 0 })
    assert.deepEqual(b.usageStats(), { done: 0, total: 3, filled: 0 })
    const partial = { generate: async () => '```json\n{"items":[{"n":2,"usage":"接话用","examples":[]},{"n":9,"usage":"越界"}]}\n```' }
    assert.deepEqual(await b.runUsageFill({ llm: partial, maxBatches: 1 }), { checked: 3, filled: 1, failed: 0, batches: 1 })
    assert.equal(b.vault.locate('容错词1').usage, '接话用')
    assert.equal(b.vault.locate('容错词0').usage || '', '', '模型没写的不硬填')
    assert.deepEqual(b.usageStats(), { done: 3, total: 3, filled: 1 }, '没写的也算看过，不反复问')
    b.close()
  } finally { env.cleanup() }
  const env2 = setup({ raw: { llmEnabled: true, llmDailyTokenCap: 1000000, llmUsageDailyTokenCap: 300 } })
  try {
    const b = env2.brain
    addActive(b, '没钱词')
    let called = 0
    const out = await b.runUsageFill({ llm: { generate: async () => { called++; return '{"items":[]}' } } })
    assert.equal(called, 0)
    assert.equal(out.overBudget, true)
    assert.deepEqual(b.usageStats(), { done: 0, total: 1, filled: 0 }, '预算不够时队列原样留着')
    assert.equal(b.llmBudget().used, 0, '补用法不占 AI 补写的共用额度')
    b.close()
  } finally { env2.cleanup() }
})

test('补用法断点续跑、关开关不跑、待审核积压让路', async () => {
  const env = setup({ raw: RAW })
  try {
    const b = env.brain
    for (let i = 0; i < USAGE_BATCH + 3; i++) addActive(b, '续跑词' + i, { heat: 100 - i })
    const seen = []
    assert.equal((await b.runUsageFill({ llm: fillAll(seen), maxBatches: 1 })).checked, USAGE_BATCH)
    b.close()
    const b2 = reopen(env, RAW)
    assert.equal((await b2.runUsageFill({ llm: fillAll(seen), maxBatches: 1 })).checked, 3)
    assert.equal(new Set(seen).size, USAGE_BATCH + 3, '补过的不再重复送')
    b2.close()
    const b3 = reopen(env, { ...RAW, llmUsageFillEnabled: false })
    assert.deepEqual(await b3.runUsageFill({ llm: fillAll() }), { skipped: true, reason: 'disabled', checked: 0, filled: 0 })
    for (let i = 0; i < 51; i++) b3.addCandidate({ title: '积压词' + i, reason: '测试' })
    b3.cfg.llm.usageFillEnabled = true
    assert.equal((await b3.runUsageFill({ llm: fillAll() })).reason, 'backlog')
    b3.close()
  } finally { env.cleanup() }
})

test('补用法提示词与解析', () => {
  assert.equal(resolveConfig({}).llm.usageFillEnabled, true)
  assert.equal(resolveConfig({ llmUsageFillEnabled: false }).llm.usageFillEnabled, false)
  assert.equal(resolveConfig({}).llm.usageDailyTokenCap, 40000)
  const p = buildUsagePrompt([{ title: '老六', summary: '来源 “老六”最初来自 FPS 游戏，后来引申为阴人的玩家。' }])
  assert.ok(p.text.includes('1. 老六：来源'))
  assert.ok(p.system.includes('拿不准'))
  const got = parseUsageOutput('{"items":[{"n":1,"usage":"  朋友  偷袭你时  ","examples":["你个老六"," ","a","b"]},{"n":1,"usage":"重复"},{"n":2}]}', 2)
  assert.deepEqual([...got], [[1, { usage: '朋友 偷袭你时', examples: ['你个老六', 'a'] }]])
  assert.equal(parseUsageOutput('没有 JSON', 2), null)
  assert.equal(parseUsageOutput('{"items":"x"}', 2), null)
})
