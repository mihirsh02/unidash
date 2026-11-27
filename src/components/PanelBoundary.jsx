import { Component } from 'react'
import { isChunkLoadError } from '../lib/chunkReload'
import { reportClientError } from '../lib/clientErrors'
import BoardPanel from './BoardPanel'

/**
 * One panel's own error boundary.
 *
 * The root ErrorBoundary (main.jsx) is the last line before a blank page, and
 * it was the only one: a single panel throwing while it rendered - a series
 * shaped unlike the last one, a label the formatter did not expect - replaced
 * the whole dashboard with "Something went wrong". On a wall display that is
 * every machine gone because one chart could not draw. This keeps the failure
 * to the panel that had it: the rest of the page stays live, and this one says
 * what happened and offers to try again.
 *
 * While nothing is wrong it renders its children and nothing else - no
 * wrapper element - so the board's layout (fleet.css flattens panel wrappers
 * with `display: contents`) sees exactly the DOM it did before. The failure
 * notice is a BoardPanel, so inside a BoardSlot it keeps the crashed panel's
 * place, width and toolbar.
 *
 * A chunk that failed to load is not this panel's problem: it means the
 * dashboard was redeployed under the page. That is thrown on to the root
 * boundary, which reloads once.
 *
 * `resetKey`: when it changes (another server opened, another range chosen)
 * the panel gets a fresh attempt without anyone pressing the button.
 */
export default class PanelBoundary extends Component {
  state = { error: null, key: this.props.resetKey }

  static getDerivedStateFromError(error) {
    return { error }
  }

  static getDerivedStateFromProps(props, state) {
    if (props.resetKey !== state.key) return { error: null, key: props.resetKey }
    return null
  }

  componentDidCatch(error, info) {
    if (!isChunkLoadError(error)) {
      console.error(`[UniDash] the ${this.props.title || 'panel'} panel failed to render:`, error)
      // The console is this browser's; the report is everyone's - the
      // Monitoring stack tab's Browser errors, and UniDashClientErrors.
      reportClientError({
        kind: 'render',
        error,
        source: `${this.props.title || 'panel'} panel`,
        componentStack: info?.componentStack,
      })
    }
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    if (isChunkLoadError(error)) throw error
    const { title = 'This panel' } = this.props
    return (
      <BoardPanel className="panel panel-crashed" role="alert">
        <div className="panel-head">
          <div className="panel-title">{title}</div>
        </div>
        <p>
          This panel ran into a problem and stopped; the rest of the dashboard is unaffected.
          {error?.message ? <span className="panel-crashed-detail"> ({error.message})</span> : null}
        </p>
        <button type="button" className="link-btn" onClick={() => this.setState({ error: null })}>
          Try again
        </button>
      </BoardPanel>
    )
  }
}
