import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { setup } from './helpers.mjs'
import { resolveConfig } from '../lib/config.mjs'
import { Collector } from '../lib/collector.mjs'
import { OFFLINE } from './helpers.mjs'
import { parseMarkdown, renderMarkdown, normalizeSources } from '../lib/frontmatter.mjs'
import { parseBaiduHot, createBuiltinAdapters } from '../lib/adapters.mjs'
import { enrichPending } from '../lib/enrich.mjs'

// ---------- P2-1：LLM 写回前的 refreshRecord 与 human/locked 跳过 ----------

test('P2-1 applyEnrichment：写前 refreshRecord，human/locked 返回 skipped 且不写盘', () => {
  const env = setup({ raw: { watchDebounceMs: 5000 } })
  try {
    const b = env.brain
    const cand = b.addCandidate({ title: '待整理候选', reason: '测试' })
    const abs = path.join(b.vault.root, cand.path)
    const before = fs.readFileSync(abs, 'utf8')
    fs.writeFileSync(abs, before + '\n## 我的补充\n这里是主人手写的补充。\n', 'utf8')
    // 不 reconcile、不等 watch，内存仍是旧内容；applyEnrichment 必须先从磁盘复核出 human。
    const res = b.applyEnrichment(cand.path, { definition: 'LLM 生成的释义，不应写入手改条目' }, new Date('2026-12-19T10:00:00Z'))
    assert.equal(res.skipped, true)
    assert.equal(res.action, 'protected')
    const after = fs.readFileSync(abs, 'utf8')
    assert.ok(after.includes('## 我的补充') && after.includes('这里是主人手写的补充。'))
    assert.ok(!after.includes('LLM 生成的释义，不应写入手改条目'))
    assert.equal(b.vault.entry(cand.path).human, true)

    // locked（无手改）同样跳过
    const cand2 = b.addCandidate({ title: '锁定候选', reason: '测试' })
    const abs2 = path.join(b.vault.root, cand2.path)
    const rec2 = b.vault.entry(cand2.path)
    rec2.locked = true
    b.vault.saveRecord(rec2, { human: false })
    const before2 = fs.readFileSync(abs2, 'utf8')
    const res2 = b.applyEnrichment(cand2.path, { definition: '锁定条目的 LLM 释义' })
    assert.equal(res2.skipped, true)
    assert.equal(fs.readFileSync(abs2, 'utf8'), before2)
    b.close()
  } finally { env.cleanup() }
})

test('P2-1 enrichPending：LLM 生成期间被手改 → skipped=1、enriched=0、手改保留', async () => {
  const env = setup({ raw: { llmEnabled: true, watchDebounceMs: 5000 } })
  try {
    const b = env.brain
    const cand = b.addCandidate({ title: '待整理候选', reason: '测试' })
    const abs = path.join(b.vault.root, cand.path)
    let calls = 0
    const llm = {
      async generate() {
        calls++
        fs.appendFileSync(abs, '\n## 手改\n生成期间主人补的一段话。\n', 'utf8')
        return JSON.stringify({ definition: 'LLM 定义', origin: '', usage: '', examples: [], aliases: [], tags: [], confidence: 0.4 })
      },
    }
    const out = await enrichPending({ brain: b, llm, now: new Date('2026-12-19T10:00:00Z'), maxTerms: 3 })
    assert.equal(calls, 1)
    assert.equal(out.enriched, 0)
    assert.equal(out.skipped, 1)
    assert.deepEqual(out.skippedTitles, ['待整理候选'])
    assert.deepEqual(out.enrichedTitles, [])
    const after = fs.readFileSync(abs, 'utf8')
    assert.ok(after.includes('生成期间主人补的一段话。'))
    assert.ok(!after.includes('LLM 定义'))
    assert.equal(b.vault.entry(cand.path).status, 'review')
    b.close()
  } finally { env.cleanup() }
})

// ---------- P2-2：updateEntry / keepReview / mergeReview / bumpHeatForText 的统一复核 ----------

test('P2-2 updateEntry：防抖窗口内手改，不丢自定义 frontmatter/小节，字段修改生效', () => {
  const env = setup({ raw: { watchDebounceMs: 5000 } })
  try {
    const b = env.brain
    const r = b.addEntry({ title: '复核梗', summary: '原始释义' })
    const abs = path.join(b.vault.root, r.path)
    let raw = fs.readFileSync(abs, 'utf8')
    raw = raw.replace(/^---\n/, '---\ncustomField: "手加字段"\n')
    raw += '\n## 我的笔记\n这段不能丢。\n'
    fs.writeFileSync(abs, raw, 'utf8')
    // 内存还是旧内容，直接走 updateEntry；应 refreshRecord 后再写
    assert.ok(!b.vault.entry(r.path).summary || b.vault.entry(r.path).mtimeMs < fs.statSync(abs).mtimeMs)
    const upd = b.updateEntry({ title: '复核梗', usage: '工具改的用法' })
    assert.equal(upd.ok, true)
    const after = fs.readFileSync(abs, 'utf8')
    assert.ok(after.includes('customField: "手加字段"'), '未知 frontmatter 保留')
    assert.ok(after.includes('## 我的笔记') && after.includes('这段不能丢。'), '手写小节保留')
    assert.ok(after.includes('## 用法') && after.includes('工具改的用法'), '字段修改生效')
    b.close()
  } finally { env.cleanup() }
})

test('P2-2 keepReview：防抖窗口内手改候选的补充小节不丢，状态转 active', () => {
  const env = setup({ raw: { watchDebounceMs: 5000 } })
  try {
    const b = env.brain
    const cand = b.addCandidate({ title: '候选甲', reason: '测试' })
    const abs = path.join(b.vault.root, cand.path)
    fs.appendFileSync(abs, '\n## 我的补充\n候选里的手写内容。\n', 'utf8')
    const res = b.keepReview(cand.path)
    assert.equal(res.ok, true)
    const after = fs.readFileSync(abs, 'utf8')
    assert.ok(after.includes('## 我的补充') && after.includes('候选里的手写内容。'))
    assert.equal(b.vault.entry(cand.path).status, 'active')
    b.close()
  } finally { env.cleanup() }
})

test('P2-2 mergeReview：防抖窗口内外改目标条目，合并后目标手写小节保留', () => {
  const env = setup({ raw: { watchDebounceMs: 5000 } })
  try {
    const b = env.brain
    const target = b.addEntry({ title: '目标梗', summary: '目标释义' })
    const targetAbs = path.join(b.vault.root, target.path)
    fs.appendFileSync(targetAbs, '\n## 目标手写\n目标条目自己的笔记。\n', 'utf8')
    const cand = b.addCandidate({ title: '候选乙', reason: '测试' })
    // 让 review 的目标指向目标梗，便于 mergeReview 不传第二个参数
    const candRec = b.vault.entry(cand.path)
    candRec.review_target = '目标梗'
    b.vault.saveRecord(candRec, { human: false })
    const res = b.mergeReview(cand.path)
    assert.equal(res.ok, true, res.message)
    const after = fs.readFileSync(targetAbs, 'utf8')
    assert.ok(after.includes('## 目标手写') && after.includes('目标条目自己的笔记。'))
    assert.ok(b.vault.entry(target.path).aliases.includes('候选乙'))
    b.close()
  } finally { env.cleanup() }
})

test('P2-2 bumpHeatForText：防抖窗口内手改（human）后不加不存；locked 同样被保护', () => {
  const env = setup({ raw: { watchDebounceMs: 5000 } })
  try {
    const b = env.brain
    const imported = { summary: '机器导入释义', origin: '', usage: '', examples: [], aliases: [], keywords: [], tags: ['导入'], sources: [{ name: 'x', type: 'import', url: '', license: 'x' }] }
    assert.equal(b.ingest({ ...imported, title: '热度梗' }, { mode: 'import', now: new Date('2026-12-19T00:00:00Z') }).action, 'added')
    const rec = b.vault.locate('热度梗')
    const abs = path.join(b.vault.root, rec.path)
    const heatBefore = rec.heat
    fs.writeFileSync(abs, fs.readFileSync(abs, 'utf8').replace('机器导入释义', '主人刚手改的释义'), 'utf8')
    // 不 reconcile：内存旧、磁盘新且 human=true
    const touched = b.bumpHeatForText('热度梗', 1)
    assert.deepEqual(touched, [])
    const after = b.vault.locate('热度梗')
    assert.equal(after.heat, heatBefore)
    assert.equal(after.summary, '主人刚手改的释义')
    assert.equal(after.human, true)
    const disk = fs.readFileSync(abs, 'utf8')
    assert.ok(disk.includes('主人刚手改的释义'))

    // locked 条目：即便 human=false 也不加热度
    const r2 = b.ingest({ ...imported, title: '锁定热度' }, { mode: 'import', now: new Date('2026-12-19T00:00:00Z') })
    const rec2 = b.vault.locate('锁定热度')
    rec2.locked = true
    b.vault.saveRecord(rec2, { human: false })
    const heat2 = rec2.heat
    assert.deepEqual(b.bumpHeatForText('锁定热度', 1), [])
    assert.equal(b.vault.locate('锁定热度').heat, heat2)
    b.close()
  } finally { env.cleanup() }
})

// ---------- P3-1：未知 frontmatter 键 ----------

test('P3-1 未知 frontmatter：数字/中文开头的键保留，注释与列表行不被误判为键', () => {
  const md = [
    '---', 'title: 测试条目', 'summary: 释义', '2024Tag: 数字键的值', '中文字段: 中文键的值',
    'customField: 自定义值', 'customList:', '  - 一', '  - 二', 'locked: false', '---', '', '# 测试条目', '',
  ].join('\n')
  const rec = parseMarkdown(md, '测试条目.md')
  assert.equal(rec.title, '测试条目')
  assert.equal(rec.summary, '释义')
  assert.ok(rec._extraFrontmatter.includes('2024Tag: 数字键的值'), rec._extraFrontmatter)
  assert.ok(rec._extraFrontmatter.includes('中文字段: 中文键的值'), rec._extraFrontmatter)
  assert.ok(rec._extraFrontmatter.includes('customField: 自定义值'))
  assert.ok(rec._extraFrontmatter.includes('customList:') && rec._extraFrontmatter.includes('  - 二'))
  const rendered = renderMarkdown(rec)
  assert.ok(rendered.includes('2024Tag: 数字键的值'))
  assert.ok(rendered.includes('中文字段: 中文键的值'))
  assert.equal(parseMarkdown(rendered, '测试条目.md')._extraFrontmatter, rec._extraFrontmatter)

  const rec2 = parseMarkdown('---\ntitle: x\n# 注释: 不是键\n- 列表项\ncustomField: a\n---\n', 'x.md')
  assert.ok(rec2._extraFrontmatter.includes('customField: a'))
  assert.ok(!rec2._extraFrontmatter.includes('不是键'), rec2._extraFrontmatter)
  assert.ok(!rec2._extraFrontmatter.includes('列表项'), rec2._extraFrontmatter)
})

// ---------- P3-2：来源对象 URL 协议白名单 ----------

test('P3-2 normalizeSources：对象 url 只留 http(s)，非法协议清空；字符串分支不变', () => {
  const out = normalizeSources([
    { name: 'a', url: 'javascript:alert(1)' },
    { name: 'b', url: 'file:///C:/x' },
    { name: 'c', url: '//evil.example/x' },
    { name: 'd', url: '   ' },
    { name: 'e', url: 'https://ok.example/a' },
    { name: 'f', link: 'http://ok.example/b' },
    { name: 'g', url: 'HTTPS://OK.EXAMPLE/C' },
    'https://str.example/x', 'javascript:alert(2)',
  ])
  const byName = Object.fromEntries(out.map((s) => [s.name, s.url]))
  assert.equal(byName.a, '')
  assert.equal(byName.b, '')
  assert.equal(byName.c, '')
  assert.equal(byName.d, '')
  assert.equal(byName.e, 'https://ok.example/a')
  assert.equal(byName.f, 'http://ok.example/b')
  assert.equal(byName.g, 'HTTPS://OK.EXAMPLE/C')
  assert.ok(out.some((s) => s.url === 'https://str.example/x'))
  assert.ok(!out.some((s) => String(s.url).startsWith('javascript:')))
})

// ---------- P3-3：回收站恢复目标校验 ----------

test('P3-3 restoreTrash：from 被改成绝对路径/含 .. → 只能恢复到 vault 根内；合法相对路径保留', () => {
  const env = setup()
  try {
    const b = env.brain
    const root = path.resolve(b.vault.root)
    const forged = ['../outside/evil.md', 'sub/../../evil/x.md', 'E:\\evil\\x.md', '\\\\server\\share\\x.md']
    for (let i = 0; i < forged.length; i++) {
      const r = b.addEntry({ title: `越狱梗${i}`, summary: 'x' })
      const trash = b.vault.softDelete(r.path, { reason: 'test', by: 'owner' })
      const entry = b.vault.manifest.trash.find((t) => t.id === trash.id)
      entry.from = forged[i]
      const restored = b.vault.restoreTrash(trash.id)
      assert.ok(!restored.includes('..'), restored)
      assert.equal(path.isAbsolute(restored), false, restored)
      const abs = path.join(root, ...restored.split('/'))
      assert.ok(fs.existsSync(abs), abs)
      assert.ok(abs.startsWith(root + path.sep), abs)
      assert.equal(fs.existsSync(path.resolve(root, '..', 'outside', 'evil.md')), false)
      assert.equal(b.vault.entry(restored).locked, true)
    }
    // 合法相对路径：原样恢复
    const r = b.addEntry({ title: '合法恢复', summary: 'x' })
    const trash = b.vault.softDelete(r.path, { reason: 'test', by: 'owner' })
    b.vault.manifest.trash.find((t) => t.id === trash.id).from = '子目录/ok.md'
    const restored = b.vault.restoreTrash(trash.id)
    assert.equal(restored, '子目录/ok.md')
    assert.ok(fs.existsSync(path.join(root, '子目录', 'ok.md')))
    assert.equal(b.vault.entry(restored).locked, true)
    b.close()
  } finally { env.cleanup() }
})

// ---------- P3-4：百度热搜标题剥 HTML 标签；平台 adapter attribution 字段 ----------

test('P3-4 parseBaiduHot：<em>/<font> 高亮标签被剥掉，原有去重/字段不变', () => {
  const json = {
    success: true,
    data: { cards: [{ content: [
      { word: '<em>热词</em>甲', url: 'https://m.baidu.com/s?word=a', hotTag: '1' },
      { word: '<font color="red">热词</font>乙', url: 'https://m.baidu.com/s?word=b' },
      { word: '<em>热词</em>甲', url: 'https://m.baidu.com/s?word=dup' },
    ] }] },
  }
  const out = parseBaiduHot(json, 20)
  assert.equal(out.length, 2)
  assert.equal(out[0].term, '热词甲')
  assert.equal(out[1].term, '热词乙')
  assert.equal(out[0].url, 'https://m.baidu.com/s?word=a')
  assert.equal(createBuiltinAdapters().length, 3)
})

test('P3-4 runPlatform 记录 adapter attribution（返回值 + sources 状态 + sources.json 持久化）', async () => {
  const env = setup()
  try {
    const cfg = resolveConfig({ ...OFFLINE })
    const adapter = {
      id: 'attrSrc', label: '署名源', license: 'x', available: true,
      async fetchCandidates() { return { candidates: [], cursor: null, hasMore: false, attribution: '测试署名 notice' } },
    }
    const platform = { get: (id) => (id === 'attrSrc' ? adapter : null), list: () => [adapter] }
    const col = new Collector({
      brain: env.brain, cfg, stateDir: path.join(env.dataDir, 'state'), platform,
      now: () => new Date('2026-12-19T10:00:00Z'), sleep: async () => {},
    })
    const r = await col.runPlatform('attrSrc')
    assert.equal(r.ok, true)
    assert.equal(r.attribution, '测试署名 notice')
    assert.equal(col.sources['platform:attrSrc'].attribution, '测试署名 notice')
    assert.equal(col.sources['platform:attrSrc'].lastResult.attribution, '测试署名 notice')
    const saved = JSON.parse(fs.readFileSync(path.join(env.dataDir, 'state', 'sources.json'), 'utf8'))
    assert.equal(saved.sources['platform:attrSrc'].attribution, '测试署名 notice')
    assert.equal(saved.sources['platform:attrSrc'].lastResult.attribution, '测试署名 notice')
    env.brain.close()
  } finally { env.cleanup() }
})
