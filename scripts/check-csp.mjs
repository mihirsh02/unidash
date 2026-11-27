/**
 * Does the built page still fit the site's Content-Security-Policy?
 *
 * nginx sends style-src 'self' plus the hashes in dist/csp-hashes.json, and
 * no 'unsafe-inline' (deploy/compose/nginx.conf, web-csp.sh). A browser then
 * applies an inline <style> only if its text hashes to one of them, and never
 * applies a style="" attribute written in the markup. Either mistake shows
 * as a page with no styles at all in production and a perfectly good one on
 * any server that sends no policy - so this checks the build, not a browser:
 *
 *   * every <style> in dist/index.html, hashed here independently of the
 *     build's own step (vite.config.js styleHashes), has its hash in the
 *     manifest, and the manifest lists nothing else;
 *   * no element in dist/index.html carries a style attribute.
 *
 * Styles set from script through the CSSOM (React's style={{...}}) are not
 * inline styles in CSP's sense and are allowed; `setAttribute('style', ...)`
 * and markup assigned to innerHTML are not, and are not in src/ either.
 *
 *   npm run csp          after `npm run build`; exits 1 on any problem
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/** `sha256-<base64>` of each <style> element's text, in document order. */
export function inlineStyleHashes(html) {
  return [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)].map(
    (m) => `sha256-${createHash('sha256').update(m[1], 'utf8').digest('base64')}`
  )
}

/** Every start tag that carries a style attribute, as written. */
export function styleAttributes(html) {
  // Comments, stylesheets and scripts first: index.html explains itself in
  // comments, and a comment that mentions style="" is not an element - nor
  // is a CSS attribute selector.
  const markup = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '<$1>')
  return [...markup.matchAll(/<[a-z][^\s>/]*\b[^>]*?\sstyle\s*=/gi)].map((m) => m[0])
}

/** The problems with `html` against `manifest`; empty when it fits. */
export function cspProblems(html, manifest) {
  const problems = []
  const listed = Array.isArray(manifest?.['style-src']) ? manifest['style-src'] : null
  if (!listed) return ['csp-hashes.json has no "style-src" list']
  const actual = inlineStyleHashes(html)
  for (const hash of actual) {
    if (!listed.includes(hash)) problems.push(`the <style> hashing to ${hash} is not in csp-hashes.json`)
  }
  for (const hash of listed) {
    if (!actual.includes(hash)) problems.push(`csp-hashes.json lists ${hash}, which no <style> in index.html has`)
  }
  for (const tag of styleAttributes(html)) {
    problems.push(`an inline style attribute, which the policy refuses: ${tag.slice(0, 80)}`)
  }
  return problems
}

function main() {
  const dist = join(ROOT, 'dist')
  let html
  let manifest
  try {
    html = readFileSync(join(dist, 'index.html'), 'utf8')
  } catch {
    console.error('no dist/index.html - has the build run?')
    process.exit(1)
  }
  try {
    manifest = JSON.parse(readFileSync(join(dist, 'csp-hashes.json'), 'utf8'))
  } catch (err) {
    console.error(`dist/csp-hashes.json is missing or unreadable (${err.message}) - the build writes it`)
    process.exit(1)
  }
  const problems = cspProblems(html, manifest)
  if (problems.length) {
    for (const p of problems) console.error(`csp: ${p}`)
    process.exit(1)
  }
  const n = manifest['style-src'].length
  console.log(`csp: index.html fits the policy (${n} inline stylesheet${n === 1 ? '' : 's'}, hashed; no style attributes)`)
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main()
