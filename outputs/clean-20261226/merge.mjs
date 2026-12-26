// 汇总 results/*.jsonl → decisions.json + decisions.csv + stats.json + samples.md
import fs from 'node:fs'

const L = fs.readFileSync('all-with-id.jsonl', 'utf8').split('\n').filter(Boolean).map((s) => JSON.parse(s))
const byId = new Map(L.map((l) => [l.id, l]))
const idx = JSON.parse(fs.readFileSync('index.json', 'utf8'))
const judgedIds = new Set(idx.judged)
const sampleIds = new Set(idx.sample)

const verdict = new Map()
let badLines = 0
for (const f of fs.readdirSync('results').filter((f) => f.endsWith('.jsonl')).sort()) {
  const isSample = f.startsWith('sample')
  for (const line of fs.readFileSync('results/' + f, 'utf8').split('\n')) {
    if (!line.trim()) continue
    let o
    try { o = JSON.parse(line) } catch { badLines++; continue }
    const id = Number(o.id)
    if (!byId.has(id) || !['meme', 'junk', 'unsure', 'dup'].includes(o.v)) { badLines++; continue }
    // 抽检批（sample）只用来核对，不覆盖正式判定
    if (isSample && judgedIds.has(id)) continue
    verdict.set(id, { v: o.v, r: String(o.r || '').slice(0, 40), sample: isSample })
  }
}

const rows = []
for (const l of L) {
  const d = verdict.get(l.id)
  let v, r
  if (l.human || l.locked) { v = 'keep-protected'; r = '人工/锁定条目，不动' }
  else if (!d) { v = 'keep'; r = '未送判（标签已带梗味，默认留）' }
  else { v = d.v; r = d.r }
  rows.push({ ...l, verdict: v, reason: r, sampled: d?.sample === true })
}

// dup 当作垃圾处理（和疑似重复项同一个梗，移进回收站可恢复）
const junk = rows.filter((x) => x.verdict === 'junk' || x.verdict === 'dup')
const promote = rows.filter((x) => x.status === 'review' && x.verdict === 'meme')
fs.writeFileSync('decisions.json', JSON.stringify({
  generatedAt: new Date().toISOString(),
  junk: junk.map((x) => x.path),
  promote: promote.map((x) => x.path),
}, null, 1), 'utf8')

const esc = (s) => '"' + String(s ?? '').replace(/"/g, '""') + '"'
fs.writeFileSync('decisions.csv',
  'path,title,status,source,verdict,reason\n' +
  rows.map((x) => [x.path, x.title, x.status, x.src, x.verdict, x.reason].map(esc).join(',')).join('\n'), 'utf8')

const stats = { total: rows.length, byVerdict: {}, byStatusVerdict: {}, bySourceJunk: {}, judged: judgedIds.size, sampleChecked: sampleIds.size, badLines }
for (const x of rows) {
  stats.byVerdict[x.verdict] = (stats.byVerdict[x.verdict] || 0) + 1
  const k = x.status + '/' + x.verdict
  stats.byStatusVerdict[k] = (stats.byStatusVerdict[k] || 0) + 1
}
for (const x of junk) stats.bySourceJunk[x.src] = (stats.bySourceJunk[x.src] || 0) + 1
// 抽检批里被判为 junk 的（这些本来没送判，属于漏网）：衡量「未送判」那一堆的风险
const sampleJunk = rows.filter((x) => x.sampled && (x.verdict === 'junk' || x.verdict === 'dup'))
stats.sampleCheck = { checked: [...sampleIds].length, junkFound: sampleJunk.length, titles: sampleJunk.slice(0, 20).map((x) => x.title) }
stats.junkTotal = junk.length
stats.junkActive = junk.filter((x) => x.status === 'active').length
stats.junkReview = junk.filter((x) => x.status === 'review').length
stats.promote = promote.length
stats.unsure = rows.filter((x) => x.verdict === 'unsure').length
fs.writeFileSync('stats.json', JSON.stringify(stats, null, 2), 'utf8')

const pick = (arr, n) => { const step = Math.max(1, Math.floor(arr.length / n)); const out = []; for (let i = 0; i < arr.length && out.length < n; i += step) out.push(arr[i]); return out }
const line = (x) => `- **${x.title}**（${x.status}／${x.src}）→ ${x.verdict}：${x.reason}\n  - 释义：${x.summary.slice(0, 80)}`
const keep = rows.filter((x) => x.verdict === 'meme')
fs.writeFileSync('samples.md', [
  '# 抽样复核（2026-12-26）', '',
  `## 判为垃圾的 30 条（共 ${junk.length} 条，均匀抽样）`, '',
  pick(junk, 30).map(line).join('\n'), '',
  `## 判为是梗、保留的 30 条（共 ${keep.length} 条判定为梗）`, '',
  pick(keep, 30).map(line).join('\n'), '',
].join('\n'), 'utf8')

console.log(JSON.stringify(stats, null, 2))
