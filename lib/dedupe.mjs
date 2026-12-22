// 归并规则：标题键（简繁折叠 + compactTerm）、别名命中、相似度候选（只进 review，不自动合并）。
import { compactTerm, bigrams, diceSimilarity, editDistance, toPinyinInitials } from './terms.mjs'
import { mergeUnique, mergeSources } from './frontmatter.mjs'

export function titleKey(title) { return compactTerm(title) }

/** 两条已存在标题是否「拿不准的相似」：返回原因字符串或 null。 */
export function similarityReason(compactA, compactB) {
  if (!compactA || !compactB || compactA === compactB) return null
  const dice = diceSimilarity(compactA, compactB)
  if (compactA.length >= 2 && compactB.length >= 2 && dice >= 0.8) return `形近（相似度 ${dice.toFixed(2)}）`
  if (compactA.length >= 2 && compactB.length >= 2 && compactA[0] === compactB[0]) {
    const dist = editDistance(compactA, compactB, 1)
    if (dist <= 1) return `错别字/形近（编辑距离 ${dist}）`
  }
  // 两个字的词拼音首字母撞车太常见（还有/韩援），只对三个字以上的词判同音。
  if (compactA.length >= 3 && compactA.length === compactB.length) {
    const ia = toPinyinInitials(compactA)
    const ib = toPinyinInitials(compactB)
    if (ia && ia === ib) return `同音（拼音首字母 ${ia}）`
  }
  return null
}

/** 导入/同步时用：支持按标题键、bigram 倒排、拼音首字母+长度分桶快速找相似项。 */
export class SimilarityIndex {
  constructor() {
    this.items = []
    this.grams = new Map()
    this.byInitial = new Map()
    this.byKey = new Map()
    this.tokens = new Map()
    this.seq = 0
  }

  add(id, title) {
    const compact = compactTerm(title)
    const token = ++this.seq
    this.tokens.set(id, token)
    if (!compact) return
    const item = { id, token, compact, initials: toPinyinInitials(compact) }
    this.items.push(item)
    for (const gram of bigrams(compact)) {
      if (!this.grams.has(gram)) this.grams.set(gram, new Set())
      this.grams.get(gram).add(item)
    }
    if (item.initials) {
      const k = `${item.initials}:${compact.length}`
      if (!this.byInitial.has(k)) this.byInitial.set(k, new Set())
      this.byInitial.get(k).add(item)
    }
  }

  remove(id) {
    this.tokens.delete(id)
  }

  /**
   * 返回 [{id, reason, dice}]，按相似度/编辑距离排序。
   * 找不到返回 []。用于判断入站新条目是否应进 review。
   */
  findSimilar(title, { excludeId = null } = {}) {
    const compact = compactTerm(title)
    if (!compact) return []
    const cand = new Set()
    for (const gram of bigrams(compact)) {
      const set = this.grams.get(gram)
      if (set) for (const it of set) cand.add(it)
    }
    const ini = toPinyinInitials(compact)
    if (ini) {
      const set = this.byInitial.get(`${ini}:${compact.length}`)
      if (set) for (const it of set) cand.add(it)
    }
    if (compact.length <= 2) for (const it of this.items) cand.add(it)
    const out = []
    for (const it of cand) {
      if (this.tokens.get(it.id) !== it.token) continue
      if (it.id === excludeId || it.compact === compact) continue
      const reason = similarityReason(compact, it.compact)
      if (reason) out.push({ id: it.id, reason, dice: diceSimilarity(compact, it.compact), compact: it.compact })
    }
    out.sort((a, b) => b.dice - a.dice || a.id.localeCompare(b.id))
    return out
  }
}

/** 把 incoming 的非破坏性字段合入 target（不覆盖 target 已有正文/标题/热度，只补齐空节、并集字段）。 */
export function mergeEntryFields(target, incoming, { addTitleAsAlias = true, maxAliases = 80 } = {}) {
  const changed = { fields: false, body: false }
  const newAliases = [...(incoming.aliases || [])]
  if (addTitleAsAlias && incoming.title && titleKey(incoming.title) !== titleKey(target.title)) newAliases.push(incoming.title)
  const aliases = mergeUnique(target.aliases, newAliases, maxAliases)
  if (aliases.length !== (target.aliases || []).length) { target.aliases = aliases; changed.fields = true }
  const keywords = mergeUnique(target.keywords, incoming.keywords, 120)
  if (keywords.length !== (target.keywords || []).length) { target.keywords = keywords; changed.fields = true }
  const tags = mergeUnique(target.tags, incoming.tags, 60)
  if (tags.length !== (target.tags || []).length) { target.tags = tags; changed.fields = true }
  const sources = mergeSources(target.sources, incoming.sources)
  if (sources.length !== (target.sources || []).length) { target.sources = sources; changed.fields = true }
  for (const field of ['summary', 'origin', 'usage']) {
    if (!target[field] && incoming[field]) { target[field] = incoming[field]; changed.body = true }
  }
  const examples = mergeUnique(target.examples, incoming.examples, 30)
  if (examples.length !== (target.examples || []).length) { target.examples = examples; changed.body = true }
  const related = mergeUnique(target.related, incoming.related, 60)
  if (related.length !== (target.related || []).length) { target.related = related; changed.body = true }
  const firsts = [target.first_seen, incoming.first_seen].filter(Boolean).sort()
  if (firsts.length && firsts[0] !== target.first_seen) { target.first_seen = firsts[0]; changed.fields = true }
  const updateds = [target.updated, incoming.updated].filter(Boolean).sort()
  if (updateds.length && updateds[updateds.length - 1] !== target.updated) { target.updated = updateds[updateds.length - 1]; changed.fields = true }
  const heat = Math.max(Number(target.heat) || 0, Number(incoming.heat) || 0)
  if (heat !== target.heat) { target.heat = heat; changed.fields = true }
  return changed
}
