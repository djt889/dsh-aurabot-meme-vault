// 群聊高频生词：只在本地统计「哪些词在多少条不同消息 / 多少个群」出现。
// 按用户决定不再加盐哈希：状态文件直接保存明文词条、次数、首次/最近出现时间与出现群数（每个群的出现次数，用于去重）。
// 仍不保存聊天原文，也不保存发送者号码；群号只落在本机 state 文件，不上传、不在面板展示。
// 旧版哈希状态（version 1）在启动时丢弃并重写为空状态。
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { compactTerm, cleanText } from './terms.mjs'

export const GROUP_SOURCE_LICENSE = '本机群聊词频统计（明文词条与计数，不保存聊天原文，不上传）'
export const GROUP_STATE_VERSION = 2

const STOP_TERMS = new Set([
  '我们', '你们', '他们', '她们', '它们', '什么', '这个', '那个', '就是', '不是', '可以', '没有', '一个', '怎么', '为什么',
  '但是', '然后', '还是', '已经', '现在', '知道', '觉得', '可能', '应该', '如果', '因为', '所以', '只是', '真的', '有点', '感觉',
  '今天', '明天', '昨天', '时候', '自己', '大家', '别人', '东西', '事情', '问题', '一下', '一点', '两个', '三个', '这样', '那样', '这里', '那里', '看看', '说说', '来了', '去了', '好的',
  '好的', '谢谢', '没事', '有没有', '为什么', '怎么样', '怎么办',
  // 下面是日常高频词：按字切词时它们最容易凑够次数被误送审（2026-12-21 线上送审过「还有」「朋友」「一起」「给你」「里面」）。
  '还有', '朋友', '一起', '给你', '给我', '里面', '外面', '上面', '下面', '不会', '不要', '不用', '不行', '不能', '不想', '不知',
  '有人', '没人', '内容', '结束', '开始', '聊天', '记录', '消息', '图片', '视频', '链接', '表情', '回复', '转发', '指令',
  '我也', '你也', '他也', '也是', '还是', '都是', '就是', '还没', '没了', '好了', '对了', '算了', '行了', '要是', '而且',
  '我要', '你要', '我想', '你想', '我说', '你说', '他说', '我看', '你看', '看到', '看见', '出来', '起来', '过来', '回来',
  '一样', '这么', '那么', '怎么', '多少', '一直', '一定', '其实', '反正', '确实', '肯定', '估计', '好像', '应该是', '现在',
  '时间', '晚上', '早上', '中午', '下午', '上午', '刚才', '以后', '之前', '之后', '最近', '每天', '一天', '这种', '那种',
  '老师', '同学', '哥哥', '姐姐', '妹妹', '弟弟', '妈妈', '爸爸', '老婆', '老公', '宝宝', '兄弟', '群里', '群友', '机器人',
])
const STOP_CHARS_BOUNDARY = new Set([...'的了呢吗吧啊呀哦嗯么着过地得'])
const STOP_EN = new Set(['the', 'and', 'for', 'you', 'are', 'not', 'but', 'was', 'all', 'can', 'had', 'her', 'his', 'him', 'she', 'they', 'this', 'that', 'with', 'have', 'from', 'they', 'what', 'when', 'where', 'who', 'will', 'your', 'just', 'like', 'ok', 'okay', 'yes', 'no', 'lol', 'hh', 'hhh', 'www', 'http', 'https', 'com', 'cn', 'net', 'org', 'one', 'two', 'how', 'why', 'its', 'it', 'is', 'to', 'of', 'in', 'on', 'at', 'be', 'do', 'or', 'as', 'by', 'we', 'he', 'me', 'my', 'so', 'if', 'up', 'out', 'im'])

/**
 * 从一条消息提取候选生词（纯函数）。已知词（knownKeys 为 compact）与停用词会被过滤。
 * 返回去重后的候选 term 数组；不会返回原文。
 */
export function extractCandidateTerms(text, { knownKeys = new Set() } = {}) {
  let s = String(text ?? '').normalize('NFKC')
  s = s.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ')
  s = s.replace(/https?:\/\/[^\s]+/gi, ' ').replace(/www\.[^\s]+/gi, ' ')
  s = s.replace(/\[CQ:[^\]]+\]/g, ' ').replace(/@[^\s@]{1,24}/g, ' ')
  // 宿主会把合并转发展开成「[合并转发的聊天记录（N 条）…] … [转发结束]」：整段是转发来的旧消息，不算这次的发言；
  // 其余 [图片] [引用] 之类的方括号标签也是宿主加的说明文字，不是群友打的字。
  s = s.replace(/\[合并转发[^\]\n]*\][\s\S]*?(?:\[转发结束\]|$)/g, ' ')
  s = s.replace(/[\[【][^\]】\n]{0,80}[\]】]/g, ' ')
  const out = new Set()
  for (const m of s.matchAll(/[A-Za-z][A-Za-z0-9]{1,19}/g)) {
    const term = m[0].toLowerCase()
    if (STOP_EN.has(term)) continue
    if (knownKeys.has(term)) continue
    out.add(term)
  }
  for (const m of s.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = m[0]
    for (let n = 2; n <= 6; n++) {
      for (let i = 0; i + n <= run.length; i++) {
        const term = run.slice(i, i + n)
        if (STOP_TERMS.has(term)) continue
        if (STOP_CHARS_BOUNDARY.has(term[0]) || STOP_CHARS_BOUNDARY.has(term[term.length - 1])) continue
        if (/^(.)\1+$/u.test(term)) continue
        const compact = compactTerm(term)
        if (compact.length < 2 || knownKeys.has(compact)) continue
        out.add(term)
      }
    }
  }
  return [...out]
}

function localDay(d) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export function createGroupTermTracker({
  minOccurrences = 5, minGroups = 2, stateFile,
  maxTerms = 4000, saveDelayMs = 500, now = () => new Date(),
} = {}) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true })
  let state = { version: GROUP_STATE_VERSION, day: '', terms: {} }
  let legacyDropped = false
  let loadedExisting = false
  try {
    loadedExisting = fs.existsSync(stateFile)
    if (loadedExisting) {
      const loaded = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
      if (loaded && loaded.version === GROUP_STATE_VERSION && loaded.terms && typeof loaded.terms === 'object' && !Array.isArray(loaded.terms)) {
        state = { version: GROUP_STATE_VERSION, day: String(loaded.day || ''), terms: loaded.terms }
      } else legacyDropped = true
    }
  } catch { legacyDropped = fs.existsSync(stateFile) }
  let dirty = false
  let timer = null

  function writeNow() {
    const tmp = `${stateFile}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
    try {
      fs.writeFileSync(tmp, JSON.stringify(state), 'utf8')
      fs.renameSync(tmp, stateFile)
    } catch { try { fs.unlinkSync(tmp) } catch { /* ignore */ } }
  }
  // 旧版（含加盐哈希数组）数据直接丢弃：立刻落一份空的新版状态，避免旧哈希文件留在磁盘上。
  if (legacyDropped) writeNow()

  function save() {
    if (timer) { clearTimeout(timer); timer = null }
    if (!dirty) return
    dirty = false
    writeNow()
  }

  function scheduleSave() {
    if (timer) return
    timer = setTimeout(() => { timer = null; save() }, saveDelayMs)
    timer.unref?.()
  }

  function groupCount(entry) {
    return entry && entry.groups && typeof entry.groups === 'object' && !Array.isArray(entry.groups) ? Object.keys(entry.groups).length : 0
  }

  /** 公开视图：只暴露词条、次数、首末时间、群数、是否已转；不暴露群号。 */
  function view(term) {
    const e = state.terms[term]
    if (!e || typeof e !== 'object') return null
    return {
      term, count: Number(e.count) || 0, firstSeen: String(e.firstSeen || ''), lastSeen: String(e.lastSeen || ''),
      groups: groupCount(e), promoted: e.promoted === true, promotedAt: String(e.promotedAt || ''), path: String(e.path || ''),
      rejected: e.rejected === true,
      absorbed: String(e.absorbed || ''),
    }
  }

  function list() {
    return Object.keys(state.terms).map(view).filter(Boolean).sort((a, b) => b.count - a.count || b.groups - a.groups || String(b.lastSeen).localeCompare(String(a.lastSeen)) || a.term.localeCompare(b.term, 'zh-CN'))
  }

  function observe({ platform = '', botId = '', groupId, userId, text, knownKeys = new Set(), at } = {}) {
    if (groupId === undefined || groupId === null || groupId === '' || userId === undefined || userId === null || userId === '') return []
    const time = at instanceof Date ? at : now()
    const day = localDay(time)
    if (state.day !== day) state.day = day
    const iso = time.toISOString()
    // 群数去重按群号本身（不拼平台/机器人）；不保存发送者号码。
    const groupKey = String(groupId)
    const terms = extractCandidateTerms(text, { knownKeys })
    const promoted = []
    for (const term of terms) {
      let entry = state.terms[term]
      if (!entry || typeof entry !== 'object') {
        entry = state.terms[term] = { term, count: 0, firstSeen: iso, lastSeen: iso, groups: {}, promoted: false }
      }
      if (entry.promoted) continue
      entry.count = (Number(entry.count) || 0) + 1
      if (!entry.groups || typeof entry.groups !== 'object' || Array.isArray(entry.groups)) entry.groups = {}
      entry.groups[groupKey] = (Number(entry.groups[groupKey]) || 0) + 1
      entry.lastSeen = iso
      dirty = true
      if (entry.count >= minOccurrences && groupCount(entry) >= minGroups) promoted.push({ term, messages: entry.count, groups: groupCount(entry) })
    }
    // 按字切词会把「你画我猜」切出「你画」「画我猜」等碎片，次数一样；只送最长的那个，碎片标成已吸收不再计数。
    promoted.sort((a, b) => b.term.length - a.term.length)
    const kept = []
    for (const p of promoted) {
      const parent = kept.find((k) => k.term.includes(p.term) && k.messages === p.messages && k.groups === p.groups)
      const e = state.terms[p.term]
      e.promoted = true
      e.promotedAt = iso
      if (parent) { e.absorbed = parent.term; continue }
      kept.push(p)
    }
    promoted.length = 0
    promoted.push(...kept)
    if (promoted.length) save()
    else if (dirty) scheduleSave()
    // 控制状态体积：超过上限时淘汰计数最低、最久未见的词（已晋升的优先保留）
    const keys = Object.keys(state.terms)
    if (keys.length > maxTerms) {
      keys.sort((a, b) => Number(!!state.terms[a].promoted) - Number(!!state.terms[b].promoted) || (state.terms[a].count - state.terms[b].count) || String(state.terms[a].lastSeen).localeCompare(String(state.terms[b].lastSeen)))
      for (const k of keys.slice(0, keys.length - maxTerms)) delete state.terms[k]
      dirty = true
      scheduleSave()
    }
    return promoted
  }

  return {
    observe,
    save,
    close() { save(); if (timer) { clearTimeout(timer); timer = null } },
    getState() { return state },
    get(term) { return view(term) },
    list,
    /** 面板手动转成梗条目后调用：标记已转（可带 path），返回公开视图。 */
    markPromoted(term, { path = '', at = now() } = {}) {
      const e = state.terms[term]
      if (!e || typeof e !== 'object') return null
      e.promoted = true
      if (!e.promotedAt) e.promotedAt = (at instanceof Date ? at : now()).toISOString()
      if (path) e.path = path
      dirty = true
      save()
      return view(term)
    },
    /** AI 判定不是梗后调用：保持已晋升（不再计数、不再送审），只打标记。 */
    markRejected(term) {
      const e = state.terms[term]
      if (!e || typeof e !== 'object') return null
      e.promoted = true
      e.rejected = true
      dirty = true
      save()
      return view(term)
    },
    stats() {
      const vals = Object.values(state.terms).filter((t) => t && typeof t === 'object')
      return { tracked: vals.length, promoted: vals.filter((t) => t.promoted === true && t.rejected !== true && !t.absorbed).length, rejected: vals.filter((t) => t.rejected === true).length }
    },
    legacyDropped,
  }
}

export { localDay }
