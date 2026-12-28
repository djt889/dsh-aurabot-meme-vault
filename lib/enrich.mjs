// LLM 提炼（默认开启，受配置 llmEnabled 与每日 token 预算约束）：只给标题，不发群聊原文；每日 token 预算先预留再结算；结果只写回 review 条目。
// 写盘前 refreshRecord；条目已 human 或被主人 locked 时跳过不写（计入 skipped）。
import { CLUE_SOURCE_TYPES, onlyFrom } from './quality.mjs'

/** 自动审核：把握 ≥ 这个值才收录，否则丢进回收站（可恢复）。2026-12-25 从 0.7 提到 0.8：收得更严。 */
export const AUTO_ACCEPT = 0.8
/** 只来自热搜/热榜/联想/群聊生词的线索：绝大多数是新闻或日常词，收录门槛更高。 */
export const AUTO_ACCEPT_CLUE = 0.85

// 2026-12-23 主人：收录太多、不少根本不算梗。把「什么不算梗」写死在提示词里；2026-12-25 补七类并写明通用判据。
const NOT_SLANG_RULES = '以下都填 is_slang=false：普通词汇和日常用语（如 你好、任务、本命年、平台期）；方言里的普通说法；产品、App、公司、品牌、型号名（含 AI 模型与软硬件型号，如 GLM-4-32B）；加密货币和金融产品名（如 比特币）；品牌促销价格话术（如 9块9咖啡、第二杯半价）；人名、地名、机构名、作品名本身；职业或群体的普通称呼（如 白衣天使）；社会现象和生活方式词（如 报复性熬夜、不买年、弹性工作）；新闻标题、热搜事件、体育比分、时政表述；行业或技术术语、财经股市术语；游戏动漫里的普通术语（如 十连、表番）；传统民俗和节日活动（如 春节值班、春运）；句子片段或标题式短句。只是网上常见的词不算梗：得有固定的戏谑、反讽意味，或能当句式在别的场合反复套用，才算梗。'

/**
 * @param {string} term
 * @param {{ known?: string, similar?: string, clue?: boolean }} [ctx] known：条目已有的公开释义；similar：疑似重复的已有梗标题；clue：只来自热榜/群聊生词线索。都不含群聊原文。
 */
export function buildEnrichPrompt(term, ctx = {}) {
  const system = `你是严格的网络流行语（梗）编辑，宁缺毋滥。请判断给定词条算不算梗，并写简洁中立的中文解释。${NOT_SLANG_RULES}拿不准就填 false。只输出一个 JSON 对象，不要输出 Markdown。不确定就给出较低置信度，绝不编造具体人物、事件或出处。`
  const extra = [
    ctx.known ? `已有释义（来自公开词库，可参考也可改写）：${String(ctx.known).slice(0, 300)}` : '',
    ctx.similar ? `梗库里已有一个写法相近的梗「${ctx.similar}」。如果两者其实是同一个梗（只是写法不同），same_as_similar 填 true。` : '',
    ctx.clue ? '注意：这个词来自热搜/热榜/搜索联想/群聊高频词，这类线索大多是新闻或日常词，除非它本身已是公认的梗，否则 is_slang 填 false。' : '',
  ].filter(Boolean).join('\n')
  // 1.6.0：收录必须一次写出用法和例句（不再先入库、事后补）；is_slang=true 却没写 usage 的不收。
  const text = `词条：${term}\n${extra ? extra + '\n' : ''}请输出 JSON，字段：{"is_slang":true或false（它是网络流行语、梗或圈子黑话才填 true；普通词汇、日常用语、产品/人名/地名、行业术语、句子片段、新闻标题填 false）,${ctx.similar ? '"same_as_similar":true或false,' : ''}"definition":"释义（1-3句）","origin":"出处，不确定则为空字符串","usage":"必填：聊天里什么场合、怎么接这个梗（一句话，不超过 60 字，不讲来历）","examples":["1~3 句群聊里真会这么说的话，每句不超过 30 字"],"aliases":["别名"],"tags":["标签"],"confidence":0到1的数字（你对释义正确、而且它确实是梗、值得收进梗库有多大把握）}`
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
    examples: strings(obj.examples, 3).map((x) => x.slice(0, 300)),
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
      if (applied && applied.incomplete) {
        // 是梗但没写用法：不收，算一次失败，留在审核区（满 ENRICH_FAIL_PARK 次搁置）。
        out.failed++
        out.incomplete = (out.incomplete || 0) + 1
      } else if (applied && applied.rejected) {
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

/**
 * 已收录复审提示词：一批条目（标题 + 释义前 60 字）一起送模型，模型只回 drop 编号。
 * 复审是在删东西，方向和收新梗相反：拿不准的不要列，宁可留着。
 */
export function buildRecheckPrompt(items) {
  const system = `你是严格的网络流行语（梗）编辑，正在复审梗库里已收录的条目。${NOT_SLANG_RULES}复审是在删东西，方向和收新梗相反：拿不准的不要列，宁可留着。只输出一个 JSON 对象，把上面清单里确定不是梗的条目编号填进 drop 数组，其余不用管。`
  const text = `复审以下 ${items.length} 条，把确定不是梗的编号填进 drop（空数组 = 都是梗，一条不删）：\n${items.map((it, i) => `${i + 1}. ${it.title}：${String(it.summary || '').slice(0, 60)}`).join('\n')}\n只输出 JSON：{"drop":[编号]}`
  return { system, text }
}

/** 解析复审回答：剥 ```json 围栏取 {...}；drop 必须是数组且编号都在 1..count 内，否则整批跳过（返回 null，宁严勿松）。 */
export function parseRecheckOutput(raw, count) {
  let s = String(raw ?? '').trim()
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim()
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let obj
  try { obj = JSON.parse(s.slice(start, end + 1)) } catch { return null }
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.drop)) return null
  const nums = [...new Set(obj.drop.map(Number))]
  if (nums.some((n) => !Number.isInteger(n) || n < 1 || n > count)) return null
  return nums
}

/**
 * 1.5.0 补用法提示词：一批已收录的梗（标题 + 释义前 120 字）送模型，让它写「聊天里怎么接」和真会这么说的例句。
 * 主人嫌大肥鱼只会解释梗不会玩梗；库里 1.6 万条只有一百多条写了用法，所以让 AI 补。
 */
export function buildUsagePrompt(items) {
  const system = '你是很会玩梗的网友，正在给梗库补「怎么用」。对每条梗写：usage = 聊天里什么场合、怎么接这个梗（一句话，不超过 40 字，不讲来历）；examples = 1~2 句群聊里真会这么说的话（每句不超过 30 字，口语，要能看出梗怎么用，别写成解释）。不认识、拿不准或已经过时没人用的梗不要写，直接不列。只输出一个 JSON 对象，不要输出 Markdown。'
  const text = `给下面 ${items.length} 条梗补用法：\n${items.map((it, i) => `${i + 1}. ${it.title}：${String(it.summary || '').replace(/\s+/g, ' ').slice(0, 120)}`).join('\n')}\n只输出 JSON：{"items":[{"n":编号,"usage":"…","examples":["…"]}]}`
  return { system, text }
}

/** 解析补用法回答：取 {...} 里的 items；编号越界、字段不对的单条丢掉；整体解析不了返回 null（整批跳过）。 */
export function parseUsageOutput(raw, count) {
  let s = String(raw ?? '').trim()
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim()
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let obj
  try { obj = JSON.parse(s.slice(start, end + 1)) } catch { return null }
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.items)) return null
  const out = new Map()
  for (const it of obj.items) {
    const n = Number(it?.n)
    if (!Number.isInteger(n) || n < 1 || n > count || out.has(n)) continue
    const usage = typeof it.usage === 'string' ? it.usage.replace(/\s+/g, ' ').trim().slice(0, 80) : ''
    const examples = (Array.isArray(it.examples) ? it.examples : [])
      .filter((x) => typeof x === 'string').map((x) => x.replace(/\s+/g, ' ').trim().slice(0, 60)).filter(Boolean).slice(0, 2)
    if (usage || examples.length) out.set(n, { usage, examples })
  }
  return out
}
