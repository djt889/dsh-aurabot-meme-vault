#!/usr/bin/env node
// 1.6.0 只留 cnmeme 与梗词典：来源里既没有 cnmeme 也没有 platform:memeDict 的条目移进回收站（可恢复）。
// 默认 dry-run（只读，不改任何文件）：
//   node scripts/prune-sources.mjs --vault <vault目录> [--json plan.json] [--include-protected]
// 真删（先停插件，避免和运行中的实例抢写）：
//   node scripts/prune-sources.mjs --vault <vault目录> --apply [--include-protected]
//   或 --data <插件 data 目录> --apply（vault 取 data/vault）
// 删进回收站的标题以后不会被采集重建（brain.ingest 遇回收站标题直接跳过）。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, loadVaultReadOnly } from './audit-quality.mjs'

export const KEEP_SOURCE_TYPES = new Set(['cnmeme', 'platform:memeDict'])
export const PRUNE_REASON = 'prune-sources'

const typesOf = (r) => [...new Set((r.sources || []).map((s) => s?.type).filter(Boolean))].sort()

/** 纯函数：哪些条目要删。human/locked 进 protectedList，includeProtected 时才一并进 remove。 */
export function planPrune(records, { includeProtected = false } = {}) {
  const remove = []
  const protectedList = []
  let keep = 0
  for (const r of records) {
    const sources = typesOf(r)
    if (sources.some((t) => KEEP_SOURCE_TYPES.has(t))) { keep++; continue }
    const item = { path: r.path, title: r.title, status: r.status, sources }
    if (r.human || r.locked) {
      protectedList.push({ ...item, human: r.human === true, locked: r.locked === true })
      if (includeProtected) remove.push(item)
    } else remove.push(item)
  }
  return { remove, protectedList, keep }
}

/** 真删：在已 init 的 Brain 上执行，写前复核 human/locked；返回移进回收站的条数。 */
export function applyPrune(brain, { includeProtected = false } = {}) {
  const plan = planPrune(brain.vault.records.values(), { includeProtected })
  let moved = 0
  brain.vault.beginBatch()
  try {
    for (const item of plan.remove) {
      const rec = brain.vault.records.get(item.path)
      if (!rec) continue
      if (!includeProtected && (rec.human || rec.locked)) continue
      const prev = brain._snapshot(rec)
      if (brain.vault.softDelete(item.path, { reason: PRUNE_REASON, by: 'prune' })) { brain._removeMaps(prev); moved++ }
    }
  } finally { brain.vault.endBatch() }
  brain.knownSet = new Set(brain.vault.index?.patternToPaths?.keys() || [])
  return { plan, moved }
}

export function summarize(plan, samples = 20) {
  const by = {}
  for (const p of plan.remove) {
    const k = p.sources.join('+') || '(无来源)'
    by[k] = (by[k] || 0) + 1
  }
  const status = {}
  for (const p of plan.remove) status[p.status || '?'] = (status[p.status || '?'] || 0) + 1
  const lines = [
    `将删 ${plan.remove.length} 条；保留 ${plan.keep} 条（来源含 cnmeme / 梗词典）；受保护（human/locked）${plan.protectedList.length} 条`,
    `  按状态：${Object.entries(status).map(([k, n]) => `${k} ${n}`).join('，') || '无'}`,
    '  按来源：',
    ...Object.entries(by).sort((a, b) => b[1] - a[1]).map(([k, n]) => `    ${k}：${n}`),
    `  样例（前 ${Math.min(samples, plan.remove.length)} 条）：`,
    ...plan.remove.slice(0, samples).map((p) => `    [${p.status}] ${p.title}  (${p.sources.join('+') || '无来源'})  ${p.path}`),
  ]
  if (plan.protectedList.length) {
    lines.push(`  受保护样例（默认不删，加 --include-protected 才删）：`)
    lines.push(...plan.protectedList.slice(0, samples).map((p) => `    ${p.title}${p.human ? ' [手改]' : ''}${p.locked ? ' [锁定]' : ''}  ${p.path}`))
  }
  return lines.join('\n')
}

function resolveTarget(args) {
  if (args.vault && args.vault !== true) {
    const vault = path.resolve(String(args.vault))
    return { vault, dataDir: path.dirname(vault) }
  }
  if (args.data && args.data !== true) {
    const dataDir = path.resolve(String(args.data))
    return { vault: path.join(dataDir, 'vault'), dataDir }
  }
  return null
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const includeProtected = args['include-protected'] === true
  const target = resolveTarget(args)
  if (!target) { console.error('用法：--vault <vault目录>（或 --data <data目录>）预览；加 --apply 真删；--include-protected 连手改/锁定的也删；--json <文件> 输出清单'); process.exit(2) }
  if (!fs.existsSync(target.vault)) { console.error('vault 目录不存在：' + target.vault); process.exit(2) }
  if (args.apply === true) {
    const { Brain } = await import('../lib/brain.mjs')
    const { resolveConfig } = await import('../lib/config.mjs')
    const cfg = resolveConfig({ vaultPath: target.vault, llmEnabled: false, groupTermsEnabled: false })
    const brain = new Brain({ dataDir: target.dataDir, cfg }).init()
    try {
      const { plan, moved } = applyPrune(brain, { includeProtected })
      if (args.json && args.json !== true) fs.writeFileSync(String(args.json), JSON.stringify(plan, null, 2), 'utf8')
      console.log(summarize(plan))
      console.log(`移进回收站 ${moved} 条，可在面板回收站恢复。（请确认执行前已停插件）`)
    } finally { brain.close() }
    return
  }
  const plan = planPrune(loadVaultReadOnly(target.vault), { includeProtected })
  if (args.json && args.json !== true) fs.writeFileSync(String(args.json), JSON.stringify(plan, null, 2), 'utf8')
  console.log(`[dry-run] 未改动任何文件。\n${summarize(plan)}\n真删：先停插件，再加 --apply 重跑。`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((err) => { console.error(err?.stack || err); process.exit(1) })
