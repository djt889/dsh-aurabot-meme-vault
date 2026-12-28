// 1.6.0 词库释义拆用法：用法句拆到 usage，含义留 summary；年份只进出处。
import test from 'node:test'
import assert from 'node:assert/strict'
import { splitDictMeaning, mapDictEntry } from '../lib/adapters.mjs'

test('splitDictMeaning：逗号分句里的用法拆出来，第一分句留作含义', () => {
  const r = splitDictMeaning('侧躺着的睡脸，数字3是嘴，表示困得不行或者已经躺下，深夜聊天发它，等于宣布我要睡了。')
  assert.equal(r.summary, '侧躺着的睡脸，数字3是嘴，表示困得不行或者已经躺下。')
  assert.equal(r.usage, '深夜聊天发它，等于宣布我要睡了。')
})

test('splitDictMeaning：整句用法拆出，中间非用法句仍留含义', () => {
  const r = splitDictMeaning('东北话里形容东西特别好吃。叠字说出来更夸张。多用来夸饭菜香，也用来形容某件事爽到不行。')
  assert.equal(r.summary, '东北话里形容东西特别好吃。叠字说出来更夸张。')
  assert.equal(r.usage, '多用来夸饭菜香，也用来形容某件事爽到不行。')
})

test('splitDictMeaning：每句都像用法时第一句仍留在 summary；没有用法句则 usage 为空', () => {
  const all = splitDictMeaning('用来表示认同。聊天时回一句就行。')
  assert.equal(all.summary, '用来表示认同。')
  assert.equal(all.usage, '聊天时回一句就行。')
  const none = splitDictMeaning('同桌在课桌中间划出的分界线。后来也泛指人与人之间的界限。')
  assert.equal(none.usage, '')
  assert.equal(none.summary, '同桌在课桌中间划出的分界线。后来也泛指人与人之间的界限。')
  assert.deepEqual(splitDictMeaning('用来调侃。'), { summary: '用来调侃。', usage: '' })
})

test('mapDictEntry：年份不进用法，只进出处；「不详」当空', () => {
  assert.deepEqual(mapDictEntry({ m: '形容可爱的小猫。网友常用它夸猫。', o: '不详', d: '2023' }),
    { summary: '形容可爱的小猫。', origin: '约 2023 年流行', usage: '网友常用它夸猫。' })
  assert.equal(mapDictEntry({ m: '释义。', o: '网络社群', d: '2021' }).origin, '网络社群（约 2021 年）')
  const r = mapDictEntry({ m: '释义。', o: '', d: '' })
  assert.equal(r.origin, ''); assert.equal(r.usage, '')
  assert.ok(!/年流行/.test(mapDictEntry({ m: '甲。乙。', d: '2020' }).usage))
})
