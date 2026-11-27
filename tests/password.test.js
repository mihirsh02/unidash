// The browser's copy of the password rule.
//
// CASES is the same table as backend/tests/test_passwords.py. The two copies of
// the rule exist so the form can answer without a round trip; these two suites
// are what stop them drifting apart. Change one, change the other, or one of
// them goes red.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  MAX_RUN,
  MIN_LENGTH,
  checklist,
  findRepeat,
  findRun,
  generate,
  isAcceptable,
  problems,
} from '../src/lib/password.js'

// [password, acceptable?, why it is in this table]
const CASES = [
  ['Zq4!mWt8', true, 'the minimum: eight characters, all four classes, no runs'],
  ['Tr0ub4dour&3', true, 'long, mixed, no sequential run'],
  ['Nn9$vLtKrm', true, 'a letter appearing twice in different cases is not a repeat run'],
  ['', false, 'empty'],
  ['Aa1!', false, 'too short'],
  ['alllowercase1!', false, 'no upper case'],
  ['ALLUPPERCASE1!', false, 'no lower case'],
  ['NoDigitsHere!!', false, 'no number'],
  ['NoSpecials1234', false, 'no special character, and a digit run'],
  ['Abc!2345xY', false, "'abc' walks the alphabet"],
  ['Zq4!mWt8123', false, "'123' walks the digits"],
  ['Qwe4!mWt8', false, "'qwe' walks the top keyboard row"],
  ['Asd4!mWt8', false, "'asd' walks the home row"],
  ['Zxc4!mWt8', false, "'zxc' walks the bottom row"],
  ['Cba4!mWt8', false, 'backwards along the alphabet counts too'],
  ['Zq4!mWt321', false, 'backwards along the digits counts too'],
  ['Aaa4!mWt8', false, 'the same character three times'],
  ['asd@1234', false, 'the development password this policy was written to reject'],
]

test('the policy table matches the backend', () => {
  for (const [password, acceptable, why] of CASES) {
    assert.equal(
      isAcceptable(password),
      acceptable,
      `${JSON.stringify(password)} should be ${acceptable ? 'accepted' : 'refused'} because ${why}; ` +
        `problems were ${JSON.stringify(problems(password))}`
    )
  }
})

test('every failure is reported at once, not one at a time', () => {
  const found = problems('abc')
  assert.ok(found.length >= 3, JSON.stringify(found))
  assert.ok(found.some((p) => p.includes('At least')), JSON.stringify(found))
  assert.ok(found.some((p) => p.includes('upper-case')), JSON.stringify(found))
  assert.ok(found.some((p) => p.includes('special')), JSON.stringify(found))
})

test('runs are found case-insensitively and in both directions', () => {
  assert.equal(findRun('xxAbCyy'), 'abc')
  assert.equal(findRun('Cba4!mWt8'), 'cba')
  assert.equal(findRun('Qwe4!mWt8'), 'qwe')
})

test('two in a row is allowed; the rule is MORE than two', () => {
  assert.equal(findRun('Zq4!mWab'), null)
  assert.equal(findRepeat('Zq4!mWtt'), null)
  assert.equal(MAX_RUN, 2)
})

test('a run needs three characters to exist at all', () => {
  assert.equal(findRun('ab'), null)
  assert.equal(findRun('12'), null)
})

test('a repeat reports what it found', () => {
  assert.equal(findRepeat('Zq4!mWttt'), 'ttt')
})

test('the checklist always has every requirement, met or not', () => {
  const empty = checklist('')
  const good = checklist('Zq4!mWt8')
  assert.equal(empty.length, good.length, 'the list must not grow and shrink as you type')
  assert.ok(good.every((item) => item.met), JSON.stringify(good.filter((i) => !i.met)))
  assert.ok(empty.some((item) => !item.met))
})

test('the checklist says which run it objected to', () => {
  const run = checklist('Abc!2345xY').find((item) => item.id === 'run')
  assert.equal(run.met, false)
  assert.match(run.detail, /abc/)
})

test('generated passwords always satisfy the policy', () => {
  for (let i = 0; i < 500; i += 1) {
    const produced = generate()
    assert.ok(
      isAcceptable(produced),
      `generator produced ${JSON.stringify(produced)}, which its own policy refuses: ` +
        JSON.stringify(problems(produced))
    )
  }
})

test('generated passwords are not repeated', () => {
  const seen = new Set()
  for (let i = 0; i < 200; i += 1) seen.add(generate())
  assert.equal(seen.size, 200, 'a generator handing out the same secret twice is not a generator')
})

test('generate clamps its length', () => {
  for (const [asked, expected] of [
    [8, 8],
    [20, 20],
    [64, 64],
    [4, MIN_LENGTH],
    [500, 64],
  ]) {
    assert.equal(generate(asked).length, expected, `asked for ${asked}`)
  }
})
