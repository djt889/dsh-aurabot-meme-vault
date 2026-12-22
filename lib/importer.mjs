// 一次性导入源读取：官方 meme-wiki.json（V2）与 V1 memes.db（SQLite，只读）。
// 只读源文件；不做任何写入；产出统一字段记录，由 brain.ingest 做归并/review 判断。
import fs from 'node:fs'
import { cleanText } from './terms.mjs'

export const CNMEME_LICENSE = 'cnmeme.wiki 公开数据；站点未声明开放许可，仅本地检索引用，不对外再分发'
export const OFFICIAL_IMPORT_LICENSE = '官方 V2 本地导入条目（来源未在 JSON 中结构化保留，原文见释义）'
export const V1_LICENSE = '内部旧库（V1 采集）；仅本地迁移；原采集出处见「出处」节'

export function cnmemeUrl(slugOrTitle) {
  return 'https://cnmeme.wiki/entry/' + encodeURIComponent(String(slugOrTitle || ''))
}

export function splitLegacyList(value) {
  if (Array.isArray(value)) return value.map((v) => cleanText(v, 120)).filter(Boolean)
  if (value === null || value === undefined) return []
  let text = String(value).trim()
  if (!text) return []
  if (text.startsWith('[')) {
    try { const arr = JSON.parse(text); if (Array.isArray(arr)) return arr.map((v) => cleanText(v, 120)).filter(Boolean) } catch { /* fall through */ }
  }
  return text.split(/[,，、;；\n]/).map((s) => cleanText(s, 120)).filter(Boolean)
}

function isoDate(value) {
  if (!value) return ''
  const s = String(value)
  const d = new Date(s)
  if (Number.isNaN(d.getTime())) return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : ''
  return d.toISOString().slice(0, 10)
}

export function mapOfficialEntry(entry, fetchedAt) {
  const title = cleanText(entry?.title ?? '', 160)
  if (!title) return null
  const kind = String(entry.source || 'cloud')
  const updated = isoDate(entry.updatedAt)
  const summary = String(entry.summary ?? '').trim()
  let sources
  if (kind === 'cloud') {
    sources = [{ name: 'cnmeme.wiki', type: 'cnmeme', url: cnmemeUrl(entry.slug || title), license: CNMEME_LICENSE }]
  } else if (kind === 'manual') {
    sources = [{ name: '官方 meme-wiki 手工条目', type: 'official-manual', url: '', license: '官方 V2 手工条目（来源见正文）' }]
  } else {
    sources = [{ name: '官方 meme-wiki 导入条目', type: 'official-import', url: '', license: OFFICIAL_IMPORT_LICENSE }]
  }
  sources[0].fetched_at = fetchedAt
  return {
    title,
    summary,
    origin: '',
    usage: '',
    examples: [],
    related: [],
    aliases: splitLegacyList(entry.aliases),
    keywords: splitLegacyList(entry.keywords),
    tags: splitLegacyList(entry.tags),
    sources,
    first_seen: updated,
    updated: updated,
    heat: 1,
    status: 'active',
    locked: false,
    slug: cleanText(entry.slug ?? '', 160),
    sourceKind: kind,
    rawUpdatedAt: entry.updatedAt || '',
  }
}

export function readOfficialFile(file, { now = new Date(), maxEntries = Infinity } = {}) {
  const fetchedAt = now.toISOString()
  const text = fs.readFileSync(file, 'utf8')
  const json = JSON.parse(text)
  const entries = Array.isArray(json) ? json : Array.isArray(json?.entries) ? json.entries : []
  const out = []
  let invalid = 0
  for (const raw of entries) {
    if (out.length >= maxEntries) break
    const rec = mapOfficialEntry(raw, fetchedAt)
    if (rec) out.push(rec)
    else invalid++
  }
  return { entries: out, invalid, meta: { version: json?.version, cloudCount: json?.cloudCount, lastSyncedAt: json?.lastSyncedAt, total: entries.length } }
}

export function mapV1Row(row, fetchedAt) {
  const title = cleanText(row?.title ?? '', 160)
  if (!title) return null
  const rawSummary = String(row.summary ?? '').trim()
  const rawUsage = String(row.usage ?? '').trim()
  const summary = rawSummary || rawUsage
  const usage = rawUsage && rawUsage !== rawSummary && rawSummary ? rawUsage : ''
  // V1 实际数据：manual=0 共 8501 行，manual=2 共 126 行（没有 1）；按非零视为手工条目。
  const manual = Number(row.manual) > 0
  return {
    title,
    summary,
    origin: String(row.origin ?? '').trim(),
    usage,
    examples: [],
    related: [],
    aliases: splitLegacyList(row.aliases),
    keywords: [],
    tags: splitLegacyList(row.tags),
    sources: [{
      name: 'V1 memes.db', type: manual ? 'v1-manual' : 'v1', url: '',
      license: manual ? 'V1 旧库手工条目（manual 非 0）；仅本地迁移' : V1_LICENSE, fetched_at: fetchedAt,
    }],
    first_seen: '',
    updated: '',
    heat: 1,
    status: 'active',
    locked: false,
    slug: cleanText(row.slug ?? '', 160),
    sourceKind: manual ? 'v1-manual' : 'v1',
  }
}

export async function readV1Db(file, { now = new Date(), maxEntries = Infinity } = {}) {
  if (!fs.existsSync(file)) throw new Error('V1 memes.db 不存在：' + file)
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const columns = new Set(db.prepare('PRAGMA table_info(memes)').all().map((c) => c.name))
    if (!columns.has('title')) throw new Error('V1 数据库缺少 memes 表')
    const wanted = ['title', 'slug', 'tags', 'usage', 'origin', 'other', 'summary', 'aliases', 'manual'].filter((c) => columns.has(c))
    const rows = db.prepare(`SELECT ${wanted.map((c) => `"${c}"`).join(', ')} FROM memes`).all()
    const fetchedAt = now.toISOString()
    const out = []
    let invalid = 0
    for (const row of rows) {
      if (out.length >= maxEntries) break
      const rec = mapV1Row(row, fetchedAt)
      if (rec) out.push(rec)
      else invalid++
    }
    return { entries: out, invalid, meta: { totalRows: rows.length } }
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
}
