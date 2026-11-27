// ---------------------------------------------------------------------------
// Which UniDash agent a machine runs, against the one the API ships
// ---------------------------------------------------------------------------
// Every agent reports its AGENT_VERSION when it announces, and the API keeps
// it on the row (`agent_version`). The API also knows the version it ships
// for each OS - it reads it out of the scripts in its own image - and says so
// at /api/agent/version. This is the comparison between the two, as the
// server page shows it, kept out of the component so it is tested alone.
// ---------------------------------------------------------------------------

/**
 * What to say about a machine's agent, or null for a row with no agent that
 * has ever reported a version (added by hand, an SNMP device, an agent from
 * before versions).
 *
 * @param server   the inventory row: os, agent_version, agent_update_requested
 * @param shipped  { windows: '2026.09.26', linux: '2026.09.26' }, or null while
 *                 it is not known (not asked yet, or refused)
 * @returns {{ version, text, detail, current, canUpdate, requested } | null}
 *   text       "Agent 2026.09.26 (current)"; `detail` is the same without
 *              the word "Agent", for a row already labelled with it
 *   current    true / false against the shipped version; null when unknown
 *   canUpdate  whether an "Update agent" request makes sense: a different
 *              version is shipped and none has been asked for yet
 */
export function agentStatus(server, shipped) {
  const version = server?.agent_version
  if (!version) return null
  const latest = shipped?.[server.os] || null
  const requested = Boolean(server.agent_update_requested)
  const said = (detail, rest) => ({ version, detail, text: `Agent ${detail}`, ...rest })
  if (!latest) return said(version, { current: null, canUpdate: false, requested })
  if (version === latest) return said(`${version} (current)`, { current: true, canUpdate: false, requested: false })
  // "Requested", not "updating": the host may refuse (AUTO_UPDATE=0), and
  // the page cannot know that until the version it reports changes.
  return said(requested ? `${version}, update to ${latest} requested` : `${version}, update available (${latest})`, {
    current: false,
    canUpdate: !requested,
    requested,
  })
}
