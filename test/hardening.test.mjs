import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { setup } from './helpers.mjs'
import { parseMarkdown, renderMarkdown } from '../lib/frontmatter.mjs'
import { buildIndex, searchIndex, scanMessage } from '../lib/search.mjs'
import { buildAho } from '../lib/aho.mjs'
import { foldVariants } from '../lib/terms.mjs'
import { createPanelServer } from '../lib/panel.mjs'

// ---------- F1 / F2 / F6：手改内容保留、写前复核、正文转义 ----------

test('F1 手改保护：同步、updateEntry、keepReview、mergeReview 都不丢未知 frontmatter、preamble 与自定义小节', () => {
  const env = setup({ raw: { watchDebounceMs: 5000 } })
  try {
    const b = env.brain
    const r = b.addEntry({ title: '哈基米', summary: '原始释义', aliases: '哈吉米' })
    const abs = path.join(b.vault.root, r.path)
    let raw = fs.readFileSync(abs, 'utf8')
    raw = raw.replace(/^---\n/, '---\ncustomField: "主人自加的值"\ncustomList:\n  - 一\n  - 二\n')
    raw = raw.replace('# 哈基米\n\n', '# 哈基米\n\n这是我自己在标题下面写的一段话。\n\n')
    raw += '\n## 我的笔记\n这里是我自己的笔记，机器不许删。\n- 要点 A\n'
    fs.writeFileSync(abs, raw, 'utf8')
    // 绕过 fs.watch 防抖直接对账，让内存认识手改并标 human=true
    b.reconcileNow()
    assert.equal(b.vault.locate('哈基米').human, true)

    // 1) 同步：官方式更新只并集别名/来源；手改的原样保留，正文差异进冲突卡
    const synced = b.ingest({ title: '哈基米', summary: '机器新释义，不应覆盖手改', aliases: ['哈基米米'], keywords: [], tags: [], sources: [{ name: 'sync', type: 'sync', url: '', license: 'x' }], updated: '2026-12-19', first_seen: '2026-12-18' }, { mode: 'sync', now: new Date('2026-12-19T10:00:00Z') })
    assert.equal(synced.action, 'protected')
    let after = fs.readFileSync(abs, 'utf8')
    assert.ok(after.includes('customField: "主人自加的值"'), '未知 frontmatter 字段保留')
    assert.ok(after.includes('customList:') && after.includes('  - 二'), '未知 frontmatter 的块状子行保留')
    assert.ok(after.includes('## 我的笔记') && after.includes('这里是我自己的笔记，机器不许删。') && after.includes('- 要点 A'), '自定义小节与列表保留')
    assert.ok(after.includes('这是我自己在标题下面写的一段话。'), '标题后的 preamble 保留')
    assert.ok(after.includes('原始释义') && !after.includes('机器新释义，不应覆盖手改'), '手改释义不被覆盖')
    assert.ok(b.vault.locate('哈基米').aliases.includes('哈基米米'), '别名并集写入')
    assert.ok(b.conflicts.some((c) => c.path === r.path && c.type === 'sync-conflict'), '正文有差异应生成冲突卡')

    // 2) 主人工具改字段（updateEntry）：extras 仍在
    const upd = b.updateEntry({ title: '哈基米', usage: '主人通过工具改的用法' })
    assert.equal(upd.ok, true)
    after = fs.readFileSync(abs, 'utf8')
    assert.ok(after.includes('## 用法') && after.includes('主人通过工具改的用法'))
    assert.ok(after.includes('customField: "主人自加的值"') && after.includes('## 我的笔记') && after.includes('这是我自己在标题下面写的一段话。'), 'updateEntry 后 extras 保留')

    // 3) 审核候选手加笔记后 keepReview：extras 仍在
    const cand = b.addCandidate({ title: '审核候选', reason: '测试' })
    const candAbs = path.join(b.vault.root, cand.path)
    fs.appendFileSync(candAbs, '\n## 我的补充\n候选条目里也有自己的笔记。\n', 'utf8')
    b.reconcileNow()
    assert.equal(b.keepReview(cand.path).ok, true)
    let candText = fs.readFileSync(candAbs, 'utf8')
    assert.ok(candText.includes('## 我的补充') && candText.includes('候选条目里也有自己的笔记。'), 'keepReview 保留自定义小节')

    // 4) mergeReview 合并进目标：目标自己的 extras 仍在
    const merged = b.mergeReview(cand.path, '哈基米')
    assert.equal(merged.ok, true)
    after = fs.readFileSync(abs, 'utf8')
    assert.ok(after.includes('customField: "主人自加的值"') && after.includes('## 我的笔记') && after.includes('这是我自己在标题下面写的一段话。'), 'mergeReview 后目标的 extras 保留')
    assert.ok(after.includes('审核候选'), '合并进别名')
    // 重新冷读也不重复不丢失
    b.reconcileNow()
    const reloaded = parseMarkdown(fs.readFileSync(abs, 'utf8'), r.path)
    assert.equal((reloaded._extraSections || []).filter((s) => s.name === '我的笔记').length, 1)
    assert.equal(reloaded.summary, '原始释义')
    b.close()
  } finally { env.cleanup() }
})

test('F2 写前复核：fs.watch 防抖窗口内手改后 10ms 内 sync，手改保留、别名并集且有冲突卡', () => {
  const env = setup({ raw: { watchDebounceMs: 5000 } })
  try {
    const b = env.brain
    const r = b.addEntry({ title: '绝绝子', summary: '初始机器释义', aliases: '绝绝紫' })
    const abs = path.join(b.vault.root, r.path)
    const md = fs.readFileSync(abs, 'utf8')
    fs.writeFileSync(abs, md.replace('初始机器释义', '主人刚刚手改的释义，没有等 watch 防抖'), 'utf8')
    // 内存里仍是旧内容；不等 watch、不调用 reconcileNow，立即同步
    assert.equal(b.vault.locate('绝绝子').summary, '初始机器释义')
    const t0 = Date.now()
    const out = b.ingest({ title: '绝绝子', summary: '来自同步源的新释义', aliases: ['绝绝子子'], keywords: [], tags: [], sources: [{ name: 'sync2', type: 'sync', url: '', license: 'x' }], updated: '2026-12-19', first_seen: '2026-12-18' }, { mode: 'sync', now: new Date('2026-12-19T10:00:00Z') })
    assert.ok(Date.now() - t0 < 1000, '同步不应等 watch 防抖')
    assert.equal(out.action, 'protected')
    const after = fs.readFileSync(abs, 'utf8')
    assert.ok(after.includes('主人刚刚手改的释义，没有等 watch 防抖'), '手改不被旧内存覆盖')
    assert.ok(!after.includes('来自同步源的新释义'), '机器新释义不覆盖手改')
    const rec = b.vault.locate('绝绝子')
    assert.equal(rec.summary, '主人刚刚手改的释义，没有等 watch 防抖')
    assert.equal(rec.human, true)
    assert.ok(rec.aliases.includes('绝绝子子'), '受保护页仍并集别名')
    assert.ok(rec.aliases.includes('绝绝紫'), '原有别名保留')
    assert.ok(after.includes('绝绝子子'))
    assert.ok(b.conflicts.some((c) => c.path === r.path && c.type === 'sync-conflict'), '有正文差异要出冲突卡')
    b.close()
  } finally { env.cleanup() }
})

test('F6 正文转义：释义/自定义小节里独立成行的 ## 出处、## 用法 不被重解析成小节', () => {
  const record = {
    title: '测试梗', summary: '第一行\n## 出处\n这不是出处小节，是释义里的引用', origin: '真出处', usage: '', examples: [], related: [],
    _preamble: '开头我自己写的\n## 用法\n这也不是用法小节', _extraSections: [{ name: '我的笔记', lines: '笔记里也有\n## 出处\n这一行不是出处小节' }], _extraFrontmatter: 'customField: keep-me',
  }
  const md = renderMarkdown(record)
  assert.ok(md.includes('\\## 出处'), '渲染时转义')
  const back = parseMarkdown(md, 'c/测试梗.md')
  assert.equal(back.summary, record.summary)
  assert.equal(back.origin, '真出处')
  assert.equal(back.usage, '')
  assert.equal(back._preamble, record._preamble)
  const sec = back._extraSections.find((s) => s.name === '我的笔记')
  assert.ok(sec && sec.lines.includes('## 出处') && sec.lines.includes('这一行不是出处小节'))
  assert.equal(back._extraFrontmatter, 'customField: keep-me')
  // 输出稳定：再渲染一次不应叠加转义
  assert.equal(renderMarkdown(back), md)
})

// ---------- F3 / F4 / F5：搜索、简繁、Aho ----------

test('F3 短键搜索：bigram 剪枝不再漏掉编辑距离命中', () => {
  const mk = (title) => ({ path: title + '.md', title, summary: '', aliases: [], keywords: [], tags: [], related: [], status: 'active', heat: 1, updated: '2026-12-19' })
  const index = buildIndex([mk('abx'), mk('axc')])
  const titles = searchIndex(index, 'abc', { limit: 5 }).map((h) => h.record.title)
  assert.ok(titles.includes('abx'), JSON.stringify(titles))
  assert.ok(titles.includes('axc'), JSON.stringify(titles))
})

test('F4 简繁表：罷 → 罢（不再错映射成「了」）', () => {
  assert.equal(foldVariants('罷'), '罢')
  assert.equal(foldVariants('罷工'), '罢工')
})

test('F5 Aho 按码点统一遍历命中扩展区汉字；addEntry 拒绝 titleKey 为空的标题', () => {
  const ac = buildAho(['𠀀梗', '哈基米'])
  const hits = ac.scan('这是𠀀梗呀')
  assert.ok(hits.some((h) => h.pattern === '𠀀梗'), JSON.stringify(hits.map((h) => h.pattern)))
  assert.ok(ac.scan('哈基米').some((h) => h.pattern === '哈基米'))
  const mk = (title) => ({ path: title + '.md', title, summary: '', aliases: [], keywords: [], tags: [], related: [], status: 'active', heat: 1, updated: '2026-12-19' })
  const index = buildIndex([mk('𠀀梗'), mk('哈基米')])
  const found = scanMessage(index, '这是𠀀梗呀').map((h) => h.record.title)
  assert.deepEqual(found, ['𠀀梗'])
  const env = setup()
  try {
    const r = env.brain.addEntry({ title: '。。。', summary: '只有标点' })
    assert.equal(r.ok, false)
    assert.match(r.message, /标题/)
    assert.equal(env.brain.vault.records.size, 0)
    assert.equal(env.brain.addEntry({ title: '正常标题', summary: 'x' }).ok, true)
  } finally { env.cleanup() }
})

// ---------- F7：面板 Host / Origin / Sec-Fetch-Site / CSP / 413 ----------

function rawRequest(port, { method = 'GET', path: pathname = '/', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: { ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}), ...headers } }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

test('F7 面板加固：frame-ancestors 仅本机、Host 白名单、Origin/Sec-Fetch-Site 校验、>64KB 返回 413', async () => {
  const env = setup()
  const token = 'f7-token-' + 'x'.repeat(24)
  const server = createPanelServer(env.brain, { token })
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const goodOrigin = `http://127.0.0.1:${port}`
    // 1) CSP frame-ancestors 只放行本机回环（控制台侧栏内嵌），不放行任意外站
    const page = await rawRequest(port, { headers: { Host: `127.0.0.1:${port}` } })
    assert.equal(page.status, 200)
    const fa = String(page.headers['content-security-policy']).match(/frame-ancestors ([^;]+)/)
    assert.ok(fa, '必须声明 frame-ancestors')
    assert.deepEqual(fa[1].trim().split(/\s+/).sort(), ["'self'", 'http://127.0.0.1:*', 'http://localhost:*'])
    // 2) Host 白名单
    assert.equal((await rawRequest(port, { path: '/api/stats', headers: { Host: 'evil.example' } })).status, 403)
    assert.equal((await rawRequest(port, { path: '/api/stats', headers: { Host: `127.0.0.1:${port + 1}` } })).status, 403)
    assert.equal((await rawRequest(port, { path: '/api/stats', headers: { Host: `localhost:${port}` } })).status, 200)
    assert.equal((await rawRequest(port, { path: '/api/stats', headers: { Host: `127.0.0.1:${port}` } })).status, 200)
    // 3) 写操作 Origin / Sec-Fetch-Site 校验（令牌正确也不行）
    const body = JSON.stringify({ term: '不存在的词' })
    const baseHeaders = { 'x-mv-token': token, 'content-type': 'application/json' }
    const crossOrigin = await rawRequest(port, { method: 'POST', path: '/api/group-terms/promote', headers: { ...baseHeaders, Host: `127.0.0.1:${port}`, Origin: 'http://evil.example' }, body })
    assert.equal(crossOrigin.status, 403)
    assert.equal(JSON.parse(crossOrigin.text).ok, false)
    const nullOrigin = await rawRequest(port, { method: 'POST', path: '/api/group-terms/promote', headers: { ...baseHeaders, Host: `127.0.0.1:${port}`, Origin: 'null' }, body })
    assert.equal(nullOrigin.status, 403)
    const crossSite = await rawRequest(port, { method: 'POST', path: '/api/group-terms/promote', headers: { ...baseHeaders, Host: `127.0.0.1:${port}`, 'Sec-Fetch-Site': 'cross-site' }, body })
    assert.equal(crossSite.status, 403)
    const otherPortOrigin = await rawRequest(port, { method: 'POST', path: '/api/group-terms/promote', headers: { ...baseHeaders, Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port + 1}` }, body })
    assert.equal(otherPortOrigin.status, 403)
    const sameOrigin = await rawRequest(port, { method: 'POST', path: '/api/group-terms/promote', headers: { ...baseHeaders, Host: `127.0.0.1:${port}`, Origin: goodOrigin, 'Sec-Fetch-Site': 'same-origin' }, body })
    assert.equal(sameOrigin.status, 200)
    assert.equal(JSON.parse(sameOrigin.text).ok, false, '同源但词条不存在 → 业务层 ok:false（不是 403）')
    // 4) 超过 64KB → 413（且服务仍能正常响应后续请求）
    const big = JSON.stringify({ term: 'x', pad: 'a'.repeat(70 * 1024) })
    const tooBig = await rawRequest(port, { method: 'POST', path: '/api/group-terms/promote', headers: { ...baseHeaders, Host: `127.0.0.1:${port}`, Origin: goodOrigin }, body: big })
    assert.equal(tooBig.status, 413)
    assert.equal(JSON.parse(tooBig.text).ok, false)
    assert.equal((await rawRequest(port, { path: '/api/stats', headers: { Host: `127.0.0.1:${port}` } })).status, 200)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    env.cleanup()
  }
})
