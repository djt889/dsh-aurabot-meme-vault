// Markdown vault 正本管理：枚举、解析、原子写、manifest 人工改动检测、软删/恢复、fs.watch 防抖校对、index.json 缓存。
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { parseMarkdown, renderMarkdown, normalizeRecordFields } from './frontmatter.mjs'
import { buildIndex } from './search.mjs'
import { compactTerm, toPinyinInitials, sha1, sha256, cleanText } from './terms.mjs'

const join = path.join
const normRel = (p) => p.split(path.sep).join('/')

export function fileHash(text) { return sha256(text) }

export function safeFileName(title) {
  let name = String(title ?? '').normalize('NFC').trim()
  name = name.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_').replace(/\s+/g, ' ').trim()
  name = name.replace(/^\.+/, (m) => '_'.repeat(m.length)).replace(/[. ]+$/g, '')
  if (!name) name = 'untitled'
  const codePoints = [...name]
  if (codePoints.length > 80) name = codePoints.slice(0, 70).join('').trim() + '-' + sha1(title).slice(0, 8)
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(name)) name = '_' + name
  return name
}

export function firstInitial(title) {
  const initials = toPinyinInitials(title)
  const ch = initials[0] || ''
  return /^[a-z]$/.test(ch) ? ch : '0'
}

export function relativeVaultPath(title) {
  return `${firstInitial(title)}/${safeFileName(title)}.md`
}

export function atomicWrite(abs, content) {
  const dir = path.dirname(abs)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = join(dir, `.${path.basename(abs)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
  try {
    fs.writeFileSync(tmp, content, 'utf8')
    fs.renameSync(tmp, abs)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* ignore */ }
    throw err
  }
}

export function listMdFiles(root) {
  const out = []
  const walk = (dir, base) => {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue
      const abs = join(dir, ent.name)
      const rel = base ? `${base}/${ent.name}` : ent.name
      if (ent.isDirectory()) walk(abs, rel)
      else if (ent.isFile() && /\.md$/i.test(ent.name) && !ent.name.includes('.tmp-')) out.push(rel)
    }
  }
  walk(root, '')
  return out
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function stampForFile(date = new Date()) {
  return date.toISOString().replace(/[-:.]/g, '').replace('T', 'T').slice(0, 18)
}

export class Vault {
  constructor({ root, indexCache = true, debounceMs = 400, log = () => {} } = {}) {
    if (!root) throw new Error('meme-vault: 缺少 vault 根目录')
    this.root = path.resolve(root)
    this.metaDir = join(this.root, '.meme-vault')
    this.trashDir = join(this.root, '.trash')
    this.manifestPath = join(this.metaDir, 'manifest.json')
    this.cachePath = join(this.metaDir, 'index.json')
    this.indexCache = indexCache !== false
    this.debounceMs = Math.max(30, Number(debounceMs) || 400)
    this.log = typeof log === 'function' ? log : () => {}
    this.records = new Map()
    this.manifest = { version: 1, files: {}, trash: [] }
    this.cache = this.indexCache ? { version: 1, builtAt: '', files: {} } : null
    this.index = null
    this.batch = false
    this.batchDirty = false
    this.watcher = null
    this.watchFallbacks = []
    this.watchTimer = null
    this.loadStats = { total: 0, cacheHits: 0, parsed: 0, renamed: 0, trashAdded: 0 }
  }

  entry(rel) { return this.records.get(rel) || null }

  cacheEntryFor(record) {
    const { human, hash, mtimeMs, ...rest } = record
    void human; void hash; void mtimeMs
    return JSON.parse(JSON.stringify(rest))
  }

  setCacheEntry(record, stat) {
    if (!this.cache) return
    this.cache.files[record.path] = {
      mtimeMs: stat.mtimeMs, size: stat.size, hash: record.hash, record: this.cacheEntryFor(record),
    }
  }

  load() {
    fs.mkdirSync(this.root, { recursive: true })
    fs.mkdirSync(this.metaDir, { recursive: true })
    fs.mkdirSync(this.trashDir, { recursive: true })
    const manifest = readJson(this.manifestPath)
    if (manifest && typeof manifest === 'object' && manifest.files && typeof manifest.files === 'object') {
      this.manifest = { version: 1, files: manifest.files, trash: Array.isArray(manifest.trash) ? manifest.trash : [] }
    } else {
      this.manifest = { version: 1, files: {}, trash: [] }
    }
    let cache = null
    if (this.indexCache) {
      cache = readJson(this.cachePath)
      if (!cache || cache.version !== 1 || !cache.files || typeof cache.files !== 'object') cache = { version: 1, builtAt: '', files: {} }
    }
    this.cache = cache
    const files = listMdFiles(this.root)
    const prevKeys = new Set(Object.keys(this.manifest.files))
    const stats = { total: files.length, cacheHits: 0, parsed: 0, renamed: 0, trashAdded: 0 }
    const seen = new Set(files)
    // 1) 现有文件：缓存命中或读盘
    for (const rel of files) {
      const abs = join(this.root, ...rel.split('/'))
      let stat
      try { stat = fs.statSync(abs) } catch { continue }
      const prev = this.manifest.files[rel]
      const cached = cache?.files?.[rel]
      const cacheValid = prev && cached && typeof prev.content === 'string' && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.hash === prev.hash && cached.record
      let rec
      if (cacheValid) {
        rec = { ...cached.record, path: rel }
        rec.hash = cached.hash
        rec.mtimeMs = stat.mtimeMs
        rec.human = prev.human === true
        stats.cacheHits++
      } else {
        let content
        try { content = fs.readFileSync(abs, 'utf8') } catch { continue }
        const hash = fileHash(content)
        rec = parseMarkdown(content, rel)
        const human = prev ? (prev.hash === hash ? prev.human === true : true) : true
        rec.hash = hash
        rec.mtimeMs = stat.mtimeMs
        rec.human = human
        this.manifest.files[rel] = { hash, mtimeMs: stat.mtimeMs, size: stat.size, title: rec.title, human, content }
        if (this.cache) this.setCacheEntry(rec, stat)
        stats.parsed++
      }
      this.records.set(rel, rec)
    }
    // 2) 消失的文件：先看是否只是改名/移动（同 hash），否则软删快照入 .trash
    const newRels = files.filter((rel) => !prevKeys.has(rel) && this.records.has(rel))
    for (const rel of prevKeys) {
      if (seen.has(rel) || this.records.has(rel)) continue
      const old = this.manifest.files[rel]
      if (!old) continue
      const moved = newRels.find((n) => this.records.get(n)?.hash === old.hash && this.manifest.files[n] && !prevKeys.has(n))
      if (moved) {
        const rec = this.records.get(moved)
        rec.human = old.human === true
        this.manifest.files[moved] = { ...old, mtimeMs: rec.mtimeMs, title: rec.title }
        delete this.manifest.files[rel]
        newRels.splice(newRels.indexOf(moved), 1)
        stats.renamed++
        continue
      }
      if (typeof old.content === 'string') {
        this._pushTrash(old.content, rel, old.title || rel, 'user-delete', 'user')
        stats.trashAdded++
      }
      delete this.manifest.files[rel]
    }
    // 3) 清理缓存里已不存在的文件
    if (this.cache) for (const rel of Object.keys(this.cache.files)) if (!this.records.has(rel)) delete this.cache.files[rel]
    this.rebuildIndexes()
    this.saveManifest()
    this.saveCache()
    this.loadStats = stats
    return stats
  }

  rebuildIndexes() {
    this.index = buildIndex([...this.records.values()])
    return this.index
  }

  _pushTrash(content, from, title, reason = 'delete', by = 'module') {
    const at = new Date()
    const id = `t${at.getTime().toString(36)}-${randomBytes(3).toString('hex')}`
    let fname = `${stampForFile(at)}-${from.replace(/[\\/:*?"<>|]/g, '_')}`
    if (!fname.endsWith('.md')) fname += '.md'
    let abs = join(this.trashDir, fname)
    let n = 1
    while (fs.existsSync(abs)) { fname = fname.replace(/\.md$/, `-${n++}.md`); abs = join(this.trashDir, fname) }
    fs.mkdirSync(this.trashDir, { recursive: true })
    fs.writeFileSync(abs, String(content ?? ''), 'utf8')
    const entry = { id, from, title: String(title || ''), at: at.toISOString(), reason, by, file: fname, size: Buffer.byteLength(String(content ?? '')) }
    this.manifest.trash.push(entry)
    return entry
  }

  trashList() { return this.manifest.trash.map((entry) => ({ ...entry })) }

  allocatePath(title) {
    const base = relativeVaultPath(title)
    const used = new Set([...this.records.keys()]
      .filter((rel) => rel !== base && join(this.root, ...rel.split('/')) !== join(this.root, ...base.split('/')))
      .map((rel) => rel.toLowerCase()))
    if (!this.records.has(base) && !used.has(base.toLowerCase())) return base
    const suffix = sha1(compactTerm(title) || title).slice(0, 8)
    let candidate = base.replace(/\.md$/i, `-${suffix}.md`)
    let n = 2
    while (this.records.has(candidate) || used.has(candidate.toLowerCase())) candidate = base.replace(/\.md$/i, `-${suffix}-${n++}.md`)
    return candidate
  }

  /** 模块写文件唯一入口：原子写 + manifest + 缓存；batch 期间不落盘、不重建索引。 */
  saveRecord(record, { previousPath = null, human = false } = {}) {
    if (!record.path) record.path = this.allocatePath(record.title)
    record.human = human === true
    record.locked = record.locked === true
    const content = renderMarkdown(record)
    const abs = join(this.root, ...record.path.split('/'))
    atomicWrite(abs, content)
    const stat = fs.statSync(abs)
    record.hash = fileHash(content)
    record.mtimeMs = stat.mtimeMs
    if (previousPath && previousPath !== record.path) {
      try { fs.unlinkSync(join(this.root, ...previousPath.split('/'))) } catch { /* old may be gone */ }
      this.records.delete(previousPath)
      delete this.manifest.files[previousPath]
      if (this.cache) delete this.cache.files[previousPath]
    }
    this.records.set(record.path, record)
    this.manifest.files[record.path] = { hash: record.hash, mtimeMs: stat.mtimeMs, size: stat.size, title: record.title, human: record.human, content }
    if (this.cache) this.setCacheEntry(record, stat)
    this.batchDirty = true
    // 批量期间索引不重建，记下本批新标题，供 locate 查重
    if (this.batch) (this.batchTitles ||= new Map()).set(compactTerm(record.title), record.path)
    if (!this.batch) {
      this.rebuildIndexes()
      this.saveManifest()
      this.saveCache()
    }
    return record
  }

  // 可嵌套：内层（如 bumpHeatForText）结束时不能提前关掉外层批量。
  beginBatch() { this.batchDepth = (this.batchDepth || 0) + 1; this.batch = true; this.batchDirty = true }
  endBatch() {
    this.batchDepth = Math.max(0, (this.batchDepth || 0) - 1)
    if (this.batchDepth > 0) return
    this.batch = false
    this.batchTitles = null
    if (this.batchDirty) {
      this.rebuildIndexes()
      this.saveManifest()
      this.saveCache()
      this.batchDirty = false
    }
  }

  saveManifest() {
    if (this.batch) return
    atomicWrite(this.manifestPath, JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), ...this.manifest }))
  }

  saveCache() {
    if (this.batch || !this.indexCache || !this.cache) return
    this.cache.version = 1
    this.cache.builtAt = new Date().toISOString()
    atomicWrite(this.cachePath, JSON.stringify(this.cache))
  }

  softDelete(rel, { reason = 'manual-delete', by = 'module' } = {}) {
    const rec = this.records.get(rel)
    if (!rec) return null
    const content = this.manifest.files[rel]?.content ?? renderMarkdown(rec)
    const entry = this._pushTrash(content, rel, rec.title, reason, by)
    try { fs.unlinkSync(join(this.root, ...rel.split('/'))) } catch { /* ignore */ }
    this.records.delete(rel)
    delete this.manifest.files[rel]
    if (this.cache) delete this.cache.files[rel]
    if (!this.batch) { this.rebuildIndexes(); this.saveManifest(); this.saveCache() }
    return entry
  }

  /** 恢复目标校验：只接受 vault 根内的相对 .md 路径（拒绝绝对路径、盘符、任何 '..' 段与已被占用的路径）。 */
  _safeTrashTarget(from) {
    const raw = String(from ?? '').trim()
    if (!raw || !/\.md$/i.test(raw)) return null
    if (path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw) || raw.startsWith('/') || raw.startsWith('\\')) return null
    const parts = raw.replace(/\\/g, '/').split('/').filter((s) => s !== '' && s !== '.')
    if (!parts.length || parts.some((s) => s === '..')) return null
    const rel = parts.join('/')
    if (this.records.has(rel)) return null
    const root = path.resolve(this.root)
    const abs = path.resolve(root, ...parts)
    if (abs !== path.join(root, ...parts) || !abs.startsWith(root + path.sep)) return null
    return rel
  }

  restoreTrash(id) {
    const idx = this.manifest.trash.findIndex((entry) => entry.id === id)
    if (idx < 0) throw new Error('回收站里找不到这条记录')
    const entry = this.manifest.trash[idx]
    const abs = join(this.trashDir, entry.file)
    let content
    try { content = fs.readFileSync(abs, 'utf8') } catch { throw new Error('回收站文件已不存在') }
    let target = this._safeTrashTarget(entry.from)
    let rec = parseMarkdown(content, target || '')
    if (!rec.title) rec.title = entry.title || 'untitled'
    if (!target) target = this.allocatePath(rec.title)
    rec.path = target
    rec.locked = true
    rec.status = rec.status === 'stale' ? 'active' : rec.status
    rec.updated = new Date().toISOString().slice(0, 10)
    this.saveRecord(rec, { human: true })
    this.manifest.trash.splice(idx, 1)
    try { fs.unlinkSync(abs) } catch { /* ignore */ }
    this.saveManifest()
    return target
  }

  /** 启动/监听校对：只重读 mtime/size 变化的文件；发现消失的条目 → 同 hash 视为改名，否则软删。 */
  reconcile() {
    const files = listMdFiles(this.root)
    const current = new Set(files)
    const prevKeys = new Set(Object.keys(this.manifest.files))
    const stats = { changed: 0, added: 0, removed: 0, renamed: 0, total: files.length, trashAdded: 0 }
    for (const rel of files) {
      const abs = join(this.root, ...rel.split('/'))
      let stat
      try { stat = fs.statSync(abs) } catch { continue }
      const prev = this.manifest.files[rel]
      const rec = this.records.get(rel)
      if (prev && rec && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size && prev.hash === rec.hash) continue
      let content
      try { content = fs.readFileSync(abs, 'utf8') } catch { continue }
      const hash = fileHash(content)
      const parsed = parseMarkdown(content, rel)
      const human = prev ? (prev.hash === hash ? prev.human === true : true) : true
      parsed.hash = hash
      parsed.mtimeMs = stat.mtimeMs
      parsed.human = human
      this.records.set(rel, parsed)
      this.manifest.files[rel] = { hash, mtimeMs: stat.mtimeMs, size: stat.size, title: parsed.title, human, content }
      if (this.cache) this.setCacheEntry(parsed, stat)
      if (prevKeys.has(rel)) stats.changed++
      else stats.added++
    }
    const newRels = files.filter((rel) => !prevKeys.has(rel) && this.records.has(rel))
    for (const rel of prevKeys) {
      if (current.has(rel)) continue
      const old = this.manifest.files[rel] || {}
      const moved = newRels.find((n) => this.records.get(n)?.hash === old.hash)
      if (moved) {
        const rec = this.records.get(moved)
        rec.human = old.human === true
        this.manifest.files[moved] = { ...this.manifest.files[moved], human: rec.human }
        delete this.manifest.files[rel]
        this.records.delete(rel)
        if (this.cache) delete this.cache.files[rel]
        newRels.splice(newRels.indexOf(moved), 1)
        stats.renamed++
        continue
      }
      if (typeof old.content === 'string') {
        this._pushTrash(old.content, rel, old.title || rel, 'user-delete', 'user')
        stats.trashAdded++
      }
      this.records.delete(rel)
      delete this.manifest.files[rel]
      if (this.cache) delete this.cache.files[rel]
      stats.removed++
    }
    const changed = stats.changed + stats.added + stats.removed + stats.renamed > 0
    if (changed) {
      this.rebuildIndexes()
      this.saveManifest()
      this.saveCache()
    }
    return stats
  }

  /**
   * 写前复核：磁盘文件若已被外部手改（fs.watch 防抖还没到），先重读磁盘并返回最新记录（human=true），
   * 避免模块拿旧内存覆盖手改。返回的新记录已替换进 records / manifest / 索引。
   */
  refreshRecord(record) {
    if (!record || !record.path) return record
    const rel = record.path
    const abs = join(this.root, ...rel.split('/'))
    let stat
    try { stat = fs.statSync(abs) } catch { return record }
    const prev = this.manifest.files[rel]
    if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size && record.mtimeMs === stat.mtimeMs && record.hash === prev.hash) return record
    let content
    try { content = fs.readFileSync(abs, 'utf8') } catch { return record }
    const hash = fileHash(content)
    if (hash === record.hash) { record.mtimeMs = stat.mtimeMs; return record }
    const parsed = parseMarkdown(content, rel)
    parsed.hash = hash
    parsed.mtimeMs = stat.mtimeMs
    parsed.human = true
    this.records.set(rel, parsed)
    this.manifest.files[rel] = { hash, mtimeMs: stat.mtimeMs, size: stat.size, title: parsed.title, human: true, content }
    if (this.cache) this.setCacheEntry(parsed, stat)
    if (!this.batch) { this.rebuildIndexes(); this.saveManifest(); this.saveCache() }
    return parsed
  }

  _watchWorthy(filename) {
    if (!filename) return true
    const parts = String(filename).replace(/\\/g, '/').split('/').filter(Boolean)
    for (const part of parts) {
      if (part.startsWith('.')) return false
      if (part.includes('.tmp-')) return false
    }
    const last = parts[parts.length - 1] || ''
    if (parts.length > 1) return true
    return /\.md$/i.test(last) || !/\.[a-z0-9]{1,8}$/i.test(last)
  }

  startWatch(onChange) {
    this.stopWatch()
    const handler = (_event, filename) => {
      if (!this._watchWorthy(filename ? String(filename) : '')) return
      if (this.watchTimer) clearTimeout(this.watchTimer)
      this.watchTimer = setTimeout(() => {
        this.watchTimer = null
        try {
          const stats = this.reconcile()
          if (stats.changed || stats.added || stats.removed || stats.renamed) {
            try { onChange?.(stats) } catch (err) { this.log('warn', '梗库变更回调失败：' + (err?.message || err)) }
          }
        } catch (err) { this.log('warn', '梗库校对失败：' + (err?.message || err)) }
      }, this.debounceMs)
      this.watchTimer.unref?.()
    }
    try {
      this.watcher = fs.watch(this.root, { recursive: true }, handler)
      this.watcher.on('error', (err) => { this.log('warn', '梗库文件监听异常：' + (err?.message || err)); this.stopWatch() })
    } catch {
      // 系统不支持递归监听时：监听根目录与一级子目录（周期 reconcile 兜底）
      try { this.watcher = fs.watch(this.root, handler) } catch { this.watcher = null }
      try {
        for (const ent of fs.readdirSync(this.root, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.name.startsWith('.')) continue
          try { this.watchFallbacks.push(fs.watch(join(this.root, ent.name), handler)) } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    }
  }

  stopWatch() {
    if (this.watchTimer) { clearTimeout(this.watchTimer); this.watchTimer = null }
    try { this.watcher?.close() } catch { /* ignore */ }
    this.watcher = null
    for (const w of this.watchFallbacks) { try { w.close() } catch { /* ignore */ } }
    this.watchFallbacks = []
  }

  locate(title) {
    const key = compactTerm(title)
    if (!key) return null
    const byTitle = this.index.byTitleKey.get(key)
    if (byTitle && byTitle.size) return this.records.get([...byTitle][0]) || null
    const fresh = this.batchTitles?.get(key)
    if (fresh && this.records.has(fresh)) return this.records.get(fresh)
    for (const rec of this.records.values()) {
      for (const alias of [...(rec.aliases || []), ...(rec.keywords || [])]) {
        if (compactTerm(alias) === key) return rec
      }
    }
    return null
  }

  /** 新建一个记录对象（不写盘），便于 brain 层先做合并/审核判断。 */
  makeRecord(fields) {
    const clean = normalizeRecordFields(fields)
    return { ...clean, path: '', hash: '', mtimeMs: 0, human: false }
  }
}

export function resolveVaultRoot({ vaultPath, dataDir }) {
  const raw = String(vaultPath || '').trim()
  if (!raw) return join(dataDir, 'vault')
  return path.isAbsolute(raw) ? raw : path.resolve(dataDir, raw)
}

export { cleanText }
