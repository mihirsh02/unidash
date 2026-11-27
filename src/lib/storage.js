// ---------------------------------------------------------------------------
// Where a view preference is kept, and under what name.
// ---------------------------------------------------------------------------
// One namespace for the whole app, so there is one place to look when a
// setting does not stick - and so the app can be moved off its own keys.
// localStorage is per ORIGIN, not per path, so anything served beside the
// dashboard on the same host - the sandbox at /sandbox/, say - shares this
// storage with it. A page that wants its own settings sets
// `window.__UNIDASH_NS__` before the bundle loads and every key below moves
// with it.
//
// Read once, at module load: the namespace cannot change while the app is
// running without leaving half the settings behind under the old prefix.
//
// Every access is wrapped. localStorage throws outright when site data is
// blocked and reads come back empty in a private window; in both cases the
// setting still works for the session, it just does not persist.
// ---------------------------------------------------------------------------

/** `unidash.` for the dashboard; a page can override it before the bundle runs. */
const NAMESPACE =
  (typeof window !== 'undefined' && window.__UNIDASH_NS__) || 'unidash.'

/** `board` -> `unidash.board`. */
const storageKey = (name) => NAMESPACE + name

/**
 * @param name     stored under `<namespace><name>`
 * @param fallback used on the first visit, and whenever isValid rejects
 * @param isValid  vets the restored value, so a stale or hand-edited entry
 *                 cannot put the UI into a state it has no control for
 */
export function readStored(name, fallback, isValid = () => true) {
  try {
    const raw = window.localStorage.getItem(storageKey(name))
    if (raw === null) return fallback
    const value = JSON.parse(raw)
    return isValid(value) ? value : fallback
  } catch {
    // Unreadable or not valid JSON — treat it as never having been set.
    return fallback
  }
}

export function writeStored(name, value) {
  try {
    window.localStorage.setItem(storageKey(name), JSON.stringify(value))
  } catch {
    // Storage full or blocked. Nothing to do — losing a view preference is
    // not worth surfacing to someone watching a monitoring wall.
  }
}
