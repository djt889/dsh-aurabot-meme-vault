import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setup, reopen, mkTmp } from './helpers.mjs'
import { listMdFiles } from '../lib/vault.mjs'

function makeOfficial(file) {
  const entries = [
    { title: '哈基米', summary: '官方释义：指可爱的小猫咪。', aliases: ['哈吉米', '唐言唐语', '共享别名'], keywords: ['hjm', '小猫'], tags: ['萌宠'], source: 'cloud', updatedAt: '2026-12-18T08:00:00+00:00', slug: 'hajimi', id: '1' },
    { title: '鸡你太美', summary: '官方释义：练习生梗。', aliases: ['只因你太美', '共享别名'], keywords: ['jntm'], tags: ['鬼畜'], source: 'cloud', updatedAt: '2026-12-17T08:00:00+00:00', slug: 'jntm', id: '2' },
    { title: '爱数学锐锐', summary: '官方释义：锐锐梗。', aliases: [], keywords: [], tags: [], source: 'cloud', updatedAt: '2026-12-16T08:00:00+00:00', slug: 'a', id: '3' },
    { title: '旧手工条目', summary: '手工梗', aliases: ['旧别名'], keywords: [], tags: ['手工'], source: 'manual', updatedAt: '', id: '4' },
  ]
  fs.writeFileSync(file, JSON.stringify({ version: 1, entries }), 'utf8')
}

function makeV1(file) {
  const db = new DatabaseSync(file)
  try {
    db.exec('CREATE TABLE memes (title TEXT, slug TEXT, tags TEXT, usage TEXT, origin TEXT, other TEXT, summary TEXT, aliases TEXT, manual INTEGER)')
    const ins = db.prepare('INSERT INTO memes (title, slug, tags, usage, origin, other, summary, aliases, manual) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    ins.run('哈基米', 'hajimi', 'auto-collector', 'V1 旧释义', '旧出处：来自 V1', '', 'V1 旧释义', '', 0)
    ins.run('唐言唐语', '', 'auto-collector', '唐言唐语释义', '', '', '唐言唐语释义', '', 0)
    ins.run('只因你太美', '', 'auto-collector', '只因你太美释义', '', '', '只因你太美释义', '', 0)
    ins.run('鸡你胎没', '', 'auto-collector', '错字版释义', '', '', '错字版释义', '', 0)
    ins.run('哈鸡米', '', 'auto-collector', '形近版释义', '', '', '形近版释义', '', 0)
    ins.run('全新梗', '', 'auto-collector', 'V1 独有全新梗', '', '', 'V1 独有全新梗', '', 0)
    ins.run('共享别名', '', 'auto-collector', '共享别名释义', '', '', '共享别名释义', '', 0)
    ins.run('旧手工条目', '', 'auto-collector', '旧手工条目的旧释义', '', '', '旧手工条目的旧释义', '', 1)
  } finally { db.close() }
}

test('首次导入：官方 + V1 样本全链路（精确/别名/相似/别名冲突/新条目）与幂等', async () => {
  const dir = mkTmp('mv-import-')
  const env = setup({ dir })
  try {
    const officialFile = path.join(dir, 'meme-wiki.json')
    const dbFile = path.join(dir, 'memes.db')
    makeOfficial(officialFile); makeV1(dbFile)
    const info = await env.brain.importLegacy({ officialJsonPath: officialFile, v1DbPath: dbFile, now: new Date('2026-12-19T00:00:00Z') })
    assert.equal(info.done, true)
    const s = info.stats
    assert.equal(s.official.count, 4)
    assert.equal(s.v1.count, 8)
    assert.equal(s.addedActive, 5, JSON.stringify(s))
    assert.equal(s.addedReview, 3, JSON.stringify(s))
    // 精确命中 V1 旧条目 3 条有新增信息（哈基米/只因你太美/旧手工条目）→ merged；
    // 唐言唐语（别名命中）要补的 V1 来源与 auto-collector 标签已随首条 V1 记录并入同一目标 → duplicate（无新信息，不写盘）。
    assert.equal(s.merged, 3, JSON.stringify(s))
    assert.equal(s.duplicates, 1)
    assert.equal(s.total, 8)
    assert.equal(s.active, 5); assert.equal(s.review, 3); assert.equal(s.stale, 0)
    assert.equal(s.official.maxUpdatedAt, '2026-12-18T08:00:00+00:00')
    assert.equal(s.protected, 0)
    // 状态文件与幂等
    assert.ok(fs.existsSync(path.join(env.dataDir, 'state', 'import.json')))
    const again = await env.brain.importLegacy({ officialJsonPath: officialFile, v1DbPath: dbFile })
    assert.equal(again.skipped, true)
    assert.equal(env.brain.vault.records.size, 8)
    // 合并内容：保留官方正文、补齐 V1 出处与来源
    const ha = env.brain.vault.locate('哈基米')
    assert.equal(ha.summary, '官方释义：指可爱的小猫咪。')
    assert.equal(ha.origin, '旧出处：来自 V1')
    assert.ok(ha.sources.some((x) => x.type === 'cnmeme') && ha.sources.some((x) => x.type === 'v1'))
    assert.ok(ha.aliases.includes('唐言唐语'))
    // 别名命中并入：唐言唐语 不单独成条，且目标已带 V1 来源与标签
    assert.equal(env.brain.vault.records.size, 8)
    assert.ok(ha.tags.includes('auto-collector'))
    const belief = env.brain.vault.locate('鸡你太美')
    assert.ok(belief.sources.some((x) => x.type === 'v1'), '只因你太美(V1) 应作为别名并入 鸡你太美')
    // 相似 review 带目标与原因
    const typo = env.brain.vault.locate('鸡你胎没')
    assert.equal(typo.status, 'review')
    assert.equal(typo.review_target, '鸡你太美')
    assert.match(typo.review_reason, /疑似与「鸡你太美」重复/)
    const near = env.brain.vault.locate('哈鸡米')
    assert.equal(near.status, 'review'); assert.equal(near.review_target, '哈基米')
    // 别名冲突 → review
    const conflict = env.brain.vault.locate('共享别名')
    assert.equal(conflict.status, 'review')
    assert.match(conflict.review_reason, /别名冲突/)
    assert.ok(env.brain.vault.locate('全新梗'))
    // 文件数量与主页
    const mdFiles = listMdFiles(env.brain.vault.root)
    assert.equal(mdFiles.length, 8, '每条记录对应一个 .md 文件，无重复条目')
    // 重启后状态一致、缓存生效
    env.brain.close()
    const b2 = reopen(env)
    assert.equal(b2.vault.records.size, 8)
    assert.equal(b2.vault.loadStats.parsed, 0)
    assert.equal(b2.vault.loadStats.cacheHits, 8)
    assert.equal(b2.importInfo.done, true)
    b2.close()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('首次导入：两个源都不存在时不标 done、不抛错；损坏 JSON 记错误', async () => {
  const env = setup()
  try {
    const miss = await env.brain.importLegacy({ officialJsonPath: path.join(env.dir, '无.json'), v1DbPath: path.join(env.dir, '无.db') })
    assert.equal(miss.done, false)
    assert.equal(env.brain.vault.records.size, 0)
    const bad = path.join(env.dir, 'bad.json'); fs.writeFileSync(bad, '{not json', 'utf8')
    const info = await env.brain.importLegacy({ officialJsonPath: bad, v1DbPath: path.join(env.dir, '无.db') })
    assert.equal(info.done, false)
    assert.match(info.stats.official.error, /JSON|Unexpected|property|token/i)
  } finally { env.cleanup() }
})

test('官方标题保留：官方条目标题恰好是别的官方条目的别名/关键词时仍各自成条；V1 行按别名补并', async () => {
  const dir = mkTmp('mv-import2-')
  const env = setup({ dir })
  try {
    const officialFile = path.join(dir, 'meme-wiki.json')
    const entries = [
      { title: '甲梗', summary: '甲的释义', aliases: ['乙梗', '戊词'], keywords: ['丙词'], tags: [], source: 'cloud', updatedAt: '2026-12-18T00:00:00+00:00' },
      { title: '乙梗', summary: '乙自己的释义', aliases: [], keywords: [], tags: [], source: 'cloud', updatedAt: '2026-12-18T00:00:01+00:00' },
      { title: '丙词', summary: '丙自己的释义', aliases: [], keywords: [], tags: [], source: 'cloud', updatedAt: '2026-12-18T00:00:02+00:00' },
      { title: '丁梗', summary: '丁的释义', aliases: ['乙梗'], keywords: [], tags: [], source: 'cloud', updatedAt: '2026-12-18T00:00:03+00:00' },
    ]
    fs.writeFileSync(officialFile, JSON.stringify({ version: 2, entries }), 'utf8')
    const dbFile = path.join(dir, 'memes.db')
    const db = new DatabaseSync(dbFile)
    try {
      db.exec('CREATE TABLE memes (title TEXT, slug TEXT, tags TEXT, usage TEXT, origin TEXT, other TEXT, summary TEXT, aliases TEXT, manual INTEGER)')
      const ins = db.prepare('INSERT INTO memes (title, slug, tags, usage, origin, other, summary, aliases, manual) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      ins.run('乙梗', '', 'auto-collector', '乙自己的释义', '', '', '乙自己的释义', '', 2)
      ins.run('戊词', '', 'auto-collector', '戊词旧释义', '旧出处', '', '戊词旧释义', '', 0)
    } finally { db.close() }
    const info = await env.brain.importLegacy({ officialJsonPath: officialFile, v1DbPath: dbFile, now: new Date('2026-12-19T00:00:00Z') })
    const s = info.stats
    assert.equal(s.official.count, 4); assert.equal(s.v1.count, 2)
    assert.equal(s.addedActive, 4, '4 条官方条目必须各自成条，不被别名/关键词吞并：' + JSON.stringify(s))
    assert.equal(s.total, 4)
    assert.equal(env.brain.vault.locate('甲梗').summary, '甲的释义')
    assert.equal(env.brain.vault.locate('乙梗').summary, '乙自己的释义', '乙梗 自己的正文不能被 甲梗 的别名归并覆盖')
    assert.equal(env.brain.vault.locate('丙词').summary, '丙自己的释义')
    assert.equal(env.brain.vault.locate('丁梗').summary, '丁的释义')
    assert.equal(env.brain.vault.records.size, 4)
    // V1 行 戊词（不是官方标题，但唯一命中 甲梗 的别名/关键词）→ 并入 甲梗 并带 V1 来源
    const jia = env.brain.vault.locate('甲梗')
    assert.ok(jia.sources.some((x) => x.type === 'v1'))
    assert.ok(jia.aliases.includes('戊词'))
    assert.equal(jia.summary, '甲的释义')
    // V1 行 乙梗（精确命中官方标题）→ 并入官方 乙梗 自己，而非甲梗
    const yi = env.brain.vault.locate('乙梗')
    assert.ok(yi.sources.some((x) => x.type === 'v1' || x.type === 'v1-manual'), 'V1 的乙梗（manual=2）应并入官方 乙梗 自己')
    assert.equal(yi.sources.filter((x) => x.type === 'v1' || x.type === 'v1-manual').length, 1)
    assert.ok(!yi.aliases.includes('甲梗') && yi.summary === '乙自己的释义')
    // manual 非 0（V1 实际为 2）识别为手工来源
    const mappedManual = (await import('../lib/importer.mjs')).mapV1Row({ title: '测试行', summary: 's', manual: 2 }, new Date().toISOString())
    assert.equal(mappedManual.sources[0].type, 'v1-manual')
    assert.match(mappedManual.sources[0].license, /manual 非 0/)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('同步更新：模块条目覆盖正文、热度 +0.5、别名并集；重复同步不写盘', () => {
  const env = setup()
  try {
    const b = env.brain
    const now = new Date('2026-12-19T00:00:00Z')
    const first = b.ingest({ title: '测试梗', summary: '版本一', aliases: ['别名一'], keywords: ['kw1'], tags: ['t1'], sources: [{ name: 'cnmeme.wiki', type: 'cnmeme', url: 'https://cnmeme.wiki/entry/x' }], updated: '2026-12-18', first_seen: '2026-12-18', heat: 1 }, { mode: 'sync', now })
    assert.equal(first.action, 'added')
    const rec0 = b.vault.locate('测试梗')
    assert.equal(rec0.human, false)
    const res = b.ingest({ title: '测试梗', summary: '版本二', aliases: ['别名二'], keywords: ['kw2'], tags: ['t2'], sources: [{ name: 'cnmeme.wiki', type: 'cnmeme', url: 'https://cnmeme.wiki/entry/x' }], updated: '2026-12-19', first_seen: '2026-12-18', heat: 1 }, { mode: 'sync', now: new Date('2026-12-19T03:00:00Z') })
    assert.equal(res.action, 'updated')
    const rec = b.vault.locate('测试梗')
    assert.equal(rec.summary, '版本二')
    assert.equal(rec.updated, '2026-12-19')
    assert.equal(rec.heat, 1.5)
    assert.deepEqual(rec.aliases.sort(), ['别名一', '别名二'].sort())
    assert.ok(rec.keywords.includes('kw1') && rec.keywords.includes('kw2'))
    assert.ok(rec.tags.includes('t1') && rec.tags.includes('t2'))
    assert.equal(rec.human, false)
    // 同内容再同步 → duplicate，不重复加热度
    const dup = b.ingest({ title: '测试梗', summary: '版本二', aliases: ['别名二'], keywords: ['kw2'], tags: ['t2'], sources: [{ name: 'cnmeme.wiki', type: 'cnmeme', url: 'https://cnmeme.wiki/entry/x' }], updated: '2026-12-19', first_seen: '2026-12-18', heat: 1 }, { mode: 'sync', now: new Date('2026-12-19T04:00:00Z') })
    assert.equal(dup.action, 'duplicate')
    assert.equal(b.vault.locate('测试梗').heat, 1.5)
  } finally { env.cleanup() }
})

test('手改保护：human 条目同步只并集 aliases/sources，正文不动，差异写冲突卡且去重', async () => {
  const env = setup()
  try {
    const b = env.brain
    const t0 = new Date('2026-12-19T00:00:00Z')
    b.ingest({ title: '受保护梗', summary: '机器原文', aliases: ['旧别名'], keywords: ['kw'], tags: ['t'], sources: [{ name: 'cnmeme.wiki', type: 'cnmeme', url: 'https://cnmeme.wiki/entry/a' }], updated: '2026-12-18', first_seen: '2026-12-18' }, { mode: 'sync', now: t0 })
    const rec = b.vault.locate('受保护梗')
    const file = path.join(b.vault.root, rec.path)
    // 主人在编辑器里重写释义/用法
    const md = fs.readFileSync(file, 'utf8').replace('机器原文', '主人重写的正文').replace('## 用法\n', '## 用法\n主人的用法说明\n')
    fs.writeFileSync(file, md, 'utf8')
    const stats = b.reconcileNow()
    assert.ok(stats.changed >= 1)
    assert.equal(b.vault.locate('受保护梗').human, true)
    // 同步新正文 + 新别名 + 新来源
    const res = b.ingest({ title: '受保护梗', summary: '机器新正文', aliases: ['新别名'], keywords: ['新kw'], tags: ['新t'], sources: [{ name: 'cnmeme.wiki', type: 'cnmeme', url: 'https://cnmeme.wiki/entry/a' }, { name: '新来源', type: 'new', url: 'https://example.com/x' }], updated: '2026-12-19', first_seen: '2026-12-18' }, { mode: 'sync', now: t0 })
    assert.equal(res.action, 'protected')
    assert.equal(res.conflict, true)
    const after = b.vault.locate('受保护梗')
    assert.match(after.summary, /主人重写的正文/)
    assert.ok(!after.summary.includes('机器新正文'))
    assert.match(after.usage, /主人的用法说明/)
    assert.ok(after.aliases.includes('新别名'), '受保护页仍应并集 aliases')
    assert.ok(after.sources.some((s) => s.name === '新来源'), '受保护页仍应并集 sources')
    assert.ok(!after.keywords.includes('新kw'), 'keywords 不在受保护同步范围')
    assert.equal(after.human, true)
    assert.equal(b.reviewList().conflicts.length, 1)
    const c = b.reviewList().conflicts[0]
    assert.equal(c.type, 'sync-conflict'); assert.equal(c.title, '受保护梗'); assert.equal(c.path, rec.path); assert.match(c.incoming.summary, /机器新正文/)
    assert.ok(fs.existsSync(path.join(b.vault.metaDir, 'review.json')))
    // 内容不变的再次同步：不再重复叠加冲突
    const res2 = b.ingest({ title: '受保护梗', summary: '机器新正文', aliases: ['新别名'], keywords: ['新kw'], tags: ['新t'], sources: [{ name: 'cnmeme.wiki', type: 'cnmeme', url: 'https://cnmeme.wiki/entry/a' }, { name: '新来源', type: 'new', url: 'https://example.com/x' }], updated: '2026-12-19', first_seen: '2026-12-18' }, { mode: 'sync', now: t0 })
    assert.equal(res2.action, 'protected')
    assert.equal(res2.conflict, false)
    assert.equal(b.reviewList().conflicts.length, 1)
    assert.equal(b.dismissConflict(c.id).ok, true)
    assert.equal(b.reviewList().conflicts[0].read, true)
    assert.equal(b.stats().conflicts, 0)
    // 重启后冲突仍在
    b.close()
    const b2 = reopen(env)
    assert.equal(b2.reviewList().conflicts.length, 1)
    assert.equal(b2.vault.locate('受保护梗').human, true)
    b2.close()
  } finally { env.cleanup() }
})

test('归并边界：简繁/大小写/空格同一标题键；新别名冲突进 review；相似只进 review 不自动合并', () => {
  const env = setup()
  try {
    const b = env.brain
    const imp = { summary: '正文', aliases: [], keywords: [], tags: [], sources: [] }
    assert.equal(b.ingest({ ...imp, title: '哈基米' }).action, 'added')
    assert.equal(b.ingest({ ...imp, title: ' 哈 基 米 ' }).action, 'duplicate')
    // 繁体字折叠后与简体标题同一键
    assert.equal(b.ingest({ ...imp, title: '測試梗' }).action, 'added')
    assert.equal(b.ingest({ ...imp, title: '测试梗' }).action, 'duplicate')
    // 雞→鸡 后「哈鸡米」与「哈基米」差一个字：作为形近候选进 review，不自动合并
    const sim = b.ingest({ ...imp, title: '哈雞米' })
    assert.equal(sim.action, 'review')
    assert.equal(sim.target, '哈基米')
    assert.equal(b.vault.locate('哈基米').summary, '正文')
    assert.equal(b.vault.records.size, 3)
    const beforeAlias = b.vault.records.size
    // 别名：唯一 owner 自动并
    b.ingest({ ...imp, title: '甲梗', aliases: ['共享词'] })
    const aliasHit = b.ingest({ ...imp, title: '共享词', sources: [{ name: 'v1', type: 'v1', url: '' }] })
    assert.equal(aliasHit.action, 'merged')
    assert.equal(aliasHit.title, '甲梗')
    assert.ok(b.vault.locate('甲梗').sources.some((s) => s.name === 'v1'))
    assert.equal(b.vault.records.size, beforeAlias + 1)
    // 再建一个把「共享词」作为别名的条目；之后同名词入站 → 别名冲突 review
    b.ingest({ ...imp, title: '乙梗', aliases: ['共享词'] })
    const r = b.ingest({ ...imp, title: '共享词' })
    assert.equal(r.action, 'review')
    assert.match(r.reason, /别名冲突：该标题是 2 条已有梗的别名/)
    // 新词（无相似）正常新建；再次入站同内容 → duplicate
    const alias = b.ingest({ ...imp, title: '甲梗的别名', summary: 'V1 独有' })
    assert.equal(alias.action, 'added')
    const merged = b.ingest({ ...imp, title: '甲梗的别名', aliases: [], summary: 'V1 独有' }, { mode: 'import' })
    assert.equal(merged.action, 'duplicate')
    assert.equal(b.vault.locate('甲梗的别名').status, 'active')
  } finally { env.cleanup() }
})
