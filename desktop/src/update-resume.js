'use strict'

const fs = require('node:fs')
const path = require('node:path')

const {
  MAX_ITEMS,
  normalizeMagnet,
  decodeTorrentBase64,
  cleanTorrentName
} = require('./playlist.js')

const RESUME_VERSION = 1

function normalizePosition (value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.round(n * 100) / 100
}

/**
 * Keeps only the fields needed to recreate a magnet or .torrent source and
 * re-validates them: the resume file is plain JSON on disk and must never
 * inject malformed data into the playlist or helper.
 */
function serializeSource (source) {
  if (!source || typeof source !== 'object') return null
  if (source.kind === 'magnet') {
    try {
      const norm = normalizeMagnet(source.magnet)
      return { kind: 'magnet', magnet: norm.magnet, name: String(source.name || norm.name).slice(0, 300) }
    } catch {
      return null
    }
  }
  if (source.kind === 'torrent') {
    try {
      const decoded = decodeTorrentBase64(source.torrentBase64)
      return { kind: 'torrent', torrentBase64: decoded.base64, name: cleanTorrentName(source.name) }
    } catch {
      return null
    }
  }
  return null
}

/**
 * Captures the playback state right before an update restart. Returns null
 * when nothing is playing (then the next launch starts with an empty window).
 */
function resumeFileIndex (playerState) {
  const raw = playerState?.fileValue
  if (raw === undefined || raw === null || raw === '') return 0
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 ? n : 0
}

function buildResumeSnapshot ({ controller, playlist, playerState } = {}) {
  if (!controller || !controller.playing) return null
  const positionSec = normalizePosition(playerState?.ended ? 0 : playerState?.currentTime)
  const fileIndex = resumeFileIndex(playerState)
  if (controller.mode === 'single') {
    const source = serializeSource(controller.singleSource)
    if (!source) return null
    return {
      version: RESUME_VERSION,
      savedAt: Date.now(),
      mode: 'single',
      source,
      positionSec,
      fileIndex
    }
  }
  if (controller.mode === 'playlist') {
    const items = Array.isArray(playlist?.items) ? playlist.items : []
    if (!items.length) return null
    const activeId = controller.currentItemId
    const activeIndex = activeId ? items.findIndex(item => item.id === activeId) : -1
    if (activeIndex < 0) return null
    const serialized = []
    for (const item of items) {
      const source = serializeSource(item)
      if (!source) return null
      serialized.push(source)
    }
    return {
      version: RESUME_VERSION,
      savedAt: Date.now(),
      mode: 'playlist',
      items: serialized,
      activeIndex,
      positionSec,
      fileIndex
    }
  }
  return null
}

function normalizeResumePayload (raw) {
  if (!raw || typeof raw !== 'object' || raw.version !== RESUME_VERSION) return null
  const savedAt = Number.isFinite(Number(raw.savedAt)) ? Number(raw.savedAt) : 0
  const positionSec = normalizePosition(raw.positionSec)
  const rawFileIndex = Number(raw.fileIndex)
  const fileIndex = Number.isInteger(rawFileIndex) && rawFileIndex >= 0 ? rawFileIndex : 0
  if (raw.mode === 'single') {
    const source = serializeSource(raw.source)
    if (!source) return null
    return { version: RESUME_VERSION, savedAt, mode: 'single', source, positionSec, fileIndex }
  }
  if (raw.mode === 'playlist') {
    if (!Array.isArray(raw.items) || !raw.items.length || raw.items.length > MAX_ITEMS) return null
    const items = []
    for (const item of raw.items) {
      const source = serializeSource(item)
      if (!source) return null
      items.push(source)
    }
    const activeIndex = Number(raw.activeIndex)
    if (!Number.isInteger(activeIndex) || activeIndex < 0 || activeIndex >= items.length) return null
    return {
      version: RESUME_VERSION,
      savedAt,
      mode: 'playlist',
      items,
      activeIndex,
      positionSec,
      fileIndex
    }
  }
  return null
}

async function saveResumeFile (file, snapshot) {
  const normalized = normalizeResumePayload(snapshot)
  if (!file || !normalized) return false
  const tmp = `${file}.tmp`
  try {
    await fs.promises.mkdir(path.dirname(file), { recursive: true })
    await fs.promises.writeFile(tmp, JSON.stringify(normalized))
    await fs.promises.rename(tmp, file)
    return true
  } catch {
    try { await fs.promises.rm(tmp, { force: true }) } catch {}
    return false
  }
}

/**
 * Reads and consumes the update resume file in one step: it is removed even
 * when damaged so a failed update cannot trigger auto-play on a later start.
 */
function loadResumeFile (file) {
  if (!file) return null
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
  try { fs.rmSync(file, { force: true }) } catch {}
  try {
    return normalizeResumePayload(JSON.parse(raw))
  } catch {
    return null
  }
}

function clearResumeFile (file) {
  if (!file) return
  try { fs.rmSync(file, { force: true }) } catch {}
}

module.exports = {
  RESUME_VERSION,
  serializeSource,
  buildResumeSnapshot,
  normalizeResumePayload,
  saveResumeFile,
  loadResumeFile,
  clearResumeFile
}
