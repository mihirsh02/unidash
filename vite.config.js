import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import babel from '@rolldown/plugin-babel'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { defineConfig, loadEnv } from 'vite'

// The dashboard talks to two services, both through same-origin paths so the
// browser never makes a cross-origin request:
//
//   /prom/*          -> Prometheus       (no --web.enable-cors needed)
//   /alertmanager/*  -> Alertmanager      (what is actually firing)
//   /api/*           -> UniDash backend   (server inventory, auth)
//
// Point them elsewhere with VITE_PROM_URL / VITE_API_URL. When serving the
// built assets behind nginx, reproduce this same mapping.
function proxies(env) {
  return {
    '/prom': {
      target: env.VITE_PROM_URL || 'http://127.0.0.1:9090',
      changeOrigin: true,
      rewrite: (path) => path.replace(/^\/prom/, ''),
    },
    '/alertmanager': {
      target: env.VITE_ALERTMANAGER_URL || 'http://127.0.0.1:9093',
      changeOrigin: true,
      rewrite: (path) => path.replace(/^\/alertmanager/, ''),
    },
    '/api': {
      target: env.VITE_API_URL || 'http://127.0.0.1:8000',
      changeOrigin: true,
      // X-Forwarded-* headers, so the API knows the browser arrived over HTTPS
      // when the dev/preview server is serving TLS (see localTls) and marks
      // the session cookie Secure accordingly.
      xfwd: true,
      // No rewrite: the backend already namespaces its routes under /api.
    },
  }
}

// TLS for the dev and preview servers, when a certificate is present. Both
// servers are plain HTTP by default; a browser audit of a LAN address then
// marks every request insecure, and the session cookie can never be Secure.
// `deploy/make-local-cert.sh` writes certs/unidash.{key,crt} (gitignored; the
// key is a secret) covering localhost, the `unidash` hosts entry and this
// machine's addresses, and once that certificate is trusted by the OS the
// servers speak HTTPS on the same ports. Absent, nothing changes.
function localTls() {
  const dir = resolve(import.meta.dirname, 'certs')
  const key = join(dir, 'unidash.key')
  const cert = join(dir, 'unidash.crt')
  if (!existsSync(key) || !existsSync(cert)) return undefined
  return { key: readFileSync(key), cert: readFileSync(cert) }
}


// The built CSS is one render-blocking request in front of the first paint:
// the browser parses index.html, then has to fetch the stylesheet before it
// can draw anything, which Lighthouse measured at ~160ms of the critical path.
// The whole sheet is ~27KB (5KB gzipped) and this is a single-page app, so
// there is nothing to be gained by keeping it a separately cacheable file -
// folding it into the HTML removes the round trip entirely. The <link> is
// replaced by a <style>; the file itself is still emitted (see below).
//
// Vite also lists the entry's stylesheet as a preload dependency of the lazy
// chunks that share its CSS - every dialog the board opens, and the server
// page - and injects a <link> for it when one loads: on a phone, a second
// download and a second parse of a sheet the page already has. So once the
// files are written, the inlined sheet is taken out of each dynamic import's
// dependency list (`__vite__mapDeps([..])`). Not earlier: Vite fills those
// lists in after the plugins' generateBundle has run (see precompress), and
// modulePreload.resolveDependencies is not honoured by this build of Vite -
// tried, and every list still named the sheet. The table of file names
// itself is left alone, so no other index moves.
export function dropInlinedPreloads(code, inlined) {
  const table = code.match(/m\.f=(\[[^\]]*\])/)
  if (!table) return code
  let names
  try {
    names = JSON.parse(table[1])
  } catch {
    return code
  }
  const drop = new Set(names.flatMap((name, i) => (inlined.has(name.split('/').pop()) ? [String(i)] : [])))
  if (!drop.size) return code
  return code.replace(/__vite__mapDeps\(\[([\d,]*)\]/g, (_, list) =>
    `__vite__mapDeps([${list.split(',').filter((i) => i && !drop.has(i)).join(',')}]`
  )
}

// An inline <style> is exactly what a Content-Security-Policy without
// 'unsafe-inline' refuses, and the site sends one. So the same step hashes
// the <style> elements of the index.html on disk - the bytes nginx serves,
// after every other plugin is done with them - and writes the hashes to
// dist/csp-hashes.json as `sha256-<base64>`. The web image puts them in the
// policy's style-src when it starts (deploy/compose/web-csp.sh), and
// `npm run csp` (scripts/check-csp.mjs, which works the hashes out again on
// its own) checks the two still agree. The hash covers the element's text
// and nothing else: change one byte of the sheet and the browser refuses
// the whole of it, which is why it is computed here and never by hand.
export function styleHashes(html) {
  return [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)].map(
    (m) => `sha256-${createHash('sha256').update(m[1], 'utf8').digest('base64')}`
  )
}

function inlineCss() {
  const inlined = new Set()
  let outDir = 'dist'
  return {
    name: 'unidash:inline-css',
    apply: 'build',
    enforce: 'post',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    writeBundle(_options, bundle) {
      if (inlined.size) {
        for (const file of Object.keys(bundle)) {
          if (!file.endsWith('.js')) continue
          const path = join(outDir, file)
          const code = readFileSync(path, 'utf8')
          const next = dropInlinedPreloads(code, inlined)
          if (next !== code) writeFileSync(path, next)
        }
      }
      // Written on every build, even one that inlined nothing: an empty list
      // is a policy that allows no inline style, which is then true.
      const index = join(outDir, 'index.html')
      if (!existsSync(index)) return
      const manifest = { 'style-src': styleHashes(readFileSync(index, 'utf8')) }
      writeFileSync(join(outDir, 'csp-hashes.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    },
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        if (!ctx.bundle) return html
        // Match every stylesheet <link> and resolve its href back to the
        // emitted asset, rather than building a pattern per file name.
        return html.replace(/<link\b[^>]*>/g, (tag) => {
          if (!/rel="?stylesheet/.test(tag)) return tag
          const href = tag.match(/href="([^"]+)"/)?.[1]
          if (!href) return tag
          const name = href.replace(/^\//, '')
          const asset = ctx.bundle[name]
          if (!asset || asset.type !== 'asset') return tag
          // The file stays in the bundle. Vite also lists it as a dependency
          // of lazy chunks that share CSS with the entry and preloads it when
          // one loads (the incident export, for one); with the file deleted
          // that preload got nginx's HTML page back, the browser refused it,
          // and `vite:preloadError` fired - which main.jsx answers by
          // reloading the page. Kept, it is one cached 5 KB fetch on the rare
          // path that asks for it, and the first paint still needs no request.
          inlined.add(name.split('/').pop())
          return `<style>${asset.source}</style>`
        })
      },
    },
  }
}

// A .gz beside every text asset, written once at build time. nginx's
// gzip_static then serves the compressed file directly instead of compressing
// the same bytes on every request (deploy/compose/nginx.conf). Level 9: it runs once
// per deploy, so the extra CPU is free, and it is a few percent smaller than
// what a server would do on the fly. Skipped for anything under 1 KB, where
// the gzip header is most of the file.
//
// Runs in closeBundle and reads the files back from disk, NOT in
// generateBundle from the in-memory bundle. Vite substitutes the
// `__VITE_PRELOAD__` placeholder in dynamic imports late, after plugins'
// generateBundle has run; gzipping the chunk code at that point shipped the
// placeholder to every browser that accepted gzip (all of them), while the
// uncompressed .js on disk was correct - an error that curl never reproduced.
// What is on disk when the bundle closes is exactly what nginx serves
// uncompressed, so compressing that is the only version that cannot drift.
function precompress() {
  let outDir = 'dist'
  return {
    name: 'unidash:precompress',
    apply: 'build',
    enforce: 'post',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    closeBundle() {
      const walk = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name)
          if (entry.isDirectory()) walk(full)
          else if (/\.(js|css|svg|html|json|txt|map)$/.test(entry.name)) {
            const bytes = readFileSync(full)
            if (bytes.length < 1024) continue
            writeFileSync(`${full}.gz`, gzipSync(bytes, { level: 9 }))
          }
        }
      }
      walk(outDir)
    },
  }
}

// https://vite.dev/config/
export default defineConfig(({ mode, command }) => {
  const env = loadEnv(mode, import.meta.dirname, '')
  return {
    // The React Compiler runs in dev as well as in the production build, so
    // the page on the dev server is the same program that ships. It used to
    // be build-only, to save a Babel pass per save on a machine short of
    // memory, and "an optimisation, not a behaviour" was the argument. It is
    // a behaviour: an inline callback in a dependency array looped forever in
    // dev (6,579 requests in ten seconds) and not in production, because the
    // compiler memoised it there (see App.jsx). A bug that exists in only one
    // of the two builds is found in the wrong one.
    //
    // UNIDASH_DEV_COMPILER=0 turns it off for the dev server alone, for the
    // day that memory matters more than parity. The build always has it.
    plugins: [
      react(),
      ...(command === 'build' || env.UNIDASH_DEV_COMPILER !== '0'
        ? [babel({ presets: [reactCompilerPreset()] })]
        : []),
      inlineCss(),
      precompress(),
    ],
    server: {
      https: localTls(),
      proxy: proxies(env),
      // tools/ holds the downloaded Prometheus and Alertmanager servers. Their
      // .exe files and storage locks are held open for as long as those
      // servers run, and the dev server's watcher dies with EBUSY the moment
      // it tries to watch one - so keep the watcher out of tools/ entirely.
      watch: { ignored: ['**/tools/**'] },
    },
    preview: { https: localTls(), proxy: proxies(env) },
    build: {
      rollupOptions: {
        output: {
          // React and its runtime in a chunk of their own. They are half the
          // JavaScript on the page and never change between deploys of this
          // app, so with their own hash they stay in the browser's cache
          // while the app chunk, which changes every deploy, is re-fetched
          // alone. Smaller downloads on every deploy after the first, and no
          // change at all to what runs.
          manualChunks(id) {
            if (/node_modules\/(react|react-dom|scheduler)\//.test(id)) return 'vendor-react'
            // The icon set and the metric definitions are imported by the app
            // chunk and by every lazy page, so Rollup splits each into a chunk
            // of its own: two ~10 KB requests on the first-paint path. One
            // shared chunk instead of two; it is preloaded alongside the app
            // chunk, so it costs a request but not a round trip. The
            // definitions are metrics.js and the modules under metrics/ it
            // is assembled from, named here too so that nothing else
            // importing one of them directly can pull it out of the chunk.
            if (/\/src\/(components\/Icons\.jsx|metrics\.js|metrics\/[^/]+\.js)$/.test(id)) return 'shared'
            return undefined
          },
        },
      },
    },
  }
})
