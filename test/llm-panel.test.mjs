import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { setup, mkTmp, reopen } from './helpers.mjs'
import { buildEnrichPrompt, parseEnrichOutput, enrichPending } from '../lib/enrich.mjs'
import { createPanelServer } from '../lib/panel.mjs'

function replyFor(term) {
  // 0.9：群聊生词线索的收录门槛是 AUTO_ACCEPT_CLUE（0.85）
  return '```json\n' + JSON.stringify({ definition: `LLM 给「${term}」的释义`, origin: '模型出处', usage: '模型用法', examples: ['模型例句一'], aliases: ['模型别名'], tags: ['模型标签'], confidence: 0.9 }) + '\n```'
}

test('LLM 提炼：只发标题不发原文；有把握的直接收录（active）；预算记账、模型选择、每日上限', async () => {
  const env = setup({ raw: { llmEnabled: true, llmDailyTokenCap: 100000, llmMaxTokensPerCall: 600, llmMaxTermsPerRun: 5, llmProvider: 'provA', llmModel: 'modelB' } })
  try {
    const b = env.brain
    b.addCandidate({ title: '提炼样本甲', reason: '群聊高频生词', evidence: '群聊原文机密：3 条消息 / 2 人 / 1 群', source: { name: 'group-chat', type: 'group-chat' } })
    b.addCandidate({ title: '提炼样本乙', reason: '测试候选' })
    const calls = []
    const llm = { generate: async (args) => { calls.push(args); const m = /词条：(.+)\n/.exec(args.text); return replyFor(m ? m[1] : '') } }
    const now = new Date('2026-12-19T05:00:00Z')
    const out = await enrichPending({ brain: b, llm, now })
    assert.equal(out.enriched, 2); assert.equal(out.failed, 0); assert.equal(out.skipped, 0)
    assert.deepEqual(out.enrichedTitles.sort(), ['提炼样本乙', '提炼样本甲'])
    assert.equal(calls.length, 2)
    for (const c of calls) {
      assert.ok(c.text.includes('词条：提炼样本'))
      assert.ok(!c.text.includes('群聊原文机密'), '群聊原文/证据绝不能发给 LLM')
      assert.ok(!c.text.includes('群聊高频生词'))
      assert.equal(c.maxTokens, 600)
      assert.deepEqual(c.model, { provider: 'provA', model: 'modelB' })
      assert.ok(c.system.includes('只输出一个 JSON 对象'))
    }
    for (const t of ['提炼样本甲', '提炼样本乙']) {
      const rec = b.vault.locate(t)
      assert.equal(rec.summary, `LLM 给「${t}」的释义`)
      assert.equal(rec.status, 'active', '2026-12-22 主人：AI 有把握就直接收录，不再等审核')
      assert.equal(rec.review_reason, '')
      assert.equal(rec.origin, '模型出处'); assert.equal(rec.usage, '模型用法')
      assert.deepEqual(rec.examples, ['模型例句一'])
      assert.ok(rec.aliases.includes('模型别名')); assert.ok(rec.tags.includes('模型标签')); assert.ok(!rec.tags.includes('待整理'))
      assert.equal(rec.human, false)
    }
    const budget = b.llmBudget(now)
    assert.equal(budget.calls, 2); assert.ok(budget.used > 0 && budget.used <= 100000); assert.equal(budget.skipped, 0)
    // 已提炼的不再是候选
    const again = await enrichPending({ brain: b, llm, now })
    assert.equal(again.enriched, 0); assert.equal(calls.length, 2)
    assert.equal(b.llmBudget(now).calls, 2)
  } finally { env.cleanup() }
})

test('LLM 预算：每天上限先预留再结算，超预算的候选留到次日；非法输出与异常扣满预留；开关关闭不调用', async () => {
  const { system, text } = buildEnrichPrompt('预算样本甲')
  const reserve = Math.ceil((system.length + text.length) * 1.2) + 200
  const env = setup({ raw: { llmEnabled: true, llmDailyTokenCap: reserve, llmMaxTokensPerCall: 200, llmMaxTermsPerRun: 5 } })
  try {
    const b = env.brain
    b.addCandidate({ title: '预算样本甲', reason: '测试候选' })
    b.addCandidate({ title: '额度测试词', reason: '测试候选' })
    const calls = []
    const llm = { generate: async (args) => { calls.push(args); return replyFor('预算样本甲') } }
    const now = new Date('2026-12-19T05:00:00Z')
    const out = await enrichPending({ brain: b, llm, now })
    assert.equal(calls.length, 1, '预算只够一次调用')
    assert.equal(out.enriched, 1); assert.equal(out.skipped, 1); assert.equal(out.failed, 0)
    const budget = b.llmBudget(now)
    assert.equal(budget.calls, 1); assert.equal(budget.skipped, 1); assert.ok(budget.used <= reserve && budget.used > 0)
    assert.ok(b.vault.locate('预算样本甲').summary.startsWith('LLM 给'))
    assert.ok(b.vault.locate('额度测试词').summary.startsWith('待整理'))
    // 次日预算归零，可继续提炼剩余候选
    const nextDay = new Date('2026-12-20T05:00:00Z')
    const out2 = await enrichPending({ brain: b, llm, now: nextDay })
    assert.equal(out2.enriched, 1); assert.equal(calls.length, 2)
    assert.ok(b.vault.locate('额度测试词').summary.startsWith('LLM 给'))
    // 非法输出与抛错：failed，扣满预留（预算消耗掉）
    const env2 = setup({ raw: { llmEnabled: true, llmDailyTokenCap: 100000, llmMaxTokensPerCall: 200, llmMaxTermsPerRun: 5 } })
    try {
      const b2 = env2.brain
      b2.addCandidate({ title: '坏输出样本', reason: '测试' })
      const bad = await enrichPending({ brain: b2, llm: { generate: async () => '这不是 JSON' }, now })
      assert.equal(bad.failed, 1); assert.equal(bad.enriched, 0)
      assert.ok(b2.llmBudget(now).used >= 200, '失败也记账')
      assert.ok(b2.vault.locate('坏输出样本').summary.startsWith('待整理'))
      b2.addCandidate({ title: '异常样本丙', reason: '测试' })
      const before = b2.llmBudget(now).used
      const thrown = await enrichPending({ brain: b2, llm: { generate: async () => { throw new Error('网络错误') } }, now })
      assert.equal(thrown.failed, 2, '上一轮失败后仍为「待整理」的候选会再次尝试，与新增候选一起抛错')
      assert.ok(b2.llmBudget(now).used > before)
      assert.equal(b2.llmBudget(now).calls, 3)
      // 没有 llm 对象
      const noLlm = await enrichPending({ brain: b2, llm: null, now })
      assert.equal(noLlm.skipped, true); assert.equal(noLlm.reason, 'no-llm')
    } finally { env2.cleanup() }
    // 开关关闭：不调用
    const env3 = setup({ raw: { llmEnabled: false } })
    try {
      env3.brain.addCandidate({ title: '关闭样本丁', reason: '测试' })
      let called = 0
      const off = await enrichPending({ brain: env3.brain, llm: { generate: async () => { called++; return '' } } })
      assert.equal(off.skipped, true); assert.equal(off.reason, 'disabled'); assert.equal(called, 0)
    } finally { env3.cleanup() }
  } finally { env.cleanup() }
})

test('parseEnrichOutput：容忍围栏与前后噪声，拒绝缺释义', () => {
  assert.equal(parseEnrichOutput('no json'), null)
  assert.equal(parseEnrichOutput('{"definition":"   "}'), null)
  const p = parseEnrichOutput('好的：\n```json\n{"definition":" 释义 ","origin":1,"usage":"用法","examples":["a",2,"b"],"aliases":"not-array","tags":["t"],"confidence":3}\n```')
  assert.equal(p.definition, '释义'); assert.equal(p.origin, ''); assert.deepEqual(p.examples, ['a', 'b']); assert.deepEqual(p.aliases, []); assert.equal(p.confidence, 1)
})

test('AI 输出解析失败 2 次就搁置：不再进候选、不算堆积；写进文件重启后还在；网络报错不计；主人保存后清零', async () => {
  const raw = { llmEnabled: true, llmDailyTokenCap: 100000, llmMaxTermsPerRun: 5 }
  const env = setup({ raw })
  try {
    const b = env.brain
    const cand = b.addCandidate({ title: '老失败词', reason: '测试' })
    const now = new Date('2026-12-24T05:00:00Z')
    const cut = { generate: async () => '{"is_slang":true,"definition":"被截断的半个' }
    await enrichPending({ brain: b, llm: { generate: async () => { throw new Error('网络错误') } }, now })
    assert.equal(b.vault.entry(cand.path).enrich_failures, 0, '网络/模型报错不怪这个词')
    assert.equal((await enrichPending({ brain: b, llm: cut, now })).failed, 1)
    assert.equal(b.vault.entry(cand.path).enrich_failures, 1)
    assert.equal(b.enrichCandidates().length, 1, '失败 1 次还会再试')
    assert.equal((await enrichPending({ brain: b, llm: cut, now })).failed, 1)
    assert.equal(b.enrichCandidates().length, 0, '失败 2 次搁置')
    assert.equal(b._reviewBacklogCount(), 0, '搁置的不算待审核堆积，不会撑大额度')
    const calls = []
    await enrichPending({ brain: b, llm: { generate: async (a) => { calls.push(a); return '' } }, now })
    assert.equal(calls.length, 0)
    assert.match(fs.readFileSync(path.join(b.vault.root, ...cand.path.split('/')), 'utf8'), /\nenrich_failures: 2\n/)
    const b2 = reopen(env, raw)
    assert.equal(b2.enrichCandidates().length, 0, '重启后仍搁置')
    assert.equal(b2.vault.entry(cand.path).status, 'review', '搁置的仍在待审核，主人能看到')
    b2.close?.()
    // 主人在聊天里改过：清零（human 条目本来也不进候选）
    assert.equal(b.updateEntry({ title: '老失败词', summary: '主人写的释义' }).ok, true)
    assert.equal(b.vault.entry(cand.path).enrich_failures, 0)
    assert.doesNotMatch(fs.readFileSync(path.join(b.vault.root, ...cand.path.split('/')), 'utf8'), /enrich_failures/)
  } finally { env.cleanup() }
})

async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return `http://127.0.0.1:${server.address().port}`
}
async function jget(base, pathname) { const r = await fetch(base + pathname); return { status: r.status, body: await r.json(), headers: r.headers } }
async function jpost(base, pathname, body, { token = '', contentType = 'application/json' } = {}) {
  const headers = {}; if (token) headers['x-mv-token'] = token; if (contentType) headers['content-type'] = contentType
  const r = await fetch(base + pathname, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) })
  return { status: r.status, body: await r.json(), headers: r.headers }
}

test('面板服务：只读 API、令牌与 Content-Type 写保护、审核/回收站流程、无 CORS', async () => {
  const env = setup()
  const token = 't0ken-' + 'x'.repeat(28)
  const server = createPanelServer(env.brain, { token })
  let base = ''
  try {
    base = await listen(server)
    const b = env.brain
    b.addEntry({ title: '哈基米', summary: '可爱小猫。' })
    const cand = b.addCandidate({ title: '面板候选甲', reason: '测试候选' })
    const r0 = await fetch(base + '/')
    assert.equal(r0.status, 200)
    assert.match(r0.headers.get('content-type'), /text\/html/)
    assert.equal(r0.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(r0.headers.get('access-control-allow-origin'), null)
    const html = await r0.text()
    assert.ok(html.includes('梗库浏览')); assert.ok(html.includes(token)); assert.ok(!html.includes('__MV_TOKEN__'))
    const stats = await jget(base, '/api/stats')
    assert.equal(stats.status, 200); assert.equal(stats.body.ok, true); assert.equal(stats.body.stats.total, 2); assert.equal(stats.body.importer, null)
    assert.ok(stats.body.tags.some((t) => t.tag === '待整理'))
    const search = await jget(base, '/api/search?q=' + encodeURIComponent('hjm'))
    assert.equal(search.body.total, 1); assert.equal(search.body.items[0].title, '哈基米')
    const review = await jget(base, '/api/review')
    assert.equal(review.body.entries.length, 1); assert.equal(review.body.entries[0].title, '面板候选甲'); assert.deepEqual(review.body.conflicts, [])
    const ent = await jget(base, '/api/entry?path=' + encodeURIComponent('h/哈基米.md'))
    assert.equal(ent.status, 200); assert.equal(ent.body.entry.summary, '可爱小猫。')
    assert.equal((await jget(base, '/api/entry?path=' + encodeURIComponent('../secret'))).status, 404)
    assert.equal((await jget(base, '/api/nope')).status, 404)
    assert.equal((await jget(base, '/api/trash')).body.items.length, 0)
    // 写保护
    assert.equal((await jpost(base, '/api/review/keep', { path: cand.path })).status, 403)
    assert.equal((await jpost(base, '/api/review/keep', { path: cand.path }, { token: 'wrong' })).status, 403)
    assert.equal((await jpost(base, '/api/review/keep', { path: cand.path }, { token, contentType: 'text/plain' })).status, 415)
    assert.equal((await jpost(base, '/api/review/keep', '{bad', { token })).status, 400)
    // 没有令牌时数据未被改动
    assert.equal(b.vault.locate('面板候选甲').status, 'review')
    const kept = await jpost(base, '/api/review/keep', { path: cand.path }, { token })
    assert.equal(kept.status, 200); assert.equal(kept.body.ok, true)
    assert.equal(kept.headers.get('access-control-allow-origin'), null)
    assert.equal(b.vault.locate('面板候选甲').status, 'active')
    assert.equal((await jget(base, '/api/review')).body.entries.length, 0)
    // merge 路由
    const cand2 = b.addCandidate({ title: '面板候选乙', reason: '测试候选' })
    const merged = await jpost(base, '/api/review/merge', { path: cand2.path, target: '哈基米' }, { token })
    assert.equal(merged.body.ok, true)
    assert.ok(b.vault.locate('哈基米').aliases.includes('面板候选乙'))
    const trash1 = await jget(base, '/api/trash')
    assert.equal(trash1.body.items.length, 1)
    const restore = await jpost(base, '/api/trash/restore', { id: trash1.body.items[0].id }, { token })
    assert.equal(restore.body.ok, true)
    assert.equal(b.vault.locate('面板候选乙').locked, true)
    // delete 路由
    const cand3 = b.addCandidate({ title: '面板候选丙', reason: '测试候选' })
    const deleted = await jpost(base, '/api/review/delete', { path: cand3.path }, { token })
    assert.equal(deleted.body.ok, true)
    assert.equal(b.vault.locate('面板候选丙'), null)
    // dismiss 冲突路由
    b.ingest({ title: '哈基米', summary: '机器想改写', aliases: [], keywords: [], tags: [], sources: [], updated: '2026-12-19', first_seen: '2026-12-19', heat: 1 }, { mode: 'sync', now: new Date('2026-12-19T00:00:00Z') })
    const rv = await jget(base, '/api/review')
    assert.equal(rv.body.conflicts.length, 1)
    const dismissed = await jpost(base, '/api/review/dismiss', { id: rv.body.conflicts[0].id }, { token })
    assert.equal(dismissed.body.ok, true)
    assert.equal((await jget(base, '/api/review')).body.conflicts[0].read, true)
    // sync 路由在无 collector 时给出明确错误
    const sync = await jpost(base, '/api/sync', {}, { token })
    assert.equal(sync.body.ok, false); assert.match(sync.body.message, /采集器/)
    // 未知 POST 路由
    const unknown = await jpost(base, '/api/nope', {}, { token })
    assert.equal(unknown.body.ok, false)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    env.cleanup()
  }
})
