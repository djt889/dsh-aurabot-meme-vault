import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeTerm, compactTerm, toPinyinInitials, diceSimilarity, editDistance, scoreKeyMatch, indexKey, foldVariants, sha1 } from '../lib/terms.mjs'
import { buildAho } from '../lib/aho.mjs'
import { buildIndex, searchIndex, scanMessage } from '../lib/search.mjs'

function rec(title, extra = {}) {
  return { title, summary: '', origin: '', usage: '', aliases: [], keywords: [], tags: [], examples: [], related: [], sources: [], heat: 1, status: 'active', updated: '2026-12-01', first_seen: '2026-12-01', locked: false, human: false, ...extra, path: extra.path || `x/${title}.md` }
}

test('terms: 简繁折叠、规范化、紧凑键', () => {
  assert.equal(foldVariants('哈基米'), '哈基米')
  assert.ok(foldVariants('雞').includes('鸡'))
  assert.equal(normalizeTerm('  ＨＪＭ！ '), 'hjm')
  assert.equal(compactTerm(' 哈基米！！ '), '哈基米')
  assert.equal(compactTerm('ABC-123'), 'abc123')
})

test('terms: 拼音首字母', () => {
  assert.equal(toPinyinInitials('哈基米'), 'hjm')
  assert.equal(toPinyinInitials('鸡你太美'), 'jntm')
  assert.equal(toPinyinInitials('yyds'), 'yyds')
})

test('terms: dice 与编辑距离', () => {
  assert.equal(diceSimilarity('abc', 'abc'), 1)
  assert.equal(diceSimilarity('鸡你太美', '鸡你胎没'), 1 / 3)
  assert.equal(editDistance('哈基米', '哈吉米'), 1)
  assert.equal(editDistance('鸡你太美', '鸡你太妹', 3), 1)
})

test('terms: 官方打分权重常量', () => {
  assert.equal(scoreKeyMatch(indexKey('哈基米'), indexKey('哈基米')), 10000)
  const s = scoreKeyMatch(indexKey('hjm'), indexKey('哈基米'))
  assert.ok(s >= 1800 && s < 2400, String(s))
  const t = scoreKeyMatch(indexKey('鸡你胎没'), indexKey('鸡你太美'))
  assert.ok(t >= 1800 && t < 2400, String(t))
  assert.equal(scoreKeyMatch(indexKey('hjm'), indexKey('鸡你太美')), 0)
  assert.ok(scoreKeyMatch(indexKey('你太'), indexKey('鸡你太美')) >= 2400)
  assert.ok(sha1('a').startsWith('86f7e437f'))
})

test('aho: 重叠、前缀后缀与后模式输出', () => {
  const ac = buildAho(['哈基米', '基米', '米哈', 'yyds'])
  const hits = ac.scan('哈基米哈基米 yyds')
  const pats = hits.map((h) => h.pattern)
  assert.ok(pats.includes('哈基米') && pats.includes('基米') && pats.includes('yyds'))
  assert.equal(hits.filter((h) => h.pattern === '哈基米').length, 2)
  assert.ok(hits.some((h) => h.pattern === '米哈' && h.start === 2))
  assert.equal(ac.scan('普通文本').length, 0)
})

test('search: 标题 > 别名 > 关键词 > 摘要；拼音/错字/模糊', () => {
  const index = buildIndex([
    rec('哈基米', { summary: '这是鸡你太美的摘要' }),
    rec('鸡你太美', { aliases: ['只因你太美'], keywords: ['jntm', '练习生'], heat: 5 }),
    rec('抽象', { summary: '一种互联网表达方式' }),
    rec('潘周聃', { status: 'stale' }),
  ])
  assert.equal(searchIndex(index, '哈基米')[0].record.title, '哈基米')
  assert.equal(searchIndex(index, 'hjm')[0].record.title, '哈基米')
  assert.equal(searchIndex(index, 'jntm')[0].record.title, '鸡你太美')
  assert.equal(searchIndex(index, '只因你太美')[0].record.title, '鸡你太美')
  assert.equal(searchIndex(index, '鸡你胎没')[0].record.title, '鸡你太美')
  assert.equal(searchIndex(index, '互联网表达')[0].record.title, '抽象')
  const stale = searchIndex(index, '潘周聃')[0]
  assert.equal(stale.record.status, 'stale')
  assert.ok(stale.score < 10000)
  assert.equal(searchIndex(index, '完全不存在的词zzzz').length, 0)
})

test('scanMessage: 最长匹配边界与评分', () => {
  const index = buildIndex([rec('哈基米'), rec('基米', { status: 'review' }), rec('yyds', { heat: 30 }), rec('抽象', { status: 'stale' })])
  const hits = scanMessage(index, '今天看到一个哈基米，真的yyds，太抽象了！')
  const titles = hits.map((h) => h.record.title)
  assert.ok(titles.includes('哈基米'))
  assert.ok(titles.includes('yyds'))
  assert.ok(titles.includes('抽象'))
  assert.ok(hits.some((h) => h.record.title === '哈基米' && h.matched.includes('哈基米')))
  // 英文词必须整词边界：yydsabc 不应命中 yyds
  assert.equal(scanMessage(index, 'yydsabc').length, 0)
  assert.equal(scanMessage(index, '').length, 0)
  // 最多返回 max 条
  assert.ok(scanMessage(index, '哈基米 yyds 抽象', { max: 1 }).length <= 1)
})
