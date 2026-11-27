// Scrolling what just opened into view (lib/reveal.js): the arithmetic, and
// the watcher end to end in jsdom with the scroll calls recorded.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { regionOf, reveal, scrollDelta, watchExpansions, watchHoverGrowth } from '../src/lib/reveal.js'

test('the least scroll that shows the whole region', () => {
  // Band 100-800, margin 12. Already inside: no scroll.
  assert.equal(scrollDelta(200, 400, 100, 800), 0)
  // Hanging off the bottom by 100: up by 100 + margin.
  assert.equal(scrollDelta(600, 900, 100, 800), 112)
  // Above the band (under the top bar): down to its top.
  assert.equal(scrollDelta(50, 300, 100, 800), -62)
  // Taller than the band: its top is what is shown.
  assert.equal(scrollDelta(500, 1500, 100, 800), 388)
})

function page(html) {
  const dom = new JSDOM(`<!doctype html><body>${html}</body>`, { pretendToBeVisual: true })
  const win = dom.window
  const calls = []
  win.scrollBy = (opts) => calls.push(['window', opts.top])
  win.matchMedia = () => ({ matches: true }) // reduced motion
  return { win, doc: win.document, calls }
}

// Waits for a reveal that is due, rather than a fixed time: a full run under
// coverage can hold a frame back past any fixed wait (the run of 2026-10-23).
const until = async (check, ms = 2000) => {
  for (const end = Date.now() + ms; !check() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20))
}

const rect = (top, height) => () => ({ top, bottom: top + height, left: 0, right: 100, width: 100, height })

test('a region below the fold scrolls the page, clear of the sticky top bar', () => {
  const { win, doc, calls } = page('<header class="topbar"></header><div id="pop"></div>')
  Object.defineProperty(win, 'innerHeight', { value: 800 })
  doc.querySelector('.topbar').style.position = 'sticky'
  doc.querySelector('.topbar').getBoundingClientRect = rect(0, 116)
  doc.getElementById('pop').getBoundingClientRect = rect(700, 300)
  assert.equal(reveal(doc.getElementById('pop'), win), true)
  assert.deepEqual(calls, [['window', 212]])
})

test('scrolled up inside a box, a card stops below its sticky group heading, not under it', () => {
  // The Servers panel with grouping on: the box scrolls, and the group's
  // title sticks at its top over the cards scrolling past.
  const { win, doc } = page(
    '<div id="box" style="overflow-y: auto"><section><h2 id="title" style="position: sticky; top: 0"></h2>' +
      '<div class="server-grid"><div id="card"></div></div></section></div>'
  )
  Object.defineProperty(win, 'innerHeight', { value: 1000 })
  const box = doc.getElementById('box')
  Object.defineProperty(box, 'scrollHeight', { value: 2000 })
  Object.defineProperty(box, 'clientHeight', { value: 500 })
  box.getBoundingClientRect = rect(100, 500)
  const scrolled = []
  box.scrollBy = (opts) => scrolled.push(opts.top)
  doc.getElementById('title').getBoundingClientRect = rect(100, 30)
  // The card's top is at 120: inside the box, but under the 30px title.
  doc.getElementById('card').getBoundingClientRect = rect(120, 200)
  assert.equal(reveal(doc.getElementById('card'), win), true)
  // Up to the title's bottom (130) plus the margin: 120 - 142.
  assert.deepEqual(scrolled, [-22])
})

test('nothing inside a fixed container moves the page', () => {
  const { win, doc, calls } = page('<div id="dialog" style="position: fixed"><div id="pop"></div></div>')
  Object.defineProperty(win, 'innerHeight', { value: 800 })
  doc.getElementById('pop').getBoundingClientRect = rect(700, 300)
  assert.equal(reveal(doc.getElementById('pop'), win), false)
  assert.deepEqual(calls, [])
})

test('the region is what aria-controls names, else the control\'s parent', () => {
  const { doc } = page('<div id="wrap"><button id="a" aria-controls="menu"></button><ul id="menu"></ul><button id="b"></button></div>')
  assert.equal(regionOf(doc.getElementById('a'), doc).id, 'menu')
  assert.equal(regionOf(doc.getElementById('b'), doc).id, 'wrap')
})

test('a click that opens something reveals it; one that closes it does not', async () => {
  const { win, doc, calls } = page('<button id="b" aria-expanded="false" aria-controls="m"><span id="icon"></span></button><div id="m"></div>')
  Object.defineProperty(win, 'innerHeight', { value: 800 })
  doc.getElementById('m').getBoundingClientRect = rect(760, 200)
  const b = doc.getElementById('b')
  // The control's own handler, as React's would: toggle on click.
  b.addEventListener('click', () => b.setAttribute('aria-expanded', b.getAttribute('aria-expanded') === 'true' ? 'false' : 'true'))
  const stop = watchExpansions(win)
  const frames = () => new Promise((r) => setTimeout(r, 80))
  // A click on the icon inside the button counts as the button's.
  doc.getElementById('icon').click()
  await until(() => calls.length === 1)
  assert.equal(calls.length, 1)
  b.click() // closes
  await frames()
  assert.equal(calls.length, 1)
  // Something that changes aria-expanded without a click (an effect, a
  // timer) is not the listener's business.
  b.setAttribute('aria-expanded', 'true')
  await frames()
  assert.equal(calls.length, 1)
  stop()
  b.setAttribute('aria-expanded', 'false')
  b.click()
  await frames()
  assert.equal(calls.length, 1, 'stopped')
})

// A reveal from the test before is still settling; a hover in that window
// counts as part of its cascade and is let be.
const settled = () => new Promise((r) => setTimeout(r, 650))

test('a server card that grows on hover is revealed once it has grown', async () => {
  const { win, doc, calls } = page('<div class="fleet-scroll" data-ud-view="grid"><div class="server-card" id="c"><span id="ring"></span></div></div>')
  Object.defineProperty(win, 'innerHeight', { value: 800 })
  const card = doc.getElementById('c')
  let height = 200
  card.getBoundingClientRect = () => ({ top: 700, bottom: 700 + height, left: 0, right: 100, width: 100, height })
  card.matches = (sel) => sel === ':hover' || win.Element.prototype.matches.call(card, sel)
  await settled()
  const stop = watchHoverGrowth(win)
  const hover = (el) => el.dispatchEvent(new win.Event('pointerover', { bubbles: true }))
  hover(doc.getElementById('ring'))
  height = 380 // the CSS transition, finished
  await until(() => calls.length === 1)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], ['window', 700 + 380 - (800 - 12)])
  stop()
})

test('a card in full view is left alone; one rested on mid-scroll is revealed once the scroll stops', async () => {
  const { win, doc, calls } = page('<div class="fleet-scroll" data-ud-view="grid"><div class="server-card" id="c"></div><div class="server-card" id="d"></div></div>')
  Object.defineProperty(win, 'innerHeight', { value: 800 })
  const at = (el, top) => { el.getBoundingClientRect = () => ({ top, bottom: top + 200, left: 0, right: 100, width: 100, height: 200 }) }
  const c = doc.getElementById('c')
  const d = doc.getElementById('d')
  at(c, 100)
  at(d, 700)
  for (const el of [c, d]) el.matches = (sel) => sel === ':hover' || win.Element.prototype.matches.call(el, sel)
  await settled()
  const stop = watchHoverGrowth(win)
  c.dispatchEvent(new win.Event('pointerover', { bubbles: true }))
  await new Promise((r) => setTimeout(r, 420))
  assert.equal(calls.length, 0, 'already whole: nothing moves')
  // The wheel moved the page and the cut-off card slid under the pointer.
  doc.dispatchEvent(new win.Event('wheel'))
  d.dispatchEvent(new win.Event('pointerover', { bubbles: true }))
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(calls.length, 0, 'not while the page is still scrolling')
  // The pointer rests on it and the scroll has stopped: it is revealed. It
  // used to be dropped for good, since resting on it was not a new hover.
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(calls.length, 1)
  stop()
})

test('a card a reveal slid under the pointer waits for the pointer to move', async () => {
  const { win, doc, calls } = page('<div class="fleet-scroll" data-ud-view="grid"><div class="server-card" id="a"></div><div class="server-card" id="b"></div></div>')
  Object.defineProperty(win, 'innerHeight', { value: 800 })
  const at = (el, top) => { el.getBoundingClientRect = () => ({ top, bottom: top + 200, left: 0, right: 100, width: 100, height: 200 }) }
  const a = doc.getElementById('a')
  const b = doc.getElementById('b')
  at(a, 700)
  at(b, 700)
  for (const el of [a, b]) el.matches = (sel) => sel === ':hover' || win.Element.prototype.matches.call(el, sel)
  await settled()
  const stop = watchHoverGrowth(win)
  a.dispatchEvent(new win.Event('pointerover', { bubbles: true }))
  await new Promise((r) => setTimeout(r, 420))
  assert.equal(calls.length, 1, 'the card rested on is revealed')
  // The reveal scrolled, and another cut-off card is now under the still
  // pointer: not revealed, or reveals would chain down the list.
  const over = new win.Event('pointerover', { bubbles: true })
  Object.defineProperty(over, 'clientX', { value: 0 })
  Object.defineProperty(over, 'clientY', { value: 0 })
  b.dispatchEvent(over)
  await new Promise((r) => setTimeout(r, 820))
  assert.equal(calls.length, 1, 'no chain of reveals')
  // A hand's drift on it is not a choice...
  const drift = new win.Event('pointermove', { bubbles: true })
  Object.defineProperty(drift, 'movementX', { value: 2 })
  Object.defineProperty(drift, 'clientX', { value: 2 })
  Object.defineProperty(drift, 'clientY', { value: 1 })
  b.dispatchEvent(drift)
  await new Promise((r) => setTimeout(r, 420))
  assert.equal(calls.length, 1, 'a drift of a couple of pixels does not reveal it')
  // ...the reader moving the mouse on it is: now it is theirs.
  const move = new win.Event('pointermove', { bubbles: true })
  Object.defineProperty(move, 'movementX', { value: 3 })
  Object.defineProperty(move, 'clientX', { value: 20 })
  Object.defineProperty(move, 'clientY', { value: 0 })
  b.dispatchEvent(move)
  await new Promise((r) => setTimeout(r, 420))
  assert.equal(calls.length, 2)
  // A move with no movement - the kind a browser sends as the page scrolls
  // under the pointer - is not a choice.
  const still = new win.Event('pointermove', { bubbles: true })
  a.dispatchEvent(still)
  await new Promise((r) => setTimeout(r, 420))
  assert.equal(calls.length, 2)
  stop()
})

test('a hand that never rests still gets the card revealed', async () => {
  // The pointer drifts a pixel every 40 ms and never stops: the wait for the
  // card must not restart on each move, or it never ends.
  const { win, doc, calls } = page('<div class="fleet-scroll" data-ud-view="grid"><div class="server-card" id="h"></div></div>')
  Object.defineProperty(win, 'innerHeight', { value: 800 })
  const card = doc.getElementById('h')
  // Cut off until the reveal has scrolled it; whole after, as on a page.
  card.getBoundingClientRect = () => {
    const top = calls.length ? 400 : 700
    return { top, bottom: top + 200, left: 0, right: 100, width: 100, height: 200 }
  }
  card.matches = (sel) => sel === ':hover' || win.Element.prototype.matches.call(card, sel)
  await settled()
  const stop = watchHoverGrowth(win)
  card.dispatchEvent(new win.Event('pointerover', { bubbles: true }))
  for (let i = 0; i < 15; i += 1) {
    await new Promise((r) => setTimeout(r, 40))
    const move = new win.Event('pointermove', { bubbles: true })
    Object.defineProperty(move, 'movementX', { value: i % 2 ? 1 : -1 })
    Object.defineProperty(move, 'clientX', { value: 50 + (i % 2) })
    Object.defineProperty(move, 'clientY', { value: 750 })
    card.dispatchEvent(move)
  }
  assert.equal(calls.length, 1, 'revealed while the hand kept moving')
  stop()
})
