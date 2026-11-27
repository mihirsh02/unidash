import { test } from 'node:test'
import assert from 'node:assert/strict'
import { heightOf, withHeight } from '../src/lib/board.js'
import { sanitizeLayout } from '../src/lib/views.js'

test('a panel takes a height, M (the default) is not saved, and an unknown one is ignored', () => {
  const tall = withHeight({ servers: { span: 3 } }, 'servers', 'l')
  assert.deepEqual(tall, { servers: { span: 3, height: 'l' } })
  assert.equal(heightOf(tall, 'servers'), 'l')
  assert.deepEqual(withHeight(tall, 'servers', 'm'), { servers: { span: 3 } })
  assert.equal(withHeight(tall, 'servers', 'huge'), tall)
  assert.equal(heightOf({}, 'servers'), 'm')
  assert.deepEqual(sanitizeLayout({ a: { height: 'l' }, b: { height: 'x' } }, [3]), { a: { height: 'l' }, b: {} })
})
