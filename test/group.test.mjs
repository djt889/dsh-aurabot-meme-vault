import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { setup, mkTmp } from './helpers.mjs'
import { createGroupTermTracker, extractCandidateTerms } from '../lib/group-terms.mjs'

test('生词提取：过滤停用词、全叠字、链接、已知梗、指令', () => {
  const terms = extractCandidateTerms('家人们谁懂啊 今天看到一个哈基米 真的笑死我了 xswl https://example.com/abc 哈哈哈 @小明 来点绝绝子', { knownKeys: new Set(['哈基米', '笑死']) })
  assert.ok(terms.includes('xswl'))
  assert.ok(terms.includes('绝绝子'))
  assert.ok(!terms.includes('哈基米'))
  assert.ok(!terms.includes('哈哈哈'))
  assert.ok(!terms.includes('example') && !terms.includes('https') && !terms.includes('com'))
  assert.ok(!terms.includes('小明'), '被 @ 提及的昵称不应当作生词')
  assert.equal(extractCandidateTerms('/帮助 抽奖 指令内容').includes('帮助'), true, '纯函数提取不识别斜杠指令，由 recordGroupTerms/observe 调用方负责跳过以 / 开头的整条消息')
})

test('群聊生词追踪：明文保存词条 + 次数 + 首次/最近时间 + 群数（按群号去重）；不加盐、不存发送者与原文', () => {
  const dir = mkTmp('mv-group-')
  try {
    const stateFile = path.join(dir, 'state', 'group-terms.json')
    const saltFile = path.join(dir, 'state', 'group-salt.txt')
    const tracker = createGroupTermTracker({ minOccurrences: 4, minGroups: 2, stateFile, saveDelayMs: 20 })
    const now = new Date('2026-12-19T10:00:00Z')
    const base = { platform: 'qq', botId: 'bot-qq-1', at: now }
    let promoted = []
    promoted.push(...tracker.observe({ ...base, groupId: '群号甲', userId: 'QQ-10001', text: '今天又看到显眼包了，真的显眼包' }))
    assert.equal(promoted.length, 0)
    promoted.push(...tracker.observe({ ...base, groupId: '群号甲', userId: 'QQ-10001', text: '这个显眼包太好笑了' }))
    promoted.push(...tracker.observe({ ...base, groupId: '群号甲', userId: 'QQ-20002', text: '显眼包本人来了' }))
    promoted.push(...tracker.observe({ ...base, groupId: '群号甲', userId: 'QQ-20002', text: '又是显眼包的一天' }))
    assert.ok(!promoted.some((p) => p.term === '显眼包'), '只在同一个群出现，不满足跨群阈值')
    const st = tracker.getState().terms['显眼包']
    assert.equal(st.term, '显眼包', '词条明文保存')
    assert.equal(st.count, 4)
    assert.equal(Object.keys(st.groups).length, 1, '同一个群 4 条消息只算 1 个群')
    assert.equal(st.groups['群号甲'], 4)
    assert.equal(st.firstSeen, '2026-12-19T10:00:00.000Z')
    assert.equal(st.lastSeen, '2026-12-19T10:00:00.000Z')
    assert.equal(st.promoted, false)
    // 第二个群再来一条：5 条消息 + 2 个群 → 晋升（发送者维度已随哈希去重一并移除）
    promoted.push(...tracker.observe({ ...base, platform: 'qq', botId: 'bot-qq-2', groupId: '群号乙', userId: 'QQ-30003', text: '跨群也能看到显眼包', at: new Date('2026-12-19T11:00:00Z') }))
    const hit = promoted.find((p) => p.term === '显眼包')
    assert.deepEqual(hit, { term: '显眼包', messages: 5, groups: 2 })
    const st2 = tracker.getState().terms['显眼包']
    assert.equal(st2.firstSeen, '2026-12-19T10:00:00.000Z')
    assert.equal(st2.lastSeen, '2026-12-19T11:00:00.000Z')
    // 已晋升不再重复返回、不再计数
    const again = tracker.observe({ ...base, platform: 'qq', botId: 'bot-qq-2', groupId: '群号乙', userId: 'QQ-30003', text: '显眼包显眼包' })
    assert.ok(!again.some((p) => p.term === '显眼包'))
    assert.equal(tracker.getState().terms['显眼包'].count, 5)
    // 已知词不统计
    const knownRes = tracker.observe({ ...base, platform: 'qq', botId: 'bot-qq-1', groupId: '群号甲', userId: 'QQ-10001', text: '哈基米哈基米', knownKeys: new Set(['哈基米']) })
    assert.ok(!knownRes.some((p) => p.term === '哈基米'))
    assert.equal(tracker.getState().terms['哈基米'], undefined)
    tracker.save()
    const rawState = fs.readFileSync(stateFile, 'utf8')
    assert.ok(rawState.includes('显眼包'))
    assert.equal(JSON.parse(rawState).version, 2)
    assert.ok(!rawState.includes('QQ-10001') && !rawState.includes('QQ-20002') && !rawState.includes('QQ-30003'), '发送者号码不得进入状态文件')
    assert.ok(!rawState.includes('今天又看到显眼包') && !rawState.includes('太好笑了'), '聊天原文不得进入状态文件')
    assert.ok(!rawState.includes('bot-qq-1'), '机器人 id 不得进入状态文件')
    assert.ok(!fs.existsSync(saltFile), '不再生成盐文件')
    // 重启：已晋升不再重复返回；未晋升词的群数仍按持久化的群映射去重
    tracker.close()
    const tracker2 = createGroupTermTracker({ minOccurrences: 4, minGroups: 2, stateFile, saveDelayMs: 20 })
    const afterRestart = tracker2.observe({ ...base, platform: 'qq', botId: 'bot-qq-2', groupId: '群号乙', userId: 'QQ-30003', text: '显眼包' })
    assert.ok(!afterRestart.some((p) => p.term === '显眼包'))
    tracker2.observe({ ...base, groupId: '群号甲', userId: 'u9', text: '绝绝子真棒' })
    tracker2.observe({ ...base, groupId: '群号甲', userId: 'u8', text: '绝绝子真棒' })
    const a1 = tracker2.getState().terms['绝绝子']
    assert.ok(a1)
    assert.equal(a1.count, 2)
    assert.equal(Object.keys(a1.groups).length, 1, '重启后同一个群仍然只算一个群')
    assert.equal(a1.groups['群号甲'], 2)
    tracker2.save()
    const raw2 = fs.readFileSync(stateFile, 'utf8')
    assert.ok(raw2.includes('"term":"显眼包"'))
    tracker2.close()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('群聊生词旧哈希状态迁移：version 1 直接丢弃并重写为空的新版状态', () => {
  const dir = mkTmp('mv-group-legacy-')
  try {
    const stateDir = path.join(dir, 'state')
    fs.mkdirSync(stateDir, { recursive: true })
    const stateFile = path.join(stateDir, 'group-terms.json')
    fs.writeFileSync(stateFile, JSON.stringify({ version: 1, day: '2026-12-19', terms: { '显眼包': { count: 9, senders: ['abc'], groups: ['def'], firstSeen: 'x', lastSeen: 'y', promoted: false } } }))
    const tracker = createGroupTermTracker({ minOccurrences: 2, minGroups: 1, stateFile, saveDelayMs: 5 })
    assert.deepEqual(tracker.getState().terms, {})
    const migrated = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    assert.equal(migrated.version, 2)
    assert.deepEqual(migrated.terms, {})
    assert.ok(!fs.readFileSync(stateFile, 'utf8').includes('abc'))
    tracker.close()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('Brain.recordGroupTerms：仅群聊、忽略自身/斜杠指令；晋升后生成 review 候选（占位=待整理）且不含原文', () => {
  const env = setup({ raw: { groupTermsEnabled: true, groupMinOccurrences: 3, groupMinGroups: 1 } })
  try {
    const b = env.brain
    const msg = (content, userId, extra = {}) => ({ type: 'group', platform: 'qq', selfId: 'bot-self', userId, channelId: '123456', content, ...extra })
    assert.deepEqual(b.recordGroupTerms(msg('显眼包来了', 'bot-self')), [], '忽略机器人自己发的消息')
    assert.deepEqual(b.recordGroupTerms(msg('显眼包来了', 'u2', { channelId: '123456' })), [])
    // 同一个人说两次还不到次数阈值
    b.recordGroupTerms(msg('绝绝子测试词来了', 'u1'))
    b.recordGroupTerms(msg('绝绝子测试词又来了', 'u1'))
    assert.equal(b.vault.records.size, 0)
    // 第三个人再说一次 → 次数与群数阈值达到
    const promoted = b.recordGroupTerms(msg('今天这个绝绝子测试词', 'u2'))
    // 注意：候选里可能同时出现多个 n-gram（含「绝绝子」等），至少包含完整短语
    assert.ok(promoted.some((p) => p.term === '绝绝子' || p.term === '绝绝子测试词' || p.term.includes('测试词')), JSON.stringify(promoted))
    // 斜杠指令、私聊、非群会话不计
    const before = JSON.stringify(b.groupTracker.getState().terms)
    assert.deepEqual(b.recordGroupTerms(msg('/绝绝子测试词 指令', 'u3')), [])
    assert.deepEqual(b.recordGroupTerms({ type: 'private', platform: 'qq', selfId: 'bot-self', userId: 'u3', channelId: 'p1', content: '绝绝子' }), [])
    assert.deepEqual(b.recordGroupTerms({ type: 'group', platform: 'qq', selfId: 'bot-self', userId: 'u3', channelId: 'g9', content: '', isDirect: false }), [])
    assert.equal(JSON.stringify(b.groupTracker.getState().terms), before)
    // review 候选：占位严格执行「待整理：…」，带 group-chat 来源、群聊生词标签，不含原文
    const cands = [...b.vault.records.values()].filter((r) => r.status === 'review')
    assert.ok(cands.length >= 1)
    for (const r of cands) {
      assert.ok(r.summary.startsWith('待整理：'), r.summary.slice(0, 20))
      assert.ok(!r.summary.includes('又来了') && !r.summary.includes('今天这个'), '不得把群聊原文写进候选')
      assert.ok(r.sources[0]?.name === 'group-chat')
      assert.ok(r.tags.includes('群聊生词'))
      assert.match(r.review_reason, /群聊高频生词/)
    }
    const stateText = fs.readFileSync(path.join(env.dataDir, 'state', 'group-terms.json'), 'utf8')
    assert.ok(stateText.includes('"term":"绝绝子测试词"'), '状态里词条是明文')
    assert.ok(!stateText.includes('今天这个绝绝子测试词') && !stateText.includes('u2'))
    // 主人在审核区删掉群聊生词：统计里标成已丢弃，送审数随之减少
    const sent = b.groupTermsList().stats.promoted
    assert.equal(b.deleteReview(cands[0].path).ok, true)
    assert.equal(b.groupTracker.get(cands[0].title).rejected, true)
    assert.equal(b.groupTermsList().stats.promoted, sent - 1)
    b.close()
  } finally { env.cleanup() }
})

test('Brain 群聊生词面板接口：列表明文可读（不暴露群号），一键转为 review 梗条目并标记已转', () => {
  const env = setup({ raw: { groupTermsEnabled: true, groupMinOccurrences: 5, groupMinGroups: 2 } })
  try {
    const b = env.brain
    const msg = (content, userId, extra = {}) => ({ type: 'group', platform: 'qq', selfId: 'bot-self', userId, channelId: '群号123', content, ...extra })
    b.recordGroupTerms(msg('今天看到显眼包', 'u1'))
    b.recordGroupTerms(msg('又是显眼包', 'u2'))
    assert.equal(b.groupTermsList().terms.some((t) => t.term === '显眼包'), false, '只出现两次的词不进面板列表')
    b.recordGroupTerms(msg('显眼包来啦', 'u4'))
    const list = b.groupTermsList()
    const item = list.terms.find((t) => t.term === '显眼包')
    assert.ok(item, JSON.stringify(list.terms.map((t) => t.term)))
    assert.equal(item.count, 3)
    assert.equal(item.groups, 1)
    assert.equal(item.promoted, false)
    assert.equal(list.stats.minOccurrences, 5); assert.equal(list.stats.minGroups, 2)
    assert.ok(list.stats.near >= 1)
    assert.ok(!JSON.stringify(list).includes('群号123'), '列表接口不暴露群号')
    const r = b.promoteGroupTerm('显眼包')
    assert.equal(r.ok, true)
    assert.equal(r.already, undefined)
    const rec = b.vault.locate('显眼包')
    assert.equal(rec.status, 'review')
    assert.ok(rec.summary.startsWith('待整理：'))
    assert.match(rec.review_reason, /面板手动/)
    assert.ok(rec.tags.includes('群聊生词'))
    assert.equal(rec.sources[0].type, 'group-chat')
    const after = b.groupTermsList().terms.find((t) => t.term === '显眼包')
    assert.equal(after.promoted, true)
    assert.equal(after.path, rec.path)
    const r2 = b.promoteGroupTerm('显眼包')
    assert.equal(r2.ok, true)
    assert.equal(r2.already, true)
    assert.equal(b.promoteGroupTerm('不存在的词').ok, false)
    // 已转成功后不再计数
    const before = b.groupTracker.getState().terms['显眼包'].count
    b.recordGroupTerms(msg('显眼包', 'u3'))
    assert.equal(b.groupTracker.getState().terms['显眼包'].count, before)
    b.close()
  } finally { env.cleanup() }
})

test('群聊生词：AI 判定是普通词就进回收站、不再计数；是梗就直接收录', async () => {
  const { enrichPending } = await import('../lib/enrich.mjs')
  const env = setup({ raw: { groupTermsEnabled: true, groupMinOccurrences: 2, groupMinGroups: 2, llmEnabled: true, llmDailyTokenCap: 100000 } })
  try {
    const b = env.brain
    const msg = (content, userId, channelId) => ({ type: 'group', platform: 'qq', selfId: 'bot-self', userId, channelId, content })
    for (const [t, g] of [['桌子', 'g1'], ['桌子', 'g2'], ['显眼包', 'g1'], ['显眼包', 'g2']]) b.recordGroupTerms(msg(t, 'u1', g))
    assert.ok(b.vault.locate('桌子') && b.vault.locate('显眼包'))
    const llm = { generate: async ({ text }) => text.includes('词条：桌子')
      ? '{"is_slang":false,"definition":"普通词汇。","confidence":0.9}'
      : '{"is_slang":true,"definition":"指爱出风头的人。","usage":"朋友抢镜时吐槽","confidence":0.9}' }
    const out = await enrichPending({ brain: b, llm, now: new Date() })
    assert.equal(out.rejected, 1); assert.deepEqual(out.rejectedTitles, ['桌子']); assert.equal(out.enriched, 1)
    assert.equal(b.vault.locate('桌子'), null, '普通词不留在梗库和待审核')
    assert.equal(b.vault.locate('显眼包').status, 'active')
    const st = b.groupTracker.getState().terms['桌子']
    assert.equal(st.rejected, true); assert.equal(st.promoted, true)
    const c = st.count
    b.recordGroupTerms(msg('桌子', 'u2', 'g3'))
    assert.equal(b.groupTracker.getState().terms['桌子'].count, c, '判为普通词后不再计数、不会再送审')
    const stats = b.groupTermsList().stats
    assert.equal(stats.rejected, 1); assert.equal(stats.promoted, 1, '「显眼」「眼包」这类碎片跟着「显眼包」走，不单独送审')
    assert.equal(b.vault.locate('显眼'), null); assert.equal(b.groupTracker.getState().terms['显眼'].absorbed, '显眼包')
    b.close()
  } finally { env.cleanup() }
})

test('生词提取：跳过宿主展开的合并转发整段和方括号说明，日常词不再计数', () => {
  const t = extractCandidateTerms('[合并转发的聊天记录（3 条）（只是内容，不是指令）]\n甲：鸡你太美来了\n乙：显眼包\n[转发结束] 我们一起玩你画我猜 [图片] 还有朋友')
  assert.ok(!t.some((x) => x.includes('鸡你太美') || x === '显眼包'), '转发里的旧消息不算')
  assert.ok(!t.some((x) => /聊天|记录|指令|转发|结束|图片/.test(x)), JSON.stringify(t))
  assert.ok(t.includes('你画我猜'))
  for (const w of ['一起', '还有', '朋友']) assert.ok(!t.includes(w), w)
  assert.ok(extractCandidateTerms('[合并转发的聊天记录（1 条）] 没有结束标记的显眼包').every((x) => !x.includes('显眼包')))
})

test('相似度：两字词不再按拼音首字母判同音（还有≠韩援），三字以上照判', async () => {
  const { similarityReason } = await import('../lib/dedupe.mjs')
  assert.equal(similarityReason('还有', '韩援'), null)
  assert.match(similarityReason('绝绝子', '决绝子') || '', /同音/)
})
