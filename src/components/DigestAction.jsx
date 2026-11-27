import { useEffect, useRef, useState } from 'react'

const REASON = {
  'dry-run': 'Logged, not sent: UNIDASH_NOTIFY_DRY_RUN is on',
  'no-url': 'Logged, not sent: no Cliq webhook is configured',
}

/**
 * A card sent to Cliq now, from the overviews' action ball (FleetActions.jsx),
 * with what happened said under it. Super Admins only - the API refuses
 * anyone else.
 *
 * "Weekly digest" (send = sendDigest) is the Monday card
 * (backend/app/digest.py), for checking what it says or sending it after a
 * quiet change to the channel; "Monthly report" (sendMonthlyReport) is last
 * month's availability card (backend/app/monthly.py). Neither counts as the
 * week's or the month's, so the scheduled one still goes.
 *
 * @param label  the button's words
 * @param send   posts the card: (signal) => { delivered, reason }
 */
export default function DigestAction({ label, send: post }) {
  const [state, setState] = useState({ busy: false, note: null, failed: false })
  const controller = useRef(null)
  useEffect(() => () => controller.current?.abort(), [])

  const send = async () => {
    controller.current?.abort()
    controller.current = new AbortController()
    setState({ busy: true, note: null, failed: false })
    try {
      const result = await post(controller.current.signal)
      setState({
        busy: false,
        failed: false,
        note: result?.delivered ? 'Sent to Cliq' : REASON[result?.reason] || 'Not sent',
      })
    } catch (err) {
      if (err?.name === 'AbortError') return
      setState({ busy: false, failed: true, note: err.message })
    }
  }

  return (
    <div className="digest-action">
      <button type="button" className="ghost-btn detail-state-btn" onClick={send} disabled={state.busy}>
        {state.busy ? 'Sending…' : label}
      </button>
      {state.note && (
        <span className={`digest-action-note${state.failed ? ' text-crit' : ''}`} role="status">
          {state.note}
        </span>
      )}
    </div>
  )
}
