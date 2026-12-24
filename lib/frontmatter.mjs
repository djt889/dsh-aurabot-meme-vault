// 最小 YAML frontmatter 读写（Obsidian 兼容子集），以及 Markdown 五节正文读写。
// 只依赖 Node 内置能力；手写 YAML 的块列表、流式数组、引号字符串、注释、块标量都可解析。
import { cleanText } from './terms.mjs'

const FM_ORDER = ['title', 'aliases', 'keywords', 'tags', 'sources', 'first_seen', 'updated', 'heat', 'status', 'locked', 'review_target', 'review_reason', 'enrich_failures', 'slug', 'id']

function stripComment(text) {
  let quote = ''
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      out += ch
      if (ch === '\\' && quote === '"' && i + 1 < text.length) { out += text[++i]; continue }
      if (ch === quote) {
        if (quote === "'" && text[i + 1] === "'") { out += text[++i]; continue }
        quote = ''
      }
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; out += ch; continue }
    if (ch === '#' && (i === 0 || /\s/.test(text[i - 1]))) break
    out += ch
  }
  return out.trimEnd()
}

function splitFlow(inner) {
  const items = []
  let cur = ''
  let quote = ''
  let depth = 0
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (quote) {
      cur += ch
      if (ch === '\\' && quote === '"' && i + 1 < inner.length) { cur += inner[++i]; continue }
      if (ch === quote) {
        if (quote === "'" && inner[i + 1] === "'") { cur += inner[++i]; continue }
        quote = ''
      }
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue }
    if (ch === '[' || ch === '{') depth++
    if (ch === ']' || ch === '}') depth--
    if (ch === ',' && depth === 0) { items.push(cur.trim()); cur = ''; continue }
    cur += ch
  }
  if (cur.trim()) items.push(cur.trim())
  return items
}

function splitKeyValue(text) {
  const m = /^((?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^:]+?))\s*:\s*([\s\S]*)$/.exec(text)
  if (!m) return null
  return [m[1].trim(), m[2]]
}

function parseScalar(input) {
  let v = stripComment(String(input ?? '')).trim()
  if (!v) return ''
  if (v.startsWith('[') && v.endsWith(']')) {
    return splitFlow(v.slice(1, -1)).map((x) => parseScalar(x))
  }
  if (v.startsWith('{') && v.endsWith('}')) {
    const obj = {}
    for (const item of splitFlow(v.slice(1, -1))) {
      const kv = splitKeyValue(item)
      if (kv) obj[parseScalar(kv[0])] = parseScalar(kv[1])
    }
    return obj
  }
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
    try { return JSON.parse(v) } catch { return v.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, '\n') }
  }
  if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) return v.slice(1, -1).replace(/''/g, "'")
  if (v === 'true' || v === 'True' || v === 'TRUE') return true
  if (v === 'false' || v === 'False' || v === 'FALSE') return false
  if (v === 'null' || v === 'Null' || v === '~') return null
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(v)) return Number(v)
  return v
}

function tokenizeYaml(text) {
  const out = []
  for (const rawLine of String(text).replace(/\r\n?/g, '\n').split('\n')) {
    if (!rawLine.trim() || rawLine.trimStart().startsWith('#')) continue
    if (/^\s*(---|\.\.\.)\s*$/.test(rawLine)) continue
    const indent = rawLine.length - rawLine.trimStart().length
    out.push({ indent, text: rawLine.slice(indent), raw: rawLine })
  }
  return out
}

function parseNode(lines, p, indent) {
  if (p.i >= lines.length) return {}
  const first = lines[p.i]
  if (first.indent < indent) return {}
  if (first.text === '-' || first.text.startsWith('- ')) return parseList(lines, p, first.indent)
  return parseMap(lines, p, first.indent)
}

function parseMap(lines, p, indent) {
  const obj = {}
  while (p.i < lines.length) {
    const line = lines[p.i]
    if (line.indent < indent) break
    if (line.indent > indent) { p.i++; continue }
    if (line.text === '-' || line.text.startsWith('- ')) break
    const kv = splitKeyValue(line.text)
    if (!kv) { p.i++; continue }
    const key = String(parseScalar(kv[0]))
    const rest = stripComment(kv[1]).trim()
    p.i++
    if (!rest) {
      if (p.i < lines.length && lines[p.i].indent > indent) obj[key] = parseNode(lines, p, lines[p.i].indent)
      else if (p.i < lines.length && lines[p.i].indent === indent && (lines[p.i].text === '-' || lines[p.i].text.startsWith('- '))) obj[key] = parseList(lines, p, indent)
      else obj[key] = ''
    } else if (/^[|>][+-]?$/.test(rest)) {
      const fold = rest[0] === '>'
      const collected = []
      let blockIndent = null
      while (p.i < lines.length && lines[p.i].indent > indent) {
        const ln = lines[p.i]
        if (blockIndent === null) blockIndent = ln.indent
        collected.push(' '.repeat(Math.max(0, ln.indent - blockIndent)) + ln.text)
        p.i++
      }
      obj[key] = fold ? collected.join(' ') : collected.join('\n')
    } else {
      obj[key] = parseScalar(rest)
    }
  }
  return obj
}

function parseList(lines, p, indent) {
  const arr = []
  while (p.i < lines.length) {
    const line = lines[p.i]
    if (line.indent !== indent) break
    if (!(line.text === '-' || line.text.startsWith('- '))) break
    const rest = line.text === '-' ? '' : line.text.slice(2).trimStart()
    if (!rest) {
      p.i++
      if (p.i < lines.length && lines[p.i].indent > indent) arr.push(parseNode(lines, p, lines[p.i].indent))
      else arr.push('')
      continue
    }
    if (/^[^"'\[{]/.test(rest) && /^[^:]+:(\s|$)/.test(rest) && splitKeyValue(rest)) {
      // 列表里的映射项：把当前行视作缩进 indent+2 的映射首行
      const saved = lines[p.i]
      lines[p.i] = { indent: indent + 2, text: rest, raw: ' '.repeat(indent + 2) + rest }
      arr.push(parseMap(lines, p, indent + 2))
      lines[p.i - 1] = lines[p.i - 1] // no-op，保持结构简单
      void saved
    } else {
      arr.push(parseScalar(rest))
      p.i++
    }
  }
  return arr
}

export function parseFrontmatter(raw) {
  let text = String(raw ?? '')
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  const norm = text.replace(/\r\n?/g, '\n')
  if (!norm.startsWith('---\n') && norm !== '---') return { data: {}, body: norm, hasFrontmatter: false }
  const endMatch = /\n(?:---|\.\.\.)\s*(?:\n|$)/.exec(norm.slice(3))
  if (!endMatch) return { data: {}, body: norm, hasFrontmatter: false }
  const yamlText = norm.slice(4, 3 + endMatch.index)
  const bodyStart = 3 + endMatch.index + endMatch[0].length
  const body = norm.slice(bodyStart)
  const lines = tokenizeYaml(yamlText)
  const p = { i: 0 }
  let data = {}
  try { data = lines.length ? parseMap(lines, p, lines[0].indent) : {} } catch { data = {} }
  if (!data || typeof data !== 'object' || Array.isArray(data)) data = {}
  return { data, body, hasFrontmatter: true, yamlText }
}

function yamlString(v) { return JSON.stringify(String(v ?? '')) }

export function serializeFrontmatter(record) {
  const lines = ['---']
  for (const key of FM_ORDER) {
    const v = record[key]
    if (key === 'title' || key === 'first_seen' || key === 'updated' || key === 'status' || key === 'review_target' || key === 'review_reason' || key === 'slug' || key === 'id') {
      if ((key === 'slug' || key === 'id') && !v) continue
      lines.push(`${key}: ${yamlString(v ?? '')}`)
    } else if (key === 'heat') {
      lines.push(`heat: ${Number.isFinite(Number(v)) ? Number(Number(v).toFixed(4)) : 1}`)
    } else if (key === 'locked') {
      lines.push(`locked: ${v === true ? 'true' : 'false'}`)
    } else if (key === 'enrich_failures') {
      if (Number(v) > 0) lines.push(`enrich_failures: ${Math.floor(Number(v))}`)
    } else if (key === 'aliases' || key === 'keywords' || key === 'tags') {
      const arr = Array.isArray(v) ? v : []
      if (!arr.length) { lines.push(`${key}: []`); continue }
      lines.push(`${key}:`)
      for (const item of arr) lines.push(`  - ${yamlString(item)}`)
    } else if (key === 'sources') {
      const arr = Array.isArray(v) ? v : []
      if (!arr.length) { lines.push('sources: []'); continue }
      lines.push('sources:')
      for (const src of arr) {
        lines.push(`  - name: ${yamlString(src.name || '')}`)
        if (src.type) lines.push(`    type: ${yamlString(src.type)}`)
        lines.push(`    url: ${yamlString(src.url || '')}`)
        lines.push(`    license: ${yamlString(src.license || '')}`)
        if (src.fetched_at) lines.push(`    fetched_at: ${yamlString(src.fetched_at)}`)
      }
    }
  }
  // 保留用户自加的未知 frontmatter 块（原样回写，不参与规范化）。
  const extra = String(record._extraFrontmatter ?? '').replace(/\s+$/, '')
  if (extra) lines.push(extra)
  lines.push('---')
  return lines.join('\n')
}

const SECTION_KEYS = [
  ['summary', /^(释义|概述|含义|解释|定义)$/],
  ['origin', /^(出处|来源|起源)$/],
  ['usage', /^(用法|怎么用|使用)$/],
  ['examples', /^(例句|示例)$/],
  ['related', /^(相关梗|相关|相关条目)$/],
]

export function parseBody(body) {
  const out = { summary: '', origin: '', usage: '', examples: [], related: [], preamble: '', extraSections: [] }
  const lines = String(body ?? '').replace(/\r\n?/g, '\n').split('\n')
  let current = null
  const buckets = new Map()
  const preamble = []
  const unescape = (l) => l.replace(/^(\s*)\\(##)(?=\s|$)/, '$1$2')
  for (const line of lines) {
    const m = /^##\s+(.+?)\s*#*\s*$/.exec(line)
    if (m) {
      const name = m[1].trim()
      const found = SECTION_KEYS.find(([, re]) => re.test(name))
      current = found ? found[0] : `other:${name}`
      if (!buckets.has(current)) buckets.set(current, [])
      continue
    }
    if (current === null) preamble.push(line)
    else buckets.get(current).push(line)
  }
  const textOf = (key) => (buckets.get(key) || []).map(unescape).join('\n').trim()
  out.summary = textOf('summary')
  out.origin = textOf('origin')
  out.usage = textOf('usage')
  // 正文开头（标题行之后、第一个已知小节之前）的自由文字：没有「## 释义」小节时沿用旧行为作为释义；否则原样保留为 preamble。
  const pre = preamble.map(unescape)
  const firstText = pre.findIndex((l) => l.trim() !== '')
  if (firstText >= 0 && /^#\s+/.test(pre[firstText].trim())) pre[firstText] = ''
  const preText = pre.join('\n').trim()
  if (!out.summary) {
    out.summary = preamble.filter((l) => !/^#\s+/.test(l)).map(unescape).join('\n').trim()
  }
  out.preamble = out.summary && !buckets.has('summary') ? '' : preText
  const toItems = (key) => (buckets.get(key) || []).map((l) => l.trim()).filter(Boolean)
  out.examples = toItems('examples').map((l) => l.replace(/^\s*(?:[-*+]|\d+[.)、])\s*/, '').trim()).filter(Boolean)
  const related = []
  for (const line of toItems('related')) {
    const links = [...line.matchAll(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g)].map((m) => m[1].trim())
    if (links.length) related.push(...links)
    else { const plain = line.replace(/^\s*(?:[-*+]|\d+[.)、])\s*/, '').trim(); if (plain) related.push(plain) }
  }
  out.related = [...new Set(related.filter(Boolean))]
  for (const [key, value] of buckets) {
    if (!key.startsWith('other:')) continue
    out.extraSections.push({ name: key.slice('other:'.length), lines: value.map(unescape).join('\n').replace(/^\n+|\n+$/g, '') })
  }
  return out
}

function oneLine(text, max = 600) {
  return cleanText(String(text ?? '').replace(/\s+/g, ' '), max)
}

export function renderBody(record) {
  const examples = (record.examples || []).map((e) => oneLine(e, 500)).filter(Boolean)
  const related = (record.related || []).map((t) => cleanText(t, 80)).filter((t) => t && !/[\[\]\r\n]/.test(t))
  // 自由文本里独立成行的 `## xxx` 转义成 `\## xxx`，避免下次解析被当成分节标题（parseBody 会还原）。
  const esc = (text) => String(text ?? '').split('\n').map((l) => (/^(\s*)##(?=\s|$)/.test(l) ? l.replace(/^(\s*)##/, '$1\\##') : l)).join('\n')
  const head = [`# ${record.title}`, '']
  const preamble = String(record._preamble ?? '').replace(/^\n+|\n+$/g, '')
  if (preamble.trim()) head.push(esc(preamble), '')
  const tail = []
  for (const sec of Array.isArray(record._extraSections) ? record._extraSections : []) {
    if (!sec || typeof sec.name !== 'string' || !sec.name.trim()) continue
    tail.push('', `## ${sec.name.trim()}`, ...esc(String(sec.lines ?? '')).split('\n'))
  }
  return [...head,
    '## 释义',
    esc(String(record.summary ?? '').trim()),
    '',
    '## 出处',
    esc(String(record.origin ?? '').trim()),
    '',
    '## 用法',
    esc(String(record.usage ?? '').trim()),
    '',
    '## 例句',
    ...examples.map((e) => `- ${e}`),
    '',
    '## 相关梗',
    ...related.map((t) => `- [[${t}]]`),
    '',
    ...tail,
    '',
  ].join('\n')
}

function toList(value, maxItems = 80, maxLen = 120) {
  let arr = []
  if (Array.isArray(value)) arr = value
  else if (typeof value === 'string' && value.trim()) arr = value.split(/[,，、;；\n]/)
  const out = []
  const seen = new Set()
  for (const item of arr) {
    if (item === null || item === undefined || typeof item === 'object') continue
    const s = cleanText(item, maxLen)
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
    if (out.length >= maxItems) break
  }
  return out
}

export function normalizeSources(value) {
  let arr = []
  if (Array.isArray(value)) arr = value
  else if (value && typeof value === 'object') arr = [value]
  else if (typeof value === 'string' && value.trim()) arr = [value]
  const out = []
  const seen = new Set()
  for (const item of arr) {
    let src
    if (typeof item === 'string') {
      const s = cleanText(item, 300)
      src = { name: s, type: '', url: /^https?:\/\//i.test(s) ? s : '', license: '' }
    } else if (item && typeof item === 'object') {
      const rawUrl = cleanText(item.url ?? item.link ?? '', 500)
      src = {
        name: cleanText(item.name ?? item.title ?? '', 120),
        type: cleanText(item.type ?? '', 40),
        url: /^https?:\/\//i.test(rawUrl) ? rawUrl : '',
        license: cleanText(item.license ?? '', 220),
      }
      const fetched = cleanText(item.fetched_at ?? item.fetchedAt ?? '', 40)
      if (fetched) src.fetched_at = fetched
    } else continue
    if (!src.name && !src.url) continue
    if (!src.name) src.name = src.url
    const key = `${src.name}|${src.url}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(src)
    if (out.length >= 40) break
  }
  return out
}

export function normalizeRecordFields(fields = {}) {
  const title = cleanText(fields.title ?? '', 160)
  const status = ['active', 'review', 'stale'].includes(fields.status) ? fields.status : 'active'
  const heatNum = Number(fields.heat)
  return {
    title,
    aliases: toList(fields.aliases),
    keywords: toList(fields.keywords),
    tags: toList(fields.tags),
    sources: normalizeSources(fields.sources),
    first_seen: cleanText(fields.first_seen ?? '', 40),
    updated: cleanText(fields.updated ?? '', 40),
    heat: Number.isFinite(heatNum) ? heatNum : 1,
    status,
    locked: fields.locked === true || fields.locked === 'true',
    review_target: cleanText(fields.review_target ?? '', 160),
    review_reason: cleanText(fields.review_reason ?? '', 400),
    enrich_failures: Math.max(0, Math.floor(Number(fields.enrich_failures) || 0)),
    slug: cleanText(fields.slug ?? '', 160),
    id: cleanText(fields.id ?? '', 80),
    summary: String(fields.summary ?? '').trim(),
    origin: String(fields.origin ?? '').trim(),
    usage: String(fields.usage ?? '').trim(),
    examples: toList(fields.examples, 30, 500),
    related: toList(fields.related, 60, 120),
    _preamble: typeof fields._preamble === 'string' ? fields._preamble : '',
    _extraSections: Array.isArray(fields._extraSections) ? fields._extraSections.filter((s) => s && typeof s.name === 'string').map((s) => ({ name: String(s.name), lines: String(s.lines ?? '') })) : [],
    _extraFrontmatter: typeof fields._extraFrontmatter === 'string' ? fields._extraFrontmatter : '',
  }
}

const KNOWN_FM_KEYS = new Set([...FM_ORDER, 'summary', 'origin', 'usage'])

/** 从原始 YAML 文本里摘出未知顶层键的原始块（含缩进子行），供 serializeFrontmatter 原样回写。 */
function extractExtraFrontmatter(yamlText) {
  const blocks = []
  let cur = null
  for (const line of String(yamlText ?? '').split('\n')) {
    // 未知键允许数字/中文等开头（如 2024Tag、中文字段），但排除空白缩进、列表项与注释行。
    const m = /^([^\s#\-:][^:]*?)\s*:/.exec(line)
    if (m) {
      if (KNOWN_FM_KEYS.has(m[1])) cur = null
      else { cur = [line]; blocks.push(cur) }
    } else if (cur) cur.push(line)
  }
  return blocks.map((b) => b.join('\n').replace(/\s+$/, '')).filter((b) => b.trim()).join('\n')
}

export function parseMarkdown(raw, path = '') {
  const { data, body, yamlText } = parseFrontmatter(raw)
  const bodyParts = parseBody(body)
  const fields = normalizeRecordFields({ ...data, ...bodyParts })
  // 正文为空时允许 frontmatter 里写 summary/origin/usage 作为兜底（手写友好）
  if (!fields.summary && data.summary) fields.summary = String(data.summary).trim()
  if (!fields.origin && data.origin) fields.origin = String(data.origin).trim()
  if (!fields.usage && data.usage) fields.usage = String(data.usage).trim()
  return {
    ...fields, path,
    _preamble: bodyParts.preamble || '', _extraSections: bodyParts.extraSections || [], _extraFrontmatter: extractExtraFrontmatter(yamlText),
  }
}

export function renderMarkdown(record) {
  const fmRecord = {
    ...record,
    aliases: record.aliases || [], keywords: record.keywords || [], tags: record.tags || [], sources: record.sources || [],
    title: record.title || '', first_seen: record.first_seen || '', updated: record.updated || '',
    status: record.status || 'active', locked: record.locked === true, heat: record.heat ?? 1,
    review_target: record.review_target || '', review_reason: record.review_reason || '',
  }
  return `${serializeFrontmatter(fmRecord)}\n\n${renderBody(fmRecord)}`
}

export function sourceKey(src) { return `${src.name || ''}|${src.url || ''}` }

export function mergeSources(base, extra) {
  const out = normalizeSources(base)
  const seen = new Set(out.map(sourceKey))
  for (const src of normalizeSources(extra)) {
    const key = sourceKey(src)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(src)
  }
  return out
}

export function mergeUnique(base, extra, max = 80) {
  return toList([...(Array.isArray(base) ? base : []), ...(Array.isArray(extra) ? extra : [])], max)
}

export { toList }
