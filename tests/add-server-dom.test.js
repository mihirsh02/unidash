// The Add-server dialog's network option: it says what a device needs rather
// than which exporter to install, and names SNMP's port, not an exporter's.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct } from './support/dom.js'

let h
let AddServerDialog
let view = null

before(async () => {
  installDom()
  globalThis.fetch = async () => ({ ok: false, status: 404, statusText: '', json: async () => ({}) })
  ;({ createElement: h } = await import('react'))
  ;({ default: AddServerDialog } = await import('../src/components/AddServerDialog.jsx'))
})

afterEach(async () => {
  await view?.unmount()
  view = null
  document.body.innerHTML = ''
})

async function type(input, value) {
  await inAct(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}

async function choose(value) {
  const radio = document.querySelector(`input[name="os"][value="${value}"]`)
  await inAct(() => radio.click())
}

test('Add device says what the device needs and defaults the port to 161', async () => {
  view = await render(h(AddServerDialog, { onClose: () => {}, onAdded: () => {}, initialOs: 'network' }))
  // No server kinds to pick from: Add device opens on the kind of device,
  // and the rest of the form waits for it.
  assert.equal(document.querySelector('input[name="os"]'), null)
  assert.equal(document.querySelector('.add-server-needs'), null)
  assert.equal(document.querySelector('input[name="address"]'), null)
  await inAct(() => document.querySelector('input[name="device-type"][value="switch"]').click())
  const needs = document.querySelector('.add-server-needs').textContent
  assert.match(needs, /community \(v2c\) or v3 user/)
  assert.match(needs, /UDP 161 reachable from the UniDash host/)
  await type(document.querySelector('input[name="address"]'), '10.0.0.9')
  assert.match(document.querySelector('.modal-preview').textContent, /snmp-exporter will ask 10\.0\.0\.9 over SNMP/)
  // The default auth context is an admin's: the port field is there, and says SNMP.
  const port = document.querySelector('input[name="port"]')
  assert.equal(port.placeholder, '161')
  assert.match(port.closest('label').textContent, /SNMP port \(UDP\)/)

  await type(port, '1161')
  assert.match(document.querySelector('.modal-preview').textContent, /10\.0\.0\.9:1161 over SNMP/)
})

test('a network device is asked its type first: the nine, in order, each with what is read from it', async () => {
  const { DEVICE_TYPES } = await import('../src/lib/deviceTypes.js')
  view = await render(h(AddServerDialog, { onClose: () => {}, onAdded: () => {}, initialOs: 'network', domains: [{ id: 'd1', name: 'Apps' }] }))
  assert.equal(document.querySelector('#add-server-title').textContent, 'Add network device')
  const choices = Array.from(document.querySelectorAll('.type-choice'))
  assert.deepEqual(choices.map((c) => c.querySelector('.type-choice-label').textContent), DEVICE_TYPES.map((t) => t.label))
  assert.deepEqual(choices.map((c) => c.querySelector('.type-choice-hint').textContent), DEVICE_TYPES.map((t) => t.hint))
  assert.ok(choices.every((c) => c.querySelector('svg')), 'each with its mark')
  // Nothing else yet, and the keyboard starts on the first type.
  assert.ok(document.activeElement === document.querySelector('input[name="device-type"][value="switch"]'), 'focus on the first type')
  for (const name of ['server-name', 'address', 'domain', 'role', 'db-engine']) {
    assert.equal(document.querySelector(`[name="${name}"]`), null, name)
  }
  assert.ok(document.querySelector('.modal-actions button[type="submit"]').disabled)
  assert.equal(document.querySelector('.modal-actions button[type="submit"]').textContent, 'Add device')

  await inAct(() => document.querySelector('input[name="device-type"][value="ups"]').click())
  assert.ok(document.querySelector('.type-choice.selected').textContent.startsWith('UPS'))
  assert.ok(document.querySelector('input[name="server-name"]'), 'then the rest')
  assert.equal(document.querySelector('input[name="server-name"]').placeholder, 'ups-01')
  // A network device has no domain, no role and no database.
  for (const name of ['domain', 'role', 'db-engine']) assert.equal(document.querySelector(`[name="${name}"]`), null, name)
})

test('a type chosen in advance goes straight to the name', async () => {
  view = await render(h(AddServerDialog, { onClose: () => {}, onAdded: () => {}, initialOs: 'network', initialDeviceType: 'pdu' }))
  assert.ok(document.querySelector('input[name="device-type"][value="pdu"]').checked)
  assert.ok(document.activeElement === document.querySelector('input[name="server-name"]'))
})

test('Add server offers servers only, with a domain and no type', async () => {
  view = await render(h(AddServerDialog, { onClose: () => {}, onAdded: () => {}, domains: [{ id: 'd1', name: 'Apps' }] }))
  // Each side adds its own kind: Linux and Windows here, devices on the network side.
  assert.deepEqual(Array.from(document.querySelectorAll('input[name="os"]')).map((r) => r.value), ['linux', 'windows'])
  assert.equal(document.querySelector('.type-choices'), null)
  assert.ok(document.querySelector('select[name="domain"]'))
  await type(document.querySelector('input[name="address"]'), '10.0.0.9')
  assert.equal(document.querySelector('.add-server-needs'), null, 'nothing extra for a Linux server')
  assert.match(document.querySelector('.modal-preview').textContent, /10\.0\.0\.9:9100\/metrics/)
  await choose('windows')
  assert.ok(document.querySelector('select[name="domain"]'))
  assert.equal(document.querySelector('#add-server-title').textContent, 'Add server')
})

test('Add device asks no domain at all', async () => {
  view = await render(h(AddServerDialog, { onClose: () => {}, onAdded: () => {}, initialOs: 'network', domains: [{ id: 'd1', name: 'Apps' }] }))
  await inAct(() => document.querySelector('input[name="device-type"][value="router"]').click())
  assert.equal(document.querySelector('select[name="domain"]'), null, 'a network device has no domain')
  assert.equal(document.querySelector('#add-server-title').textContent, 'Add network device')
})
