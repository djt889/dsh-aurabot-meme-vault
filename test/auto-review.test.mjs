// 2026-12-22 主人：待审核不用等我，AI 自己定；设置只留几项，其余按档位。
import test from 'node:test'
import assert from 'node:assert/strict'
import { setup } from './helpers.mjs'
import { enrichPending, buildEnrichPrompt, AUTO_ACCEPT } from '../lib/enrich.mjs'
import { resolveConfig, DEFAULTS } from '../lib/config.mjs'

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
      return reply({ is_slang: true, definition: 'AI 写的释义', confidence: 0.9, tags: ['AI标签'] })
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
