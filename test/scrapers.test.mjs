import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { setup, clock as makeClock, OFFLINE } from './helpers.mjs'
import { resolveConfig, DEFAULTS } from '../lib/config.mjs'
import { Collector } from '../lib/collector.mjs'
import { createPlatformRegistry } from '../lib/platform.mjs'
import { createPanelServer } from '../lib/panel.mjs'
import { SITE_SCRAPE_LICENSE, resolveScraperPaths, parseScrapeLines } from '../lib/sitescrapers.mjs'
import { localDay } from '../lib/group-terms.mjs'

const GB_URL = 'https://gengbaike.cn/doc-view-1001.html'
const GB_URL2 = 'https://gengbaike.cn/doc-view-1002.html'
const GB_URL3 = 'https://gengbaike.cn/doc-view-1003.html'
const G8_URL = 'https://www.geng8.com/word/985yitiaojie.html'

function makeScraperDir(root) {
  const dir = path.join(root, 'mege-scrapers-v1')
  fs.mkdirSync(path.join(dir, '.venv', 'Scripts'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'scrape.py'), '# fake scrape.py for tests\n', 'utf8')
  fs.writeFileSync(path.join(dir, '.venv', 'Scripts', 'python.exe'), '', 'utf8')
  return dir
}

function jsonl(records) { return records.map((r) => JSON.stringify(r)).join('\n') + '\n' }

function record(url, title = '新梗甲', extra = {}) {
  return {
    title, aliases: [], summary: '抓取到的释义', origin: '抓取到的出处', usage: '', examples: [],
    tags: [], url, updatedAt: '2026-12-18T10:00:00+08:00', ...extra,
  }
}

/** 假 spawn：handler({site,mode,url,args,index}) → { code, stdout, stderr, hang }；绝不启动真实进程。 */
function fakeSpawn(handler) {
  const calls = []
  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.killed = false
    child.exitCode = null
    const modeArg = args.indexOf('--mode')
    const urlArg = args.indexOf('--url')
    const call = { cmd, args: [...args], opts, site: args[1], mode: modeArg >= 0 ? args[modeArg + 1] : '', url: urlArg >= 0 ? args[urlArg + 1] : '' }
    calls.push(call)
    call.child = child
    const out = handler(call, calls.length - 1) || {}
    child.kill = () => { child.killed = true; setTimeout(() => child.emit('close', null, 'SIGKILL'), 0); return true }
    setTimeout(() => {
      if (out.stdout) child.stdout.emit('data', out.stdout)
      if (out.stderr) child.stderr.emit('data', out.stderr)
      if (out.hang) return
      child.exitCode = out.code ?? 0
      child.emit('close', child.exitCode, out.signal || null)
    }, 0)
    return child
  }
  spawn.calls = calls
  return spawn
}

function mkCollector(env, clk, spawn, raw = {}) {
  const cfg = resolveConfig({ ...OFFLINE, ...raw })
  return new Collector({
    brain: env.brain, cfg, stateDir: path.join(env.dataDir, 'state'), platform: createPlatformRegistry(),
    now: clk.now, sleep: clk.sleep, spawnImpl: spawn, scraperTimeoutMs: 50,
  })
}

function scraperState(env, site) {
  return JSON.parse(fs.readFileSync(path.join(env.dataDir, 'state', 'scrapers', site + '.json'), 'utf8'))
}

function readScraperState(env, site) {
  try { return scraperState(env, site) } catch { return null }
}

test('站点配置：DEFAULTS 56 键 + scrape 路径解析 + JSONL 解析', () => {
  assert.equal(Object.keys(DEFAULTS).length, 69)
  assert.equal(DEFAULTS.gengbaikeEnabled, true)
  assert.equal(DEFAULTS.geng8Enabled, true)
  assert.equal(resolveScraperPaths({}).ok, false)
  assert.match(resolveScraperPaths({}).error, /未配置 scraperDir/)
  const env = setup()
  try {
    const dir = makeScraperDir(env.dir)
    const nothing = path.join(env.dir, 'empty-dir')
    fs.mkdirSync(nothing, { recursive: true })
    assert.match(resolveScraperPaths({ scraperDir: nothing }).error, /找不到 scrape\.py/)
    const noPy = path.join(env.dir, 'no-python')
    fs.mkdirSync(noPy, { recursive: true })
    fs.writeFileSync(path.join(noPy, 'scrape.py'), '# x\n')
    assert.match(resolveScraperPaths({ scraperDir: noPy }).error, /找不到 Python/)
    const ok = resolveScraperPaths({ scraperDir: dir })
    assert.equal(ok.ok, true)
    assert.equal(ok.python, path.join(dir, '.venv', 'Scripts', 'python.exe'))
    const customPy = path.join(env.dir, 'custom-python.exe')
    fs.writeFileSync(customPy, '')
    assert.equal(resolveScraperPaths({ scraperDir: dir, pythonPath: customPy }).python, customPy)
    assert.match(resolveScraperPaths({ scraperDir: dir, pythonPath: path.join(env.dir, 'missing.exe') }).error, /pythonPath 不存在/)

    const parsed = parseScrapeLines('{"title":"a"}\n\nnot-json\n{"blocked":true,"status":403}\n{"error":true,"message":"x"}\n')
    assert.equal(parsed.records.length, 1)
    assert.equal(parsed.records[0].title, 'a')
    assert.equal(parsed.blocked.status, 403)
    assert.equal(parsed.error.message, 'x')
    assert.equal(parsed.badLines, 1)
    env.brain.close()
  } finally { env.cleanup() }
})

test('gengbaike 新条目：latest 发现 + detail 入库，来源/许可/标签/state 正确', async () => {
  const env = setup()
  try {
    const clk = makeClock('2026-12-19T10:00:00Z')
    const scraperDir = makeScraperDir(env.dir)
    const spawn = fakeSpawn(({ mode }) => {
      if (mode === 'latest') return { code: 0, stdout: jsonl([{ title: '新梗甲', url: GB_URL, summary: '' }]) }
      return { code: 0, stdout: jsonl([record(GB_URL, '新梗甲', { aliases: ['甲甲'], summary: '抓取释义', origin: '抓取出处', usage: '抓取用法', examples: ['例句一'], tags: ['站点标签'] })]) }
    })
    const col = mkCollector(env, clk, spawn, { scraperDir })
    const r = await col.runScraper('gengbaike', { now: clk.now() })
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.equal(r.added, 1)
    assert.equal(r.details, 1)
    assert.equal(r.requests, 2)
    const rec = env.brain.vault.locate('新梗甲')
    assert.equal(rec.status, 'active')
    assert.equal(rec.summary, '抓取释义')
    assert.equal(rec.origin, '抓取出处')
    assert.equal(rec.usage, '抓取用法')
    assert.deepEqual(rec.aliases, ['甲甲'])
    assert.deepEqual(rec.examples, ['例句一'])
    assert.equal(rec.updated, '2026-12-18')
    assert.ok(rec.tags.includes('站点采集'), JSON.stringify(rec.tags))
    assert.ok(rec.tags.includes('站点标签'), JSON.stringify(rec.tags))
    assert.equal(rec.sources.length, 1)
    assert.equal(rec.sources[0].name, '梗百科')
    assert.equal(rec.sources[0].type, 'site:gengbaike')
    assert.equal(rec.sources[0].url, GB_URL)
    assert.equal(rec.sources[0].license, SITE_SCRAPE_LICENSE)
    assert.equal(rec.sources[0].license, '站点内容，个人本地使用')
    // 子进程参数：--state-dir 指向本插件 state/scrapers/py-state，不是演练目录
    assert.equal(spawn.calls[0].args[1], 'gengbaike')
    assert.equal(spawn.calls[0].mode, 'latest')
    const stateArg = spawn.calls[0].args[spawn.calls[0].args.indexOf('--state-dir') + 1]
    assert.equal(stateArg, path.join(env.dataDir, 'state', 'scrapers', 'py-state'))
    assert.ok(stateArg.startsWith(path.join(env.dataDir, 'state')))
    // Node 侧独立 state 文件：seen + 每日详情计数
    const st = scraperState(env, 'gengbaike')
    assert.equal(st.detailCount, 1)
    assert.equal(st.detailDay, localDay(clk.now()))
    assert.equal(st.seen[GB_URL].title, '新梗甲')
    assert.ok(!fs.existsSync(path.join(env.dir, 'tmp')))
    // 状态持久化：/api/stats 的 sources.lastResult
    const saved = JSON.parse(fs.readFileSync(path.join(env.dataDir, 'state', 'sources.json'), 'utf8'))
    assert.equal(saved.sources['platform:gengbaike'].lastResult.ok, true)
    assert.equal(saved.sources['platform:gengbaike'].lastResult.added, 1)
    env.brain.close()
  } finally { env.cleanup() }
})

test('已有条目：只并集别名/来源，不覆盖正文/标签/关键词/例句/热度', async () => {
  const env = setup()
  try {
    const clk = makeClock('2026-12-19T10:00:00Z')
    const oldSource = { name: '旧来源', type: 'import', url: 'https://old.example/x', license: '旧许可' }
    const added = env.brain.ingest({
      title: '旧梗', summary: '旧释义', origin: '旧出处', usage: '旧用法', aliases: ['老别名'], keywords: ['旧关键词'],
      tags: ['旧标签'], examples: ['旧例句'], sources: [oldSource], updated: '2026-01-01', first_seen: '2026-01-01', heat: 3,
    }, { mode: 'import', now: clk.now() })
    assert.equal(added.action, 'added')
    const before = env.brain.vault.locate('旧梗')
    assert.equal(before.human, false)
    const spawn = fakeSpawn(({ mode }) => mode === 'latest'
      ? { code: 0, stdout: jsonl([{ title: '旧梗', url: GB_URL }]) }
      : { code: 0, stdout: jsonl([record(GB_URL, '旧梗', { aliases: ['新别名'], summary: '抓取的新释义', origin: '新出处', usage: '新用法', examples: ['新例句'], tags: ['新标签'] })]) })
    const col = mkCollector(env, clk, spawn, { scraperDir: makeScraperDir(env.dir) })
    const r = await col.runScraper('gengbaike', { now: clk.now() })
    assert.equal(r.ok, true)
    assert.equal(r.merged, 1)
    assert.equal(r.added, 0)
    const after = env.brain.vault.locate('旧梗')
    assert.equal(after.summary, '旧释义')
    assert.equal(after.origin, '旧出处')
    assert.equal(after.usage, '旧用法')
    assert.deepEqual(after.examples, ['旧例句'])
    assert.deepEqual(after.keywords, ['旧关键词'])
    assert.deepEqual(after.tags, ['旧标签'])
    assert.equal(after.heat, 3)
    assert.ok(after.aliases.includes('老别名') && after.aliases.includes('新别名'))
    assert.ok(!after.tags.includes('站点采集'), '已有条目不追加站点标签')
    assert.equal(after.sources.length, 2)
    assert.ok(after.sources.some((s) => s.type === 'site:gengbaike' && s.url === GB_URL))
    env.brain.close()
  } finally { env.cleanup() }
})

test('human/locked 不碰；相似进 review', async () => {
  const env = setup()
  try {
    const clk = makeClock('2026-12-19T10:00:00Z')
    const b = env.brain
    b.addEntry({ title: '哈基米', summary: '主人写的释义' })
    const humanPath = b.vault.locate('哈基米').path
    const humanAbs = path.join(b.vault.root, humanPath)
    const humanBefore = fs.readFileSync(humanAbs, 'utf8')
    const locked = { title: '锁梗', summary: '锁定的释义', origin: '', usage: '', examples: [], aliases: [], keywords: [], tags: ['锁'], sources: [{ name: 'x', type: 'import', url: '', license: 'x' }] }
    assert.equal(b.ingest(locked, { mode: 'import', now: clk.now() }).action, 'added')
    const lockedRec = b.vault.locate('锁梗')
    lockedRec.locked = true
    b.vault.saveRecord(lockedRec, { human: false })
    const lockedAbs = path.join(b.vault.root, lockedRec.path)
    const lockedBefore = fs.readFileSync(lockedAbs, 'utf8')

    const spawn = fakeSpawn(({ mode, url }) => {
      if (mode === 'latest') return { code: 0, stdout: jsonl([{ title: '哈基米', url: GB_URL }, { title: '锁梗', url: GB_URL2 }]) }
      if (url === GB_URL) return { code: 0, stdout: jsonl([record(GB_URL, '哈基米', { aliases: ['喵'], summary: '抓取的新释义' })]) }
      return { code: 0, stdout: jsonl([record(GB_URL2, '锁梗', { summary: '抓取锁梗释义' })]) }
    })
    const col = mkCollector(env, clk, spawn, { scraperDir: makeScraperDir(env.dir) })
    const r = await col.runScraper('gengbaike', { now: clk.now() })
    assert.equal(r.ok, true)
    assert.equal(r.protected, 2, JSON.stringify(r))
    assert.equal(fs.readFileSync(humanAbs, 'utf8'), humanBefore)
    assert.equal(fs.readFileSync(lockedAbs, 'utf8'), lockedBefore)
    assert.equal(b.vault.locate('哈基米').summary, '主人写的释义')
    assert.ok(!b.vault.locate('哈基米').aliases.includes('喵'))
    assert.equal(b.conflicts.length, 0, '站点采集不产生冲突卡')

    // 相似标题（哈鸡米 ≈ 哈基米）只进 review
    const spawn2 = fakeSpawn(({ mode }) => mode === 'latest'
      ? { code: 0, stdout: jsonl([{ title: '哈鸡米', url: GB_URL3 }]) }
      : { code: 0, stdout: jsonl([record(GB_URL3, '哈鸡米', { summary: '长得像哈基米的新梗' })]) })
    const col2 = mkCollector(env, clk, spawn2, { scraperDir: makeScraperDir(env.dir) })
    const r2 = await col2.runScraper('gengbaike', { now: clk.now() })
    assert.equal(r2.ok, true)
    assert.equal(r2.review, 1, JSON.stringify(r2))
    const cand = b.vault.locate('哈鸡米')
    assert.equal(cand.status, 'review')
    assert.equal(cand.review_target, '哈基米')
    env.brain.close()
  } finally { env.cleanup() }
})

test('去重与 12h 间隔：已见 URL 不重复抓详情；间隔内 runSource 返回 not-due', async () => {
  const env = setup()
  try {
    const clk = makeClock('2026-12-19T10:00:00Z')
    let extra = false
    const spawn = fakeSpawn(({ mode, url }) => {
      if (mode === 'latest') return { code: 0, stdout: jsonl([{ title: '新梗甲', url: GB_URL }, ...(extra ? [{ title: '新梗乙', url: GB_URL2 }] : [])]) }
      return { code: 0, stdout: jsonl([record(url, url === GB_URL2 ? '新梗乙' : '新梗甲')]) }
    })
    const col = mkCollector(env, clk, spawn, { scraperDir: makeScraperDir(env.dir) })
    assert.equal((await col.runScraper('gengbaike', { now: clk.now() })).details, 1)
    assert.equal(spawn.calls.length, 2)
    // 12h 内：runSource 不跑
    clk.advance(60 * 60 * 1000)
    const notDue = await col.runSource('platform:gengbaike', { now: clk.now() })
    assert.equal(notDue.reason, 'not-due')
    assert.equal(spawn.calls.length, 2)
    // 过 12h：重新 latest，但已见 URL 不再抓详情
    clk.advance(12 * 60 * 60 * 1000)
    const again = await col.runSource('platform:gengbaike', { now: clk.now() })
    assert.equal(again.ok, true)
    assert.equal(again.details, 0)
    assert.equal(again.newCandidates, 0)
    assert.equal(spawn.calls.length, 3)
    // 出现新候选：只抓新的一条
    extra = true
    clk.advance(12 * 60 * 60 * 1000)
    const more = await col.runSource('platform:gengbaike', { now: clk.now() })
    assert.equal(more.ok, true)
    assert.equal(more.details, 1)
    assert.equal(more.newCandidates, 1)
    assert.equal(spawn.calls.length, 5)
    env.brain.close()
  } finally { env.cleanup() }
})

test('每日详情上限 40：同日不再 spawn；次日重置', async () => {
  const env = setup()
  try {
    const clk = makeClock('2026-12-19T10:00:00Z')
    const candidates = Array.from({ length: 45 }, (_, i) => ({ title: `词条编号${i}`, url: `https://gengbaike.cn/doc-view-${2000 + i}.html` }))
    const spawn = fakeSpawn(({ mode, url }) => {
      if (mode === 'latest') return { code: 0, stdout: jsonl(candidates) }
      return { code: 0, stdout: jsonl([record(url, '词条' + url.slice(-4))]) }
    })
    const col = mkCollector(env, clk, spawn, { scraperDir: makeScraperDir(env.dir) })
    const r1 = await col.runScraper('gengbaike', { now: clk.now() })
    assert.equal(r1.ok, true)
    assert.equal(r1.processed, 40)
    assert.equal(r1.details, 40)
    assert.equal(spawn.calls.length, 41)
    let st = scraperState(env, 'gengbaike')
    assert.equal(st.detailCount, 40)
    // 同日再次直接调用：命中每日上限，不再 spawn
    clk.advance(2 * 60 * 60 * 1000)
    const r2 = await col.runScraper('gengbaike', { now: clk.now() })
    assert.equal(r2.ok, true)
    assert.equal(r2.reason, 'daily-cap')
    assert.equal(spawn.calls.length, 41)
    // 次日重置计数
    clk.advance(24 * 60 * 60 * 1000)
    const r3 = await col.runScraper('gengbaike', { now: clk.now() })
    assert.equal(r3.ok, true)
    st = scraperState(env, 'gengbaike')
    assert.ok(st.detailCount <= 40)
    assert.equal(st.detailDay, localDay(clk.now()))
    assert.notEqual(st.detailDay, localDay(new Date(clk.now().getTime() - 24 * 60 * 60 * 1000)))
    assert.ok(spawn.calls.length > 41)
    env.brain.close()
  } finally { env.cleanup() }
})

test('站点每日详情上限跟档位走：少收 = 20', async () => {
  const env = setup()
  try {
    const clk = makeClock('2026-12-19T10:00:00Z')
    const candidates = Array.from({ length: 45 }, (_, i) => ({ title: `少收词${i}`, url: `https://gengbaike.cn/doc-view-${3000 + i}.html` }))
    const spawn = fakeSpawn(({ mode, url }) => mode === 'latest' ? { code: 0, stdout: jsonl(candidates) } : { code: 0, stdout: jsonl([record(url, '词条' + url.slice(-4))]) })
    const col = mkCollector(env, clk, spawn, { collectLevel: 'low', scraperDir: makeScraperDir(env.dir) })
    const r = await col.runScraper('gengbaike', { now: clk.now() })
    assert.equal(r.details, 20)
    assert.equal(scraperState(env, 'gengbaike').detailCount, 20)
    env.brain.close()
  } finally { env.cleanup() }
})

test('退出码：3 停源 24h、1 失败不记已见可重试、2 配置错误报状态、超时 kill', async () => {
  const env = setup()
  try {
    const clk = makeClock('2026-12-19T10:00:00Z')
    const dir = makeScraperDir(env.dir)
    // 3：发现阶段被拦
    const blockedJson = JSON.stringify({ blocked: true, site: 'gengbaike', status: 403, reason: 'HTTP 403', url: 'https://gengbaike.cn/category-view-13.html' })
    const spawnBlocked = fakeSpawn(() => ({ code: 3, stdout: blockedJson + '\n' }))
    const col = mkCollector(env, clk, spawnBlocked, { scraperDir: dir })
    const r3 = await col.runScraper('gengbaike', { now: clk.now() })
    assert.equal(r3.ok, false)
    assert.equal(r3.reason, 'blocked')
    assert.equal(spawnBlocked.calls.length, 1)
    assert.equal(col.sources['platform:gengbaike'].blocked, true)
    assert.match(col.sources['platform:gengbaike'].blockedReason, /403/)
    assert.equal((await col.runSource('platform:gengbaike', { now: clk.now() })).reason, 'blocked')
    clk.advance(25 * 60 * 60 * 1000)
    assert.equal(col._blockedInfo('platform:gengbaike', clk.now()), null, '24h 后自动解禁')

    // 1：detail 失败 → 本轮失败、不记已见；下轮重试成功
    const env2 = setup()
    try {
      const clk2 = makeClock('2026-12-19T10:00:00Z')
      let failFirst = true
      const spawn1 = fakeSpawn(({ mode }) => {
        if (mode === 'latest') return { code: 0, stdout: jsonl([{ title: '重试梗', url: GB_URL }]) }
        if (failFirst) { failFirst = false; return { code: 1, stdout: JSON.stringify({ error: true, site: 'gengbaike', reason: 'fetch', message: 'network' }) + '\n' } }
        return { code: 0, stdout: jsonl([record(GB_URL, '重试梗')]) }
      })
      const col2 = mkCollector(env2, clk2, spawn1, { scraperDir: makeScraperDir(env2.dir) })
      const f1 = await col2.runScraper('gengbaike', { now: clk2.now() })
      assert.equal(f1.ok, false)
      assert.equal(f1.reason, 'failed')
      assert.equal(f1.errors, 1)
      assert.equal(readScraperState(env2, 'gengbaike')?.detailCount || 0, 0)
      assert.deepEqual(Object.keys(readScraperState(env2, 'gengbaike')?.seen || {}), [])
      const f2 = await col2.runScraper('gengbaike', { now: clk2.now() })
      assert.equal(f2.ok, true)
      assert.equal(f2.added, 1)
      assert.equal(scraperState(env2, 'gengbaike').detailCount, 1)
      env2.brain.close()
    } finally { env2.cleanup() }

    // 2：发现阶段配置错误
    const spawn2 = fakeSpawn(() => ({ code: 2, stderr: 'scrape.py: --limit must be 1..50\n' }))
    const env3 = setup()
    try {
      const clk3 = makeClock('2026-12-19T10:00:00Z')
      const col3 = mkCollector(env3, clk3, spawn2, { scraperDir: makeScraperDir(env3.dir) })
      const c2 = await col3.runScraper('gengbaike', { now: clk3.now() })
      assert.equal(c2.ok, false)
      assert.equal(c2.reason, 'config')
      assert.match(c2.message, /--limit/)
      assert.match(String(col3.sources['platform:gengbaike'].lastResult.message), /--limit/)
      env3.brain.close()
    } finally { env3.cleanup() }

    // 超时：kill 子进程，状态 timedOut
    const env4 = setup()
    try {
      const clk4 = makeClock('2026-12-19T10:00:00Z')
      const spawn3 = fakeSpawn(() => ({ hang: true }))
      const col4 = mkCollector(env4, clk4, spawn3, { scraperDir: makeScraperDir(env4.dir) })
      const t = await col4.runScraper('gengbaike', { now: clk4.now() })
      assert.equal(t.ok, false)
      assert.equal(t.reason, 'timeout')
      assert.equal(t.timedOut, true)
      assert.equal(spawn3.calls.length, 1)
      assert.equal(spawn3.calls[0].child.killed, true, '超时后必须 kill 子进程')
      assert.equal(readScraperState(env4, 'gengbaike')?.detailCount || 0, 0)
      env4.brain.close()
    } finally { env4.cleanup() }
    env.brain.close()
  } finally { env.cleanup() }
})

test('未配置 scraperDir：源 disabled、状态说明原因、不 spawn；面板 /api/stats 暴露 scrapers', async () => {
  const env = setup()
  try {
    const clk = makeClock('2026-12-19T10:00:00Z')
    const spawn = fakeSpawn(() => ({ code: 0, stdout: '' }))
    const col = mkCollector(env, clk, spawn, { scraperDir: '' })
    assert.equal(col._sourceCfg('platform:gengbaike').enabled, false)
    assert.equal((await col.runSource('platform:gengbaike', { now: clk.now() })).reason, 'disabled')
    const r = await col.runScraper('gengbaike', { now: clk.now() })
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'disabled')
    assert.match(r.message, /未配置 scraperDir/)
    assert.equal(spawn.calls.length, 0)
    const st = col.scraperStatus()
    assert.equal(st.gengbaike.configured, false)
    assert.equal(st.geng8.configured, false)
    assert.match(st.gengbaike.reason, /未配置 scraperDir/)
    env.brain.collector = col
    const server = createPanelServer(env.brain, { token: 'panel-token-' + 'z'.repeat(20) })
    try {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/stats`)
      const json = await res.json()
      assert.equal(res.status, 200)
      assert.ok(json.scrapers && json.scrapers.gengbaike)
      assert.equal(json.scrapers.gengbaike.configured, false)
      assert.match(json.scrapers.gengbaike.reason, /未配置 scraperDir/)
    } finally { await new Promise((resolve) => server.close(resolve)) }
    env.brain.close()
  } finally { env.cleanup() }
})

test('tick 调度：两站各跑一次、geng8 用 feed、12h 内不重复、禁用开关生效', async () => {
  const env = setup({ raw: { platformSources: 'gengbaike' } })
  try {
    const clk = makeClock('2026-12-19T10:00:00Z')
    const spawn = fakeSpawn(({ site, mode, url }) => {
      if (mode === 'latest') return { code: 0, stdout: jsonl([{ title: '梗甲', url: GB_URL }]) }
      if (mode === 'feed') return { code: 0, stdout: jsonl([{ title: '梗乙', url: G8_URL }]) }
      return { code: 0, stdout: jsonl([record(url, site === 'geng8' ? '梗乙' : '梗甲')]) }
    })
    const col = mkCollector(env, clk, spawn, { scraperDir: makeScraperDir(env.dir) })
    const first = await col.tick(clk.now())
    assert.equal(first['platform:gengbaike'].ok, true)
    assert.equal(first['platform:geng8'].ok, true)
    assert.equal(spawn.calls.filter((c) => c.site === 'gengbaike' && c.mode === 'latest').length, 1)
    assert.equal(spawn.calls.filter((c) => c.site === 'geng8' && c.mode === 'feed').length, 1)
    const before = spawn.calls.length
    // 12h 内重复 tick：不新增 spawn
    clk.advance(60 * 60 * 1000)
    await col.tick(clk.now())
    assert.equal(spawn.calls.length, before)
    // 13h 后：各重跑一次发现，但已见 URL 不再抓详情
    clk.advance(13 * 60 * 60 * 1000)
    const later = await col.tick(clk.now())
    assert.equal(later['platform:gengbaike'].details, 0)
    assert.equal(later['platform:geng8'].details, 0)
    const discoverCalls = spawn.calls.filter((c) => c.mode === 'latest' || c.mode === 'feed')
    assert.ok(discoverCalls.length >= 4)
    // geng8 关闭后不再调度
    const env2 = setup()
    try {
      const clk2 = makeClock('2026-12-19T10:00:00Z')
      const spawn2 = fakeSpawn(({ mode, url }) => mode === 'latest' ? { code: 0, stdout: jsonl([{ title: '梗甲', url: GB_URL }]) }
        : mode === 'feed' ? { code: 0, stdout: jsonl([{ title: '梗乙', url: G8_URL }]) }
          : { code: 0, stdout: jsonl([record(url)]) })
      const col2 = mkCollector(env2, clk2, spawn2, { scraperDir: makeScraperDir(env2.dir), geng8Enabled: false })
      const res = await col2.tick(clk2.now())
      assert.equal(res['platform:gengbaike'].ok, true)
      assert.equal(res['platform:geng8'], undefined)
      assert.equal(spawn2.calls.some((c) => c.site === 'geng8'), false)
      env2.brain.close()
    } finally { env2.cleanup() }
    env.brain.close()
  } finally { env.cleanup() }
})
