// 2026-12-22 主人：待审核不用等我，AI 自己定；设置只留几项，其余按档位。
import test from 'node:test'
import assert from 'node:assert/strict'
import { setup } from './helpers.mjs'
import { enrichPending, buildEnrichPrompt, AUTO_ACCEPT } from '../lib/enrich.mjs'
import { resolveConfig, DEFAULTS, collectPlan, aiPlan } from '../lib/config.mjs'

const reply = (o) => JSON.stringify({ definition: '释义', origin: '', usage: '', examples: [], aliases: [], tags: [], ...o })

test('AI 审核：把握不够或不是梗进回收站；是同一个梗就并进已有条目；词库自带释义不被覆盖', async () => {
  const env = setup({ raw: { llmEnabled: true, llmDailyTokenCap: 100000, llmMaxTermsPerRun: 10 } })
  try {
    const b = env.brain
    assert.equal(b.addEntry({ title: '绝绝子', summary: '形容极好。' }).ok, true)
    // 手工条目受保护（不会被自动合并改动）；这里模拟采集来的普通条目
    b.vault.saveRecord(b.vault.locate('绝绝子'), { human: false })
    b.addCandidate({ title: '拿不准词', reason: '测试' })
    b.addCandidate({ title: '新闻标题某某', reason: '平台源线索' })
    b.addCandidate({ title: '绝绝紫', reason: '测试' })
    b.addCandidate({ title: '词库样本', reason: '词库导入', summary: '词库原文释义（CC BY 4.0）。', source: { name: 'dict', type: 'platform:memeDict' } })
    const prompts = []
    const llm = { generate: async ({ text }) => {
      prompts.push(text)
      if (text.includes('词条：拿不准词')) return reply({ is_slang: true, confidence: AUTO_ACCEPT - 0.1 })
      if (text.includes('词条：新闻标题某某')) return reply({ is_slang: false, confidence: 0.9 })
      if (text.includes('词条：绝绝紫')) return reply({ is_slang: true, same_as_similar: true, confidence: 0.9 })
      return reply({ is_slang: true, definition: 'AI 写的释义', usage: 'AI 写的用法', confidence: 0.9, tags: ['AI标签'] })
    } }
    const out = await enrichPending({ brain: b, llm, now: new Date('2026-12-22T05:00:00Z') })
    assert.equal(out.rejected, 2)
    assert.equal(out.merged, 1)
    assert.equal(out.accepted, 1)
    assert.equal(b.vault.locate('拿不准词'), null)
    assert.equal(b.vault.locate('新闻标题某某'), null)
    const trash = b.vault.trashList().map((t) => [t.title, t.reason])
    assert.deepEqual(trash.filter(([t]) => t !== '绝绝紫').sort(), [['拿不准词', 'low-confidence'], ['新闻标题某某', 'not-slang']])
    // 合并：别名挂到已有条目上，查「绝绝紫」能找到「绝绝子」
    const main = b.vault.locate('绝绝子')
    assert.ok(main.aliases.includes('绝绝紫'))
    assert.equal(b.vault.locate('绝绝紫').title, '绝绝子')
    assert.ok(prompts.find((p) => p.includes('词条：绝绝紫')).includes('「绝绝子」'))
    // 词库原文保留，状态 active
    const dict = b.vault.locate('词库样本')
    assert.equal(dict.status, 'active')
    assert.equal(dict.summary, '词库原文释义（CC BY 4.0）。')
    assert.ok(dict.tags.includes('AI标签'))
    assert.ok(prompts.find((p) => p.includes('词条：词库样本')).includes('词库原文释义'))
    // 审完不再是候选
    assert.equal(b.enrichCandidates(10).length, 0)
    b.close()
  } finally { env.cleanup() }
})

test('提示词：只带词和公开释义，不带审核理由里的群聊信息', () => {
  const { text } = buildEnrichPrompt('显眼包', { similar: '显眼' })
  assert.ok(text.includes('same_as_similar'))
  assert.ok(!buildEnrichPrompt('显眼包').text.includes('same_as_similar'))
})

test('档位：收新梗 / AI 审核 / 在线查梗展开成细项；没设档位按旧细项', () => {
  const off = resolveConfig({ collectLevel: 'off', aiLevel: 'off', onlineLookup: false })
  for (const k of ['cnmeme', 'biliHot', 'biliSuggest', 'tiebaHot', 'moegirl', 'wiktionary']) assert.equal(off[k].enabled, false, k)
  assert.equal(off.siteScrapers.gengbaike.enabled, false)
  assert.deepEqual(off.platformSources, [])
  assert.equal(off.llm.enabled, false)

  const hi = resolveConfig({ collectLevel: 'high', aiLevel: 'fast' })
  assert.equal(hi.cnmeme.intervalHours, 3)
  assert.equal(hi.cnmeme.dailyCap, DEFAULTS.cnmemeDailyCap * 2)
  assert.equal(hi.siteScrapers.geng8.dailyCap, 80)
  assert.equal(hi.llm.enabled, true)
  assert.equal(hi.llm.maxTermsPerRun, 8)

  // 正常档：采集与旧默认一致
  const n = resolveConfig({ collectLevel: 'normal', aiLevel: 'normal' })
  assert.equal(n.cnmeme.intervalHours, DEFAULTS.cnmemeIntervalHours)
  assert.equal(n.biliHot.dailyCap, DEFAULTS.biliHotDailyCap)
  assert.deepEqual(n.platformSources, ['baiduHot', 'douyinHot', 'memeDict'])

  // 没设档位：细项照旧（旧配置、测试）
  const raw = resolveConfig({ cnmemeEnabled: false, llmEnabled: false, llmMaxTermsPerRun: 3 })
  assert.equal(raw.cnmeme.enabled, false)
  assert.equal(raw.llm.enabled, false)
  assert.equal(raw.llm.maxTermsPerRun, 3)
})

test('档位不会把露出来的来源开关重新打开；用户关掉的来源在任何档位都保持关', () => {
  const r = resolveConfig({ collectLevel: 'high', biliHotEnabled: false, geng8Enabled: false, cnmemeEnabled: true })
  assert.equal(r.biliHot.enabled, false)
  assert.equal(r.siteScrapers.geng8.enabled, false)
  assert.equal(r.cnmeme.enabled, true)
  assert.equal(r.biliHot.intervalHours, 12, '间隔仍由档位决定')
  // 不收：开关开着也停
  assert.equal(resolveConfig({ collectLevel: 'off', cnmemeEnabled: true }).cnmeme.enabled, false)
  // 档位覆盖藏起来的间隔/上限：存档里的旧值不生效
  assert.equal(resolveConfig({ collectLevel: 'normal', cnmemeIntervalHours: 99, cnmemeDailyCap: 1 }).cnmeme.dailyCap, DEFAULTS.cnmemeDailyCap)
  // 线上现存配置（全部默认值 + normal/normal）展开后与改动前一致
  const live = resolveConfig({ ...DEFAULTS, llmDailyTokenCap: 30000, llmMaxTermsPerRun: 2 })
  for (const k of ['cnmeme', 'biliHot', 'biliSuggest', 'tiebaHot']) assert.equal(live[k].enabled, true, k)
  assert.equal(live.siteScrapers.gengbaike.enabled, true); assert.equal(live.llm.dailyTokenCap, 400000); assert.equal(live.llm.maxTermsPerRun, 4)
  assert.equal(live.llm.acceptConfidence, AUTO_ACCEPT)
})

test('档位说明的数字：收新梗每日总访问、AI 每天能审几个', () => {
  assert.equal(collectPlan('off'), null)
  assert.equal(collectPlan('normal').total, 300 + 8 + 30 + 6 + 20 * 3 + 40 * 2)
  assert.equal(collectPlan('low').total * 2, collectPlan('normal').total)
  assert.deepEqual([aiPlan('save').perDay, aiPlan('normal').perDay, aiPlan('fast').perDay], [100, 400, 1000])
  assert.equal(aiPlan('normal').perRun, 4)
})

test('AI 收录门槛可调：调高后原本能收的词进回收站；线索词门槛更高', () => {
  assert.equal(resolveConfig({ llmAcceptConfidence: 5 }).llm.acceptConfidence, 0.95)
  assert.equal(resolveConfig({ llmAcceptConfidence: 0 }).llm.acceptConfidence, 0.5)
  const env = setup({ raw: { llmEnabled: true, llmAcceptConfidence: 0.9 } })
  try {
    const b = env.brain
    b.addCandidate({ title: '门槛测试词', reason: '测试' })
    const rec = b.vault.locate('门槛测试词')
    assert.ok(b.applyEnrichment(rec.path, { isSlang: true, confidence: 0.85, definition: '释义' }).rejected, '0.85 < 0.9 应拒')
    b.addCandidate({ title: '门槛测试词二', reason: '测试' })
    const rec2 = b.vault.locate('门槛测试词二')
    assert.ok(b.applyEnrichment(rec2.path, { isSlang: true, confidence: 0.92, definition: '释义', usage: '用法' }).accepted)
  } finally { env.cleanup() }
})
