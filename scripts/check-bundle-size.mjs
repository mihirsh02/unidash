/**
 * Bundle budget for the dashboard's INITIAL payload.
 *
 * "Initial" is the entry module plus everything index.html tells the browser to
 * preload - not the whole of dist/. That distinction is the point of the file:
 * the export path pulls in jsPDF and html2canvas, which together are larger
 * than the entire application, and they are loaded by `await import('jspdf')`
 * at the moment somebody asks for a PDF. Measuring dist/ as a whole would put
 * them in the same number as the dashboard and hide a regression in the part
 * that every visitor actually downloads.
 *
 * Sizes are gzipped, because that is what crosses the wire - nginx serves the
 * .gz beside each asset.
 *
 *   node scripts/check-bundle-size.mjs           check against the budget
 *   node scripts/check-bundle-size.mjs --report  print sizes and pass
 */

import { gzipSync } from 'node:zlib'
import { readFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DIST = join(ROOT, 'dist')

/** Gzipped kB, to one decimal. */
const kb = (bytes) => Math.round((bytes / 1024) * 10) / 10
const gz = (file) => gzipSync(readFileSync(file)).length

/**
 * Budgets in gzipped kB. Set from a measurement rather than a wish, with
 * headroom for ordinary growth: they exist to catch a dependency arriving in
 * the wrong chunk, not to make every feature an argument about bytes.
 */
const BUDGETS = {
  /** Entry plus every modulepreload: what a first visit downloads before it
   *  can draw anything. */
  // measured 98.1 since the dashboard became a chunk of its own, loaded once
  // the session answers (src/Dashboard.jsx); 129.9 before. 113.5 on React
  // 19.2.8, 121.9 on 19.3.0: the vendor-react chunk alone went from 55.2 to
  // 63.5 (View Transitions, Fragment refs and Trusted Types in react-dom),
  // with no change to the app's own chunks. 128.1 on 2026-10-29: the
  // platform tooltip names the guest OS and a lone domain group drops its
  // heading - a hundred bytes in the shared chunk.
  initial: 130,
  /** The largest single lazy chunk. Catches something being merged INTO the
   *  export chunk rather than the export chunk itself growing. */
  lazyChunk: 150, // measured 125.6 (jsPDF)
  /** Everything, as a backstop. */
  // measured 497.4 on 2026-09-26, after one sweep added network devices,
  // databases, silencing and maintenance, history, availability, the fleet
  // export, the audit viewer and the command palette - 440 before it. Nearly
  // all of it is lazy chunks a visit loads only when it opens that feature;
  // the initial payload grew 4 kB. 393.5 when the budget was first set.
  // 563.4 on 2026-10-29: the Activity panel and its sessions, the Services
  // list opening on hover, and the agent's wording across the panels.
  total: 570,
}

const html = readFileSync(join(DIST, 'index.html'), 'utf8')

// The entry, and the chunks the browser is told to fetch alongside it.
const preloaded = [...html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="\/([^"]+)"/g)].map(
  (m) => m[1]
)
const entry = [...html.matchAll(/<script[^>]+src="\/([^"]+)"/g)].map((m) => m[1])
const initialFiles = [...new Set([...entry, ...preloaded])].filter((f) => f.endsWith('.js'))

if (initialFiles.length === 0) {
  console.error('could not find the entry script in dist/index.html - has the build run?')
  process.exit(1)
}

const assets = join(DIST, 'assets')
const everyChunk = readdirSync(assets)
  .filter((f) => f.endsWith('.js'))
  .map((f) => ({ name: f, size: gz(join(assets, f)) }))

const initialSize = initialFiles.reduce((sum, f) => sum + gz(join(DIST, f)), 0)
// The inlined stylesheet rides inside index.html, so the document's own weight
// counts towards what a first visit pays for.
const documentSize = gzipSync(Buffer.from(html)).length
const lazy = everyChunk.filter((c) => !initialFiles.some((f) => f.endsWith(c.name)))
const largestLazy = lazy.reduce((worst, c) => (c.size > worst.size ? c : worst), {
  name: '(none)',
  size: 0,
})
const totalSize = everyChunk.reduce((sum, c) => sum + c.size, 0) + documentSize

const measured = {
  initial: kb(initialSize + documentSize),
  lazyChunk: kb(largestLazy.size),
  total: kb(totalSize),
}

console.log('  initial payload (gzipped), what a first visit downloads:')
console.log(`    index.html incl. inlined CSS  ${String(kb(documentSize)).padStart(7)} kB`)
for (const f of initialFiles) {
  console.log(`    ${f.padEnd(30)}${String(kb(gz(join(DIST, f)))).padStart(7)} kB`)
}
console.log(`    ${'='.repeat(30)}${String(measured.initial).padStart(7)} kB`)
console.log('\n  largest chunks loaded on demand:')
for (const c of lazy.sort((a, b) => b.size - a.size).slice(0, 5)) {
  console.log(`    ${c.name.padEnd(30)}${String(kb(c.size)).padStart(7)} kB`)
}

const failures = Object.entries(BUDGETS)
  .filter(([key, budget]) => measured[key] > budget)
  .map(([key, budget]) => `${key} is ${measured[key]} kB, over its ${budget} kB budget`)

console.log('\n  budgets (gzipped kB):')
for (const [key, budget] of Object.entries(BUDGETS)) {
  const over = measured[key] > budget
  console.log(
    `    ${key.padEnd(12)} ${String(measured[key]).padStart(7)} / ${String(budget).padEnd(5)} ${
      over ? 'OVER' : 'ok'
    }`
  )
}

if (failures.length && !process.argv.includes('--report')) {
  console.error('\n' + failures.map((f) => `  ${f}`).join('\n'))
  console.error(
    '\n  If the growth is deliberate, raise the budget in this file in the same\n' +
      '  change that causes it, so the number and its reason travel together.'
  )
  process.exit(1)
}
console.log('\n  within budget')
