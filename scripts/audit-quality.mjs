#!/usr/bin/env node
// 梗库质量审计（只读）：直接读 .md，不实例化 Vault（Vault.load 会回写 manifest/缓存）。
// 用法：node scripts/audit-quality.mjs --vault <vault目录> [--dict <meme-dict.json>] [--json out.json] [--samples 20]
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { listMdFiles } from '../lib/vault.mjs'
import { parseMarkdown } from '../lib/frontmatter.mjs'
import { compactTerm } from '../lib/terms.mjs'
import { SimilarityIndex } from '../lib/dedupe.mjs'
import { CLUE_SOURCE_TYPES, isDictOffTopic, looksLikeHeadline, isPlaceholderSummary, onlyFrom, planCleanup, dictTagMap, CLEANUP_REASON_LABEL } from '../lib/quality.mjs'

export function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const k = a.slice(2)
    const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true
    out[k] = v
  }
  return out
}

/** 只读载入：记录 + manifest 里的 human 标记。 */
export function loadVaultReadOnly(root) {
  let manifest = null
  try { manifest = JSON.parse(fs.readFileSync(path.join(root, '.meme-vault', 'manifest.json'), 'utf8')) } catch { /* 没有就全当非人工 */ }
  const records = []
  for (const rel of listMdFiles(root)) {
    let raw
    try { raw = fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8') } catch { continue }
    const rec = parseMarkdown(raw, rel)
    // 没进 manifest 的文件按 vault 规则视为人工新建
    rec.human = manifest ? (manifest.files?.[rel] ? manifest.files[rel].human === true : true) : false
    records.push(rec)
  }
  return records
}

/** chinese-meme-dict 缓存 → Map<compact 标题, 原始标签[]>。 */
export function loadDictTags(file) {
  if (!file || !fs.existsSync(file)) return null
  try { return dictTagMap(JSON.parse(fs.readFileSync(file, 'utf8'))) } catch { return null }
}

const types = (r) => [...new Set((r.sources || []).map((s) => s.type).filter(Boolean))].sort()

export function audit(records, { dictTags = null, samples = 20 } = {}) {
  const pick = (arr) => arr.slice(0, samples)
  const R = { total: records.length, status: {}, protected: records.filter((r) => r.human || r.locked).length }
  for (const r of records) R.status[r.status] = (R.status[r.status] || 0) + 1

  // 来源：含该来源的条数（按状态）+ 只来自该来源的条数
  const bySource = {}
  for (const r of records) {
    const ts = types(r)
    for (const t of ts.length ? ts : ['(无来源)']) {
      const s = (bySource[t] ||= { total: 0, active: 0, review: 0, stale: 0, only: 0, onlyActive: 0 })
      s.total++; s[r.status] = (s[r.status] || 0) + 1
      if (ts.length <= 1) { s.only++; if (r.status === 'active') s.onlyActive++ }
    }
  }
  R.bySource = bySource
  const firstSeen = {}
  for (const r of records) {
    const key = `${r.first_seen || '?'} ${types(r).join('+') || '(无)'}`
    firstSeen[key] = (firstSeen[key] || 0) + 1
  }
  R.byDayAndSource = Object.fromEntries(Object.entries(firstSeen).sort((a, b) => b[1] - a[1]).slice(0, 25))

  // 重复
  const byKey = new Map()
  for (const r of records) { const k = compactTerm(r.title); if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(r) }
  const sameKey = [...byKey.values()].filter((g) => g.length > 1)
  const aliasOwner = new Map()
  for (const r of records) for (const a of r.aliases || []) { const k = compactTerm(a); if (k && k !== compactTerm(r.title) && !aliasOwner.has(k)) aliasOwner.set(k, r) }
  const aliasDup = records.filter((r) => { const o = aliasOwner.get(compactTerm(r.title)); return o && o.path !== r.path })
  const idx = new SimilarityIndex()
  for (const r of records) idx.add(r.path, r.title)
  const near = []
  const seenPair = new Set()
  const reasonKinds = {}
  for (const r of records) {
    for (const s of idx.findSimilar(r.title, { excludeId: r.path })) {
      const pair = [r.path, s.id].sort().join('|')
      if (seenPair.has(pair)) continue
      seenPair.add(pair)
      const kind = s.reason.replace(/（.*/, '')
      reasonKinds[kind] = (reasonKinds[kind] || 0) + 1
      if (near.length < 2000) near.push({ a: r.title, b: s.id.replace(/^.\/|\.md$/g, ''), reason: s.reason })
    }
  }
  const reviewDupFlag = records.filter((r) => r.status === 'review' && /疑似与「/.test(r.review_reason || ''))
  R.duplicates = {
    sameTitleKey: { groups: sameKey.length, extra: sameKey.reduce((n, g) => n + g.length - 1, 0), samples: pick(sameKey.map((g) => g.map((r) => r.title).join(' = '))) },
    titleIsOthersAlias: { count: aliasDup.length, samples: pick(aliasDup.map((r) => `${r.title} → 已是「${aliasOwner.get(compactTerm(r.title)).title}」的别名`)) },
    nearPairs: { pairs: seenPair.size, byKind: reasonKinds, samples: pick(near.filter((_, i) => i % Math.max(1, Math.floor(near.length / samples)) === 0).map((p) => `${p.a} ~ ${p.b}（${p.reason}）`)) },
    reviewFlaggedDup: { count: reviewDupFlag.length, samples: pick(reviewDupFlag.map((r) => `${r.title} ~ ${r.review_target}`)) },
  }

  // 疑似不算梗
  const cjkLen = (t) => (String(t).match(/[\u4e00-\u9fff]/g) || []).length
  const cats = {
    headlineLike: records.filter((r) => looksLikeHeadline(r.title)),
    longTitle: records.filter((r) => cjkLen(r.title) > 10),
    pureEnglishAbbr: records.filter((r) => /^[A-Za-z0-9]{1,6}$/.test(String(r.title).trim())),
    placeholderSummary: records.filter((r) => isPlaceholderSummary(r.summary)),
    selfDenied: records.filter((r) => /(本身不是(网络)?流行语|并非(网络)?流行语|不是(固定的)?(网络)?(流行语|梗)|热搜式标题|资讯式表述|新闻标题|含义不明确|无法确定)/.test(r.summary || '')),
    clueOnlyNotActive: records.filter((r) => r.status !== 'active' && onlyFrom(r, (t) => CLUE_SOURCE_TYPES.has(t))),
    clueOnlyActive: records.filter((r) => r.status === 'active' && onlyFrom(r, (t) => CLUE_SOURCE_TYPES.has(t))),
  }
  if (dictTags) {
    cats.dictOffTopic = records.filter((r) => onlyFrom(r, (t) => t === 'platform:memeDict') && isDictOffTopic(dictTags.get(compactTerm(r.title))))
  }
  R.notMeme = Object.fromEntries(Object.entries(cats).map(([k, arr]) => {
    const src = {}
    for (const r of arr) { const t = types(r).join('+') || '(无)'; src[t] = (src[t] || 0) + 1 }
    return [k, { count: arr.length, bySource: src, samples: pick(arr.map((r) => `${r.title}｜${r.status}｜${String(r.summary || '').replace(/\s+/g, ' ').slice(0, 36)}`)) }]
  }))

  // 热度：起始 1、按半衰期衰减、只在热榜/采集命中时加热。≤1 = 入库后从没被加过热。
  const cold = records.filter((r) => (Number(r.heat) || 0) <= 1)
  const coldBy = {}
  for (const r of cold) { const t = types(r).join('+') || '(无)'; coldBy[t] = (coldBy[t] || 0) + 1 }
  R.heat = { zero: records.filter((r) => !(Number(r.heat) > 0)).length, neverBumped: cold.length, neverBumpedBySource: coldBy, samples: pick(cold.filter((r) => onlyFrom(r, (t) => t === 'platform:memeDict')).map((r) => r.title)) }

  // 清理预估（与 clean-quality 同口径）
  const plan = planCleanup(records, { dictTags })
  const byReason = {}
  for (const p of plan) byReason[p.reason] = (byReason[p.reason] || 0) + 1
  const planStatus = {}
  const recByPath = new Map(records.map((r) => [r.path, r]))
  for (const p of plan) { const s = recByPath.get(p.path)?.status; planStatus[s] = (planStatus[s] || 0) + 1 }
  R.cleanup = {
    total: plan.length, byReason, byStatus: planStatus,
    samples: Object.fromEntries(Object.keys(byReason).map((k) => [`${k}（${CLEANUP_REASON_LABEL[k] || k}）`, pick(plan.filter((p) => p.reason === k).map((p) => `${p.title}｜${p.detail}`))])),
  }
  return R
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.vault || args.vault === true) { console.error('用法：node scripts/audit-quality.mjs --vault <vault目录> [--dict meme-dict.json] [--json out.json]'); process.exit(2) }
  const root = path.resolve(String(args.vault))
  const dictFile = args.dict && args.dict !== true ? String(args.dict) : path.resolve(root, '..', 'state', 'cache', 'meme-dict.json')
  const t0 = Date.now()
  const records = loadVaultReadOnly(root)
  const R = audit(records, { dictTags: loadDictTags(dictFile), samples: Number(args.samples) || 20 })
  R.elapsedMs = Date.now() - t0
  const text = JSON.stringify(R, null, 2)
  if (args.json && args.json !== true) fs.writeFileSync(String(args.json), text, 'utf8')
  console.log(text)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
