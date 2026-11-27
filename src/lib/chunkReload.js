// ---------------------------------------------------------------------------
// Recovering from a chunk that no longer exists
// ---------------------------------------------------------------------------
// A redeploy renames every hashed chunk and nginx answers 404 for the old
// names. A tab opened before the deploy that first clicks a server card
// afterwards asks for a chunk that no longer exists; without a boundary React
// unmounts the whole tree and a wall display goes blank until somebody
// reloads it by hand. Reloading once is the fix - the new index.html carries
// the new names - and the sessionStorage guard stops a genuinely broken build
// from reloading in a loop.
//
// Two paths lead here, which is why this lives in its own module rather
// than inside ErrorBoundary.jsx (a component file may export only
// components, or Fast Refresh cannot hot-swap it):
//
//   * A chunk that fails while React renders a lazy() component throws into
//     ErrorBoundary, which calls reloadOnce from componentDidCatch.
//   * A chunk that fails in Vite's own modulepreload step - the
//     `<link rel=modulepreload>` tags it emits for a lazy import's
//     dependencies - never reaches React. Vite reports it as a
//     `vite:preloadError` event on window instead, which main.jsx listens
//     for and answers with the same reloadOnce.
// ---------------------------------------------------------------------------

const RELOAD_FLAG = 'unidash.reloaded-for-chunk'

/**
 * Does this error mean "a lazy chunk could not be fetched", or that the
 * chunk the browser holds is stale? Wording varies by browser.
 *
 * `__VITE_PRELOAD__ is not defined` is the second kind: a cached copy of the
 * entry chunk from a build whose precompressed .gz still carried Vite's
 * placeholder. The file on the server is fine; the copy in the browser's
 * cache is not, and a reload is what replaces it.
 */
export function isChunkLoadError(err) {
  const text = `${err?.name || ''} ${err?.message || ''}`
  return /Failed to fetch dynamically imported module|Importing a module script failed|ChunkLoadError|Loading (CSS )?chunk|Unable to preload CSS|__VITE_PRELOAD__ is not defined/i.test(
    text
  )
}

/**
 * Reload the page, at most once per tab session. Returns false - and does
 * nothing - when this tab has already reloaded for a chunk and the mount
 * that would have cleared the flag never came, which is what a broken build
 * looks like from here.
 */
export function reloadOnce() {
  try {
    if (sessionStorage.getItem(RELOAD_FLAG)) return false
    sessionStorage.setItem(RELOAD_FLAG, String(Date.now()))
  } catch {
    // Storage unavailable: still worth one attempt, the loop guard is lost.
  }
  window.location.reload()
  return true
}

/**
 * Forget the reload flag. Called once the app has mounted successfully after
 * a reload, so the next deploy gets its one reload too.
 */
export function clearReloadFlag() {
  try {
    sessionStorage.removeItem(RELOAD_FLAG)
  } catch {
    // ignore
  }
}
