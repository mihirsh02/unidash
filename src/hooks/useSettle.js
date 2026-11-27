import { createContext, createElement, useContext, useEffect, useState } from 'react'

// ---------------------------------------------------------------------------
// Show a view once, whole
// ---------------------------------------------------------------------------
// A server's page is a dozen independent queries. Left to themselves they
// land over a quarter of a second in whatever order the network returns them:
// the stat cards first, then the specification rows, then the charts, each
// one reflowing what is below it. Watched, that reads as the page opening in
// halves.
//
// This gate lets everything mount and fire at once - so nothing is slower -
// but keeps the body invisible until every fetch inside it has its first
// answer, then reveals it in one motion. useFetch reports into the nearest
// provider automatically, so no panel has to know the gate exists.
//
// `maxMs` is the ceiling: a host whose one slow query would otherwise hold
// the whole page back gets shown progressively after it, with the panels'
// own loading states taking over. Only the FIRST answers count; the refresh
// ticks that follow never hide anything again.
// ---------------------------------------------------------------------------

const SettleContext = createContext(null)
const SettledContext = createContext(true)

/**
 * The bookkeeping, as one plain object made once per provider. Not React
 * refs: it is read and written from children's effects and from timers,
 * never during render, and a plain object says so to the compiler.
 */
function createGate(setSettled) {
  const gate = { pending: new Set(), done: false, mounted: false }
  gate.finish = () => {
    if (gate.done) return
    gate.done = true
    // Deferred: track() is called from children's effects, and setting state
    // on another component during that phase is what React warns about. A
    // microtask later is after the commit.
    queueMicrotask(() => setSettled(true))
  }
  gate.track = (id, loading) => {
    if (gate.done) return
    if (loading) gate.pending.add(id)
    else gate.pending.delete(id)
    // Children's effects run before the parent's, so by the time the
    // provider's own mount effect runs every fetch that started with the view
    // has registered. Anything settling later comes through here; an empty
    // set means the last one just landed.
    if (gate.pending.size === 0 && gate.mounted) gate.finish()
  }
  gate.mount = () => {
    gate.mounted = true
    if (gate.pending.size === 0) gate.finish()
  }
  gate.unmount = () => {
    gate.mounted = false
  }
  return gate
}

export function SettleProvider({ maxMs = 800, children }) {
  const [settled, setSettled] = useState(false)
  const [gate] = useState(() => createGate(setSettled))

  useEffect(() => {
    gate.mount()
    const cap = setTimeout(gate.finish, maxMs)
    return () => {
      gate.unmount()
      clearTimeout(cap)
    }
  }, [gate, maxMs])

  return createElement(
    SettleContext.Provider,
    { value: gate },
    createElement(SettledContext.Provider, { value: settled }, children)
  )
}

/** Called by useFetch: report whether this fetch is still on its first answer. */
export function useSettleTracker(id, loading) {
  const gate = useContext(SettleContext)
  useEffect(() => {
    if (!gate) return undefined
    gate.track(id, loading)
    return () => gate.track(id, false)
  }, [gate, id, loading])
}

/** True once every fetch under the nearest SettleProvider has answered (or the cap passed). */
function useSettled() {
  return useContext(SettledContext)
}

/**
 * The element that stays invisible until the view has settled, then appears
 * in one motion. Invisible, not unmounted: the queries inside it are what we
 * are waiting for.
 */
export function SettleGate({ className = '', children }) {
  const settled = useSettled()
  return createElement('div', { className: `${className} ${settled ? 'settled' : 'settling'}`.trim() }, children)
}
