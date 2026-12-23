// 内存索引：标题/别名/关键词键、拼音首字母、2-gram 倒排、Aho-Corasick 自动机。
// 全部由 vault 记录派生，可随时从 Markdown 重建。
import { indexKey, scoreKeyMatch, compactTerm, bigrams } from './terms.mjs'
import { buildAho } from './aho.mjs'
import { STATUS_WEIGHT } from './config.mjs'

export function statusWeight(status) {
  return STATUS_WEIGHT[status] ?? 1
}

/**
 * 新近度加成 0..weight：按 first_seen（缺省用 updated）距今天数做半衰，越新越接近 weight；没有日期或未开启 → 0。
 * 和热度半衰是两回事：热度看「最近有没有人提」，这里看「这个梗是不是最近才冒出来」。
 */
export function recencyOf(rec, recency) {
  if (!recency || !(recency.weight > 0) || !(recency.halfLifeDays > 0)) return 0
  const day = /^\d{4}-\d{2}-\d{2}/.exec(String(rec.first_seen || rec.updated || ''))?.[0]
  const t = day ? Date.parse(day + 'T00:00:00') : NaN
  if (Number.isNaN(t)) return 0
  const now = recency.now instanceof Date ? recency.now.getTime() : Date.now()
  const ageDays = Math.max(0, (now - t) / 86_400_000)
  return recency.weight * Math.pow(0.5, ageDays / recency.halfLifeDays)
}

export function buildIndex(records) {
  const byPath = new Map()
  const byTitleKey = new Map()
  const keysByPath = new Map()
  const gramIndex = new Map()
  const patternToPaths = new Map()
  // 只由标题/别名登记的模式：自动参考和热度只认它们，关键词（「吃饭」「上班」这类话题词）不触发。
  const namePatternToPaths = new Map()
  const summaryCompact = new Map()
  const patterns = []

  const addGram = (gram, path) => {
    let set = gramIndex.get(gram)
    if (!set) gramIndex.set(gram, (set = new Set()))
    set.add(path)
  }

  for (const rec of records) {
    byPath.set(rec.path, rec)
    summaryCompact.set(rec.path, compactTerm(rec.summary || ''))
    const titleKey = indexKey(rec.title || '')
    const seenCompact = new Set()
    const aliasKeys = []
    const nameKeys = [titleKey]
    const aliasCount = (rec.aliases || []).length
    for (const [i, alias] of [...(rec.aliases || []), ...(rec.keywords || [])].entries()) {
      const key = indexKey(alias)
      if (!key.compact || key.compact === titleKey.compact) continue
      if (seenCompact.has(key.compact)) continue
      seenCompact.add(key.compact)
      aliasKeys.push(key)
      if (i < aliasCount) nameKeys.push(key)
    }
    keysByPath.set(rec.path, { titleKey, aliasKeys })
    if (titleKey.compact) {
      if (!byTitleKey.has(titleKey.compact)) byTitleKey.set(titleKey.compact, new Set())
      byTitleKey.get(titleKey.compact).add(rec.path)
    }
    for (const key of [titleKey, ...aliasKeys]) {
      if (!key.compact) continue
      for (const gram of bigrams(key.compact)) addGram(gram, rec.path)
      if (key.initials) for (const gram of bigrams(key.initials)) addGram(gram, rec.path)
      if (key.compact.length >= 2 && !patternToPaths.has(key.compact)) {
        patternToPaths.set(key.compact, new Set())
        patterns.push(key.compact)
      }
      if (key.compact.length >= 2) patternToPaths.get(key.compact).add(rec.path)
      if (key.compact.length >= 2 && nameKeys.includes(key)) {
        if (!namePatternToPaths.has(key.compact)) namePatternToPaths.set(key.compact, new Set())
        namePatternToPaths.get(key.compact).add(rec.path)
      }
    }
  }
  const aho = buildAho(patterns)
  return { byPath, byTitleKey, keysByPath, gramIndex, patternToPaths, namePatternToPaths, summaryCompact, patterns, aho }
}

function candidatePaths(index, q) {
  // 短键（≤4 字）直接全量打分：编辑距离命中（如 abx / axc 对 abc）未必共享任何 bigram，剪枝会漏。
  if (q.compact.length <= 4) return null
  const grams = new Set(bigrams(q.compact))
  if (q.initials.length >= 2) for (const g of bigrams(q.initials)) grams.add(g)
  const ids = new Set()
  for (const g of grams) {
    const set = index.gramIndex.get(g)
    if (set) for (const id of set) ids.add(id)
  }
  return ids.size ? ids : null
}

/**
 * 兼容官方 store.search 打分：标题分；别名/关键词 ×0.92 取高；无任何键分且摘要含查询 → 420。
 * 再乘状态权重（active 1 / review 0.7 / stale 0.5）；同分沿用官方「标题更短优先」，再按 heat、updated。
 * recency（可选）：再乘 (1 + 新近度加成)，weight 上限 0.3 → 最多 ×1.3：
 * 包含/拼音命中最高 3800×1.3=4940 < 过气梗标题精确命中 10000×0.5，新梗只在分数接近的候选之间往前挪，不压精确匹配。
 */
export function searchIndex(index, query, { limit = 4, recency = null } = {}) {
  const q = indexKey(query)
  if (!q.compact) return []
  const max = Math.max(0, Math.floor(limit) || 0)
  if (!max) return []
  const cand = candidatePaths(index, q)
  const paths = cand ? [...cand] : [...index.byPath.keys()]
  const hits = []
  const hitPaths = new Set()
  for (const path of paths) {
    const rec = index.byPath.get(path)
    if (!rec) continue
    const keys = index.keysByPath.get(path)
    let score = scoreKeyMatch(q, keys.titleKey)
    for (const aliasKey of keys.aliasKeys) {
      const alt = Math.round(scoreKeyMatch(q, aliasKey) * 0.92)
      if (alt > score) score = alt
    }
    if (score > 0) {
      hits.push({ record: rec, baseScore: score, score: score * statusWeight(rec.status) * (1 + recencyOf(rec, recency)) })
      hitPaths.add(path)
    }
  }
  if (q.compact.length >= 2) {
    for (const [path, rec] of index.byPath) {
      if (hitPaths.has(path)) continue
      if (index.summaryCompact.get(path)?.includes(q.compact)) {
        hits.push({ record: rec, baseScore: 420, score: 420 * statusWeight(rec.status) * (1 + recencyOf(rec, recency)) })
      }
    }
  }
  hits.sort((a, b) =>
    b.score - a.score ||
    a.record.title.length - b.record.title.length ||
    (b.record.heat || 0) - (a.record.heat || 0) ||
    String(b.record.updated || '').localeCompare(String(a.record.updated || '')) ||
    a.record.title.localeCompare(b.record.title, 'zh-CN'))
  return hits.slice(0, max)
}

/**
 * Aho-Corasick 扫描整条消息，返回命中的梗（去重、排序、最多 max 条）。
 * 纯拉丁/数字键要求前后不为 [a-z0-9]（避免 "kfc" 命中 "kfcv50" 这类半截词）。
 * recency（可选）：rank 加 新近度加成 × 800 分（≤240）。状态 100 + 热度 ≤29 + 240 < 多匹配 1 个字的 1000 分，
 * 所以新梗只在同样长度的命中里往前排，压不过匹配更长（更准）的老梗。
 */
export function scanMessage(index, text, { max = Infinity, recency = null } = {}) {
  const compact = compactTerm(text)
  if (!compact || !index?.aho || !index.aho.size) return []
  const rawHits = index.aho.scan(compact)
  const chars = Array.from(compact)
  const found = new Map()
  for (const hit of rawHits) {
    const p = hit.pattern
    if (/^[a-z0-9]+$/.test(p)) {
      const prev = hit.start > 0 ? chars[hit.start - 1] : ''
      const next = hit.end < chars.length ? chars[hit.end] : ''
      if ((prev && /[a-z0-9]/.test(prev)) || (next && /[a-z0-9]/.test(next))) continue
    }
    const paths = (index.namePatternToPaths || index.patternToPaths).get(p)
    if (!paths) continue
    for (const path of paths) {
      const rec = index.byPath.get(path)
      if (!rec) continue
      let item = found.get(path)
      if (!item) found.set(path, (item = { record: rec, matched: new Set() }))
      item.matched.add(p)
    }
  }
  const ranked = [...found.values()].map((item) => {
    const maxLen = Math.max(...[...item.matched].map((m) => m.length))
    const rec = item.record
    return {
      record: rec,
      matched: [...item.matched],
      rank: maxLen * 1000 + statusWeight(rec.status) * 100 + Math.min(rec.heat || 0, 29) + recencyOf(rec, recency) * 800,
    }
  })
  ranked.sort((a, b) =>
    b.rank - a.rank ||
    String(b.record.updated || '').localeCompare(String(a.record.updated || '')) ||
    a.record.title.localeCompare(b.record.title, 'zh-CN'))
  const lim = max === Infinity ? ranked.length : Math.max(0, Math.floor(max) || 0)
  return ranked.slice(0, lim)
}
