// 本机「梗库浏览」轻量面板：127.0.0.1 随机端口 + 每次启动随机令牌；无外部依赖、无 CDN。
// 只读接口对能打开本机页面的人开放；所有写操作必须带页面内嵌令牌（X-MV-Token）+ application/json。
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ASSETS = path.join(HERE, '..', 'assets')
const MAX_BODY = 64 * 1024

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let tooLarge = false
    req.on('data', (chunk) => {
      size += chunk.length
      // 超过上限后丢弃后续数据并等流结束，由调用方回 413（不直接 destroy，避免客户端只看到断连）。
      if (size > MAX_BODY) { tooLarge = true; chunks.length = 0; return }
      if (!tooLarge) chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) { const err = new Error('请求体过大'); err.status = 413; reject(err); return }
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', reject)
  })
}

export function createPanelServer(brain, { token = randomBytes(24).toString('hex'), assetsDir = ASSETS, collector = () => brain.collector } = {}) {
  let html = ''
  try { html = fs.readFileSync(path.join(assetsDir, 'panel.html'), 'utf8') } catch { html = '<!doctype html><meta charset="utf-8"><h1>梗库浏览</h1><p>缺少 panel.html</p>' }
  html = html.replace('__MV_TOKEN__', token)

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      const pathname = url.pathname
      // DNS 重绑定防护：Host 只接受本机回环地址 + 实际监听端口。
      const addr = server.address()
      const port = addr && typeof addr === 'object' ? addr.port : 0
      const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`])
      const hostHeader = String(req.headers.host || '').toLowerCase()
      if (!port || !allowedHosts.has(hostHeader)) { sendJson(res, 403, { ok: false, message: 'Host 不被允许' }); return }
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
          // 只允许本机回环页面（AuraBot 控制台侧栏）内嵌；外网页面仍不能套框点击劫持。
          'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' http://127.0.0.1:* http://localhost:*",
          'Content-Length': Buffer.byteLength(html),
        })
        res.end(html)
        return
      }
      if (req.method === 'GET') {
        if (pathname === '/api/stats') {
          const col = collector()
          const sources = col ? Object.fromEntries(Object.entries(col.sources || {}).map(([id, e]) => [id, {
            lastRunAt: e.lastRunAt || '', lastSuccessAt: e.lastSuccessAt || '', lastError: e.lastError || '', blocked: !!e.blocked,
            blockedReason: e.blockedReason || '', blockedAt: e.blockedAt || '', dayRequests: e.dayRequests || 0, lastResult: e.lastResult || null,
          }])) : {}
          sendJson(res, 200, {
            ok: true, stats: brain.stats(), tags: brain.tags(), sources,
            scrapers: col && typeof col.scraperStatus === 'function' ? col.scraperStatus() : null,
            importer: brain.importInfo ? { done: !!brain.importInfo.done, at: brain.importInfo.at || brain.importInfo.attemptedAt, stats: brain.importInfo.stats || null } : null,
            moegirl: brain.collector?.cfg?.moegirl?.enabled === true,
            group: brain.groupTracker ? brain.groupTermsList().stats : { tracked: 0, promoted: 0 },
            wiktionary: brain.collector?.cfg?.wiktionary?.enabled === true,
          })
          return
        }
        if (pathname === '/api/search') {
          const r = brain.searchEntries({
            q: url.searchParams.get('q') || '', status: url.searchParams.get('status') || '', tag: url.searchParams.get('tag') || '',
            offset: Number(url.searchParams.get('offset')) || 0, limit: Number(url.searchParams.get('limit')) || 30,
          })
          sendJson(res, 200, { ok: true, ...r })
          return
        }
        if (pathname === '/api/entry') {
          const rec = brain.getEntry(url.searchParams.get('path') || '')
          if (!rec) sendJson(res, 404, { ok: false, message: '条目不存在' })
          else sendJson(res, 200, { ok: true, entry: rec })
          return
        }
        if (pathname === '/api/review') { sendJson(res, 200, { ok: true, ...brain.reviewList() }); return }
        if (pathname === '/api/trash') { sendJson(res, 200, { ok: true, items: brain.vault.trashList() }); return }
        if (pathname === '/api/group-terms') { sendJson(res, 200, { ok: true, ...brain.groupTermsList() }); return }
        sendJson(res, 404, { ok: false, message: 'not found' })
        return
      }
      if (req.method === 'POST' && pathname.startsWith('/api/')) {
        // 写操作：同源来源 + 令牌 + JSON Content-Type；不返回 CORS 头，不处理 OPTIONS
        if (req.headers.origin !== undefined) {
          let originOk = false
          try { const o = new URL(String(req.headers.origin)); originOk = o.protocol === 'http:' && allowedHosts.has(o.host.toLowerCase()) && !o.username && !o.password && o.pathname === '/' } catch { originOk = false }
          if (!originOk) { sendJson(res, 403, { ok: false, message: 'Origin 不被允许：写操作只接受本机面板同源请求' }); return }
        }
        const site = req.headers['sec-fetch-site']
        if (site !== undefined && !['same-origin', 'none'].includes(String(site).toLowerCase())) {
          sendJson(res, 403, { ok: false, message: '跨站写请求被拒绝（Sec-Fetch-Site）' }); return
        }
        if (req.headers['x-mv-token'] !== token) { sendJson(res, 403, { ok: false, message: '缺少或错误的面板令牌（请从 AuraBot 控制台打开本页面）' }); return }
        const ct = String(req.headers['content-type'] || '').toLowerCase()
        if (!ct.startsWith('application/json')) { sendJson(res, 415, { ok: false, message: '需要 application/json' }); return }
        let rawBody
        try { rawBody = await readBody(req) } catch (err) {
          if (err?.status === 413) { sendJson(res, 413, { ok: false, message: '请求体过大（上限 64KB）' }); return }
          throw err
        }
        let body
        try { body = JSON.parse(rawBody || '{}') } catch { sendJson(res, 400, { ok: false, message: '请求体不是合法 JSON' }); return }
        let result
        if (pathname === '/api/review/merge') result = brain.mergeReview(body.path, body.target)
        else if (pathname === '/api/review/keep') result = brain.keepReview(body.path)
        else if (pathname === '/api/review/delete') result = brain.deleteReview(body.path)
        else if (pathname === '/api/review/dismiss') result = brain.dismissConflict(body.id)
        else if (pathname === '/api/trash/restore') result = body.id ? brain.restoreEntry({ id: body.id }) : brain.restoreEntry({ title: body.title })
        else if (pathname === '/api/group-terms/promote') result = brain.promoteGroupTerm(body.term)
        else if (pathname === '/api/sync') {
          if (!brain.collector) result = { ok: false, message: '采集器不可用' }
          else result = await brain.collector.runSource('cnmeme', { force: false })
        } else result = { ok: false, message: '未知接口' }
        sendJson(res, 200, result)
        return
      }
      sendJson(res, 405, { ok: false, message: 'method not allowed' })
    } catch (err) {
      try { sendJson(res, 500, { ok: false, message: String(err?.message || err).slice(0, 200) }) } catch { /* ignore */ }
    }
  })
  server.token = token
  return server
}
