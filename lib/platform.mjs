// 平台源接口：内置适配器（百度热搜、抖音热榜、chinese-meme-dict 词库）经 adapters.mjs 注册；
// 抖音/小红书/微博/快手 账号接管类占位仍等待鱼游记注入；本模块不直接依赖鱼游记。
import { createBuiltinAdapters } from './adapters.mjs'

const BUILTIN_PLACEHOLDERS = [
  { id: 'douyin', label: '抖音', license: '等待鱼游记完成账号接管后接入', available: false },
  { id: 'xiaohongshu', label: '小红书', license: '等待鱼游记完成账号接管后接入', available: false },
  { id: 'weibo', label: '微博', license: '等待鱼游记完成账号接管后接入', available: false },
  { id: 'kuaishou', label: '快手', license: '等待鱼游记完成账号接管后接入', available: false },
]

/**
 * PlatformSource 契约（JS 鸭子类型）：
 * {
 *   id: string, label: string, license: string,
 *   available?: boolean,
 *   async fetchCandidates({ cursor, limit, fetch, now, signal })
 *     -> { candidates: [{ term, url?, hint?, count? }], cursor?, hasMore? }
 * }
 */
export function createPlatformRegistry() {
  const adapters = new Map()
  for (const item of BUILTIN_PLACEHOLDERS) adapters.set(item.id, { ...item })
  function register(adapter) {
    if (!adapter || typeof adapter.id !== 'string' || !adapter.id.trim()) throw new Error('平台源需要 non-empty id')
    if (typeof adapter.fetchCandidates !== 'function') throw new Error('平台源需要 fetchCandidates({ cursor, limit, fetch, now, signal })')
    const id = adapter.id.trim().toLowerCase()
    adapters.set(id, {
      ...adapter, id, label: String(adapter.label || id),
      license: String(adapter.license || '由平台适配器提供；使用前请确认其条款'),
      available: adapter.available !== false,
    })
    return api
  }
  function get(id) { return adapters.get(String(id || '').toLowerCase()) || null }
  function list() { return [...adapters.values()].map((a) => ({ id: a.id, label: a.label, license: a.license, available: a.available !== false })) }
  const api = { register, get, list, builtin: [...BUILTIN_PLACEHOLDERS, ...createBuiltinAdapters()].map((x) => ({ ...x })) }
  for (const item of createBuiltinAdapters()) register(item)
  return api
}

export async function runPlatformAdapter({ adapter, registry, cursor = null, limit = 20, fetchImpl, now = new Date(), timeoutMs = 15000, context = {} } = {}) {
  const src = adapter || registry?.get ? adapter : null
  if (!src) throw new Error('未找到平台源')
  if (src.available === false) return { ok: false, reason: 'not-available', message: src.license || '该平台源尚未接入' }
  const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined
  const result = await src.fetchCandidates({ cursor, limit, fetch: fetchImpl || globalThis.fetch, now, signal, ...context })
  const candidates = Array.isArray(result?.candidates) ? result.candidates : []
  return { ok: true, candidates, cursor: result?.cursor ?? null, hasMore: result?.hasMore === true, attribution: typeof result?.attribution === 'string' ? result.attribution : '' }
}
