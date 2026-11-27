// ---------------------------------------------------------------------------
// The password rule, as the dashboard sees it.
// ---------------------------------------------------------------------------
// A deliberate second copy of backend/app/passwords.py. The browser needs it to
// tell you what is still missing while you type, and to generate a password
// that passes - neither of which is worth a round trip per keystroke.
//
// The backend copy is the one that DECIDES. If these two ever disagree the
// server wins, and the form will show a 422 it did not predict. That is the
// right failure: a client-side rule that is authoritative is a rule anyone can
// edit with devtools. tests/password.test.js and backend/tests/test_passwords.py
// assert the same table of cases, so a change to one that is not mirrored in
// the other fails a suite rather than shipping quietly.
//
// Generation happens HERE rather than on the server on purpose: a generated
// password should not exist in a response body, a proxy buffer or an access
// log before the person has even decided to use it.
// ---------------------------------------------------------------------------

export const MIN_LENGTH = 8
export const MAX_RUN = 2

const SPECIALS = '!@#$%^&*()-_=+[]{};:,.?/~'
const LOWER = 'abcdefghijklmnopqrstuvwxyz'
const UPPER = LOWER.toUpperCase()
const DIGITS = '0123456789'

// The alphabet, the digits and the three QWERTY rows: the tracks a hand slides
// along without choosing anything. Must match _TRACKS in passwords.py.
const TRACKS = [LOWER, DIGITS, 'qwertyuiop', 'asdfghjkl', 'zxcvbnm']

const reverse = (s) => s.split('').reverse().join('')

/** NFKC, so a password is judged as it is displayed - as the backend does. */
const normalise = (value) => String(value ?? '').normalize('NFKC')

/** The first run of MAX_RUN+1 characters stepping along a track, or null. */
export function findRun(password) {
  const low = normalise(password).toLowerCase()
  if (low.length <= MAX_RUN) return null
  for (const track of TRACKS) {
    for (const line of [track, reverse(track)]) {
      for (let i = 0; i <= line.length - (MAX_RUN + 1); i += 1) {
        const chunk = line.slice(i, i + MAX_RUN + 1)
        if (low.includes(chunk)) return chunk
      }
    }
  }
  return null
}

/** The first character repeated more than MAX_RUN times, or null. */
export function findRepeat(password) {
  const low = normalise(password).toLowerCase()
  let run = 1
  for (let i = 1; i < low.length; i += 1) {
    if (low[i] === low[i - 1]) {
      run += 1
      if (run > MAX_RUN) return low[i].repeat(run)
    } else {
      run = 1
    }
  }
  return null
}

/**
 * The rule as a checklist, so the form can show what is done and what is not.
 *
 * Every requirement is always present with a `met` flag, rather than only the
 * failures: a list that grows and shrinks as you type is harder to read than
 * one that stays put and ticks.
 */
export function checklist(password) {
  const text = normalise(password)
  const run = findRun(text)
  const repeat = findRepeat(text)
  return [
    { id: 'length', label: `At least ${MIN_LENGTH} characters`, met: text.length >= MIN_LENGTH },
    { id: 'lower', label: 'A lower-case letter', met: /\p{Ll}/u.test(text) },
    { id: 'upper', label: 'An upper-case letter', met: /\p{Lu}/u.test(text) },
    { id: 'digit', label: 'A number', met: /\p{Nd}/u.test(text) },
    {
      id: 'special',
      label: 'A special character',
      met: text.split('').some((c) => SPECIALS.includes(c)),
    },
    {
      id: 'run',
      label: `No ${MAX_RUN + 1} characters in a row from the alphabet, the digits or a keyboard row`,
      met: text.length > 0 && !run,
      detail: run ? `contains "${run}"` : '',
    },
    {
      id: 'repeat',
      label: `No character ${MAX_RUN + 1} times in a row`,
      met: text.length > 0 && !repeat,
      detail: repeat ? `contains "${repeat}"` : '',
    },
  ]
}

/** Everything wrong with this password, as short phrases. */
export function problems(password) {
  return checklist(password)
    .filter((item) => !item.met)
    .map((item) => (item.detail ? `${item.label} (${item.detail})` : item.label))
}

export const isAcceptable = (password) => problems(password).length === 0

/**
 * A password that satisfies the rule.
 *
 * `crypto.getRandomValues`, never `Math.random`: the latter is not a source of
 * secrets in any browser, and a generated password is exactly a secret.
 *
 * The modulo bias from `% alphabet.length` is discarded by redrawing any byte
 * that falls in the short final bucket, rather than being waved away - it is a
 * few extra bytes and it keeps every character uniformly likely.
 *
 * One character from each required class first, then the rest from all of
 * them, then a shuffle, then a check - the same shape as the Python version,
 * and for the same reason: a generator that can emit a password its own rule
 * rejects is a bug nobody sees until a user hits it.
 */
export function generate(length = 20) {
  const size = Math.max(MIN_LENGTH, Math.min(Math.floor(length) || 20, 64))
  const alphabet = LOWER + UPPER + DIGITS + SPECIALS

  const pick = (chars) => {
    const limit = 256 - (256 % chars.length)
    const buf = new Uint8Array(1)
    for (;;) {
      crypto.getRandomValues(buf)
      if (buf[0] < limit) return chars[buf[0] % chars.length]
    }
  }

  for (let attempt = 0; attempt < 200; attempt += 1) {
    const chars = [pick(LOWER), pick(UPPER), pick(DIGITS), pick(SPECIALS)]
    while (chars.length < size) chars.push(pick(alphabet))
    for (let i = chars.length - 1; i > 0; i -= 1) {
      const j = randomBelow(i + 1)
      ;[chars[i], chars[j]] = [chars[j], chars[i]]
    }
    const candidate = chars.join('')
    if (isAcceptable(candidate)) return candidate
  }
  throw new Error('could not generate a password meeting the policy')
}

/** A uniform integer in [0, n), without modulo bias. */
function randomBelow(n) {
  const limit = 256 - (256 % n)
  const buf = new Uint8Array(1)
  for (;;) {
    crypto.getRandomValues(buf)
    if (buf[0] < limit) return buf[0] % n
  }
}
