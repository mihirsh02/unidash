import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App.jsx'
import ErrorBoundary from './components/ErrorBoundary.jsx'
import { reloadOnce } from './lib/chunkReload.js'
import { applyScheme, storedScheme } from './lib/colourScheme.js'
import { reportClientError } from './lib/clientErrors.js'
import { watchExpansions, watchHoverGrowth } from './lib/reveal.js'
import { watchTitles } from './lib/tooltips.js'

// The base tokens, then the theme that tints them per colour scheme, in that
// order among themselves: theme.css must come after index.css, since both
// define token names and the later sheet decides. In the
// bundle they come AFTER App.jsx's own sheets (signin.css, App.css,
// fleet.css): App.jsx is imported above, and a module's imports run - and
// its CSS is placed - before the lines after it.
// That is why a rule in App.css or fleet.css that has to beat a token set on
// :root here says `html:root`.
import './index.css'
import './theme.css'

// The colour scheme this browser chose, on <html> before the first paint.
applyScheme(storedScheme())

// A lazy chunk that fails to *preload* - Vite fetches a lazy import's
// dependencies ahead of it - never throws into React, so the error boundary
// never sees it; Vite raises this event instead. Same cause (a redeploy
// renamed the chunk), same one-shot fix. preventDefault stops Vite from
// re-throwing an error we have already answered.
window.addEventListener('vite:preloadError', (event) => {
  if (reloadOnce()) event.preventDefault()
})

// Promises nobody awaited - a fire-and-forget request whose failure would
// otherwise surface only as the browser's own terse console line. No UI:
// every user-facing path already catches and shows its own error; this is so
// the console names the app when something slipped past them, and so the
// server hears of it (lib/clientErrors.js).
window.addEventListener('unhandledrejection', (event) => {
  console.error('[UniDash] unhandled promise rejection:', event.reason)
  reportClientError({ kind: 'rejection', error: event.reason })
})

// An exception nothing caught: an event handler, a timer, a script that
// failed as it ran. Errors while rendering go to the boundaries instead.
// "Script error." with no error object is a script from another origin -
// in practice a browser extension - which the browser will not describe,
// and which is not the dashboard's to report.
window.addEventListener('error', (event) => {
  if (!event.error && /^Script error\.?$/.test(event.message || '')) return
  reportClientError({
    kind: 'unhandled',
    error: event.error || event.message,
    source: event.filename ? `${event.filename}:${event.lineno || 0}:${event.colno || 0}` : null,
  })
})

// Anything that opens - a menu, a tray, a list, a server card growing on
// hover - scrolls itself into full view (lib/reveal.js). Started before the
// first render, so it is watching by the time anything can be opened.
watchExpansions()
watchHoverGrowth()
watchTitles()

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
)
