// ---------------------------------------------------------------------------
// Loading the app's components under the plain Node test runner.
// ---------------------------------------------------------------------------
// Two things stand between `node --test` and a .jsx file, and both are things
// Vite does for the browser build:
//
//   * JSX itself. Transformed here with the same compiler Vite 8 uses
//     (rolldown's oxc transform - Vite's own bundler, listed in package.json
//     at the version Vite already pulls in, so the tests do not lean on
//     npm's hoisting to find it), with the
//     automatic runtime - which is what @vitejs/plugin-react configures - so a
//     component under test is compiled the way the dashboard's is.
//   * Extensionless imports. The components write `from '../lib/format'` and
//     let Vite find the `.js`; Node's ESM resolver does not guess. A relative
//     specifier that does not resolve as written is tried with `.js`, then
//     `.jsx`.
//
// The compiled code carries an inline source map, so coverage counts the
// .jsx source's own lines rather than the shorter compiled output's - without
// it every component's figure, and the frontend total, came out wrong.
//
// A stylesheet import (SignInPage.jsx has one) loads as an empty module: the
// tests look at the DOM a component renders, not at how it is painted.
//
// In-thread hooks (module.registerHooks), so a test file only has to import
// this before it imports a component - no --import flag, and `npm test`
// stays the one command it was.
// ---------------------------------------------------------------------------

import { registerHooks } from 'node:module'
import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { transformSync } from 'rolldown/utils'

const RELATIVE = /^\.\.?\//
const HAS_EXTENSION = /\.[a-z]+$/i

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (err) {
      if (!RELATIVE.test(specifier) || HAS_EXTENSION.test(specifier)) throw err
      for (const ext of ['.js', '.jsx']) {
        try {
          return nextResolve(specifier + ext, context)
        } catch {
          // Try the next one; the original error is the one worth reporting.
        }
      }
      throw err
    }
  },
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) {
      return { format: 'module', source: 'export default {}', shortCircuit: true }
    }
    if (!url.endsWith('.jsx')) return nextLoad(url, context)
    const file = fileURLToPath(url)
    const { code, map, errors } = transformSync(file, readFileSync(file, 'utf8'), {
      jsx: { runtime: 'automatic' },
      sourcemap: true,
    })
    if (errors?.length) throw new Error(`${file}: ${errors.map((e) => e.message).join('; ')}`)
    const inline = `
//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}`
    return { format: 'module', source: code + inline, shortCircuit: true }
  },
})
