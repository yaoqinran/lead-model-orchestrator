import assert from 'node:assert/strict'
import { test } from 'node:test'
import { requireWritable } from '../src/turn-guard.ts'

test('refuses both write paths on a turn the user asked to keep read-only', () => {
  assert.throws(() => requireWritable({ preview: true }), /LMO_PREVIEW_ONLY/)
})

test('admits an ordinary turn', () => {
  assert.doesNotThrow(() => requireWritable({ preview: false }))
})
