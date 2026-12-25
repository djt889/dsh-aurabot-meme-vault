// 梗库质量判定（纯函数，不读写磁盘）：审计脚本、清理功能、入库前过滤共用一套口径。
// 2026-12-23 主人：收录太多、很多重复或不算梗。这里只认「有把握的低质」，拿不准的只报告、不清理。
import { compactTerm } from './terms.mjs'

/** 只给标题线索的来源：热搜/热榜/联想/群聊生词。它们只该进审核区，不该自己成为梗。 */
// module：别的模块经 submit() 送来的（比如鱼游记刷视频顺手挑的），和热榜一样只是线索
export const CLUE_SOURCE_TYPES = new Set(['platform:baiduHot', 'platform:douyinHot', 'tieba-hot', 'bilibili-hot', 'bilibili-suggest', 'group-chat', 'module'])

/** chinese-meme-dict 原始标签里明显是「东西的名字/财经行业术语」而不是梗的分类（人物/地名/事件里真梗太多，不算）。 */
export const DICT_DENY_TAGS = new Set([
  '产品', '公司', '品牌', '股市', '基金', '理财', '楼市', '房价', '政策', '融资', '芯片', '硬件', '显卡', '显卡价格', '算力', '参数',
  '模型', '大模型', '发布会', '汽车', '手机', '数码', '功能', '工具', '智能体', '平台', '行业', '商业', '财经', '经济', '科技', '技术',
])
/** 同时带这些「梗味」标签的不算跑题（吐槽/谐音/台词类一定留）。 */
const DICT_MEME_TAG_RE = /吐槽|调侃|自嘲|谐音|玩梗|梗|台词|名场面|口头禅|反讽|讽刺|句式|表情|黑话|嘲讽|损人|骂人|段子|空耳|抽象|阴阳|怼|搞笑|整活|鬼畜|恶搞|流行语|网络语|网络用语|外号|昵称|称呼|口号|金句|翻车|夸张|比喻|嫌弃|无奈|土味|洗脑|神曲|二创|弹幕|出圈/

/** 词库条目是否「产品/公司/财经行业术语」类：命中跑题标签，且没有任何梗味标签。 */
export function isDictOffTopic(tags) {
  const list = Array.isArray(tags) ? tags.map((t) => String(t ?? '')) : []
  return list.some((t) => DICT_DENY_TAGS.has(t)) && !list.some((t) => DICT_MEME_TAG_RE.test(t))
}

/** AI 释义里自己承认「这不是梗」的说法（旧流程留下的审核条目）。 */
const SELF_DENIED_RE = /(本身不是(网络)?流行语|并非(网络)?流行语|不是(固定的)?(网络)?(流行语|梗)|热搜式标题|资讯式表述|新闻标题|含义不明确|具体所指.{0,12}(不明|无法确定)|无法确定)/

const PLACEHOLDER_RE = /^待整理/

export function isPlaceholderSummary(summary) { return !String(summary || '').trim() || PLACEHOLDER_RE.test(String(summary).trim()) }

/** 标题像新闻标题/热搜句子：带空格、标点，数字混一长串中文，或中文太长。只用于「线索类来源」的入库前过滤。 */
export function looksLikeHeadline(title) {
  const t = String(title ?? '').trim()
  if (!t) return true
  if (/[\s，。！？、,!?：:；;“”"「」|｜]/.test(t)) return true
  const cjk = (t.match(/[\u4e00-\u9fff]/g) || []).length
  if (cjk >= 6 && /\d/.test(t)) return true
  return cjk > 10
}

// 2026-12-24 线上审核区的线索词大多一眼就不是梗（作品名、赛事/官宣新闻、热搜短句、群聊分词碎片），
// 送 AI 审一次约 1000 token 再被判「非梗」。这些在入库前就挡掉；只管线索类来源，拿不准的照常送审。
const NEWS_WORD_RE = /夺冠|退赛|签约|官宣|被查|落马|开播|定档|上映|颁奖|获奖|通报|回应|辟谣|曝光|宣布|去世|逝世|引讨论|引热议/
// 群聊分词切出来的虚词碎片（我是、到底、是不是、我已经）；只认这些字两两拼成的 2~4 字词。
const FUNCTION_CHARS_RE = /^[我你他她它是不没的在和与看去到底为什么这那边已经出该一]{2,4}$/

/** 线索类来源的标题一眼就不算梗时返回命中的规则名，否则返回空串。sourceType 用来区分群聊生词。 */
export function clueNoiseRule(title, sourceType = '') {
  const t = String(title ?? '').trim()
  if (looksLikeHeadline(t)) return 'headline'
  const cjk = (t.match(/[\u4e00-\u9fff]/g) || []).length
  if (/[《》【】]/.test(t)) return 'work-title'
  if (t.length >= 5 && NEWS_WORD_RE.test(t)) return 'news'
  if (cjk >= 8) return 'long-phrase'
  if (cjk >= 5 && /[A-Za-z]{3,}/.test(t)) return 'brand-news'
  if (sourceType === 'group-chat' && FUNCTION_CHARS_RE.test(t)) return 'chat-fragment'
  return ''
}

/** chinese-meme-dict 数据（缓存文件 JSON 或 data 本体）→ Map<compact 标题, 原始标签[]>；格式不对返回 null。 */
export function dictTagMap(json) {
  const entries = json?.data?.entries || json?.entries
  if (!Array.isArray(entries)) return null
  const m = new Map()
  for (const e of entries) { const k = compactTerm(e?.t || ''); if (k) m.set(k, Array.isArray(e.tag) ? e.tag : []) }
  return m
}

function sourceTypes(rec) { return [...new Set((rec.sources || []).map((s) => s && s.type).filter(Boolean))] }

export function onlyFrom(rec, pred) {
  const types = sourceTypes(rec)
  return types.length > 0 && types.every(pred)
}

/** 保留谁：来源多的 > active > 先出现的 > 路径字典序。 */
function keepRank(a, b) {
  const sa = sourceTypes(a).length, sb = sourceTypes(b).length
  if (sa !== sb) return sb - sa
  const st = { active: 0, stale: 1, review: 2 }
  const d = (st[a.status] ?? 3) - (st[b.status] ?? 3)
  if (d) return d
  const fa = String(a.first_seen || '9999'), fb = String(b.first_seen || '9999')
  if (fa !== fb) return fa < fb ? -1 : 1
  return String(a.path).localeCompare(String(b.path))
}

/**
 * 给整库出清理清单。records: [{ path, title, aliases, sources, status, summary, heat, human, locked }]。
 * dictTags: Map<compactTitle, string[]>（chinese-meme-dict 原始标签；没有就跳过这一类）。
 * 返回 [{ path, title, reason, detail }]，每条只给一个主原因；human/locked 永不进清单。
 */
export function planCleanup(records, { dictTags = null } = {}) {
  const list = [...records]
  const out = []
  const picked = new Set()
  const push = (rec, reason, detail = '') => {
    if (picked.has(rec.path) || rec.human || rec.locked) return
    picked.add(rec.path)
    out.push({ path: rec.path, title: rec.title, reason, detail })
  }
  // 1) 同名重复（只差标点/空格/大小写/繁简）：留一条
  const byKey = new Map()
  for (const r of list) {
    const k = compactTerm(r.title)
    if (!k) continue
    if (!byKey.has(k)) byKey.set(k, [])
    byKey.get(k).push(r)
  }
  for (const group of byKey.values()) {
    if (group.length < 2) continue
    const sorted = [...group].sort(keepRank)
    const keep = sorted.find((r) => r.human || r.locked) || sorted[0]
    for (const r of sorted) if (r !== keep) push(r, 'dup-title', `与「${keep.title}」（${keep.path}）同名`)
  }
  // 2) 标题已是另一条梗的别名：只清「单一来源、从没被加过热」的那条，留来源更多的（房叔/房姐这类多来源的只在审计里报告）
  const aliasOwner = new Map()
  for (const r of list) {
    if (r.status !== 'active' && !r.human && !r.locked) continue
    for (const a of r.aliases || []) {
      const k = compactTerm(a)
      if (k && k !== compactTerm(r.title) && !aliasOwner.has(k)) aliasOwner.set(k, r)
    }
  }
  for (const r of list) {
    const owner = aliasOwner.get(compactTerm(r.title))
    if (!owner || owner.path === r.path) continue
    if (sourceTypes(r).length <= 1 && (Number(r.heat) || 0) <= 1 && keepRank(owner, r) <= 0) push(r, 'dup-alias', `已是「${owner.title}」的别名`)
  }
  // 3) 线索类来源（热搜/热榜/联想/群聊生词）还没被 AI 收录的：新闻标题和日常词
  for (const r of list) {
    if (r.status !== 'active' && onlyFrom(r, (t) => CLUE_SOURCE_TYPES.has(t))) push(r, 'clue-only', sourceTypes(r).join('+'))
  }
  // 4) 审核区里 AI 自己写明「不是梗」的
  for (const r of list) {
    if (r.status === 'review' && SELF_DENIED_RE.test(String(r.summary || ''))) push(r, 'self-denied', String(r.summary).slice(0, 40))
  }
  // 5) 词库导入的产品/公司/人物/财经新闻类词条（只看从没被热榜加过热的）
  if (dictTags) {
    for (const r of list) {
      if (!onlyFrom(r, (t) => t === 'platform:memeDict')) continue
      if ((Number(r.heat) || 0) > 1) continue
      const tags = dictTags.get(compactTerm(r.title)) || []
      if (isDictOffTopic(tags)) push(r, 'dict-off-topic', tags.filter((t) => DICT_DENY_TAGS.has(t)).join('、'))
    }
  }
  return out
}

export const CLEANUP_REASON_LABEL = {
  'dup-title': '同名重复（只差标点/空格/繁简）',
  'dup-alias': '已是别的梗的别名',
  'clue-only': '热搜/热榜/群聊生词线索，未被收录',
  'self-denied': 'AI 释义自认不是梗',
  'dict-off-topic': '词库导入的产品/公司/财经行业术语',
}
