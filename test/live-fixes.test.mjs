// 2026-12-21 真实环境实测发现的问题的回归测试。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { mkTmp, setup } from './helpers.mjs'
import { buildIndex, scanMessage, searchIndex } from '../lib/search.mjs'

const rec = (title, extra = {}) => ({ title, summary: '', origin: '', usage: '', aliases: [], keywords: [], tags: [], examples: [], related: [], sources: [], heat: 1, status: 'active', updated: '2026-12-01', first_seen: '2026-12-01', locked: false, human: false, ...extra, path: extra.path || `x/${title}.md` })

test('自动参考只认标题/别名：关键词里的日常词（吃饭/上班/天天）不再触发，但仍可被搜索到', () => {
  const index = buildIndex([
    rec('拿过筷子', { keywords: ['吃瓜', '吃饭'] }),
    rec('命缩力', { keywords: ['打工人', '上班'] }),
    rec('哈基米', { aliases: ['哈吉米'], keywords: ['猫猫'] }),
    rec('叮咚鸡', { keywords: ['哈基米'] }),
  ])
  assert.deepEqual(scanMessage(index, '我们一起去吃饭吧'), [])
  assert.deepEqual(scanMessage(index, '明天要去上班了好累'), [])
  const titles = scanMessage(index, '哈吉米太可爱了').map((h) => h.record.title)
  assert.deepEqual(titles, ['哈基米'], '别名命中本条；别的条目只把它当关键词时不跟着冒出来')
  assert.deepEqual(scanMessage(index, '哈基米').map((h) => h.record.title), ['哈基米'])
  // 关键词仍参与主动查询
  assert.equal(searchIndex(index, '打工人')[0].record.title, '命缩力')
})

test('热度跟着改：bumpHeatForText 不再因关键词命中给无关条目加热度', () => {
  const env = setup({ raw: { injectHot: 0 } })
  try {
    const b = env.brain
    assert.equal(b.addEntry({ title: '拿过筷子', summary: '看腻热点去吃饭', aliases: '' }).ok, true)
    assert.equal(b.updateEntry({ title: '拿过筷子', keywords: '吃饭,吃瓜' }).ok, true)
    assert.deepEqual(b.bumpHeatForText('中午一起吃饭'), [])
    assert.equal(b.composeInjection('中午一起吃饭'), '')
    b.close()
  } finally { env.cleanup() }
})

test('每轮顺带给热梗：消息没提到梗也附几条，不重复、不带待审核的', () => {
  const env = setup({ raw: { injectHot: 2 } })
  try {
    const b = env.brain
    for (const t of ['针不戳', '绝绝子', '蚌埠住了']) assert.equal(b.addEntry({ title: t, summary: `${t}的释义` }).ok, true)
    b.addCandidate({ title: '待审词', source: 'test', summary: '还没审' })
    const out = b.composeInjection('中午一起吃饭')
    assert.match(out, /备用热梗/)
    assert.doesNotMatch(out, /待审词|这条消息里提到/)
    assert.equal((out.match(/^\d+\. 「/gm) || []).length, 2)
    const both = b.composeInjection('今天真是针不戳')
    assert.match(both, /这条消息里提到的梗（对方在玩，就顺着接一句）：\n1\. 「针不戳」/)
    assert.match(both, /玩梗要领：拿梗接话，别解释梗/)
    assert.equal((both.match(/「针不戳」/g) || []).length, 1, '命中的梗不再出现在热梗里')
    b.close()
  } finally { env.cleanup() }
})

test('注入写法：先给怎么用和例句，释义压短；只写年份的用法不算；百科式释义拆出用途句', async () => {
  const { memeCard } = await import('../lib/play.mjs')
  assert.equal(memeCard(rec('红豆泥', { summary: '日语本当に的谐音，意思是真的吗。听到离谱消息时拿来追问。', usage: '约 2019 年流行', examples: ['红豆泥？这也太离谱了吧。'] })),
    '「红豆泥」例：红豆泥？这也太离谱了吧。 ｜意思：日语本当に的谐音，意思是真的吗。听到离谱消息时拿来追问。')
  assert.equal(memeCard(rec('你瞅啥', { summary: '东北街头的经典对白前半句，后半句接瞅你咋地。现在多用来搞笑模仿互相较劲的场面。' })),
    '「你瞅啥」怎么用：现在多用来搞笑模仿互相较劲的场面。 ｜意思：东北街头的经典对白前半句，后半句接瞅你咋地。')
  const marked = memeCard(rec('美肚莎', { summary: '来源 网友结合“美杜莎”谐音给孙颖莎起的外号。 用法 用于调侃比赛中衣服没塞好的小细节。' }))
  assert.equal(marked, '「美肚莎」怎么用：用于调侃比赛中衣服没塞好的小细节。 ｜意思：网友结合“美杜莎”谐音给孙颖莎起的外号。')
  assert.equal(memeCard(rec('看哭了', { summary: '来源 网友看正能量视频后说“给自己看哭了”，后来成了评论区公式。' })),
    '「看哭了」常见说法：给自己看哭了 ｜意思：网友看正能量视频后说“给自己看哭了”，后来成了评论区公式。')
  const long = memeCard(rec('长梗', { summary: '很长的释义'.repeat(80), usage: '用来'.repeat(80), examples: ['例句'.repeat(80)] }), 120)
  assert.ok(long.length <= '「长梗」'.length + 120 + 4, long.length)
  assert.equal(memeCard(rec('空梗', { summary: '' })), '「空梗」')
})

test('进了回收站的词，采集源再送来也不重建；恢复后照常合并', () => {
  const env = setup()
  try {
    const b = env.brain
    const entry = { title: '招财猫', summary: '日本招揽生意的猫摆件', sources: [{ name: 'x', type: 'cnmeme', url: '', license: 'x' }] }
    assert.equal(b.ingest(entry, { mode: 'sync' }).action, 'added')
    const rec = b.vault.locate('招财猫')
    b.vault.softDelete(rec.path, { reason: 'owner-cleanup:not-meme', by: 'owner' })
    b._removeMaps(b._snapshot(rec))
    assert.deepEqual(b.ingest(entry, { mode: 'sync' }), { action: 'skipped', reason: 'trashed' })
    assert.equal(b.vault.locate('招财猫'), null)
    assert.equal(b.restoreEntry({ id: b.vault.trashList()[0].id }).ok, true)
    assert.notEqual(b.ingest(entry, { mode: 'sync' }).action, 'skipped')
    b.close()
  } finally { env.cleanup() }
})

// ---------- 入口：启动时补一次热度衰减；LLM/衰减结果写日志 ----------

const STUB = [
  'const mk = () => { const o = { default(v) { o.value = v; return o }, title(t) { o.title = t; return o }, description(d) { o.desc = d; return o }, min() { return o }, max() { return o }, step() { return o } }; return o }',
  'export const Schema = { string: mk, boolean: mk, number: mk, object(shape) { return { shape } } }',
].join('\n')
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'aurabot') return { url: 'data:text/javascript;base64,' + Buffer.from(STUB).toString('base64'), shortCircuit: true }
    return nextResolve(specifier, context)
  },
})
const mod = await import('../index.mjs')

function makeCtx(dir, llm = null) {
  const dataDir = path.join(dir, 'data')
  fs.mkdirSync(dataDir, { recursive: true })
  const state = { listeners: {}, timers: [], intervals: [], logs: [] }
  const ctx = {
    dataDir: () => dataDir,
    logger: { info: (m) => state.logs.push(m), warn: (m) => state.logs.push(m), error: (m) => state.logs.push(m) },
    on: (ev, fn) => { (state.listeners[ev] ||= []).push(fn) },
    setInterval: (fn, ms) => { state.intervals.push({ fn, ms }); return () => {} },
    setTimeout: (fn, ms) => { state.timers.push({ fn, ms }); return () => {} },
    llm,
  }
  return { ctx, state, dataDir }
}

const RAW = { cnmemeEnabled: false, biliHotEnabled: false, biliSuggestEnabled: false, tiebaHotEnabled: false, moegirlEnabled: false, wiktionaryEnabled: false, platformSources: '', groupTermsEnabled: false, officialJsonPath: '', v1DbPath: '', gengbaikeEnabled: false, geng8Enabled: false }

test('启动即补跑热度衰减：模块频繁重载时 6 小时定时器轮不到，也不会一直不衰减', async () => {
  const dir = mkTmp('mv-live-decay-')
  try {
    const { ctx, state, dataDir } = makeCtx(dir)
    fs.mkdirSync(path.join(dataDir, 'state'), { recursive: true })
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString()
    fs.writeFileSync(path.join(dataDir, 'state', 'heat.json'), JSON.stringify({ lastDecayAt: twoDaysAgo }))
    const ret = mod.apply(ctx, { ...RAW, llmEnabled: false, vaultPath: path.join(dir, 'vault') })
    try {
    const r = ret.brain.ingest({ title: '会衰减的梗', summary: 'x', aliases: [], keywords: [], tags: [], sources: [], heat: 4, updated: new Date().toISOString().slice(0, 10), first_seen: '2026-12-01' }, { mode: 'import' })
    assert.ok(r)
    state.timers[0].fn()
    await new Promise((res) => setTimeout(res, 50))
    const heat = JSON.parse(fs.readFileSync(path.join(dataDir, 'state', 'heat.json'), 'utf8'))
    assert.ok(Date.parse(heat.lastDecayAt) > Date.parse(twoDaysAgo) + 86_400_000, '启动后 lastDecayAt 被推进')
    const after = ret.brain.vault.locate('会衰减的梗')
    assert.ok(after.heat < 4, `热度应衰减，实际 ${after.heat}`)
    assert.ok(state.logs.some((l) => l.includes('热度衰减')), '衰减写日志')
    // 再跑一次启动：20 小时内不重复衰减
    const heatOnce = after.heat
    ret.brain.maybeDecay(new Date())
    assert.equal(ret.brain.vault.locate('会衰减的梗').heat, heatOnce)
    } finally { ret.dispose() }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('AI 补写有日志：写回时记一条；额度用完当天只记一次', async () => {
  const dir = mkTmp('mv-live-llm-')
  try {
    const llm = { generate: async () => JSON.stringify({ isSlang: true, definition: '测试释义', origin: '', usage: '测试用法', tags: [], confidence: 0.9 }) }
    const { ctx, state } = makeCtx(dir, llm)
    const ret = mod.apply(ctx, { ...RAW, llmEnabled: true, llmDailyTokenCap: 100000, vaultPath: path.join(dir, 'vault') })
    try {
    ret.brain.addCandidate({ title: '待补写词', reason: '测试' })
    // 注册顺序：对账、采集、衰减、LLM 提炼（对账间隔默认也是 10 分钟，不能按 ms 找）
    const enrichTimer = state.intervals[3]
    assert.ok(enrichTimer)
    enrichTimer.fn()
    await new Promise((res) => setTimeout(res, 50))
    assert.ok(state.logs.some((l) => /AI 补写：写回 1/.test(l)), state.logs.join('\n'))
    // 额度耗尽：多次触发只记一次
    ret.brain.llmBudget(new Date()).used = 1_000_000
    ret.brain.addCandidate({ title: '待补写词二', reason: '测试' })
    enrichTimer.fn(); enrichTimer.fn()
    await new Promise((res) => setTimeout(res, 50))
    assert.equal(state.logs.filter((l) => l.includes('今日额度已用完')).length, 1)
    } finally { ret.dispose() }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('额度日志：待审核堆积时显示放大后的实际上限，并注明平时额度', async () => {
  const dir = mkTmp('mv-live-cap-')
  try {
    const { ctx, state } = makeCtx(dir, { generate: async () => '{}' })
    const ret = mod.apply(ctx, { ...RAW, llmEnabled: true, llmDailyTokenCap: 100000, llmCatchupBacklogThreshold: 2, vaultPath: path.join(dir, 'vault') })
    try {
      for (const t of ['堆积词甲', '堆积词乙', '堆积词丙']) ret.brain.addCandidate({ title: t, reason: '测试' })
      assert.deepEqual(ret.brain.llmDailyCap(), { cap: 300000, base: 100000, boosted: true })
      ret.brain.llmBudget(new Date()).used = 299810
      state.intervals[3].fn()
      await new Promise((res) => setTimeout(res, 50))
      const line = state.logs.find((l) => l.includes('今日额度已用完'))
      assert.ok(line, state.logs.join('\n'))
      assert.match(line, /299810\/300000 token，待审核堆积已自动放大，平时 100000/)
    } finally { ret.dispose() }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
