import fs from 'node:fs'
import os from 'node:os'

import {
  GIB,
  MAX_DYNAMIC_BUFFER_BYTES,
  MAX_FIXED_BUFFER_BYTES,
  MIN_DYNAMIC_BUFFER_BYTES,
  MIN_FIXED_BUFFER_BYTES,
  MIN_SAFE_BUFFER_BYTES
} from './config.js'

function clamp (value, min, max) {
  return Math.min(max, Math.max(min, value))
}

/**
 * Free RAM available to new allocations. On Linux os.freemem() reports only
 * MemFree and ignores reclaimable page cache, so MemAvailable is used there.
 */
export function freeMemoryBytes () {
  try {
    if (process.platform === 'linux') {
      const text = fs.readFileSync('/proc/meminfo', 'utf8')
      const match = /^MemAvailable:\s+(\d+)\s+kB/m.exec(text)
      if (match) return Number(match[1]) * 1024
    }
  } catch {
    // fall through to os.freemem()
  }
  return os.freemem()
}

/**
 * Leave enough RAM for Windows, Chrome/Opera and the helper itself.
 * 25% of the installed RAM, but never less than 1.5 GB and never more
 * than 4 GB. This is intentionally conservative: a streaming buffer must
 * never starve the rest of the system.
 */
export function memoryReserveBytes (totalBytes) {
  const total = Number(totalBytes) || 0
  return clamp(total * 0.25, 1.5 * GIB, 4 * GIB)
}

/**
 * Compute the RAM budget for the torrent store.
 *
 * `effectiveBytes` is a hard cap for BoundedMemoryStore. It is not
 * preallocated: the process only uses RAM for pieces that actually arrived.
 *
 * In dynamic mode the target follows free RAM, but it can fall below 1 GB
 * when the system is critically low; protecting the PC is more important
 * than the advertised minimum.
 */
export function computeBufferBudget ({
  mode = 'fixed',
  fixedBytes = 3 * GIB,
  freeBytes = 0,
  totalBytes = 0,
  minDynamicBytes = MIN_DYNAMIC_BUFFER_BYTES,
  maxDynamicBytes = MAX_DYNAMIC_BUFFER_BYTES
} = {}) {
  const isDynamic = mode === 'dynamic'
  const requestedFixed = clamp(
    Number(fixedBytes) || MIN_FIXED_BUFFER_BYTES,
    MIN_FIXED_BUFFER_BYTES,
    MAX_FIXED_BUFFER_BYTES
  )
  const total = Math.max(0, Number(totalBytes) || 0)
  const free = Math.max(0, Number(freeBytes) || 0)
  const reserve = memoryReserveBytes(total)
  const available = Math.max(0, free - reserve)
  const safe = Math.max(MIN_SAFE_BUFFER_BYTES, available)

  const dynamicMin = Math.max(MIN_SAFE_BUFFER_BYTES, Number(minDynamicBytes) || MIN_DYNAMIC_BUFFER_BYTES)
  const dynamicMax = Math.max(dynamicMin, Number(maxDynamicBytes) || MAX_DYNAMIC_BUFFER_BYTES)

  const target = isDynamic
    ? clamp(available, dynamicMin, dynamicMax)
    : requestedFixed

  const effective = Math.min(target, safe)
  const limitedBySystem = effective < target
  const belowMinimum = isDynamic && effective < dynamicMin

  return {
    mode: isDynamic ? 'dynamic' : 'fixed',
    targetBytes: target,
    effectiveBytes: Math.max(MIN_SAFE_BUFFER_BYTES, effective),
    fixedBytes: requestedFixed,
    minDynamicBytes: dynamicMin,
    maxDynamicBytes: dynamicMax,
    reserveBytes: reserve,
    freeBytes: free,
    totalBytes: total,
    limitedBySystem,
    belowMinimum,
    warning: limitedBySystem
      ? (belowMinimum
          ? `Свободной RAM критически мало: буфер снижен до ${Math.round(Math.max(MIN_SAFE_BUFFER_BYTES, effective) / 1024 ** 2)} МБ.`
          : `Свободной RAM мало: буфер ограничен до ${Math.round(effective / 1024 ** 2)} МБ.`)
      : null
  }
}
