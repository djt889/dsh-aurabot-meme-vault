// 1.6.0：cnmeme 入库带详情（用法/例句）、存量回填可续传、找梗时 cnmeme 入库、词库条目一次性拆用法。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { setup, reopen, clock as makeClock, fakeFetch, OFFLINE } from './helpers.mjs'
import { resolveConfig } from '../lib/config.mjs'
import { Collector, parseCnMemeDetail } from '../lib/collector.mjs'

const LAOLIU = '<h2>来源</h2>\n<p>“老六”最初来自 5v5 FPS 游戏语境。</p>\n<p>后来引申为偷袭阴人的玩家。</p>\n<h2>用法</h2>\n<p>“老六”一般用来：</p>\n<ul>\n<li>形容喜欢埋伏、偷袭的玩家</li>\n<li>吐槽朋友不按常理出牌，如“你个老六”</li>\n</ul>'
const AXE = '<h2>来源</h2><p>《新三国》潘凤请战前放话。</p><h2>用法</h2><p>放狠话、立 flag 时用。</p><h2>例句</h2><ul><li>「这局我稳赢」——话音刚落就被反杀，真是我的大斧早已饥渴难耐。</li><li>新买的键盘还没拆封，已经饥渴难耐了。</li></ul>'
const EV = '<h2>含义</h2><p>EV63 是磁轴键盘，谐音「1v63」。</p><h2>为什么和 Hang 有关</h2><p>主播常用。</p><h2>怎么用、怎么接</h2><p>看到残局刷 &quot;1v63&quot; 就是在玩键盘梗。</p>'

test('parseCnMemeDetail：来源→出处，用法保留分行，例句节与引号句抽例句，其余节进释义', () => {
  const a = parseCnMemeDetail({ title: '老六', summary: '来源 “老六”最初来自…', content_html: LAOLIU })
  assert.equal(a.origin, '“老六”最初来自 5v5 FPS 游戏语境。\n后来引申为偷袭阴人的玩家。')
  assert.equal(a.usage, '“老六”一般用来：\n- 形容喜欢埋伏、偷袭的玩家\n- 吐槽朋友不按常理出牌，如“你个老六”')
  assert.equal(a.summary, a.origin, '没有含义节时释义用来源段')
  assert.deepEqual(a.examples, ['你个老六'], '标题本身不算例句')

  const b = parseCnMemeDetail({ title: '我的大斧早已饥渴难耐', content_html: AXE })
  assert.equal(b.usage, '放狠话、立 flag 时用。')
  assert.deepEqual(b.examples, ['「这局我稳赢」——话音刚落就被反杀，真是我的大斧早已饥渴难耐。', '新买的键盘还没拆封，已经饥渴难耐了。'], '例句节列表项照收；引号片段不带梗词的不收')
  const q = parseCnMemeDetail({ title: '栓Q', content_html: '<h2>用法</h2><p>常与“我真的……”连用，构成“我真的栓Q”。示例：“教程收到了，栓Q！”</p>' })
  assert.deepEqual(q.examples, ['我真的栓Q', '教程收到了，栓Q！'])
  assert.deepEqual(parseCnMemeDetail({ title: 't', content_html: '<h2>例句</h2><ul><li>' + '长'.repeat(41) + '</li></ul>' }).examples, [], '超过 40 字不收')

  const c = parseCnMemeDetail({ title: 'EV63', content_html: EV })
  assert.equal(c.summary, 'EV63 是磁轴键盘，谐音「1v63」。\n主播常用。')
  assert.equal(c.origin, '')
  assert.equal(c.usage, '看到残局刷 "1v63" 就是在玩键盘梗。')

  const d = parseCnMemeDetail({ title: 'x', summary: '来源 只有列表摘要…', content_html: '' })
  assert.equal(d.summary, '只有列表摘要')
  assert.equal(d.usage, '')
  assert.ok(parseCnMemeDetail({ title: 'y', content_html: '<h2>用法</h2><p>' + '长'.repeat(900) + '</p>' }).usage.length <= 600)
})

function cnCfg(extra = {}) {
  return resolveConfig({ ...OFFLINE, cnmemeEnabled: true, cnmemeDailyCap: 50, cnmemeDetailDailyCap: 100, userAgent: 'meme-vault-test/1.0', ...extra })
}
const src = (slug) => [{ name: 'cnmeme.wiki', type: 'cnmeme', url: 'https://cnmeme.wiki/entry/' + encodeURIComponent(slug), license: 'x' }]
const base = { aliases: [], keywords: [], tags: [], updated: '2026-12-01', first_seen: '2026-12-01', heat: 1 }

test('存量回填：升级后把缺用法的 cnmeme 条目排队，逐条取详情补全；human/locked 不排队；封禁就停、重启续传', async () => {
  const env = setup()
  try {
    const b = env.brain
    b.ingest({ ...base, title: '老六', summary: '来源 “老六”最初来自…', sources: src('老六') }, { mode: 'import' })
    b.ingest({ ...base, title: '大斧', slug: 'axe-slug', summary: '截断…', sources: src('axe-slug') }, { mode: 'import' })
    b.ingest({ ...base, title: '已有用法', summary: '完整释义', usage: '聊天时用', sources: src('已有用法') }, { mode: 'import' })
    b.ingest({ ...base, title: '锁定的', summary: '截断…', locked: true, sources: src('锁定的') }, { mode: 'import' })
    b.ingest({ ...base, title: '词库的', summary: '截断…', sources: [{ name: 'd', type: 'platform:memeDict', url: 'u', license: 'x' }] }, { mode: 'import' })
    const clk = makeClock('2026-12-28T00:00:00Z')
    let blockNext = false
    const f = fakeFetch((u) => {
      const p = decodeURIComponent(new URL(u).pathname)
      if (blockNext) return { status: 429, body: 'Too Many Requests' }
      if (p.endsWith('/老六')) return { body: { item: { slug: '老六', title: '老六', updated_at: '2026-12-20T00:00:00Z', content_html: LAOLIU } } }
      if (p.endsWith('/axe-slug')) return { body: { item: { slug: 'axe-slug', title: '大斧', updated_at: '2026-12-20T00:00:00Z', content_html: AXE } } }
      return { status: 404, body: { detail: '词条不存在' } }
    })
    const stateDir = path.join(env.dataDir, 'state')
    const col = new Collector({ brain: b, cfg: cnCfg(), stateDir, fetchImpl: f, sleep: clk.sleep, now: clk.now })
    assert.deepEqual(col.cn.detailQueue.map((q) => q.slug).sort(), ['axe-slug', '老六'], '只排缺用法/被截断、且没被保护的 cnmeme 条目')
    assert.equal(col.cn.backfillDone, false, '升级后补一次全量列表')

    // 第一次请求就被拦：停下、队列不动、列表源一起冷却
    blockNext = true
    const r0 = await col.runCnMemeDetails({ now: clk.now() })
    assert.equal(r0.detailBlocked, true)
    assert.equal(col.cn.detailQueue.length, 2)
    assert.equal(col.sources.cnmeme.blocked, true)
    assert.equal((await col.tick(clk.now())).cnmemeDetail, undefined, '冷却期 tick 不再取详情')

    // 冷却后重启：从持久队列接着跑，不重新排队
    blockNext = false
    clk.advance(25 * 3_600_000)
    const col2 = new Collector({ brain: b, cfg: cnCfg(), stateDir, fetchImpl: f, sleep: clk.sleep, now: clk.now })
    assert.equal(col2.cn.detailQueue.length, 2)
    const r1 = await col2.runCnMemeDetails({ now: clk.now() })
    assert.equal(r1.detailRequests, 2)
    assert.equal(col2.cn.detailQueue.length, 0)
    const lao = b.vault.locate('老六')
    assert.match(lao.usage, /^“老六”一般用来：\n- 形容/)
    assert.equal(lao.summary.includes('…'), false, '截断预览被全文替换')
    assert.deepEqual(lao.examples, ['你个老六'])
    assert.equal(b.vault.locate('大斧').usage, '放狠话、立 flag 时用。')
    assert.equal(b.vault.locate('锁定的').summary, '截断…')
    const st = JSON.parse(fs.readFileSync(path.join(stateDir, 'cnmeme.json'), 'utf8'))
    assert.equal(st.detailSeeded, true)
    assert.equal(st.detailAt['老六'], '2026-12-20T00:00:00Z')

    // 列表再出现同版本的条目：不再取详情
    const s = { processed: 0, duplicates: 0, protected: 0 }
    col2._cnTake({ slug: '老六', title: '老六', updated_at: '2026-12-20T00:00:00Z' }, clk.now(), '', s)
    col2._cnTake({ slug: '锁定的', title: '锁定的', updated_at: '2026-12-20T00:00:00Z' }, clk.now(), '', s)
    assert.equal(col2.cn.detailQueue.length, 0)
    assert.equal(s.duplicates, 1); assert.equal(s.protected, 1)
  } finally { env.cleanup() }
})

test('找一下这个梗：本地没有时按标题查 cnmeme 详情并入库（带用法）；萌娘结果只给模型不入库', async () => {
  const env = setup({ raw: { cnmemeEnabled: true, moegirlEnabled: true } })
  try {
    const clk = makeClock('2026-12-28T00:00:00Z')
    const f = fakeFetch((u) => {
      const url = new URL(u)
      if (url.hostname === 'cnmeme.wiki') {
        if (decodeURIComponent(url.pathname).endsWith('/老六')) return { body: { item: { slug: '老六', title: '老六', updated_at: '2026-12-20T00:00:00Z', content_html: LAOLIU } } }
        return { status: 404, body: { detail: '词条不存在' } }
      }
      return { body: { query: { search: [{ title: '查无此梗', snippet: '萌娘的解释' }] } } }
    })
    const col = new Collector({ brain: env.brain, cfg: env.brain.cfg, stateDir: path.join(env.dataDir, 'state'), fetchImpl: f, sleep: clk.sleep, now: clk.now })
    env.brain.collector = col
    const r = await env.brain.lookupMeme('老六')
    assert.match(r.message, /一般用来/)
    const rec = env.brain.vault.locate('老六')
    assert.equal(rec.sources[0].type, 'cnmeme')
    assert.match(rec.usage, /偷袭/)
    // 已在本地：不再联网查 cnmeme
    const n = f.calls.length
    await env.brain.lookupMeme('老六')
    assert.equal(f.calls.filter((c) => c.url.includes('cnmeme')).length, f.calls.slice(0, n).filter((c) => c.url.includes('cnmeme')).length)
    // cnmeme 没有：不入库
    const size = env.brain.vault.records.size
    await env.brain.lookupMeme('查无此梗')
    assert.equal(env.brain.vault.records.size, size)
    assert.equal(env.brain.vault.locate('查无此梗'), null)
  } finally { env.cleanup() }
})

test('词库条目一次性拆用法：只碰纯词库条目、只跑一次，human/locked 不动，「约某年流行」挪到出处', () => {
  const env = setup()
  try {
    const dict = [{ name: 'd', type: 'platform:memeDict', url: 'u', license: 'x' }]
    const b = env.brain
    b.ingest({ ...base, title: '睡脸', summary: '侧躺着的睡脸，深夜聊天发它，等于宣布我要睡了。', usage: '约 2020 年流行', sources: dict }, { mode: 'import' })
    b.ingest({ ...base, title: '锁着', summary: '含义句。聊天时用来接话。', usage: '约 2020 年流行', locked: true, sources: dict }, { mode: 'import' })
    b.ingest({ ...base, title: '纯含义', summary: '就是一个意思。', usage: '约 2019 年流行', origin: '微博', sources: dict }, { mode: 'import' })
    fs.rmSync(path.join(env.dataDir, 'state', 'migrations.json'), { force: true }) // 模拟从 1.5.0 升级
    const b2 = reopen(env)
    const s = b2.vault.locate('睡脸')
    assert.equal(s.summary, '侧躺着的睡脸。')
    assert.match(s.usage, /深夜聊天发它/)
    assert.equal(s.origin, '约 2020 年流行')
    assert.equal(b2.vault.locate('锁着').usage, '约 2020 年流行')
    const p = b2.vault.locate('纯含义')
    assert.equal(p.usage, ''); assert.equal(p.origin, '微博（约 2019 年）')
    const mig = JSON.parse(fs.readFileSync(path.join(env.dataDir, 'state', 'migrations.json'), 'utf8'))
    assert.equal(mig.dictUsage160Count, 2)
    // 已迁移：主人再把用法写回「约某年流行」也不会被二次迁移
    b2.ingest({ ...base, title: '新词库词', summary: '含义。群里常用来起哄。', usage: '约 2021 年流行', sources: dict }, { mode: 'import' })
    const b3 = reopen(env)
    assert.equal(b3.vault.locate('新词库词').usage, '约 2021 年流行')
  } finally { env.cleanup() }
})

test('AI 补用法让位给 cnmeme：还没取详情的 cnmeme 梗先不送 AI；详情取过（含 404）才轮到它', async () => {
  const env = setup({ raw: { cnmemeEnabled: true, llmEnabled: true, llmDailyTokenCap: 1000000 } })
  try {
    const cn = (t) => [{ name: 'cnmeme.wiki', type: 'cnmeme', url: 'https://cnmeme.wiki/entry/' + encodeURIComponent(t), license: 'x' }]
    const dict = [{ name: 'd', type: 'platform:memeDict', url: 'u', license: 'x' }]
    const b = env.brain
    b.ingest({ title: '等详情', summary: '释义', sources: cn('等详情') }, { mode: 'import' })
    b.ingest({ title: '没详情页', summary: '释义', sources: cn('没详情页') }, { mode: 'import' })
    b.ingest({ title: '词库梗', summary: '释义', sources: dict }, { mode: 'import' })
    const clk = makeClock('2026-12-28T00:00:00Z')
    const f = fakeFetch(() => ({ status: 404, body: { detail: '词条不存在' } }))
    const col = new Collector({ brain: b, cfg: b.cfg, stateDir: path.join(env.dataDir, 'state'), fetchImpl: f, sleep: clk.sleep, now: clk.now })
    b.collector = col
    col.cn.detailQueue = [{ slug: '没详情页', title: '没详情页' }]
    const seen = []
    const llm = { generate: async ({ text }) => {
      const titles = [...String(text).matchAll(/\d+\. (.+?)：/g)].map((m) => m[1]); seen.push(...titles)
      return JSON.stringify({ items: titles.map((t, i) => ({ n: i + 1, usage: t + '的用法', examples: [] })) })
    } }
    await b.runUsageFill({ llm })
    assert.deepEqual(seen, ['词库梗'], 'cnmeme 的两条都还没取详情，先不送 AI')
    assert.ok(b.usageState.queue.length >= 2, '跳过的留在队里')
    await col.runCnMemeDetails({ now: clk.now() })
    assert.equal(col.cn.detailAt['没详情页'], '', '404 也记成看过')
    seen.length = 0
    await b.runUsageFill({ llm })
    assert.deepEqual(seen, ['没详情页'], '详情页没有的，才交给 AI 补')
    assert.equal(b.vault.locate('没详情页').usage, '没详情页的用法')
    assert.equal(b.vault.locate('等详情').usage || '', '')
  } finally { env.cleanup() }
})
