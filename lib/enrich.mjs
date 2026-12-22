// LLM 提炼（默认开启，受配置 llmEnabled 与每日 token 预算约束）：只给标题，不发群聊原文；每日 token 预算先预留再结算；结果只写回 review 条目。
// 写盘前 refreshRecord；条目已 human 或被主人 locked 时跳过不写（计入 skipped）。

/** 自动审核：把握 ≥ 这个值才收录，否则丢进回收站（可恢复）。 */
export const AUTO_ACCEPT = 0.6

/**
 * @param {string} term
 * @param {{ known?: string, similar?: string }} [ctx] known：条目已有的公开释义；similar：疑似重复的已有梗标题。都不含群聊原文。
 */
export function buildEnrichPrompt(term, ctx = {}) {
  const system = '你是网络流行语编辑。请为给定词条写简洁中立的中文解释。只输出一个 JSON 对象，不要输出 Markdown。不确定就给出较低置信度，绝不编造具体人物、事件或出处。'
  const extra = [
    ctx.known ? `已有释义（来自公开词库，可参考也可改写）：${String(ctx.known).slice(0, 300)}` : '',
    ctx.similar ? `梗库里已有一个写法相近的梗「${ctx.similar}」。如果两者其实是同一个梗（只是写法不同），same_as_similar 填 true。` : '',
  ].filter(Boolean).join('\n')
  const text = `词条：${term}\n${extra ? extra + '\n' : ''}请输出 JSON，字段：{"is_slang":true或false（它是网络流行语、梗或圈子黑话才填 true；普通词汇、日常用语、句子片段、新闻标题填 false）,${ctx.similar ? '"same_as_similar":true或false,' : ''}"definition":"释义（1-3句）","origin":"出处，不确定则为空字符串","usage":"用法，不确定则为空字符串","examples":["例句1","例句2"],"aliases":["别名"],"tags":["标签"],"confidence":0到1的数字（你对释义正确、而且它值得收进梗库有多大把握）}`
  return { system, text }
}

export function parseEnrichOutput(raw) {
  let s = String(raw ?? '').trim()
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim()
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let obj
  try { obj = JSON.parse(s.slice(start, end + 1)) } catch { return null }
  if (!obj || typeof obj !== 'object' || typeof obj.definition !== 'string' || !obj.definition.trim()) return null
  const strings = (v, max = 8) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, 120)).slice(0, max) : [])
  const confidence = Number(obj.confidence)
  return {
    isSlang: typeof obj.is_slang === 'boolean' ? obj.is_slang : undefined,
    sameAsSimilar: obj.same_as_similar === true,
    definition: obj.definition.trim().slice(0, 1500),
    origin: typeof obj.origin === 'string' ? obj.origin.trim().slice(0, 800) : '',
    usage: typeof obj.usage === 'string' ? obj.usage.trim().slice(0, 500) : '',
    examples: strings(obj.examples, 5).map((x) => x.slice(0, 300)),
    aliases: strings(obj.aliases, 8), tags: strings(obj.tags, 5),
    confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : undefined,
  }
}

export async function enrichPending({ brain, llm, now = new Date(), maxTerms } = {}) {
  const cfg = brain.cfg.llm
  if (!cfg.enabled) return { skipped: true, reason: 'disabled', enriched: 0, skippedCount: 0, failed: 0 }
  if (!llm || typeof llm.generate !== 'function') return { skipped: true, reason: 'no-llm', enriched: 0, skippedCount: 0, failed: 0 }
  const candidates = brain.enrichCandidates(maxTerms ?? cfg.maxTermsPerRun)
  const out = { enriched: 0, skipped: 0, failed: 0, rejected: 0, enrichedTitles: [], skippedTitles: [], rejectedTitles: [] }
  for (const rec of candidates) {
    const known = /^待整理/.test(rec.summary || '') ? '' : rec.summary
    const { system, text } = buildEnrichPrompt(rec.title, { known, similar: rec.review_target || '' })
    const inputEstimate = Math.ceil((system.length + text.length) * 1.2)
    const reserve = inputEstimate + cfg.maxTokensPerCall
    if (!brain.reserveLlm(reserve, now)) { out.skipped++; continue }
    let raw
    try {
      const args = { system, text, maxTokens: cfg.maxTokensPerCall }
      if (cfg.provider && cfg.model) args.model = { provider: cfg.provider, model: cfg.model }
      raw = await llm.generate(args)
    } catch {
      brain.settleLlm(reserve, reserve, now)
      out.failed++
      continue
    }
    const parsed = parseEnrichOutput(raw)
    if (!parsed) {
      brain.settleLlm(reserve, reserve, now)
      out.failed++
      continue
    }
    const actual = inputEstimate + Math.ceil(String(raw).length * 1.2)
    brain.settleLlm(reserve, Math.min(reserve, actual), now)
    try {
      const applied = brain.applyEnrichment(rec.path, parsed, now)
      if (applied && applied.rejected) {
        out.rejected++
        out.rejectedTitles.push(rec.title)
      } else if (applied && applied.skipped) {
        out.skipped++
        out.skippedTitles.push(rec.title)
      } else {
        if (applied && applied.accepted) { out.accepted = (out.accepted || 0) + 1 }
        if (applied && applied.merged) { out.merged = (out.merged || 0) + 1 }
        out.enriched++
        out.enrichedTitles.push(rec.title)
      }
    } catch { out.failed++ }
  }
  return out
}
