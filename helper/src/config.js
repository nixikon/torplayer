import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const APP_NAME = 'TorPlayer'
export const APP_VERSION = '0.0.4'
export const DEFAULT_PORT = 35765
export const PORT_SCAN_COUNT = 20
export const KNOWN_EXTENSION_ID = 'ikmmmboiodbcnkmnadnlebcojiinipeg'

export const GIB = 1024 ** 3
export const DEFAULT_BUFFER_BYTES = 3 * GIB
export const MIN_FIXED_BUFFER_BYTES = 1 * GIB
export const MAX_FIXED_BUFFER_BYTES = 5 * GIB
export const MIN_DYNAMIC_BUFFER_BYTES = 1 * GIB
export const MAX_DYNAMIC_BUFFER_BYTES = 8 * GIB
export const MIN_SAFE_BUFFER_BYTES = 256 * 1024 ** 2
export const DEFAULT_BUFFER_MODE = 'fixed'
export const DEFAULT_VIDEO_ENCODER = 'auto'
export const VIDEO_ENCODER_MODES = ['auto', 'nvenc', 'qsv', 'amf', 'libx264']
export const MAX_RANGE_BYTES = 32 * 1024 * 1024
export const METADATA_TIMEOUT_MS = 60_000
export const IDLE_TIMEOUT_MS = 5 * 60 * 1000

// Public HTTP trackers used when a torrent/magnet has no usable HTTP(S)
// tracker of its own. UDP and DHT are often blocked by ISPs, and several
// well-known HTTPS trackers are unreachable from Russia, so this list is
// intentionally HTTP-first. Checked working at 2026-12-03.
export const FALLBACK_TRACKERS = [
  'http://tracker2.dler.org:80/announce',
  'http://tracker.dler.org:6969/announce',
  'http://tracker.dler.com:6969/announce',
  'http://tracker.edkj.club:6969/announce',
  'http://t.overflow.biz:6969/announce',
  'http://opentracker.lain.moscow:6969/announce',
  'http://tracker.renfei.net:8080/announce',
  'http://open.tracker.cl:1337/announce'
]

export function dataDir () {
  if (process.env.TORPLAYER_DATA_DIR) return path.resolve(process.env.TORPLAYER_DATA_DIR)
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), APP_NAME)
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', APP_NAME)
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), APP_NAME)
}

export function configFile () {
  return path.join(dataDir(), 'config.json')
}

function defaults () {
  const origins = []
  const envOrigins = (process.env.TORPLAYER_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean)
  origins.push(...envOrigins)
  if (!origins.length) origins.push(`chrome-extension://${KNOWN_EXTENSION_ID}`)

  const envMode = String(process.env.TORPLAYER_BUFFER_MODE || '').toLowerCase()
  const envEncoder = String(process.env.TORPLAYER_VIDEO_ENCODER || '').toLowerCase()

  return {
    port: Number(process.env.TORPLAYER_PORT) || DEFAULT_PORT,
    token: crypto.randomBytes(32).toString('hex'),
    allowedOrigins: [...new Set(origins)],
    bufferMode: envMode === 'dynamic' ? 'dynamic' : DEFAULT_BUFFER_MODE,
    videoEncoder: VIDEO_ENCODER_MODES.includes(envEncoder) ? envEncoder : DEFAULT_VIDEO_ENCODER,
    bufferLimitBytes: Number(process.env.TORPLAYER_BUFFER_BYTES) || DEFAULT_BUFFER_BYTES,
    dynamicBufferMinBytes: MIN_DYNAMIC_BUFFER_BYTES,
    dynamicBufferMaxBytes: MAX_DYNAMIC_BUFFER_BYTES,
    uploads: process.env.TORPLAYER_UPLOADS === '1',
    maxRangeBytes: MAX_RANGE_BYTES,
    metadataTimeoutMs: METADATA_TIMEOUT_MS,
    idleTimeoutMs: IDLE_TIMEOUT_MS
  }
}

export function loadConfig () {
  const file = configFile()
  let config = defaults()
  let changed = false

  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    config = { ...config, ...raw }
    if (!config.token) {
      config.token = crypto.randomBytes(32).toString('hex')
      changed = true
    }
    if (!Array.isArray(config.allowedOrigins)) {
      config.allowedOrigins = defaults().allowedOrigins
      changed = true
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn(`[config] cannot read ${file}: ${err.message}; using defaults`)
    }
    changed = true
  }

  // Keep the known extension usable even if an old config predates it.
  const known = `chrome-extension://${KNOWN_EXTENSION_ID}`
  if (!config.allowedOrigins.includes(known) && !process.env.TORPLAYER_ORIGINS) {
    config.allowedOrigins.push(known)
    changed = true
  }

  if (config.bufferMode !== 'fixed' && config.bufferMode !== 'dynamic') {
    config.bufferMode = DEFAULT_BUFFER_MODE
    changed = true
  }

  if (!VIDEO_ENCODER_MODES.includes(config.videoEncoder)) {
    config.videoEncoder = DEFAULT_VIDEO_ENCODER
    changed = true
  }

  if (!Number.isFinite(config.bufferLimitBytes)) {
    config.bufferLimitBytes = DEFAULT_BUFFER_BYTES
    changed = true
  } else {
    const clamped = Math.min(MAX_FIXED_BUFFER_BYTES, Math.max(MIN_FIXED_BUFFER_BYTES, config.bufferLimitBytes))
    if (clamped !== config.bufferLimitBytes) {
      config.bufferLimitBytes = clamped
      changed = true
    }
  }

  config.dynamicBufferMinBytes = MIN_DYNAMIC_BUFFER_BYTES
  config.dynamicBufferMaxBytes = MAX_DYNAMIC_BUFFER_BYTES

  if (changed) saveConfig(config)

  // Environment overrides are useful for tests and for running a second
  // instance without touching the saved config.
  const envPort = Number(process.env.TORPLAYER_PORT)
  const envBuffer = Number(process.env.TORPLAYER_BUFFER_BYTES)
  const envRange = Number(process.env.TORPLAYER_MAX_RANGE_BYTES)
  const envEncoder = String(process.env.TORPLAYER_VIDEO_ENCODER || '').toLowerCase()
  const result = { ...config, dataDir: dataDir(), configFile: file }
  if (Number.isFinite(envPort) && envPort > 0) result.port = envPort
  if (Number.isFinite(envBuffer) && envBuffer >= 1024 ** 2) result.bufferLimitBytes = envBuffer
  if (Number.isFinite(envRange) && envRange >= 64 * 1024) result.maxRangeBytes = envRange
  if (VIDEO_ENCODER_MODES.includes(envEncoder)) result.videoEncoder = envEncoder
  return result
}

export function saveConfig (config) {
  const file = configFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const plain = {
    port: config.port,
    token: config.token,
    allowedOrigins: config.allowedOrigins,
    bufferMode: config.bufferMode === 'dynamic' ? 'dynamic' : 'fixed',
    bufferLimitBytes: config.bufferLimitBytes,
    dynamicBufferMinBytes: config.dynamicBufferMinBytes || MIN_DYNAMIC_BUFFER_BYTES,
    dynamicBufferMaxBytes: config.dynamicBufferMaxBytes || MAX_DYNAMIC_BUFFER_BYTES,
    videoEncoder: VIDEO_ENCODER_MODES.includes(config.videoEncoder) ? config.videoEncoder : DEFAULT_VIDEO_ENCODER,
    uploads: !!config.uploads
  }
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(plain, null, 2))
  fs.renameSync(tmp, file)
}

export function isAllowedOrigin (origin, config) {
  if (!origin) return false
  return config.allowedOrigins.includes(origin)
}

export function isExtensionOrigin (origin) {
  return typeof origin === 'string' && origin.startsWith('chrome-extension://')
}
