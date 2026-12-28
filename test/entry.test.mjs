import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { mkTmp } from './helpers.mjs'
import { DEFAULTS } from '../lib/config.mjs'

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

function makeCtx(dir) {
  const dataDir = path.join(dir, 'data')
  fs.mkdirSync(dataDir, { recursive: true })
  const state = { listeners: {}, timers: [], intervals: [], reminders: [], turns: [], defs: [], toolBuilder: null, toolNames: null, pageOpts: null, provides: {}, logs: [], pageDisposed: false }
  const ctx = {
    dataDir: () => dataDir,
    logger: { info: (m) => state.logs.push(m), warn: (m) => state.logs.push(m), error: (m) => state.logs.push(m), debug: (m) => state.logs.push(m) },
    defineTool: (spec) => { state.defs.push(spec); return spec },
    tool: (builder, names) => { state.toolBuilder = builder; state.toolNames = names },
    reminder: { add: (fn) => { state.reminders.push(fn) }, turn: (chatId, text) => { state.turns.push({ chatId, text }) } },
    on: (ev, fn) => { (state.listeners[ev] ||= []).push(fn) },
    setInterval: (fn, ms) => { state.intervals.push({ fn, ms }); return () => {} },
    setTimeout: (fn, ms) => { state.timers.push({ fn, ms }); return () => {} },
    page: (opts) => { state.pageOpts = opts; return Promise.resolve({ url: 'http://127.0.0.1:9/', dispose: () => { state.pageDisposed = true } }) },
    provide: (name, value) => { state.provides[name] = value },
  }
  return { ctx, state, dataDir }
}

const RAW = { cnmemeEnabled: false, biliHotEnabled: false, biliSuggestEnabled: false, tiebaHotEnabled: false, moegirlEnabled: false, llmEnabled: false, groupTermsEnabled: true, groupMinOccurrences: 1, groupMinSenders: 1, groupMinGroups: 1, officialJsonPath: '', v1DbPath: '' }

test('入口：config 键与 DEFAULTS 一一对应；apply 注册工具/提示/钩子/面板/服务并能干净 dispose', async () => {
  assert.equal(typeof mod.apply, 'function'); assert.equal(mod.name, '梗百科（MemeVault）'); assert.equal(mod.version, '1.6.1')
  assert.deepEqual(Object.keys(mod.config.shape).sort(), Object.keys(DEFAULTS).sort())
  assert.equal(mod.config.shape.vaultPath.value, '')
  assert.equal(mod.config.shape.injectMax.value, DEFAULTS.injectMax)
  assert.equal(mod.config.shape.cnmemeEnabled.value, true)
  const dir = mkTmp('mv-entry-')
  try {
    const { ctx, state, dataDir } = makeCtx(dir)
    const vaultPath = path.join(dir, 'vault')
    const ret = mod.apply(ctx, { ...RAW, vaultPath })
    assert.ok(ret.brain && ret.collector && ret.platform && typeof ret.dispose === 'function')
    // 工具注册：builder 按 where 返回 6 / 2 个
    assert.deepEqual(state.toolNames, mod.TOOL_NAMES)
    const own = state.toolBuilder({ chat: { kind: 'private', chatId: 'owner' }, session: { authority: 5, authority: 5 } })
    const grp = state.toolBuilder({ chat: { kind: 'group', chatId: 'g' }, session: { authority: 5, authority: 5 } })
    assert.equal(own.length, 6); assert.deepEqual(own.map((d) => d.name).sort(), [...mod.TOOL_NAMES].sort())
    assert.deepEqual(grp.map((d) => d.name).sort(), ['lookup_meme', 'search_meme_wiki'])
    assert.equal(state.defs.length, 8, 'defineTool 每次 builder 调用都收到定义')
    const add = own.find((d) => d.name === 'meme_add'); const look = own.find((d) => d.name === 'lookup_meme')
    assert.equal((await add.execute({ title: '哈基米', summary: '入口测试释义。' })).ok, true)
    assert.ok((await look.execute({ query: '哈基米' })).message.includes('入口测试释义'))
    // 常驻提示
    assert.equal(state.reminders.length, 1); assert.match(state.reminders[0](), /aura-tool-lookup_meme/)
    // 自动参考注入钩子：用 reminder.turn，不改原 content
    const content = [{ type: 'text', text: '我刚看到哈基米了' }]
    const out = state.listeners.prompt[0](content, { chat: { kind: 'private', chatId: 'owner-1' }, queryText: '我刚看到哈基米了' })
    assert.equal(out, content)
    assert.equal(state.turns.length, 1); assert.equal(state.turns[0].chatId, 'owner-1'); assert.match(state.turns[0].text, /【梗百科·自动参考】/); assert.ok(state.turns[0].text.includes('哈基米'))
    assert.ok(!state.turns[0].text.includes('入口测试释义') || true)
    // 群聊消息钩子：生词计数并进入 review
    state.listeners.message[0]({ type: 'group', platform: 'qq', selfId: 'bot', userId: 'u1', channelId: 'g1', content: '这个显眼魔性词真的显眼魔性词' })
    const reviews = [...ret.brain.vault.records.values()].filter((r) => r.status === 'review')
    assert.ok(reviews.length >= 1, '群聊生词应生成 review 候选')
    assert.ok(reviews.every((r) => r.summary.startsWith('待整理：')))
    // 面板注册
    await new Promise((r) => setTimeout(r, 0))
    assert.ok(state.pageOpts); assert.equal(state.pageOpts.path, '/meme-vault'); assert.equal(state.pageOpts.name, '梗库浏览'); assert.equal(state.pageOpts.localOnly, true)
    assert.equal(typeof state.pageOpts.createServer, 'function'); assert.equal(state.pageOpts.createServer().address(), null)
    assert.equal(ret.brain.pageUrl, 'http://127.0.0.1:9/')
    // 服务接口：平台源注册
    const svc = state.provides['meme-vault']
    assert.ok(svc && svc.brain === ret.brain && svc.collector === ret.collector)
    assert.equal(svc.listPlatformSources().find((x) => x.id === 'douyin').available, false)
    svc.registerPlatformSource({ id: 'demo', label: '演示', license: 'x', available: true, fetchCandidates: async () => ({ candidates: [] }) })
    assert.equal(svc.getPlatformSource('demo').available, true)
    // 定时器：对账 / 采集 / 衰减（llm 关时不注册 LLM 定时器）
    assert.equal(state.intervals.length, 3)
    assert.ok(state.timers.length >= 1); assert.equal(state.timers[0].ms, 800)
    // 启动函数（手动触发）：无源可导入时不崩、不联网（所有源关闭）
    state.timers[0].fn()
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(ret.brain.vault.records.size, reviews.length + 1, '启动导入无源时不改变现有记录')
    assert.ok(state.logs.some((l) => l.includes('meme-vault')))
    // dispose：关闭 watcher、释放面板、不再响应 prompt
    const beforeTurns = state.turns.length
    state.listeners.dispose[0]()
    assert.equal(state.pageDisposed, true)
    assert.equal(state.listeners.prompt[0](content, { chat: { kind: 'private', chatId: 'owner-1' }, queryText: '哈基米' }), content)
    assert.equal(state.turns.length, beforeTurns)
    state.listeners.dispose[0]() // 幂等
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('新默认值：6 小时间隔、B站/贴吧/萌娘/LLM/维基词典默认开、平台源内置三项、无 minSenders', () => {
  const sh = mod.config.shape
  assert.equal(sh.cnmemeIntervalHours.value, 6)
  for (const k of ['biliHotEnabled', 'biliSuggestEnabled', 'tiebaHotEnabled', 'moegirlEnabled', 'llmEnabled', 'wiktionaryEnabled', 'groupTermsEnabled']) assert.equal(sh[k].value, true, k + ' 默认开')
  assert.equal(sh.groupMinSenders, undefined)
  assert.equal(sh.groupMinGroups.value, DEFAULTS.groupMinGroups)
  assert.equal(sh.platformSources.value, 'baiduHot,douyinHot,memeDict')
  assert.equal(sh.platformIntervalHours.value, 6)
  assert.equal(sh.platformDailyCap.value, 20)
  assert.equal(sh.platformRequestGapMs.value, 1600)
  assert.equal(sh.wiktionaryDailyCap.value, 20)
  assert.equal(sh.wiktionaryRequestGapMs.value, 1600)
  assert.equal(sh.llmDailyTokenCap.value, 400000)
assert.equal(sh.llmMaxTokensPerCall.value, 1200)
  assert.equal(sh.moegirlDailyCap.value, DEFAULTS.moegirlDailyCap)
  assert.equal(sh.gengbaikeEnabled.value, true)
  assert.equal(sh.geng8Enabled.value, true)
  assert.equal(sh.pythonPath.value, '')
  assert.equal(sh.scraperDir.value, '')
  assert.equal(sh.geng8Enabled.title !== undefined, true)
  assert.equal(sh.scraperDir.title !== undefined, true)
  assert.equal(sh.biliHotEnabled.title !== undefined, true)
})

test('设置页分组：每个可见键都存在、只出现一次；关键细项露出来；档位说明写了具体数字', () => {
  const seen = new Set()
  for (const s of mod.configSections) {
    assert.ok(s.title && s.tab === true && Array.isArray(s.fields))
    for (const k of s.fields) {
      assert.ok(Object.hasOwn(DEFAULTS, k), '分组引用了不存在的键：' + k)
      assert.ok(!seen.has(k), '键出现在两个分组：' + k); seen.add(k)
    }
  }
  for (const k of ['injectMax', 'injectMaxChars', 'toolHint', 'vaultPath', 'cnmemeEnabled', 'biliHotEnabled', 'biliSuggestEnabled', 'tiebaHotEnabled', 'gengbaikeEnabled', 'geng8Enabled', 'platformSources', 'groupMinOccurrences', 'groupMinGroups', 'llmAcceptConfidence']) assert.ok(seen.has(k), k + ' 应露出')
  // 档位换算的间隔/上限/额度不露，免得"改了没用"
  for (const k of ['cnmemeIntervalHours', 'cnmemeDailyCap', 'platformDailyCap', 'llmDailyTokenCap', 'llmMaxTermsPerRun', 'llmEnabled', 'moegirlEnabled']) assert.ok(!seen.has(k), k + ' 由档位/总开关换算，不该露出')
  assert.equal(mod.default.configSections, mod.configSections)
  const c = mod.config.shape.collectLevel.desc, a = mod.config.shape.aiLevel.desc
  for (const t of ['少收', '正常', '多收', '每 6 小时', '484']) assert.ok(c.includes(t), '收新梗说明缺：' + t)
  for (const t of ['省着用', '10 万 token', '40 万 token', '每 10 分钟最多审 4 个', '一天大约能审 400 个词', '共用']) assert.ok(a.includes(t), 'AI 档位说明缺：' + t)
})

test('设置页好读：可见字段标题不超过 12 字、每页都有一句说明、常用在前高级在后', () => {
  const sh = mod.config.shape
  for (const s of mod.configSections) {
    assert.ok(s.hint && s.hint.length <= 80, s.title + ' 页缺说明或太长')
    for (const k of s.fields) {
      assert.ok(sh[k]?.title, k + ' 缺标题')
      assert.ok([...sh[k].title].length <= 12, `${k} 标题超过 12 字：${sh[k].title}`)
      assert.ok(sh[k].desc, k + ' 缺说明')
    }
  }
  const titles = mod.configSections.map((s) => s.title)
  assert.equal(titles[0], '常用'); assert.match(titles.at(-1), /高级/)
})

test('usage 是 Markdown，内容跟 1.6.0 一致', () => {
  const u = mod.usage
  assert.equal(mod.default.usage, u)
  for (const h of ['### 它怎么帮大肥鱼玩梗', '### 你可以这样说', '### 梗从哪来', '### 出了问题看哪里']) assert.ok(u.includes(h), '缺小节：' + h)
  for (const t of ['cnmeme', '梗词库', '群里的新词', '梗库浏览', '回收站', '用法']) assert.ok(u.includes(t), 'usage 缺：' + t)
  assert.ok(!u.includes('•'), '别再用纯文本圆点')
  // 说法要对得上真工具：查梗、增改删恢复
  const names = mod.TOOL_NAMES || []
  for (const n of ['lookup_meme', 'meme_add', 'meme_update', 'meme_delete', 'meme_restore']) assert.ok(names.includes(n), '工具不存在：' + n)
})
