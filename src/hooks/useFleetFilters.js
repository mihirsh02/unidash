import { useCallback, useMemo, useState } from 'react'
import { isGroupOption, isSortOption } from '../config'
import {
  filterByDomain,
  filterByStatus,
  filterServers,
  filterUnhealthy,
  groupServers,
  sortServers,
} from '../lib/fleet'
import useStoredState from './useStoredState'

/**
 * The list controls for the fleet grid, and what they leave visible.
 *
 * Owned above the view rather than inside FleetOverview so they survive a
 * trip into a server detail page and back. Order and grouping outlive a
 * reload too - whoever leaves the wall on "CPU load" wants it that way
 * tomorrow.
 *
 * Search and the unhealthy filter are deliberately not stored: both hide
 * servers, and a monitoring wall that quietly comes back filtered is how a
 * down machine goes unnoticed. The status and domain filters are session-only
 * for the same reason.
 *
 * Two derived lists come out. `visible` is what the grid draws, filtered then
 * sorted; `shown` is the same machines in the order the grid draws them, with
 * grouping folded in - a group is an ordering once its headings are gone -
 * and it is what every panel under the grid lists, so a search or a filter
 * narrows the whole page rather than just the cards.
 *
 * Each side of the dashboard has its own (lib/side.js): the network side
 * keeps its order under keys of its own, so sorting the devices by name does
 * not re-sort the servers - and vets it against its own orders (`isSort`,
 * config.js NETWORK_SORT_OPTIONS), which are its columns' and not the servers'.
 */
export default function useFleetFilters(
  fleet,
  domains,
  { sortKey = 'sortBy', groupKey = 'groupBy', isSort = isSortOption } = {}
) {
  const [search, setSearch] = useState('')
  const [sortBy, setSortBy] = useStoredState(sortKey, 'status', isSort)
  const [groupBy, setGroupBy] = useStoredState(groupKey, 'none', isGroupOption)
  const [unhealthyOnly, setUnhealthyOnly] = useState(false)
  // 'all', or one of up / down / unknown — driven by the rail's Fleet status
  // rollup.
  const [statusFilter, setStatusFilter] = useState('all')
  // 'all', 'none', or a domain id.
  const [domainFilter, setDomainFilter] = useState('all')

  const visible = useMemo(
    () =>
      sortServers(
        filterByDomain(
          filterByStatus(
            filterUnhealthy(filterServers(fleet, search, domains), unhealthyOnly),
            statusFilter
          ),
          domainFilter
        ),
        sortBy
      ),
    [fleet, search, domains, unhealthyOnly, statusFilter, domainFilter, sortBy]
  )

  // Grouped once here, for the grid's headings and for `shown`.
  const groups = useMemo(() => groupServers(visible, groupBy, domains), [visible, groupBy, domains])
  const shown = useMemo(() => groups.flatMap((g) => g.servers), [groups])

  const clearFilters = useCallback(() => {
    setSearch('')
    setUnhealthyOnly(false)
    setStatusFilter('all')
    setDomainFilter('all')
  }, [])

  // Picking a status also clears "Only unhealthy": the two overlap, and
  // leaving both on lets "Healthy" resolve to a guaranteed-empty grid. What
  // else picking a status does - returning to the grid - is the shell's
  // decision, made in App where the view lives.
  const chooseStatus = useCallback((status) => {
    setStatusFilter(status)
    setUnhealthyOnly(false)
  }, [])

  return {
    search,
    setSearch,
    sortBy,
    setSortBy,
    groupBy,
    setGroupBy,
    unhealthyOnly,
    setUnhealthyOnly,
    statusFilter,
    chooseStatus,
    domainFilter,
    setDomainFilter,
    visible,
    groups,
    shown,
    clearFilters,
  }
}
