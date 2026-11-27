import { useState } from 'react'

import { NETWORK_SORT_OPTIONS, SORT_OPTIONS } from '../config'
import GatedAction from './GatedAction'
import useAuth from '../hooks/useAuth'
import { SEARCH_ID } from '../lib/shortcuts'
import { SearchIcon, SlidersIcon, TagIcon } from './Icons'

/**
 * List controls for the fleet grid: search, order, grouping, and the one
 * filter worth having permanently to hand.
 *
 * Lives in the top bar's lower row rather than above the cards, so the grid
 * starts at the top of the page and the controls sit in the same place on
 * every visit — including when a filter has narrowed the grid to nothing,
 * which is exactly when they are needed and exactly when a toolbar attached
 * to the grid would have scrolled away with it.
 */
export default function FleetToolbar({
  search,
  onSearchChange,
  sortBy,
  onSortChange,
  unhealthyOnly,
  onUnhealthyToggle,
  domains,
  domainFilter,
  onDomainFilter,
  onManageDomains,
  // The network side's toolbar: devices have no domain, and the Devices
  // panel is already sectioned by type, so neither control is offered; and
  // its orders are its own columns' (NETWORK_SORT_OPTIONS), not the servers'.
  network = false,
}) {
  const { canWrite } = useAuth()

  // Only ever visible below 700px, where the five controls are collapsed.
  const [filtersOpen, setFiltersOpen] = useState(false)

  // What the button's badge counts is what is HIDING machines, not what
  // is merely set: sort and grouping rearrange the grid, they never take
  // anything out of it, so a badge for them would be a warning about
  // nothing. Domain and Only unhealthy do remove rows, and those are the
  // two worth noticing from behind a closed panel.
  const narrowing = (domainFilter === 'all' ? 0 : 1) + (unhealthyOnly ? 1 : 0)

  return (
    <div className="fleet-toolbar">
      <label className="search-field toolbar-search">
        <SearchIcon />
        <input name="search"
          id={SEARCH_ID}
          type="search"
          value={search}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder="Search name, IP, OS…"
          aria-label="Search servers"
          // The shortcuts, said where they would be looked for; the "?"
          // dialog lists the rest.
          title="Search servers. Press / to come here from anywhere, Ctrl K or ⌘ K for the command palette"
        />
      </label>

      <button
        type="button"
        className="toolbar-filters-toggle"
        onClick={() => setFiltersOpen((open) => !open)}
        aria-expanded={filtersOpen}
        aria-controls="fleet-filters"
      >
        <SlidersIcon />
        Filters
        {narrowing > 0 && <span className="filters-count">{narrowing}</span>}
      </button>

      <div className="toolbar-filters" id="fleet-filters" data-open={filtersOpen ? 'yes' : 'no'}>
      {/* Domain sits next to search because it is the other way of saying
          "these ones": search narrows by what a machine is called, domain by
          what it is for. The manage button is here rather than in a settings
          page so the list can be created at the moment it is missed. */}
      {!network && (
        <>
          <label className="control control--domain">
            <span className="control-label">Domain</span>
            <select name="domain"
              value={domainFilter}
              onChange={(e) => onDomainFilter(e.target.value)}
              aria-label="Filter by domain"
            >
              <option value="all">All domains</option>
              {domains.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
              {/* Only offered once there is a domain to be outside of. */}
              {domains.length > 0 && <option value="none">No domain</option>}
            </select>
          </label>

          <GatedAction gated={!canWrite}>
            <button
              type="button"
              className="icon-btn toolbar-domains"
              onClick={onManageDomains}
              title="Manage domains"
              aria-label="Manage domains"
            >
              <TagIcon />
            </button>
          </GatedAction>
        </>
      )}

      <label className="control">
        <span className="control-label">Sort</span>
        <select name="sort"
          value={sortBy}
          onChange={(e) => onSortChange(e.target.value)}
          aria-label={network ? 'Sort devices by' : 'Sort servers by'}
        >
          {(network ? NETWORK_SORT_OPTIONS : SORT_OPTIONS).map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      </label>

      <label className="checkbox-field">
        <input name="unhealthy-only"
          type="checkbox"
          checked={unhealthyOnly}
          onChange={(e) => onUnhealthyToggle(e.target.checked)}
        />
        <span>Only unhealthy</span>
      </label>

      </div>

    </div>
  )
}
