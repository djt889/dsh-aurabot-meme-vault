// 配置默认值与归一化（把面板/宿主传入的扁平配置变成内部结构，并强制下限）。
export const DEFAULTS = {
  vaultPath: '',
  indexCache: true,
  autoInject: true,
  injectMax: 2,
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
  llmDailyTokenCap: 30000,
  llmMaxTokensPerCall: 600,
  llmMaxTermsPerRun: 2,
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
const AI = { off: null, save: { dailyTokenCap: 30000, maxTermsPerRun: 2 }, normal: { dailyTokenCap: 100000, maxTermsPerRun: 4 }, fast: { dailyTokenCap: 300000, maxTermsPerRun: 8 } }
export const LEVELS = Object.freeze({ collectLevel: Object.keys(COLLECT), aiLevel: Object.keys(AI) })

/** 把档位展开成细项（覆盖存档里的旧细项值，旧值不删）。 */
function expandLevels(raw) {
  const out = { ...raw }
  if (Object.hasOwn(COLLECT, raw.collectLevel)) {
    const lv = COLLECT[raw.collectLevel]
    const srcs = ['cnmeme', 'biliHot', 'biliSuggest', 'tiebaHot']
    for (const s of srcs) {
      out[`${s}Enabled`] = lv !== null
      if (lv) {
        out[`${s}IntervalHours`] = Math.max(1, DEFAULTS[`${s}IntervalHours`] * lv.every)
        out[`${s}DailyCap`] = Math.round(DEFAULTS[`${s}DailyCap`] * lv.cap)
      }
    }
    out.gengbaikeEnabled = lv !== null
    out.geng8Enabled = lv !== null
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
    if (lv) { out.llmDailyTokenCap = lv.dailyTokenCap; out.llmMaxTermsPerRun = lv.maxTermsPerRun }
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
    injectMaxChars: clamp(raw.injectMaxChars, 40, 1000, d.injectMaxChars),
    toolHint: bool(raw.toolHint, d.toolHint),
    lookupLimit: clamp(raw.lookupLimit, 1, 10, d.lookupLimit),
    officialJsonPath: typeof raw.officialJsonPath === 'string' ? raw.officialJsonPath.trim() : '',
    v1DbPath: typeof raw.v1DbPath === 'string' ? raw.v1DbPath.trim() : '',
    cnmeme: {
      id: 'cnmeme', enabled: bool(raw.cnmemeEnabled, d.cnmemeEnabled), intervalHours: cnmemeInterval,
      dailyCap: clamp(raw.cnmemeDailyCap, 0, 2000, d.cnmemeDailyCap), fullRefreshDays: Math.max(1, num(raw.cnmemeFullRefreshDays, d.cnmemeFullRefreshDays)),
      requestGapMs: gap('cnmemeRequestGapMs'),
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
