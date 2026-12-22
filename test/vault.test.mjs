import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { setup, reopen, mkTmp } from './helpers.mjs'
import { parseFrontmatter, parseMarkdown, renderMarkdown, toList, mergeUnique, mergeSources } from '../lib/frontmatter.mjs'
import { Vault, safeFileName, relativeVaultPath, resolveVaultRoot } from '../lib/vault.mjs'

test('frontmatter: 官方条目迁移格式可往返解析（含官方式别名/关键词/标签/来源）', () => {
  const record = {
    title: '哈基米', aliases: ['哈吉米', '哈基米米'], keywords: ['hjm', '小猫咪'], tags: ['萌宠', '鬼畜'], sources: [{ name: 'cnmeme.wiki', type: 'cnmeme', url: 'https://cnmeme.wiki/entry/x', license: 'x', fetched_at: '2026-12-19T00:00:00.000Z' }],
    first_seen: '2026-12-01', updated: '2026-12-19', heat: 2.5, status: 'active', locked: false, review_target: '', review_reason: '', slug: 'hjm', id: '',
    summary: '可爱的小猫。', origin: '网络', usage: '夸人', examples: ['哈基米哈基米'], related: ['猫'],
  }
  const md = renderMarkdown(record)
  assert.ok(md.includes('title: "哈基米"'))
  assert.ok(md.includes('## 出处'))
  const back = parseMarkdown(md, 'h/哈基米.md')
  assert.equal(back.title, '哈基米')
  assert.deepEqual(back.aliases, record.aliases)
  assert.deepEqual(back.keywords, record.keywords)
  assert.deepEqual(back.tags, record.tags)
  assert.equal(back.heat, 2.5)
  assert.equal(back.sources[0].url, record.sources[0].url)
  assert.deepEqual(back.examples, record.examples)
  assert.deepEqual(back.related, record.related)
  assert.equal(back.summary, record.summary)
  assert.ok(!('summary' in parseFrontmatter(md).data), '首页正文不重复写 summary 字段')
})

test('frontmatter: 宽容解析手写 YAML 子集；toList/merge 辅助', () => {
  const raw = '---\ntitle: 测试\nstatus: review\nheat: 1\nlocked: true\naliases: [甲, 乙]\nkeywords: 关键词一, 关键词二\ntags:\n  - 标签1\n  - 标签2\nsources:\n  - name: 手工\n    type: manual\n    url: https://example.com/a\n    license: 主人手工录入\n---\n# 测试\n\n## 释义\n手写释义\n'
  const fm = parseFrontmatter(raw)
  assert.equal(fm.data.title, '测试')
  assert.equal(fm.data.locked, true)
  assert.deepEqual(fm.data.aliases, ['甲', '乙'])
  assert.deepEqual(fm.data.tags, ['标签1', '标签2'])
  assert.equal(fm.data.sources[0].name, '手工')
  const rec = parseMarkdown(raw, 'c/测试.md')
  assert.equal(rec.summary, '手写释义')
  assert.equal(rec.status, 'review')
  assert.ok(Array.isArray(toList('a, b，c d')))
  assert.deepEqual(mergeUnique(['a', 'b'], ['b', 'c']), ['a', 'b', 'c'])
  assert.equal(mergeSources([{ name: 'a', url: 'u' }], [{ name: 'a', url: 'u' }]).length, 1)
})

test('vault: 目录规范、安全文件名与根目录解析', () => {
  assert.equal(relativeVaultPath('哈基米'), 'h/哈基米.md')
  assert.equal(relativeVaultPath('yyds'), 'y/yyds.md')
  assert.ok(!/[\\/:*?"<>|]/.test(safeFileName('a/b\\c:d*e?f"g<h>i|j')))
  assert.ok(safeFileName('...').length > 0)
  assert.equal(resolveVaultRoot({ vaultPath: 'D:\\x\\vault', dataDir: 'C:\\data' }), 'D:\\x\\vault')
  assert.ok(resolveVaultRoot({ vaultPath: '', dataDir: 'C:\\data' }).endsWith(path.join('data', 'vault')))
})

test('vault: 新建、缓存重开、冷重开与外部人工编辑保护', () => {
  const env = setup({ raw: { watchDebounceMs: 50 } })
  try {
    const r = env.brain.addEntry({ title: '哈基米', summary: '第一版机器可读释义。', aliases: '哈吉米', tags: '萌宠' })
    assert.equal(r.ok, true)
    const file = path.join(env.brain.vault.root, r.path)
    const md = fs.readFileSync(file, 'utf8')
    assert.equal(path.relative(env.brain.vault.root, file), path.join('h', '哈基米.md'))
    assert.ok(md.includes('## 释义') && md.includes('第一版机器可读释义。'))
    env.brain.close()

    const warm = reopen(env)
    assert.equal(warm.vault.loadStats.parsed, 0)
    assert.equal(warm.vault.loadStats.cacheHits, 1)
    assert.equal(warm.vault.entry('h/哈基米.md').summary, '第一版机器可读释义。')
    assert.equal(warm.vault.entry('h/哈基米.md').human, true)
    warm.close()

    const cold = new Vault({ root: env.brain.vault.root, indexCache: false })
    const stats = cold.load()
    assert.equal(stats.parsed, 1); assert.equal(stats.cacheHits, 0)

    const warm2 = reopen(env)
    const before = warm2.vault.entry('h/哈基米.md')
    assert.equal(before.summary, '第一版机器可读释义。')
    // 模拟主人在编辑器里改正文（运行中的进程先加载旧内容，再用对账发现变化；文件大小与 mtime 变化）
    fs.writeFileSync(file, md.replace('第一版机器可读释义。', '主人手动改过的释义，带更多细节。'), 'utf8')
    const rec = warm2.reconcileNow()
    assert.ok(rec.changed + rec.added >= 1, JSON.stringify(rec))
    const after = warm2.vault.entry('h/哈基米.md')
    assert.equal(after.summary, '主人手动改过的释义，带更多细节。')
    assert.equal(after.human, true)
    warm2.close()
  } finally { env.cleanup() }
})

test('vault: 外部改名（同哈希）保留记录；删文件进回收站可恢复；恢复后 locked', () => {
  const env = setup()
  try {
    const r = env.brain.addEntry({ title: '哈基米', summary: '原始释义' })
    env.brain.close()
    const vaultRoot = env.brain.vault.root
    const oldAbs = path.join(vaultRoot, r.path)
    const newRel = 'h/被主人改名的文件.md'
    fs.mkdirSync(path.dirname(path.join(vaultRoot, newRel)), { recursive: true })
    fs.renameSync(oldAbs, path.join(vaultRoot, newRel))
    const b = reopen(env)
    assert.ok(b.vault.records.has(newRel))
    assert.ok(!b.vault.records.has(r.path))
    assert.equal(b.vault.records.get(newRel).title, '哈基米')
    assert.equal(b.vault.locate('哈基米').path, newRel)
    fs.unlinkSync(path.join(vaultRoot, newRel))
    const stats = b.reconcileNow()
    assert.ok(stats.trashAdded >= 1)
    assert.equal(b.vault.records.size, 0)
    assert.equal(b.vault.trashList().length, 1)
    // 经 Brain 恢复（定位 trash id）
    const trash = b.vault.trashList()[0]
    const res = b.restoreEntry({ id: trash.id })
    assert.equal(res.ok, true)
    const restored = b.vault.locate('哈基米')
    assert.ok(restored)
    assert.equal(restored.locked, true)
    assert.equal(restored.human, true)
    assert.equal(b.vault.trashList().length, 0)
    assert.match(b.composeInjection('今天又看到哈基米了'), /哈基米/)
    b.close()
  } finally { env.cleanup() }
})

test('vault: fs.watch 真实热加载（防抖）+ 新增文件自动进内存索引', async () => {
  const env = setup({ raw: { watchDebounceMs: 60, groupTermsEnabled: false } })
  try {
    const got = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('fs.watch 超时未触发')), 5000)
      env.brain.startWatching((stats) => { clearTimeout(timer); resolve(stats) })
    })
    const dir = path.join(env.brain.vault.root, 'x')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, '手动笔记.md'), '---\ntitle: 手动笔记\ntags: [手写]\n---\n# 手动笔记\n\n## 释义\n这是主人在编辑器里直接写的条目。\n', 'utf8')
    const stats = await got
    assert.ok(stats.added >= 1, JSON.stringify(stats))
    assert.ok(env.brain.vault.locate('手动笔记'))
    assert.ok(env.brain.searchEntries({ q: '手动笔记' }).total >= 1)
    assert.match(env.brain.lookupLocal('手动笔记')[0].summary, /编辑器里直接写的条目/)
    env.brain.close()
  } finally { env.cleanup() }
})
