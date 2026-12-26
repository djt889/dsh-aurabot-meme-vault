import fs from 'node:fs'
import path from 'node:path'
import { parseMarkdown } from '../../lib/frontmatter.mjs'
const root = 'E:/DaFeiYu/dsh-home/plugins-data/aurabot/v2/data/plugins/@djt889/meme-vault/vault'
const dict = JSON.parse(fs.readFileSync(path.join(root,'..','state','cache','meme-dict.json'),'utf8')).data.entries
const dtag = new Map(dict.map(e=>[e.t, e.tag||[]]))
const L = fs.readFileSync('all.jsonl','utf8').split('\n').map(JSON.parse)
const RE = /梗|吐槽|调侃|自嘲|谐音|玩梗|台词|名场面|口头禅|反讽|讽刺|句式|表情|黑话|嘲讽|段子|空耳|抽象|阴阳|搞笑|整活|鬼畜|恶搞|流行语|网络语|网络用语|外号|昵称|称呼|口号|金句|迷因|meme|二创|二次创作|弹幕|出圈|缩写|拼音|网络/i
L.forEach((l,i)=>{ l.id = i+1 })
const judged = [], skipped = []
for (const l of L) {
  if (l.human || l.locked) { skipped.push(l); continue }
  if (l.status==='review' || l.src.includes('platform:memeDict') || !RE.test(l.tags)) judged.push(l); else skipped.push(l)
}
// sample of skipped for sanity check
let seed = 7; const rnd = () => (seed = (seed*1103515245+12345) % 2147483648) / 2147483648
const sample = [...skipped].filter(l=>!l.human).sort(()=>rnd()-0.5).slice(0,400)
const fmt = (l) => {
  let rt = ''
  if (l.status==='review') { const r = parseMarkdown(fs.readFileSync(path.join(root,l.path),'utf8'), l.path); rt = r.review_target ? ` ｜疑似重复于:${r.review_target}` : '' }
  const tg = dtag.has(l.title) && l.src.includes('memeDict') ? dtag.get(l.title).join('/') : l.tags.split('|').filter(t=>t!=='词库导入').slice(0,6).join('/')
  return `${l.id}｜${l.title}｜${l.status}｜${l.src}｜标签:${tg}｜释义:${l.summary.replace(/^来源\s*/,'').slice(0,110)}${l.origin?'｜出处:'+l.origin.slice(0,30):''}${rt}`
}
fs.mkdirSync('batches',{recursive:true}); fs.mkdirSync('results',{recursive:true})
const N = 452; let b = 0
for (let i=0;i<judged.length;i+=N) { b++; fs.writeFileSync(`batches/b${String(b).padStart(2,'0')}.txt`, judged.slice(i,i+N).map(fmt).join('\n'),'utf8') }
fs.writeFileSync('batches/sample.txt', sample.map(fmt).join('\n'),'utf8')
fs.writeFileSync('index.json', JSON.stringify({ judged: judged.map(l=>l.id), skipped: skipped.map(l=>l.id), sample: sample.map(l=>l.id) }))
fs.writeFileSync('all-with-id.jsonl', L.map(o=>JSON.stringify(o)).join('\n'),'utf8')
console.log('judged', judged.length, 'skipped', skipped.length, 'batches', b, 'human', L.filter(l=>l.human).length)
console.log(fs.readFileSync('batches/b01.txt','utf8').split('\n').slice(0,5).join('\n'))

