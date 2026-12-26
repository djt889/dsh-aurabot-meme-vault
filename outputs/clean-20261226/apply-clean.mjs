#!/usr/bin/env node
// 梗百科清理落地脚本（2026-12-26）。读 decisions.json，把判为垃圾的条目移进 .trash（可恢复），
// 把 review 里判为梗的改成 active，最后由 Vault 重建索引并落盘。
//
// 预览（不写任何东西）：
//   node outputs/clean-20261226/apply-clean.mjs --dry-run
// 真执行（先停梗百科服务）：
//   node outputs/clean-20261226/apply-clean.mjs --execute
//
// 可选参数：
//   --data <插件 data 目录>   默认 E:\DaFeiYu\dsh-home\plugins-data\aurabot\v2\data\plugins\@djt889\meme-vault
//   --decisions <json>        默认同目录下 decisions.json
//   --backup-root <目录>      默认 E:\DaFeiYu\backups
//   --no-backup               跳过备份（只在已另行备份时用）
//
// 幂等：垃圾条目已不在库里就跳过；review 已经是 active 就跳过；重复跑不会二次入回收站。
// 受保护条目（human / locked）一律不动。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..')
const DEFAULT_DATA = 'E:\\DaFeiYu\\dsh-home\\plugins-data\\aurabot\\v2\\data\\plugins\\@djt889\\meme-vault'
const DEFAULT_BACKUP_ROOT = 'E:\\DaFeiYu\\backups'
const TRASH_REASON = 'owner-cleanup:not-meme'

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const k = a.slice(2)
    const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true
    out[k] = v
  }
  return out
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/** 整个 vault 目录（含 .trash / .meme-vault）+ state 目录一起复制走，保留回退能力。 */
function backup(dataDir, backupRoot) {
  const dest = path.join(backupRoot, `meme-clean-${stamp()}`)
  fs.mkdirSync(dest, { recursive: true })
  fs.cpSync(path.join(dataDir, 'vault'), path.join(dest, 'vault'), { recursive: true })
  const state = path.join(dataDir, 'state')
  if (fs.existsSync(state)) fs.cpSync(state, path.join(dest, 'state'), { recursive: true })
  let files = 0
  const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { if (e.isDirectory()) walk(path.join(dir, e.name)); else files++ } }
  walk(dest)
  return { dest, files }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const execute = args.execute === true
  if (!execute && args['dry-run'] !== true) {
    console.error('用法：--dry-run 预览，或 --execute 真执行（执行前请先停掉梗百科服务）')
    process.exit(2)
  }
  const dataDir = path.resolve(String(args.data && args.data !== true ? args.data : DEFAULT_DATA))
  const decisionsFile = path.resolve(String(args.decisions && args.decisions !== true ? args.decisions : path.join(HERE, 'decisions.json')))
  const decisions = JSON.parse(fs.readFileSync(decisionsFile, 'utf8'))
  const junk = new Set(decisions.junk || [])
  const promote = new Set(decisions.promote || [])
  console.log(`清单：垃圾 ${junk.size} 条、review 转 active ${promote.size} 条（来自 ${decisionsFile}）`)

  const { Brain } = await import(pathToFileURL(path.join(REPO, 'lib', 'brain.mjs')).href)
  const { resolveConfig } = await import(pathToFileURL(path.join(REPO, 'lib', 'config.mjs')).href)

  if (!execute) {
    // 预览不实例化 Brain（Vault.load 会回写 manifest/缓存），直接只读扫一遍磁盘。
    const { loadVaultReadOnly } = await import(pathToFileURL(path.join(REPO, 'scripts', 'audit-quality.mjs')).href)
    const recs = new Map(loadVaultReadOnly(path.join(dataDir, 'vault')).map((r) => [r.path, r]))
    const st = { junkMoved: 0, junkGone: 0, junkProtected: 0, promoted: 0, promoteAlready: 0, promoteGone: 0, promoteProtected: 0 }
    for (const p of junk) {
      const r = recs.get(p)
      if (!r) { st.junkGone++; continue }
      if (r.human || r.locked) { st.junkProtected++; continue }
      st.junkMoved++
    }
    for (const p of promote) {
      const r = recs.get(p)
      if (!r) { st.promoteGone++; continue }
      if (r.human || r.locked) { st.promoteProtected++; continue }
      if (r.status === 'active') { st.promoteAlready++; continue }
      st.promoted++
    }
    const after = recs.size - st.junkMoved
    console.log(`[dry-run] 当前库 ${recs.size} 条 → 清理后 ${after} 条（未改动任何文件）`)
    console.log(`[dry-run] 会移进回收站 ${st.junkMoved} 条（已不在库 ${st.junkGone}、受保护跳过 ${st.junkProtected}）`)
    console.log(`[dry-run] 会把 ${st.promoted} 条 review 转成 active（已是 active ${st.promoteAlready}、已不在库 ${st.promoteGone}、受保护跳过 ${st.promoteProtected}）`)
    console.log('[dry-run] 真执行时会先把整个 vault + state 备份到 ' + path.join(String(args['backup-root'] && args['backup-root'] !== true ? args['backup-root'] : DEFAULT_BACKUP_ROOT), 'meme-clean-<时间>'))
    return
  }

  if (args['no-backup'] !== true) {
    const b = backup(dataDir, path.resolve(String(args['backup-root'] && args['backup-root'] !== true ? args['backup-root'] : DEFAULT_BACKUP_ROOT)))
    console.log(`已备份 ${b.files} 个文件到 ${b.dest}`)
  } else {
    console.log('按 --no-backup 跳过备份')
  }

  // llm/采集全关：只做本地文件读写，不联网、不起定时器。
  const brain = new Brain({ dataDir, cfg: resolveConfig({ llmEnabled: false, groupTermsEnabled: false, collectorEnabled: false }) }).init()
  const st = { junkMoved: 0, junkGone: 0, junkProtected: 0, promoted: 0, promoteAlready: 0, promoteGone: 0, promoteProtected: 0 }
  const today = new Date().toISOString().slice(0, 10)
  brain.vault.beginBatch()
  try {
    for (const p of junk) {
      const rec = brain.vault.records.get(p)
      if (!rec) { st.junkGone++; continue }
      if (rec.human || rec.locked) { st.junkProtected++; continue }
      const snap = brain._snapshot(rec)
      if (brain.vault.softDelete(p, { reason: TRASH_REASON, by: 'owner' })) { brain._removeMaps(snap); st.junkMoved++ }
    }
    for (const p of promote) {
      const rec = brain.vault.records.get(p)
      if (!rec) { st.promoteGone++; continue }
      if (rec.human || rec.locked) { st.promoteProtected++; continue }
      if (rec.status === 'active') { st.promoteAlready++; continue }
      const snap = brain._snapshot(rec)
      rec.status = 'active'
      rec.review_target = ''
      rec.review_reason = ''
      rec.updated = today
      // human=false：留在自动复审范围内，后续 AI 复审仍可纠偏（和 applyEnrichment 收录同口径）
      brain.vault.saveRecord(rec, { human: false })
      brain._reindex(snap, rec)
      st.promoted++
    }
  } finally {
    // endBatch：重建索引 + 写 manifest.json + 写 index.json 缓存（模块下次启动直接读）
    brain.vault.endBatch()
  }
  brain.knownSet = new Set(brain.vault.index?.patternToPaths?.keys() || [])
  const left = brain.vault.records.size
  const byStatus = {}
  for (const r of brain.vault.records.values()) byStatus[r.status] = (byStatus[r.status] || 0) + 1
  brain.close()
  console.log(`已移进回收站 ${st.junkMoved} 条（已不在库 ${st.junkGone}、受保护跳过 ${st.junkProtected}；回收站 reason=${TRASH_REASON}，面板可逐条恢复）`)
  console.log(`已把 ${st.promoted} 条 review 转成 active（已是 active ${st.promoteAlready}、已不在库 ${st.promoteGone}、受保护跳过 ${st.promoteProtected}）`)
  console.log(`现在库里 ${left} 条：${JSON.stringify(byStatus)}；索引与 manifest 已重建落盘。`)
}

main().catch((err) => { console.error(err?.stack || err); process.exit(1) })
