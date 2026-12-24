import assert from 'node:assert/strict'
import { test } from 'node:test'
import { report } from './agent-review.mjs'

const finding = {
  severity: 'blocking',
  file: 'a.ts',
  line: 3,
  problem: 'Loses data',
}

test('passes a finished review without blocking findings', () => {
  const minor = { ...finding, severity: 'minor' }
  const { ok, body } = report(
    JSON.stringify({ summary: 'Fine', findings: [minor] })
  )
  assert.equal(ok, true)
  assert.match(body, /Fine/)
  assert.match(body, /a\.ts:3/)
})

test('fails on a blocking finding', () => {
  const output = JSON.stringify({ summary: 'Hm', findings: [finding] })
  assert.equal(report(output).ok, false)
})

test('no usable review is a failure, not a pass', () => {
  for (const output of ['', undefined, 'nope', '{}', '{"summary":"x"}']) {
    assert.throws(() => report(output))
  }
})

test('the posted text cannot mention people', () => {
  const output = JSON.stringify({ summary: 'ask @alice', findings: [] })
  assert.doesNotMatch(report(output).body, /@alice/)
})
