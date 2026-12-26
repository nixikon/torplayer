import assert from 'node:assert/strict'

import { BoundedMemoryStore } from '../src/bounded-store.js'
import { computeBufferBudget, memoryReserveBytes } from '../src/buffer-budget.js'

const GIB = 1024 ** 3

function gb (value) {
  return value / GIB
}

assert.equal(memoryReserveBytes(4 * GIB), 1.5 * GIB)
assert.equal(memoryReserveBytes(8 * GIB), 2 * GIB)
assert.equal(memoryReserveBytes(32 * GIB), 4 * GIB)
assert.equal(memoryReserveBytes(64 * GIB), 4 * GIB)

const fixed = computeBufferBudget({
  mode: 'fixed',
  fixedBytes: 5 * GIB,
  freeBytes: 12 * GIB,
  totalBytes: 32 * GIB
})
assert.equal(fixed.mode, 'fixed')
assert.equal(fixed.effectiveBytes, 5 * GIB)
assert.equal(fixed.limitedBySystem, false)

const capped = computeBufferBudget({
  mode: 'fixed',
  fixedBytes: 5 * GIB,
  freeBytes: 4 * GIB,
  totalBytes: 8 * GIB
})
assert.equal(capped.effectiveBytes, 2 * GIB)
assert.ok(capped.limitedBySystem)
assert.ok(capped.warning)

const dynamic = computeBufferBudget({
  mode: 'dynamic',
  freeBytes: 12 * GIB,
  totalBytes: 16 * GIB
})
assert.equal(dynamic.mode, 'dynamic')
assert.equal(dynamic.effectiveBytes, 8 * GIB)
assert.ok(dynamic.effectiveBytes <= dynamic.freeBytes - dynamic.reserveBytes + 1)

const dynamicLow = computeBufferBudget({
  mode: 'dynamic',
  freeBytes: 2.5 * GIB,
  totalBytes: 4 * GIB
})
assert.ok(gb(dynamicLow.effectiveBytes) >= 0.9)
assert.ok(gb(dynamicLow.effectiveBytes) <= 1.1)
assert.ok(dynamicLow.freeBytes - dynamicLow.effectiveBytes >= dynamicLow.reserveBytes - 1)

const dynamicCritical = computeBufferBudget({
  mode: 'dynamic',
  freeBytes: 1.2 * GIB,
  totalBytes: 4 * GIB
})
assert.ok(dynamicCritical.effectiveBytes >= 256 * 1024 ** 2)
assert.ok(dynamicCritical.belowMinimum)
assert.ok(dynamicCritical.warning)

const store = new BoundedMemoryStore(64 * 1024, { maxBytes: 2 * 1024 ** 2 })
assert.equal(store.setMaxBytes(4 * 1024 ** 2), 4 * 1024 ** 2)
assert.equal(store.setMaxBytes(64 * 1024), 64 * 1024 * 4, 'store must keep a four-piece floor')
store.close()

console.log('BUFFER BUDGET: PASS')
