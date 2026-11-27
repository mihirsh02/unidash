import { API_PATH } from '../config.js'
import { withBackground } from './background.js'
import { isChunkLoadError } from './chunkReload.js'
import { JSON_HEADERS } from './http.js'

// ---------------------------------------------------------------------------
// Telling the server that the page broke in somebody's browser
// ---------------------------------------------------------------------------
// A panel that throws while it draws is caught by its PanelBoundary and the
// rest of the page carries on, which is right - and it used to mean the
// failure existed only in that browser's console. Nobody else could see it,
// so "the Updates panel says it ran into a problem" reached an operator days
// later, from a colleague, with no message attached.
//
// Each boundary, and main.jsx's listeners for an exception or a promise
// nothing caught, hand the error to reportClientError. It goes to
// POST /api/client-errors (app/api/client_errors.py), which logs it, counts
// it for UniDashClientErrors, and keeps the last fifty for the admin panel's
// Monitoring stack tab.
//
// Four rules, because the page reporting its own failure must never become a
// failure of its own:
//
//   * it never throws, and its request's failure is swallowed - a report
//     that could reject would be reported, and so on;
//   * the same message is sent once a minute at most: a panel that throws on
//     every refresh tick is one fault, not four a minute;
//   * a page load sends REPORTS_PER_LOAD at most, whatever the messages;
//   * offline, it says nothing - there is nobody to tell, and a browser that
//     has lost the network is not the page's fault.
//
// The fields are flattened and cut to the server's limits here, so the
// server can refuse anything else outright: one line for the message, the
// source and the page; a stack keeps its newlines and nothing else.
// ---------------------------------------------------------------------------

export const REPORT_PATH = `${API_PATH}/client-errors`

/** The server's limits, in characters (code points, as Python counts). */
const LIMITS = { message: 500, stack: 4000, source: 200, page: 200, version: 64 }

export const DEDUPE_MS = 60_000
export const REPORTS_PER_LOAD = 20

// Unicode's Cc category, which is what the server's text.clean_text refuses.
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g
// eslint-disable-next-line no-control-regex
const CONTROLS_BUT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g

/** Cut to `n` code points without splitting a surrogate pair. */
const cut = (text, n) => {
  const chars = Array.from(text)
  return chars.length > n ? chars.slice(0, n).join('') : text
}

/** One line: every run of control characters and whitespace is one space. */
export const oneLine = (value, n) => cut(String(value ?? '').replace(CONTROLS, ' ').replace(/\s+/g, ' ').trim(), n)

/** Many lines: CR LF and CR become LF, every other control character a space. */
export const manyLines = (value, n) =>
  cut(String(value ?? '').replace(/\r\n?/g, '\n').replace(CONTROLS_BUT_NEWLINE, ' ').trim(), n)

/**
 * Which build is running: the content hash in the name of the chunk this
 * module was bundled into - the entry, `index-<hash>.js`, which every deploy
 * renames. Nothing has to be stamped into the build for it, and it is the
 * same name the deploy wrote into index.html. 'dev' outside a build.
 */
export function buildId(url = import.meta.url) {
  const file = String(url).split(/[?#]/)[0].split('/').pop() || ''
  return file.match(/-([A-Za-z0-9_-]{6,})\.js$/)?.[1] || 'dev'
}

function send(body) {
  // keepalive, so a report made as the page unloads - an error thrown by a
  // navigation - still leaves. Marked background: a report is not somebody
  // using the page, and must not keep a session alive by itself.
  return fetch(REPORT_PATH, {
    method: 'POST',
    keepalive: true,
    credentials: 'same-origin',
    headers: withBackground(JSON_HEADERS),
    body: JSON.stringify(body),
  })
}

/**
 * A reporter with its own memory. The page has one (reportClientError below);
 * tests make their own, with the clock and the transport in their hands.
 */
export function createReporter({
  transport = send,
  now = () => Date.now(),
  page = () => window.location.hash || '#/',
  version = buildId(),
  online = () => typeof navigator === 'undefined' || navigator.onLine !== false,
} = {}) {
  const lastSent = new Map()
  let sent = 0

  /**
   * @param kind            'render' | 'unhandled' | 'rejection'
   * @param error           what was thrown, or a rejection's reason
   * @param source          where: a panel's name, or file:line:column
   * @param componentStack  React's, for a render; added to the stack
   * @returns whether a report was sent
   */
  return function report({ kind, error, source = null, componentStack = null }) {
    try {
      if (sent >= REPORTS_PER_LOAD || !online()) return false
      // A superseded request, not a failure; and a stale chunk, which
      // chunkReload.js answers with a reload of its own.
      if (error?.name === 'AbortError' || isChunkLoadError(error)) return false
      const raw = error instanceof Error ? error.message || error.name : error
      const message = oneLine(raw == null || raw === '' ? 'Unknown error' : raw, LIMITS.message)
      const key = `${kind} ${message}`
      const at = now()
      if (at - (lastSent.get(key) ?? -Infinity) < DEDUPE_MS) return false
      lastSent.set(key, at)
      sent += 1

      const stack = manyLines([error?.stack, componentStack].filter(Boolean).join('\n'), LIMITS.stack)
      const body = {
        kind,
        message,
        page: oneLine(page(), LIMITS.page) || '#/',
        version: oneLine(version, LIMITS.version) || 'dev',
      }
      if (stack) body.stack = stack
      const where = oneLine(source, LIMITS.source)
      if (where) body.source = where
      Promise.resolve()
        .then(() => transport(body))
        .catch(() => {})
      return true
    } catch {
      return false
    }
  }
}

/** The page's reporter. Never throws; see the rules above. */
export const reportClientError = createReporter()
