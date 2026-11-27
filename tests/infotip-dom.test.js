// A section's note behind an "i" (components/InfoTip.jsx), against a real
// DOM: hover, keyboard focus and a tap each show the cloud, Escape and a
// press elsewhere close it, a screen reader is given the note whether or not
// the cloud is up, and the cloud is kept inside the window. Which panels
// carry one is pinned where those panels are tested.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let InfoTip
const cleanups = []

before(async () => {
  installDom()
  ;({ createElement: h } = await import('react'))
  ;({ default: InfoTip } = await import('../src/components/InfoTip.jsx'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  document.body.innerHTML = ''
})

const NOTE = 'Share of the time the server answered at any address, while it was active.'

async function mount() {
  const view = await render(
    h('section', { className: 'panel' }, h('div', { className: 'panel-title' }, 'Availability', h(InfoTip, { label: 'About availability' }, NOTE)))
  )
  cleanups.push(view.unmount)
  return view.container.querySelector('.info-tip')
}

const cloud = () => document.querySelector('.info-cloud')
const pointer = (el, type, pointerType) =>
  inAct(() => el.dispatchEvent(new window.PointerEvent(type, { bubbles: true, pointerType })))
const wait = (ms) => inAct(() => new Promise((r) => setTimeout(r, ms)))

test('the button is named, and describes itself with the note, with the cloud up or not', async () => {
  const tip = await mount()
  assert.equal(tip.getAttribute('aria-label'), 'About availability')
  assert.equal(tip.getAttribute('type'), 'button')
  const note = document.getElementById(tip.getAttribute('aria-describedby'))
  assert.equal(note.textContent, NOTE)
  assert.ok(note.hidden, 'not read a second time in the flow of the panel')
  assert.equal(cloud(), null, 'no cloud until asked')
})

test('hover shows the cloud, and leaving takes it away', async () => {
  const tip = await mount()
  await pointer(tip, 'pointerover', 'mouse')
  assert.equal(cloud().textContent, NOTE)
  assert.equal(cloud().getAttribute('aria-hidden'), 'true', 'the description already says it')
  assert.equal(tip.getAttribute('data-open'), 'yes')
  assert.ok(!tip.closest('section').contains(cloud()), 'rendered into <body>, over every panel')
  await pointer(tip, 'pointerout', 'mouse')
  assert.ok(cloud(), 'a moment to cross into the cloud')
  await wait(200)
  assert.equal(cloud(), null)
})

test('the pointer may cross from the "i" into the cloud without losing it', async () => {
  const tip = await mount()
  await pointer(tip, 'pointerover', 'mouse')
  await pointer(tip, 'pointerout', 'mouse')
  await pointer(cloud(), 'pointerover', 'mouse')
  await wait(200)
  assert.ok(cloud())
})

test('keyboard focus shows it and moving on hides it', async () => {
  const tip = await mount()
  await inAct(() => tip.focus())
  assert.ok(cloud())
  await inAct(() => tip.blur())
  assert.equal(cloud(), null)
})

test('a tap toggles it: there is no hover on a phone', async () => {
  const tip = await mount()
  // A touch fires no hover of its own, and its focus is the press's.
  await pointer(tip, 'pointerover', 'touch')
  assert.equal(cloud(), null)
  await pointer(tip, 'pointerdown', 'touch')
  await inAct(() => tip.focus())
  assert.equal(cloud(), null, 'the focus that comes with a press does not open it by itself')
  await click(tip)
  assert.ok(cloud(), 'the tap does')
  await pointer(tip, 'pointerdown', 'touch')
  await click(tip)
  assert.equal(cloud(), null, 'and the next one closes it')
})

test('a click pins a hovered cloud open until the next click', async () => {
  const tip = await mount()
  await pointer(tip, 'pointerover', 'mouse')
  await click(tip)
  await pointer(tip, 'pointerout', 'mouse')
  await wait(200)
  assert.ok(cloud(), 'pinned')
  await click(tip)
  assert.equal(cloud(), null)
})

test('Escape and a press elsewhere close it; a press in the cloud does not', async () => {
  const tip = await mount()
  await click(tip)
  await inAct(() => document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  assert.equal(cloud(), null)

  await click(tip)
  await inAct(() => cloud().dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true })))
  assert.ok(cloud())
  await inAct(() => document.body.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true })))
  assert.equal(cloud(), null)
})

test('the cloud stays inside the window and below the top bar', async () => {
  const bar = document.body.appendChild(document.createElement('header'))
  bar.className = 'topbar'
  bar.getBoundingClientRect = () => ({ top: 0, bottom: 96, left: 0, right: 1440, width: 1440, height: 96 })
  Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, get: () => 1440 })
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 })
  const width = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'offsetWidth')
  const height = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'offsetHeight')
  Object.defineProperty(window.HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 300 })
  Object.defineProperty(window.HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 80 })
  try {
    const tip = await mount()
    // Near the right edge: pushed left, its point still on the "i".
    tip.getBoundingClientRect = () => ({ left: 1400, right: 1416, top: 300, bottom: 316, width: 16, height: 16 })
    await click(tip)
    assert.equal(cloud().style.left, '1132px', '1440 - 300 - 8')
    assert.equal(cloud().style.top, '326px', 'under the "i"')
    assert.equal(cloud().style.getPropertyValue('--arrow-x'), '271px')
    await click(tip)

    // Near the foot of the window: over the "i" instead.
    tip.getBoundingClientRect = () => ({ left: 400, right: 416, top: 860, bottom: 876, width: 16, height: 16 })
    await click(tip)
    assert.equal(cloud().style.top, '770px')
    assert.ok(cloud().classList.contains('is-above'))
    await click(tip)

    // Half under the top bar: never drawn up under it.
    tip.getBoundingClientRect = () => ({ left: 400, right: 416, top: 80, bottom: 96, width: 16, height: 16 })
    await click(tip)
    assert.equal(cloud().style.top, '106px')
  } finally {
    Object.defineProperty(window.HTMLElement.prototype, 'offsetWidth', width)
    Object.defineProperty(window.HTMLElement.prototype, 'offsetHeight', height)
  }
})
