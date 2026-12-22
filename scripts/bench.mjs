// 基准：在 import-drill.mjs --keep 生成的 tmp/drill-vault 上测冷/温启动、查询、AC 扫描与内存。
import fs from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { resolveConfig } from '../lib/config.mjs'
import { Vault, listMdFiles } from '../lib/vault.mjs'
import { Brain } from '../lib/brain.mjs'
import { searchIndex, scanMessage } from '../lib/search.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = path.join(ROOT, 'tmp')
const vaultPath = path.join(TMP, 'drill-vault')
const dataDir = path.join(TMP, 'drill-data')
if (!fs.existsSync(vaultPath)) { console.log('缺少 tmp/drill-vault，请先运行 node scripts/import-drill.mjs --keep'); process.exit(1) }
const OUT = { generatedAt: new Date().toISOString(), vaultPath, records: 0, memoryMb: {}, timingsMs: {}, queries: {}, aho: {}, notes: [] }
const mb = (n) => Math.round((n / 1048576) * 10) / 10
function mem(label) { const m = process.memoryUsage(); OUT.memoryMb[label] = { heapUsed: mb(m.heapUsed), heapTotal: mb(m.heapTotal), rss: mb(m.rss), external: mb(m.external) }; return m }
function time(fn, reps = 1) {
  const t0 = performance.now(); let last
  for (let i = 0; i < reps; i++) last = fn(i)
  const ms = performance.now() - t0
  return { totalMs: ms, avgMs: ms / reps, last }
}
function pct(sorted, p) { return sorted[Math.max(0, Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p)))] }
function dist(times) { const s = [...times].sort((a, b) => a - b); return { avg: s.reduce((a, b) => a + b, 0) / s.length, med: pct(s, 0.5), p95: pct(s, 0.95), max: s[s.length - 1], min: s[0] } }
const r4 = (x) => Math.round(x * 10000) / 10000

mem('before')
// 预热：Web 进程里第一次导入/查询已执行过；这里先简单读取一遍文件系统元数据。
const meta = fs.statSync(path.join(vaultPath, '.meme-vault', 'index.json'))
OUT.indexJsonBytes = meta.size
OUT.manifestBytes = fs.statSync(path.join(vaultPath, '.meme-vault', 'manifest.json')).size
OUT.mdFiles = listMdFiles(vaultPath).length

// 冷启动①：完全关闭索引缓存，从 Markdown 重解析
{
  const v = new Vault({ root: vaultPath, indexCache: false, log: () => {} })
  const t = time(() => v.load())
  OUT.timingsMs.coldVaultLoadNoCache = r4(t.totalMs)
  OUT.coldLoadStats = { ...v.loadStats, patterns: v.index?.patterns?.length || 0, grams: v.index?.gramIndex?.size || 0 }
  OUT.records = v.records.size
  v.close?.()
}
// 温启动①：带 index.json 缓存
{
  const v = new Vault({ root: vaultPath, indexCache: true, log: () => {} })
  const t = time(() => v.load())
  OUT.timingsMs.warmVaultLoadCache = r4(t.totalMs)
  OUT.warmLoadStats = { ...v.loadStats, cacheHits: v.loadStats.cacheHits, parsed: v.loadStats.parsed, patterns: v.index?.patterns?.length || 0, grams: v.index?.gramIndex?.size || 0 }
  OUT.records2 = v.records.size
  v.close?.()
}
// 温启动②：完整 Brain.init（含 _rebuildMaps 相似索引）
const cfg = resolveConfig({ vaultPath, indexCache: true, cnmemeEnabled: false, biliHotEnabled: false, biliSuggestEnabled: false, tiebaHotEnabled: false, moegirlEnabled: false, llmEnabled: false, groupTermsEnabled: false })
const brain = new Brain({ root: vaultPath, dataDir: dataDir, cfg, log: () => {} })
{
  const t = time(() => brain.init())
  OUT.timingsMs.warmBrainInit = r4(t.totalMs)
}
mem('afterInit')
const idx = brain.vault.index
OUT.records = brain.vault.records.size
OUT.index = { patterns: idx.patterns?.length || 0, grams: idx.gramIndex?.size || 0, paths: idx.byPath?.size || 0, summaryCompact: idx.summaryCompact?.size || 0, simIndex: brain.simIndex ? (brain.simIndex.tokens?.size ?? brain.simIndex.size ?? null) : null }
OUT.statuses = brain.stats()

// 查询基准：warm 后每个查询 20 次预热 + 100 次计时
const queries = ['哈基米', 'hjm', '鸡你太美', 'xswl', 'yyds', '抽象']
for (const q of queries) {
  for (let i = 0; i < 20; i++) searchIndex(idx, q, { limit: 4 })
  const samples = []
  let hits = 0
  for (let i = 0; i < 100; i++) { const t0 = performance.now(); const r = searchIndex(idx, q, { limit: 4 }); samples.push(performance.now() - t0); hits = r.length }
  const d = dist(samples)
  OUT.queries[q] = { hits, avgMs: r4(d.avg), medMs: r4(d.med), p95Ms: r4(d.p95), maxMs: r4(d.max) }
}
// 工具入口 lookupLocal（含对象映射）
{
  const samples = []
  for (let i = 0; i < 100; i++) { const t0 = performance.now(); brain.lookupLocal('哈基米', 4); samples.push(performance.now() - t0) }
  const d = dist(samples)
  OUT.queries['lookupLocal(哈基米)'] = { avgMs: r4(d.avg), medMs: r4(d.med), p95Ms: r4(d.p95), maxMs: r4(d.max) }
}
// AC 扫描：典型 QQ 群聊口语句（约 55 字，含已知热梗与普通词）
const msg1 = '家人们谁懂啊，今天又刷到哈基米了，还说只因你太美，笑死我了，yyds 鸡你太美 抽象 真抽象'
const hits1 = scanMessage(idx, msg1, { max: 4 })
OUT.aho.typen = { textLen: [...msg1].length, hitTitles: hits1.map((h) => h.record.title), hitCount: hits1.length }
{
  for (let i = 0; i < 50; i++) scanMessage(idx, msg1, { max: 4 })
  const samples = []
  for (let i = 0; i < 1000; i++) { const t0 = performance.now(); scanMessage(idx, msg1, { max: 4 }); samples.push(performance.now() - t0) }
  const d = dist(samples)
  OUT.aho.typical = { reps: 1000, avgMs: r4(d.avg), medMs: r4(d.med), p95Ms: r4(d.p95), maxMs: r4(d.max), minMs: r4(d.min) }
}
// 长文本（50-100+ 字）10 条
const longTexts = []
for (let i = 0; i < 10; i++) longTexts.push(`今天在群里聊天的时候有人说到了哈基米以及只因你太美，后来大家又开始讨论抽象和 yyds 这些词，还有人提到鸡你太美，真是笑死我了，普通聊天继续下去凑够一百个字左右的长度看看扫描速度怎么样吧第${i}段`)
{
  for (let i = 0; i < 20; i++) for (const t of longTexts) scanMessage(idx, t, { max: 4 })
  const samples = []
  for (let i = 0; i < 200; i++) { const t0 = performance.now(); scanMessage(idx, longTexts[i % 10], { max: 4 }); samples.push(performance.now() - t0) }
  const d = dist(samples)
  OUT.aho.long = { reps: 200, texts: 10, avgChars: Math.round(longTexts.reduce((a, t) => a + [...t].length, 0) / 10), hitCount: scanMessage(idx, longTexts[0], { max: 4 }).length, avgMs: r4(d.avg), medMs: r4(d.med), p95Ms: r4(d.p95), maxMs: r4(d.max) }
}
// lookupMeme（无萌娘，纯本地）平均
{
  const samples = []
  for (let i = 0; i < 100; i++) { const t0 = performance.now(); await brain.lookupMeme('哈基米', 4); samples.push(performance.now() - t0) }
  const d = dist(samples); OUT.queries['lookupMeme(哈基米)'] = { avgMs: r4(d.avg), medMs: r4(d.med), p95Ms: r4(d.p95), maxMs: r4(d.max) }
}
mem('afterQueries')
if (typeof globalThis.gc === 'function') { try { globalThis.gc(); mem('afterGc') } catch { /* ignore */ } }
OUT.notes = [
  '查询耗时是单次 searchIndex 全内存调用；AC 扫描耗时含 compactTerm 与 aho 扫描。',
  '毫秒级墙钟来自 Windows 本机；冷/温启动含 fs 枚举与 stat/manifest 校验。',
]
fs.writeFileSync(path.join(TMP, 'bench-stats.json'), JSON.stringify(OUT, null, 2), 'utf8')
console.log(JSON.stringify(OUT, null, 2))
brain.close()
