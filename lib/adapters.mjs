// 内置平台源适配器：百度热搜、抖音热榜（只作热词线索，未知短词进审核区）、
// chinese-meme-dict（GitHub 中文梗词库，CC BY 4.0，自带完整释义，直接走入库归并）。
// 所有请求都经 Collector 注入的限频 fetch（每日上限 + ≥1.5s 间隔 + 诚实 UA + 风控停源 24h）。
import fs from 'node:fs'
import path from 'node:path'
import { cleanText } from './terms.mjs'
import { isDictOffTopic } from './quality.mjs'

export const MEME_DICT_URL = 'https://raw.githubusercontent.com/re-skylar/chinese-meme-dict/main/data/memes.json'
export const MEME_DICT_PAGE = 'https://github.com/re-skylar/chinese-meme-dict'
export const MEME_DICT_LICENSE = 'CC BY 4.0 · chinese-meme-dict — 作者：sky（出力）、楠（出token）— https://github.com/re-skylar/chinese-meme-dict'
export const MEME_DICT_CACHE_DAYS = 7

export const BAIDU_HOT_LICENSE = '百度热搜公开榜（匿名网页接口，未声明开放许可；仅作热词线索、不转载原文）'
export const DOUYIN_HOT_LICENSE = '抖音公开热榜接口（匿名可见的旧版网页端点，未声明开放许可；仅作热词线索、不转载视频或原文）'

const MEME_DICT_TAGS = new Set(['谐音梗', '情绪', '拼音缩写', '数字梗', '句式梗', '弹幕梗', '表情包梗', '颜文字', '网络表达', '职场生活', '影视动漫游戏', '地域文化', 'AI 圈', '情绪社交'])

/** 百度热搜卡片：content[] 里既有直接带 word 的条目，也有嵌套 { content:[...] } 的组；全部摊平。 */
export function flattenBaiduHot(json) {
  const out = []
  const walk = (node) => {
    if (Array.isArray(node)) { for (const item of node) walk(item); return }
    if (!node || typeof node !== 'object') return
    if (typeof node.word === 'string' && node.word.trim()) { out.push(node); return }
    if (Array.isArray(node.content)) walk(node.content)
  }
  for (const card of Array.isArray(json?.data?.cards) ? json.data.cards : []) walk(card?.content)
  return out
}

/** 榜单标题常带 <em>/<font> 等高亮标签：剥标签后按纯文本取词。 */
function stripHtmlMarks(text) { return String(text ?? '').replace(/<[^>]*>/g, '') }

export function parseBaiduHot(json, limit = 20) {
  const seen = new Set()
  const out = []
  for (const item of flattenBaiduHot(json)) {
    const term = cleanText(stripHtmlMarks(item.word), 80)
    if (!term || seen.has(term)) continue
    seen.add(term)
    out.push({
      term, url: cleanText(item.url ?? '', 400),
      hint: item.index ? `热搜第 ${item.index} 位` : '百度热搜', heat: 1,
    })
    if (out.length >= limit) break
  }
  return out
}

export function parseDouyinHot(json, limit = 20) {
  const list = Array.isArray(json?.word_list) ? json.word_list : []
  const seen = new Set()
  const out = []
  for (const item of list) {
    const term = cleanText(item?.word ?? '', 80)
    if (!term || seen.has(term)) continue
    seen.add(term)
    const label = cleanText(item?.label ?? '', 20)
    const hot = Number(item?.hot_value)
    out.push({
      term, url: `https://www.douyin.com/search/${encodeURIComponent(term)}`,
      hint: `抖音热榜${label ? ' · ' + label : ''}${Number.isFinite(hot) && hot > 0 ? ' · 热度 ' + hot : ''}`, heat: 1,
    })
    if (out.length >= limit) break
  }
  return out
}

/** 只留词典已有的少量分类标签，避免把一年份的年份/主题标签全塞进梗库。 */
export function pickMemeDictTags(tags, max = 4) {
  const out = []
  for (const t of Array.isArray(tags) ? tags : []) {
    const s = cleanText(t ?? '', 20)
    if (s && MEME_DICT_TAGS.has(s) && !out.includes(s)) out.push(s)
    if (out.length >= max) break
  }
  return out
}

async function loadMemeDict({ fetch, cacheDir, now }) {
  const cacheFile = cacheDir ? path.join(cacheDir, 'meme-dict.json') : ''
  if (cacheFile && fs.existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
      const at = Date.parse(cached?.cachedAt || '') || 0
      if (cached && cached.data && Array.isArray(cached.data.entries) && now.getTime() - at < MEME_DICT_CACHE_DAYS * 86_400_000) return cached.data
    } catch { /* 缓存坏了就重拉 */ }
  }
  const res = await fetch(MEME_DICT_URL, { headers: { Accept: 'application/json', Referer: MEME_DICT_PAGE } })
  if (!res || res.ok !== true) throw new Error('chinese-meme-dict HTTP ' + (res?.status || 0))
  const data = await res.json()
  if (!data || !Array.isArray(data.entries)) throw new Error('chinese-meme-dict 数据格式异常')
  if (cacheFile) {
    try {
      fs.mkdirSync(cacheDir, { recursive: true })
      fs.writeFileSync(cacheFile, JSON.stringify({ cachedAt: now.toISOString(), data }), 'utf8')
    } catch { /* 缓存写失败不影响本次使用 */ }
  }
  return data
}

// 1.6.0：词库释义里常夹着「怎么用」的句子（如「深夜聊天发它，等于宣布我要睡了。」），入库时拆到「用法」。
const DICT_USE_RE = /用来|用于|发它|发这个|发这句|时说|时用|拿来|常用|多用|常说|回这个|回一句|等于说|等于|聊天|群里|吐槽时|调侃时|适合用|适合在|场合|接一句|意思是我|时发|时回|就说|会说|来形容|用它|一般用|时候用|常被用|被用来|常配|配一句|都能用|也能用|通用|反讽/

/** 把词库条目的 m 拆成 { summary 含义, usage 用法 }。第一句（或第一个分句）总留在 summary；拆不出 usage=''。 */
export function splitDictMeaning(m) {
  const s = String(m ?? '').replace(/\s+/g, ' ').trim()
  const sentences = s.match(/[^。！？；!?;]+[。！？；!?;]*/g) || [s]
  const keep = [sentences[0]]
  const use = []
  for (const p of sentences.slice(1)) (DICT_USE_RE.test(p) ? use : keep).push(p)
  if (!use.length) {
    // 整句里没有用法句：退一步在逗号分句里找，第一个分句之后命中处起算用法。
    const clauses = s.split(/(?<=[，,])/)
    const i = clauses.findIndex((c, k) => k >= 1 && DICT_USE_RE.test(c))
    if (i < 0) return { summary: s, usage: '' }
    return { summary: clauses.slice(0, i).join('').replace(/[，,]\s*$/, '。'), usage: cleanText(clauses.slice(i).join(''), 300) }
  }
  return { summary: keep.join('').trim().replace(/[；;]$/, '。'), usage: cleanText(use.join(''), 300) }
}

/** 词库条目 → { summary, origin, usage }；年份只进 origin（「不详」当空），不再写进用法。 */
export function mapDictEntry(e) {
  const { summary, usage } = splitDictMeaning(e?.m)
  const o = cleanText(e?.o ?? '', 120).replace(/^不详$/, '')
  const year = /^\d{4}$/.test(String(e?.d ?? '')) ? String(e.d) : ''
  const origin = o && year ? `${o}（约 ${year} 年）` : (o || (year ? `约 ${year} 年流行` : ''))
  return { summary: cleanText(summary, 600), origin, usage }
}

export function createBuiltinAdapters() {
  return [
    {
      id: 'baiduHot', label: '百度热搜', homepage: 'https://top.baidu.com/board?tab=realtime', license: BAIDU_HOT_LICENSE,
      available: true, kind: 'hot', pageSize: 20,
      async fetchCandidates({ limit = 20, fetch }) {
        const res = await fetch('https://top.baidu.com/api/board?platform=wise&tab=realtime', { headers: { Accept: 'application/json', Referer: 'https://top.baidu.com/board?tab=realtime' } })
        if (!res || res.ok !== true) throw new Error('baiduHot HTTP ' + (res?.status || 0))
        const json = await res.json()
        if (!json || json.success !== true) throw new Error('百度热搜返回异常')
        const out = parseBaiduHot(json, Math.max(1, Math.min(50, Number(limit) || 20)))
        return { candidates: out, cursor: null, hasMore: false }
      },
    },
    {
      id: 'douyinHot', label: '抖音热榜', homepage: 'https://www.douyin.com/', license: DOUYIN_HOT_LICENSE,
      available: true, kind: 'hot', pageSize: 20,
      async fetchCandidates({ limit = 20, fetch }) {
        const res = await fetch('https://www.iesdouyin.com/web/api/v2/hotsearch/billboard/word/', { headers: { Accept: 'application/json', Referer: 'https://www.douyin.com/' } })
        if (!res || res.ok !== true) throw new Error('douyinHot HTTP ' + (res?.status || 0))
        const json = await res.json()
        if (!json || Number(json.status_code) !== 0 || !Array.isArray(json.word_list)) throw new Error('抖音热榜返回异常（旧接口可能已变更）')
        const out = parseDouyinHot(json, Math.max(1, Math.min(50, Number(limit) || 20)))
        return { candidates: out, cursor: null, hasMore: false, sourceUrl: 'https://www.douyin.com/' }
      },
    },
    {
      id: 'memeDict', label: 'chinese-meme-dict（中文梗词库）', homepage: MEME_DICT_PAGE, license: MEME_DICT_LICENSE,
      available: true, mode: 'ingest', kind: 'dict', sourceName: 'chinese-meme-dict（GitHub）', pageSize: 500,
      async fetchCandidates({ cursor, limit = 500, fetch, cacheDir, now }) {
        const data = await loadMemeDict({ fetch, cacheDir, now })
        const entries = Array.isArray(data.entries) ? data.entries : []
        const start = Math.max(0, Math.floor(Number(cursor) || 0))
        const n = Math.max(1, Math.min(1000, Number(limit) || 500))
        const slice = entries.slice(start, start + n)
        const candidates = []
        for (const e of slice) {
          const term = cleanText(e?.t ?? '', 160)
          if (!term) continue
          if (!cleanText(e?.m ?? '', 10)) continue
          // 2026-12-23：产品/公司/财经行业术语类词条不是梗，不再导入。
          if (isDictOffTopic(e?.tag)) continue
          const { summary, origin, usage } = mapDictEntry(e)
          candidates.push({
            term, summary, origin, usage, tags: pickMemeDictTags(e?.tag),
            url: MEME_DICT_PAGE, hint: 'chinese-meme-dict', heat: 1,
          })
        }
        const next = start + slice.length
        return { candidates, cursor: String(next), hasMore: next < entries.length, sourceUrl: MEME_DICT_PAGE, attribution: cleanText(data?.attribution?.required_notice ?? '', 300) }
      },
    },
  ]
}
