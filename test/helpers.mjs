import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Brain } from '../lib/brain.mjs'
import { resolveConfig } from '../lib/config.mjs'

export const OFFLINE = { cnmemeEnabled: false, biliHotEnabled: false, biliSuggestEnabled: false, tiebaHotEnabled: false, moegirlEnabled: false, llmEnabled: false, groupTermsEnabled: false, platformSources: '', wiktionaryEnabled: false }

export function mkTmp(prefix = 'mv-test-') { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)) }

export function setup({ raw = {}, dir = mkTmp(), defaultOfficial = null, log = null } = {}) {
  const dataDir = path.join(dir, 'data')
  fs.mkdirSync(dataDir, { recursive: true })
  const cfg = resolveConfig({ ...OFFLINE, ...raw })
  const brain = new Brain({
    dataDir, cfg, defaultOfficialJsonPath: defaultOfficial || path.join(dir, 'no-official.json'),
    log: log || (() => {}),
  })
  brain.init()
  return { dir, dataDir, cfg, brain, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

export function reopen(env, raw = {}) {
  const brain2 = new Brain({
    dataDir: env.dataDir, cfg: resolveConfig({ ...OFFLINE, ...raw }),
    defaultOfficialJsonPath: path.join(env.dir, 'no-official.json'),
  })
  brain2.init()
  return brain2
}

export function clock(start = '2026-12-19T00:00:00Z') {
  let t = Date.parse(start)
  return {
    now: () => new Date(t),
    advance: (ms) => { t += ms },
    sleep: async (ms) => { t += Math.max(0, ms) },
    set: (iso) => { t = Date.parse(iso) },
  }
}

export function fakeFetch(handler) {
  const calls = []
  const fn = async (url, init) => {
    const u = String(url)
    calls.push({ url: u, init, at: Date.now() })
    const r = (await handler(u, calls.length, init)) || {}
    const status = r.status ?? 200
    return {
      status, ok: status >= 200 && status < 300,
      text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {})),
    }
  }
  fn.calls = calls
  return fn
}
