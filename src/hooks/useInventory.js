import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useFleet } from './usePrometheus'
import {
  deleteServer,
  mergeServers,
  setAgentUpdate,
  setServerAddresses,
  setServerDatabases,
  setServerDeviceType,
  setServerDomain,
  setServerHost,
  setServerName,
  setServerRole,
  setServerState,
  setServerThresholds,
} from '../lib/inventory'
import { resolveThresholds } from '../lib/thresholds'
import { fleetSummary, liveFleet } from '../lib/fleet'
import { EDIT_LIMIT_MS, ackEdit, addEdit, applyEdits, removeEdit, settleEdits } from '../lib/optimistic'

// Does the fetched row agree with an optimistic field? Exact for everything
// except the trash timestamps, where the server's clock and the browser's
// never match to the millisecond - there, set-or-null is the agreement.
const STAMPED = new Set(['trashed_at', 'expires_at'])
function agrees(key, actual, expected) {
  if (STAMPED.has(key)) return (actual == null) === (expected == null)
  return JSON.stringify(actual ?? null) === JSON.stringify(expected ?? null)
}

// What the API will compute for a trashed row, so the card can say it now.
// The timestamps are the client's guess; the API stamps its own, so those
// two fields settle on presence alone (see `agrees`).
const stateFields = (state) => ({
  state,
  trashed_at: state === 'trashed' ? new Date().toISOString() : null,
  expires_at: state === 'trashed' ? new Date(Date.now() + 7 * 86400000).toISOString() : null,
})

/**
 * The inventory as the page sees it, and every way the page changes it.
 *
 * `useFleet` is the fetched truth. Layered over it are the edits applied to
 * the page's own copy the instant they are made, ahead of the API. Keyed by
 * server id, a list per server: `{ fields }` overlays a row, `{ deleted: true }`
 * removes it (lib/optimistic.js). An edit is dropped the moment the refetched
 * inventory agrees with it, or answers a read sent after the write succeeded,
 * or after EDIT_LIMIT_MS at the latest; and rolled back if the API refuses. So
 * the page is never more than one round trip away from the truth. What it buys is zero delay: a click changes
 * what is on screen before the round trip, not after it.
 *
 * The handlers returned are what the detail page and the dialogs call. They
 * were App's, and App was 650 lines; here they are the whole file, and App
 * is the shell that hands them on. `beforeDelete` is the one place the shell
 * gets a say - it returns to the grid before a row it is showing disappears.
 */
export default function useInventory({ beforeDelete }) {
  // Bumped after a mutation to re-read the inventory. Mirrored in a ref so a
  // handler can learn the value it bumped to synchronously: that number is
  // the edit's `ack`, the first read that was sent after its write landed.
  const [inventoryKey, setInventoryKey] = useState(0)
  const keyRef = useRef(0)
  const bump = useCallback(() => {
    keyRef.current += 1
    setInventoryKey(keyRef.current)
    return keyRef.current
  }, [])
  const reload = useCallback(() => {
    bump()
  }, [bump])

  const { fleet: fetched, answeredFor, loading, error, unreachable, at } = useFleet(inventoryKey)

  // { [id]: [edit, ...] } - see lib/optimistic.js for why a list per server.
  const [edits, setEdits] = useState({})
  const fleet = useMemo(() => applyEdits(fetched, edits), [fetched, edits])

  // Retire each edit once the inventory says the same thing, or has answered
  // since its write, or it has been shown for EDIT_LIMIT_MS. Reconciling local
  // state against fetched data is exactly what this effect is for;
  // settleEdits returns the previous object when nothing settled, so it
  // never renders in a loop.
  //
  // The timer is for the time limit on a page whose data has stopped moving
  // (refresh switched off, the API gone): nothing else would run this again.
  // On a live page `fetched` changes every tick and re-arms it long before.
  useEffect(() => {
    const settle = () =>
      setEdits((prev) => settleEdits(prev, fetched, agrees, { answeredFor, now: Date.now() }))
    settle()
    const timer = setTimeout(settle, EDIT_LIMIT_MS)
    return () => clearTimeout(timer)
  }, [fetched, answeredFor])

  // Every edit gets its own token, so a refusal takes back that edit and no
  // other one made on the same server meanwhile.
  const nextToken = useRef(0)

  // Apply each `[id, edit]` now, ask the API, then re-read; on failure take
  // those edits back and let the caller show the error. Several at once for
  // a merge, where two rows change on one request and settle together.
  const optimistic = useCallback(
    async (changes, request) => {
      const made = changes.map(([id, edit]) => {
        nextToken.current += 1
        return [id, nextToken.current, edit]
      })
      const at = Date.now()
      setEdits((prev) => made.reduce((acc, [id, token, edit]) => addEdit(acc, id, token, edit, at), prev))
      try {
        await request()
      } catch (err) {
        setEdits((prev) => made.reduce((acc, [id, token]) => removeEdit(acc, id, token), prev))
        throw err
      }
      const ack = bump()
      setEdits((prev) => made.reduce((acc, [id, token]) => ackEdit(acc, id, token, ack), prev))
    },
    [bump]
  )

  // Archived machines exist only in the rail's Archived view and on their own
  // detail page. Every panel that lists "the fleet" gets this instead.
  const live = useMemo(() => liveFleet(fleet), [fleet])
  // Counted once here for the rail and the Servers header alike.
  const summary = useMemo(() => fleetSummary(fleet), [fleet])

  // Reversible, so unlike delete it does not ask.
  const onStateChange = useCallback(
    (server, state) =>
      optimistic([[server.id, { fields: stateFields(state) }]], () => setServerState(server.id, state)),
    [optimistic]
  )

  // Renaming is reversible and affects nothing but the label, so like the
  // other single-field edits it applies at once and rolls back if refused.
  const onNameChange = useCallback(
    (server, name) =>
      optimistic([[server.id, { fields: { name } }]], () => setServerName(server.id, name)),
    [optimistic]
  )

  const onDomainChange = useCallback(
    (server, domain) =>
      optimistic([[server.id, { fields: { domain: domain || null } }]], () =>
        setServerDomain(server.id, domain)
      ),
    [optimistic]
  )

  const onHostChange = useCallback(
    (server, hostId) =>
      optimistic([[server.id, { fields: { host_id: hostId || null } }]], () =>
        setServerHost(server.id, hostId)
      ),
    [optimistic]
  )

  // What a machine is for, and its own lines. The effective lines the cards
  // colour by are worked out here from the mirrored role table, so a change
  // shows on the rings at once; the refetched row then says the same.
  const onRoleChange = useCallback(
    (server, role) =>
      optimistic(
        [[server.id, { fields: { role, effective_thresholds: resolveThresholds(role, server.thresholds) } }]],
        () => setServerRole(server.id, role)
      ),
    [optimistic]
  )

  // What a network device is. It changes what the device is asked over
  // SNMP from the next scrape, and which panel its page shows.
  const onDeviceTypeChange = useCallback(
    (server, deviceType) =>
      optimistic([[server.id, { fields: { device_type: deviceType } }]], () =>
        setServerDeviceType(server.id, deviceType)
      ),
    [optimistic]
  )

  const onThresholdsChange = useCallback(
    (server, thresholds) =>
      optimistic(
        [
          [
            server.id,
            { fields: { thresholds: thresholds || null, effective_thresholds: resolveThresholds(server.role, thresholds) } },
          ],
        ],
        () => setServerThresholds(server.id, thresholds)
      ),
    [optimistic]
  )

  // Asks the machine's agent to replace itself with the shipped script on its
  // next announcement. Withdrawable until then, so no confirmation either.
  const onAgentUpdate = useCallback(
    (server, requested = true) =>
      optimistic([[server.id, { fields: { agent_update_requested: requested } }]], () =>
        setAgentUpdate(server.id, requested)
      ),
    [optimistic]
  )

  // Reversible too - an address can be added back - so no confirmation.
  // Errors propagate to the panel, which shows them beside the field.
  const onAddressesChange = useCallback(
    (server, addresses) =>
      optimistic([[server.id, { fields: { addresses, address: addresses[0] } }]], () =>
        setServerAddresses(server.id, addresses)
      ),
    [optimistic]
  )

  // The databases the machine runs. Reversible - a database taken off the
  // list is put back as easily - so no confirmation; errors go to the panel,
  // like the addresses'.
  const onDatabasesChange = useCallback(
    (server, databases) =>
      optimistic([[server.id, { fields: { databases } }]], () => setServerDatabases(server.id, databases)),
    [optimistic]
  )

  // A merge deletes the other entry, so it asks first, like delete does.
  const onMerge = useCallback(
    async (server, source) => {
      const ok = window.confirm(
        `Merge ${source.name} (${source.instance}) into ${server.name}?\n\n` +
          `${server.name} gains that address and the entry "${source.name}" is removed. ` +
          'Metrics already recorded under it stay under its old name.'
      )
      if (!ok) return
      // Two rows change at once: the source vanishes, the target grows. Both
      // go through one optimistic call, so they are applied, rolled back and
      // settled together. The address list is a guess - the API orders it by
      // freshness - which is exactly the edit that used to stay pinned.
      await optimistic(
        [
          [source.id, { deleted: true }],
          [
            server.id,
            {
              fields: {
                addresses: [
                  ...new Set([
                    ...(server.addresses || [server.address]),
                    ...(source.addresses || [source.address]),
                  ]),
                ],
              },
            },
          ],
        ],
        () => mergeServers(server.id, source.id)
      )
    },
    [optimistic]
  )

  const onDelete = useCallback(
    async (server) => {
      const ok = window.confirm(
        `Delete ${server.name} (${server.instance}) permanently?\n\n` +
          'This cannot be undone. Metrics already collected stay in Prometheus ' +
          'until they age out, but the server itself is gone from UniDash.'
      )
      if (!ok) return
      beforeDelete?.()
      await optimistic([[server.id, { deleted: true }]], () => deleteServer(server.id))
    },
    [beforeDelete, optimistic]
  )

  return {
    fleet,
    live,
    summary,
    loading,
    error,
    unreachable,
    at,
    reload,
    actions: {
      onStateChange,
      onNameChange,
      onDomainChange,
      onHostChange,
      onRoleChange,
      onDeviceTypeChange,
      onThresholdsChange,
      onAgentUpdate,
      onAddressesChange,
      onDatabasesChange,
      onMerge,
      onDelete,
    },
  }
}
