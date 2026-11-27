import { test } from 'node:test'
import assert from 'node:assert/strict'
import { groupSessions } from '../src/lib/activity.js'

const ev = (id, at, kind, extra = {}) => ({ id, at: `2026-10-29T${at}:00Z`, kind, user: 'amit', source: '10.0.0.5', ...extra })

test('a sign-in, what was done in it and its sign-out are one session, newest session first', () => {
  const { sessions, failed } = groupSessions([
    ev(1, '08:00', 'login', { session: 'a' }),
    ev(2, '08:05', 'command', { session: 'a', detail: 'df -h' }),
    ev(3, '08:06', 'elevation'),
    ev(4, '08:30', 'logout', { session: 'a' }),
    ev(5, '09:00', 'login', { user: 'bob', source: '10.0.0.9' }),
    ev(6, '09:01', 'command', { user: 'bob', source: '10.0.0.9' }),
    ev(7, '09:02', 'failed_login', { user: 'root', source: '10.0.0.88' }),
    ev(8, '09:03', 'failed_login', { user: 'root', source: '10.0.0.88' }),
  ])
  assert.deepEqual(sessions.map((s) => [s.user, s.events.length, s.end != null, s.commands, s.elevations]), [
    ['bob', 2, false, 1, 0],
    ['amit', 4, true, 1, 1],
  ])
  assert.deepEqual(failed.map((f) => [f.user, f.times.length]), [['root', 2]])
})

test('a command whose sign-in was not read starts a session with no start', () => {
  const { sessions } = groupSessions([ev(1, '07:00', 'command')])
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].start, null)
})

test('an event naming a session never joins another of the same user, even when its sign-in was not read', () => {
  const { sessions } = groupSessions([
    ev(1, '08:00', 'login', { session: 'a' }),
    ev(2, '08:05', 'command', { session: 'b' }),
    ev(3, '08:06', 'command', { session: 'a' }),
    ev(4, '08:07', 'command', { session: 'b' }),
  ])
  const by = Object.fromEntries(sessions.map((s) => [s.session, s]))
  assert.equal(sessions.length, 2)
  assert.deepEqual(by.a.events.map((e) => e.id), [1, 3])
  assert.deepEqual(by.b.events.map((e) => e.id), [2, 4])
  assert.equal(by.b.start, null)
})
