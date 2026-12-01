import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findReplacementVersion } from '../connection-version.js'

const installed = [2, 3000, 1043857760]
const newer = [2, 3000, 1050000000]

test('405 recovery accepts a different version from the live endpoint', async () => {
  const result = await findReplacementVersion(installed, async ({ signal }) => {
    assert.ok(signal instanceof AbortSignal)
    return { isLatest: true, version: newer }
  })
  assert.deepEqual(result, newer)
})

test('405 recovery keeps the current version when the lookup is unusable', async () => {
  assert.equal(await findReplacementVersion(installed, async () => ({ isLatest: true, version: [...installed] })), undefined)
  assert.equal(await findReplacementVersion(installed, async () => ({ isLatest: false, version: newer })), undefined)
  assert.equal(await findReplacementVersion(installed, async () => ({ isLatest: true, version: [2, 3000, NaN] })), undefined)
  assert.equal(await findReplacementVersion(installed, async () => { throw new Error('offline') }), undefined)
})
