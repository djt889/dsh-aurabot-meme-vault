import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { setup, clock as makeClock, fakeFetch, OFFLINE } from './helpers.mjs'
import { DEFAULTS, resolveConfig } from '../lib/config.mjs'
import { Collector, wikitextSummary } from '../lib/collector.mjs'
import { createPlatformRegistry } from '../lib/platform.mjs'
import { createBuiltinAdapters, parseBaiduHot, parseDouyinHot, MEME_DICT_LICENSE, MEME_DICT_URL } from '../lib/adapters.mjs'
import { createPanelServer } from '../lib/panel.mjs'

function mkCollector(env, clk, fetchImpl, raw = {}) {
  const cfg = resolveConfig({ ...OFFLINE, ...raw })
  return new Collector({ brain: env.brain, cfg, stateDir: path.join(env.dataDir, 'state'), fetchImpl, now: clk.now, sleep: clk.sleep, platform: createPlatformRegistry() })
}

const BAIDU_JSON = {
  success: true,
  data: {
    cards: [{
      component: 'tabTextList',
      content: [
        { isTop: true, index: 1, word: '热词甲', url: 'https://m.baidu.com/s?word=a', hotTag: '1' },
        { content: [
          { index: 2, word: '热词乙', url: 'https://m.baidu.com/s?word=b', hotTag: '2' },
          { index: 3, word: '热词甲', url: 'https://m.baidu.com/s?word=dup' },
        ] },
      ],
    }],
  },
}

const WIKT_CONTENT = [
  '==漢語==', '{{zh-forms|gloss=-}}', '', '===發音===', '{{zh-pron|m=hājīmǐ}}', '', '===詞源1===',
  '; “蜂蜜水；可愛的動物”', ': {{bor+|zh|ja|-}} 出自動畫《賽馬娘》。', '', '====名詞====',
  '# [[蜂蜜]][[水]]', '# [[可愛]]的[[動物]]（尤指[[貓]]）', '#: {{zh-x|哈基米真可愛}}', '', '===延伸閱讀===',
  '* [https://example.org 外部链接]', '===詞源2===', '# {{name translit|zh|fa|حکیمی|type=姓氏}}', '',
].join('\n')

test('新默认值：cnmeme 6h，B站热门/联想、贴吧、萌娘、LLM 默认开；平台源与维基词典默认开；无 minSenders', async () => {
  const cfg = resolveConfig({})
  assert.equal(DEFAULTS.cnmemeIntervalHours, 6)
  assert.equal(cfg.cnmeme.intervalHours, 6)
  for (const k of ['biliHot', 'biliSuggest', 'tiebaHot', 'moegirl', 'llm', 'wiktionary', 'group']) assert.equal(cfg[k].enabled, true, k + ' 默认开')
  assert.equal(cfg.llm.dailyTokenCap, 400000)
  assert.equal(cfg.llm.maxTokensPerCall, 1200)
  assert.equal(DEFAULTS.groupMinSenders, undefined)
  assert.equal(cfg.group.minSenders, undefined)
  assert.deepEqual(cfg.platformSources, ['baiduHot', 'douyinHot', 'memeDict'])
  assert.equal(cfg.platform.intervalHours, 6)
  assert.equal(cfg.platform.dailyCap, 20)
  assert.ok(cfg.platform.requestGapMs >= 1500 && cfg.wiktionary.requestGapMs >= 1500)
  assert.equal(cfg.wiktionary.dailyCap, 20)
  assert.equal(cfg.siteScrapers.gengbaike.enabled, true)
  assert.equal(cfg.siteScrapers.geng8.enabled, true)
  assert.equal(cfg.siteScrapers.gengbaike.intervalHours, 12)
  assert.equal(cfg.siteScrapers.geng8.dailyCap, 40)
  assert.equal(cfg.siteScrapers.pythonPath, '')
  assert.equal(cfg.siteScrapers.scraperDir, '')
  assert.equal(resolveConfig({ geng8Enabled: 'false' }).siteScrapers.geng8.enabled, false)
  assert.equal(resolveConfig({ pythonPath: '  X:\\py\\python.exe  ' }).siteScrapers.pythonPath, 'X:\\py\\python.exe')
  // 用户显式清空 platformSources = 全关；显式 0 上限仍生效
  assert.deepEqual(resolveConfig({ platformSources: '' }).platformSources, [])
  assert.equal(resolveConfig({ wiktionaryDailyCap: 0 }).wiktionary.dailyCap, 0)
  // index.mjs 的 Schema 默认值断言在 entry.test.mjs（那里有 aurabot 存根）
  assert.equal(Object.keys(DEFAULTS).length, 71, '配置键：56 + 3（2026-12-22 精简：收新梗档位 / AI 审核档位 / 在线查梗）+ 5（2026-12-23 待审核追赶）+ 3（2026-12-23 接梗优先新梗）+ 1（2026-12-23 AI 收录门槛）+ 1（2026-12-25 已收录复审）+ 1（2026-12-26 每轮顺带热梗）+ 1（2026-12-28 补用法开关；1.6.0 单独额度并进 llmDailyTokenCap）')
})

test('平台注册表：内置百度热搜/抖音热榜/chinese-meme-dict 可用，旧占位仍不可用；默认全开由 tick 逐个调度', () => {
  const reg = createPlatformRegistry()
  const list = reg.list()
  for (const id of ['baiduhot', 'douyinhot', 'memedict']) assert.equal(list.find((a) => a.id === id)?.available, true, id + ' 应可用')
  for (const id of ['douyin', 'xiaohongshu', 'weibo', 'kuaishou']) assert.equal(list.find((a) => a.id === id)?.available, false, id + ' 仍是账号接管占位')
  assert.equal(reg.get('baiduHot').id, 'baiduhot')
  assert.match(reg.get('memeDict').license, /CC BY 4\.0/)
  const builtins = createBuiltinAdapters()
  assert.deepEqual(builtins.map((a) => a.id), ['baiduHot', 'douyinHot', 'memeDict'])
  // 解析函数纯测
  assert.deepEqual(parseBaiduHot(BAIDU_JSON, 20).map((c) => c.term), ['热词甲', '热词乙'])
  assert.equal(parseDouyinHot({ word_list: [{ word: '抖音热梗', hot_value: 1234, label: '热' }, { word: '抖音热梗' }] }, 20).length, 1)
})

test('百度热搜：嵌套卡片解析、未知短词进 review（带来源/许可），命中已有梗只加热度', async () => {
  const env = setup()
  try {
    const clk = makeClock('2026-12-19T00:00:00Z')
    const f = fakeFetch((u) => (u.includes('top.baidu.com/api/board') ? { status: 200, body: BAIDU_JSON } : { status: 404, body: {} }))
    const b = env.brain
    b.ingest({ title: '热词甲', summary: '已有的热词甲释义', aliases: [], keywords: [], tags: [], sources: [{ name: 'cnmeme', type: 'cnmeme', url: '', license: 'x' }], updated: '2026-12-18', first_seen: '2026-12-18', heat: 1, status: 'active' }, { mode: 'import', now: clk.now() })
    const col = mkCollector(env, clk, f, { platformSources: 'baiduHot' })
    const r = await col.runPlatform('baiduHot', { now: clk.now() })
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.equal(r.requests, 1); assert.equal(r.processed, 2); assert.equal(r.matched, 1); assert.equal(r.candidates, 1)
    assert.ok(f.calls[0].url.includes('top.baidu.com/api/board')); assert.match(String(f.calls[0].init.headers.Accept), /application\/json/)
    // 已有的 热词甲 只加热度，不改正文；未知的 热词乙 进 review
    const hit = b.vault.locate('热词甲')
    assert.ok(hit.heat > 1, '已知梗热度应被加热')
    assert.equal(hit.summary, '已有的热词甲释义')
    const rec = b.vault.locate('热词乙')
    assert.ok(rec, '应有 review 候选')
    assert.equal(rec.status, 'review'); assert.equal(rec.title, '热词乙')
    assert.equal(rec.sources[0].type, 'platform:baiduHot'); assert.equal(rec.sources[0].name, '平台源:百度热搜')
    assert.ok(rec.sources[0].license.includes('百度热搜')); assert.ok(rec.tags.includes('平台线索')); assert.ok(rec.tags.includes('待整理'))
  } finally { env.cleanup() }
})

test('抖音热榜：解析 word_list，未知短词进 review；业务状态码异常 → ok:false 不抛错', async () => {
  const env = setup()
  try {
    const clk = makeClock('2026-12-19T00:00:00Z')
    let mode = 'ok'
    const f = fakeFetch((u) => {
      if (!u.includes('iesdouyin.com')) return { status: 404, body: {} }
      if (mode === 'bad') return { status: 200, body: { status_code: 1, word_list: [] } }
      return { status: 200, body: { active_time: '2026-12-19 20:00:00', status_code: 0, word_list: [{ word: '抖音热梗', hot_value: 99999, label: '热' }, { word: '抖音热梗二', hot_value: 88888 }] } }
    })
    const col = mkCollector(env, clk, f, { platformSources: 'douyinHot' })
    const r = await col.runPlatform('douyinHot', { now: clk.now() })
    assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.candidates, 2); assert.equal(r.processed, 2)
    const rec = [...env.brain.vault.records.values()].find((x) => x.title === '抖音热梗')
    assert.ok(rec); assert.equal(rec.status, 'review')
    assert.equal(rec.sources[0].type, 'platform:douyinHot'); assert.ok(rec.tags.includes('平台线索'))
    assert.ok(rec.sources[0].license.includes('抖音公开热榜接口'))
    assert.match(rec.sources[0].url, /www\.douyin\.com\/search\//)
    mode = 'bad'
    const bad = await col.runPlatform('douyinHot', { now: clk.now() })
    assert.equal(bad.ok, false); assert.match(bad.error, /抖音热榜返回异常/)
  } finally { env.cleanup() }
})

test('chinese-meme-dict：CC BY 4.0 完整释义直接入库（active）、保留署名与出处、已有条目不覆盖、分页游标与 7 天缓存', async () => {
  const env = setup()
  try {
    const clk = makeClock('2026-12-19T00:00:00Z')
    const dataset = {
      schema: 1, license: 'CC-BY-4.0', count: 3,
      attribution: { required_notice: 'chinese-meme-dict — 作者：sky（出力）、楠（出token）— CC BY 4.0' },
      entries: [
        { t: '哈基米', m: '形容可爱的小猫，源自日语蜂蜜的谐音。', o: '不详', d: '2023', tag: ['谐音梗', '萌宠', '不在白名单的标签'] },
        { t: '新梗甲', m: '这是词库自带的原创释义。', o: '网络社群', d: '', tag: ['情绪'] },
        { t: '新梗乙', m: '另一条自带释义的词条。', o: '', d: '', tag: [] },
      ],
    }
    const f = fakeFetch((u) => (u === MEME_DICT_URL || u.includes('raw.githubusercontent.com') ? { status: 200, body: dataset } : { status: 404, body: {} }))
    const b = env.brain
    // 已有的手写条目不得被覆盖
    const own = b.addEntry({ title: '哈基米', summary: '主人手写的哈基米释义', aliases: '哈吉米' })
    const col = mkCollector(env, clk, f, { platformSources: 'memeDict' })
    const r = await col.runPlatform('memeDict', { now: clk.now() })
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.equal(r.requests, 1); assert.equal(r.processed, 3); assert.equal(r.matched, 1)
    assert.equal(r.added + r.review, 2, JSON.stringify(r))
    assert.equal(r.added, 0); assert.equal(r.review, 2, '2026-12-26：词库条目一律先进审核区')
    // 已有条目不覆盖
    const kept = b.vault.locate('哈基米')
    assert.equal(kept.summary, '主人手写的哈基米释义'); assert.equal(kept.path, own.path)
    // 新词带完整释义进审核区（等 AI 判定是不是梗），不标「待整理」
    const a = b.vault.locate('新梗甲')
    assert.ok(a, '新梗甲 应入库')
    assert.equal(a.status, 'review')
    assert.equal(a.summary, '这是词库自带的原创释义。')
    assert.equal(a.origin, '网络社群')
    assert.equal(a.usage, '')
    assert.ok(a.tags.includes('词库导入')); assert.ok(a.tags.includes('情绪')); assert.ok(!a.tags.includes('待整理'))
    assert.equal(a.sources[0].type, 'platform:memeDict'); assert.equal(a.sources[0].name, 'chinese-meme-dict（GitHub）')
    assert.equal(a.sources[0].url, 'https://github.com/re-skylar/chinese-meme-dict')
    assert.equal(a.sources[0].license, MEME_DICT_LICENSE)
    assert.ok(a.sources[0].license.includes('sky（出力）') && a.sources[0].license.includes('楠（出token）') && a.sources[0].license.includes('CC BY 4.0'))
    // 另一条：o 为空、d 为空、过滤未知标签；filter 不认识的 tag 被丢掉但仍保留「词库导入」
    const c = b.vault.locate('新梗乙')
    assert.ok(c); assert.equal(c.summary, '另一条自带释义的词条。'); assert.equal(c.origin, ''); assert.equal(c.usage, '')
    assert.equal(c.status, 'review', '新梗乙 与 新梗甲 相似 → 走既有审核流程')
    assert.ok(c.tags.includes('词库导入') && !c.tags.includes('待整理'))
    // 游标持久化 + 第二次直接命中缓存，不再发请求
    assert.equal(f.calls.length, 1)
    const statePath = path.join(env.dataDir, 'state', 'platform-cursors.json')
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).cursors.memeDict, '3')
    const r2 = await col.runPlatform('memeDict', { now: clk.now() })
    assert.equal(r2.ok, true); assert.equal(r2.requests, 0); assert.equal(r2.processed, 0); assert.equal(f.calls.length, 1)
    // 7 天后缓存过期才重拉
    clk.advance(8 * 86_400_000)
    const r3 = await col.runPlatform('memeDict', { now: clk.now() })
    assert.equal(r3.ok, true); assert.equal(f.calls.length, 2)
    assert.equal(r3.processed, 0, '游标已到末尾，不重复入库')
  } finally { env.cleanup() }
})

test('chinese-meme-dict：适配器按 limit 分页（cursor=offset）且 7 天内读缓存不再请求', async () => {
  const env = setup()
  try {
    const dir = path.join(env.dataDir, 'cache-probe')
    const now = new Date('2026-12-19T00:00:00Z')
    const dataset = { entries: [{ t: '一', m: '释义一' }, { t: '二', m: '释义二' }, { t: '三', m: '释义三' }] }
    let calls = 0
    const fake = async () => { calls++; return { ok: true, status: 200, json: async () => dataset } }
    const ad = createBuiltinAdapters().find((a) => a.id === 'memeDict')
    const p1 = await ad.fetchCandidates({ cursor: null, limit: 2, fetch: fake, cacheDir: dir, now })
    assert.deepEqual(p1.candidates.map((c) => c.term), ['一', '二']); assert.equal(p1.cursor, '2'); assert.equal(p1.hasMore, true)
    assert.equal(p1.candidates[0].summary, '释义一'); assert.equal(p1.sourceUrl, 'https://github.com/re-skylar/chinese-meme-dict')
    const p2 = await ad.fetchCandidates({ cursor: '2', limit: 2, fetch: fake, cacheDir: dir, now })
    assert.deepEqual(p2.candidates.map((c) => c.term), ['三']); assert.equal(p2.cursor, '3'); assert.equal(p2.hasMore, false)
    assert.equal(calls, 1, '第二次读磁盘缓存')
    const p3 = await ad.fetchCandidates({ cursor: null, limit: 2, fetch: fake, cacheDir: dir, now: new Date(now.getTime() + 8 * 86_400_000) })
    assert.equal(calls, 2, '超过 7 天后才重拉')
    assert.equal(p3.candidates.length, 2)
  } finally { env.cleanup() }
})

test('平台源限频与风控：tick 受 6 小时间隔门控；403 停源 24h 不再请求；每日上限用尽后不再发请求', async () => {
  const env = setup()
  try {
    const clk = makeClock('2026-12-19T00:00:00Z')
    const f = fakeFetch(() => ({ status: 200, body: BAIDU_JSON }))
    const cfg = resolveConfig({ ...OFFLINE, platformSources: 'baiduHot', platformDailyCap: 2 })
    const col = new Collector({ brain: env.brain, cfg, stateDir: path.join(env.dataDir, 'state'), fetchImpl: f, now: clk.now, sleep: clk.sleep, platform: createPlatformRegistry() })
    // 第一次 tick：到点 → 运行
    const t1 = await col.tick(clk.now())
    assert.equal(t1['platform:baiduHot']?.ok, true); assert.equal(f.calls.length, 1)
    // 1 小时后：未到 6 小时间隔 → 跳过，不请求
    clk.advance(3_600_000)
    const t2 = await col.tick(clk.now())
    assert.equal(t2['platform:baiduHot'], undefined, '未到间隔不出现在本轮结果里'); assert.equal(f.calls.length, 1)
    // 到 6 小时 → 再运行一次（第 2 次请求）
    clk.advance(5 * 3_600_000 + 60_000)
    const t3 = await col.tick(clk.now())
    assert.equal(t3['platform:baiduHot']?.ok, true, JSON.stringify(t3['platform:baiduHot'])); assert.equal(f.calls.length, 2)
    // 再 6 小时后：第 3 次被每日上限 2 拦住，不再发出外部请求（运行结果 ok:false）
    clk.advance(6 * 3_600_000 + 10 * 60_000)
    const t4 = await col.tick(clk.now())
    assert.equal(t4['platform:baiduHot']?.ok, false); assert.equal(f.calls.length, 2, '上限用尽后不得再发外部请求')
    // 跨日后恢复
    clk.advance(86_400_000)
    const t6 = await col.tick(clk.now())
    assert.equal(t6['platform:baiduHot']?.ok, true, JSON.stringify(t6['platform:baiduHot'])); assert.equal(f.calls.length, 3)
  } finally { env.cleanup() }

  const env2 = setup()
  try {
    const clk = makeClock('2026-12-19T00:00:00Z')
    const f = fakeFetch(() => ({ status: 403, body: 'forbidden' }))
    const col = mkCollector(env2, clk, f, { platformSources: 'baiduHot' })
    const r = await col.runPlatform('baiduHot', { now: clk.now() })
    assert.equal(r.ok, false)
    const e = col.sources['platform:baiduHot']
    assert.ok(e && e.blocked === true, '403 应标记停源')
    assert.equal(f.calls.length, 1)
    // 停源期间再次运行/调度：不再请求
    const r2 = await col.runPlatform('baiduHot', { now: clk.now() })
    assert.equal(r2.ok, false); assert.equal(f.calls.length, 1)
    const tk = await col.tick(clk.now())
    assert.equal(tk['platform:baiduHot'], undefined, '停源源被 tick 跳过'); assert.equal(f.calls.length, 1)
    // 24 小时后自动解禁，再来一次请求
    clk.advance(24 * 3_600_000 + 1000)
    const r3 = await col.runPlatform('baiduHot', { now: clk.now() })
    assert.equal(r3.ok, false); assert.equal(f.calls.length, 2, '冷却 24 小时后应重新尝试')
    assert.ok(f.calls[0].init.headers['User-Agent'].includes('MemeVault'), '使用诚实 UA')
  } finally { env2.cleanup() }
})

test('维基词典：wikitext 提取定义；只查询引用（不写入梗库）、带来源 URL 与 CC BY-SA 4.0；开关关闭不请求', async () => {
  const s = wikitextSummary(WIKT_CONTENT)
  assert.equal(s, '蜂蜜水；可愛的動物（尤指貓）')
  assert.ok(!s.includes('賽馬娘') && !s.includes('延伸閱讀'))
  assert.equal(wikitextSummary(''), '')
  assert.ok(wikitextSummary('==漢語==\n這是一個沒有定義列表的詞條正文，用來測試回退。').includes('詞條正文'))
  const env = setup()
  try {
    const clk = makeClock('2026-12-19T00:00:00Z')
    const f = fakeFetch((u) => {
      if (!u.startsWith('https://zh.wiktionary.org/w/api.php')) return { status: 404, body: {} }
      return { status: 200, body: { query: { pages: [
        { pageid: 2, title: '哈米吉多頓', index: 2, ns: 0, revisions: [{ slots: { main: { content: '==漢語==\n===翻譯===\n{{翻譯-頂}}\n* {{en}}：Armageddon\n{{翻譯-底}}' } } }] },
        { pageid: 1, title: '哈基米', index: 1, ns: 0, revisions: [{ slots: { main: { content: WIKT_CONTENT } } }] },
      ] } } }
    })
    const col = mkCollector(env, clk, f, { wiktionaryEnabled: true })
    const out = await col.wiktionaryLookup('哈基米', 2)
    assert.equal(f.calls.length, 1)
    assert.match(f.calls[0].url, /zh\.wiktionary\.org\/w\/api\.php/)
    assert.match(decodeURIComponent(f.calls[0].url), /generator=search/); assert.match(decodeURIComponent(f.calls[0].url), /gsrsearch=哈基米/)
    assert.equal(out.length, 1, JSON.stringify(out))
    assert.equal(out[0].title, '哈基米'); assert.equal(out[0].source, '维基词典'); assert.equal(out[0].status, 'external')
    assert.equal(out[0].summary, '蜂蜜水；可愛的動物（尤指貓）')
    assert.ok(out[0].license.includes('CC BY-SA 4.0'))
    assert.ok(out[0].url.startsWith('https://zh.wiktionary.org/wiki/') && decodeURIComponent(out[0].url).endsWith('/哈基米'))
    assert.equal(env.brain.vault.records.size, 0, '查询只引用，不写入 vault')
    // 关闭开关：不请求
    const colOff = mkCollector(env, clk, f, { wiktionaryEnabled: false })
    assert.deepEqual(await colOff.wiktionaryLookup('哈基米', 2), [])
    assert.equal(f.calls.length, 1)
    // brain.lookupMeme：本地 0 命中 → 在线词典结果（external，带归属）
    const env3 = setup({ raw: { wiktionaryEnabled: true } })
    try {
      const b3 = env3.brain
      b3.collector = { moegirlLookup: async () => [], wiktionaryLookup: async () => [{ title: '哈基米', summary: '蜂蜜水；可愛的動物', aliases: [], source: '维基词典', url: 'https://zh.wiktionary.org/wiki/%E5%93%88%E5%9F%BA%E7%B1%B3', license: 'CC BY-SA 4.0（维基词典，仅查询时引用，不写入梗库；署名：维基词典贡献者）', status: 'external' }] }
      const res = await b3.lookupMeme('哈基米')
      assert.equal(res.ok, true)
      assert.ok(res.message.includes('维基词典') && res.message.includes('CC BY-SA 4.0'))
      const arr = JSON.parse(res.message.slice(res.message.indexOf('：') + 1))
      assert.ok(Array.isArray(arr) && arr.length === 1)
      assert.equal(arr[0].source, '维基词典'); assert.equal(arr[0].status, 'external'); assert.match(arr[0].license, /CC BY-SA 4\.0/)
      assert.equal(b3.vault.records.size, 0)
    } finally { env3.cleanup() }
  } finally { env.cleanup() }
})

test('面板：群聊生词 tab 的 API（GET 明文列表、POST 一键转 review 需令牌/同源）、统计含 group；HTML 有群聊生词入口', async () => {
  const env = setup({ raw: { groupTermsEnabled: true, groupMinOccurrences: 5, groupMinGroups: 2 } })
  const token = 'panel-group-token-' + 'z'.repeat(20)
  const server = createPanelServer(env.brain, { token })
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}`
    const b = env.brain
    const msg = (content, userId) => ({ type: 'group', platform: 'qq', selfId: 'bot-self', userId, channelId: '群号999', content })
    b.recordGroupTerms(msg('今天又看到显眼包了', 'u1'))
    b.recordGroupTerms(msg('显眼包真好笑', 'u2'))
    b.recordGroupTerms(msg('又是显眼包', 'u3'))
    const page = await (await fetch(base + '/')).text()
    assert.ok(page.includes('data-tab="group"') && page.includes('群聊生词') && page.includes('groupPane') && page.includes('转为梗条目'))
    const g = await (await fetch(base + '/api/group-terms')).json()
    assert.equal(g.ok, true); assert.equal(g.stats.tracked >= 1, true)
    const item = g.terms.find((t) => t.term === '显眼包')
    assert.ok(item, JSON.stringify(g.terms.map((t) => t.term)))
    assert.equal(item.count, 3); assert.equal(item.groups, 1); assert.equal(item.promoted, false)
    assert.ok(!JSON.stringify(g).includes('群号999'), '列表不暴露群号')
    const stats = await (await fetch(base + '/api/stats')).json()
    assert.ok(stats.group && stats.group.tracked >= 1)
    // 无令牌 403；非 JSON 415；带令牌和同源头 → 200，一键转成 review
    const noToken = await fetch(base + '/api/group-terms/promote', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ term: '显眼包' }) })
    assert.equal(noToken.status, 403)
    const wrongCt = await fetch(base + '/api/group-terms/promote', { method: 'POST', headers: { 'content-type': 'text/plain', 'x-mv-token': token }, body: '{}' })
    assert.equal(wrongCt.status, 415)
    const okRes = await fetch(base + '/api/group-terms/promote', { method: 'POST', headers: { 'content-type': 'application/json', 'x-mv-token': token, Origin: base, 'Sec-Fetch-Site': 'same-origin' }, body: JSON.stringify({ term: '显眼包' }) })
    assert.equal(okRes.status, 200)
    const okBody = await okRes.json()
    assert.equal(okBody.ok, true, JSON.stringify(okBody))
    const rec = b.vault.locate('显眼包')
    assert.ok(rec); assert.equal(rec.status, 'review'); assert.ok(rec.summary.startsWith('待整理：'))
    assert.ok(rec.tags.includes('群聊生词')); assert.equal(rec.sources[0].type, 'group-chat')
    const g2 = await (await fetch(base + '/api/group-terms')).json()
    assert.equal(g2.terms.find((t) => t.term === '显眼包').promoted, true)
    const review = await (await fetch(base + '/api/review')).json()
    assert.ok(review.entries.some((x) => x.title === '显眼包'))
    // 再次转同词：幂等返回 already
    const again = await fetch(base + '/api/group-terms/promote', { method: 'POST', headers: { 'content-type': 'application/json', 'x-mv-token': token }, body: JSON.stringify({ term: '显眼包' }) })
    assert.equal((await again.json()).already, true)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    env.cleanup()
  }
})
