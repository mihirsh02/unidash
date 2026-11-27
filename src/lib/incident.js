import { dialectFor, rangeQueryFor, roleQueries } from '../metrics.js'
import { fetchAlerts, normalizeAlert } from './alertmanager.js'
import { formatDuration, utc } from './format.js'
import { normalizeRange, queryBatch, queryRange, normalizeInstant } from './prometheus.js'

/**
 * The incident report: what a server looked like on its way down.
 *
 * ---------------------------------------------------------------------------
 * Two halves, deliberately separate.
 * ---------------------------------------------------------------------------
 * `gatherIncident` collects facts and returns plain data. `diagnose` turns
 * those facts into observations. Neither touches jsPDF, so both are testable
 * in Node, and the PDF renderer is the only part that needs a browser.
 *
 * The workbook export answers "what is the state of this machine". This
 * answers a different question - "what happened to it" - and that is why it
 * centres on the run-up to the outage: a window of samples running up to
 * the last successful scrape, which is the only place the answer can be.
 *
 * WHAT IT WILL NOT DO is claim a root cause. Prometheus sees a machine from
 * the outside: it knows the exporter stopped answering and what the readings
 * were beforehand, and it cannot know whether someone pulled a cable, the
 * kernel panicked or the VM was migrated. So the report states observations
 * and labels them as such. A scrape error that says "connection refused" is
 * reported as "the host answered but nothing was listening on the port",
 * which is what was observed, not "the exporter crashed", which is a guess.
 */

/** How much history to pull in ahead of the outage. */
const WINDOW_MINUTES = 120

/** Roughly this many samples across the window, whatever its length. */
const TARGET_POINTS = 160

const METRICS = [
  { key: 'cpu', role: 'cpu', label: 'CPU in use', unit: '%', color: [37, 99, 235] },
  { key: 'memory', role: 'memory', label: 'Memory in use', unit: '%', color: [147, 51, 234] },
  { key: 'disk', role: 'disk', label: 'Fullest disk in use', unit: '%', color: [217, 119, 6] },
]

/** min / max / mean / last over a series, ignoring gaps. */
export function summarise(points) {
  if (!points || !points.length) return null
  let min = Infinity
  let max = -Infinity
  let total = 0
  for (const p of points) {
    if (p.v < min) min = p.v
    if (p.v > max) max = p.v
    total += p.v
  }
  return { min, max, mean: total / points.length, last: points[points.length - 1].v, count: points.length }
}

/**
 * What the scrape error itself says, in words.
 *
 * Each branch describes what was OBSERVED. The distinction that matters most
 * is the first two: a timeout means nothing answered at all, while a refused
 * connection means the machine answered and the exporter was not running on
 * it. Those point at completely different things to go and check.
 */
export function readScrapeError(message) {
  const m = String(message || '').toLowerCase()
  if (!m) return null
  if (/context deadline exceeded|timeout|timed out|i\/o timeout/.test(m))
    return {
      headline: 'The exporter did not answer within the scrape timeout.',
      meaning:
        'Nothing replied on the monitored address. That is what a powered-off machine, a dropped network path or a new firewall rule all look like from here.',
    }
  if (/connection refused/.test(m))
    return {
      headline: 'The host answered, but nothing was listening on the exporter port.',
      meaning:
        'The machine itself was reachable, so this is the exporter service being stopped or crashed rather than the host going away.',
    }
  if (/no such host|name resolution|dns/.test(m))
    return {
      headline: "The host's name did not resolve.",
      meaning: 'A DNS or hosts-file problem, not necessarily a problem with the machine.',
    }
  if (/no route to host|network is unreachable|unreachable/.test(m))
    return {
      headline: 'There was no network route to the host.',
      meaning: 'Routing or the interface, between Prometheus and the machine.',
    }
  if (/certificate|x509|tls/.test(m))
    return {
      headline: 'The TLS handshake with the exporter failed.',
      meaning: 'An expired or untrusted certificate on the exporter.',
    }
  if (/401|403|unauthorized|forbidden/.test(m))
    return {
      headline: 'The exporter refused the scrape as unauthorised.',
      meaning: 'Credentials on the exporter or in the scrape config changed.',
    }
  return {
    headline: 'The scrape failed.',
    meaning: 'The exporter reported an error rather than metrics.',
  }
}

/**
 * Observations, strongest first. Every one is a fact with its number attached,
 * never a conclusion: "memory reached 98.4%" is something that happened,
 * "the host ran out of memory" is a story about it.
 */
export function diagnose(facts) {
  const out = []
  const scrape = readScrapeError(facts.lastError)
  if (scrape) out.push({ kind: 'scrape', text: `${scrape.headline} ${scrape.meaning}` })

  const s = facts.stats || {}
  if (s.memory && s.memory.max >= 95)
    out.push({
      kind: 'memory',
      text: `Memory reached ${s.memory.max.toFixed(1)}% during the window before the outage, ending at ${s.memory.last.toFixed(1)}%.`,
    })
  if (s.disk && s.disk.max >= 95)
    out.push({
      kind: 'disk',
      text: `The fullest disk reached ${s.disk.max.toFixed(1)}%, which is full enough to stop a service writing.`,
    })
  if (s.cpu && s.cpu.mean >= 90)
    out.push({
      kind: 'cpu',
      text: `CPU averaged ${s.cpu.mean.toFixed(1)}% across the whole window, so the machine was saturated rather than briefly busy.`,
    })
  else if (s.cpu && s.cpu.max >= 98)
    out.push({ kind: 'cpu', text: `CPU peaked at ${s.cpu.max.toFixed(1)}% shortly before the outage.` })

  if (facts.rebooted)
    out.push({
      kind: 'reboot',
      text: `The host is up again with an uptime of ${formatDuration(facts.uptimeNow)}, which is shorter than the outage. It restarted rather than simply becoming reachable again.`,
    })
  if (facts.alerts?.length)
    out.push({
      kind: 'alerts',
      text: `${facts.alerts.length} alert${facts.alerts.length === 1 ? '' : 's'} ${facts.alerts.length === 1 ? 'was' : 'were'} associated with this machine around the outage.`,
    })
  if (!out.length)
    out.push({
      kind: 'none',
      text: 'Nothing in the readings before the outage stands out. The machine stopped answering without a visible warning in CPU, memory or disk.',
    })
  return out
}

/**
 * Everything the report is built from. Plain data - no rendering.
 *
 * `downAt` is the last successful scrape, not the first failed one: it is the
 * last moment the machine is known to have been alive, which is the honest
 * boundary. The first failed scrape is up to one scrape interval later, and is
 * reported separately rather than being treated as the start of the outage.
 */
async function gatherIncident(server, { signal, windowMinutes = WINDOW_MINUTES, now = Date.now() } = {}) {
  const dialect = dialectFor(server.os)
  const q = roleQueries(server)

  const nowSec = Math.floor(now / 1000)
  const downAt = server.lastSeen ?? null
  const isDown = server.status === 'down'
  // A recovered machine is reported against the outage it just came out of;
  // a machine that is down right now runs to this moment.
  const end = downAt ?? nowSec
  const start = end - windowMinutes * 60
  const step = Math.max(15, Math.round((end - start) / TARGET_POINTS))

  // --- the run-up ----------------------------------------------------------
  const series = {}
  await Promise.all(
    METRICS.map(async (m) => {
      // By server id and folded across addresses, not through the one
      // address the machine answers at now: the run-up to an outage is
      // exactly when a laptop is likely to have changed networks, and the
      // hours under its old address are the ones this report is for.
      const promql = rangeQueryFor(server, m.role)
      if (!promql) return
      try {
        const data = await queryRange(promql, { start, end, step }, signal)
        series[m.key] = normalizeRange(data)[0]?.points || []
      } catch {
        series[m.key] = []
      }
    })
  )
  const stats = {}
  for (const m of METRICS) stats[m.key] = summarise(series[m.key])

  // --- where it stands now -------------------------------------------------
  let uptimeNow = null
  if (!isDown && q('uptime')) {
    try {
      const { data } = await queryBatch({ uptime: q('uptime') }, nowSec, signal)
      uptimeNow = normalizeInstant(data.uptime)[0]?.value ?? null
    } catch {
      uptimeNow = null
    }
  }

  // --- alerts --------------------------------------------------------------
  let alerts = []
  let alertsError = null
  try {
    alerts = (await fetchAlerts(signal))
      .map(normalizeAlert)
      .filter((a) => a.labels?.server_id === server.id)
  } catch {
    alertsError = 'Alertmanager did not answer, so the alert list is missing rather than empty.'
  }

  const outageSeconds = downAt != null ? Math.max(0, (isDown ? nowSec : nowSec) - downAt) : null
  // Uptime shorter than the outage means the clock restarted: the machine
  // rebooted rather than merely becoming reachable again.
  const rebooted = !isDown && uptimeNow != null && outageSeconds != null && uptimeNow < outageSeconds

  const facts = {
    server,
    isDown,
    downAt,
    outageSeconds,
    uptimeNow,
    rebooted,
    lastError: server.lastError || null,
    window: { start, end, step, minutes: windowMinutes },
    series,
    stats,
    alerts,
    alertsError,
    generatedAt: now,
    exporter: dialect.exporter || '',
  }
  facts.signals = diagnose(facts)
  return facts
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
// Printed, not screen-lit: dark ink on white, with colour used only to carry
// status. The dashboard's own near-black-and-neon palette is built for a wall
// in a dark room and turns into a solid ink block on paper.

const INK = [17, 24, 39]
const MUTED = [107, 114, 128]
const RULE = [226, 232, 240]
const OK = [22, 163, 74]
const WARN = [217, 119, 6]
const CRIT = [220, 38, 38]

const PAGE = { w: 595.28, h: 841.89 }
const M = 48
const CONTENT = PAGE.w - M * 2

/** ASCII only: jsPDF's built-in fonts are WinAnsi and drop the rest silently. */
function ascii(s) {
  return String(s ?? '')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/·/g, '-')
    .replace(/…/g, '...')
    .replace(/[^\x20-\x7E°]/g, '')
}

class Doc {
  constructor(pdf) {
    this.pdf = pdf
    this.y = M
  }
  need(height) {
    if (this.y + height <= PAGE.h - M - 22) return
    this.pdf.addPage()
    this.y = M
  }
  text(s, { size = 10, color = INK, font = 'helvetica', style = 'normal', x = M, gap = 4, maxWidth = CONTENT } = {}) {
    this.pdf.setFont(font, style)
    this.pdf.setFontSize(size)
    this.pdf.setTextColor(...color)
    const lines = this.pdf.splitTextToSize(ascii(s), maxWidth)
    this.need(lines.length * size * 1.25)
    this.pdf.text(lines, x, this.y + size)
    this.y += lines.length * size * 1.25 + gap
    return this
  }
  heading(s) {
    this.need(30)
    this.y += 8
    this.text(s, { size: 9, style: 'bold', color: MUTED, gap: 3 })
    this.pdf.setDrawColor(...RULE)
    this.pdf.setLineWidth(0.8)
    this.pdf.line(M, this.y, M + CONTENT, this.y)
    this.y += 10
    return this
  }
  /** Two-column field/value rows. */
  fields(rows) {
    for (const [k, v] of rows) {
      if (v == null || v === '') continue
      this.need(16)
      this.pdf.setFont('helvetica', 'normal')
      this.pdf.setFontSize(9.5)
      this.pdf.setTextColor(...MUTED)
      this.pdf.text(ascii(k), M, this.y + 9)
      this.pdf.setTextColor(...INK)
      const lines = this.pdf.splitTextToSize(ascii(v), CONTENT - 150)
      this.pdf.text(lines, M + 150, this.y + 9)
      this.y += Math.max(1, lines.length) * 12 + 3
    }
    return this
  }
  /** A bordered table. `widths` are fractions of the content width. */
  table(header, rows, widths, { empty = 'None.' } = {}) {
    const cols = widths.map((w) => w * CONTENT)
    const x0 = (i) => M + cols.slice(0, i).reduce((a, b) => a + b, 0)
    this.need(30)
    this.pdf.setFont('helvetica', 'bold')
    this.pdf.setFontSize(8.5)
    this.pdf.setTextColor(...MUTED)
    header.forEach((h, i) => this.pdf.text(ascii(h), x0(i), this.y + 8))
    this.y += 13
    this.pdf.setDrawColor(...RULE)
    this.pdf.line(M, this.y, M + CONTENT, this.y)
    this.y += 4
    if (!rows.length) {
      this.text(empty, { size: 9.5, color: MUTED })
      return this
    }
    this.pdf.setFont('helvetica', 'normal')
    this.pdf.setFontSize(9)
    for (const row of rows) {
      const wrapped = row.map((c, i) => this.pdf.splitTextToSize(ascii(c), cols[i] - 8))
      const h = Math.max(...wrapped.map((w) => w.length)) * 11 + 5
      this.need(h)
      this.pdf.setFont('helvetica', 'normal')
      this.pdf.setFontSize(9)
      wrapped.forEach((lines, i) => {
        this.pdf.setTextColor(...(row.colors?.[i] || INK))
        this.pdf.text(lines, x0(i), this.y + 8)
      })
      this.y += h
      this.pdf.setDrawColor(245, 247, 250)
      this.pdf.line(M, this.y - 2, M + CONTENT, this.y - 2)
    }
    this.y += 4
    return this
  }
}

/** One line chart, drawn as vectors so it stays sharp at any zoom. */
function chart(doc, { title, points, unit, color, window: win }) {
  const H = 96
  doc.need(H + 34)
  const pdf = doc.pdf
  const top = doc.y
  pdf.setFont('helvetica', 'bold')
  pdf.setFontSize(9)
  pdf.setTextColor(...INK)
  pdf.text(ascii(title), M, top + 8)

  const plot = { x: M + 34, y: top + 16, w: CONTENT - 34, h: H }
  if (!points || points.length < 2) {
    pdf.setFont('helvetica', 'normal')
    pdf.setFontSize(9)
    pdf.setTextColor(...MUTED)
    pdf.text('No samples in this window.', plot.x, plot.y + 20)
    doc.y = top + 42
    return
  }

  // One scale for the whole chart, padded so the line never touches the frame.
  let lo = Math.min(...points.map((p) => p.v))
  let hi = Math.max(...points.map((p) => p.v))
  if (unit === '%') {
    lo = Math.min(lo, 0)
    hi = Math.max(hi, 100)
  } else if (hi === lo) {
    hi = lo + 1
  }
  const px = (t) => plot.x + ((t - win.start * 1000) / (win.end * 1000 - win.start * 1000)) * plot.w
  const py = (v) => plot.y + plot.h - ((v - lo) / (hi - lo)) * plot.h

  // Grid and the labels that name the values the chart actually reaches.
  pdf.setDrawColor(...RULE)
  pdf.setLineWidth(0.5)
  pdf.setFont('helvetica', 'normal')
  pdf.setFontSize(7.5)
  pdf.setTextColor(...MUTED)
  for (const frac of [0, 0.5, 1]) {
    const v = lo + (hi - lo) * (1 - frac)
    const y = plot.y + plot.h * frac
    pdf.line(plot.x, y, plot.x + plot.w, y)
    pdf.text(`${Math.round(v)}${unit}`, M, y + 2.5)
  }

  // Area under the line, then the line over it.
  pdf.setFillColor(color[0], color[1], color[2])
  pdf.saveGraphicsState()
  pdf.setGState(new pdf.GState({ opacity: 0.12 }))
  const area = points.map((p) => [px(p.t), py(p.v)])
  pdf.lines(
    [
      ...area.slice(1).map((pt, i) => [pt[0] - area[i][0], pt[1] - area[i][1]]),
      [0, plot.y + plot.h - area[area.length - 1][1]],
      [area[0][0] - area[area.length - 1][0], 0],
    ],
    area[0][0],
    area[0][1],
    [1, 1],
    'F'
  )
  pdf.restoreGraphicsState()

  pdf.setDrawColor(color[0], color[1], color[2])
  pdf.setLineWidth(1.1)
  for (let i = 1; i < points.length; i += 1) {
    pdf.line(px(points[i - 1].t), py(points[i - 1].v), px(points[i].t), py(points[i].v))
  }

  // The last reading before the outage is the point the reader is here for.
  const last = points[points.length - 1]
  pdf.setFillColor(color[0], color[1], color[2])
  pdf.circle(px(last.t), py(last.v), 2, 'F')

  pdf.setFontSize(7.5)
  pdf.setTextColor(...MUTED)
  pdf.text(ascii(utc(win.start * 1000)), plot.x, plot.y + plot.h + 10)
  const endLabel = ascii(utc(win.end * 1000))
  pdf.text(endLabel, plot.x + plot.w - pdf.getTextWidth(endLabel), plot.y + plot.h + 10)

  doc.y = plot.y + plot.h + 18
}

/**
 * Build the PDF. jsPDF is imported here and nowhere else, so the bundler gives
 * it a chunk of its own that is fetched the first time somebody exports a
 * report - never on the wall's first paint.
 */
export async function buildIncidentPdf(server, options = {}) {
  const facts = options.facts || (await gatherIncident(server, options))
  const { jsPDF } = await import('jspdf')
  const pdf = new jsPDF({ unit: 'pt', format: 'a4', compress: true })
  const doc = new Doc(pdf)

  const statusColor = facts.isDown ? CRIT : OK
  const statusWord = facts.isDown ? 'DOWN' : 'RECOVERED'

  // --- masthead ------------------------------------------------------------
  pdf.setFillColor(...INK)
  pdf.rect(0, 0, PAGE.w, 74, 'F')
  pdf.setFont('helvetica', 'bold')
  pdf.setFontSize(8)
  pdf.setTextColor(150, 160, 175)
  pdf.text('UNIDASH  /  INCIDENT REPORT', M, 28)
  pdf.setFontSize(19)
  pdf.setTextColor(255, 255, 255)
  pdf.text(ascii(server.name), M, 52)
  pdf.setFont('helvetica', 'normal')
  pdf.setFontSize(8.5)
  pdf.setTextColor(150, 160, 175)
  const gen = `Generated ${utc(facts.generatedAt)} UTC`
  pdf.text(gen, PAGE.w - M - pdf.getTextWidth(gen), 52)
  doc.y = 94

  // --- status banner -------------------------------------------------------
  pdf.setFillColor(statusColor[0], statusColor[1], statusColor[2])
  pdf.roundedRect(M, doc.y, CONTENT, 40, 4, 4, 'F')
  pdf.setFont('helvetica', 'bold')
  pdf.setFontSize(13)
  pdf.setTextColor(255, 255, 255)
  const headline = facts.isDown
    ? `${statusWord} for ${formatDuration(facts.outageSeconds ?? 0)}`
    : `${statusWord} after ${formatDuration(facts.outageSeconds ?? 0)}`
  pdf.text(ascii(headline), M + 14, doc.y + 18)
  pdf.setFont('helvetica', 'normal')
  pdf.setFontSize(8.5)
  pdf.text(
    ascii(
      facts.downAt != null
        ? `Last successful scrape ${utc(facts.downAt * 1000)} UTC`
        : 'This host has never been scraped successfully.'
    ),
    M + 14,
    doc.y + 31
  )
  doc.y += 54

  // --- what happened -------------------------------------------------------
  doc.heading('WHAT HAPPENED')
  doc.fields([
    ['Server', `${server.name}  (${server.id})`],
    ['Monitored address', (server.addresses || [server.address]).filter(Boolean).join(', ')],
    ['Operating system', `${server.os}${facts.exporter ? ` / ${facts.exporter}` : ''}`],
    ['Domain', server.domain || 'unassigned'],
    ['Last successful scrape', facts.downAt != null ? `${utc(facts.downAt * 1000)} UTC` : 'never'],
    ['Outage duration', facts.outageSeconds != null ? formatDuration(facts.outageSeconds) : 'unknown'],
    ['Current state', facts.isDown ? 'still down' : 'answering again'],
    ['Uptime since recovery', facts.uptimeNow != null ? formatDuration(facts.uptimeNow) : ''],
    ['Scrape error', facts.lastError || ''],
  ])

  // --- observations --------------------------------------------------------
  doc.heading('OBSERVATIONS')
  doc.text(
    'Prometheus sees this machine from the outside. The points below are what was measured; none of them is a root cause, and the report does not guess at one.',
    { size: 8.5, color: MUTED, gap: 8 }
  )
  for (const s of facts.signals) {
    doc.need(18)
    pdf.setFillColor(...(s.kind === 'none' ? MUTED : s.kind === 'scrape' ? CRIT : WARN))
    pdf.circle(M + 3, doc.y + 5, 2.2, 'F')
    doc.text(s.text, { size: 9.5, x: M + 14, maxWidth: CONTENT - 14, gap: 5 })
  }

  // --- readings ------------------------------------------------------------
  doc.heading(`READINGS IN THE ${facts.window.minutes} MINUTES BEFORE THE OUTAGE`)
  const rows = []
  for (const m of METRICS) {
    const s = facts.stats[m.key]
    if (!s) continue
    const row = [
      m.label,
      `${s.last.toFixed(1)}${m.unit}`,
      `${s.min.toFixed(1)}${m.unit}`,
      `${s.max.toFixed(1)}${m.unit}`,
      `${s.mean.toFixed(1)}${m.unit}`,
      String(s.count),
    ]
    row.colors = [INK, s.max >= 95 ? CRIT : s.max >= 85 ? WARN : INK, INK, INK, INK, MUTED]
    rows.push(row)
  }
  doc.table(
    ['Metric', 'Last', 'Min', 'Max', 'Mean', 'Samples'],
    rows,
    [0.34, 0.13, 0.13, 0.13, 0.13, 0.14],
    { empty: 'Prometheus holds no samples for this host in that window.' }
  )

  // --- charts --------------------------------------------------------------
  doc.heading('THE RUN-UP')
  for (const m of METRICS) {
    chart(doc, {
      title: m.label,
      points: facts.series[m.key],
      unit: m.unit,
      color: m.color,
      window: facts.window,
    })
  }

  // --- alerts --------------------------------------------------------------
  doc.heading('ALERTS FOR THIS MACHINE')
  doc.table(
    ['Alert', 'Severity', 'State', 'Since (UTC)'],
    facts.alerts.map((a) => {
      const row = [a.name, a.severity || '', a.state || '', utc(a.startsAt)]
      row.colors = [INK, a.severity === 'critical' ? CRIT : WARN, INK, MUTED]
      return row
    }),
    [0.4, 0.16, 0.16, 0.28],
    { empty: facts.alertsError || 'No alerts are held for this machine.' }
  )

  // --- page furniture ------------------------------------------------------
  const pages = pdf.getNumberOfPages()
  for (let i = 1; i <= pages; i += 1) {
    pdf.setPage(i)
    pdf.setFont('helvetica', 'normal')
    pdf.setFontSize(7.5)
    pdf.setTextColor(...MUTED)
    pdf.text(ascii(`UniDash incident report - ${server.name}`), M, PAGE.h - 24)
    const n = `${i} of ${pages}`
    pdf.text(n, PAGE.w - M - pdf.getTextWidth(n), PAGE.h - 24)
  }

  return pdf.output('blob')
}

export function incidentFileName(server) {
  const safe = String(server.name || server.id).replace(/[^A-Za-z0-9._-]+/g, '-')
  return `unidash-incident-${safe}-${new Date().toISOString().slice(0, 10)}.pdf`
}
