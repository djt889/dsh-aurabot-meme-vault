// 采集调度：每源独立开关/间隔/每日请求上限/请求间隔(≥1500ms 强制)；403/429/验证页停源并冷却。
// cnmeme 持久游标（updated_since 增量 + offset 全量补全）；B站热门/联想、贴吧热榜只产出热度命中与少量 review 候选；
// 萌娘百科只做在线查询引用（不写 vault）。
import fs from 'node:fs'
import path from 'node:path'
import { localDay } from './group-terms.mjs'
import { cleanText } from './terms.mjs'
import { toList, mergeUnique } from './frontmatter.mjs'
import { atomicWrite } from './vault.mjs'
import { CNMEME_LICENSE, cnmemeUrl } from './importer.mjs'
import {
  SITE_SCRAPERS, SITE_SCRAPE_LICENSE, SITE_SCRAPE_TAG, SITE_SCRAPER_INTERVAL_HOURS, SITE_SCRAPER_DAILY_CAP,
  SITE_SCRAPER_TIMEOUT_MS, SITE_SCRAPER_DISCOVERY_LIMIT, resolveScraperPaths, parseScrapeLines, runScrapeProcess,
} from './sitescrapers.mjs'

const join = path.join
export const CNMEME_BASE = 'https://cnmeme.wiki/api/v1/public/memes'
const CNMEME_PAGE_SIZE = 30
/** 每次调度最多取几条详情（tick 每分钟一次，间隔 ≥1.5s，约 45 秒跑完）。 */
const CNMEME_DETAIL_PER_RUN = 30
const BLOCK_COOLDOWN_MS = 24 * 3_600_000
const BLOCK_RE = /验证|captcha|安全验证|人机|访问过于频繁|异常访问|请稍后再试|滑动|点击完成/iu

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } }
function isoOrEmpty(value) {
  if (!value) return ''
  const t = Date.parse(String(value))
  return Number.isNaN(t) ? '' : new Date(t).toISOString()
}
function stripTags(text) { return cleanText(String(text || '').replace(/<[^>]*>/g, ''), 120) }

const ENTITY = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" }
/** HTML → 按段落/列表项分行的纯文本（列表项前缀「- 」）。 */
function htmlToLines(html) {
  return String(html || '')
    .replace(/<br\s*\/?>|<\/(p|div|li|ul|ol|blockquote|h\d)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+|#39);/gi, (m, k) => ENTITY[k.toLowerCase()] ?? (k[0] === '#' ? String.fromCodePoint(k[1] === 'x' || k[1] === 'X' ? parseInt(k.slice(2), 16) : Number(k.slice(1))) : m))
    .split('\n').map((l) => l.replace(/[ \t\u00a0\u3000]+/g, ' ').replace(/^\s*[*•]\s+/, '- ').trim()).filter(Boolean)
}
const clip = (s, max) => (s.length > max ? s.slice(0, max - 1) + '…' : s)

/**
 * 1.6.0：cnmeme 详情接口的 content_html（`<h2>来源</h2>…<h2>用法</h2>…`）拆成条目字段。
 * 来源 → origin；用法/怎么用 → usage（≤600 字，保留分行）；例句节的列表项与用法里的引号短句 → examples（≤3 条、每条 ≤40 字）；
 * 其余各节（含义、演化、衍生…）→ summary；没有就用来源段，再没有用列表 summary 去掉「来源」前缀和省略号。
 */
export function parseCnMemeDetail(item) {
  const title = cleanText(item?.title ?? '', 160)
  const parts = String(item?.content_html || '').split(/<h2[^>]*>([\s\S]*?)<\/h2>/i)
  const sec = { summary: [], origin: [], usage: [], examples: [] }
  for (let i = 1; i < parts.length; i += 2) {
    const head = cleanText(parts[i].replace(/<[^>]*>/g, ''), 40)
    const lines = htmlToLines(parts[i + 1])
    const key = /例句|示例|例子/.test(head) ? 'examples' : /用法|怎么用|怎么接|使用/.test(head) ? 'usage' : /^(来源|出处|起源)/.test(head) ? 'origin' : 'summary'
    sec[key].push(...lines)
  }
  const origin = clip(sec.origin.join('\n'), 1200)
  const usage = clip(sec.usage.join('\n'), 600)
  const listSummary = cleanText(item?.summary ?? '', 1200).replace(/^来源\s*/, '').replace(/[…\.]+$/, '')
  const summary = clip(sec.summary.join('\n'), 1200) || origin || listSummary
  const examples = []
  const add = (s) => {
    const t = cleanText(s, 200).replace(/^-\s*/, '')
    if (t.length >= 2 && t.length <= 40 && t !== title && !examples.includes(t) && examples.length < 3) examples.push(t)
  }
  for (const l of sec.examples) add(l.replace(/^-\s*/, '').replace(/^[「“"]([^」”"]*)[」”"]$/, '$1'))
  // 用法里的引号句只收带梗词本身的（「我真的……」「等不及要干活了」这类片段不算例句）。
  const names = [title, title.replace(/[（(].*$/, ''), ...(Array.isArray(item?.aliases) ? item.aliases : [])].map((s) => cleanText(s, 40).toLowerCase()).filter((s) => s.length >= 2)
  for (const m of [...sec.usage, ...sec.examples].join('\n').matchAll(/[“「"]([^”」"\n]{2,60})[”」"]/g)) {
    const t = m[1].toLowerCase()
    if (m[1].length >= 4 && names.some((n) => t.includes(n))) add(m[1])
  }
  return { summary, origin, usage, examples }
}

export function mapCnMemeItem(item, now, fetchedAt) {
  const title = cleanText(item?.title ?? '', 160)
  if (!title) return null
  const updated = isoOrEmpty(item.updated_at)
  const detail = item?.content_html ? parseCnMemeDetail(item) : null
  return {
    title,
    summary: detail ? detail.summary : String(item.summary ?? item.content_preview ?? '').trim(),
    origin: detail?.origin || '', usage: detail?.usage || '', examples: detail?.examples || [], related: [],
    aliases: Array.isArray(item.aliases) ? item.aliases : [],
    keywords: Array.isArray(item.keywords) ? item.keywords : [],
    tags: Array.isArray(item.tags) ? item.tags : [],
    sources: [{
      name: 'cnmeme.wiki', type: 'cnmeme', url: cnmemeUrl(item.slug || title), license: CNMEME_LICENSE,
      fetched_at: fetchedAt || (now || new Date()).toISOString(),
    }],
    first_seen: localDay(now || new Date()),
    updated: updated ? updated.slice(0, 10) : localDay(now || new Date()),
    heat: 1, status: 'active', locked: false, slug: cleanText(item.slug ?? '', 160),
  }
}

export class Collector {
  constructor({ brain, cfg, stateDir, fetchImpl = null, now = () => new Date(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {}, platform = null, spawnImpl = null, scraperTimeoutMs = SITE_SCRAPER_TIMEOUT_MS } = {}) {
    this.brain = brain
    this.cfg = cfg
    this.stateDir = stateDir
    this.fetchImpl = fetchImpl
    this.now = now
    this.sleep = sleep
    this.log = typeof log === 'function' ? log : () => {}
    this.platform = platform
    this.busy = new Set()
    fs.mkdirSync(stateDir, { recursive: true })
    this.spawnImpl = spawnImpl
    this.scraperTimeoutMs = scraperTimeoutMs
    this.scrapersStateDir = path.resolve(stateDir, 'scrapers')
    this.scrapersPyStateDir = join(this.scrapersStateDir, 'py-state')
    fs.mkdirSync(this.scrapersPyStateDir, { recursive: true })
    this.cacheDir = join(stateDir, 'cache')
    this.platformCursorsPath = join(stateDir, 'platform-cursors.json')
    const savedCursors = readJson(this.platformCursorsPath)
    this.platformCursors = savedCursors && savedCursors.cursors && typeof savedCursors.cursors === 'object' ? savedCursors.cursors : {}
    this.sourcesPath = join(stateDir, 'sources.json')
    this.cnPath = join(stateDir, 'cnmeme.json')
    const saved = readJson(this.sourcesPath)
    this.sources = saved && typeof saved === 'object' && saved.sources && typeof saved.sources === 'object' ? saved.sources : {}
    const cn = readJson(this.cnPath)
    this.cn = cn && typeof cn === 'object'
      ? { watermark: String(cn.watermark || ''), backfillOffset: Number(cn.backfillOffset) || 0, backfillDone: cn.backfillDone === true, fullDoneAt: String(cn.fullDoneAt || ''), lastRunAt: String(cn.lastRunAt || '') }
      : { watermark: '', backfillOffset: 0, backfillDone: false, fullDoneAt: '', lastRunAt: '' }
    // 1.6.0 详情队列：列表只负责发现，逐条取详情（带用法）后才入库。detailAt 记每个 slug 已取详情时的 updated_at。
    this.cn.detailQueue = Array.isArray(cn?.detailQueue) ? cn.detailQueue : []
    this.cn.detailAt = cn?.detailAt && typeof cn.detailAt === 'object' ? cn.detailAt : {}
    this.cn.detailSeeded = cn?.detailSeeded === true
    if (!this.cn.detailSeeded) this._seedCnDetails()
  }

  /** 升级后只跑一次：本地已有、没被主人手改/锁定、还缺用法或释义被截断的 cnmeme 条目，全部排进详情队列（存量回填）。 */
  _seedCnDetails() {
    const queued = new Set(this.cn.detailQueue.map((q) => q.slug))
    for (const rec of this.brain?.vault?.records?.values() || []) {
      if (rec.human || rec.locked) continue
      const src = (rec.sources || []).find((s) => s?.type === 'cnmeme')
      if (!src) continue
      if (this.brain._hasUsage?.(rec) && !/…$/.test(String(rec.summary || '').trim())) continue
      let slug = String(rec.slug || '')
      if (!slug) { try { slug = decodeURIComponent(String(src.url || '').split('/entry/')[1] || '') } catch { slug = '' } }
      slug = slug || rec.title
      if (queued.has(slug)) continue
      queued.add(slug)
      this.cn.detailQueue.push({ slug, title: rec.title })
    }
    this.cn.detailSeeded = true
    this._saveCn()
  }

  /**
   * 这条梗是 cnmeme 来的、还没取过详情（详情页通常自带用法和例句）：AI 补用法先别碰，等详情取完再说。
   * cnmeme 关着时不等，免得永远轮不到。
   */
  cnDetailPending(rec) {
    if (!this.cfg.cnmeme.enabled || !rec) return false
    const src = (rec.sources || []).find((s) => s?.type === 'cnmeme')
    if (!src) return false
    let slug = String(rec.slug || '')
    if (!slug) { try { slug = decodeURIComponent(String(src.url || '').split('/entry/')[1] || '') } catch { slug = '' } }
    slug = slug || rec.title
    return !Object.prototype.hasOwnProperty.call(this.cn.detailAt, slug)
  }

  /** 列表里的一条：已按这个版本取过详情就跳过；否则排进详情队列（不再用截断的列表摘要入库）。 */
  _cnTake(item, now, fetchedAt, stats) {
    stats.processed++
    const slug = String(item?.slug || item?.title || '')
    if (!slug || !cleanText(item?.title ?? '', 160)) return
    if (this.cn.detailAt[slug] && this.cn.detailAt[slug] === String(item.updated_at || '')) { stats.duplicates++; return }
    // 主人手改/锁定的条目，取了详情也不会覆盖，省掉这次请求。
    const local = this.brain?.vault?.locate?.(item.title)
    if (local?.path && (local.human || local.locked)) { stats.protected++; return }
    const q = this.cn.detailQueue.find((x) => x.slug === slug)
    if (q) q.item = item
    else { this.cn.detailQueue.push({ slug, title: item.title, item }); stats.queued = (stats.queued || 0) + 1 }
  }

  /**
   * 逐条取 cnmeme 详情并入库（用法、例句随详情一起写进去）。走 _request('cnmemeDetail')：独立每日上限、同样的间隔与封禁冷却。
   * 详情 404：有列表数据就退回用列表数据入库，否则丢掉这条；其它失败（封禁、上限、网络）就停下，队列原样留着下次续。
   */
  async runCnMemeDetails({ now = this.now(), max = CNMEME_DETAIL_PER_RUN } = {}) {
    const s = { detailRequests: 0, processed: 0, added: 0, review: 0, updated: 0, protected: 0, conflicts: 0, duplicates: 0 }
    if (this.busy.has('cnmemeDetail')) return s
    this.busy.add('cnmemeDetail')
    let done = 0
    try {
      while (this.cn.detailQueue.length && done < max) {
        if (this._blockedInfo('cnmeme', this.now())) break
        const q = this.cn.detailQueue[0]
        const res = await this._request('cnmemeDetail', `${CNMEME_BASE}/${encodeURIComponent(q.slug)}`, { headers: this._sourceHeadersJson('cnmeme') })
        if (res.sent) s.detailRequests++
        let item = null
        if (res.ok && res.json?.item?.title) item = res.json.item
        else if (res.ok || (res.kind === 'http' && res.status === 404)) item = q.item || null
        else {
          // 同一个站：详情被拦，列表也一起冷却。
          if (res.kind === 'blocked') { s.detailBlocked = true; if (res.sent) this._markBlocked(this._entry('cnmeme'), '详情' + (res.reason || ''), this.now()) }
          break
        }
        this.cn.detailQueue.shift()
        done++
        if (item) {
          const mapped = mapCnMemeItem({ slug: q.slug, ...item }, now, this.now().toISOString())
          if (mapped) {
            try { this._tallyIngest(s, this.brain.ingest(mapped, { mode: 'sync', now })) } catch (err) { s.error = String(err?.message || err).slice(0, 120) }
          }
          this.cn.detailAt[q.slug] = String(item.updated_at || q.item?.updated_at || '')
        } else {
          // 详情页没有（404）：记成已看过，这条的用法交给 AI 补。
          this.cn.detailAt[q.slug] = ''
        }
        if (done % 20 === 0) this._saveCn()
      }
    } finally {
      this.busy.delete('cnmemeDetail')
      this._saveCn()
    }
    s.detailQueue = this.cn.detailQueue.length
    return s
  }

  /** 「找一下这个梗」本地没有时：按标题试一次 cnmeme 详情（slug 一般就是标题），查到就按 cnmeme 来源正常入库。 */
  async cnmemeLookup(title, { now = this.now() } = {}) {
    if (!this.cfg.cnmeme.enabled) return null
    const slug = cleanText(title, 100)
    if (!slug) return null
    const res = await this._request('cnmemeDetail', `${CNMEME_BASE}/${encodeURIComponent(slug)}`, { headers: this._sourceHeadersJson('cnmeme') })
    if (!res.ok || !res.json?.item?.title) return null
    const item = res.json.item
    const mapped = mapCnMemeItem({ slug, ...item }, now, this.now().toISOString())
    if (!mapped) return null
    const r = this.brain.ingest(mapped, { mode: 'sync', now })
    if (r.path) {
      const s = String(item.slug || slug)
      this.cn.detailAt[s] = String(item.updated_at || '')
      this.cn.detailQueue = this.cn.detailQueue.filter((q) => q.slug !== s)
      this._saveCn()
    }
    return r
  }

  close() { try { this._saveSources() } catch { /* ignore */ } }

  _sourceCfg(id) {
    // 详情请求单独计数（每日上限另算），间隔、开关跟 cnmeme 走。
    if (id === 'cnmemeDetail') return { ...this.cfg.cnmeme, id, dailyCap: this.cfg.cnmeme.detailDailyCap ?? 0 }
    const map = { cnmeme: this.cfg.cnmeme, biliHot: this.cfg.biliHot, biliSuggest: this.cfg.biliSuggest, tiebaHot: this.cfg.tiebaHot, moegirl: this.cfg.moegirl, wiktionary: this.cfg.wiktionary }
    if (typeof id === 'string' && id.startsWith('platform:')) {
      const pid = id.slice('platform:'.length)
      const siteCfg = this.cfg.siteScrapers && this.cfg.siteScrapers[pid]
      if (SITE_SCRAPERS[pid] && siteCfg) {
        const paths = resolveScraperPaths({ scraperDir: this.cfg.siteScrapers.scraperDir, pythonPath: this.cfg.siteScrapers.pythonPath })
        return {
          id, enabled: siteCfg.enabled === true && paths.ok,
          intervalHours: siteCfg.intervalHours || SITE_SCRAPER_INTERVAL_HOURS, dailyCap: siteCfg.dailyCap || SITE_SCRAPER_DAILY_CAP,
          requestGapMs: 0, scraper: true,
        }
      }
      return {
        id, enabled: (this.cfg.platformSources || []).some((p) => String(p).toLowerCase() === pid.toLowerCase()),
        intervalHours: this.cfg.platform.intervalHours, dailyCap: this.cfg.platform.dailyCap, requestGapMs: this.cfg.platform.requestGapMs,
      }
    }
    return map[id] || null
  }

  _savePlatformCursors() {
    try { atomicWrite(this.platformCursorsPath, JSON.stringify({ version: 1, cursors: this.platformCursors }, null, 2)) } catch { /* ignore */ }
  }

  _entry(id) {
    let e = this.sources[id]
    if (!e || typeof e !== 'object') {
      e = this.sources[id] = { lastRequestAt: '', day: '', dayRequests: 0, lastRunAt: '', blocked: false, blockedReason: '', blockedAt: '', blockCount: 0, lastError: '', lastSuccessAt: '', attribution: '', lastResult: null }
    }
    return e
  }

  _saveSources() {
    try { atomicWrite(this.sourcesPath, JSON.stringify({ version: 1, sources: this.sources }, null, 2)) } catch { /* ignore */ }
  }

  _saveCn() {
    try { atomicWrite(this.cnPath, JSON.stringify({ version: 1, ...this.cn }, null, 2)) } catch { /* ignore */ }
  }

  _rollDay(e, now) {
    const day = localDay(now)
    if (e.day !== day) { e.day = day; e.dayRequests = 0 }
  }

  _blockedInfo(id, now = this.now()) {
    const e = this._entry(id)
    if (!e.blocked) return null
    const at = Date.parse(e.blockedAt || 0) || 0
    if (now.getTime() - at < BLOCK_COOLDOWN_MS) return { reason: e.blockedReason || 'blocked', at: e.blockedAt }
    e.blocked = false
    e.blockedReason = ''
    this._saveSources()
    return null
  }

  _markBlocked(e, reason, now) {
    e.blocked = true
    e.blockedReason = reason
    e.blockedAt = now.toISOString()
    e.blockCount = (Number(e.blockCount) || 0) + 1
    e.lastError = reason
    this._saveSources()
  }

  /** 统一出口：每日上限 → 最小间隔（sleep 到点）→ 诚实 UA → 403/429/验证页停源。 */
  async _request(id, url, { accept = 'json', headers = {} } = {}) {
    const cfg = this._sourceCfg(id)
    if (!cfg) return { ok: false, kind: 'unknown-source' }
    let e = this._entry(id)
    const blocked = this._blockedInfo(id, this.now())
    if (blocked) return { ok: false, kind: 'blocked', reason: blocked.reason }
    this._rollDay(e, this.now())
    if (cfg.dailyCap <= 0) return { ok: false, kind: 'cap' }
    if (e.dayRequests >= cfg.dailyCap) return { ok: false, kind: 'cap' }
    const last = Date.parse(e.lastRequestAt || '') || 0
    const wait = last + cfg.requestGapMs - this.now().getTime()
    if (wait > 0) await this.sleep(wait)
    const fetchNow = this.now()
    this._rollDay(e, fetchNow)
    if (e.dayRequests >= cfg.dailyCap) return { ok: false, kind: 'cap' }
    e.lastRequestAt = fetchNow.toISOString()
    e.dayRequests += 1
    this._saveSources()
    let res
    try {
      const init = { headers: { 'User-Agent': this.cfg.userAgent, Accept: accept === 'json' ? 'application/json, text/plain;q=0.8' : 'text/html, text/plain;q=0.8', ...headers } }
      if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) init.signal = AbortSignal.timeout(15_000)
      res = await (this.fetchImpl || globalThis.fetch)(url, init)
    } catch (err) {
      e.lastError = 'network: ' + String(err?.message || err).slice(0, 120)
      this._saveSources()
      return { ok: false, kind: 'network', sent: true }
    }
    let text = ''
    try { text = await res.text() } catch { /* ignore */ }
    e.httpStatus = res.status
    if (res.status === 403 || res.status === 429) {
      const reason = `HTTP ${res.status}`
      this._markBlocked(e, reason, this.now())
      this.log('warn', `梗百科采集源 ${id} 被拒绝（${reason}），已停止该源并冷却 24 小时。`)
      return { ok: false, kind: 'blocked', status: res.status, reason, sent: true }
    }
    if (!res.ok) {
      e.lastError = `HTTP ${res.status}`
      this._saveSources()
      return { ok: false, kind: 'http', status: res.status, sent: true }
    }
    if (accept === 'json') {
      try {
        const json = JSON.parse(text)
        e.lastError = ''
        return { ok: true, json, status: res.status, sent: true }
      } catch {
        if (BLOCK_RE.test(text.slice(0, 4000)) || /<html|<!doctype/i.test(text.slice(0, 200))) {
          const reason = '验证/风控页面'
          this._markBlocked(e, reason, this.now())
          this.log('warn', `梗百科采集源 ${id} 返回验证/风控页面，已停止该源并冷却 24 小时。`)
          return { ok: false, kind: 'blocked', reason, sent: true }
        }
        e.lastError = '非 JSON 响应'
        this._saveSources()
        return { ok: false, kind: 'bad-json', sent: true }
      }
    }
    return { ok: true, text, status: res.status, sent: true }
  }

  _sourceHeadersJson(id) {
    if (id === 'biliHot' || id === 'biliSuggest') return { Referer: 'https://www.bilibili.com/', Origin: 'https://www.bilibili.com' }
    if (id === 'tiebaHot') return { Referer: 'https://tieba.baidu.com/' }
    if (id === 'cnmeme') return { Referer: 'https://cnmeme.wiki/' }
    return {}
  }

  _tallyIngest(stats, res) {
    stats.processed++
    switch (res.action) {
      case 'added': stats.added++; break
      case 'review': stats.review++; break
      case 'merged': case 'updated': stats.updated++; break
      case 'protected': stats.protected++; if (res.conflict) stats.conflicts++; break
      case 'duplicate': stats.duplicates++; break
      default: break
    }
  }

  /** 首次导入后，用官方 JSON 里最新 updatedAt 作为 cnmeme 增量游标，避免立刻重复全量拉取。 */
  afterImport({ maxUpdatedAt, now = this.now() } = {}) {
    if (this.cn.backfillDone || this.cn.watermark) return false
    const iso = isoOrEmpty(maxUpdatedAt)
    if (!iso) return false
    this.cn.watermark = iso
    this.cn.backfillDone = true
    this.cn.backfillOffset = 0
    this.cn.fullDoneAt = now.toISOString()
    this._saveCn()
    return true
  }

  async runCnMeme({ now = this.now(), maxRequests = Infinity } = {}) {
    const cfg = this.cfg.cnmeme
    const stats = { ok: true, requests: 0, processed: 0, added: 0, review: 0, updated: 0, protected: 0, conflicts: 0, duplicates: 0, watermark: this.cn.watermark, backfillDone: this.cn.backfillDone, backfillOffset: this.cn.backfillOffset, incrementalCompleted: false, error: '' }
    let requests = 0
    let stop = false
    const fetchPage = async (offset, since) => {
      const u = new URL(CNMEME_BASE)
      u.searchParams.set('limit', String(CNMEME_PAGE_SIZE))
      u.searchParams.set('offset', String(offset))
      if (since) u.searchParams.set('updated_since', since)
      const res = await this._request('cnmeme', u.toString(), { headers: this._sourceHeadersJson('cnmeme') })
      if (res.sent) { stats.requests++; requests++ }
      if (!res.ok) return { err: res }
      if (!Array.isArray(res.json?.items)) return { err: { ok: false, kind: 'schema' } }
      return { items: res.json.items, hasMore: res.json.has_more === true }
    }
    // 1) 全量补全 / 周期对账（从持久 offset 续传）
    const fullDue = !this.cn.backfillDone || (this.cn.fullDoneAt && (now.getTime() - Date.parse(this.cn.fullDoneAt) > cfg.fullRefreshDays * 86_400_000))
    let backfillMax = ''
    if (fullDue && requests < maxRequests) {
      let offset = Number(this.cn.backfillOffset) || 0
      while (requests < maxRequests) {
        const page = await fetchPage(offset, '')
        if (page.err) { stop = true; stats.error = page.err.kind + (page.err.reason ? ':' + page.err.reason : ''); if (page.err.kind !== 'cap') stats.ok = false; break }
        const fetchedAt = this.now().toISOString()
        // 按页批量：每条入库都全量重建索引并重写 manifest，8k+ 条时会把宿主卡住。
        this.brain.vault.beginBatch()
        try {
          for (const item of page.items) {
            const ts = isoOrEmpty(item.updated_at)
            if (ts && (!backfillMax || Date.parse(ts) > Date.parse(backfillMax))) backfillMax = ts
            this._cnTake(item, now, fetchedAt, stats)
          }
        } finally { this.brain.vault.endBatch() }
        offset += page.items.length
        if (!page.hasMore || page.items.length < CNMEME_PAGE_SIZE) {
          this.cn.backfillDone = true
          this.cn.fullDoneAt = this.now().toISOString()
          this.cn.backfillOffset = 0
          if (!this.cn.watermark && backfillMax) this.cn.watermark = backfillMax
          offset = 0
          this._saveCn()
          break
        }
        this.cn.backfillOffset = offset
        this._saveCn()
        if (page.items.length === 0) break
      }
      if (!this.cn.backfillDone) this.cn.backfillOffset = offset
      this._saveCn()
    }
    // 2) 增量：updated_since=watermark，整轮翻完才推进 watermark
    if (!stop && requests < maxRequests) {
      const since = this.cn.watermark || ''
      let offset = 0
      let maxSeen = since
      let completed = false
      while (requests < maxRequests) {
        const page = await fetchPage(offset, since)
        if (page.err) {
          stats.error = page.err.kind + (page.err.reason ? ':' + page.err.reason : '')
          if (page.err.kind !== 'cap') stats.ok = false
          break
        }
        const fetchedAt = this.now().toISOString()
        // 按页批量：每条入库都全量重建索引并重写 manifest，8k+ 条时会把宿主卡住。
        this.brain.vault.beginBatch()
        try {
          for (const item of page.items) {
            const ts = isoOrEmpty(item.updated_at)
            if (ts && (!maxSeen || Date.parse(ts) > Date.parse(maxSeen))) maxSeen = ts
            this._cnTake(item, now, fetchedAt, stats)
          }
        } finally { this.brain.vault.endBatch() }
        offset += page.items.length
        if (!page.hasMore || page.items.length < CNMEME_PAGE_SIZE) { completed = true; break }
        if (page.items.length === 0) break
      }
      if (completed) {
        this.cn.watermark = maxSeen || since
        stats.incrementalCompleted = true
      }
    }
    this.cn.lastRunAt = this.now().toISOString()
    this._saveCn()
    // 列表只发现；本轮发现的先取一批详情入库，剩下的由 tick 每分钟续。
    const d = await this.runCnMemeDetails({ now })
    for (const k of ['added', 'review', 'updated', 'protected', 'conflicts', 'duplicates']) stats[k] += d[k]
    stats.detailRequests = d.detailRequests
    stats.detailQueue = this.cn.detailQueue.length
    if (d.error) stats.error = stats.error || d.error
    stats.watermark = this.cn.watermark
    stats.backfillDone = this.cn.backfillDone
    stats.backfillOffset = this.cn.backfillOffset
    return stats
  }

  _finishRun(id, now, result) {
    const e = this._entry(id)
    e.lastRunAt = (now || this.now()).toISOString()
    const extra = {}
    for (const k of ['attribution', 'details', 'errors', 'skipped', 'merged', 'updated', 'review', 'protected', 'duplicates', 'discovered', 'newCandidates', 'timedOut', 'reason', 'message']) {
      if (result?.[k] !== undefined) extra[k] = result[k]
    }
    if (result?.ok) {
      e.lastSuccessAt = e.lastRunAt
      e.lastResult = { ok: true, at: e.lastRunAt, processed: result.processed || 0, added: result.added || 0, matched: result.matched || 0, candidates: result.candidates || 0, ...extra }
    } else {
      e.lastResult = { ok: false, at: e.lastRunAt, reason: result?.reason || result?.error || 'error', ...extra, ...(result?.message ? { message: String(result.message).slice(0, 300) } : {}) }
    }
    this._saveSources()
  }

  _shortTitle(title) { return cleanText(title, 40) }

  async runBiliHot({ now = this.now() } = {}) {
    const stats = { ok: true, requests: 0, processed: 0, matched: 0, candidates: 0, added: 0 }
    const res = await this._request('biliHot', 'https://api.bilibili.com/x/web-interface/ranking/v2?rid=0&type=all', { headers: this._sourceHeadersJson('biliHot') })
    stats.requests++
    if (!res.ok) { stats.ok = false; stats.error = res.kind + (res.reason ? ':' + res.reason : ''); this._finishRun('biliHot', now, stats); return stats }
      if (res.json?.code !== 0) {
        if ([ -352, -412, -509 ].includes(res.json?.code)) {
        this._markBlocked(this._entry('biliHot'), `B站风控 code ${res.json.code}`, this.now())
      }
      stats.ok = false; stats.error = `API code ${res.json?.code}`; this._finishRun('biliHot', now, stats); return stats
    }
    const list = Array.isArray(res.json?.data?.list) ? res.json.data.list : []
    const unknown = []
    for (const item of list) {
      stats.processed++
      const title = cleanText(item?.title ?? '', 120)
      if (!title) continue
      const matched = this.brain.bumpHeatForText(title, 1)
      if (matched.length) { stats.matched += matched.length; continue }
      if (title.length >= 2 && title.length <= 16 && !/[\s，。！？、,.!?：:；;]/.test(title)) unknown.push({ title, bvid: String(item?.bvid || '') })
    }
    for (const item of unknown.slice(0, 3)) {
      const r = this.brain.addCandidate({
        title: item.title,
        source: { name: 'B站热门', type: 'bilibili-hot', url: item.bvid ? `https://www.bilibili.com/video/${item.bvid}` : 'https://www.bilibili.com/v/popular/rank/all', license: '平台公开数据，仅作生词线索与热度参考，不转载原文', fetched_at: now.toISOString() },
        tags: ['B站热门'], reason: 'B站热门榜标题线索', now,
      })
      if (r.action === 'review') stats.candidates++
    }
    stats.added = stats.matched
    this._finishRun('biliHot', now, stats)
    return stats
  }

  async runBiliSuggest({ now = this.now() } = {}) {
    const cfg = this.cfg.biliSuggest
    const stats = { ok: true, requests: 0, processed: 0, matched: 0, candidates: 0, added: 0 }
    let seeds = cfg.seeds.slice(0, 10)
    if (!seeds.length) {
      seeds = [...this.brain.vault.records.values()].filter((r) => r.status === 'active')
        .sort((a, b) => String(b.updated || '').localeCompare(String(a.updated || '')) || b.heat - a.heat)
        .slice(0, 5).map((r) => r.title)
    }
    for (const seed of seeds) {
      const u = new URL('https://s.search.bilibili.com/main/suggest')
      u.searchParams.set('term', seed)
      u.searchParams.set('main_ver', 'v1')
      const res = await this._request('biliSuggest', u.toString(), { headers: this._sourceHeadersJson('biliSuggest') })
      stats.requests++
      if (!res.ok) { stats.ok = false; stats.error = res.kind + (res.reason ? ':' + res.reason : ''); break }
      if (res.json?.code !== 0) {
        if ([-352, -412, -509].includes(res.json?.code)) this._markBlocked(this._entry('biliSuggest'), `B站风控 code ${res.json.code}`, this.now())
        stats.ok = false; stats.error = `API code ${res.json?.code}`; break
      }
      const tags = Array.isArray(res.json?.result?.tag) ? res.json.result.tag : []
      for (const tag of tags) {
        stats.processed++
        const term = stripTags(tag?.value ?? tag?.term ?? tag?.name ?? '')
        if (!term || term.length > 36) continue
        const matched = this.brain.bumpHeatForText(term, 0.3)
        if (matched.length) { stats.matched++; continue }
        if (stats.candidates >= 5) continue
        const r = this.brain.addCandidate({
          title: term,
          source: { name: 'B站搜索联想', type: 'bilibili-suggest', url: `https://search.bilibili.com/all?keyword=${encodeURIComponent(term)}`, license: '平台公开数据，仅作生词线索与热度参考，不转载原文', fetched_at: now.toISOString() },
          tags: ['B站联想'], reason: `B站搜索联想（种子：${seed}）`, now,
        })
        if (r.action === 'review') stats.candidates++
      }
    }
    this._finishRun('biliSuggest', now, stats)
    return stats
  }

  async runTiebaHot({ now = this.now() } = {}) {
    const stats = { ok: true, requests: 0, processed: 0, matched: 0, candidates: 0, added: 0 }
    const res = await this._request('tiebaHot', 'https://tieba.baidu.com/hottopic/browse/topicList', { headers: this._sourceHeadersJson('tiebaHot') })
    stats.requests++
    if (!res.ok) { stats.ok = false; stats.error = res.kind + (res.reason ? ':' + res.reason : ''); this._finishRun('tiebaHot', now, stats); return stats }
    const list = Array.isArray(res.json?.data?.bang_topic?.topic_list) ? res.json.data.bang_topic.topic_list : []
    const unknown = []
    for (const item of list) {
      stats.processed++
      const name = cleanText(item?.topic_name ?? '', 80)
      const desc = cleanText(item?.topic_desc ?? '', 200)
      if (!name) continue
      const matched = this.brain.bumpHeatForText(`${name} ${desc}`, 1)
      if (matched.length) { stats.matched += matched.length; continue }
      if (name.length >= 2 && name.length <= 16) unknown.push(name)
    }
    for (const name of [...new Set(unknown)].slice(0, 3)) {
      const r = this.brain.addCandidate({
        title: name,
        source: { name: '贴吧热榜', type: 'tieba-hot', url: 'https://tieba.baidu.com/hottopic/browse/topicList', license: '平台公开数据，仅作生词线索与热度参考，不转载原文', fetched_at: now.toISOString() },
        tags: ['贴吧热榜'], reason: '贴吧热榜话题线索', now,
      })
      if (r.action === 'review') stats.candidates++
    }
    this._finishRun('tiebaHot', now, stats)
    return stats
  }

  async runSource(id, { force = false, now = this.now(), maxRequests } = {}) {
    const cfg = this._sourceCfg(id)
    if (!cfg || id === 'moegirl') return { ok: false, reason: 'unknown-source' }
    if (!cfg.enabled && !force) return { ok: false, reason: 'disabled' }
    if (!force && this._blockedInfo(id, now)) return { ok: false, reason: 'blocked' }
    if (this.busy.has(id)) return { ok: false, reason: 'busy' }
    if (!force) {
      const e = this._entry(id)
      if (e.lastRunAt && now.getTime() - Date.parse(e.lastRunAt) < cfg.intervalHours * 3_600_000) return { ok: false, reason: 'not-due' }
    }
    this.busy.add(id)
    try {
      let result
      if (id === 'cnmeme') result = await this.runCnMeme({ now, maxRequests: maxRequests ?? Infinity })
      else if (id === 'biliHot') result = await this.runBiliHot({ now })
      else if (id === 'biliSuggest') result = await this.runBiliSuggest({ now })
      else if (id === 'tiebaHot') result = await this.runTiebaHot({ now })
      else if (typeof id === 'string' && id.startsWith('platform:')) {
        const pid = id.slice('platform:'.length)
        if (SITE_SCRAPERS[pid]) result = await this.runPlatform(pid, { now })
      }
      this._finishRun(id, now, result)
      return result
    } finally { this.busy.delete(id) }
  }

  async tick(now = this.now()) {
    const results = {}
    for (const id of ['cnmeme', 'biliHot', 'biliSuggest', 'tiebaHot']) {
      const cfg = this._sourceCfg(id)
      if (!cfg?.enabled) continue
      if (this._blockedInfo(id, now)) continue
      results[id] = await this.runSource(id, { now })
    }
    // cnmeme 详情回填：不等 6 小时间隔，每分钟一小批续传；被拦/到上限自己会停。
    if (this.cfg.cnmeme.enabled && this.cn.detailQueue.length && !this._blockedInfo('cnmeme', now)) {
      try { results.cnmemeDetail = await this.runCnMemeDetails({ now }) } catch (err) { results.cnmemeDetail = { ok: false, error: String(err?.message || err) } }
    }
    for (const pid of this.cfg.platformSources || []) {
      if (SITE_SCRAPERS[pid]) continue
      const sid = 'platform:' + pid
      try {
        const adapter = this.platform?.get(pid)
        if (!adapter || adapter.available === false) continue
        if (this._blockedInfo(sid, now)) continue
        const e = this._entry(sid)
        const last = Date.parse(e.lastRunAt || '') || 0
        if (last && now.getTime() - last < this.cfg.platform.intervalHours * 3_600_000) continue
        results[sid] = await this.runPlatform(pid, { now })
      } catch (err) { results[sid] = { ok: false, error: String(err?.message || err) } }
    }
    // 站点采集：独立开关/12h 间隔/每站每日详情上限；与平台适配器分开调度，避免与 platformSources 重复。
    for (const site of Object.keys(SITE_SCRAPERS)) {
      const sid = 'platform:' + site
      const cfg = this._sourceCfg(sid)
      if (!cfg?.enabled) continue
      if (this._blockedInfo(sid, now)) continue
      const e = this._entry(sid)
      const last = Date.parse(e.lastRunAt || '') || 0
      if (last && now.getTime() - last < cfg.intervalHours * 3_600_000) continue
      try { results[sid] = await this.runSource(sid, { now }) } catch (err) { results[sid] = { ok: false, error: String(err?.message || err) } }
    }
    return results
  }

  /**
   * 运行一个平台源适配器。请求全部经 limitedFetch → _request('platform:<id>')：每日上限、≥1.5s 间隔、403/429 停源 24h。
   * 带完整释义的候选走 ingest(import) 入库（新词 active，疑似重复进 review，已有条目不覆盖）；只有标题的热榜线索命中已知梗只加热度，未知标题进 review。
   */
  async runPlatform(id, { now = this.now() } = {}) {
    if (SITE_SCRAPERS[id]) return this.runScraper(id, { now })
    const adapter = this.platform?.get(id)
    if (!adapter) return { ok: false, reason: 'unknown-platform' }
    if (adapter.available === false) return { ok: false, reason: 'not-available', message: adapter.license }
    const sid = 'platform:' + id
    if (this.busy.has(sid)) return { ok: false, reason: 'busy' }
    this.busy.add(sid)
    const stats = { ok: true, requests: 0, processed: 0, matched: 0, candidates: 0, added: 0, merged: 0, updated: 0, review: 0, skipped: 0 }
    try {
      const signal = AbortSignal.timeout ? AbortSignal.timeout(15_000) : undefined
      const limitedFetch = async (url, init = {}) => {
        stats.requests++
        const res = await this._request(sid, String(url), { accept: 'json', headers: (init && init.headers) || {} })
        if (!res.ok) {
          const err = new Error(`${res.kind}${res.reason ? ':' + res.reason : ''}${res.status ? ' HTTP ' + res.status : ''}`)
          err.kind = res.kind
          err.status = res.status || 0
          throw err
        }
        return {
          ok: true, status: res.status || 200,
          json: async () => res.json,
          text: async () => (res.text !== undefined ? String(res.text) : JSON.stringify(res.json)),
          headers: { get: () => null },
        }
      }
      const limit = Number(adapter.pageSize) > 0 ? Math.min(1000, Number(adapter.pageSize)) : 20
      const res = await adapter.fetchCandidates({ cursor: this.platformCursors[id] ?? null, limit, fetch: limitedFetch, now, signal, cacheDir: this.cacheDir })
      const attribution = cleanText(res?.attribution ?? '', 300)
      stats.attribution = attribution
      this._entry(sid).attribution = attribution
      const nextCursor = res?.cursor ?? null
      if (this.platformCursors[id] !== nextCursor) {
        this.platformCursors[id] = nextCursor
        this._savePlatformCursors()
      }
      const sourceName = adapter.sourceName || `平台源:${adapter.label || id}`
      const sourceUrl = cleanText(res?.sourceUrl || adapter.homepage || '', 400)
      const license = adapter.license || '由平台适配器提供；使用前请确认其条款'
      // 本轮刚新建的候选不算「已有梗」，避免同一批热榜里后一条因包含前一条的子串而被误判为命中跳过。
      const createdTitles = new Set()
      // 词库一批可达数百条：批量写入，结束时只重建一次索引、落一次盘，避免逐条重写整个 manifest 卡死主线程。
      this.brain.vault.beginBatch()
      try {
        for (const c of Array.isArray(res?.candidates) ? res.candidates : []) {
          stats.processed++
          const term = cleanText(c?.term ?? '', 160)
          if (!term) { stats.skipped++; continue }
          const heat = Math.min(10, Math.max(1, Number(c?.heat) || 1))
          const givenSummary = cleanText(c?.summary ?? '', 1200)
          if (givenSummary) {
            const existing = this.brain.vault.locate(term)
            if (existing) { this.brain.bumpHeatForText(term, heat); stats.matched++; stats.skipped++; continue }
            const rec = {
              title: term, summary: givenSummary, origin: cleanText(c?.origin ?? '', 400), usage: cleanText(c?.usage ?? '', 400),
              examples: toList(c?.examples ?? [], 10, 300), aliases: toList(c?.aliases ?? [], 20, 80), keywords: toList(c?.keywords ?? [], 20, 80),
              tags: mergeUnique(['词库导入'], toList(c?.tags ?? [], 20, 40), 30),
              sources: [{ name: sourceName, type: `platform:${id}`, url: cleanText(c?.url ?? sourceUrl, 400), license, fetched_at: now.toISOString() }],
              first_seen: localDay(now), updated: localDay(now), heat: 1, locked: false, slug: '',
              // 2026-12-26 主人：词库直接收录混进三千多条普通词/小知识。先进审核区，过 AI 收录门槛再转正。
              ...(adapter.kind === 'dict' ? { status: 'review', review_reason: '词库导入，待 AI 判定是不是梗' } : { status: 'active' }),
            }
            let r
            try { r = this.brain.ingest(rec, { mode: 'import', now }) } catch (err) {
              stats.skipped++; this.log('warn', `平台源 ${id} 入库「${term}」失败：` + String(err?.message || err))
              continue
            }
            if (r.action === 'added') stats.added++
            else if (r.action === 'review') { stats.review++; stats.candidates++; createdTitles.add(term) }
            else if (r.action === 'merged') stats.merged++
            else if (r.action === 'updated') stats.updated++
            else stats.skipped++
            continue
          }
          // 热榜线索：命中已有梗只加热度；未知标题进审核区等待整理。
          const hits = this.brain.bumpHeatForText(term + (c?.hint ? ' ' + cleanText(c.hint, 80) : ''), heat).filter((t) => !createdTitles.has(t))
          if (hits.length) { stats.matched += hits.length; stats.skipped++; continue }
          const r = this.brain.addCandidate({
            title: term,
            source: { name: sourceName, type: `platform:${id}`, url: cleanText(c?.url ?? '', 400), license, fetched_at: now.toISOString() },
            tags: ['平台线索'], reason: `平台源线索（${adapter.label || id}）${c?.hint ? '：' + cleanText(c.hint, 80) : ''}`, now,
          })
          if (r.action === 'review') { stats.candidates++; createdTitles.add(term) }
        }
      } finally { this.brain.vault.endBatch() }
      this._finishRun(sid, now, stats)
      return stats
    } catch (err) {
      stats.ok = false
      stats.error = String(err?.message || err).slice(0, 200)
      if (err?.kind === 'blocked') stats.reason = 'blocked'
      this._finishRun(sid, now, stats)
      return stats
    } finally { this.busy.delete(sid) }
  }

  _scraperStatePath(site) { return join(this.scrapersStateDir, site + '.json') }

  _loadScraperState(site) {
    const saved = readJson(this._scraperStatePath(site))
    const state = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}
    if (!state.seen || typeof state.seen !== 'object' || Array.isArray(state.seen)) state.seen = {}
    state.version = 1
    return state
  }

  _saveScraperState(site, state) {
    try {
      fs.mkdirSync(this.scrapersStateDir, { recursive: true })
      atomicWrite(this._scraperStatePath(site), JSON.stringify({ version: 1, ...state }, null, 2))
    } catch { /* ignore */ }
  }

  /** 面板/工具可读的站点采集状态：未配置时也要说明原因。 */
  scraperStatus() {
    const out = {}
    const paths = resolveScraperPaths({ scraperDir: this.cfg.siteScrapers?.scraperDir, pythonPath: this.cfg.siteScrapers?.pythonPath })
    for (const site of Object.keys(SITE_SCRAPERS)) {
      const sid = 'platform:' + site
      const cfg = this._sourceCfg(sid)
      const e = this._entry(sid)
      const state = this._loadScraperState(site)
      out[site] = {
        id: site, label: SITE_SCRAPERS[site].label, enabled: !!cfg?.enabled, configured: paths.ok, available: paths.ok,
        reason: paths.ok ? '' : paths.error,
        intervalHours: cfg?.intervalHours ?? SITE_SCRAPER_INTERVAL_HOURS, dailyCap: cfg?.dailyCap ?? SITE_SCRAPER_DAILY_CAP,
        detailDay: state.detailDay || '', detailCount: Number(state.detailCount) || 0, seen: Object.keys(state.seen || {}).length,
        lastRunAt: e.lastRunAt || '', lastSuccessAt: e.lastSuccessAt || '', lastError: e.lastError || '',
        blocked: e.blocked === true, blockedReason: e.blockedReason || '', lastResult: e.lastResult || null,
      }
    }
    return out
  }

  async _scrapeCall(paths, site, args) {
    const r = await runScrapeProcess({
      python: paths.python, script: paths.script, args: [site, ...args], cwd: paths.dir,
      timeoutMs: this.scraperTimeoutMs, spawnImpl: this.spawnImpl,
    })
    const parsed = parseScrapeLines(r.stdout)
    return { ...r, ...parsed }
  }

  _scraperEntry(site, candidate, record, now) {
    const spec = SITE_SCRAPERS[site]
    const title = cleanText(record.title || candidate.title, 160)
    const sourceTags = toList(record.tags ?? candidate.tags ?? [], 20, 40).filter((t) => t && t !== title)
    return {
      title,
      summary: String(record.summary || candidate.summary || '').trim(),
      origin: String(record.origin || '').trim(),
      usage: String(record.usage || '').trim(),
      examples: toList(record.examples ?? [], 30, 500),
      aliases: toList(record.aliases ?? [], 80, 80),
      keywords: [],
      tags: mergeUnique([SITE_SCRAPE_TAG], sourceTags, 30),
      sources: [{
        name: spec.sourceName, type: `site:${site}`, url: cleanText(record.url || candidate.url, 500),
        license: SITE_SCRAPE_LICENSE, fetched_at: now.toISOString(),
      }],
      first_seen: localDay(now), updated: /^\d{4}-\d{2}-\d{2}/.test(String(record.updatedAt || '')) ? String(record.updatedAt).slice(0, 10) : localDay(now),
      heat: 1, status: 'active', locked: false, slug: '',
    }
  }

  /**
   * 站点采集一轮：latest/feed 发现 → 逐条 detail（子进程调用 scrape.py）→ brain.ingest(mode:'link')。
   * 所有网络请求在 Python 侧限速；这里只处理退出码、去重、每日详情上限与状态。
   */
  async runScraper(site, { now = this.now() } = {}) {
    const spec = SITE_SCRAPERS[site]
    if (!spec) return { ok: false, reason: 'unknown-source' }
    const sid = 'platform:' + site
    const e = this._entry(sid)
    const stats = {
      ok: false, site, requests: 0, discovered: 0, newCandidates: 0, candidates: 0, processed: 0, details: 0,
      added: 0, merged: 0, updated: 0, review: 0, duplicates: 0, protected: 0, skipped: 0, errors: 0, reason: '', message: '',
    }
    const finish = () => { this._finishRun(sid, now, stats); return stats }
    // 每日详情上限跟档位走（少收 20 / 正常 40 / 多收 80）；没设档位时仍是 40。
    const cap = this.cfg.siteScrapers?.[site]?.dailyCap || SITE_SCRAPER_DAILY_CAP
    try {
      const paths = resolveScraperPaths({ scraperDir: this.cfg.siteScrapers?.scraperDir, pythonPath: this.cfg.siteScrapers?.pythonPath })
      if (!paths.ok) { stats.reason = 'disabled'; stats.message = paths.error; return finish() }
      if (this._blockedInfo(sid, now)) { stats.reason = 'blocked'; return finish() }
      const state = this._loadScraperState(site)
      const today = localDay(now)
      if (state.detailDay !== today) { state.detailDay = today; state.detailCount = 0 }
      const seen = state.seen
      if ((Number(state.detailCount) || 0) >= cap) {
        stats.ok = true; stats.reason = 'daily-cap'; stats.message = `今日详情已达上限 ${cap} 条`
        this._saveScraperState(site, state)
        return finish()
      }
      const discovery = await this._scrapeCall(paths, site, ['--mode', spec.discovery, '--limit', String(SITE_SCRAPER_DISCOVERY_LIMIT), '--state-dir', this.scrapersPyStateDir])
      stats.requests++
      if (discovery.timedOut || discovery.spawnError) {
        stats.errors++; stats.reason = discovery.timedOut ? 'timeout' : 'spawn'; stats.timedOut = discovery.timedOut
        stats.message = discovery.timedOut ? `发现阶段超时（${this.scraperTimeoutMs}ms），已 kill 子进程` : String(discovery.spawnError || '子进程启动失败').slice(0, 200)
        return finish()
      }
      if (discovery.code === 3) {
        this._markBlocked(e, `站点采集被拦（${discovery.blocked?.reason || 'HTTP ' + (discovery.blocked?.status || '')}）`, now)
        stats.reason = 'blocked'; stats.message = String(discovery.blocked?.reason || 'blocked').slice(0, 200)
        return finish()
      }
      if (discovery.code === 2) {
        stats.reason = 'config'; stats.message = cleanText(discovery.stderr || 'scrape.py 参数/路径错误（退出码 2）', 200)
        return finish()
      }
      if (discovery.code !== 0) {
        stats.errors++; stats.reason = 'failed'
        stats.message = cleanText(discovery.error?.message || discovery.stderr || `发现阶段失败（退出码 ${discovery.code}）`, 200)
        return finish()
      }
      const discovered = (discovery.records || []).filter((r) => r && cleanText(r.title, 160) && /^https?:\/\//i.test(String(r.url || '')))
      stats.discovered = discovered.length
      const fresh = []
      const batchUrls = new Set()
      for (const cand of discovered) {
        const url = cleanText(cand.url, 500)
        const key = url.toLowerCase()
        if (seen[url] || seen[key] || batchUrls.has(key)) continue
        batchUrls.add(key)
        fresh.push({ ...cand, url })
      }
      stats.newCandidates = fresh.length
      const remaining = Math.max(0, cap - (Number(state.detailCount) || 0))
      const todo = fresh.slice(0, remaining)
      stats.processed = todo.length
      let failed = false
      for (const cand of todo) {
        if ((Number(state.detailCount) || 0) >= cap) { stats.ok = true; stats.reason = 'daily-cap'; break }
        const detail = await this._scrapeCall(paths, site, ['--mode', 'detail', '--url', cand.url, '--limit', '1', '--state-dir', this.scrapersPyStateDir])
        stats.requests++
        if (detail.timedOut || detail.spawnError) {
          stats.errors++; failed = true; stats.reason = detail.timedOut ? 'timeout' : 'spawn'; stats.timedOut = detail.timedOut
          stats.message = detail.timedOut ? `详情超时（${this.scraperTimeoutMs}ms）：${cand.url}` : String(detail.spawnError || '子进程启动失败').slice(0, 200)
          break
        }
        if (detail.code === 3) {
          this._markBlocked(e, `站点采集被拦（${detail.blocked?.reason || 'HTTP ' + (detail.blocked?.status || '')}）`, now)
          failed = true; stats.reason = 'blocked'; stats.message = String(detail.blocked?.reason || 'blocked').slice(0, 200)
          break
        }
        if (detail.code === 2) {
          failed = true; stats.reason = 'config'; stats.message = cleanText(detail.stderr || 'scrape.py 参数/路径错误（退出码 2）', 200)
          break
        }
        if (detail.code !== 0) {
          stats.errors++; failed = true; stats.reason = 'failed'
          stats.message = cleanText(detail.error?.message || detail.stderr || `详情失败（退出码 ${detail.code}）：${cand.url}`, 200)
          break
        }
        const record = (detail.records || []).find((r) => r && cleanText(r.title, 160))
        if (!record) {
          stats.errors++; failed = true; stats.reason = 'parse'; stats.message = `详情解析为空：${cand.url}`
          break
        }
        const entry = this._scraperEntry(site, cand, record, now)
        let res
        try { res = this.brain.ingest(entry, { mode: 'link', now }) } catch (err) {
          stats.errors++; stats.skipped++; failed = true; stats.reason = 'ingest'; stats.message = String(err?.message || err).slice(0, 200)
          this.log('warn', `站点采集 ${site} 入库「${entry.title}」失败：` + stats.message)
          break
        }
        stats.details++
        if (res.action === 'added') stats.added++
        else if (res.action === 'review') { stats.review++; stats.candidates++ }
        else if (res.action === 'merged') stats.merged++
        else if (res.action === 'duplicate') stats.duplicates++
        else if (res.action === 'protected') stats.protected++
        else stats.skipped++
        seen[cand.url] = { fetchedAt: now.toISOString(), title: entry.title }
        state.detailCount = (Number(state.detailCount) || 0) + 1
        this._saveScraperState(site, state)
      }
      if (!failed && stats.ok !== true && stats.reason === '') stats.ok = true
      if (stats.reason === 'daily-cap') stats.ok = true
      this._saveScraperState(site, state)
      return finish()
    } catch (err) {
      stats.ok = false
      stats.reason = stats.reason || 'error'
      stats.message = String(err?.message || err).slice(0, 200)
      this.log('warn', `站点采集 ${site} 异常：` + stats.message)
      return finish()
    }
  }

  /** 萌娘百科在线补全：只返回本次工具结果引用，不写入 vault；CC BY-NC-SA。 */
  async moegirlLookup(query, limit = 2) {
    if (!this.cfg.moegirl.enabled) return []
    const q = cleanText(query, 80)
    if (!q) return []
    const u = new URL('https://zh.moegirl.org.cn/api.php')
    u.searchParams.set('action', 'query')
    u.searchParams.set('generator', 'search')
    u.searchParams.set('gsrsearch', q)
    u.searchParams.set('gsrlimit', String(Math.max(1, Math.min(5, limit))))
    u.searchParams.set('prop', 'extracts')
    u.searchParams.set('exintro', '1')
    u.searchParams.set('explaintext', '1')
    u.searchParams.set('format', 'json')
    const res = await this._request('moegirl', u.toString())
    if (!res.ok) return []
    const pages = Object.values(res.json?.query?.pages || {})
    return pages.sort((a, b) => (a.index || 0) - (b.index || 0)).map((p) => ({
      title: cleanText(p.title, 100),
      summary: cleanText(p.extract || '', 600),
      aliases: [],
      source: '萌娘百科',
      url: 'https://zh.moegirl.org.cn/' + encodeURIComponent(String(p.title || '')),
      license: 'CC BY-NC-SA（萌娘百科，仅查询时引用，不写入梗库）',
      status: 'external',
    })).filter((x) => x.title && x.summary)
  }

  /** 维基词典在线引用：只返回本次工具结果引用，不写入 vault；CC BY-SA 4.0。 */
  async wiktionaryLookup(query, limit = 2) {
    if (!this.cfg.wiktionary?.enabled) return []
    const q = cleanText(query, 80)
    if (!q) return []
    const u = new URL('https://zh.wiktionary.org/w/api.php')
    u.searchParams.set('action', 'query')
    u.searchParams.set('generator', 'search')
    u.searchParams.set('gsrsearch', q)
    u.searchParams.set('gsrlimit', String(Math.max(1, Math.min(3, limit))))
    u.searchParams.set('prop', 'revisions')
    u.searchParams.set('rvprop', 'content')
    u.searchParams.set('rvslots', 'main')
    u.searchParams.set('format', 'json')
    u.searchParams.set('formatversion', '2')
    try {
      const res = await this._request('wiktionary', u.toString(), { accept: 'json' })
      if (!res.ok) return []
      const pages = Array.isArray(res.json?.query?.pages) ? res.json.query.pages : []
      return pages.slice().sort((a, b) => (a.index || 0) - (b.index || 0)).map((p) => {
        const title = cleanText(p?.title, 100)
        const content = p?.revisions?.[0]?.slots?.main?.content ?? ''
        const summary = wikitextSummary(content, 180)
        return {
          title, summary, aliases: [], source: '维基词典',
          url: 'https://zh.wiktionary.org/wiki/' + encodeURIComponent(title),
          license: 'CC BY-SA 4.0（维基词典，仅查询时引用，不写入梗库；署名：维基词典贡献者）',
          status: 'external',
        }
      }).filter((x) => x.title && x.summary)
    } catch (err) {
      this.log('warn', '维基词典查询失败：' + String(err?.message || err).slice(0, 120))
      return []
    }
  }
}

const WIKT_SKIP_SECTION = /^(延伸閱讀|延伸阅读|參見|参见|參考|参考|相關|相关|外部連結|外部链接|參考文獻|参考文献|參閱|参阅|注釋|注释|來源|来源)/

/** 去掉 {{模板}}（含嵌套，最多 8 层）与未闭合模板。 */
function stripWikiTemplates(s) {
  let out = String(s || '')
  for (let i = 0; i < 8; i++) {
    const next = out.replace(/\{\{[^{}]*\}\}/g, '')
    if (next === out) break
    out = next
  }
  return out.replace(/\{\{[\s\S]*$/, '')
}

function cleanWikiInline(s) {
  let t = String(s || '')
  t = t.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<ref[^>]*\/>/gi, ' ').replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, ' ')
  t = stripWikiTemplates(t)
  t = t.replace(/\{-\|?/g, '').replace(/-\}/g, '')
  t = t.replace(/\[\[([^\]|]*)\|([^\]]*)\]\]/g, '$2').replace(/\[\[([^\]]*)\]\]/g, '$1')
  t = t.replace(/\[(?:https?:)?\/\/[^\s\]]+\s*([^\]]*)\]/g, '$1').replace(/\[(?:https?:)?\/\/[^\s\]]+\]/g, '')
  t = t.replace(/'''?/g, '').replace(/<\/?[a-zA-Z][^>]*>/g, '').replace(/__[A-Z]+__/g, '')
  return t.replace(/\s+/g, ' ').trim()
}

/**
 * 从维基词典 wikitext 提取简短释义：优先取「# 定义」行（到延伸阅读/参见等段为止），没有定义行再回退取正文散文。
 * 纯函数，便于离线测试。
 */
export function wikitextSummary(content, max = 180) {
  const text = String(content || '').replace(/\r\n?/g, '\n')
  if (!text.trim()) return ''
  const defs = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    const h = /^(={2,})\s*(.*?)\s*\1$/.exec(line)
    if (h) {
      if (WIKT_SKIP_SECTION.test(h[2].replace(/\s+/g, ''))) break
      continue
    }
    if (/^#\s+/.test(line) && !/^#[*:：]/.test(line)) {
      const c = cleanWikiInline(line.replace(/^#\s+/, ''))
      if (c && !defs.includes(c)) defs.push(c)
    }
  }
  let out = defs.join('；')
  if (!out) {
    const paras = []
    for (const raw of text.split('\n')) {
      const line = raw.trim()
      if (!line || /^[={|!]/.test(line) || /^[*#;:]/.test(line) || /^\[\[(Category|分類|分类)/i.test(line)) continue
      const c = cleanWikiInline(line)
      if (c && c.length >= 4) paras.push(c)
      if (paras.length >= 3) break
    }
    out = paras.join('；')
  }
  return cleanText(out, max).replace(/[。；;]+$/, '')
}
