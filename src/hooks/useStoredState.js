import { useEffect, useState } from 'react'
import { readStored, writeStored } from '../lib/storage.js'

// ---------------------------------------------------------------------------
// useState, but the value survives a reload.
// ---------------------------------------------------------------------------
// Only view preferences belong here — how the list is ordered, not what is in
// it. The fleet itself always comes from the API, so a stale browser never
// shows a server that is no longer monitored.
//
// Naming and the try/catch around every access live in lib/storage.js, which
// is the single place the app's storage namespace is decided.
// ---------------------------------------------------------------------------

/**
 * @param key      stored under `<namespace><key>`
 * @param fallback used on the first visit, and whenever isValid rejects
 * @param isValid  vets the restored value, so a stale or hand-edited entry
 *                 cannot put the UI into a state it has no control for
 */
export default function useStoredState(key, fallback, isValid = () => true) {
  const [value, setValue] = useState(() => readStored(key, fallback, isValid))

  useEffect(() => {
    writeStored(key, value)
  }, [key, value])

  return [value, setValue]
}
