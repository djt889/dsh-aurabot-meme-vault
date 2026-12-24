// LLM 提炼（默认开启，受配置 llmEnabled 与每日 token 预算约束）：只给标题，不发群聊原文；每日 token 预算先预留再结算；结果只写回 review 条目。
// 写盘前 refreshRecord；条目已 human 或被主人 locked 时跳过不写（计入 skipped）。
import { CLUE_SOURCE_TYPES, onlyFrom } from './quality.mjs'

/** 自动审核：把握 ≥ 这个值才收录，否则丢进回收站（可恢复）。 */
export const AUTO_ACCEPT = 0.7
/** 只来自热搜/热榜/联想/群聊生词的线索：绝大多数是新闻或日常词，收录门槛更高。 */
export const AUTO_ACCEPT_CLUE = 0.85

// 2026-12-23 主人：收录太多、不少根本不算梗。把「什么不算梗」写死在提示词里。
const NOT_SLANG_RULES = '以下都填 is_slang=false：普通词汇和日常用语（如 你好、任务、本命年、平台期）；方言里的普通说法；产品、App、公司、品牌、型号名；人名、地名、机构名、作品名本身；新闻标题、热搜事件、体育比分、时政表述；行业或技术术语、财经股市术语；传统民俗和节日；句子片段或标题式短句。只有网民在别的场合反复套用、带固定戏谑或引申意味的说法才算梗。拿不准就填 false。'

/**
 * @param {string} term
 * @param {{ known?: string, similar?: string, clue?: boolean }} [ctx] known：条目已有的公开释义；similar：疑似重复的已有梗标题；clue：只来自热榜/群聊生词线索。都不含群聊原文。
 */
export function buildEnrichPrompt(term, ctx = {}) {
  const system = `你是严格的网络流行语（梗）编辑，宁缺毋滥。请判断给定词条算不算梗，并写简洁中立的中文解释。${NOT_SLANG_RULES}只输出一个 JSON 对象，不要输出 Markdown。不确定就给出较低置信度，绝不编造具体人物、事件或出处。`
  const extra = [
    ctx.known ? `已有释义（来自公开词库，可参考也可改写）：${String(ctx.known).slice(0, 300)}` : '',
    ctx.similar ? `梗库里已有一个写法相近的梗「${ctx.similar}」。如果两者其实是同一个梗（只是写法不同），same_as_similar 填 true。` : '',
    ctx.clue ? '注意：这个词来自热搜/热榜/搜索联想/群聊高频词，这类线索大多是新闻或日常词，除非它本身已是公认的梗，否则 is_slang 填 false。' : '',
  ].filter(Boolean).join('\n')
  const text = `词条：${term}\n${extra ? extra + '\n' : ''}请输出 JSON，字段：{"is_slang":true或false（它是网络流行语、梗或圈子黑话才填 true；普通词汇、日常用语、产品/人名/地名、行业术语、句子片段、新闻标题填 false）,${ctx.similar ? '"same_as_similar":true或false,' : ''}"definition":"释义（1-3句）","origin":"出处，不确定则为空字符串","usage":"用法，不确定则为空字符串","examples":["例句1","例句2"],"aliases":["别名"],"tags":["标签"],"confidence":0到1的数字（你对释义正确、而且它确实是梗、值得收进梗库有多大把握）}`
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
    const clue = onlyFrom(rec, (t) => CLUE_SOURCE_TYPES.has(t))
    const { system, text } = buildEnrichPrompt(rec.title, { known, similar: rec.review_target || '', clue })
    const inputEstimate = Math.ceil((system.length + text.length) * 1.2)
    const reserve = inputEstimate + cfg.maxTokensPerCall
    if (!brain.reserveLlm(reserve, now)) { out.skipped++; out.overBudget = true; continue }
    let raw
    try {
      const args = { system, text, maxTokens: cfg.maxTokensPerCall }
      if (cfg.provider && cfg.model) args.model = { provider: cfg.provider, model: cfg.model }
      raw = await llm.generate(args)
    } catch {
      // 网络/模型报错不怪这个词，不计入搁置次数。
      brain.settleLlm(reserve, reserve, now)
      out.failed++
      continue
    }
    const parsed = parseEnrichOutput(raw)
    if (!parsed) {
      brain.settleLlm(reserve, reserve, now)
      brain.markEnrichFailure(rec.path)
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
