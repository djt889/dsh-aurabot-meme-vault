// 词条规范化、拼音首字母、模糊打分。
// 本文件改编自 @aurabot-plugin/meme-wiki 的 pinyin.ts（MIT License，
// Copyright (c) AuraBot / dsh-aurabot-qq contributors），保留原有打分常量与行为；
// 新增：常见简繁归一键 foldVariants、bigram 工具。
import { createHash } from 'node:crypto'

const zhCollator = new Intl.Collator('zh-CN', { sensitivity: 'base' })

const INITIAL_BOUNDS = [
  ['a', '阿'], ['b', '八'], ['c', '擦'], ['d', '搭'], ['e', '蛾'], ['f', '发'], ['g', '噶'],
  ['h', '哈'], ['j', '击'], ['k', '喀'], ['l', '拉'], ['m', '妈'], ['n', '拿'], ['o', '哦'],
  ['p', '啪'], ['q', '期'], ['r', '然'], ['s', '撒'], ['t', '塌'], ['w', '挖'], ['x', '昔'],
  ['y', '压'], ['z', '匝'],
]

// 常见繁体 → 简体（常用字子集，约 620 字；不是完整 OpenCC）。两行逐字对齐：先放主表，再放补充对。
const TRAD =
  '萬與醜專業叢東絲兩嚴喪個豐臨為麗舉麼義烏樂喬習鄉書買亂爭於虧雲亞產畝親億僅從侖倉儀們價眾優夥會傘偉傳傷倫偽體餘傭僉俠侶僥偵側僑儈儂儔儼倆儷儉債傾僂僨償儻儲儺兒兌黨蘭關興茲養獸內岡冊寫軍農馮衝決況凍淨涼減湊凜幾鳳憑凱擊鑿芻劃劉則剛創刪別剄劑剮劍劇勸辦務勱動勵勁勞勢勳勻匯區醫華協單賣盧鹵臥衛卻廠廳歷厲壓厭廁廂廈廚廝縣參雙發變敘疊葉號嘆嘰籲嚇呂嗎噸聽啟吳吶囈嘔嚦唄員咼嗚詠嚨嚀響啞噠嘮嗆嘜喚嘩喲噴嘍嚌嚐囑嚕囂團園圓圍圖聖場壞塊堅壇壩塢墳墜壟壺壽夠夢夾奐奧獎奪奮妝婦媽嫵嫗嬈嬋嬌嬙娛媧嫻嬰嬸媼嬡嬪嬤孫學孿寧寶實寵審憲宮寬賓寢對尋導將屆屬屢嶼歲豈嶇嵐島嶺嶽峽崢巒嶗嶄嶸巔鞏幣帥師幃帳簾幟帶幀幫幗並廣莊慶廬廡庫應廟龐廢開異棄張彌彈強歸當錄彥徹徑徠禦憶懺憂愾懷態慫憮慚憫驚懼慘懲憊愜慍憤願懾懇懶彙漢滬湯溝沒瀝淪滄濁測澮濟瀏渾滸濃潯濤澇淶漣潿渦渙滌潤澗漲澀澱淵漬瀆漸漁瀋滲溫遊灣濕潰濺滯灩灄滿瀅濾濫灤濱灘瀟瀲瀾瀨瀕灝滅燈靈災燦煬爐燉熗點煉熾爍爛烴燭煙煩燒遙燴燙燼熱煥燁燜燾愛爺牘牽犧犢狀猶狽獰獨狹獅獪猙獄獁獵豬貓蝟獻獼牆牀噯嚙囀囅囉囌囑囪雞乾後麵藥電腦車馬門問間陽陰隊階際雜誌認識說話讀畫館飯飲餓飽運戲賽勝負輸贏讓誰這隻臺髮鬥魚鳥龍麥飛龜裡裏來時實麼'
const SIMP =
  '万与丑专业丛东丝两严丧个丰临为丽举么义乌乐乔习乡书买乱争于亏云亚产亩亲亿仅从仑仓仪们价众优伙会伞伟传伤伦伪体余佣佥侠侣侥侦侧侨侩侬俦俨俩俪俭债倾偻偾偿傥储傩儿兑党兰关兴兹养兽内冈册写军农冯冲决况冻净凉减凑凛几凤凭凯击凿刍划刘则刚创删别刭剂剐剑剧劝办务劢动励劲劳势勋匀汇区医华协单卖卢卤卧卫却厂厅历厉压厌厕厢厦厨厮县参双发变叙叠叶号叹叽吁吓吕吗吨听启吴呐呓呕呖呗员呙呜咏咙咛响哑哒唠呛唛唤哗哟喷喽哜尝嘱噜嚣团园圆围图圣场坏块坚坛坝坞坟坠垄壶寿够梦夹奂奥奖夺奋妆妇妈妩妪娆婵娇嫱娱娲娴婴婶媪嫒嫔嬷孙学孪宁宝实宠审宪宫宽宾寝对寻导将届属屡屿岁岂岖岚岛岭岳峡峥峦崂崭嵘巅巩币帅师帏帐帘帜带帧帮帼并广庄庆庐庑库应庙庞废开异弃张弥弹强归当录彦彻径徕御忆忏忧忾怀态怂怃惭悯惊惧惨惩惫惬愠愤愿慑恳懒汇汉沪汤沟没沥沦沧浊测浍济浏浑浒浓浔涛涝涞涟涠涡涣涤润涧涨涩淀渊渍渎渐渔沈渗温游湾湿溃溅滞滟滠满滢滤滥滦滨滩潇潋澜濑濒灏灭灯灵灾灿炀炉炖炝点炼炽烁烂烃烛烟烦烧遥烩烫烬热焕烨焖焘爱爷牍牵牺犊状犹狈狞独狭狮狯狰狱犸猎猪猫猬献猕墙床嗳啮啭冁啰苏嘱囱鸡干后面药电脑车马门问间阳阴队阶际杂志认识说话读画馆饭饮饿饱运戏赛胜负输赢让谁这只台发斗鱼鸟龙麦飞龟里里来时实么'
const TRAD_CHARS = [...TRAD]
const SIMP_CHARS = [...SIMP]
if (TRAD_CHARS.length !== SIMP_CHARS.length) throw new Error('meme-vault: 简繁表长度不一致')
const VARIANT = new Map()
for (let i = 0; i < TRAD_CHARS.length; i++) VARIANT.set(TRAD_CHARS[i], SIMP_CHARS[i])
// 补充常用字（每个「繁简」两字一组，按构造保证对齐；主表已收录的会覆盖为同义）。
const EXTRA_PAIRS =
  '試试 語语 題题 長长 頭头 國国 學学 愛爱 圖图 際际 雜杂 誌志 認认 識识 講讲 論论 設设 計计 記记 誤误 謝谢 證证 課课 談谈 請请 報报 場场 塊块 範范 圍围 園园 圓圆 團团 壞坏 堅坚 聲声 歲岁 歷历 歸归 殘残 殺杀 殼壳 氣气 漢汉 滿满 準准 為为 無无 營营 獨独 獲获 現现 當当 盡尽 監监 盤盘 眾众 確确 離离 種种 稱称 積积 窮穷 節节 類类 係系 聯联 職职 腦脑 臉脸 臨临 舊旧 蓋盖 藍蓝 藝艺 處处 衝冲 補补 裝装 見见 規规 視视 覽览 覺觉 觀观 觸触 訓训 許许 訴诉 註注 評评 詞词 詩诗 話话 該该 詳详 誇夸 誠诚 諸诸 調调 諦谛 諮咨 譜谱 譯译 議议 護护 讚赞 豐丰 貞贞 財财 責责 賢贤 質质 購购 贏赢 趙赵 趕赶 躍跃 輕轻 載载 較较 輔辅 輛辆 輝辉 輩辈 轉转 辭辞 邊边 達达 違违 遠远 選选 遺遗 還还 邁迈 鄭郑 鄰邻 釋释 訂订 討讨 鬆松 傢家 劇剧 據据 擁拥 擴扩 擺摆 攜携 數数 斷断 時时 書书 會会 東东 條条 來来 極极 構构 樣样 標标 權权 歡欢 歐欧 歲岁 歷历 歸归 漲涨 濟济 溫温 澤泽 熱热 爺爷 爾尔 獨独 瑪玛 環环 異异 療疗 發发 盜盗 碼码 禮礼 禍祸 稱称 穩稳 窮穷 節节 簡简 糧粮 紅红 紙纸 級级 紛纷 組组 細细 終终 結结 給给 絡络 統统 絲丝 綁绑 維维 網网 緊紧 緒绪 線线 練练 編编 緩缓 緣缘 縣县 縮缩 總总 績绩 織织 繞绕 繪绘 繼继 續续 缺缺 羅罗 罷罢'.split(' ')
for (const pair of EXTRA_PAIRS) {
  const chars = [...pair]
  if (chars.length !== 2) throw new Error('meme-vault: 简繁补充表项应为两个汉字：' + pair)
  if (!VARIANT.has(chars[0])) VARIANT.set(chars[0], chars[1])
}

/** 常见繁体字折叠为简体（仅常用字子集）。 */
export function foldVariants(text) {
  const str = String(text ?? '')
  let changed = false
  for (const ch of str) if (VARIANT.has(ch)) { changed = true; break }
  if (!changed) return str
  let out = ''
  for (const ch of str) out += VARIANT.get(ch) || ch
  return out
}

const initialCache = new Map()

export function normalizeTerm(text) {
  return foldVariants(String(text || '').normalize('NFKC').toLowerCase())
    .replace(/[\s\p{P}\p{S}]+/gu, ' ')
    .trim()
}

export function compactTerm(text) {
  return normalizeTerm(text).replace(/\s+/g, '')
}

function charInitial(ch) {
  if (/^[a-z0-9]$/i.test(ch)) return ch.toLowerCase()
  if (!/^[\u4e00-\u9fff]$/.test(ch)) return ''
  const cached = initialCache.get(ch)
  if (cached !== undefined) return cached
  let out = ''
  if (zhCollator.compare(ch, INITIAL_BOUNDS[0][1]) >= 0) {
    let lo = 0
    let hi = INITIAL_BOUNDS.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (zhCollator.compare(ch, INITIAL_BOUNDS[mid][1]) >= 0) lo = mid + 1
      else hi = mid - 1
    }
    out = INITIAL_BOUNDS[Math.max(0, hi)][0]
  }
  if (initialCache.size < 8192) initialCache.set(ch, out)
  return out
}

export function toPinyinInitials(text) {
  const normalized = compactTerm(text)
  if (!normalized) return ''
  let out = ''
  for (const ch of normalized) out += charInitial(ch)
  return out
}

export function bigrams(text) {
  const set = new Set()
  if (text.length < 2) {
    if (text) set.add(text)
    return set
  }
  for (let idx = 0; idx < text.length - 1; idx++) set.add(text.slice(idx, idx + 2))
  return set
}

export function diceSimilarity(left, right) {
  if (!left || !right) return 0
  if (left === right) return 1
  const a = bigrams(left)
  const b = bigrams(right)
  let overlap = 0
  for (const gram of a) if (b.has(gram)) overlap++
  return (2 * overlap) / (a.size + b.size)
}

export function editDistance(left, right, limit = 3) {
  if (left === right) return 0
  if (Math.abs(left.length - right.length) > limit) return limit + 1
  const rows = left.length + 1
  const cols = right.length + 1
  let prev = new Array(cols)
  let curr = new Array(cols)
  for (let col = 0; col < cols; col++) prev[col] = col
  for (let row = 1; row < rows; row++) {
    curr[0] = row
    let rowMin = row
    for (let col = 1; col < cols; col++) {
      const cost = left[row - 1] === right[col - 1] ? 0 : 1
      const val = Math.min(prev[col] + 1, curr[col - 1] + 1, prev[col - 1] + cost)
      curr[col] = val
      if (val < rowMin) rowMin = val
    }
    if (rowMin > limit) return limit + 1
    const tmp = prev
    prev = curr
    curr = tmp
  }
  return prev[cols - 1]
}

export function indexKey(term) {
  const raw = normalizeTerm(term)
  const compact = raw.replace(/\s+/g, '')
  return { raw, compact, initials: toPinyinInitials(compact) }
}

/** 与官方 scoreKeyMatch 同分同序（MIT 改编）。 */
export function scoreKeyMatch(query, key) {
  if (!query.compact || !key.compact) return 0
  if (key.compact === query.compact) return 10000
  if (key.compact.length >= 2 && query.compact.includes(key.compact)) {
    return 3000 + Math.min(key.compact.length * 40, 800)
  }
  if (query.compact.length >= 2 && key.compact.includes(query.compact)) {
    return 2400 + Math.round((query.compact.length / key.compact.length) * 500)
  }
  if (query.initials.length >= 2 && key.initials.length >= 2) {
    if (key.initials === query.initials) {
      const lenBonus = 1 - Math.min(Math.abs(query.compact.length - key.compact.length) / Math.max(key.compact.length, 1), 1)
      return Math.round(1800 + lenBonus * 400)
    }
    if (query.initials.length >= 3 && key.initials.includes(query.initials)) {
      return Math.round(1100 + (query.initials.length / key.initials.length) * 350)
    }
    if (key.initials.length >= 3 && query.initials.includes(key.initials)) {
      return 950 + Math.min(key.initials.length * 20, 250)
    }
  }
  if (query.compact.length >= 2 && key.compact.length >= 2) {
    const maxDist = Math.min(2, Math.floor(Math.max(query.compact.length, key.compact.length) / 2))
    if (maxDist >= 1) {
      const dist = editDistance(query.compact, key.compact, maxDist)
      if (dist <= maxDist) return 1400 - dist * 320
    }
    const dice = diceSimilarity(query.compact, key.compact)
    if (dice >= 0.45) return Math.round(600 + dice * 700)
    if (query.initials.length >= 3 && key.initials.length >= 3) {
      const pyDist = editDistance(query.initials, key.initials, 1)
      if (pyDist <= 1) return 820 - pyDist * 180
    }
  }
  return 0
}

export function sha1(text) {
  return createHash('sha1').update(String(text)).digest('hex')
}

export function sha256(text) {
  return createHash('sha256').update(String(text)).digest('hex')
}

/** 清除控制字符、方向覆盖字符和零宽字符，压缩空白并限长。外部文本入库前统一过一遍。 */
export function cleanText(input, max = 4000) {
  return String(input ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200b-\u200f\ufeff]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}
