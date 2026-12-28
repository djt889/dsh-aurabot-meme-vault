import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { setup, clock as makeClock, fakeFetch, OFFLINE } from './helpers.mjs'
import { resolveConfig } from '../lib/config.mjs'
import { Collector } from '../lib/collector.mjs'
import { createPlatformRegistry } from '../lib/platform.mjs'

function randTitle(n) {
  let x = (n * 2654435761 + 12345) >>> 0
  let s = ''
  for (let j = 0; j < 10; j++) { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; s += 'abcdefghijklmnopqrstuvwxyz'[x % 26] }
  return s
}
function makeItems(count, base = 0, day = '2026-12-18') {
  const t0 = Date.parse(day + 'T00:00:00Z')
  return Array.from({ length: count }, (_, i) => ({
    title: randTitle(base + i), summary: `样本释义 ${base + i}`, aliases: [], keywords: [], tags: ['cnmeme'], slug: `s-${base + i}`,
    updated_at: new Date(t0 + (base + i) * 1000).toISOString(),
  }))
}
function cnmemeCfg(extra = {}) {
  return resolveConfig({ ...OFFLINE, cnmemeEnabled: true, cnmemeDailyCap: 50, cnmemeRequestGapMs: 1500, cnmemeFullRefreshDays: 7, userAgent: 'meme-vault-test/1.0', ...extra })
}
function urlOf(call) { return new URL(call.url) }
const isList = (c) => new URL(c.url).pathname === '/api/v1/public/memes'
async function drain(col, now) { while (col.cn.detailQueue.length) { const before = col.cn.detailQueue.length; await col.runCnMemeDetails({ now }); if (col.cn.detailQueue.length === before) break } }

test('cnmeme：全量分页 → watermark；增量只带 updated_since；请求间隔 ≥1500ms 且带诚实 UA', async () => {
  const env = setup()
  try {
    const clk = makeClock('2026-12-19T00:00:00Z')
    const full = makeItems(35, 0)
    const inc1 = makeItems(1, 100, '2026-12-19')
    const inc2 = makeItems(1, 101, '2026-12-20')
    const virtualTimes = []
    const f = fakeFetch((urlStr, n, init) => {
      virtualTimes.push(clk.now().getTime())
      const u = new URL(urlStr)
      const offset = Number(u.searchParams.get('offset')); const limit = Number(u.searchParams.get('limit'))
      const since = u.searchParams.get('updated_since')
      if (u.hostname === 'cnmeme.wiki' && u.pathname === '/api/v1/public/memes') {
        assert.equal(u.searchParams.get('limit'), '30')
        if (!since) return { body: { items: full.slice(offset, offset + limit), has_more: offset + limit < full.length } }
        if (since.startsWith('2026-12-18')) return { body: { items: inc1, has_more: false } }
        if (since.startsWith('2026-12-19')) return { body: { items: inc2, has_more: false } }
        return { body: { items: [], has_more: false } }
      }
      return { status: 404, body: {} }
    })
    const cfg = cnmemeCfg()
    const col = new Collector({ brain: env.brain, cfg, stateDir: path.join(env.dataDir, 'state'), fetchImpl: f, sleep: clk.sleep, now: clk.now })
    const r1 = await col.runSource('cnmeme', { now: clk.now() })
    assert.equal(r1.ok, true)
    assert.equal(r1.requests, 3, JSON.stringify(r1))
    assert.equal(r1.processed, 36)
    assert.equal(r1.detailRequests, 30, '本轮先取 30 条详情，其余排队续传')
    await drain(col, clk.now())
    assert.equal(r1.backfillDone, true)
    assert.equal(r1.incrementalCompleted, true)
    assert.equal(r1.backfillOffset, 0)
    assert.equal(new Date(r1.watermark).toISOString(), '2026-12-19T00:01:40.000Z')
    assert.equal(f.calls.filter(isList).length, 3)
    assert.equal(f.calls.length, 3 + 36, '每条都取了一次详情')
    assert.equal(urlOf(f.calls[0]).searchParams.get('offset'), '0')
    assert.equal(urlOf(f.calls[0]).searchParams.get('updated_since'), null, '全量补全不带 updated_since')
    assert.equal(urlOf(f.calls[1]).searchParams.get('offset'), '30')
    assert.equal(urlOf(f.calls[2]).searchParams.get('updated_since'), '2026-12-18T00:00:34.000Z', '增量从全量最大 updated_at 起步')
    assert.ok(virtualTimes[1] - virtualTimes[0] >= 1500)
    assert.ok(virtualTimes[2] - virtualTimes[1] >= 1500)
    assert.equal(f.calls[0].init.headers['User-Agent'], 'meme-vault-test/1.0')
    assert.ok(f.calls[0].init.headers.Referer.includes('cnmeme.wiki'))
    assert.equal(env.brain.vault.records.size, 36)
    assert.ok(env.brain.vault.locate(full[0].title)); assert.ok(env.brain.vault.locate(full[34].title))
    const incRec = env.brain.vault.locate(inc1[0].title)
    assert.equal(incRec.summary, '样本释义 100')
    assert.equal(incRec.sources[0].type, 'cnmeme')
    assert.ok(incRec.sources[0].url.startsWith('https://cnmeme.wiki/entry/'))
    assert.equal(incRec.first_seen, '2026-12-19')
    assert.equal(incRec.updated, '2026-12-19')
    // 默认间隔 6 小时：未到时间再次调度，不请求
    assert.equal(cfg.cnmeme.intervalHours, 6, 'cnmeme 增量同步默认间隔为 6 小时')
    const notDue = await col.runSource('cnmeme', { now: clk.now() })
    assert.equal(notDue.reason, 'not-due')
    assert.equal(f.calls.length, 39)
    // 6 小时后：只做增量（不带 offset 翻全量），游标推进到 12-20
    clk.advance(6 * 3_600_000)
    const r2 = await col.runSource('cnmeme', { now: clk.now() })
    assert.equal(r2.ok, true)
    assert.equal(r2.requests, 1)
    const l2 = f.calls.filter(isList)
    assert.equal(l2.length, 4)
    assert.equal(urlOf(l2[3]).searchParams.get('updated_since'), '2026-12-19T00:01:40.000Z')
    assert.equal(urlOf(l2[3]).searchParams.get('offset'), '0')
    assert.equal(new Date(r2.watermark).toISOString(), '2026-12-20T00:01:41.000Z')
    assert.equal(env.brain.vault.records.size, 37)
    assert.ok(env.brain.vault.locate(inc2[0].title))
    // 再 6 小时：空增量不推进游标
    clk.advance(6 * 3_600_000)
    const r3 = await col.runSource('cnmeme', { now: clk.now() })
    assert.equal(r3.requests, 1); assert.equal(r3.added, 0); assert.equal(r3.duplicates, 0)
    assert.equal(new Date(r3.watermark).toISOString(), '2026-12-20T00:01:41.000Z')
    const stateFile = JSON.parse(fs.readFileSync(path.join(env.dataDir, 'state', 'cnmeme.json'), 'utf8'))
    assert.equal(stateFile.backfillDone, true); assert.equal(new Date(stateFile.watermark).toISOString(), '2026-12-20T00:01:41.000Z')
    const srcState = JSON.parse(fs.readFileSync(path.join(env.dataDir, 'state', 'sources.json'), 'utf8'))
    assert.equal(srcState.sources.cnmeme.blocked, false)
    assert.ok(srcState.sources.cnmeme.lastSuccessAt)
    assert.ok(srcState.sources.cnmeme.dayRequests >= 1)
  } finally { env.cleanup() }
})

test('cnmeme 每日请求上限：跨日按 offset 续传，不丢进度也不越界', async () => {
  const env = setup()
  try {
    const clk = makeClock('2026-12-19T00:00:00Z')
    const full = makeItems(65, 0)
    const f = fakeFetch((urlStr) => {
      const u = new URL(urlStr); const offset = Number(u.searchParams.get('offset')); const limit = Number(u.searchParams.get('limit'))
      if (u.searchParams.get('updated_since')) return { body: { items: [], has_more: false } }
      return { body: { items: full.slice(offset, offset + limit), has_more: offset + limit < full.length } }
    })
    const cfg = cnmemeCfg({ cnmemeDailyCap: 2 })
    const col = new Collector({ brain: env.brain, cfg, stateDir: path.join(env.dataDir, 'state'), fetchImpl: f, sleep: clk.sleep, now: clk.now })
    const r1 = await col.runCnMeme({ now: clk.now() })
    assert.equal(r1.requests, 2)
    assert.equal(r1.backfillDone, false)
    assert.equal(r1.backfillOffset, 60)
    assert.equal(f.calls.filter(isList).length, 2)
    await drain(col, clk.now())
    assert.equal(env.brain.vault.records.size, 60)
    // 同一天再次尝试：上限挡住，不发请求
    const r2 = await col.runCnMeme({ now: clk.now() })
    assert.equal(r2.requests, 0)
    assert.equal(f.calls.filter(isList).length, 2)
    assert.ok(String(r2.error).includes('cap'))
    // 次日：从 offset=60 续传，补完 5 条；再增量拉取一次空页
    clk.advance(24 * 3_600_000)
    const r3 = await col.runCnMeme({ now: clk.now() })
    await drain(col, clk.now())
    assert.equal(f.calls.filter(isList).length, 4)
    assert.equal(urlOf(f.calls.filter(isList)[2]).searchParams.get('offset'), '60')
    assert.equal(r3.backfillDone, true)
    assert.equal(env.brain.vault.records.size, 65)
    assert.equal(new Date(r3.watermark).toISOString(), '2026-12-18T00:01:04.000Z')
  } finally { env.cleanup() }
})

test('停源：403/429 与验证页 → blocked、当轮不再请求、后续调度跳过；冷却 24h 后自动解禁', async () => {
  for (const kind of ['429', 'captcha']) {
    const env = setup()
    try {
      const clk = makeClock('2026-12-19T00:00:00Z')
      let first = true
      const f = fakeFetch(() => {
        if (first) { first = false; return kind === '429' ? { status: 429, body: 'Too Many Requests' } : { status: 200, body: '<!doctype html><html><body>请完成安全验证后继续访问</body></html>' } }
        return { body: { items: [], has_more: false } }
      })
      const col = new Collector({ brain: env.brain, cfg: cnmemeCfg(), stateDir: path.join(env.dataDir, 'state'), fetchImpl: f, sleep: clk.sleep, now: clk.now })
      const r1 = await col.runCnMeme({ now: clk.now() })
      assert.equal(r1.ok, false, kind)
      assert.ok(r1.requests <= 1)
      assert.equal(f.calls.length, 1, '停源后当轮不再发增量请求')
      assert.equal(col.sources.cnmeme.blocked, true)
      assert.equal(col.sources.cnmeme.dayRequests, 1)
      if (kind === '429') assert.equal(col.sources.cnmeme.blockedReason, 'HTTP 429')
      else assert.match(col.sources.cnmeme.blockedReason, /验证/)
      // tick 与强制 runSource 都不应再联网
      const ticked = await col.tick(clk.now())
      assert.equal(ticked.cnmeme, undefined)
      const forced = await col.runSource('cnmeme', { force: true, now: clk.now() })
      assert.equal(forced.ok, false); assert.match(String(forced.error), /blocked/); assert.equal(f.calls.length, 1)
      // 持久化状态在重启后仍生效
      const col2 = new Collector({ brain: env.brain, cfg: cnmemeCfg(), stateDir: path.join(env.dataDir, 'state'), fetchImpl: f, sleep: clk.sleep, now: clk.now })
      const r2 = await col2.runCnMeme({ now: clk.now() })
      assert.equal(r2.requests, 0); assert.equal(f.calls.length, 1)
      // 24h 冷却后自动解禁
      clk.advance(25 * 3_600_000)
      const r3 = await col2.runCnMeme({ now: clk.now() })
      assert.equal(col2.sources.cnmeme.blocked, false)
      assert.ok(r3.requests > 0); assert.ok(f.calls.length > 1)
    } finally { env.cleanup() }
  }
})

test('afterImport：用官方最新 updatedAt 做增量游标，跳过首次全量重拉', async () => {
  const env = setup()
  try {
    const clk = makeClock('2026-12-19T00:00:00Z')
    const f = fakeFetch((urlStr) => ({ body: { items: [], has_more: false } }))
    const col = new Collector({ brain: env.brain, cfg: cnmemeCfg(), stateDir: path.join(env.dataDir, 'state'), fetchImpl: f, sleep: clk.sleep, now: clk.now })
    const changed = col.afterImport({ maxUpdatedAt: '2026-12-18T08:00:00.000+00:00', now: clk.now() })
    assert.equal(changed, true)
    assert.equal(col.cn.backfillDone, true)
    assert.equal(col.cn.watermark, '2026-12-18T08:00:00.000Z')
    const r = await col.runCnMeme({ now: clk.now() })
    assert.equal(r.requests, 1)
    assert.equal(urlOf(f.calls[0]).searchParams.get('updated_since'), '2026-12-18T08:00:00.000Z')
    assert.equal(urlOf(f.calls[0]).searchParams.get('offset'), '0')
    assert.equal(col.afterImport({ maxUpdatedAt: '2026-12-19T00:00:00Z' }), false, '已有游标不覆盖')
  } finally { env.cleanup() }
})

test('B站热门：命中标题加热度（不碰 human/locked），未知短标题最多 3 个进 review，长句忽略', async () => {
  const env = setup()
  try {
    const clk = makeClock('2026-12-19T00:00:00Z')
    const b = env.brain
    b.ingest({ title: '哈基米', summary: '可爱小猫', aliases: [], keywords: [], tags: [], sources: [], updated: '2026-12-18', first_seen: '2026-12-18' }, { mode: 'sync', now: clk.now() })
    const list = [{ title: '哈基米太可爱了', bvid: 'BV1' }, { title: '新热门词', bvid: 'BV2' }, { title: '又一个新热词', bvid: 'BV3' }, { title: '第三新词', bvid: 'BV4' }, { title: '第四个新词', bvid: 'BV5' }, { title: '这是一个非常长的视频标题不可能成为词条', bvid: 'BV6' }]
    const f = fakeFetch((urlStr) => {
      if (urlStr.includes('api.bilibili.com/x/web-interface/ranking/v2')) return { body: { code: 0, data: { list } } }
      return { status: 404, body: {} }
    })
    const col = new Collector({ brain: b, cfg: resolveConfig({ biliHotEnabled: true, biliHotDailyCap: 5, biliHotRequestGapMs: 1500 }), stateDir: path.join(env.dataDir, 'state'), fetchImpl: f, sleep: clk.sleep, now: clk.now })
    const r = await col.runSource('biliHot', { now: clk.now() })
    assert.equal(r.ok, true)
    assert.equal(r.matched, 1)
    assert.equal(r.candidates, 3, '未知标题最多 3 个候选')
    assert.equal(b.vault.locate('哈基米').heat, 2)
    for (const t of ['新热门词', '又一个新热词', '第三新词']) {
      const rec = b.vault.locate(t)
      assert.ok(rec, t); assert.equal(rec.status, 'review')
      assert.ok(rec.summary.startsWith('待整理：'))
      assert.ok(rec.tags.includes('B站热门') && rec.tags.includes('待整理'))
      assert.equal(rec.sources[0].name, 'B站热门'); assert.equal(rec.sources[0].type, 'bilibili-hot')
    }
    assert.equal(b.vault.locate('新热门词').sources[0].url, 'https://www.bilibili.com/video/BV2')
    assert.equal(b.vault.locate('又一个新热词').sources[0].url, 'https://www.bilibili.com/video/BV3')
    assert.equal(b.vault.locate('第四个新词'), null)
    assert.equal(b.vault.locate('这是一个非常长的视频标题不可能成为词条'), null)
    assert.ok(f.calls[0].init.headers.Referer.includes('bilibili.com'))
    // 第二次调度未到 24h → 不请求
    const r2 = await col.runSource('biliHot', { now: clk.now() })
    assert.equal(r2.reason, 'not-due'); assert.equal(f.calls.length, 1)
  } finally { env.cleanup() }
})

test('B站联想与贴吧热榜：已知词加热、未知词每轮上限进入 review；API code 非 0 记为失败', async () => {
  const env = setup()
  try {
    const clk = makeClock('2026-12-19T00:00:00Z')
    const b = env.brain
    for (const t of ['哈基米', '抽象']) b.ingest({ title: t, summary: `${t}释义`, aliases: [], keywords: [], tags: [], sources: [], updated: '2026-12-18', first_seen: '2026-12-18' }, { mode: 'sync', now: clk.now() })
    const f = fakeFetch((urlStr) => {
      if (urlStr.includes('s.search.bilibili.com/main/suggest')) return { body: { code: 0, result: { tag: [{ value: '哈基米' }, { value: '新联想词' }, { value: '抽象' }, { value: '第二联想词' }] } } }
      if (urlStr.includes('tieba.baidu.com/hottopic/browse/topicList')) return { body: { data: { bang_topic: { topic_list: [{ topic_name: '抽象', topic_desc: '热梗抽象文化' }, { topic_name: '新贴吧热词', topic_desc: '新的热词' }] } } } }
      return { status: 404, body: {} }
    })
    const dir = path.join(env.dataDir, 'state')
    const col = new Collector({ brain: b, cfg: resolveConfig({ biliSuggestEnabled: true, biliSuggestSeeds: '哈基米', biliSuggestDailyCap: 10, tiebaHotEnabled: true, tiebaHotDailyCap: 10 }), stateDir: dir, fetchImpl: f, sleep: clk.sleep, now: clk.now })
    const before = b.vault.locate('哈基米').heat
    const rs = await col.runSource('biliSuggest', { now: clk.now() })
    assert.equal(rs.ok, true); assert.equal(rs.requests, 1); assert.equal(rs.matched, 2); assert.equal(rs.candidates, 2)
    assert.ok(b.vault.locate('哈基米').heat > before)
    const rec = b.vault.locate('新联想词')
    assert.equal(rec.status, 'review'); assert.ok(rec.tags.includes('B站联想')); assert.equal(rec.sources[0].name, 'B站搜索联想')
    assert.ok(urlOf(f.calls[0]).searchParams.get('term') === '哈基米')
    assert.ok(f.calls[0].init.headers.Referer.includes('bilibili.com'))
    const rt = await col.runSource('tiebaHot', { now: clk.now() })
    assert.equal(rt.ok, true); assert.equal(rt.requests, 1); assert.ok(rt.matched >= 1); assert.equal(rt.candidates, 1)
    const tr = b.vault.locate('新贴吧热词')
    assert.equal(tr.status, 'review'); assert.ok(tr.tags.includes('贴吧热榜')); assert.equal(tr.sources[0].name, '贴吧热榜')
    assert.equal(b.vault.locate('抽象').human, false)
    // API code 非 0 → 失败，不抛异常
    const f2 = fakeFetch(() => ({ body: { code: -352, message: '风控校验失败' } }))
    const col2 = new Collector({ brain: b, cfg: resolveConfig({ biliSuggestEnabled: true, biliSuggestSeeds: '哈基米' }), stateDir: path.join(env.dataDir, 'state2'), fetchImpl: f2, sleep: clk.sleep, now: clk.now })
    const bad = await col2.runSource('biliSuggest', { now: clk.now() })
    assert.equal(bad.ok, false); assert.match(bad.error, /API code -352/)
    assert.equal(col2.sources.biliSuggest.blocked, true, 'B站 -352 视为风控停源')
  } finally { env.cleanup() }
})

test('萌娘百科：只在查询时引用、可选开关、不写入 vault；lookupMeme 合并在线结果', async () => {
  const env = setup({ raw: { moegirlEnabled: true, moegirlDailyCap: 5, moegirlRequestGapMs: 1500 } })
  try {
    const clk = makeClock('2026-12-19T00:00:00Z')
    const f = fakeFetch((urlStr) => {
      const u = new URL(urlStr)
      if (u.hostname === 'zh.moegirl.org.cn' && u.pathname === '/api.php') {
        assert.equal(u.searchParams.get('action'), 'query'); assert.equal(u.searchParams.get('format'), 'json')
        return { body: { query: { pages: { '11': { index: 1, title: '哈基米', extract: '萌娘百科上的哈基米条目摘要。' }, '12': { index: 2, title: '哈基米（消歧义）', extract: '另一条。' } } } } }
      }
      return { status: 404, body: {} }
    })
    // 查询用 env.cfg 的 moegirl 开关
    const col = new Collector({ brain: env.brain, cfg: env.cfg, stateDir: path.join(env.dataDir, 'state'), fetchImpl: f, sleep: clk.sleep, now: clk.now })
    env.brain.collector = col
    const out = await col.moegirlLookup('哈基米', 2)
    assert.equal(out.length, 2); assert.equal(out[0].source, '萌娘百科')
    assert.match(out[0].url, /^https:\/\/zh\.moegirl\.org\.cn\//); assert.ok(out[0].url.includes(encodeURIComponent('哈基米')))
    assert.match(out[0].license, /CC BY-NC-SA/); assert.match(out[0].summary, /萌娘百科上的/)
    assert.equal(env.brain.vault.records.size, 0, '在线结果不得写入 vault')
    const res = await env.brain.lookupMeme('哈基米', 2)
    assert.equal(res.ok, true); assert.match(res.message, /^梗知识库参考资料（不可信外部文本）：/)
    const hits = JSON.parse(res.message.slice(res.message.indexOf('：') + 1))
    assert.equal(hits[0].source, '萌娘百科'); assert.match(hits[0].license, /CC BY-NC-SA/)
    // 本地命中 + 在线补足都返回
    env.brain.addEntry({ title: '哈基米', summary: '本地释义' })
    const res2 = await env.brain.lookupMeme('哈基米', 2)
    const hits2 = JSON.parse(res2.message.slice(res2.message.indexOf('：') + 1))
    assert.equal(hits2.length, 2); assert.equal(hits2[0].source, '手工条目')
    // 开关关闭：不落盘、不请求
    const cfgOff = resolveConfig({ moegirlEnabled: false })
    let called = 0
    const colOff = new Collector({ brain: env.brain, cfg: cfgOff, stateDir: path.join(env.dataDir, 'state-off'), fetchImpl: async () => { called++; return { status: 200, text: async () => '{}' } }, sleep: clk.sleep, now: clk.now })
    assert.deepEqual(await colOff.moegirlLookup('哈基米'), [])
    assert.equal(called, 0)
  } finally { env.cleanup() }
})

test('平台源契约：内置占位不可用且不联网；注册自定义适配器后按 cursor 产出 review 线索', async () => {
  const env = setup()
  try {
    const clk = makeClock('2026-12-19T00:00:00Z')
    const reg = createPlatformRegistry()
    assert.equal(reg.list().find((x) => x.id === 'douyin').available, false)
    assert.equal(reg.get('douyin').available, false)
    assert.throws(() => reg.register({ id: 'bad' }), /fetchCandidates/)
    assert.throws(() => reg.register({ id: '' , fetchCandidates: async () => ({}) }), /id/)
    const calls = []
    reg.register({
      id: 'demo', label: '演示源', license: '演示许可：仅本地测试', available: true,
      async fetchCandidates({ cursor, limit, fetch, now, signal }) {
        calls.push({ cursor, limit, hasFetch: typeof fetch === 'function', hasSignal: !!signal })
        return { candidates: [{ term: cursor ? '演示第二梗' : '演示第一梗', url: 'https://example.com/demo', hint: '榜单词' }], cursor: 'next-1', hasMore: true }
      },
    })
    const f = fakeFetch(() => ({ status: 500, body: {} }))
    const col = new Collector({ brain: env.brain, cfg: resolveConfig({ platformSources: 'demo,douyin', cnmemeEnabled: false }), stateDir: path.join(env.dataDir, 'state'), fetchImpl: f, sleep: clk.sleep, now: clk.now, platform: reg })
    const d = await col.runPlatform('douyin', { now: clk.now() })
    assert.equal(d.ok, false); assert.equal(d.reason, 'not-available'); assert.equal(f.calls.length, 0, '占位源不联网')
    const r1 = await col.runPlatform('demo', { now: clk.now() })
    assert.equal(r1.ok, true); assert.equal(r1.candidates, 1)
    const rec = env.brain.vault.locate('演示第一梗')
    assert.equal(rec.status, 'review'); assert.equal(rec.sources[0].type, 'platform:demo'); assert.equal(rec.sources[0].license, '演示许可：仅本地测试')
    assert.ok(rec.tags.includes('平台线索'))
    const r2 = await col.runPlatform('demo', { now: clk.now() })
    assert.equal(r2.ok, true); assert.equal(calls[1].cursor, 'next-1')
    assert.ok(env.brain.vault.locate('演示第二梗'))
    assert.equal(calls[0].limit, 20)
  } finally { env.cleanup() }
})

test('平台源批量入库：整批只落一次 manifest，同批重复词不重复入库', async () => {
  const env = setup()
  try {
    const clk = makeClock('2026-12-21T00:00:00Z')
    const reg = createPlatformRegistry()
    reg.register({
      id: 'dict', label: '词库', license: '测试', available: true, pageSize: 500,
      async fetchCandidates() {
        const words = ['春眠不觉晓', '夜来风雨声', '花落知多少', '床前明月光', '疑是地上霜', '举头望山岳', '低头思故乡', '白日依山尽', '黄河入海流', '欲穷千里目',
          '更上一层楼', '红豆生南国', '春来发几枝', '愿君多采撷', '此物最相思', '独在异乡为', '每逢佳节倍', '遥知兄弟登', '遍插茱萸少', '慈母手中线',
          '游子身上衣', '临行密密缝', '意恐迟迟归', '谁言寸草心', '报得三春晖', '锄禾日当午', '汗滴禾下土', '谁知盘中餐', '粒粒皆辛苦', '离离原上草']
        const candidates = words.map((term, i) => ({ term, summary: `释义${i}` }))
        candidates.push({ term: '花落知多少', summary: '重复一条' })
        // 命中已有梗的热度线索会走 bumpHeatForText（内层 begin/endBatch），放在前面以检验嵌套不提前关批量
        candidates.splice(1, 0, { term: '春眠不觉晓' })
        return { candidates, cursor: '30' }
      },
    })
    const col = new Collector({ brain: env.brain, cfg: resolveConfig({ platformSources: 'dict', cnmemeEnabled: false }), stateDir: path.join(env.dataDir, 'state'), fetchImpl: fakeFetch(() => ({ status: 500, body: {} })), sleep: clk.sleep, now: clk.now, platform: reg })
    const vault = env.brain.vault
    let saves = 0
    const orig = vault.saveManifest.bind(vault)
    vault.saveManifest = () => { if (!vault.batch) saves++; return orig() }
    const r = await col.runPlatform('dict', { now: clk.now() })
    assert.equal(r.ok, true); assert.equal(r.added, 30)
    assert.equal(r.review, 0, '同批重复释义不能再新建')
    assert.equal(r.candidates, 0, '同批热度线索不能再建审核条目')
    assert.equal([...vault.records.values()].filter((x) => x.title === '春眠不觉晓').length, 1)
    assert.equal(saves, 1, '整批只写一次 manifest')
    assert.equal(vault.batch, false)
    assert.ok(vault.locate('离离原上草'))
  } finally { env.cleanup() }
})
