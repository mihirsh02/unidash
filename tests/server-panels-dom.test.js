// Three of the server page's smaller panels against a real DOM: the
// Partitions window behind the Specifications panel (hover to look, click to
// keep), the Temperatures panel, and the Addresses panel with the edits it
// sends - and what a viewer and a signed-out reader are not offered.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let PartitionsPopover
let TemperaturePanel
let AddressesPanel
let AuthProvider
let session = null
let requests = []
let reply = () => ({ ok: true, status: 204, json: async () => null })
const cleanups = []

before(async () => {
  installDom()
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(String(url), 'http://localhost').pathname
    requests.push({ path, method: init.method || 'GET' })
    if (path === '/api/auth/session') {
      return session ? { ok: true, status: 200, json: async () => session } : { ok: false, status: 404, json: async () => ({}) }
    }
    return reply(path)
  }
  ;({ createElement: h } = await import('react'))
  ;({ default: PartitionsPopover } = await import('../src/components/PartitionsPopover.jsx'))
  ;({ default: TemperaturePanel } = await import('../src/components/TemperaturePanel.jsx'))
  ;({ default: AddressesPanel } = await import('../src/components/AddressesPanel.jsx'))
  ;({ AuthProvider } = await import('../src/hooks/useAuth.js'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  session = null
  requests = []
  reply = () => ({ ok: true, status: 204, json: async () => null })
  document.body.innerHTML = ''
})

const wait = (ms) => inAct(() => new Promise((r) => setTimeout(r, ms)))

/**
 * Until `check` holds, up to `ms`. For a change a timer makes: asserting it
 * at one fixed moment raced the render under a loaded full-suite run (the
 * timer had fired, the commit had not). A thing that must NOT change is still
 * checked after a plain wait - polling would only pass it sooner.
 */
async function until(check, ms = 2000) {
  const end = Date.now() + ms
  while (!check() && Date.now() < end) await wait(20)
  return check()
}

async function mount(element, { auth = false } = {}) {
  const view = await render(auth ? h(AuthProvider, null, element) : element)
  cleanups.push(view.unmount)
  if (auth) await wait(20)
  return view
}

const texts = (root, sel) => Array.from(root.querySelectorAll(sel)).map((el) => el.textContent.trim())
const button = (root, text) => Array.from(root.querySelectorAll('button')).find((b) => b.textContent.trim() === text)

// --- Partitions ----------------------------------------------------------------

const GB = 1024 ** 3
const PARTITIONS = [
  { name: 'C:', label: 'Windows', fs: 'NTFS', disk: 'Disk 0', media: 'SSD', size: 500 * GB, used: 450 * GB, percent: 90, system: true },
  { name: 'D:', label: 'Data', fs: 'NTFS', disk: 'Disk 1', size: 1000 * GB, used: 970 * GB, percent: 97 },
  { name: 'E:', size: null, used: null, percent: null },
  { name: 'pagefile', label: 'swap', size: 16 * GB, used: 1 * GB, percent: 6, swap: true },
]

/** A pointer arriving at or leaving an element, the way React hears it. */
async function pointer(el, kind, pointerType = 'mouse') {
  const type = kind === 'enter' ? 'pointerover' : 'pointerout'
  await inAct(() => {
    el.dispatchEvent(new window.PointerEvent(type, { bubbles: true, pointerType, relatedTarget: kind === 'enter' ? document.body : document.body }))
  })
}

test('the Partitions button counts the disks and draws nothing without any', async () => {
  const none = await mount(h(PartitionsPopover, { rows: [] }))
  assert.equal(none.container.innerHTML, '')
  const { container } = await mount(h(PartitionsPopover, { rows: PARTITIONS }))
  const btn = container.querySelector('.partitions-btn')
  assert.equal(btn.querySelector('.partitions-count').textContent, '3', 'swap is memory, not a disk')
  assert.equal(btn.getAttribute('aria-expanded'), 'false')
  assert.ok(!container.querySelector('.partitions-pop'))
})

test('a click keeps the window open with every partition, how full it is and what it is on', async () => {
  const { container } = await mount(h(PartitionsPopover, { rows: PARTITIONS }))
  const btn = container.querySelector('.partitions-btn')
  await click(btn)
  const pop = container.querySelector('.partitions-pop')
  assert.ok(pop)
  assert.equal(btn.getAttribute('aria-expanded'), 'true')
  assert.equal(btn.getAttribute('aria-controls'), pop.id)
  assert.equal(pop.querySelector('.partitions-pop-head span').textContent, '3 partitions + swap')
  assert.equal(pop.querySelector('.partitions-pop-total').textContent, '1.46 TB in all')

  const rows = Array.from(pop.querySelectorAll('.partition'))
  assert.deepEqual(texts(pop, '.partition-name'), ['C:', 'D:', 'E:', 'pagefile'])
  assert.ok(rows[0].classList.contains('partition--system'))
  assert.equal(rows[0].querySelector('.partition-detail').textContent, 'Windows · NTFS · SSD · Disk 0')
  assert.equal(rows[0].querySelector('.partition-size').textContent, '450.0 GB / 500.0 GB')
  // 90% is past the fixed disk warning, 97% past critical.
  assert.ok(rows[0].querySelector('.partition-pct.text-warn'))
  assert.ok(rows[1].querySelector('.partition-pct.text-crit'))
  assert.equal(rows[1].querySelector('.partition-bar-fill').style.width, '97%')
  // What is not known is shown as not known.
  assert.equal(rows[2].querySelector('.partition-size').textContent, '—')
  assert.ok(!rows[2].querySelector('.partition-meter'))
  assert.ok(!rows[2].querySelector('.partition-detail'))
  assert.equal(rows[3].querySelector('.partition-tag').textContent, 'memory')

  // A pinned window stays when the pointer leaves, and a second click shuts it.
  await pointer(container.querySelector('.partitions'), 'leave')
  await wait(300)
  assert.ok(container.querySelector('.partitions-pop'))
  await click(btn)
  assert.ok(!container.querySelector('.partitions-pop'))
})

test("the machine's own thresholds colour the partitions when it has them", async () => {
  const { container } = await mount(h(PartitionsPopover, { rows: PARTITIONS.slice(0, 1), thresholds: { warn: 95, crit: 99 } }))
  await click(container.querySelector('.partitions-btn'))
  assert.ok(container.querySelector('.partition-pct.text-ok'))
  assert.equal(container.querySelector('.partitions-pop-head span').textContent, '1 partition')
})

test('a resting mouse opens it for a look and moving away closes it; a touch does neither', async () => {
  const { container } = await mount(h(PartitionsPopover, { rows: PARTITIONS }))
  const root = container.querySelector('.partitions')

  await pointer(root, 'enter', 'touch')
  await wait(200)
  assert.ok(!container.querySelector('.partitions-pop'), 'a touch "hover" is left for the click')

  // Passing across on the way somewhere else does not flash it open.
  await pointer(root, 'enter')
  await pointer(root, 'leave')
  await wait(200)
  assert.ok(!container.querySelector('.partitions-pop'))

  await pointer(root, 'enter')
  assert.ok(await until(() => container.querySelector('.partitions-pop')), 'a resting pointer opens it')
  // Coming back before the close delay keeps it.
  await pointer(root, 'leave')
  await pointer(root, 'enter')
  await wait(350)
  assert.ok(container.querySelector('.partitions-pop'))
  await pointer(root, 'leave', 'touch')
  await wait(350)
  assert.ok(container.querySelector('.partitions-pop'), 'a touch leaving is not the pointer moving away')
  await pointer(root, 'leave')
  assert.ok(await until(() => !container.querySelector('.partitions-pop')), 'moving away closes it')
})

test('Escape closes the window and gives focus back to the button', async () => {
  const { container } = await mount(h(PartitionsPopover, { rows: PARTITIONS }))
  const btn = container.querySelector('.partitions-btn')
  await click(btn)
  await inAct(() => document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  assert.ok(!container.querySelector('.partitions-pop'))
  assert.ok(document.activeElement === btn, 'focus is back on the button')
})

// --- Temperatures ----------------------------------------------------------------

const reading = (rows, over = {}) => ({
  data: rows.map(([metric, value]) => ({ metric, value })),
  loading: false,
  error: null,
  ...over,
})

test('temperatures are grouped by part, hottest first, and the hottest reading is in the heading', async () => {
  const { container } = await mount(
    h(TemperaturePanel, {
      reading: reading([
        [{ kind: 'cpu', sensor: 'Core 0' }, 71],
        [{ kind: 'cpu', sensor: 'Core 1' }, 84],
        [{ kind: 'cpu', sensor: 'Core 2' }, 84],
        [{ kind: 'ssd', device: 'nvme0' }, 72],
        [{ kind: 'memory', name: '\\_TZ.THM0' }, 40],
        [{ kind: 'hdd' }, 30],
        // No kind: not a part this panel can place.
        [{ sensor: 'mystery' }, 99],
      ]),
    })
  )
  const hottest = container.querySelector('.temp-hottest')
  assert.equal(hottest.textContent, '84°C · CPU')
  assert.ok(hottest.classList.contains('text-warn'))
  assert.equal(hottest.title, 'Hottest reading: CPU · Core 1')

  // In the order people ask about them, only the parts that report.
  assert.deepEqual(texts(container, '.temp-kind'), ['CPU', 'Memory', 'SSD', 'HDD'])
  const cpu = container.querySelector('.temp-group')
  assert.deepEqual(texts(cpu, '.temp-sensor-name'), ['Core 1', 'Core 2', 'Core 0'], 'hottest first, ties by name')
  // An ACPI path is made readable; a sensor with no name is named for its part.
  assert.deepEqual(texts(container, '.temp-sensor-name').slice(3), ['ACPI zone THM0', 'nvme0', 'hdd'])
  // 72°C is critical for an SSD though mild for a CPU.
  const ssd = Array.from(container.querySelectorAll('.temp-group'))[2]
  assert.ok(ssd.querySelector('.temp-max.text-crit'))
  assert.ok(ssd.querySelector('.temp-bar-fill.fill-crit'))
  assert.doesNotMatch(container.textContent, /mystery/)
})

test('temperatures: loading, failing, and a host with no sensors', async () => {
  let view = await mount(h(TemperaturePanel, { reading: reading([], { loading: true }) }))
  assert.ok(view.container.querySelector('.panel-loading'))
  assert.ok(!view.container.querySelector('.panel-empty'), 'no verdict while the first answer is on its way')

  view = await mount(h(TemperaturePanel, { reading: reading([], { error: 'HTTP 502' }) }))
  assert.equal(view.container.querySelector('.panel-error').textContent, 'HTTP 502')

  view = await mount(h(TemperaturePanel, { reading: reading([]) }))
  assert.match(view.container.querySelector('.panel-empty').textContent, /needs unidash-agent/)
  assert.ok(!view.container.querySelector('.temp-hottest'))

  // The agent said why: that is shown instead.
  const health = [{ metric: { library: 'native', sources: 'none', note: 'ipmi: no BMC driver' }, value: 1 }]
  view = await mount(h(TemperaturePanel, { reading: reading([]), health }))
  assert.match(view.container.querySelector('.panel-empty').textContent, /Sources that answered: none\. Ipmi: no BMC driver\./)
})

// --- Addresses -----------------------------------------------------------------

const LAPTOP = {
  id: 'lap',
  name: 'laptop',
  os: 'windows',
  port: 9182,
  addresses: ['10.0.0.7', '192.168.1.7'],
  instance: '192.168.1.7:9182',
  targets: [
    { address: '10.0.0.7', instance: '10.0.0.7:9182', health: 'down', lastError: 'no route to host' },
    { address: '192.168.1.7', instance: '192.168.1.7:9182', health: 'up' },
  ],
}

const WRITER = { authenticated: true, user: 'ann', role: 'admin', is_admin: true, can_write: true, auth_required: true }
const VIEWER = { authenticated: true, user: 'vera', role: 'viewer', is_admin: false, can_write: false, auth_required: true }

test('addresses: which one is primary, which one answers, and why the other does not', async () => {
  const { container } = await mount(h(AddressesPanel, { server: LAPTOP, onAddressesChange() {}, onMerge() {} }))
  assert.equal(container.querySelector('.panel-sub').textContent, '2 addresses · one machine')
  const rows = Array.from(container.querySelectorAll('.address-row'))
  assert.deepEqual(texts(container, '.address-text code'), ['10.0.0.7:9182', '192.168.1.7:9182'])
  assert.equal(rows[0].querySelector('.address-tag--primary').textContent, 'primary')
  assert.equal(rows[0].querySelector('.address-health').textContent, 'no answer')
  assert.equal(rows[0].querySelector('.address-health').title, 'no route to host')
  assert.equal(rows[1].querySelector('.address-tag--live').textContent, 'in use')
  assert.equal(rows[1].querySelector('.address-health').textContent, 'answering')
  // At the limit, the box gives way to a note.
  assert.match(container.querySelector('.address-limit').textContent, /at most 2 addresses/)
  assert.ok(!container.querySelector('.address-add'))
})

test('addresses: making one primary and dropping one send the list as it should become', async () => {
  const sent = []
  const onAddressesChange = async (server, list) => {
    sent.push(list)
  }
  const { container } = await mount(h(AddressesPanel, { server: LAPTOP, onAddressesChange, onMerge() {} }))
  await click(button(container, 'make primary'))
  await click(container.querySelector('[aria-label="Stop scraping 10.0.0.7"]'))
  assert.deepEqual(sent, [['192.168.1.7', '10.0.0.7'], ['192.168.1.7']])
})

test('addresses: adding one, and the error when the API refuses it', async () => {
  const one = { ...LAPTOP, addresses: null, address: 'desk-01', targets: [], instance: null, port: 9100 }
  const sent = []
  let refuse = null
  const onAddressesChange = async (server, list) => {
    if (refuse) throw new Error(refuse)
    sent.push(list)
  }
  const { container } = await mount(h(AddressesPanel, { server: one, onAddressesChange, onMerge() {} }))
  assert.equal(container.querySelector('.panel-sub').textContent, 'one address')
  // No live target: the address and port are composed here, for an admin.
  assert.equal(container.querySelector('.address-text code').textContent, 'desk-01:9100')
  assert.equal(container.querySelector('.address-health').textContent, 'not scraped yet')
  assert.ok(container.querySelector('.address-remove').disabled, 'a server needs at least one address')

  const input = container.querySelector('input[name="address"]')
  const add = container.querySelector('.address-add button')
  assert.ok(add.disabled, 'nothing to add yet')
  assert.match(add.title, /on port 9100/)
  const type = (value) =>
    inAct(() => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(input, value)
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
  const submit = () => inAct(() => container.querySelector('.address-add').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })))

  await type('  10.8.0.4 ')
  await submit()
  assert.deepEqual(sent, [['desk-01', '10.8.0.4']])
  assert.equal(input.value, '', 'the box is cleared once it is saved')

  refuse = 'address: already used by another server'
  await type('10.8.0.5')
  await submit()
  assert.equal(container.querySelector('.address-error').textContent, 'address: already used by another server')
  assert.equal(input.value, '10.8.0.5', 'a refused address stays in the box to be corrected')
})

test('addresses: a second entry for the same machine can be merged in', async () => {
  const merged = []
  const fleet = [
    LAPTOP,
    { id: 'dup', name: 'laptop (home)', os: 'windows', port: 9182, instance: '192.168.1.7:9182' },
    // Different port or OS: the API would refuse, so they are not offered.
    { id: 'x', name: 'other', os: 'windows', port: 9100 },
    { id: 'y', name: 'penguin', os: 'linux', port: 9182 },
  ]
  const { container } = await mount(h(AddressesPanel, { server: LAPTOP, fleet, onAddressesChange() {}, onMerge: async (s, src) => merged.push([s.id, src.id]) }))
  const select = container.querySelector('select[name="merge-server"]')
  assert.deepEqual(Array.from(select.options).map((o) => o.value), ['', 'dup'])
  const mergeBtn = button(container, 'Merge')
  assert.ok(mergeBtn.disabled)
  await inAct(() => {
    select.value = 'dup'
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  await click(mergeBtn)
  assert.deepEqual(merged, [['lap', 'dup']])
  assert.equal(select.value, '')
})

test('addresses: an address the machine has stopped announcing is kept but not scraped', async () => {
  const seen = '2026-09-25T08:00:00Z'
  const server = { ...LAPTOP, dormant_addresses: ['10.0.0.7'], address_seen: { '10.0.0.7': seen } }
  const { container } = await mount(h(AddressesPanel, { server, onAddressesChange() {}, onMerge() {} }))
  const row = container.querySelector('.address-row')
  assert.ok(row.classList.contains('address-dormant'))
  assert.equal(row.querySelector('.address-health').textContent, 'not on this network')
  assert.match(row.querySelector('.address-health').title, /^Last announced .*; scraped again when the machine reports it$/)
})

test("addresses: an admin can reset the agent key, after saying so twice", async () => {
  session = WRITER
  const { container } = await mount(h(AddressesPanel, { server: LAPTOP, onAddressesChange() {}, onMerge() {} }), { auth: true })
  await click(button(container, 'Reset agent key'))
  assert.match(container.querySelector('.address-agent-key').textContent, /Let the next agent that announces as this machine have a new key\?/)
  await click(button(container, 'Cancel'))
  assert.ok(button(container, 'Reset agent key'))
  assert.ok(!requests.some((r) => r.path.includes('agent-key')), 'nothing sent until it is confirmed')

  await click(button(container, 'Reset agent key'))
  await click(button(container, 'Reset'))
  await wait(10)
  assert.deepEqual(
    requests.filter((r) => r.path.includes('agent-key')).map((r) => [r.method, r.path]),
    [['POST', '/api/servers/lap/agent-key/reset']]
  )
  assert.match(container.textContent, /Agent key reset — the next announcement is issued a new one\./)
})

test('addresses: a viewer sees where the machine is, with no ports and nothing to change', async () => {
  session = VIEWER
  const masked = { ...LAPTOP, targets: LAPTOP.targets.map((t) => ({ ...t, instance: t.address })), instance: '192.168.1.7' }
  const { container } = await mount(
    h(AddressesPanel, { server: masked, fleet: [masked, { id: 'dup', os: 'windows', port: 9182 }], onAddressesChange() {}, onMerge() {} }),
    { auth: true }
  )
  assert.deepEqual(texts(container, '.address-text code'), ['10.0.0.7', '192.168.1.7'])
  assert.ok(container.querySelector('.address-tag--live'), 'still marked as the one in use')
  // Nothing but the "i" that holds the panel's note.
  assert.equal(container.querySelectorAll('button:not(.info-tip)').length, 0)
  assert.ok(!container.querySelector('select, input, .address-limit'))
  assert.doesNotMatch(container.textContent, /agent key/i)
})
