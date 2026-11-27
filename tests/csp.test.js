// The post-build CSP check (scripts/check-csp.mjs) and the build's own
// hashing step (vite.config.js styleHashes): the two must agree on what a
// browser hashes, and the check must catch each way the page can stop
// fitting a policy without 'unsafe-inline'.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cspProblems, inlineStyleHashes, styleAttributes } from '../scripts/check-csp.mjs'

const sha = (text) => `sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}`
const CSS = ':root{--accent:#4ade80}body{margin:0}'
const PAGE = `<!doctype html><html><head><!-- style="not an element" --><style>${CSS}</style></head><body><div class="font-probe"></div><div id="root"></div></body></html>`

test('the hash is of the element text, exactly as served', () => {
  assert.deepEqual(inlineStyleHashes(PAGE), [sha(CSS)])
  // One byte different is another hash: why it is never written by hand.
  assert.notDeepEqual(inlineStyleHashes(PAGE.replace('margin:0', 'margin:0 ')), [sha(CSS)])
})

test('the build step and the check hash the same way', async () => {
  // vite.config.js imports Vite's plugins at the top; its hashing is a pure
  // function of the page, so the same page through both must agree.
  const { styleHashes } = await import('../vite.config.js')
  assert.deepEqual(styleHashes(PAGE), inlineStyleHashes(PAGE))
})

test('a page and its manifest that agree have no problems', () => {
  assert.deepEqual(cspProblems(PAGE, { 'style-src': [sha(CSS)] }), [])
})

test('a stylesheet that changed without its hash is caught, both ways round', () => {
  const problems = cspProblems(PAGE, { 'style-src': [sha('old css')] })
  assert.equal(problems.length, 2)
  assert.match(problems[0], /not in csp-hashes\.json/)
  assert.match(problems[1], /which no <style> in index\.html has/)
})

test('a style attribute is caught, but not a comment or a CSS selector that mentions one', () => {
  assert.deepEqual(styleAttributes(PAGE), [])
  assert.deepEqual(styleAttributes('<style>a[style="x"] > b { color: red }</style><p>x</p>'), [])
  const found = styleAttributes('<div class="a" style="color:red">x</div><span STYLE = "x"></span>')
  assert.equal(found.length, 2)
  const problems = cspProblems(PAGE.replace('<div id="root">', '<div id="root" style="display:none">'), { 'style-src': [sha(CSS)] })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /inline style attribute/)
})

test('a manifest without the list is a problem in itself', () => {
  assert.deepEqual(cspProblems(PAGE, {}), ['csp-hashes.json has no "style-src" list'])
})
