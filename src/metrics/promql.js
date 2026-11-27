// ---------------------------------------------------------------------------
// PromQL building blocks
// ---------------------------------------------------------------------------
// What every dialect (linux.js, windows.js, network.js) writes its queries
// with: escaping a value into a selector, scoping a query to one machine, and
// the aggregations that count a machine once however many addresses it is
// scraped at. metrics.js re-exports the public ones; nothing here knows which
// exporter a series came from.
// ---------------------------------------------------------------------------

/**
 * Make a value safe inside a PromQL string literal: `"..."`.
 *
 * PromQL label values follow Go string-literal escaping, so a backslash, a
 * double quote or a newline in the value would otherwise end the literal
 * early and either break the query or - with a value that came from an
 * inventory field someone typed - change what it matches. Server ids are
 * hex today and nothing here contains a quote, but a selector builder that
 * is only safe for the values it happens to be given is a bug waiting for a
 * new label.
 */
export function escapeLabel(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
}

/**
 * Make a value match itself, and only itself, inside a PromQL regex matcher.
 *
 * For `=~"a|b|c"` alternations built from a list of ids: each id is escaped
 * so a `.` or a `+` in one cannot widen the match. Apply escapeLabel on top -
 * the regex still sits inside a string literal.
 */
export function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Render a Prometheus selector: `name{k="v",j!~"re"}`.
 *
 * A label value may be a plain string (equality) or a [operator, value] pair
 * for the other three matchers, which is how the Windows disk queries exclude
 * unlettered system volumes. Values are escaped for the string literal; the
 * regex matchers' patterns are written here as patterns on purpose, so only
 * the literal-breaking characters are touched, never the regex ones.
 */
export function selector(name, labels = {}) {
  const parts = Object.entries(labels)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([key, value]) => {
      const [op, val] = Array.isArray(value) ? value : ['=', value]
      return `${key}${op}"${escapeLabel(val)}"`
    })
  return parts.length ? `${name}{${parts.join(',')}}` : name
}

/**
 * The labels that scope a query to one machine, as seen through ONE address.
 *
 * A machine reachable at two addresses at once (wired and Wi-Fi) is scraped at
 * both, and every series then exists twice - two "AppXSvc not running" rows,
 * two of each disk. By server id alone that doubles everything; so when the
 * fleet knows the machine's active address (the one answering, or for a down
 * machine the one it last answered at) the query is narrowed to that address,
 * on any port, since one address may carry more than one exporter.
 */
export function scopeFor(server) {
  const scope = { server_id: server.id }
  const address = server.activeAddress
  if (address) {
    const a = escapeRegex(address)
    scope.instance = ['=~', `${a}(:[0-9]+)?|\\[${a}\\](:[0-9]+)?`]
  }
  return scope
}

/**
 * The labels that scope a RANGE query to one machine: its id, and nothing
 * narrower.
 *
 * scopeFor's one-address narrowing is right for a value at one instant and
 * wrong for a history. A laptop that moved from the office LAN to home Wi-Fi
 * an hour ago has its first hours under the old address and the last hour
 * under the new one; scoped to today's address, its charts started an hour
 * ago and everything before the move was simply gone. By id alone the whole
 * history is there - and the duplicate a machine answering at two addresses
 * at once produces is folded away by foldAddresses, which is why this is
 * never used without it.
 */
export function historyScopeFor(server) {
  return { server_id: server.id }
}

/**
 * One series per machine however many addresses it was scraped at: the whole
 * expression, taken per address, then the larger of the copies. Folding the
 * OUTSIDE rather than each selector is what keeps a ratio honest - in
 * `used / total` both sides still carry `instance`, so each address divides
 * its own numbers before the copies meet, and the labels on the two sides
 * match exactly as they did before.
 */
export const foldAddresses = (expr) => `max without (instance) (${expr})`

export const RATE = '[5m]'

// --- One machine, several addresses -----------------------------------------
//
// Prometheus scrapes every address a server is known at - that is how the
// Addresses panel can say which one answers. A machine reachable at two of
// them is therefore scraped twice, and publishes every series twice: identical
// in every label but `instance`.
//
// Roles that aggregate `by (server_id, ...)` with max or avg collapse that
// already, because taking the larger of two identical numbers gives the
// number. Three kinds do not:
//
//   * one row per item (a sensor, an update, a unit) listed each item twice
//   * `count by (...)` counted each item twice, so one pending update read as
//     two - a wrong number, not just a repeated row
//   * `sum by (...)` ADDED the two copies. This is the one that hid the
//     longest, because a doubled figure is still a plausible figure: a laptop
//     answering at two addresses reported 8 cores and 16 threads (it has 4 and
//     8) and a 510GB disk (it has 255GB). Nothing looked broken; the specs
//     were simply twice the machine.
//
// Collapsing on `instance` fixes the first two. `without` rather than `by`
// because every other label has to survive: the row's own identity (sensor,
// title, name) is carried in those labels and the panels read them.
//
// TargetsPanel deliberately does NOT use this - per-address is the question
// it exists to answer.
export const perMachine = (expr) => `max without (instance) (${expr})`

/**
 * A sum that counts each machine once, however many addresses answer for it.
 *
 * `sum by (server_id) (x)` over a machine scraped at two addresses adds both
 * copies of every series. Summing per address FIRST and then taking the larger
 * of the identical totals gives the machine's real figure - and `max`, not
 * another sum, is what makes the second address free rather than doubling.
 *
 * `by` is the grouping the caller wanted; `instance` is added to the inner sum
 * and dropped again by the outer max, so the result has exactly the labels the
 * plain `sum by (...)` would have had.
 */
/**
 * The per-second sum of several counters, series by series. `a + b` would drop
 * a NIC (or disk) missing one of them; each rate is tagged with its counter
 * instead, so `or` keeps them all, and the tag is summed away.
 */
export const sumRates = (names, f) =>
  `sum without (counter) (${names
    .map((n) => `label_replace(rate(${selector(n, f)}${RATE}), "counter", "${n}", "", "")`)
    .join(' or ')})`

export const sumPerMachine = (expr, by = 'server_id') =>
  `max by (${by}) (sum by (${by}, instance) (${expr}))`

/** How many items a machine has, each counted once however many addresses list it. */
export const countPerMachine = (expr) => `count by (server_id) (${perMachine(expr)})`

// --- Boot ------------------------------------------------------------------
// One series answers two questions: the moment a machine came up, and how long
// it has been up since. Written as one selector per dialect with the
// arithmetic applied on top, so a metric rename or an added filter cannot
// leave `bootTime` and `uptime` disagreeing about the same host.
export const since = (expr) => `time() - ${expr}`

// --- Temperatures -----------------------------------------------------------
//
// Neither exporter knows which *part* a sensor belongs to: node_exporter's
// hwmon collector gives chip names (`coretemp`, `nvme`, `drivetemp`) and
// windows_exporter gives ACPI zone paths, and both were measured as among the
// most expensive collectors on this fleet. So a small script on each host
// reads the sensors, classifies them, and publishes one metric through the
// textfile collector - the same shape on both operating systems:
//
//   unidash_temperature_celsius{kind="cpu|gpu|memory|ssd|hdd", sensor="..."}
//
// See textfile/linux/unidash-agent.sh and textfile/windows/unidash-agent.ps1.
const TEMPERATURES = 'unidash_temperature_celsius'

// Readings only. The Windows agent publishes limits and sensor attributes
// through the same LibreHardwareMonitor sensor type as measurements - a DIMM's
// "Thermal Sensor Critical High Limit" is a constant 85, and "Temperature
// Sensor Resolution" is the 0.2° granularity of the sensor rather than a
// temperature - so the hottest memory sensor on such a host reads 85°C for
// ever while the DIMM sits at 48.
//
// textfile/windows/unidash-agent.ps1 drops them at source now. This stays
// because agents are updated host by host, and a machine nobody has visited
// yet should still show the truth. (Linux needs no equivalent: the kernel
// keeps readings in temp*_input and limits in temp*_crit, and the agent only
// ever reads the former.)
const READINGS_ONLY = { sensor: ['!~', '.*(Limit|Resolution|Threshold).*'] }
export const temps = (f = {}) => selector(TEMPERATURES, { ...READINGS_ONLY, ...f })
