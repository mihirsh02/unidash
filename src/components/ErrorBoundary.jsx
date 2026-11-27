import { Component } from 'react'
import { clearReloadFlag, isChunkLoadError, reloadOnce } from '../lib/chunkReload'
import { reportClientError } from '../lib/clientErrors'

/**
 * The last line before a blank page.
 *
 * Catches whatever escapes the tree under it. A chunk that failed to load
 * (the usual cause: a redeploy renamed it - see lib/chunkReload.js) gets one
 * automatic reload; anything else keeps the page up with a message and a
 * Reload button rather than an empty root. The helpers live in lib/ rather
 * than here because main.jsx needs them too, and a component file that
 * exports anything but components loses Fast Refresh.
 */
export default class ErrorBoundary extends Component {
  state = { error: null }

  static getDerivedStateFromError(error) {
    return { error }
  }

  componentDidCatch(error, info) {
    if (isChunkLoadError(error) && reloadOnce()) return
    // Anything else: keep the page up with a message rather than a blank
    // root. Logged so the browser console still says what happened, and
    // reported so the server does too (lib/clientErrors.js).
    console.error(error)
    reportClientError({ kind: 'render', error, source: 'page', componentStack: info?.componentStack })
  }

  componentDidMount() {
    // A successful mount after a chunk-triggered reload clears the guard so
    // the next deploy gets its one reload too.
    clearReloadFlag()
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    if (isChunkLoadError(error)) {
      return (
        <div className="page-error boundary-error" role="alert">
          The dashboard was updated. <button type="button" className="link-btn" onClick={() => window.location.reload()}>Reload</button>
        </div>
      )
    }
    return (
      <div className="page-error boundary-error" role="alert">
        <strong>Something went wrong.</strong> {error.message}{' '}
        <button type="button" className="link-btn" onClick={() => window.location.reload()}>
          Reload
        </button>
      </div>
    )
  }
}
