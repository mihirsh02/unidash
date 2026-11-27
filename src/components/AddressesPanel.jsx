import { useState } from 'react'
import useAuth from '../hooks/useAuth'
import { MAX_ADDRESSES, resetAgentKey } from '../lib/inventory'
import { withPort } from '../lib/prometheus'
import GatedAction from './GatedAction'
import InfoTip from './InfoTip'
import { PlusIcon, XIcon } from './Icons'

const HEALTH_TEXT = {
  up: 'answering',
  down: 'no answer',
  unknown: 'not scraped yet',
  // Announced once, not named in the machine's latest announcement: the
  // office lease while the laptop is at home. Kept on the row, not scraped -
  // see Server.scrape_addresses in the backend.
  dormant: 'not on this network',
}

/**
 * Where this machine can be reached, and which of those places is answering.
 *
 * A server is one row with several addresses, not several rows: a laptop on
 * the office LAN by day and home Wi-Fi by night, a host with a management
 * NIC and a data NIC. Every address is scraped under the same `server_id`,
 * so the machine's history and alerts follow it from one to the next. This
 * panel is where those addresses are kept - add one, drop one, or fold in a
 * server that was added a second time under another address.
 *
 * The first address is the primary: what the cards show when the machine
 * answers at none of them. The one answering right now is marked, because
 * "which network is it on" is the question this panel exists to answer.
 */
export default function AddressesPanel({ server, fleet = [], onAddressesChange, onMerge }) {
  // Only a super admin is shown the exporter port. `server.targets` arrives
  // already masked from useFleet; the fallback below composes its own string
  // and has to mask it too, or the one row with no live target would be the
  // only place on the page still naming a port.
  const { canWrite, isAdmin: showPorts, isSideAdmin } = useAuth()
  const [draft, setDraft] = useState('')
  const [mergeId, setMergeId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  // The agent-key reset asks twice: it is the step that lets a DIFFERENT
  // agent speak for this machine, so one stray click must not do it.
  const [confirmReset, setConfirmReset] = useState(false)
  const [resetDone, setResetDone] = useState(false)

  const targets = server.targets || []
  const addresses = server.addresses?.length ? server.addresses : [server.address]
  const dormantAddresses = server.dormant_addresses || []

  // Other rows that could be this same machine: same OS and exporter port,
  // which is what the API insists on before it will merge them.
  const candidates = fleet.filter(
    (s) => s.id !== server.id && s.os === server.os && s.port === server.port
  )

  const run = async (action) => {
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  const add = (e) => {
    e.preventDefault()
    const value = draft.trim()
    if (!value) return
    run(async () => {
      await onAddressesChange(server, [...addresses, value])
      setDraft('')
    })
  }

  const remove = (address) => run(() => onAddressesChange(server, addresses.filter((a) => a !== address)))

  const makePrimary = (address) =>
    run(() => onAddressesChange(server, [address, ...addresses.filter((a) => a !== address)]))

  const merge = () => {
    const source = candidates.find((s) => s.id === mergeId)
    if (!source) return
    run(async () => {
      await onMerge(server, source)
      setMergeId('')
    })
  }

  return (
    <section className="panel addresses-panel">
      <div className="panel-head">
        <div className="panel-title panel-title--neutral">
          <span>Addresses</span>
          <InfoTip label="About addresses">
            Prometheus scrapes every address; whichever answers is this machine. Metrics recorded
            before an address was added stay under the entry it was added from.
          </InfoTip>
        </div>
        <span className="panel-sub">
          {addresses.length === 1
            ? 'one address'
            : `${addresses.length} addresses · one machine`}
        </span>
      </div>

      <ul className="address-list">
        {addresses.map((address, i) => {
          const t = targets.find((x) => x.address === address)
          const dormant = dormantAddresses.includes(address)
          const health = dormant ? 'dormant' : t?.health || 'unknown'
          const live = t?.instance === server.instance && health === 'up'
          const lastSeen = dormant && server.address_seen?.[address]
          return (
            <li key={address} className={`address-row address-${health}`}>
              <span className={`status-dot dot-${dormant ? 'unknown' : health}`} />
              <span className="address-text">
                <code>{t?.instance || (showPorts ? withPort(address, server.port) : address)}</code>
                {i === 0 && <span className="address-tag address-tag--primary">primary</span>}
                {live && <span className="address-tag address-tag--live">in use</span>}
              </span>
              <span
                className="address-health"
                title={
                  lastSeen
                    ? `Last announced ${new Date(lastSeen).toLocaleString()}; scraped again when the machine reports it`
                    : t?.lastError || undefined
                }
              >
                {HEALTH_TEXT[health]}
              </span>
              <GatedAction gated={!canWrite}>
                {i !== 0 && (
                  <button
                    type="button"
                    className="link-btn address-action"
                    onClick={() => makePrimary(address)}
                    disabled={busy}
                    title="Show this address when the machine is unreachable"
                  >
                    make primary
                  </button>
                )}
              </GatedAction>
              <GatedAction gated={!canWrite}>
                <button
                  type="button"
                  className="icon-btn address-remove"
                  onClick={() => remove(address)}
                  disabled={busy || addresses.length === 1}
                  aria-label={`Stop scraping ${address}`}
                  title={
                    addresses.length === 1
                      ? 'A server needs at least one address'
                      : 'Stop scraping this address'
                  }
                >
                  <XIcon />
                </button>
              </GatedAction>
            </li>
          )
        })}
      </ul>

      {/* Two at most: an office address and a home one, or two NICs. At the
          limit the box gives way to a note rather than taking an address the
          API would refuse; when the machine itself reports a third network,
          the backend replaces the address it has gone longest without naming. */}
      <GatedAction gated={!canWrite}>
        {addresses.length >= MAX_ADDRESSES ? (
          <p className="address-limit">
            A machine keeps at most {MAX_ADDRESSES} addresses. Remove one to add another.
          </p>
        ) : (
        <form className="address-add" onSubmit={add}>
          <input name="address"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Another IP or hostname for this machine"
            spellCheck={false}
            disabled={busy}
            aria-label="Add an address"
          />
          <button
            type="submit"
            className="ghost-btn"
            disabled={busy || !draft.trim()}
            title={
              showPorts
                ? `Scrape this machine at another address on port ${server.port}`
                : 'Scrape this machine at another address'
            }
          >
            <PlusIcon />
            Add
          </button>
        </form>
        )}
      </GatedAction>

      {/* The other way a second address arrives: somebody added the machine
          again from its other network. Folding that row in here moves its
          address onto this server and removes the duplicate. */}
      {candidates.length > 0 && (
        <GatedAction gated={!canWrite}>
          <div className="address-merge">
            <select name="merge-server"
              value={mergeId}
              onChange={(e) => setMergeId(e.target.value)}
              disabled={busy}
              aria-label="Server to merge into this one"
            >
              <option value="">Merge another entry into this server…</option>
              {candidates.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} · {s.instance}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="ghost-btn"
              onClick={merge}
              disabled={busy || !mergeId}
              title="Move that entry’s addresses here and remove it"
            >
              Merge
            </button>
          </div>
        </GatedAction>
      )}

      {error && <div className="panel-error address-error">{error}</div>}

      {/* Admins only - the Super Admin, or the admin of this machine's side,
          which is every side admin that can see it at all (the API's
          admin_of(side_of(row))) - and only for a machine that announces
          itself (it has a serial the browser never sees, so: any row an
          agent could speak for). After a reinstall lost the agent's key its
          announcements are refused; this lets the next one be issued a new
          key. */}
      {(showPorts || isSideAdmin) && (
        <div className="address-agent-key">
          {resetDone ? (
            <span className="finding-note">Agent key reset — the next announcement is issued a new one.</span>
          ) : confirmReset ? (
            <>
              <span className="finding-note">
                Let the next agent that announces as this machine have a new key?
              </span>
              <button
                type="button"
                className="ghost-btn"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    await resetAgentKey(server.id)
                    setResetDone(true)
                    setConfirmReset(false)
                  })
                }
              >
                Reset
              </button>
              <button type="button" className="link-btn" onClick={() => setConfirmReset(false)}>
                Cancel
              </button>
            </>
          ) : (
            <button
              type="button"
              className="link-btn"
              onClick={() => setConfirmReset(true)}
              title="After an agent was reinstalled and lost its key, its announcements are refused until this"
            >
              Reset agent key
            </button>
          )}
        </div>
      )}

    </section>
  )
}
