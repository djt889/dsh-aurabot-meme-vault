// 站点采集（子进程调用外部 mege-scrapers-v1/scrape.py）：只做路径解析、子进程超时封装、JSONL 解析。
// 不联网、不登录、不带 cookie；真实请求全部由 Python 侧按 3.2s/站 限速完成。
import fs from 'node:fs'
import path from 'node:path'
import childProcess from 'node:child_process'

export const SITE_SCRAPE_LICENSE = '站点内容，个人本地使用'
export const SITE_SCRAPE_TAG = '站点采集'
export const SITE_SCRAPER_INTERVAL_HOURS = 12
export const SITE_SCRAPER_DAILY_CAP = 40
export const SITE_SCRAPER_TIMEOUT_MS = 120_000
export const SITE_SCRAPER_DISCOVERY_LIMIT = 50
export const SITE_SCRAPER_STATE_VERSION = 1

export const SITE_SCRAPERS = {
  gengbaike: {
    id: 'gengbaike', label: '梗百科', sourceName: '梗百科',
    homepage: 'https://gengbaike.cn/', discovery: 'latest',
  },
  geng8: {
    id: 'geng8', label: '梗吧词典', sourceName: '梗吧词典',
    homepage: 'https://www.geng8.com/', discovery: 'feed',
  },
}

/** 未配置 scraperDir / 找不到 scrape.py / 找不到 Python 时返回 { ok:false, reason:'unconfigured', error }。 */
export function resolveScraperPaths({ scraperDir = '', pythonPath = '' } = {}) {
  const rawDir = String(scraperDir ?? '').trim()
  if (!rawDir) return { ok: false, reason: 'unconfigured', error: '未配置 scraperDir（站点采集停用）' }
  const dir = path.resolve(rawDir)
  const script = path.join(dir, 'scrape.py')
  if (!fs.existsSync(script)) return { ok: false, reason: 'unconfigured', error: `scraperDir 下找不到 scrape.py：${script}`, dir, script }
  const rawPy = String(pythonPath ?? '').trim()
  const python = rawPy ? path.resolve(rawPy) : path.join(dir, '.venv', 'Scripts', 'python.exe')
  if (!fs.existsSync(python)) {
    return {
      ok: false, reason: 'unconfigured', dir, script,
      error: rawPy ? `pythonPath 不存在：${python}` : `找不到 Python：${python}（可在配置里填 pythonPath）`,
    }
  }
  return { ok: true, dir, script, python }
}

/** 解析 scrape.py 的 stdout JSONL；拦截行/错误行单独取出，坏行计数。 */
export function parseScrapeLines(text) {
  const records = []
  let blocked = null
  let error = null
  let badLines = 0
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const s = line.trim()
    if (!s) continue
    let obj
    try { obj = JSON.parse(s) } catch { badLines++; continue }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) { badLines++; continue }
    if (obj.blocked === true) { blocked = obj; continue }
    if (obj.error === true) { error = obj; continue }
    records.push(obj)
  }
  return { records, blocked, error, badLines }
}

/**
 * 跑一次 scrape.py。返回 { code, signal, stdout, stderr, timedOut, killed, spawnError }。
 * 超时：kill 子进程并标记 timedOut；子进程 close 后统一 resolve（不抛异常）。
 */
export function runScrapeProcess({ python, script, args = [], cwd = '', timeoutMs = SITE_SCRAPER_TIMEOUT_MS, spawnImpl = null } = {}) {
  return new Promise((resolve) => {
    let child = null
    try {
      const spawn = typeof spawnImpl === 'function' ? spawnImpl : childProcess.spawn
      child = spawn(String(python), [String(script), ...args.map(String)], {
        cwd: cwd || undefined, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      })
    } catch (err) {
      resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut: false, killed: false, spawnError: String(err?.message || err) })
      return
    }
    if (!child || typeof child.on !== 'function') {
      resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut: false, killed: false, spawnError: '子进程创建失败' })
      return
    }
    const MAX_BUFFER = 2_000_000
    let stdout = ''
    let stderr = ''
    let done = false
    let timedOut = false
    let killed = false
    let timer = null
    let hardTimer = null
    const append = (prev, chunk) => (prev.length >= MAX_BUFFER ? prev : (prev + String(chunk ?? '')).slice(0, MAX_BUFFER))
    const finish = (code, signal, spawnError = '') => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      if (hardTimer) clearTimeout(hardTimer)
      resolve({ code: typeof code === 'number' ? code : null, signal: signal ?? null, stdout, stderr, timedOut, killed, spawnError })
    }
    try {
      child.stdout?.on('data', (chunk) => { stdout = append(stdout, chunk) })
      child.stderr?.on('data', (chunk) => { stderr = append(stderr, chunk) })
    } catch { /* 某些实现不暴露流 */ }
    child.on('error', (err) => finish(null, null, String(err?.message || err)))
    child.on('close', (code, signal) => finish(code, signal))
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (done) return
        timedOut = true
        try { child.kill('SIGKILL'); killed = true } catch { try { child.kill(); killed = true } catch { /* ignore */ } }
        hardTimer = setTimeout(() => finish(child?.exitCode ?? null, 'SIGKILL'), 1500)
        hardTimer?.unref?.()
      }, timeoutMs)
      timer?.unref?.()
    }
  })
}
