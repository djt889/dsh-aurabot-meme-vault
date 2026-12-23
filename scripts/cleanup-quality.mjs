#!/usr/bin/env node
// 梗库质量清理。默认 dry-run：只读文件、打印清单，不写任何东西。
// 真清理：node scripts/cleanup-quality.mjs --data <插件 data 目录> --execute
//   先停插件（避免和运行中的实例抢写），条目移进 vault/.meme-vault 回收站，面板里可逐条恢复。
// dry-run：node scripts/cleanup-quality.mjs --vault <vault目录> [--dict meme-dict.json] [--json plan.json]
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs, loadVaultReadOnly } from './audit-quality.mjs'
import { planCleanup, dictTagMap, CLEANUP_REASON_LABEL } from '../lib/quality.mjs'

function readDict(file) {
  try { return dictTagMap(JSON.parse(fs.readFileSync(file, 'utf8'))) } catch { return null }
}

function summarize(plan) {
  const by = {}
  for (const p of plan) by[p.reason] = (by[p.reason] || 0) + 1
  return Object.entries(by).map(([k, n]) => `  ${CLEANUP_REASON_LABEL[k] || k}：${n}`).join('\n')
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.execute === true) {
    if (!args.data || args.data === true) { console.error('--execute 需要 --data <插件 data 目录>'); process.exit(2) }
    const dataDir = path.resolve(String(args.data))
    const { Brain } = await import('../lib/brain.mjs')
    const { resolveConfig } = await import('../lib/config.mjs')
    const brain = new Brain({ dataDir, cfg: resolveConfig({ llmEnabled: false, groupTermsEnabled: false }) }).init()
    const dictTags = readDict(args.dict && args.dict !== true ? String(args.dict) : path.join(dataDir, 'state', 'cache', 'meme-dict.json'))
    const r = brain.cleanupQuality({ execute: true, dictTags })
    brain.close()
    console.log(`已移进回收站 ${r.moved} 条（清单 ${r.plan.length} 条）：\n${summarize(r.plan)}`)
    return
  }
  if (!args.vault || args.vault === true) { console.error('用法：--vault <vault目录> 预览；或 --data <data目录> --execute 真清理'); process.exit(2) }
  const root = path.resolve(String(args.vault))
  const dictTags = readDict(args.dict && args.dict !== true ? String(args.dict) : path.resolve(root, '..', 'state', 'cache', 'meme-dict.json'))
  const plan = planCleanup(loadVaultReadOnly(root), { dictTags })
  if (args.json && args.json !== true) fs.writeFileSync(String(args.json), JSON.stringify(plan, null, 2), 'utf8')
  console.log(`[dry-run] 预计移进回收站 ${plan.length} 条（未改动任何文件）：\n${summarize(plan)}${dictTags ? '' : '\n  （没找到词库缓存，跳过「词库跑题」一类）'}`)
}

main().catch((err) => { console.error(err?.stack || err); process.exit(1) })
