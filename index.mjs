// AuraBot 第三方模块入口：梗百科（@djt889/meme-vault）。
// 仅本文件 import 'aurabot'。其余 lib/* 均为纯 Node 标准库，可独立测试。
import path from 'node:path'
import fs from 'node:fs'
import { randomBytes } from 'node:crypto'
import { Schema } from 'aurabot'
import { DEFAULTS, resolveConfig, collectLevelNote, aiLevelNote, levelChoices } from './lib/config.mjs'
import { Brain, USAGE_BATCH } from './lib/brain.mjs'
import { Collector } from './lib/collector.mjs'
import { createPlatformRegistry } from './lib/platform.mjs'
import { createPanelServer } from './lib/panel.mjs'
import { enrichPending } from './lib/enrich.mjs'
import { VERSION } from './lib/version.mjs'

export const name = '梗百科（MemeVault）'
export const version = VERSION
export const description = '本地 Markdown 梗库：聊天时给大肥鱼递梗（先教怎么用、给例句）、查梗工具、主人私聊增改删梗；梗主要来自 cnmeme 和中文梗词库，入库时带用法和例句；群里反复出现的新词送 AI 审核；本机「梗库浏览」面板。'
export const usage = [
  '梗百科帮大肥鱼听懂、用好网络热梗。每个梗是一个 Markdown 文件，你可以直接打开改。',
  '',
  '### 它怎么帮大肥鱼玩梗',
  '- 有人提到收录过的梗，它会悄悄给大肥鱼递一张小卡：这个梗**怎么用**、例句、一句意思。小卡只给大肥鱼看，不发到群里。',
  '- 每轮还顺带递几个最近的热梗，让大肥鱼有梗可接。',
  '- 小卡不够用时，大肥鱼会自己去梗库查详细版。',
  '',
  '### 你可以这样说',
  '- 「找一下『xx』这个梗」：梗库里没有就先去 cnmeme 查，查到的连用法一起收进梗库。',
  '- 「加一条梗：xx，意思是……，平时这么用……」',
  '- 「把『xx』的用法改成……」',
  '- 「删掉『xx』这个梗」「把刚删的梗恢复」',
  '',
  '找梗谁都能用；加、改、删、恢复只在你私聊时管用。',
  '',
  '### 梗从哪来',
  '- **cnmeme.wiki**：主力来源，收的时候把用法和例句一起带上。',
  '- **中文梗词库**（chinese-meme-dict）：先进「待审核」，AI 确认是梗才收。',
  '- **群里的新词**：同一个词在 2 个以上的群里一共出现 5 次，就送去「待审核」。本机只记词和次数，不存聊天原文。',
  '- B 站、贴吧、百度、抖音的热榜只当线索：给已有的梗加热度，没见过的词进「待审核」。不想要可以在「梗从哪来」页关掉。',
  '',
  'AI 审新词时必须写出用法和例句，写不出就不收。',
  '',
  '### 出了问题看哪里',
  '- 控制台左边的 **梗库浏览**：搜梗、看待审核、把群里的新词转成梗。',
  '- 被 AI 判掉或被删的梗都在「梗库浏览」的 **回收站**，能恢复。',
  '- 访问网站被拦了会自动停 24 小时，不会硬闯。',
].join('\n')

const text = (label, def = '', desc = '') => { const s = Schema.string().default(def).title(label); return desc ? s.description(desc) : s }
const flag = (label, def = false, desc = '') => { const s = Schema.boolean().default(def).title(label); return desc ? s.description(desc) : s }
const num = (label, def, min, max, step = 1, desc = '') => { const s = Schema.number().default(def).min(min).max(max).step(step).title(label); return desc ? s.description(desc) : s }
const GAP = '单位是毫秒，1000 = 1 秒。最少 1.5 秒，太快容易被网站拦。'

/**
 * 设置页分组（宿主按 configSections 画成顶部页签，同鱼游记）。只列出来的键在设置页可见，
 * 其余键藏起来（值保留；间隔/上限/额度由档位换算，见 lib/config.mjs expandLevels）。
 * 2026-12-23 主人：12-22 精简过头，把常用细项按组放回来。
 */
export const configSections = [
  { title: '常用', tab: true, hint: '一般只用看这页：要不要给大肥鱼递梗、多勤快收新梗、AI 审得多快。', fields: ['autoInject', 'collectLevel', 'aiLevel', 'onlineLookup', 'groupTermsEnabled'] },
  { title: '聊天时递梗', tab: true, hint: '大肥鱼聊天时收到的梗小卡：一次递几个、每个多长、不够时要不要自己去查。', fields: ['injectMax', 'injectHot', 'injectMaxChars', 'toolHint', 'lookupLimit'] },
  { title: '梗从哪来', tab: true, hint: '每个来源单独开关。多久看一次、每天最多几次由「常用」页的「收新梗勤快程度」管；那里选「不收」时，这页全部不生效。', fields: ['cnmemeEnabled', 'platformSources', 'biliHotEnabled', 'biliSuggestEnabled', 'tiebaHotEnabled', 'gengbaikeEnabled', 'geng8Enabled', 'scraperDir'] },
  { title: 'AI 审核', tab: true, hint: '新词收得多严、要不要回头给老梗补用法和复审、群里的新词多常见才送审。', fields: ['llmAcceptConfidence', 'llmUsageFillEnabled', 'llmRecheckEnabled', 'llmCatchupEnabled', 'groupMinOccurrences', 'groupMinGroups'] },
  { title: '存放位置（高级）', tab: true, hint: '一般全部留空，用默认位置。', fields: ['vaultPath', 'v1DbPath', 'officialJsonPath'] },
]
const VISIBLE = new Set(configSections.flatMap((s) => s.fields))
const pick = (label, def, choices, desc) => {
  const s = typeof Schema.union === 'function' && typeof Schema.const === 'function'
    ? Schema.union(choices.map(([v, l]) => Schema.const(v).description(l))).default(def).title(label)
    : Schema.string().default(def).title(label)
  return s.description(desc)
}
const hideRest = (shape) => Object.fromEntries(Object.entries(shape).map(([k, s]) => [k, VISIBLE.has(k) || typeof s.hidden !== 'function' ? s : s.hidden()]))

export const config = Schema.object(hideRest({
  collectLevel: pick('收新梗勤快程度', DEFAULTS.collectLevel, levelChoices('collectLevel'), collectLevelNote()),
  aiLevel: pick('AI 审新梗', DEFAULTS.aiLevel, levelChoices('aiLevel'),
    'AI 给新词写解释，并自己决定留不留：够把握的直接收进梗库，不是梗或拿不准的丢进回收站（面板里还能恢复）。' + aiLevelNote()),
  onlineLookup: flag('查不到时去网上查', DEFAULTS.onlineLookup, '梗库和 cnmeme 都没有的词，再去萌娘百科、维基词典查一下。查到的只拿来回答这一次，不存进梗库。'),
  vaultPath: text('梗库文件夹', '', '一般留空，用默认位置。想用自己的笔记软件打开梗库时，可以改成你的文件夹。改了要重启模块，旧文件夹里的梗不会自动搬过去。'),
  indexCache: flag('加快启动', DEFAULTS.indexCache, '把搜索用的目录存一份，下次启动不用重新整理。一般开着。'),
  autoInject: flag('聊天时给大肥鱼递梗', DEFAULTS.autoInject, '有人提到收录过的梗，就悄悄给大肥鱼递一张小卡（怎么用、例句、一句意思），帮它接得上梗。只给它自己看，不会发到群里。关掉后它只能靠自己查。递几个、每个多长在「聊天时递梗」页调。'),
  injectMax: num('每条消息最多递几个', DEFAULTS.injectMax, 0, 10, 1, '一条消息里提到好几个梗时，最多递几张小卡。0 = 不递（和关掉「常用」页的开关一样）。递得多它懂得多，但每轮多花点字数。'),
  injectHot: num('顺带递几个热梗', DEFAULTS.injectHot, 0, 10, 1, '就算消息里没提到梗，也从最近最火的梗里随机挑几个给大肥鱼当素材，让它聊天时梗多一点。0 = 不给。'),
  injectMaxChars: num('每张小卡最多几个字', DEFAULTS.injectMaxChars, 40, 1000, 10, '小卡是「简略版」：先写怎么用、例句，再给一句意思，超过这个字数就截断。想看全文，大肥鱼得自己去查（下面两项）。'),
  toolHint: flag('让它不懂就自己查', DEFAULTS.toolHint, '打开后，遇到不懂的词或小卡不够用时，大肥鱼会主动去梗库查「详细版」（每条最多 1200 字，带别名和来源）。'),
  lookupLimit: num('自己查时一次看几条', DEFAULTS.lookupLimit, 1, 10, 1, '大肥鱼自己查梗时一次拿回几条结果。多了更全，但更占字数。'),
  officialJsonPath: text('官方梗百科数据文件', '', '第一次启动时导入一次。一般留空，会自动找。'),
  v1DbPath: text('旧版梗库文件', DEFAULTS.v1DbPath, '第一次启动时导入一次，只读不改。一般不用管。'),

  cnmemeEnabled: flag('从 cnmeme 收梗', DEFAULTS.cnmemeEnabled, '主力来源。只读 cnmeme.wiki 的公开数据，逐条取详情，连用法和例句一起收进梗库。关掉后「找一下这个梗」也不会再去 cnmeme 查。'),
  cnmemeIntervalHours: num('cnmeme 每隔几小时同步一次', DEFAULTS.cnmemeIntervalHours, 1, 168),
  cnmemeDailyCap: num('cnmeme 每天最多访问几次', DEFAULTS.cnmemeDailyCap, 0, 2000, 1, '到了上限当天就停，第二天继续。'),
  cnmemeFullRefreshDays: num('cnmeme 每隔几天把全部梗重新对一遍', DEFAULTS.cnmemeFullRefreshDays, 1, 90),
  cnmemeRequestGapMs: num('cnmeme 两次访问至少隔多久', DEFAULTS.cnmemeRequestGapMs, 1500, 60000, 100, GAP),

  biliHotEnabled: flag('看 B 站热门', DEFAULTS.biliHotEnabled, '只当线索：标题里提到已有的梗就给它加热度，没见过的短词放进「待审核」交给 AI。'),
  biliHotIntervalHours: num('B 站热门每隔几小时看一次', DEFAULTS.biliHotIntervalHours, 1, 168),
  biliHotDailyCap: num('B 站热门每天最多访问几次', DEFAULTS.biliHotDailyCap, 0, 50),
  biliHotRequestGapMs: num('B 站热门两次访问至少隔多久', DEFAULTS.biliHotRequestGapMs, 1500, 60000, 100, GAP),

  biliSuggestEnabled: flag('看 B 站搜索联想', DEFAULTS.biliSuggestEnabled, '只当线索：拿几个已知的梗去 B 站搜索框联想，冒出来的新词放进「待审核」交给 AI。'),
  biliSuggestIntervalHours: num('B 站联想每隔几小时查一次', DEFAULTS.biliSuggestIntervalHours, 1, 168),
  biliSuggestDailyCap: num('B 站联想每天最多访问几次', DEFAULTS.biliSuggestDailyCap, 0, 200),
  biliSuggestSeeds: text('拿哪些词去联想', DEFAULTS.biliSuggestSeeds, '用逗号隔开。留空 = 自动挑最近收录的 5 个梗。'),
  biliSuggestRequestGapMs: num('B 站联想两次访问至少隔多久', DEFAULTS.biliSuggestRequestGapMs, 1500, 60000, 100, GAP),

  tiebaHotEnabled: flag('看贴吧热榜', DEFAULTS.tiebaHotEnabled, '只当线索：话题里提到已有的梗就给它加热度，没见过的词放进「待审核」交给 AI。'),
  tiebaHotIntervalHours: num('贴吧热榜每隔几小时看一次', DEFAULTS.tiebaHotIntervalHours, 1, 168),
  tiebaHotDailyCap: num('贴吧热榜每天最多访问几次', DEFAULTS.tiebaHotDailyCap, 0, 50),
  tiebaHotRequestGapMs: num('贴吧热榜两次访问至少隔多久', DEFAULTS.tiebaHotRequestGapMs, 1500, 60000, 100, GAP),

  moegirlEnabled: flag('梗库里查不到时去萌娘百科查', DEFAULTS.moegirlEnabled, '查到的只拿来回答这一次，不存进梗库。'),
  moegirlDailyCap: num('萌娘百科每天最多查几次', DEFAULTS.moegirlDailyCap, 0, 200),
  moegirlRequestGapMs: num('萌娘百科两次查询至少隔多久', DEFAULTS.moegirlRequestGapMs, 1500, 60000, 100, GAP),

  groupTermsEnabled: flag('留意群里的新词', DEFAULTS.groupTermsEnabled, '某个词在好几个群里反复出现，就送去「待审核」交给 AI。只在本机记「词、出现次数、出现在几个群」，不存聊天原文，不上传。多常见才送审在「AI 审核」页调。'),
  groupMinOccurrences: num('群词出现几次送审', DEFAULTS.groupMinOccurrences, 1, 100, 1, '同一个词在所有群里加起来出现几次，才送去「待审核」。调小送审更多（AI 额度也花得快），调大只收真正流行的。'),
  groupMinGroups: num('至少出现在几个群', DEFAULTS.groupMinGroups, 1, 100, 1, '防止某一个群里的私人口头禅被当成梗。只有一个群就填 1。'),

  llmEnabled: flag('让 AI 给新词写解释', DEFAULTS.llmEnabled, '只把词本身发给 AI，不发聊天原文。AI 判断只是普通词的，直接丢进回收站；写好解释的还在「待审核」里等你确认。'),
  llmProvider: text('用哪家的 AI', '', '留空 = 跟大肥鱼平时用的一样。'),
  llmModel: text('用哪个 AI 模型', '', '留空 = 跟大肥鱼平时用的一样。'),
  llmDailyTokenCap: num('AI 每天最多用多少字数额度', DEFAULTS.llmDailyTokenCap, 0, 10_000_000, 100, '按 token 算，大约 1 个汉字 1 到 2 个 token。用完当天就停。'),
  llmMaxTokensPerCall: num('AI 每次解释最多写多长', DEFAULTS.llmMaxTokensPerCall, 64, 4000, 10, '按 token 算。'),
  llmMaxTermsPerRun: num('AI 每轮最多解释几个词', DEFAULTS.llmMaxTermsPerRun, 1, 20, 1, '每 10 分钟一轮。'),
  llmAcceptConfidence: num('AI 多有把握才收', DEFAULTS.llmAcceptConfidence, 0.5, 0.95, 0.05, 'AI 给每个新词打 0 到 1 的把握分，够这个数才收进梗库，不够的丢回收站（面板里能捞回）。0.8 = 默认；调高收得少但更准，调低收得多但混进普通词。只来自热搜、热榜、群聊的词门槛自动更高（默认 0.85，最高 0.95）。'),
  llmRecheckEnabled: flag('复审已收录的梗', DEFAULTS.llmRecheckEnabled, '开着时，AI 空下来（待审核没堆积、当天额度没用完）就把已收录的梗分批再过一遍，判成普通词的挪进回收站（面板里能捞回）。'),
  llmUsageFillEnabled: flag('给老梗补用法', DEFAULTS.llmUsageFillEnabled, `新收的梗在审核时就写好用法和例句；这一项只管早先收的、还缺用法的梗：按热度从高到低补一句「聊天里怎么接」和 1~2 句例句。只填空着的，已有的和你手改过的不动。每 10 分钟最多 2 批、每批 ${USAGE_BATCH} 条，和「常用」页的「AI 审新梗」共用每日额度（审新词优先）。`),
  llmCatchupEnabled: flag('堆多了自动加速', DEFAULTS.llmCatchupEnabled, `待审核超过 ${DEFAULTS.llmCatchupBacklogThreshold} 条时，AI 临时把额度和每轮个数放大 ${DEFAULTS.llmCatchupMultiplier} 倍（每天最多 ${DEFAULTS.llmCatchupMaxDailyTokenCap / 10000} 万 token），追上后自动恢复。关掉就一直按档位的速度审。`),
  llmCatchupBacklogThreshold: num('待审核超过多少条才加速', DEFAULTS.llmCatchupBacklogThreshold, 1, 100000, 1),
  llmCatchupMultiplier: num('加速时额度和每轮条数放大几倍', DEFAULTS.llmCatchupMultiplier, 1, 20, 0.5),
  llmCatchupMaxDailyTokenCap: num('加速时每天最多用多少字数额度（硬顶）', DEFAULTS.llmCatchupMaxDailyTokenCap, 0, 10_000_000, 100, '就算堆积很多，每天也不会超过这个数。'),
  llmCatchupMaxPerRun: num('加速时每轮最多审几个词（硬顶）', DEFAULTS.llmCatchupMaxPerRun, 1, 200, 1),

  heatHalfLifeDays: num('梗的热度几天减半', DEFAULTS.heatHalfLifeDays, 0.1, 3650, 0.1, '没人提的梗会慢慢变冷。'),
  staleHeatBelow: num('热度低于多少算过气', DEFAULTS.staleHeatBelow, 0, 100, 0.01, '过气的梗还留着，只是排在后面。'),
  staleAfterDays: num('多少天没人提就算过气', DEFAULTS.staleAfterDays, 1, 3650),
  recencyEnabled: flag('接梗时优先最近冒出来的梗', DEFAULTS.recencyEnabled, '同样准的匹配里，新收录的梗排前面；匹配更准的老梗不会被挤掉。'),
  recencyWeight: num('新梗优先的力度', DEFAULTS.recencyWeight, 0, 0.3, 0.05, '0 = 不看新旧，0.3 = 最大。'),
  recencyHalfLifeDays: num('新梗的「新鲜感」几天减半', DEFAULTS.recencyHalfLifeDays, 0.5, 3650, 0.5),
  watchDebounceMs: num('你手动改梗库文件后，等多久再读', DEFAULTS.watchDebounceMs, 30, 10000, 10, '单位毫秒，1000 = 1 秒。一般不用改。'),
  reconcileMinutes: num('每隔几分钟检查一遍梗库文件', DEFAULTS.reconcileMinutes, 1, 1440, 1, '防止漏掉你手动改过的文件。'),
  userAgent: text('访问网站时报上的名字', DEFAULTS.userAgent, '一般不用改。'),
  platformSources: text('梗词库和热榜', DEFAULTS.platformSources, '用英文或中文逗号隔开，可填：memeDict（中文梗词库，第二大来源）、baiduHot（百度热搜）、douyinHot（抖音热榜）。删掉哪个就不用哪个，留空 = 都不用。词库和热榜上的新词都先进「待审核」交给 AI，热榜提到已有的梗只加热度。'),
  platformIntervalHours: num('这些热榜每隔几小时看一次', DEFAULTS.platformIntervalHours, 1, 168),
  platformDailyCap: num('每个热榜每天最多访问几次', DEFAULTS.platformDailyCap, 0, 1000),
  platformRequestGapMs: num('热榜两次访问至少隔多久', DEFAULTS.platformRequestGapMs, 1500, 60000, 100, GAP),

  wiktionaryEnabled: flag('梗库里查不到时去维基词典查', DEFAULTS.wiktionaryEnabled, '查到的只拿来回答这一次，不存进梗库（CC BY-SA 4.0）。'),
  wiktionaryDailyCap: num('维基词典每天最多查几次', DEFAULTS.wiktionaryDailyCap, 0, 200),
  wiktionaryRequestGapMs: num('维基词典两次查询至少隔多久', DEFAULTS.wiktionaryRequestGapMs, 1500, 60000, 100, GAP),

  gengbaikeEnabled: flag('从梗百科网站收', DEFAULTS.gengbaikeEnabled, '要先在下面填「采集脚本位置」才会工作。新梗直接收进梗库；已有的梗只补别名和来源，你改过或锁定的不动。正常档每 12 小时一轮、每天最多 40 条（少收减半，多收翻倍）。'),
  geng8Enabled: flag('从梗8网站收', DEFAULTS.geng8Enabled, '要先在下面填「采集脚本位置」才会工作。按网站的更新列表找新梗，直接收进梗库。正常档每 12 小时一轮、每天最多 40 条（少收减半，多收翻倍）。'),
  pythonPath: text('Python 程序在哪', DEFAULTS.pythonPath, '留空 = 用采集脚本文件夹里自带的 Python。'),
  scraperDir: text('采集脚本位置', DEFAULTS.scraperDir, '填 meme-scrapers-v1 文件夹的位置。留空 = 不从梗百科、梗8 网站收梗。'),
}))

function textFromContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((b) => {
    if (!b || typeof b !== 'object') return ''
    if (b.type === 'text' || b.type === 'text-delta') return String(b.text ?? b.data?.text ?? '')
    return ''
  }).join('\n')
}

export const TOOL_NAMES = ['lookup_meme', 'search_meme_wiki', 'meme_add', 'meme_update', 'meme_delete', 'meme_restore']

export function apply(ctx, rawConfig = {}) {
  const cfg = resolveConfig(rawConfig || {})
  const logger = ctx.logger || {}
  const log = (level, message) => {
    try { const fn = logger[level] || logger.info || logger.warn; if (typeof fn === 'function') fn.call(logger, '[meme-vault] ' + message) } catch { /* ignore */ }
  }
  const dataDir = typeof ctx.dataDir === 'function' ? ctx.dataDir() : path.resolve(process.cwd(), 'meme-vault-data')
  fs.mkdirSync(dataDir, { recursive: true })
  const defaultOfficialJsonPath = path.resolve(dataDir, '..', '..', '@aurabot-plugin', 'meme-wiki', 'meme-wiki.json')
  const brain = new Brain({ root: cfg.vaultPath || '', dataDir, cfg, log, defaultOfficialJsonPath })
  try { brain.init() } catch (err) { log('error', '梗库初始化失败：' + (err?.message || err)); throw err }

  const platform = createPlatformRegistry()
  const collector = new Collector({ brain, cfg, stateDir: path.join(dataDir, 'state'), platform, log })
  brain.collector = collector
  let disposed = false
  let page = null

  // 工具：builder 每次按宿主传入的 where 生成定义；写工具只在主人私聊（authority>=5 且 private）出现且执行时再校验。
  try {
    const define = typeof ctx.defineTool === 'function' ? (spec) => ctx.defineTool(spec) : (spec) => spec
    if (typeof ctx.tool === 'function') ctx.tool((where) => brain.buildToolDefs(define, where), TOOL_NAMES)
  } catch (err) { log('warn', '工具注册失败：' + (err?.message || err)) }

  // 常驻提示：只有开启 toolHint 才提醒模型可查询。
  try {
    const addReminder = ctx.reminder?.add ?? ctx.prompt
    if (typeof addReminder === 'function') {
      const hint = brain.toolHintText()
      if (hint) addReminder(() => brain.toolHintText())
    }
  } catch (err) { log('warn', '提示注册失败：' + (err?.message || err)) }

  // 自动参考：prompt 钩子里按 queryText 做 AC 扫描，再用 reminder.turn(chatId, text) 只给本轮附注；
  // 若宿主没有 reminder.turn，则把附注作为文本块 prepend 到 content（memory 模块同款兜底）。
  try {
    if (typeof ctx.on === 'function') {
      ctx.on('prompt', (content, info) => {
        try {
          if (disposed) return content
          const chat = info?.chat
          if (!chat || (chat.kind !== 'private' && chat.kind !== 'group')) return content
          const text = String(info.queryText ?? textFromContent(content) ?? '')
          const injection = brain.composeInjection(text)
          if (!injection) return content
          if (chat.chatId && typeof ctx.reminder?.turn === 'function') {
            ctx.reminder.turn(chat.chatId, injection)
            return content
          }
          if (Array.isArray(content)) return [{ type: 'text', text: injection }, ...content]
          return content
        } catch { return content }
      })
    }
  } catch (err) { log('warn', '自动注入钩子注册失败：' + (err?.message || err)) }

  // 群聊生词：message 事件里只做候选提取与计数，promoted 后 addCandidate 进 review。
  try {
    if (typeof ctx.on === 'function') {
      ctx.on('message', (session) => {
        try {
          if (disposed) return
          const promoted = brain.recordGroupTerms(session)
          if (promoted?.length) log('info', `群聊高频生词进入审核区：${promoted.length} 个候选`)
        } catch { /* 不阻断消息链路 */ }
      })
    }
  } catch (err) { log('warn', '群聊生词钩子注册失败：' + (err?.message || err)) }

  // 本机面板：随机端口 + 随机令牌；ctx.page 在监听成功后 resolve，失败只记日志不影响梗库。
  try {
    if (typeof ctx.page === 'function') {
      const token = randomBytes(24).toString('hex')
      const server = createPanelServer(brain, { token })
      const result = ctx.page({ path: '/meme-vault', name: '梗库浏览', icon: '📚', order: 60, entry: '/', localOnly: true, createServer: () => server })
      Promise.resolve(result).then((p) => {
        page = p
        if (p?.url) { brain.pageUrl = p.url; log('info', '梗库浏览面板已就绪（本机回环地址）') }
      }).catch((err) => log('warn', '面板注册失败：' + (err?.message || err)))
    }
  } catch (err) { log('warn', '面板注册异常：' + (err?.message || err)) }

  // 文件热加载（fs.watch 递归 + 防抖 + 定期对账兜底）。
  try {
    brain.startWatching((stats) => { log('info', `梗库已热更新：新增 ${stats.added || 0}、变化 ${stats.changed || 0}、移除 ${stats.removed || 0}`) })
  } catch (err) { log('warn', '文件监视启动失败，退回仅定期对账：' + (err?.message || err)) }

  let llmCapLogged = ''
  const runDecay = () => {
    const r = brain.maybeDecay(new Date())
    if (r?.days) log('info', `热度衰减：间隔 ${r.days.toFixed(1)} 天，更新 ${r.changed} 条，转冷 ${r.stale} 条`)
    return r
  }
  const runEnrich = async () => {
    const r = await enrichPending({ brain, llm: ctx.llm, now: new Date() })
    if (r && (r.enriched || r.rejected || r.failed)) {
      const pre = brain.prefilteredToday()
      log('info', `AI 补写：写回 ${r.enriched}、判定非梗删除 ${r.rejected}、失败 ${r.failed}、跳过 ${r.skipped}${pre ? `；今天入库前预筛掉 ${pre} 个线索` : ''}`)
    } else if (r?.overBudget) {
      const b = brain.llmBudget(new Date())
      const { cap, base, boosted } = brain.llmDailyCap()
      if (b && llmCapLogged !== b.day) {
        llmCapLogged = b.day
        log('info', `AI 补写：今日额度已用完（${b.used}/${cap} token${boosted ? `，待审核堆积已自动放大，平时 ${base}` : ''}），明天继续`)
      }
    }
    // 同一份每日额度依次给：审新词 → 给存量补用法 → 复审。前面用完额度后面就不跑（runUsageFill 自带开关与积压门禁）。
    let uf = null
    try {
      if (cfg.llm.enabled && cfg.llm.usageFillEnabled && !r?.overBudget) {
        uf = await brain.runUsageFill({ llm: ctx.llm, now: new Date() })
        if (uf?.checked) {
          const st = brain.usageStats()
          log('info', `补用法：看了 ${uf.checked} 条，补上 ${uf.filled} 条（累计 ${st.done}/${st.total}，补上 ${st.filled}）`)
        }
      }
    } catch (err) { log('warn', '补用法失败：' + String(err?.message || err).slice(0, 160)) }
    // 1.3.0 已收录复审：补写没超预算才跑（runRecheck 自带 llm/复审开关与待审核积压门禁）。
    try {
      if (cfg.llm.enabled && cfg.llm.recheckEnabled && !r?.overBudget && !uf?.overBudget) {
        const rc = await brain.runRecheck({ llm: ctx.llm, now: new Date() })
        if (rc?.checked) {
          const st = brain.recheckStats()
          log('info', `复审已收录：看了 ${rc.checked} 条，判定非梗移进回收站 ${rc.dropped} 条（累计 ${st.done}/${st.total}` + (st.dropped ? `，已删 ${st.dropped}` : '') + `）`)
        }
      }
    } catch (err) { log('warn', '复审已收录失败：' + String(err?.message || err).slice(0, 160)) }
    return r
  }
  const guarded = (label, fn) => () => {
    if (disposed) return
    try {
      const r = fn()
      if (r && typeof r.catch === 'function') r.catch((err) => log('warn', `${label}失败：${(err?.message || err).toString().slice(0, 160)}`))
    } catch (err) { log('warn', `${label}失败：${(err?.message || err).toString().slice(0, 160)}`) }
  }

  try {
    if (typeof ctx.setInterval === 'function') {
      ctx.setInterval(guarded('定期对账', () => brain.reconcileNow()), Math.max(30_000, cfg.reconcileMs))
      ctx.setInterval(guarded('后台采集', () => collector.tick(new Date())), 60_000)
      ctx.setInterval(guarded('热度衰减', () => runDecay()), 6 * 3_600_000)
      if (cfg.llm.enabled) ctx.setInterval(guarded('LLM 提炼', () => runEnrich()), 10 * 60_000)
    }
  } catch (err) { log('warn', '定时任务注册失败：' + (err?.message || err)) }

  const startup = async () => {
    if (disposed) return
    let info = null
    try { info = await brain.importLegacy() } catch (err) { log('warn', '首次导入失败：' + (err?.message || err).slice(0, 160)) }
    if (disposed) return
    if (info?.done && !info.skipped) {
      const s = info.stats
      log('info', `首次导入完成：总计 ${s.total} 条，active ${s.active}、review ${s.review}、stale ${s.stale}，合并 ${s.merged}，疑似重复进审核 ${s.addedReview}，耗时 ${s.elapsedMs}ms`)
      try { collector.afterImport({ maxUpdatedAt: s.official?.maxUpdatedAt, now: new Date() }) } catch { /* ignore */ }
    }
    try { await collector.tick(new Date()) } catch (err) { log('warn', '首次采集失败：' + (err?.message || err).slice(0, 120)) }
    // 模块重载比 6 小时定时器更频繁时，定时器永远轮不到；启动时先补一次（maybeDecay 自带 20 小时间隔判断）。
    if (!disposed) { try { runDecay() } catch (err) { log('warn', '首次热度衰减失败：' + (err?.message || err).slice(0, 120)) } }
    if (!disposed && cfg.llm.enabled) {
      try { await runEnrich() } catch (err) { log('warn', '首次 LLM 提炼失败：' + (err?.message || err).slice(0, 120)) }
    }
  }
  try {
    if (typeof ctx.setTimeout === 'function') ctx.setTimeout(() => { startup() }, 800)
    else Promise.resolve().then(startup).catch(() => {})
  } catch { Promise.resolve().then(startup).catch(() => {}) }

  // 提供平台源注册接口给鱼游记等适配器：ctx.get('meme-vault') / ctx.require('meme-vault')。
  // submit({ from, title, url?, evidence? })：别的模块送一个疑似梗进审核区，梗百科自己去重、补写、判断是不是梗。
  try {
    if (typeof ctx.provide === 'function') {
      ctx.provide('meme-vault', {
        submit: (item) => { try { return brain.submit({ ...(item || {}), now: new Date() }) } catch (err) { return { action: 'failed', error: String(err?.message || err) } } },
        registerPlatformSource: (adapter) => platform.register(adapter),
        getPlatformSource: (id) => platform.get(id),
        listPlatformSources: () => platform.list(),
        runPlatformSource: (id) => collector.runPlatform(id).catch((err) => ({ ok: false, error: String(err?.message || err) })),
        brain, collector, vault: brain.vault,
      })
    }
  } catch (err) { log('debug', 'meme-vault 服务提供失败：' + (err?.message || err)) }

  const dispose = () => {
    if (disposed) return
    disposed = true
    try { page?.dispose?.() } catch { /* ignore */ }
    try { brain.close() } catch { /* ignore */ }
  }
  try {
    if (typeof ctx.on === 'function') ctx.on('dispose', dispose)
  } catch { /* ignore */ }
  return { brain, collector, dispose, platform }
}

export default { name, version, description, usage, config, configSections, apply, TOOL_NAMES }
