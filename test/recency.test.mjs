import test from 'node:test'
import assert from 'node:assert/strict'
import { buildIndex, searchIndex, scanMessage, recencyOf } from '../lib/search.mjs'
import { resolveConfig, DEFAULTS } from '../lib/config.mjs'

function rec(title, extra = {}) {
  return { title, summary: '', aliases: [], keywords: [], tags: [], sources: [], heat: 1, status: 'active', updated: '2026-01-01', first_seen: '2026-01-01', locked: false, ...extra, path: extra.path || `x/${title}.md` }
}
const NOW = new Date('2026-12-23T12:00:00')
const R = { ...resolveConfig({}).recency, now: NOW }

test('recency: 配置默认开、权重有上限、关掉即 0', () => {
  assert.equal(DEFAULTS.recencyEnabled, true)
  assert.deepEqual(resolveConfig({}).recency, { weight: 0.3, halfLifeDays: 7 })
  assert.equal(resolveConfig({ recencyWeight: 5 }).recency.weight, 0.3)
  assert.equal(resolveConfig({ recencyEnabled: false }).recency.weight, 0)
  assert.equal(recencyOf(rec('a'), null), 0)
  assert.equal(recencyOf(rec('a', { first_seen: '' , updated: '' }), R), 0)
  const fresh = recencyOf(rec('a', { first_seen: '2026-12-23' }), R)
  const week = recencyOf(rec('a', { first_seen: '2026-12-16' }), R)
  assert.ok(fresh > 0.28 && fresh <= 0.3, String(fresh))
  assert.ok(Math.abs(week - fresh / 2) < 0.01, String(week))
  // first_seen 缺失时退回 updated
  assert.ok(recencyOf(rec('a', { first_seen: '', updated: '2026-12-23' }), R) > 0.28)
})

test('recency: scanMessage 同长度命中里新梗优先，但压不过更长的老梗', () => {
  const index = buildIndex([
    rec('老梗', { heat: 29 }),
    rec('新梗', { first_seen: '2026-12-22', heat: 0 }),
    rec('很老的长梗', { heat: 0 }),
  ])
  const off = scanMessage(index, '老梗和新梗', { recency: null }).map((h) => h.record.title)
  assert.deepEqual(off, ['老梗', '新梗'], '关掉时按热度')
  const on = scanMessage(index, '老梗和新梗', { recency: R }).map((h) => h.record.title)
  assert.deepEqual(on, ['新梗', '老梗'], '开启时新梗排前')
  const long = scanMessage(index, '新梗遇上很老的长梗', { recency: R }).map((h) => h.record.title)
  assert.equal(long[0], '很老的长梗', '匹配更长的老梗不被新梗挤下去')
})

test('recency: searchIndex 精确命中的过气老梗仍压过模糊命中的新梗', () => {
  const index = buildIndex([
    rec('哈基米', { status: 'stale' }),
    rec('哈基米南北绿豆', { first_seen: '2026-12-23' }),
  ])
  const hits = searchIndex(index, '哈基米', { recency: R })
  assert.equal(hits[0].record.title, '哈基米')
  // 同档（都是精确别名命中）时新梗在前
  const index2 = buildIndex([
    rec('曼波', { aliases: ['mambo'] }),
    rec('曼波新版', { aliases: ['mambo'], first_seen: '2026-12-23' }),
  ])
  assert.equal(searchIndex(index2, 'mambo', { recency: null })[0].record.title, '曼波')
  assert.equal(searchIndex(index2, 'mambo', { recency: R })[0].record.title, '曼波新版')
})
