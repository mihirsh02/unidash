// The colour schemes: which one goes on <html>, and that a stored choice this
// build does not know falls back to the default rather than leaving the page
// without one.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom } from './support/dom.js'

let scheme

before(async () => {
  installDom()
  scheme = await import('../src/lib/colourScheme.js')
})

afterEach(() => localStorage.clear())

test('a known scheme goes on <html>, and anything else puts the default there', () => {
  scheme.applyScheme('jade')
  assert.equal(document.documentElement.dataset.scheme, 'jade')
  scheme.applyScheme('neon')
  assert.equal(document.documentElement.dataset.scheme, scheme.DEFAULT_SCHEME)
})

test('the stored choice is read back, and an unknown one is ignored', () => {
  assert.equal(scheme.storedScheme(), 'graphite')
  localStorage.setItem('unidash.colourScheme', JSON.stringify('glacier'))
  assert.equal(scheme.storedScheme(), 'glacier')
  localStorage.setItem('unidash.colourScheme', JSON.stringify('light'))
  assert.equal(scheme.storedScheme(), 'graphite')
})

test('every scheme has a label and a swatch, and the default is one of them', () => {
  assert.ok(scheme.isScheme(scheme.DEFAULT_SCHEME))
  for (const s of scheme.SCHEMES) {
    assert.ok(s.label && /^#[0-9a-f]{6}$/.test(s.swatch), s.id)
  }
})
