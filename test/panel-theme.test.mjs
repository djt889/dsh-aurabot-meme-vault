import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const html = fs.readFileSync(new URL('../assets/panel.html', import.meta.url), 'utf8')
const themeScript = html.match(/<script>\s*(\/\/ 跟随 AuraBot[\s\S]*?)<\/script>/)[1]

function run(search) {
  const attrs = {}, props = {}, listeners = {}
  const parent = {}
  const window = { addEventListener: (t, fn) => { listeners[t] = fn }, parent, matchMedia: () => ({ matches: false }) }
  const document = { documentElement: {
    setAttribute: (k, v) => { attrs[k] = v },
    style: { setProperty: (k, v) => { props[k] = v }, removeProperty: (k) => { delete props[k] } },
  } }
  vm.runInNewContext(themeScript, { window, document, location: { search }, URLSearchParams, matchMedia: window.matchMedia })
  return { attrs, props, send: (data, source = parent) => listeners.message({ data, source }) }
}

test('面板主题：URL mode 先定深浅，控制台消息只写像颜色的值', () => {
  const p = run('?scheme=x&mode=dark&accent=y')
  assert.equal(p.attrs['data-mode'], 'dark')
  p.send({ type: 'aurabot:theme', mode: 'light', colors: { canvas: '#F5F5F5', accFill: 'rgb(1, 2, 3)', ink: 'red;}body{display:none', okBg: 'url(http://x)' } })
  assert.equal(p.attrs['data-mode'], 'light')
  assert.equal(p.props['--canvas'], '#F5F5F5')
  assert.equal(p.props['--acc-fill'], 'rgb(1, 2, 3)')
  assert.equal(p.props['--ink'], undefined, '非颜色值不写入')
  assert.equal(p.props['--ok-bg'], undefined)
  p.send({ type: 'aurabot:theme', mode: 'dark', colors: { canvas: '#000000' } }, {})
  assert.equal(p.props['--canvas'], '#F5F5F5', '不是父窗口发来的消息不理')
  p.send({ type: 'other', colors: { canvas: '#000000' } })
  assert.equal(p.props['--canvas'], '#F5F5F5')
  // CSS 里每个 token 都有默认值，深浅两套都在
  for (const k of ['--canvas', '--surface', '--acc-fill', '--acc-wash', '--err-bg', '--off-bg']) assert.equal(html.split(k + ':#').length - 1, 2, k)
})
