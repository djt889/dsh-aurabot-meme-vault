// Aho-Corasick 多模式匹配：对单条消息一次线性扫描找出所有已知梗键（含重叠与后缀输出）。
export function buildAho(patterns) {
  const nodes = [{ next: new Map(), link: 0, out: [] }]
  for (let i = 0; i < patterns.length; i++) {
    const p = patterns[i]
    if (!p) continue
    let node = 0
    for (const ch of p) {
      let nx = nodes[node].next.get(ch)
      if (nx === undefined) {
        nx = nodes.length
        nodes.push({ next: new Map(), link: 0, out: [] })
        nodes[node].next.set(ch, nx)
      }
      node = nx
    }
    nodes[node].out.push(i)
  }
  const queue = []
  for (const child of nodes[0].next.values()) { nodes[child].link = 0; queue.push(child) }
  for (let qi = 0; qi < queue.length; qi++) {
    const v = queue[qi]
    for (const [ch, u] of nodes[v].next) {
      let f = nodes[v].link
      while (f && !nodes[f].next.has(ch)) f = nodes[f].link
      const cand = nodes[f].next.get(ch)
      nodes[u].link = cand !== undefined && cand !== u ? cand : 0
      const linkOut = nodes[nodes[u].link].out
      if (linkOut.length) nodes[u].out = nodes[u].out.concat(linkOut)
      queue.push(u)
    }
  }
  return {
    size: patterns.length,
    scan(text) {
      const hits = []
      let v = 0
      let pos = 0
      // 与建树一致按 Unicode 码点遍历（扩展区汉字/BMP 外字符也能命中）；start/end 为码点下标。
      for (const ch of String(text ?? '')) {
        while (v && !nodes[v].next.has(ch)) v = nodes[v].link
        const nx = nodes[v].next.get(ch)
        v = nx !== undefined ? nx : 0
        if (nodes[v].out.length) {
          for (const pi of nodes[v].out) {
            const pattern = patterns[pi]
            const plen = [...pattern].length
            hits.push({ pattern, index: pi, start: pos - plen + 1, end: pos + 1 })
          }
        }
        pos++
      }
      return hits
    },
  }
}
