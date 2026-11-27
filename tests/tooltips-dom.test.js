// The themed hover hint: a title is lifted into the cloud under the pointer
// and put back when it leaves.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { installDom } from './support/dom.js'

let watchTitles
before(async () => {
  installDom()
  ;({ watchTitles } = await import('../src/lib/tooltips.js'))
})

const fire = (el, type, init = {}) => el.dispatchEvent(new window.Event(type, { bubbles: true, ...init }))

test('a title shows in the cloud while hovered, and is put back on leaving', async () => {
  document.body.innerHTML = '<button title="Get /metrics: no route to host"><span>x</span></button>'
  watchTitles()
  const button = document.querySelector('button')
  fire(button.firstChild, 'pointerover')
  assert.equal(button.hasAttribute('title'), false, 'the browser draws no box of its own')
  await new Promise((r) => setTimeout(r, 400))
  const tip = document.querySelector('.ud-tip')
  assert.equal(tip.hidden, false)
  assert.equal(tip.textContent, 'Get /metrics: no route to host')
  fire(button, 'pointerout')
  assert.equal(button.getAttribute('title'), 'Get /metrics: no route to host')
  assert.equal(tip.hidden, true)
})

test('a title rewritten while hovered is lifted too, and is the one put back', async () => {
  document.body.innerHTML = '<button title="Pin the dock open">p</button>'
  const button = document.querySelector('button')
  button.dispatchEvent(new window.Event('pointerover', { bubbles: true }))
  button.setAttribute('title', 'Unpin')
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(button.hasAttribute('title'), false)
  button.dispatchEvent(new window.Event('pointerout', { bubbles: true }))
  assert.equal(button.getAttribute('title'), 'Unpin')
})

test('the cloud sits by the pointer and follows it', async () => {
  document.body.innerHTML = '<button title="hint">b</button>'
  Object.defineProperty(document.documentElement, 'clientWidth', { value: 1000, configurable: true })
  const button = document.querySelector('button')
  const at = (type, clientX, clientY) => {
    const e = new window.Event(type, { bubbles: true })
    Object.assign(e, { clientX, clientY })
    button.dispatchEvent(e)
  }
  at('pointerover', 100, 50)
  await new Promise((r) => setTimeout(r, 400))
  const tip = document.querySelector('.ud-tip')
  assert.equal(tip.style.transform, 'translate(112px, 70px)')
  at('pointermove', 200, 60)
  assert.equal(tip.style.transform, 'translate(212px, 80px)')
  button.dispatchEvent(new window.Event('pointerout', { bubbles: true }))
})
