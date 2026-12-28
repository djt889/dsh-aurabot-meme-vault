/**
 * 聊天自动参考里每条梗的写法：先给「怎么用」，释义压短。只读条目字段，不调模型。
 * 真实库里「用法」多半只写了「约某年流行」，例句很少；所以按 例句 → 用法 → 释义里的「用法 …」段 → 释义里带梗的引号短句 依次找。
 */

export const PLAY_TIPS = '玩梗要领：拿梗接话，别解释梗；套句式、谐音改词、反差都行；一句最多一个梗；对方没在玩梗、气氛不对或没有合适的，就不用。'

const flat = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
const cut = (s, max) => (s.length > max ? s.slice(0, Math.max(1, max - 1)) + '…' : s)
const ERA = /^约\s*\d{4}\s*年流行$/
const MARK = /(?:^|\s)(来源|含义|用法|例句|出处|释义)\s+/g

/** 把「来源 xxx 用法 yyy」这种百科式释义拆成小段。 */
function splitMarked(summary) {
  const s = flat(summary)
  const parts = {}
  const marks = [...s.matchAll(MARK)]
  if (!marks.length) return { meaning: s, parts }
  const head = s.slice(0, marks[0].index).trim()
  marks.forEach((m, i) => {
    const end = i + 1 < marks.length ? marks[i + 1].index : s.length
    const body = s.slice(m.index + m[0].length, end).trim()
    if (body && !parts[m[1]]) parts[m[1]] = body
  })
  const meaning = [head, parts['含义'], parts['释义'], parts['来源']].filter(Boolean)[0] || ''
  return { meaning, parts }
}

const junk = (s) => !s || /^[.…]/.test(s) || /^##/.test(s) || !/[\u4e00-\u9fff]/.test(s)

/** 释义里带梗名的引号短句，当「常见说法」。 */
function quotedSaying(text, names) {
  for (const m of flat(text).matchAll(/[“「"]([^”」"]{2,30})[”」"]/g)) {
    const q = m[1].trim()
    if (names.some((n) => n && q.includes(n) && q !== n)) return q
  }
  return ''
}

/** 别名里带梗名、比梗名长的（如「服了你个老六」「破大防」），本身就是现成说法。 */
function aliasSaying(title, aliases) {
  const t = String(title || '')
  if (!t) return ''
  const hits = aliases.filter((a) => a && a !== t && a.length <= 12 && (a.includes(t) || t.includes(a.slice(0, 1)) && a.length > t.length))
  return hits.slice(0, 2).join(' / ')
}

const sentences = (s) => (flat(s).match(/[^。！？!?；;]+[。！？!?；;]?/g) || []).map((x) => x.trim()).filter(Boolean)
// 释义里描述「拿来干嘛」的那句，当「怎么用」。
const HOW = /用来|用于|拿来|多用|常用|多指|形容|调侃|吐槽|自嘲|反讽|表示|搞笑|模仿/
// 库里大多数释义是「来源：最初…后来引申为…」，聊天要的是后半截「现在指什么」。
const NOW = /后来|引申|延伸|如今|现在|现多|比喻|泛指/
// 考据句：「源自…」「最早出自…」，聊天用不上
const ORIGIN = /^(?:“[^”]{1,20}”)?(?:这个梗|这一说法|一词|梗)?(?:源自|源于|起源|出自|出处|最初|最早|原为|原本|原指)/
// 讲「是什么意思」的句子
const MEANS = /形容|表示|用来|用于|意思是|指的?是|多指|泛指|比喻/

/**
 * 一条梗的注入写法：`「标题」怎么用：… ｜例：… ｜意思：…`，整体不超过 maxChars 字（不含标题）。
 * 没有可用的「怎么用」时只给意思。
 */
export function memeCard(rec, maxChars = 180) {
  const title = String(rec?.title ?? '').trim()
  const names = [title, ...(Array.isArray(rec?.aliases) ? rec.aliases : [])].map((n) => String(n ?? '').trim())
  const { meaning, parts } = splitMarked(rec?.summary)
  const example = (Array.isArray(rec?.examples) ? rec.examples : []).map(flat).find((e) => !junk(e)) || ''
  const usageField = flat(rec?.usage)
  let usage = [usageField, parts['用法']].find((u) => !junk(u) && !ERA.test(u)) || ''
  // 「例如…」「据…介绍」这类举例、考据句对聊天没用
  let said = sentences(meaning).filter((x, k) => k === 0 || !/^(例如|比如|据)/.test(x))
  if (!usage && !example) {
    // 举例、被截断的半句、拿它跟别的梗比较的句子都不算「怎么用」
    const i = said.findIndex((x, k) => k > 0 && HOW.test(x) && !/^(例如|比如|具体)|…$|侧重|与“|和“/.test(x))
    if (i > 0) { usage = said[i]; said = said.filter((_, k) => k !== i) }
  }
  // 已经有「怎么用」了，意思里再讲用途的句子就重复了
  if (usage) said = said.filter((x, k) => k === 0 || !HOW.test(x))
  // 没有「怎么用」时，意思从「后来引申为…」那句开始讲，跳过「最初来自某游戏」的考据
  let label = '意思：'
  const now = usage ? -1 : said.findIndex((x, k) => k > 0 && NOW.test(x))
  if (now > 0) { said = said.slice(now); label = '现在指：' }
  else if (!usage && said.length > 1) {
    // 没有「后来引申」这种转折时，跳过开头的考据句，从第一句讲意思的开始
    const m = said.findIndex((x) => MEANS.test(x) && !ORIGIN.test(x))
    if (m > 0) said = said.slice(m)
    else if (m < 0 && said.some((x) => !ORIGIN.test(x))) said = said.filter((x) => !ORIGIN.test(x))
  }
  // 意思：从头凑句子，凑到 70 字左右为止（没有「怎么用」时放宽到 110）
  const gistMax = usage ? 70 : 110
  let gist = ''
  for (const x of said) { if (gist && gist.length + x.length > gistMax) break; gist += x }
  const saying = example ? '' : (quotedSaying(rec?.summary, names) || aliasSaying(title, names.slice(1)))
  const budget = Math.max(40, Number(maxChars) || 180)
  const bits = []
  let left = budget
  const take = (label, text, max) => {
    if (!text || left < 12) return
    const piece = cut(text, Math.min(max, left - label.length))
    bits.push(label + piece)
    left -= label.length + piece.length + 2
  }
  if (usage) take('怎么用：', usage, 60)
  if (example) take('例：', example, 40)
  else if (saying) take('常见说法：', saying, 30)
  take(label, gist, gistMax)
  return `「${title}」${bits.join(' ｜')}`
}
