import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SessionIds } from '../src/session-ids.ts'

test('resolves the real session behind a derived provider session id', () => {
  const ids = new SessionIds()
  const signal = new AbortController().signal
  ids.bind(signal, 'session-3f2a')
  assert.equal(ids.of({ sessionId: 'h:session:9d1c4b', signal }), 'session-3f2a')
})

test('remembers a derived id so the same rewrite resolves without the turn signal', () => {
  const ids = new SessionIds()
  const signal = new AbortController().signal
  ids.bind(signal, 'session-3f2a')
  assert.equal(ids.of({ sessionId: 'h:session:9d1c4b', signal }), 'session-3f2a')
  assert.equal(ids.of({ sessionId: 'h:session:9d1c4b' }), 'session-3f2a')
  assert.equal(ids.of({ sessionId: 'h:session:9d1c4b', signal: new AbortController().signal }), 'session-3f2a')
})

test('keeps a real provider session id when no turn bound it', () => {
  const ids = new SessionIds()
  assert.equal(ids.of({ sessionId: 'session-3f2a', signal: new AbortController().signal }), 'session-3f2a')
  assert.equal(ids.of({ sessionId: 'f0c892c9-0359-45e2-afa2-14bd4615f986' }), 'f0c892c9-0359-45e2-afa2-14bd4615f986')
})

test('declines a derived session id it cannot resolve, and never invents one', () => {
  const ids = new SessionIds()
  assert.equal(ids.of({ sessionId: 'h:session:9d1c4b', signal: new AbortController().signal }), undefined)
  assert.equal(ids.of({ sessionId: 'h:session:9d1c4b' }), undefined)
  assert.equal(ids.of(undefined), undefined)
  ids.bind(undefined, 'session-3f2a')
  assert.equal(ids.of({ sessionId: 'h:session:9d1c4b', signal: new AbortController().signal }), undefined)
})

test('two sessions keep their own aliases when their turns interleave', () => {
  const ids = new SessionIds()
  const first = new AbortController().signal
  const second = new AbortController().signal
  ids.bind(first, 'session-a')
  ids.bind(second, 'session-b')
  assert.equal(ids.of({ sessionId: 'h:session:a', signal: first }), 'session-a')
  assert.equal(ids.of({ sessionId: 'h:session:b', signal: second }), 'session-b')
  assert.equal(ids.of({ sessionId: 'h:session:a' }), 'session-a')
  assert.equal(ids.of({ sessionId: 'h:session:b' }), 'session-b')
})
