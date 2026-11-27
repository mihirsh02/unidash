// ---------------------------------------------------------------------------
// Agent enrolment codes, as the dashboard presents them
// ---------------------------------------------------------------------------
// An enrolment code is a single-use secret an administrator issues so that a
// machine can install the agent and enrol itself: the Windows installer takes
// it as ENROLL_CODE, the Linux one as UNIDASH_ENROLL_CODE. The requests are in
// lib/inventory.js with the rest of the API; this is the vocabulary around
// them - the bounds the API enforces and the words the dialog uses.
// ---------------------------------------------------------------------------

/** How long a code may live, in minutes, as the API bounds it. */
const TTL_MIN = 1
const TTL_MAX = 1440
export const TTL_DEFAULT = 60
export const NOTE_MAX = 120

/** The lifetimes the dialog offers: all inside the API's 1..1440. */
export const TTL_CHOICES = [
  { minutes: 15, label: '15 minutes' },
  { minutes: 60, label: '1 hour' },
  { minutes: 240, label: '4 hours' },
  { minutes: 1440, label: '24 hours' },
]

/** A lifetime the API will accept: whole minutes, inside its bounds. */
export const clampTtl = (minutes) =>
  Math.min(TTL_MAX, Math.max(TTL_MIN, Math.round(Number(minutes) || TTL_DEFAULT)))

export const STATE_TEXT = {
  active: 'Active',
  used: 'Used',
  expired: 'Expired',
  revoked: 'Revoked',
}

/** Only a code that could still be used is worth revoking. */
export const isRevocable = (code) => code?.state === 'active'
