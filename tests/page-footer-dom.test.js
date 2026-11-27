// The page footer against a real DOM: the count and the credits. Edit layout
// is on the dock (sidebar-dom.test.js).
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render } from './support/dom.js'

let h
let PageFooter
let BoardLayoutProvider
const cleanups = []

before(async () => {
  installDom()
  ;({ createElement: h } = await import('react'))
  ;({ default: PageFooter } = await import('../src/components/PageFooter.jsx'))
  ;({ BoardLayoutProvider } = await import('../src/hooks/useBoardLayout.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  localStorage.clear()
  document.body.innerHTML = ''
})

async function mount(props) {
  const view = await render(h(BoardLayoutProvider, null, h(PageFooter, props)))
  cleanups.push(view.unmount)
  return view
}

const count = (root) => root.querySelector('.page-footer-count').textContent.trim()

test('the footer counts what is watched, with the archived beside it, and names the product', async () => {
  const { container } = await mount({ summary: { live: 8, archived: 3 }, view: 'fleet' })
  assert.equal(count(container), '8 servers monitored · 3 archived')
  assert.match(container.querySelector('.page-footer-credits').textContent, new RegExp(`UniDash VersionX·© ${new Date().getFullYear()} Mihir Sharma, Crimson Interactive`))
})

test('one server is "server", and the network side counts devices', async () => {
  const one = await mount({ summary: { live: 1, archived: 0 }, view: 'fleet' })
  assert.equal(count(one.container), '1 server monitored')
  const net = await mount({ summary: { live: 4, archived: 0 }, view: 'network', network: true })
  assert.equal(count(net.container), '4 devices monitored')
})

test('the footer no longer carries Edit layout', async () => {
  const { container } = await mount({ summary: { live: 1 }, view: 'fleet' })
  assert.equal(container.querySelector('.ud-edit-layout'), null)
})
