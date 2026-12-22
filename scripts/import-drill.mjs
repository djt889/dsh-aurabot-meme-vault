// 导入演练：只读复制官方 V2 JSON 与 V1 SQLite 到 tmp/，在 tmp/drill-* 里跑真实 importLegacy。
// 不打印任何条目正文或标题清单；只输出计数、耗时与通用示例查询。
// 用法：MV_OFFICIAL_JSON=<meme-wiki.json> MV_V1_DB=<memes.db> node scripts/import-drill.mjs [--keep]
import fs from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { resolveConfig } from '../lib/config.mjs'
import { Brain } from '../lib/brain.mjs'
import { listMdFiles } from '../lib/vault.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = path.join(ROOT, 'tmp')
const KEEP = process.argv.includes('--keep')
const OFFICIAL_SRC = process.env.MV_OFFICIAL_JSON || ''
const V1_SRC = process.env.MV_V1_DB || ''
if (!OFFICIAL_SRC || !V1_SRC) throw new Error('请用环境变量 MV_OFFICIAL_JSON 和 MV_V1_DB 指定两个源文件')

function rmTarget(p) {
  const abs = path.resolve(p)
  if (!abs.startsWith(TMP + path.sep) && abs !== TMP) throw new Error('拒绝删除 tmp 之外的路径: ' + abs)
  fs.rmSync(abs, { recursive: true, force: true })
}
function walk(dir, acc = { files: 0, dirs: 0, bytes: 0 }) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) { acc.dirs++; walk(p, acc) } else if (e.isFile()) { acc.files++; acc.bytes += fs.statSync(p).size }
  }
  return acc
}
function summarizeSourceStats() {
  const raw = JSON.parse(fs.readFileSync(OFFICIAL_SRC, 'utf8'))
  const entries = Array.isArray(raw.entries) ? raw.entries : []
  const bySource = {}
  let aliases = 0, keywords = 0, tags = 0, maxUpdatedAt = ''
  const titleSet = new Set()
  for (const e of entries) {
    bySource[e.source || '(empty)'] = (bySource[e.source || '(empty)'] || 0) + 1
    if (Array.isArray(e.aliases)) aliases += e.aliases.length
    if (Array.isArray(e.keywords)) keywords += e.keywords.length
    if (Array.isArray(e.tags)) tags += e.tags.length
    if (e.title) titleSet.add(e.title)
    if (e.updatedAt && e.updatedAt > maxUpdatedAt) maxUpdatedAt = e.updatedAt
  }
  const db = new DatabaseSync(V1_SRC, { readOnly: true })
  let rows = 0, manual = 0, v1Distinct = 0, v1Aliases = 0
  try {
    rows = db.prepare('SELECT COUNT(*) AS c FROM memes').get().c
    manual = db.prepare('SELECT COUNT(*) AS c FROM memes WHERE manual != 0').get().c
    v1Distinct = db.prepare('SELECT COUNT(DISTINCT title) AS c FROM memes').get().c
    for (const r of db.prepare('SELECT aliases FROM memes').iterate()) {
      const s = String(r.aliases || '').trim(); if (s) v1Aliases += s.split(/[,，;；、|\n]+/).filter(Boolean).length
    }
  } finally { db.close() }
  return {
    official: { fileBytes: fs.statSync(OFFICIAL_SRC).size, topKeys: Object.keys(raw), version: raw.version ?? null, entries: entries.length, uniqueTitles: titleSet.size, bySource, aliases, keywords, tags, maxUpdatedAt },
    v1: { fileBytes: fs.statSync(V1_SRC).size, rows, distinctTitles: v1Distinct, manual, aliases: v1Aliases },
  }
}

fs.mkdirSync(TMP, { recursive: true })
const officialCopy = path.join(TMP, 'meme-wiki.json')
const v1Copy = path.join(TMP, 'memes.db')
const drillVault = path.join(TMP, 'drill-vault')
const drillData = path.join(TMP, 'drill-data')
for (const p of [officialCopy, v1Copy, v1Copy + '-wal', v1Copy + '-shm', drillVault, drillData]) rmTarget(p)
fs.copyFileSync(OFFICIAL_SRC, officialCopy)
fs.copyFileSync(V1_SRC, v1Copy)
for (const suffix of ['-wal', '-shm']) if (fs.existsSync(V1_SRC + suffix)) fs.copyFileSync(V1_SRC + suffix, v1Copy + suffix)

const sourceStats = summarizeSourceStats()
console.log('[source]', JSON.stringify(sourceStats))

const cfg = resolveConfig({
  vaultPath: drillVault, indexCache: true,
  officialJsonPath: officialCopy, v1DbPath: v1Copy,
  cnmemeEnabled: false, biliHotEnabled: false, biliSuggestEnabled: false, tiebaHotEnabled: false, moegirlEnabled: false, llmEnabled: false, groupTermsEnabled: false,
})
const log = () => {}
const brain = new Brain({ root: drillVault, dataDir: drillData, cfg, log })
const tInit = performance.now()
brain.init()
const initMs = performance.now() - tInit
console.log(`[init] ${initMs.toFixed(1)} ms, vault records ${brain.vault.records.size}`)
const t0 = performance.now()
const info = await brain.importLegacy({ officialJsonPath: officialCopy, v1DbPath: v1Copy, now: new Date() })
const importMs = performance.now() - t0
console.log('[import]', JSON.stringify(info.stats))
console.log(`[import] wall ${importMs.toFixed(0)} ms`)

const stats = brain.stats()
const review = brain.reviewList()
const reasons = { similar: 0, aliasConflict: 0, other: 0 }
let withTarget = 0
for (const r of review.entries) {
  if (/^疑似与|疑似重复|相似/.test(r.review_reason)) reasons.similar++
  else if (r.review_reason.includes('别名冲突')) reasons.aliasConflict++
  else reasons.other++
  if (r.review_target) withTarget++
}
const sourceNames = {}, sourceTypes = {}, sourceCountDist = {}
let withV1 = 0, withOfficial = 0, both = 0, multiSource = 0, manualHuman = 0, lockedCount = 0
for (const rec of brain.vault.records.values()) {
  const names = new Set(); const types = new Set()
  for (const s of rec.sources || []) { if (s.name) { names.add(s.name); sourceNames[s.name] = (sourceNames[s.name] || 0) + 1 } if (s.type) { types.add(s.type); sourceTypes[s.type] = (sourceTypes[s.type] || 0) + 1 } }
  const k = String((rec.sources || []).length); sourceCountDist[k] = (sourceCountDist[k] || 0) + 1
  if ((rec.sources || []).length > 1) multiSource++
  const hasV1 = (rec.sources || []).some((s) => s.type === 'v1' || s.type === 'v1-manual')
  const hasOf = (rec.sources || []).some((s) => s.type === 'cnmeme' || s.type === 'official-import')
  if (hasV1) withV1++; if (hasOf) withOfficial++; if (hasV1 && hasOf) both++
  if (rec.human) manualHuman++; if (rec.locked) lockedCount++
}
const mdFiles = listMdFiles(drillVault)
const sizeAll = walk(drillVault)
const sizeMeta = walk(path.join(drillVault, '.meme-vault'))
const sizeTrash = walk(path.join(drillVault, '.trash'))
const qLookup = brain.lookupLocal('哈基米', 3)
const qSearch = brain.searchEntries({ q: 'hjm', limit: 5 })
const qSearch2 = brain.searchEntries({ q: '鸡你太美', limit: 3 })
const indexStats = { patterns: brain.vault.index?.patterns?.length || 0, grams: brain.vault.index?.gramIndex?.size || 0, paths: brain.vault.index?.patternToPaths?.size || 0 }
const stateFiles = fs.existsSync(path.join(drillData, 'state')) ? fs.readdirSync(path.join(drillData, 'state')) : []
const out = {
  generatedAt: new Date().toISOString(),
  sourceStats, initMs: Math.round(initMs), importMs: Math.round(importMs),
  importStats: info.stats, brainStats: stats,
  review: { total: review.entries.length, withTarget, reasons, conflicts: review.conflicts.length },
  sources: { names: sourceNames, types: sourceTypes, countDist: sourceCountDist, multiSource, withV1, withOfficial, both },
  records: { human: manualHuman, locked: lockedCount, mdFiles: mdFiles.length },
  vaultSize: { all: sizeAll, meta: sizeMeta, trash: sizeTrash },
  index: indexStats, stateFiles,
  checks: { lookupHits: qLookup.length, lookupTop: qLookup[0]?.title || '', searchHits: qSearch.total, searchTop: qSearch.items?.[0]?.title || '', search2Hits: qSearch2.total },
  // 第二次导入应直接 skipped（幂等）
  secondRun: await brain.importLegacy({ officialJsonPath: officialCopy, v1DbPath: v1Copy }),
}
out.secondRun = { skipped: !!out.secondRun.skipped, done: !!out.secondRun.done }
fs.writeFileSync(path.join(TMP, 'import-stats.json'), JSON.stringify(out, null, 2), 'utf8')
console.log('[summary]', JSON.stringify({ stats, review: out.review, sources: out.sources, size: out.vaultSize, checks: out.checks, index: indexStats, stateFiles, secondRun: out.secondRun }))
brain.close()

if (!KEEP) {
  for (const p of [officialCopy, v1Copy, v1Copy + '-wal', v1Copy + '-shm', drillVault, drillData]) rmTarget(p)
  console.log('[cleanup] removed copied sources, drill-vault, drill-data (kept tmp/import-stats.json)')
} else {
  console.log('[keep] drill-vault & drill-data kept for benchmark')
}
