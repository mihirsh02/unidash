// The keyboard contract every modal dialog keeps (hooks/useDialog.js, through
// Modal.jsx): Tab and Shift+Tab stay inside it and wrap at both ends, focus
// that lands behind the backdrop is pulled back in, Escape closes it unless
// it has nothing to go back to, and closing gives focus back to whatever
// opened it. A browser audit found the first and the last missing; axe-core
// cannot see either, because both are about what a keypress does.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct } from './support/dom.js'

let h
let Modal
const cleanups = []

before(async () => {
  installDom()
  // jsdom has no layout, so everything would measure zero and be skipped as
  // unreachable. Anything not marked hidden here is given a size.
  Object.defineProperty(window.HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get() {
      return this.dataset.collapsed ? 0 : 10
    },
  })
  ;({ createElement: h } = await import('react'))
  ;({ default: Modal } = await import('../src/components/Modal.jsx'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  document.body.innerHTML = ''
})

const key = (k, shiftKey = false) => {
  const event = new window.KeyboardEvent('keydown', { key: k, shiftKey, bubbles: true, cancelable: true })
  window.dispatchEvent(event)
  return event
}

/** A page with a button behind the dialog, and the dialog opened from it. */
async function open({ onClose = () => {} } = {}) {
  const opener = document.body.appendChild(document.createElement('button'))
  opener.textContent = 'Open'
  opener.focus()
  const view = await render(
    h(
      Modal,
      { title: 'Add server', titleId: 't', onClose },
      h('input', { name: 'name' }),
      h('button', { type: 'button', disabled: true }, 'Disabled'),
      h('button', { type: 'button', 'data-collapsed': '1' }, 'Collapsed'),
      h('button', { type: 'submit' }, 'Save')
    )
  )
  // The dialog is portaled to document.body (Modal.jsx), not into the
  // container it was rendered from.
  const dialog = document.querySelector('[role="dialog"]')
  return {
    view,
    opener,
    close: dialog.querySelector('[aria-label="Close"]'),
    name: dialog.querySelector('input'),
    save: Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === 'Save'),
  }
}

test('Tab and Shift+Tab walk the dialog and wrap, skipping what cannot be reached', async () => {
  const { view, close, name, save } = await open()
  cleanups.push(view.unmount)

  // Focus starts outside (on the opener): the first Tab goes to the start.
  let event = key('Tab')
  assert.ok(event.defaultPrevented, 'the browser is never left to choose')
  assert.ok(document.activeElement === close, 'the first reachable control')
  key('Tab')
  assert.ok(document.activeElement === name)
  key('Tab')
  assert.ok(document.activeElement === save, 'disabled and collapsed controls are passed over')
  key('Tab')
  assert.ok(document.activeElement === close, 'and round again from the end')
  key('Tab', true)
  assert.ok(document.activeElement === save, 'Shift+Tab from the start wraps to the end')
  key('Tab', true)
  assert.ok(document.activeElement === name)

  // Other keys are left alone.
  event = key('a')
  assert.ok(!event.defaultPrevented)
})

test('focus that arrives behind the backdrop is pulled back into the dialog', async () => {
  const { view, opener, close, save } = await open()
  cleanups.push(view.unmount)
  save.focus()
  // A click behind the backdrop, say.
  await inAct(() => opener.focus())
  assert.ok(document.activeElement === close)
})

test('Escape closes it, and closing gives focus back to what opened it', async () => {
  let closed = 0
  const { view, opener } = await open({ onClose: () => (closed += 1) })
  key('Escape')
  assert.equal(closed, 1)
  await view.unmount()
  assert.ok(document.activeElement === opener)
})

test('a dialog with nothing to go back to traps focus but ignores Escape', async () => {
  const opener = document.body.appendChild(document.createElement('button'))
  opener.focus()
  const view = await render(h(Modal, { title: 'First run', titleId: 's' }, h('input', { name: 'user' })))
  cleanups.push(view.unmount)
  assert.ok(!document.querySelector('[role="dialog"] [aria-label="Close"]'), 'no close button either')
  key('Escape')
  assert.ok(document.querySelector('[role="dialog"]'))
  key('Tab')
  assert.ok(document.activeElement === document.querySelector('[role="dialog"] input'))
})

test('an opener that is gone by the time the dialog closes is not focused', async () => {
  const { view, opener } = await open()
  opener.remove()
  await view.unmount()
  assert.ok(document.activeElement === document.body)
})

test('the dialog is portaled to the body, out of any box that would trap its fixed backdrop', async () => {
  // A transform, filter or container query on an ancestor turns the fixed
  // backdrop into one the size of that ancestor: the server page's
  // Maintenance dialog opened a screen's height below its button.
  const trap = document.body.appendChild(document.createElement('div'))
  trap.style.transform = 'translateZ(0)'
  const view = await render(h(Modal, { title: 'Maintenance', titleId: 'm', onClose: () => {} }, h('p', null, 'x')), trap.appendChild(document.createElement('div')))
  const backdrop = document.querySelector('.modal-backdrop')
  assert.equal(backdrop.parentElement, document.body)
  assert.equal(trap.querySelector('.modal-backdrop'), null)
  await view.unmount()
  assert.equal(document.querySelector('.modal-backdrop'), null, 'unmounting takes it away again')
  trap.remove()
})
