// 配置默认值与归一化（把面板/宿主传入的扁平配置变成内部结构，并强制下限）。
export const DEFAULTS = {
  vaultPath: '',
  indexCache: true,
  autoInject: true,
  injectMax: 4,
  injectHot: 3,
  injectMaxChars: 180,
  toolHint: true,
  lookupLimit: 4,
  officialJsonPath: '',
  v1DbPath: '',
  cnmemeEnabled: true,
  cnmemeIntervalHours: 6,
  cnmemeDailyCap: 300,
  cnmemeFullRefreshDays: 7,
  cnmemeRequestGapMs: 1600,
  biliHotEnabled: true,
  biliHotIntervalHours: 24,
  biliHotDailyCap: 8,
  biliSuggestEnabled: true,
  biliSuggestIntervalHours: 12,
  biliSuggestDailyCap: 30,
  biliSuggestSeeds: '',
  biliHotRequestGapMs: 1600,
  biliSuggestRequestGapMs: 1600,
  tiebaHotEnabled: true,
  tiebaHotIntervalHours: 12,
  tiebaHotDailyCap: 6,
  tiebaHotRequestGapMs: 1600,
  moegirlEnabled: true,
  moegirlDailyCap: 20,
  moegirlRequestGapMs: 1600,
  groupTermsEnabled: true,
  groupMinOccurrences: 5,
  groupMinGroups: 2,
  llmEnabled: true,
  llmProvider: '',
  llmModel: '',
  // 1.6.0：审新词、补用法、复审共用这一份（原补用法单独的 llmUsageDailyTokenCap 已并进来）。
  llmDailyTokenCap: 400000,
  // 2026-12-24：600 时约 13% 的回答被截断成半个 JSON（线上用量记录里输出恰好 600），解析失败白花额度。
  llmMaxTokensPerCall: 1200,
  llmMaxTermsPerRun: 2,
  // 2026-12-23 设置页露出：AI 把握 ≥ 这个值才收录（只来自热榜/群聊线索的门槛更高，默认 0.85），默认与常量 AUTO_ACCEPT 一致（2026-12-25 从 0.7 提到 0.8）。
  llmAcceptConfidence: 0.8,
  // 2026-12-25 已收录复审：补写用不完额度、待审核没堆积时，定期抽查已收录条目，非梗移进回收站。
  llmRecheckEnabled: true,
  llmUsageFillEnabled: true,
  // 2026-12-23 待审核追赶：backlog 超过阈值时临时放大每日预算与每轮条数，backlog 降下去后自动收回。
  llmCatchupEnabled: true,
  llmCatchupBacklogThreshold: 50,
  llmCatchupMultiplier: 3,
  llmCatchupMaxDailyTokenCap: 600000,
  llmCatchupMaxPerRun: 20,
  heatHalfLifeDays: 14,
  staleHeatBelow: 0.05,
  staleAfterDays: 120,
  // 2026-12-23 接梗优先最近的梗：按 first_seen 新近度在同档匹配里加权（见 lib/search.mjs recencyOf）。
  recencyEnabled: true,
  recencyWeight: 0.3,
  recencyHalfLifeDays: 7,
  watchDebounceMs: 400,
  reconcileMinutes: 10,
  userAgent: 'AuraBot/2.0 (MemeVault; personal AuraBot plugin; non-commercial)',
  // 内置平台源默认全开：百度热搜、抖音热榜（公开匿名接口）、chinese-meme-dict（GitHub CC BY 4.0 词库，走平台源适配器）。
  platformSources: 'baiduHot,douyinHot,memeDict',
  platformIntervalHours: 6,
  platformDailyCap: 20,
  platformRequestGapMs: 1600,
  wiktionaryEnabled: true,
  wiktionaryDailyCap: 20,
  wiktionaryRequestGapMs: 1600,
  // 站点采集（子进程调用外部 scrape.py）：梗百科 / 梗8；固定间隔 12h、每站每日详情 40 条。
  gengbaikeEnabled: true,
  geng8Enabled: true,
  pythonPath: '',
  scraperDir: '',
  // 2026-12-22 设置精简：一个档位管一堆细项（见 LEVELS）。没设档位时（旧配置、测试）按细项走。
  collectLevel: 'normal',
  aiLevel: 'normal',
  onlineLookup: true,
}

/** 收新梗档位：间隔乘 every，每日上限乘 cap。off = 全部采集源关掉。 */
const COLLECT = { off: null, low: { every: 2, cap: 0.5 }, normal: { every: 1, cap: 1 }, high: { every: 0.5, cap: 2 } }
/** AI 审核档位：每天额度（token）与每 10 分钟审几个。 */
// 1.6.0：额度同时管审新词、补用法、复审，正常档给 40 万。
const AI = { off: null, save: { dailyTokenCap: 100000, maxTermsPerRun: 2 }, normal: { dailyTokenCap: 400000, maxTermsPerRun: 4 }, fast: { dailyTokenCap: 1000000, maxTermsPerRun: 8 } }
export const LEVELS = Object.freeze({ collectLevel: Object.keys(COLLECT), aiLevel: Object.keys(AI) })

// ---------- 档位说明（数字全部从上面的表现算，改表说明跟着变） ----------
const COLLECT_SOURCES = [
  ['cnmeme', 'cnmeme 网站'], ['biliHot', 'B站热门'], ['biliSuggest', 'B站联想'], ['tiebaHot', '贴吧热榜'],
]
const SITE_BASE = { intervalHours: 12, dailyCap: 40 } // 与 sitescrapers.mjs 的 SITE_SCRAPER_INTERVAL_HOURS / DAILY_CAP 一致
const hoursText = (h) => (h % 24 === 0 ? (h === 24 ? '每天' : `每 ${h / 24} 天`) : `每 ${h} 小时`)

/** 某一收集档位下各来源的间隔与每日上限，以及按全开算的每天访问总上限。 */
export function collectPlan(level) {
  const lv = COLLECT[level]
  if (!lv) return null
  const iv = (h) => Math.max(1, h * lv.every)
  const rows = COLLECT_SOURCES.map(([k, label]) => ({ label, hours: iv(DEFAULTS[`${k}IntervalHours`]), cap: Math.round(DEFAULTS[`${k}DailyCap`] * lv.cap), each: 1 }))
  rows.push({ label: '百度热搜/抖音热榜/梗词库', hours: iv(DEFAULTS.platformIntervalHours), cap: Math.round(DEFAULTS.platformDailyCap * lv.cap), each: 3 })
  rows.push({ label: '梗百科/梗8 网站', hours: iv(SITE_BASE.intervalHours), cap: Math.round(SITE_BASE.dailyCap * lv.cap), each: 2, unit: '条' })
  return { rows, total: rows.reduce((n, r) => n + r.cap * r.each, 0) }
}

/** 每审一个词大约花多少 token（线上 12-23 实测 286 次共 29.9 万 ≈ 1050）。 */
export const TOKENS_PER_TERM = 1000
/** 某一 AI 档位：每天额度、每 10 分钟几个、一天大约能审几个（额度和速度取小的）。 */
export function aiPlan(level) {
  const lv = AI[level]
  if (!lv) return null
  const perDay = Math.min(Math.floor(lv.dailyTokenCap / TOKENS_PER_TERM), lv.maxTermsPerRun * 144)
  return { dailyTokenCap: lv.dailyTokenCap, perRun: lv.maxTermsPerRun, perDay }
}

const LEVEL_NAME = { collectLevel: { off: '不收', low: '少收', normal: '正常', high: '多收' }, aiLevel: { off: '不审', save: '省着用', normal: '正常', fast: '快一点' } }
const wan = (n) => (n >= 10000 && n % 10000 === 0 ? `${n / 10000} 万` : String(n))

/** 收新梗档位的完整说明（设置页描述用）。 */
export function collectLevelNote() {
  const parts = ['不收：所有来源都停。']
  for (const level of ['low', 'normal', 'high']) {
    const p = collectPlan(level)
    const list = p.rows.map((r) => `${r.label}${hoursText(r.hours)}看一次、每天${r.each > 1 ? '各' : ''}最多 ${r.cap} ${r.unit || '次'}`).join('；')
    parts.push(`${LEVEL_NAME.collectLevel[level]}：${list}。合计每天最多约 ${p.total} 次。`)
  }
  parts.push('档位只管「多久看一次、每天最多几次」；哪些来源开着由「梗从哪来」页的开关决定，档位不会把你关掉的来源重新打开。被网站拦了会自动停 24 小时。')
  return parts.join(' ')
}

/** AI 审核档位的完整说明（设置页描述用）。 */
export function aiLevelNote() {
  const parts = ['不审：新词一直留在「待审核」，也不补用法、不复审。']
  for (const level of ['save', 'normal', 'fast']) {
    const p = aiPlan(level)
    parts.push(`${LEVEL_NAME.aiLevel[level]}：每天 ${wan(p.dailyTokenCap)} token，每 10 分钟最多审 ${p.perRun} 个，一天大约能审 ${p.perDay} 个词。`)
  }
  const c = DEFAULTS
  parts.push(`按每个词约 ${TOKENS_PER_TERM} token 估。这份额度三件事共用：先审新词（收录时必须写出用法和例句，没写的不收），再给已收录但缺用法的梗补用法，最后复审已收录的梗。开着「AI 审核」页的「堆多了自动加速」时，待审核超过 ${c.llmCatchupBacklogThreshold} 条会临时把额度和每轮个数放大 ${c.llmCatchupMultiplier} 倍（每天最多 ${wan(c.llmCatchupMaxDailyTokenCap)} token、每轮最多 ${c.llmCatchupMaxPerRun} 个），追上后自动恢复。只发词本身，不发聊天原文。`)
  return parts.join(' ')
}

/** 档位选项的短标签（下拉里显示）。 */
export function levelChoices(key) {
  if (key === 'collectLevel') return Object.keys(COLLECT).map((v) => [v, COLLECT[v] ? `${LEVEL_NAME.collectLevel[v]}（每天最多约 ${collectPlan(v).total} 次）` : `${LEVEL_NAME.collectLevel[v]}`])
  return Object.keys(AI).map((v) => [v, AI[v] ? `${LEVEL_NAME.aiLevel[v]}（一天约 ${aiPlan(v).perDay} 个词）` : `${LEVEL_NAME.aiLevel[v]}（新词一直等着）`])
}

/**
 * 把档位展开成细项（覆盖存档里的旧细项值，旧值不删）。
 * 2026-12-23：档位只覆盖设置页里藏起来的间隔/上限/额度；露出来的来源开关与档位取「且」，
 * 不再被档位强制打开（宿主会把默认值也存进配置，分不出"用户改过"，所以不用"手改优先"那套）。
 */
function expandLevels(raw) {
  const out = { ...raw }
  if (Object.hasOwn(COLLECT, raw.collectLevel)) {
    const lv = COLLECT[raw.collectLevel]
    const srcs = ['cnmeme', 'biliHot', 'biliSuggest', 'tiebaHot']
    for (const s of srcs) {
      out[`${s}Enabled`] = lv !== null && bool(raw[`${s}Enabled`], true)
      if (lv) {
        out[`${s}IntervalHours`] = Math.max(1, DEFAULTS[`${s}IntervalHours`] * lv.every)
        out[`${s}DailyCap`] = Math.round(DEFAULTS[`${s}DailyCap`] * lv.cap)
      }
    }
    out.gengbaikeEnabled = lv !== null && bool(raw.gengbaikeEnabled, true)
    out.geng8Enabled = lv !== null && bool(raw.geng8Enabled, true)
    if (lv === null) out.platformSources = ''
    else {
      out.platformIntervalHours = Math.max(1, DEFAULTS.platformIntervalHours * lv.every)
      out.platformDailyCap = Math.round(DEFAULTS.platformDailyCap * lv.cap)
      out.siteEvery = lv.every
      out.siteCap = lv.cap
    }
  }
  if (Object.hasOwn(AI, raw.aiLevel)) {
    const lv = AI[raw.aiLevel]
    out.llmEnabled = lv !== null
    // 每次输出上限不露出，宿主会把旧默认 600 存进配置，所以跟着档位刷成当前默认值。
    if (lv) { out.llmDailyTokenCap = lv.dailyTokenCap; out.llmMaxTermsPerRun = lv.maxTermsPerRun; out.llmMaxTokensPerCall = DEFAULTS.llmMaxTokensPerCall }
  }
  if (typeof raw.onlineLookup === 'boolean') { out.moegirlEnabled = raw.onlineLookup; out.wiktionaryEnabled = raw.onlineLookup }
  return out
}

const num = (value, fallback) => {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}
const clamp = (value, lo, hi, fallback) => Math.min(hi, Math.max(lo, num(value, fallback)))
const bool = (value, fallback) => (value === undefined || value === null || value === '' ? fallback : value === true || value === 'true' || value === 1 || value === '1' ? true : value === false || value === 'false' || value === 0 || value === '0' ? false : fallback)
const str = (value, fallback) => (typeof value === 'string' && value.trim() ? value.trim() : fallback)

export function resolveConfig(input = {}) {
  const raw = expandLevels(input || {})
  const d = DEFAULTS
  const gap = (key) => Math.max(1500, Math.round(num(raw[key], d[key])))
  const cnmemeInterval = Math.max(1, num(raw.cnmemeIntervalHours, d.cnmemeIntervalHours))
  return {
    vaultPath: typeof raw.vaultPath === 'string' ? raw.vaultPath.trim() : '',
    indexCache: bool(raw.indexCache, d.indexCache),
    autoInject: bool(raw.autoInject, d.autoInject),
    injectMax: clamp(raw.injectMax, 0, 10, d.injectMax),
    injectHot: clamp(raw.injectHot, 0, 10, d.injectHot),
    injectMaxChars: clamp(raw.injectMaxChars, 40, 1000, d.injectMaxChars),
    toolHint: bool(raw.toolHint, d.toolHint),
    lookupLimit: clamp(raw.lookupLimit, 1, 10, d.lookupLimit),
    officialJsonPath: typeof raw.officialJsonPath === 'string' ? raw.officialJsonPath.trim() : '',
    v1DbPath: typeof raw.v1DbPath === 'string' ? raw.v1DbPath.trim() : '',
    cnmeme: {
      id: 'cnmeme', enabled: bool(raw.cnmemeEnabled, d.cnmemeEnabled), intervalHours: cnmemeInterval,
      dailyCap: clamp(raw.cnmemeDailyCap, 0, 2000, d.cnmemeDailyCap), fullRefreshDays: Math.max(1, num(raw.cnmemeFullRefreshDays, d.cnmemeFullRefreshDays)),
      requestGapMs: gap('cnmemeRequestGapMs'),
      // 1.6.0：逐条取详情（带用法）每天最多几次；存量约 8.5k 条，约 3 天补完。内部常量，不进设置页。
      detailDailyCap: 3000,
    },
    biliHot: {
      id: 'biliHot', enabled: bool(raw.biliHotEnabled, d.biliHotEnabled), intervalHours: Math.max(1, num(raw.biliHotIntervalHours, d.biliHotIntervalHours)),
      dailyCap: clamp(raw.biliHotDailyCap, 0, 50, d.biliHotDailyCap), requestGapMs: gap('biliHotRequestGapMs'),
    },
    biliSuggest: {
      id: 'biliSuggest', enabled: bool(raw.biliSuggestEnabled, d.biliSuggestEnabled), intervalHours: Math.max(1, num(raw.biliSuggestIntervalHours, d.biliSuggestIntervalHours)),
      dailyCap: clamp(raw.biliSuggestDailyCap, 0, 200, d.biliSuggestDailyCap), requestGapMs: gap('biliSuggestRequestGapMs'),
      seeds: String(raw.biliSuggestSeeds || '').split(/[,，\n]/).map((s) => s.trim()).filter(Boolean).slice(0, 20),
    },
    tiebaHot: {
      id: 'tiebaHot', enabled: bool(raw.tiebaHotEnabled, d.tiebaHotEnabled), intervalHours: Math.max(1, num(raw.tiebaHotIntervalHours, d.tiebaHotIntervalHours)),
      dailyCap: clamp(raw.tiebaHotDailyCap, 0, 50, d.tiebaHotDailyCap), requestGapMs: gap('tiebaHotRequestGapMs'),
    },
    moegirl: {
      id: 'moegirl', enabled: bool(raw.moegirlEnabled, d.moegirlEnabled), dailyCap: clamp(raw.moegirlDailyCap, 0, 200, d.moegirlDailyCap),
      requestGapMs: gap('moegirlRequestGapMs'),
    },
    wiktionary: {
      id: 'wiktionary', enabled: bool(raw.wiktionaryEnabled, d.wiktionaryEnabled), dailyCap: clamp(raw.wiktionaryDailyCap, 0, 200, d.wiktionaryDailyCap),
      requestGapMs: gap('wiktionaryRequestGapMs'),
    },
    platform: {
      intervalHours: Math.max(1, num(raw.platformIntervalHours, d.platformIntervalHours)),
      dailyCap: clamp(raw.platformDailyCap, 0, 1000, d.platformDailyCap), requestGapMs: gap('platformRequestGapMs'),
    },
    siteScrapers: {
      gengbaike: { id: 'gengbaike', enabled: bool(raw.gengbaikeEnabled, d.gengbaikeEnabled), intervalHours: Math.max(1, 12 * (raw.siteEvery || 1)), dailyCap: Math.round(40 * (raw.siteCap || 1)) },
      geng8: { id: 'geng8', enabled: bool(raw.geng8Enabled, d.geng8Enabled), intervalHours: Math.max(1, 12 * (raw.siteEvery || 1)), dailyCap: Math.round(40 * (raw.siteCap || 1)) },
      pythonPath: typeof raw.pythonPath === 'string' ? raw.pythonPath.trim() : '',
      scraperDir: typeof raw.scraperDir === 'string' ? raw.scraperDir.trim() : '',
    },
    group: {
      enabled: bool(raw.groupTermsEnabled, d.groupTermsEnabled), minOccurrences: clamp(raw.groupMinOccurrences, 1, 100, d.groupMinOccurrences),
      minGroups: clamp(raw.groupMinGroups, 1, 100, d.groupMinGroups),
    },
    llm: {
      enabled: bool(raw.llmEnabled, d.llmEnabled), provider: str(raw.llmProvider, ''), model: str(raw.llmModel, ''),
      dailyTokenCap: clamp(raw.llmDailyTokenCap, 0, 10_000_000, d.llmDailyTokenCap), maxTokensPerCall: clamp(raw.llmMaxTokensPerCall, 64, 4000, d.llmMaxTokensPerCall),
      maxTermsPerRun: clamp(raw.llmMaxTermsPerRun, 1, 20, d.llmMaxTermsPerRun),
      acceptConfidence: clamp(raw.llmAcceptConfidence, 0.5, 0.95, d.llmAcceptConfidence),
      recheckEnabled: bool(raw.llmRecheckEnabled, d.llmRecheckEnabled),
      usageFillEnabled: bool(raw.llmUsageFillEnabled, d.llmUsageFillEnabled),
      catchup: {
        enabled: bool(raw.llmCatchupEnabled, d.llmCatchupEnabled),
        backlogThreshold: clamp(raw.llmCatchupBacklogThreshold, 1, 100_000, d.llmCatchupBacklogThreshold),
        multiplier: Math.max(1, num(raw.llmCatchupMultiplier, d.llmCatchupMultiplier)),
        maxDailyTokenCap: clamp(raw.llmCatchupMaxDailyTokenCap, 0, 10_000_000, d.llmCatchupMaxDailyTokenCap),
        maxPerRun: clamp(raw.llmCatchupMaxPerRun, 1, 200, d.llmCatchupMaxPerRun),
      },
    },
    heat: {
      halfLifeDays: Math.max(0.1, num(raw.heatHalfLifeDays, d.heatHalfLifeDays)),
      staleBelow: Math.max(0, num(raw.staleHeatBelow, d.staleHeatBelow)),
      staleAfterDays: Math.max(1, num(raw.staleAfterDays, d.staleAfterDays)),
    },
    // weight 上限 0.3：保证新近度加成压不过匹配精度（算账见 searchIndex / scanMessage 注释）。
    recency: {
      weight: bool(raw.recencyEnabled, d.recencyEnabled) ? clamp(raw.recencyWeight, 0, 0.3, d.recencyWeight) : 0,
      halfLifeDays: clamp(raw.recencyHalfLifeDays, 0.5, 3650, d.recencyHalfLifeDays),
    },
    watchDebounceMs: clamp(raw.watchDebounceMs, 30, 10_000, d.watchDebounceMs),
    reconcileMs: Math.max(10, num(raw.reconcileMinutes, d.reconcileMinutes)) * 60_000,
    userAgent: str(raw.userAgent, d.userAgent),
    platformSources: String(raw.platformSources ?? d.platformSources).split(/[,，\n]/).map((s) => s.trim()).filter(Boolean),
  }
}

export const STATUS_WEIGHT = { active: 1, review: 0.7, stale: 0.5 }
