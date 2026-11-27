// Every form field carries a name or an id. Without either, browsers cannot
// autofill it and DevTools lists it under Issues ("A form field element should
// have an id or name attribute").
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

function jsxFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name)
    if (e.isDirectory()) return jsxFiles(p)
    return e.name.endsWith('.jsx') ? [p] : []
  })
}

// The opening tag runs to the first '>' outside a JSX expression, so arrow
// functions inside attributes do not end it early.
function openingTag(src, start) {
  let depth = 0
  for (let i = start; i < src.length; i += 1) {
    const c = src[i]
    if (c === '{') depth += 1
    else if (c === '}') depth -= 1
    else if (c === '>' && depth === 0) return src.slice(start, i)
  }
  return src.slice(start)
}

test('every input, select and textarea has a name or an id', () => {
  const missing = []
  for (const file of jsxFiles('src')) {
    const src = readFileSync(file, 'utf8')
    for (const m of src.matchAll(/<(input|select|textarea)\b/g)) {
      const tag = openingTag(src, m.index)
      if (!/\s(name|id)=/.test(tag)) {
        const line = src.slice(0, m.index).split('\n').length
        missing.push(`${file}:${line}`)
      }
    }
  }
  assert.deepEqual(missing, [])
})
