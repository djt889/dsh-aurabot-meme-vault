// 1.6.0 只留 cnmeme 与梗词典：清单正确、--apply 进回收站、受保护默认不删、删后不重建、CLI dry-run 只读。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { setup, reopen } from './helpers.mjs'
import { planPrune, applyPrune } from '../scripts/prune-sources.mjs'

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'prune-sources.mjs')
const src = (type) => [{ name: type, type, url: '', license: 'x' }]
const entry = (title, type) => ({ title, summary: `${title}的释义`, aliases: [], keywords: [], tags: [], sources: src(type), updated: '2026-12-18', first_seen: '2026-12-18', heat: 1 })

function seed(b) {
  const now = new Date('2026-12-19T00:00:00Z')
  for (const [t, type] of [['网站梗甲', 'cnmeme'], ['词典梗乙', 'platform:memeDict'], ['旧库梗丙', 'v1'], ['梗吧梗丁', 'geng8'], ['锁定梗戊', 'v1']]) {
    assert.notEqual(b.ingest(entry(t, type), { mode: 'import', now }).action, 'skipped', t)
  }
  const geng = b.vault.locate('梗吧梗丁'); geng.status = 'review'; b.vault.saveRecord(geng)
  const locked = b.vault.locate('锁定梗戊'); locked.locked = true; b.vault.saveRecord(locked)
}

test('planPrune：只留 cnmeme/梗词典，human/locked 单列', () => {
  const recs = [
    { path: 'a.md', title: 'A', status: 'active', sources: [{ type: 'cnmeme' }, { type: 'v1' }] },
    { path: 'b.md', title: 'B', status: 'review', sources: [{ type: 'platform:memeDict' }] },
    { path: 'c.md', title: 'C', status: 'stale', sources: [{ type: 'v1' }] },
    { path: 'd.md', title: 'D', status: 'review', sources: [] },
    { path: 'e.md', title: 'E', status: 'active', sources: [{ type: 'geng8' }], human: true },
    { path: 'f.md', title: 'F', status: 'active', sources: [{ type: 'v1' }], locked: true },
  ]
  const p = planPrune(recs)
  assert.equal(p.keep, 2)
  assert.deepEqual(p.remove.map((x) => x.path), ['c.md', 'd.md'])
  assert.deepEqual(p.protectedList.map((x) => x.path), ['e.md', 'f.md'])
  assert.deepEqual(p.remove[0].sources, ['v1'])
  assert.deepEqual(planPrune(recs, { includeProtected: true }).remove.map((x) => x.path), ['c.md', 'd.md', 'e.md', 'f.md'])
})

test('applyPrune：非保留来源进回收站，locked 默认保留，删后同名不再重建', () => {
  const env = setup()
  try {
    const b = env.brain
    seed(b)
    const r = applyPrune(b)
    assert.equal(r.moved, 2)
    assert.deepEqual(r.plan.protectedList.map((x) => x.title), ['锁定梗戊'])
    const trashed = b.vault.trashList().map((t) => t.title).sort()
    assert.deepEqual(trashed, ['旧库梗丙', '梗吧梗丁'].sort())
    assert.ok(b.vault.trashList().every((t) => t.reason === 'prune-sources'))
    for (const t of ['网站梗甲', '词典梗乙', '锁定梗戊']) assert.ok(b.vault.locate(t), t)
    for (const t of ['旧库梗丙', '梗吧梗丁']) assert.equal(b.vault.locate(t), null, t)
    // 1.4.0 回收站的词不再重建
    assert.deepEqual(b.ingest(entry('旧库梗丙', 'v1'), { mode: 'sync' }), { action: 'skipped', reason: 'trashed' })
    assert.deepEqual(b.ingest(entry('梗吧梗丁', 'geng8'), { mode: 'sync' }), { action: 'skipped', reason: 'trashed' })
    // 重开后依然在回收站、依然不重建
    b.close()
    const b2 = reopen(env)
    assert.equal(b2.vault.locate('旧库梗丙'), null)
    assert.deepEqual(b2.ingest(entry('旧库梗丙', 'v1'), { mode: 'sync' }), { action: 'skipped', reason: 'trashed' })
    // --include-protected 才删受保护的
    const r2 = applyPrune(b2, { includeProtected: true })
    assert.equal(r2.moved, 1)
    assert.equal(b2.vault.locate('锁定梗戊'), null)
    assert.ok(b2.vault.locate('网站梗甲') && b2.vault.locate('词典梗乙'))
    b2.close()
  } finally { env.cleanup() }
})

test('CLI：默认 dry-run 只读并打印条数；--apply 真删', () => {
  const env = setup()
  try {
    seed(env.brain)
    env.brain.close()
    const vault = path.join(env.dataDir, 'vault')
    const manifest = path.join(vault, '.meme-vault', 'manifest.json')
    const before = fs.readFileSync(manifest, 'utf8')
    const jsonOut = path.join(env.dir, 'plan.json')
    const out = execFileSync(process.execPath, [SCRIPT, '--vault', vault, '--json', jsonOut], { encoding: 'utf8' })
    assert.match(out, /\[dry-run\]/)
    assert.match(out, /将删 2 条/)
    assert.match(out, /受保护（human\/locked）1 条/)
    assert.match(out, /旧库梗丙/)
    assert.equal(fs.readFileSync(manifest, 'utf8'), before, 'dry-run 不改 manifest')
    assert.equal(JSON.parse(fs.readFileSync(jsonOut, 'utf8')).remove.length, 2)
    const out2 = execFileSync(process.execPath, [SCRIPT, '--vault', vault, '--apply'], { encoding: 'utf8' })
    assert.match(out2, /移进回收站 2 条/)
    const b = reopen(env)
    assert.equal(b.vault.trashList().length, 2)
    assert.equal(b.vault.locate('旧库梗丙'), null)
    b.close()
  } finally { env.cleanup() }
})
