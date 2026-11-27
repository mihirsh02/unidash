// ---------------------------------------------------------------------------
// Reading back a PDF the dashboard built, as text a test can assert on.
// ---------------------------------------------------------------------------
// jsPDF runs under Node as it does in the browser, and the incident report
// asks it for compressed pages, so each content stream is inflated here and
// the strings its text operators draw are pulled out in order. Only what the
// report uses is understood: the built-in fonts write every string literally
// as `(...) Tj`, with `\(`, `\)` and `\\` escaped, one call per wrapped line.
// Not a PDF parser - a reader for this one writer's output.
// ---------------------------------------------------------------------------

import { Buffer } from 'node:buffer'
import { inflateSync } from 'node:zlib'

const STREAM = /\/Filter \/FlateDecode[^]*?stream\r?\n([^]*?)\r?\nendstream/dg
const STRING = /\((?:\\.|[^\\)])*\)/g

const unescape = (s) => s.slice(1, -1).replace(/\\([()\\])/g, '$1')

/**
 * The document's pages, each as the strings drawn on it in order.
 *
 * Every deflated stream is looked at, and the ones holding text operators are
 * the page contents - the font dictionaries and the like have none - so the
 * page order is the order they appear in the file, which is how jsPDF writes
 * them.
 */
export async function pdfPages(blob) {
  const bytes = Buffer.from(await blob.arrayBuffer())
  const raw = bytes.toString('latin1')
  const pages = []
  for (const match of raw.matchAll(STREAM)) {
    // latin1 is one byte per character, so string offsets are byte offsets.
    const [start, end] = match.indices[1]
    const body = inflateSync(bytes.subarray(start, end)).toString('latin1')
    if (!/\bTj\b/.test(body)) continue
    pages.push((body.match(STRING) || []).map(unescape))
  }
  return pages
}

/** All of the document's text, one space between strings. */
export async function pdfText(blob) {
  return (await pdfPages(blob)).flat().join(' ').replace(/\s+/g, ' ')
}
