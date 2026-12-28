// 1.3.0 已收录复审：词库优先分批送审、失败整批跳过、待审核积压让路、断点续跑、门槛与提示词。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { setup, reopen } from './helpers.mjs'
import { AUTO_ACCEPT, buildEnrichPrompt, buildRecheckPrompt, parseRecheckOutput } from '../lib/enrich.mjs'
import { resolveConfig, DEFAULTS } from '../lib/config.mjs'
import { RECHECK_BATCH } from '../lib/brain.mjs'

const titlesOf = (text) => [...String(text).matchAll(/\d+\. (.+?)：/g)].map((m) => m[1])

/** 建一条「自动收录后」样子的 active 条目：addEntry 后解除人工保护（线上 AI 收录的就是非人工 active）。 */
function addActive(b, title, extra = {}) {
  assert.equal(b.addEntry({ title, summary: title + '的释义', ...extra }).ok, true)
  b.vault.saveRecord(b.vault.locate(title), { human: false })
}

test('复审：词库来源排最前分批送审，human/locked 不进清单，判非梗进回收站，进度落盘', async () => {
  const env = setup({ raw: { llmEnabled: true, llmDailyTokenCap: 100000 } })
  try {
    const b = env.brain
    // 词库（memeDict）来源两条：按线上管线从候选转成 active
    for (const t of ['词库普通词', '词库好梗']) {
      b.addCandidate({ title: t, reason: '词库导入', summary: t + '的词库原文', source: { name: 'dict', type: 'platform:memeDict' } })
      const rec = b.vault.locate(t)
      assert.ok(b.applyEnrichment(rec.path, { isSlang: true, confidence: 0.95, definition: t + '的释义', usage: t + '的用法' }).accepted)
    }
    // 普通来源 20 条 active：前两条故意用「不算梗」的词，梗词19 落在第二批
    for (let i = 0; i < 20; i++) addActive(b, i === 0 ? '比特币' : i === 1 ? '白衣天使' : '梗词' + i)
    assert.equal(b.addEntry({ title: '人工梗', summary: '人工梗的释义' }).ok, true) // 保持 human:true
    addActive(b, '锁定梗', { locked: true }) // 非人工但 locked
    const DROP = new Set(['词库普通词', '比特币', '白衣天使', '梗词19'])
    const prompts = []
    const llm = { generate: async ({ system, text }) => {
      prompts.push({ system, text })
      const titles = titlesOf(text)
      return '```json\n{"drop":' + JSON.stringify(titles.flatMap((t, i) => (DROP.has(t) ? [i + 1] : []))) + '}\n```'
    } }
    const out = await b.runRecheck({ llm })
    assert.equal(prompts.length, 2, '22 条按每批 20 条分两批')
    assert.ok(prompts[0].text.includes('1. 词库普通词：'), '词库来源排最前面')
    assert.ok(prompts[1].text.includes('1. 梗词18：'))
    assert.ok(prompts[0].system.includes('拿不准的不要列'))
    assert.ok(prompts[0].system.includes('比特币'), '「什么不算梗」规则在 system 里')
    assert.deepEqual(out, { checked: 22, dropped: 4, failed: 0, batches: 2 })
    assert.deepEqual(b.vault.trashList().filter((t) => t.reason === 'recheck-not-slang').map((t) => t.title).sort(), [...DROP].sort())
    for (const t of DROP) assert.equal(b.vault.locate(t), null, t + ' 应已进回收站')
    assert.equal(b.vault.locate('词库好梗').status, 'active', '没判非梗的留着')
    assert.ok(b.vault.locate('人工梗') && b.vault.locate('锁定梗'), 'human/locked 不被动')
    for (const p of prompts) assert.ok(!titlesOf(p.text).includes('人工梗') && !titlesOf(p.text).includes('锁定梗'))
    assert.deepEqual(b.recheckStats(), { done: 22, total: 22, dropped: 4 })
    assert.ok(fs.existsSync(b._state('recheck.json')), '进度应写入 state/recheck.json')
    b.close()
  } finally { env.cleanup() }
})

test('复审回答解析：剥围栏去重；越界、非整数、非数组、非 JSON 都整批作废', () => {
  assert.deepEqual(parseRecheckOutput('```json\n{"drop":[1,1,2]}\n```', 3), [1, 2])
  assert.deepEqual(parseRecheckOutput('回答前缀 {"drop":[2]} 回答后缀', 2), [2])
  assert.deepEqual(parseRecheckOutput('{"drop":[]}', 3), [])
  assert.equal(parseRecheckOutput('{"drop":[0]}', 1), null, '编号 0 越界')
  assert.equal(parseRecheckOutput('{"drop":[4]}', 3), null, '编号超出本批数量')
  assert.equal(parseRecheckOutput('{"drop":[1.5]}', 3), null, '非整数编号')
  assert.equal(parseRecheckOutput('{"drop":"1"}', 3), null, 'drop 不是数组')
  assert.equal(parseRecheckOutput('答非所问', 3), null, '完全没有 JSON')
})

test('复审容错：模型报错或答非所问整批跳过不删，下一轮重试；空 drop 一条不删', async () => {
  const env = setup({ raw: { llmEnabled: true, llmDailyTokenCap: 100000 } })
  try {
    const b = env.brain
    for (let i = 0; i < 3; i++) addActive(b, '失败词' + i)
    const boom = { generate: async () => { throw new Error('网络错误') } }
    assert.deepEqual(await b.runRecheck({ llm: boom, maxBatches: 1 }), { checked: 0, dropped: 0, failed: 1, batches: 0 })
    const junk = { generate: async () => '这批看着都还行' }
    assert.deepEqual(await b.runRecheck({ llm: junk, maxBatches: 1 }), { checked: 0, dropped: 0, failed: 1, batches: 0 })
    assert.equal([...b.vault.records.values()].filter((r) => r.status === 'active').length, 3, '失败的两轮都不该删')
    assert.equal(b.vault.trashList().length, 0)
    assert.deepEqual(b.recheckStats(), { done: 0, total: 3, dropped: 0 })
    const okLlm = { generate: async () => '{"drop":[]}' }
    assert.deepEqual(await b.runRecheck({ llm: okLlm, maxBatches: 1 }), { checked: 3, dropped: 0, failed: 0, batches: 1 })
    assert.deepEqual(b.recheckStats(), { done: 3, total: 3, dropped: 0 })
    b.close()
  } finally { env.cleanup() }
})

test('复审给待审核让路：审核区积压超阈值时整轮跳过，不调用模型也不建进度文件', async () => {
  const env = setup({ raw: { llmEnabled: true, llmDailyTokenCap: 100000 } })
  try {
    const b = env.brain
    addActive(b, '已收录梗')
    for (let i = 0; i < 51; i++) b.addCandidate({ title: '积压词' + i, reason: '测试' })
    let called = 0
    const llm = { generate: async () => { called++; return '{"drop":[]}' } }
    assert.deepEqual(await b.runRecheck({ llm }), { skipped: true, reason: 'backlog', checked: 0, dropped: 0 })
    assert.equal(called, 0, '积压时不应调用模型')
    assert.equal(fs.existsSync(b._state('recheck.json')), false, '跳过时连 recheck.json 都不该建')
    assert.deepEqual(b.recheckStats(), { done: 0, total: 0, dropped: 0 })
    assert.equal(b.vault.locate('已收录梗').status, 'active')
    b.close()
  } finally { env.cleanup() }
})

test('复审断点续跑：一轮只跑 maxBatches 批，重启后按 state/recheck.json 接着审不重复', async () => {
  const env = setup({ raw: { llmEnabled: true, llmDailyTokenCap: 100000 } })
  const seen = []
  const llm = { generate: async ({ text }) => { seen.push(...titlesOf(text)); return '{"drop":[]}' } }
  try {
    const b = env.brain
    for (let i = 0; i < 25; i++) addActive(b, '续跑词' + i)
    const out1 = await b.runRecheck({ llm, maxBatches: 1 })
    assert.equal(out1.checked, RECHECK_BATCH)
    assert.deepEqual(b.recheckStats(), { done: RECHECK_BATCH, total: 25, dropped: 0 })
    b.close()
    const b2 = reopen(env, { llmEnabled: true, llmDailyTokenCap: 100000 }) // reopen 默认 OFFLINE，必须显式开 llm
    const out2 = await b2.runRecheck({ llm, maxBatches: 1 })
    assert.equal(out2.checked, 25 - RECHECK_BATCH)
    assert.deepEqual(b2.recheckStats(), { done: 25, total: 25, dropped: 0 })
    assert.equal(seen.length, 25)
    assert.equal(new Set(seen).size, 25, '审过的条目不再重复送审')
    b2.close()
  } finally { env.cleanup() }
})

test('1.3.0 门槛与提示词：收录默认 0.8，复审默认开可关，「不算梗」规则两套提示词共用', () => {
  assert.equal(AUTO_ACCEPT, 0.8)
  assert.equal(DEFAULTS.llmAcceptConfidence, 0.8)
  assert.equal(resolveConfig({}).llm.acceptConfidence, 0.8)
  assert.equal(resolveConfig({}).llm.recheckEnabled, true)
  assert.equal(resolveConfig({ llmRecheckEnabled: false }).llm.recheckEnabled, false)
  const enrich = buildEnrichPrompt('比特币')
  assert.ok(enrich.system.includes('GLM-4-32B'), 'AI 模型/型号不算梗')
  assert.ok(enrich.system.includes('拿不准就填 false'))
  const rc = buildRecheckPrompt([{ title: '比特币', summary: '一种去中心化的加密货币。' }])
  assert.ok(rc.system.includes('GLM-4-32B'))
  assert.ok(rc.system.includes('拿不准的不要列'))
  assert.ok(rc.text.includes('1. 比特币：一种去中心化的加密货币'))
})
