'use strict'

const fs = require('node:fs')
const path = require('node:path')

const { normalizeMagnet, decodeTorrentBase64 } = require('./playlist.js')

const HISTORY_VERSION = 1
const MAX_ENTRIES = 500
const MIN_RESUME_SEC = 5
const SAVE_DELAY_MS = 4000
const END_MARGIN_SEC = 10

/** Stable key matching Playlist item.key for the same magnet / .torrent. */
function sourceKey (source) {
  if (!source || typeof source !== 'object') return ''
  if (source.kind === 'magnet') {
    try { return normalizeMagnet(source.magnet).key } catch { return '' }
  }
  if (source.kind === 'torrent' && source.torrentBase64) {
    try { return decodeTorrentBase64(source.torrentBase64).key } catch { return '' }
  }
  return ''
}

function watchEntryKey (baseKey, fileIndex = 0) {
  if (!baseKey) return ''
  const index = Number.isInteger(Number(fileIndex)) && Number(fileIndex) >= 0 ? Number(fileIndex) : 0
  return `${baseKey}#file#${index}`
}

function normalizeEntry (raw) {
  if (!raw || typeof raw !== 'object') return null
  const positionSec = Number(raw.positionSec)
  const durationSec = Number(raw.durationSec)
  if (!Number.isFinite(positionSec) || positionSec < 0) return null
  if (!Number.isFinite(durationSec) || durationSec < 0) return null
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0
  const rawFileIndex = Number(raw.fileIndex)
  const fileIndex = Number.isInteger(rawFileIndex) && rawFileIndex >= 0 ? rawFileIndex : 0
  return {
    positionSec: Math.round(positionSec * 100) / 100,
    durationSec: Math.round(durationSec * 100) / 100,
    title: String(raw.title || '').slice(0, 300),
    updatedAt,
    fileIndex
  }
}

function isResumableEntry (entry) {
  if (!entry) return false
  const position = Number(entry.positionSec)
  if (!Number.isFinite(position) || position < MIN_RESUME_SEC) return false
  const duration = Number(entry.durationSec)
  if (Number.isFinite(duration) && duration > 0) {
    const margin = Math.min(END_MARGIN_SEC, Math.max(2, duration * 0.05))
    if (position >= duration - margin) return false
  }
  return true
}

class WatchHistory {
  constructor (file) {
    this.file = file || ''
    this.entries = {}
    this.saveTimer = null
    this.dirty = false
  }

  load () {
    if (!this.file) return this
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      const entries = raw && raw.entries && typeof raw.entries === 'object' ? raw.entries : {}
      for (const [key, value] of Object.entries(entries)) {
        const entry = normalizeEntry(value)
        if (key && entry && isResumableEntry(entry)) this.entries[key] = entry
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') console.warn('[watch-history] cannot read:', err.message)
      this.entries = {}
    }
    return this
  }

  get (key) {
    if (!key) return null
    const entry = this.entries[key]
    return entry && isResumableEntry(entry) ? { ...entry } : null
  }

  /** Newest resumable entry for a torrent/magnet across all its video files. */
  findForSource (baseKey) {
    if (!baseKey) return null
    const prefix = `${baseKey}#file#`
    let best = null
    for (const [key, entry] of Object.entries(this.entries)) {
      if (!key.startsWith(prefix) || !isResumableEntry(entry)) continue
      if (!best || (entry.updatedAt || 0) > (best.updatedAt || 0)) best = { ...entry, key }
    }
    return best
  }

  setProgress (key, { positionSec, durationSec = 0, title = '', fileIndex = 0 } = {}) {
    if (!key) return false
    const position = Number(positionSec)
    const duration = Number(durationSec)
    if (!Number.isFinite(position) || position < 1) return false
    const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 0
    if (safeDuration > 0) {
      const margin = Math.min(END_MARGIN_SEC, Math.max(2, safeDuration * 0.05))
      if (position >= safeDuration - margin) return this.clear(key)
    }
    const safeFileIndex = Number.isInteger(Number(fileIndex)) && Number(fileIndex) >= 0 ? Number(fileIndex) : 0
    const entry = {
      positionSec: Math.round(position * 100) / 100,
      durationSec: Math.round(safeDuration * 100) / 100,
      title: String(title || '').slice(0, 300),
      updatedAt: Date.now(),
      fileIndex: safeFileIndex
    }
    const prev = this.entries[key]
    if (prev &&
        prev.positionSec === entry.positionSec &&
        prev.durationSec === entry.durationSec &&
        prev.title === entry.title &&
        prev.fileIndex === entry.fileIndex) {
      return false
    }
    this.entries[key] = entry
    this._trim()
    this._scheduleSave()
    return true
  }

  clear (key) {
    if (!key || !this.entries[key]) return false
    delete this.entries[key]
    this._scheduleSave()
    return true
  }

  _trim () {
    const keys = Object.keys(this.entries)
    if (keys.length <= MAX_ENTRIES) return
    keys.sort((a, b) => (this.entries[b].updatedAt || 0) - (this.entries[a].updatedAt || 0))
    for (const key of keys.slice(MAX_ENTRIES)) delete this.entries[key]
  }

  _scheduleSave () {
    this.dirty = true
    if (this.saveTimer || !this.file) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      this.save()
    }, SAVE_DELAY_MS)
    this.saveTimer.unref?.()
  }

  save () {
    if (!this.file) return false
    this.dirty = false
    const tmp = `${this.file}.tmp`
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      fs.writeFileSync(tmp, JSON.stringify({ version: HISTORY_VERSION, entries: this.entries }, null, 2))
      fs.renameSync(tmp, this.file)
      return true
    } catch (err) {
      console.warn('[watch-history] cannot save:', err.message)
      try { fs.rmSync(tmp, { force: true }) } catch {}
      return false
    }
  }

  flush () {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    if (!this.dirty && this.file && fs.existsSync(this.file)) return true
    return this.save()
  }
}

module.exports = {
  WatchHistory,
  sourceKey,
  watchEntryKey,
  isResumableEntry,
  MIN_RESUME_SEC,
  HISTORY_VERSION
}
