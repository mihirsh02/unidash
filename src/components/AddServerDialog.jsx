import { useEffect, useRef, useState } from 'react'
import useAuth from '../hooks/useAuth'
import { DIALECTS } from '../metrics'
import { createServer } from '../lib/inventory'
import { ROLES } from '../lib/thresholds'
import { DB_ENGINES } from '../lib/databaseMetrics'
import { DEVICE_NEEDS, DEVICE_TYPES, deviceTypeInfo } from '../lib/deviceTypes'
import DeviceTypeIcon from './DeviceTypeIcon'
import Modal from './Modal'

const OS_CHOICES = Object.entries(DIALECTS).map(([id, d]) => ({
  id,
  label: d.label,
  exporter: d.exporter,
  port: d.port,
  needs: d.needs || null,
}))

/**
 * Add a server - or a network device - to the fleet.
 *
 * What it is comes first, and decides what else is asked. A server's
 * exporter port is derived from its OS (Linux 9100, Windows 9182) rather
 * than asked for, because whoever is adding a machine knows it is a Windows
 * box but not necessarily which port Windows Exporter listens on; it stays
 * editable for non-standard deployments, and a server also has a domain, a
 * role and perhaps a database.
 *
 * A network device is the exception to all of that: nothing of ours runs on
 * it, snmp-exporter in the stack asks it over SNMP on SNMP's own port, 161,
 * and it has no domain, no role and no database. It has a TYPE instead -
 * switch, UPS, sensor, the nine in lib/deviceTypes.js - which decides what
 * it is asked for, so that is asked next, before anything else about it; and
 * the form says what the device needs rather than which exporter to install.
 *
 * @param initialOs          what is chosen when it opens: 'network' from the
 *                           network side's "Add device"
 * @param initialDeviceType  a type already chosen, for a network device
 */
export default function AddServerDialog({ onClose, onAdded, domains = [], initialOs = 'linux', initialDeviceType = null }) {
  const { isAdmin: showPorts } = useAuth()
  const [name, setName] = useState('')
  const [address, setAddress] = useState('')
  const [os, setOs] = useState(DIALECTS[initialOs] ? initialOs : 'linux')
  const [deviceType, setDeviceType] = useState(deviceTypeInfo(initialDeviceType) ? initialDeviceType : null)
  const [port, setPort] = useState('')
  const [domain, setDomain] = useState('')
  const [role, setRole] = useState('general')
  // An optional database the machine runs - one here; more, and their
  // ports, from the server page once the machine exists.
  const [dbEngine, setDbEngine] = useState('')
  const [dbName, setDbName] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)

  const nameRef = useRef(null)
  const typesRef = useRef(null)
  useEffect(() => {
    // Into the first question left to answer: a device's type, or the name.
    if (typesRef.current && !nameRef.current) typesRef.current.querySelector('input')?.focus()
    else nameRef.current?.focus()
  }, [])

  // Each side adds its own kind: Add server (the server side) offers Linux
  // and Windows only, and Add device (the network side) no choice at all -
  // it opens on the kind of device.
  const deviceSide = initialOs === 'network'
  const choices = OS_CHOICES.filter((o) => (deviceSide ? o.id === 'network' : o.id !== 'network'))
  const chosen = OS_CHOICES.find((o) => o.id === os)
  const effectivePort = port.trim() === '' ? chosen.port : Number(port)
  const snmp = os === 'network'
  // A device's other questions wait for its type.
  const typed = !snmp || deviceType != null
  // SQL Server is read by the Windows agent, so it is offered on Windows only.
  const dbChoices = Object.entries(DB_ENGINES).filter(([id]) => id !== 'mssql' || os === 'windows')
  const database = !snmp && dbChoices.some(([id]) => id === dbEngine) ? dbEngine : ''
  const noun = snmp ? 'device' : 'server'

  const submit = async (e) => {
    e.preventDefault()
    if (!typed) return
    setSaving(true)
    setError(null)
    try {
      const created = await createServer({
        name: name.trim(),
        address: address.trim(),
        os,
        ...(snmp ? { device_type: deviceType } : {}),
        // Omit the port when it matches the default so the backend keeps
        // ownership of that mapping.
        ...(port.trim() === '' ? {} : { port: Number(port) }),
        // Omitted rather than sent empty when unassigned: the field is
        // optional on the model, and "" would have to be normalised anyway.
        // A network device has none (the API refuses one).
        ...(domain && !snmp ? { domain } : {}),
        // Likewise the role: general is the model's default, and a network
        // device has none to send (the API refuses one).
        ...(role !== 'general' && !snmp ? { role } : {}),
        ...(database ? { databases: [{ engine: database, name: dbName.trim() || null }] } : {}),
      })
      onAdded(created)
    } catch (err) {
      setError(err.message)
      setSaving(false)
    }
  }

  return (
    <Modal title={snmp ? 'Add network device' : 'Add server'} titleId="add-server-title" onClose={onClose}>
      <form className="modal-body" onSubmit={submit}>
        {!deviceSide && (
        <fieldset className="field">
          <legend className="field-label">What it is</legend>
          <div className="os-choices">
            {choices.map((choice) => (
              <label key={choice.id} className={`os-choice ${os === choice.id ? 'selected' : ''}`}>
                <input
                  type="radio"
                  name="os"
                  value={choice.id}
                  checked={os === choice.id}
                  onChange={() => setOs(choice.id)}
                />
                <span className="os-choice-label">{choice.label}</span>
                <span className="os-choice-sub">{choice.exporter}</span>
                {showPorts && <span className="os-choice-sub">:{choice.port}</span>}
              </label>
            ))}
          </div>
        </fieldset>
        )}

        {/* A network device's type, asked before anything else about it:
            it decides what the device is asked over SNMP and what its page
            shows. Changeable later from the device's page. */}
        {snmp && (
          <fieldset className="field" ref={typesRef}>
            <legend className="field-label">Kind of device</legend>
            <div className="type-choices">
              {DEVICE_TYPES.map((t) => (
                <label key={t.key} className={`type-choice${deviceType === t.key ? ' selected' : ''}`}>
                  <input
                    type="radio"
                    name="device-type"
                    value={t.key}
                    checked={deviceType === t.key}
                    onChange={() => setDeviceType(t.key)}
                  />
                  <DeviceTypeIcon type={t.key} className="type-choice-icon" />
                  <span className="type-choice-label">{t.label}</span>
                  <span className="type-choice-hint">{t.hint}</span>
                </label>
              ))}
            </div>
          </fieldset>
        )}

        {snmp && deviceType && <p className="field-hint add-server-needs">{DEVICE_NEEDS}</p>}
        {!snmp && chosen.needs && <p className="field-hint add-server-needs">{chosen.needs}</p>}

        {typed && (
          <>
            <label className="field">
              <span className="field-label">Name</span>
              <input name="server-name"
                ref={nameRef}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={snmp ? `${deviceType}-01` : 'web-server-03'}
                required
                maxLength={64}
              />
              <span className="field-hint">How it appears in the dashboard.</span>
            </label>

            <label className="field">
              <span className="field-label">IP address or hostname</span>
              <input name="address"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                placeholder="10.0.2.13"
                required
                spellCheck={false}
              />
            </label>

            {/* Super admin only. A domain moderator may add a machine but is not
                shown exporter ports anywhere else on the page, and a field that
                both names the default and invites a different one is the loudest
                possible way to name them. Left out, the form sends no port and
                the backend fills in the OS default - which is what the blank
                field did anyway, so nothing is lost but the number. */}
            {showPorts && (
              <label className="field">
                <span className="field-label">{snmp ? 'SNMP port (UDP)' : 'Exporter port'}</span>
                <input name="port"
                  type="number"
                  value={port}
                  onChange={(e) => setPort(e.target.value)}
                  placeholder={String(chosen.port)}
                  min={1}
                  max={65535}
                />
                <span className="field-hint">
                  {snmp
                    ? `Leave blank for SNMP's own port (${chosen.port}).`
                    : `Leave blank for the ${chosen.exporter} default (${chosen.port}).`}
                </span>
              </label>
            )}
          </>
        )}

        {/* Only offered when there is something to pick. A select with one
            disabled-looking option is worse than no select: it implies a
            step was missed. Domains are created from the fleet toolbar. A
            network device has no domain. */}
        {!snmp && domains.length > 0 && (
          <label className="field">
            <span className="field-label">Domain (optional)</span>
            <select name="domain" value={domain} onChange={(e) => setDomain(e.target.value)}>
              <option value="">No domain</option>
              {domains.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
            <span className="field-hint">
              Your own grouping — it becomes a Prometheus label and a filter in the fleet view.
            </span>
          </label>
        )}

        {/* What it is for: the lines its CPU, memory and disk alerts fire at
            come from this (a database server's memory is judged at 95%, not
            80%). A network device is what its type says, so it is not asked. */}
        {!snmp && (
          <label className="field">
            <span className="field-label">Role</span>
            <select name="role" value={role} onChange={(e) => setRole(e.target.value)}>
              {ROLES.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
            </select>
            <span className="field-hint">
              Picks the lines its alerts fire at. They can be tuned per server afterwards.
            </span>
          </label>
        )}

        {/* Optional, and last: most machines run no database UniDash
            watches, and those that do can have one added later from their
            page. Its exporter has to be running on the machine for the
            panel to fill (agents/README.md, "Databases"). Not for a network
            device, which runs nothing of ours. */}
        {!snmp && (
          <div className="field">
            <label className="field-label" htmlFor="add-server-db">
              Database (optional)
            </label>
            <div className="db-add db-add--dialog">
              <select id="add-server-db" name="db-engine" value={database} onChange={(e) => setDbEngine(e.target.value)}>
                <option value="">None</option>
                {dbChoices.map(([id, e]) => (
                  <option key={id} value={id}>
                    {e.label}
                  </option>
                ))}
              </select>
              {database && (
                <input
                  name="db-name"
                  value={dbName}
                  onChange={(e) => setDbName(e.target.value)}
                  placeholder="Name (optional), e.g. orders"
                  maxLength={32}
                  spellCheck={false}
                  aria-label="Database name"
                />
              )}
            </div>
            <span className="field-hint">
              {database
                ? `Watched from inside by ${DB_ENGINES[database].exporter}${
                    database === 'mssql' ? '' : ', once the agent lists it in its agent.json'
                  }. More can be added from the server's page.`
                : 'A database this machine runs, to watch its connections, replication, locks and deadlocks.'}
            </span>
          </div>
        )}

        {typed && (
          <div className="modal-preview">
            {snmp ? (
              <>
                snmp-exporter will ask{' '}
                <code>
                  {address.trim() || '<address>'}
                  {effectivePort === chosen.port ? '' : `:${effectivePort}`}
                </code>{' '}
                over SNMP
              </>
            ) : (
              <>
                Prometheus will scrape{' '}
                <code>
                  {address.trim() || '<address>'}:{effectivePort}/metrics
                </code>
              </>
            )}
          </div>
        )}

        {error && <div className="panel-error modal-error">{error}</div>}

        <div className="modal-actions">
          <button type="button" className="ghost-btn" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button type="submit" className="primary-btn" disabled={saving || !typed || !name.trim() || !address.trim()}>
            {saving ? 'Adding…' : `Add ${noun}`}
          </button>
        </div>
      </form>
    </Modal>
  )
}
