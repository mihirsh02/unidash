// ---------------------------------------------------------------------------
// The fetch plumbing every hook here is built on
// ---------------------------------------------------------------------------
// useFetch keys, cancels and settles one request, and the constants the
// hooks share as their empty answers. Nothing here knows what is asked.
// ---------------------------------------------------------------------------

import { startTransition, useEffect, useId, useRef, useState } from 'react'
import { useSettleTracker } from '../useSettle'
import { initialFetchState, nextRequest, settleFetch } from '../../lib/fetchState'
import { takeSettled } from '../../lib/early'

/**
 * Shared fetch/cancel/error plumbing.
 *
 * `run` receives an AbortSignal and resolves to the value stored in `data`.
 * `key` identifies the request: when it changes a new fetch starts.
 * `identity` is the same key without the clock in it - the question rather
 * than the moment. A request still running for the same question is not
 * aborted when the clock ticks; that tick is skipped and the running answer
 * is allowed to land (see nextRequest in lib/fetchState.js). A new question
 * aborts it. Callers whose key has no clock in it leave `identity` out.
 *
 * `loading` is derived by comparing the key of the last settled response to the
 * current key, rather than by setting state at the top of the effect — a
 * synchronous setState there would cascade an extra render on every tick.
 * The previous data stays on screen while a refresh is in flight, so panels do
 * not blink back to empty every interval - and it stays when the refresh
 * fails, too, with `error` beside it and `at` still saying when it was taken.
 */
export function useFetch(run, key, initial, identity = key, early = null) {
  // `early` ({ key, map }) names a request App.jsx may already have made for
  // this hook's first answer (lib/early.js). If that answer is in by the
  // first render it is the starting state - the first frame is drawn with it
  // - and the effect below does not ask the same question again.
  const [state, setState] = useState(() => {
    const hit = early && key !== null ? takeSettled(early.key) : null
    if (!hit) return initialFetchState(initial)
    const data = early.map ? early.map(hit.value) : hit.value
    return settleFetch(initialFetchState(initial), key, { data })
  })
  const answered = useRef(state.key)

  // The latest `run` closure always corresponds to the latest key, so reading
  // it through a ref keeps the effect keyed on the request alone. The wanted
  // key rides along, for filing an answer that was allowed to outlive a tick.
  const latest = useRef({ run, key, identity })
  useEffect(() => {
    latest.current = { run, key, identity }
  })

  const inflight = useRef(null)

  useEffect(() => {
    if (key === null) {
      inflight.current?.controller.abort()
      inflight.current = null
      return
    }
    if (key === answered.current) {
      // Already answered by the early request the starting state came from.
      answered.current = null
      return
    }
    if (nextRequest(inflight.current, identity) === 'wait') return

    inflight.current?.controller.abort()
    const controller = new AbortController()
    const request = { identity, controller }
    inflight.current = request

    const land = (outcome) => {
      if (inflight.current !== request) return
      inflight.current = null
      // Filed under the key wanted NOW when that is still the same question:
      // the ticks skipped while this ran asked for exactly this answer.
      const wanted = latest.current
      const file = wanted.key !== null && wanted.identity === identity ? wanted.key : key
      // A transition, so React renders what the answer changes in slices of a
      // few milliseconds and hands the main thread back between them, rather
      // than in one block. The first answers of a load re-render most of the
      // page at once - every card, the alert rows, the panels under the grid -
      // and on a throttled phone that was one task of over 300ms: the page
      // painted but could not answer a tap. Nothing here is urgent in the
      // sense a keystroke is; a panel filling in a frame later is not
      // noticeable, a frozen page is. The clock is read here, not in the
      // updater, because a transition may run its updater more than once.
      const now = Date.now()
      startTransition(() => setState((prev) => settleFetch(prev, file, outcome, now)))
    }

    latest.current
      .run(controller.signal)
      .then(
        (data) => land({ data }),
        (err) => {
          // An abort means a newer request superseded this one — not a failure.
          if (err?.name !== 'AbortError') land({ error: err })
        }
      )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])

  // Leaving the page is the one time a running request is simply dropped.
  useEffect(
    () => () => {
      inflight.current?.controller.abort()
      inflight.current = null
    },
    []
  )

  const loading = key !== null && state.key !== key
  // A view that wants to appear whole (see useSettle.js) learns from this
  // whether the fetch has answered yet. No provider above: a no-op.
  useSettleTracker(useId(), loading)

  return {
    data: state.data,
    error: state.error,
    unreachable: state.unreachable,
    at: state.at,
    loading,
  }
}

export const NO_ROWS = []

export const EMPTY_MAP = {}
