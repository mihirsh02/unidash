// ---------------------------------------------------------------------------
// The fetch plumbing every API client in lib/ shares
// ---------------------------------------------------------------------------
// Each client keeps its own error class and its own reading of a failed
// response; what they all did the same way lives here.
// ---------------------------------------------------------------------------

import { BACKGROUND_HEADER } from './background.js'

export const ACCEPT_JSON = { Accept: 'application/json' }
export const JSON_HEADERS = { 'Content-Type': 'application/json', ...ACCEPT_JSON }

// After a 429 the page's own polls wait out the API's Retry-After instead of
// each failing and blanking its panel. A skipped poll is an abort, which every
// caller already reads as "keep what you have".
let pausedUntil = 0
const skipped = () => new DOMException('Paused after a rate limit', 'AbortError')

/**
 * fetch, with a network failure turned into the caller's own error. An abort
 * is passed through untouched: it means a newer request superseded this one,
 * which is not a failure.
 *
 * @param unreachable  (err) -> the Error to throw when nothing answered
 */
export async function send(url, init, unreachable) {
  const background = !!init?.headers?.[BACKGROUND_HEADER]
  if (background && Date.now() < pausedUntil) throw skipped()
  let response
  try {
    response = await fetch(url, init)
  } catch (err) {
    if (err.name === 'AbortError') throw err
    throw unreachable(err)
  }
  if (response.status === 429 && background) {
    pausedUntil = Date.now() + (Number(response.headers.get('Retry-After')) || 30) * 1000
    throw skipped()
  }
  return response
}

/** For tests: forget a pause. */
export function resetRatePause() {
  pausedUntil = 0
}

/** The body as JSON, or null when there is none or it does not parse. */
export async function jsonOrNull(response) {
  try {
    return await response.json()
  } catch {
    return null
  }
}

/** A same-origin URL for `path`, with `params` as its query string. */
export function urlWith(path, params) {
  const url = new URL(path, window.location.origin)
  Object.entries(params || {}).forEach(([key, value]) => {
    url.searchParams.set(key, String(value))
  })
  return url
}
