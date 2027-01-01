'use strict'

const crypto = require('node:crypto')

const MAX_TORRENT_BYTES = 16 * 1024 * 1024
const MAX_TOTAL_TORRENT_BYTES = 128 * 1024 * 1024
const MAX_ITEMS = 500
const DEFAULT_DELAY_SEC = 5
const MAX_DELAY_SEC = 30

function clampDelaySec (value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return DEFAULT_DELAY_SEC
  return Math.min(MAX_DELAY_SEC, Math.max(0, Math.round(n)))
}

function shortHash (urn) {
  const hash = String(urn || '').replace(/^urn:bt(?:ih|mh):/i, '')
  return hash.slice(0, 8) || 'unknown'
}

/**
 * Validate a magnet link and extract the fields the playlist needs.
 * The original link is kept verbatim: rewriting it could break trackers.
 */
function normalizeMagnet (raw) {
  const magnet = String(raw || '').trim()
  if (!magnet) throw new Error('Вставьте magnet-ссылку')
  if (!/^magnet:/i.test(magnet)) throw new Error('Ссылка должна начинаться с magnet:')
  let hashUrn
  let dn
  try {
    const url = new URL(magnet)
    const xts = url.searchParams.getAll('xt')
    const xt = xts.find(value => /^urn:bt(?:ih|mh):/i.test(String(value).trim())) || ''
    hashUrn = xt.trim().toLowerCase()
    dn = String(url.searchParams.get('dn') || '').trim()
  } catch {
    throw new Error('Некорректная magnet-ссылка')
  }
  if (!hashUrn) throw new Error('В magnet-ссылке нет xt=urn:btih:…')
  const infoHash = hashUrn.replace(/^urn:bt(?:ih|mh):/i, '')
  return {
    magnet,
    key: `magnet:${hashUrn}`,
    infoHash,
    name: dn ? dn.slice(0, 300) : `Magnet ${shortHash(hashUrn)}`
  }
}

function cleanTorrentName (name) {
  const base = String(name || '').replace(/^.*[\\/]/, '').trim()
  return (base || 'download.torrent').slice(0, 300)
}

/**
 * Decode and sanity-check a .torrent file. A bencoded dictionary always
 * starts with 'd' (0x64), which catches HTML error pages saved as .torrent.
 */
function decodeTorrentBase64 (raw) {
  const base64 = String(raw || '').replace(/\s+/g, '')
  if (!base64) throw new Error('Пустой .torrent файл')
  const buffer = Buffer.from(base64, 'base64')
  if (!buffer.length) throw new Error('Пустой .torrent файл')
  if (buffer.length > MAX_TORRENT_BYTES) {
    throw new Error('.torrent файл слишком большой (максимум 16 МБ)')
  }
  if (buffer[0] !== 0x64) throw new Error('Файл не похож на .torrent')
  return {
    buffer,
    base64: buffer.toString('base64'),
    sizeBytes: buffer.length,
    key: `torrent:${crypto.createHash('sha256').update(buffer).digest('hex')}`
  }
}

function cleanStatus (status) {
  return ['idle', 'playing', 'done', 'error'].includes(status) ? status : 'idle'
}

class Playlist {
  constructor ({ delaySec = DEFAULT_DELAY_SEC, autoNext = true, autoSkip = false, persistPlaylist = false, onChange = null } = {}) {
    this.items = []
    this.delaySec = clampDelaySec(delaySec)
    this.autoNext = autoNext !== false
    this.autoSkip = autoSkip === true
    this.persistPlaylist = persistPlaylist === true
    this._keys = new Set()
    this._onChange = typeof onChange === 'function' ? onChange : null
  }

  setOnChange (fn) {
    this._onChange = typeof fn === 'function' ? fn : null
  }

  _changed () {
    if (this._onChange) this._onChange()
  }

  _totalTorrentBytes () {
    let total = 0
    for (const item of this.items) {
      if (item.kind === 'torrent') total += Number(item.sizeBytes) || 0
    }
    return total
  }

  get length () {
    return this.items.length
  }

  indexOf (id) {
    return this.items.findIndex(item => item.id === id)
  }

  get (id) {
    return this.items.find(item => item.id === id) || null
  }

  at (index) {
    return this.items[index] || null
  }

  addMagnet (raw) {
    const norm = normalizeMagnet(raw)
    const existing = this.items.find(item => item.key === norm.key)
    if (existing) return { item: existing, duplicate: true }
    if (this.items.length >= MAX_ITEMS) {
      throw new Error(`В плейлисте уже ${MAX_ITEMS} элементов — это максимум`)
    }
    const item = {
      id: crypto.randomUUID(),
      kind: 'magnet',
      magnet: norm.magnet,
      key: norm.key,
      infoHash: norm.infoHash,
      name: norm.name,
      sizeBytes: 0,
      addedAt: Date.now(),
      status: 'idle',
      error: ''
    }
    this.items.push(item)
    this._keys.add(item.key)
    this._changed()
    return { item, duplicate: false }
  }

  addTorrent (rawBase64, fileName) {
    const decoded = decodeTorrentBase64(rawBase64)
    const existing = this.items.find(item => item.key === decoded.key)
    if (existing) return { item: existing, duplicate: true }
    if (this.items.length >= MAX_ITEMS) {
      throw new Error(`В плейлисте уже ${MAX_ITEMS} элементов — это максимум`)
    }
    if (this._totalTorrentBytes() + decoded.sizeBytes > MAX_TOTAL_TORRENT_BYTES) {
      throw new Error('Плейлист переполнен: .torrent файлы занимают слишком много места')
    }
    const item = {
      id: crypto.randomUUID(),
      kind: 'torrent',
      torrentBase64: decoded.base64,
      key: decoded.key,
      infoHash: null,
      name: cleanTorrentName(fileName),
      sizeBytes: decoded.sizeBytes,
      addedAt: Date.now(),
      status: 'idle',
      error: ''
    }
    this.items.push(item)
    this._keys.add(item.key)
    this._changed()
    return { item, duplicate: false }
  }

  remove (id) {
    const index = this.indexOf(id)
    if (index < 0) return false
    const [removed] = this.items.splice(index, 1)
    this._keys.delete(removed.key)
    this._changed()
    return true
  }

  move (id, delta) {
    const index = this.indexOf(id)
    if (index < 0) return false
    const target = Math.min(this.items.length - 1, Math.max(0, index + Math.trunc(Number(delta) || 0)))
    if (target === index) return false
    const [item] = this.items.splice(index, 1)
    this.items.splice(target, 0, item)
    this._changed()
    return true
  }

  clear () {
    if (!this.items.length) return false
    this.items = []
    this._keys.clear()
    this._changed()
    return true
  }

  setStatus (id, status, error = '') {
    const item = this.get(id)
    if (!item) return
    item.status = cleanStatus(status)
    item.error = item.status === 'error' ? String(error || 'Ошибка') : ''
  }

  resetPlaying () {
    for (const item of this.items) {
      if (item.status === 'playing') {
        item.status = 'idle'
        item.error = ''
      }
    }
  }

  setDelaySec (value) {
    const next = clampDelaySec(value)
    const changed = next !== this.delaySec
    this.delaySec = next
    if (changed) this._changed()
    return next
  }

  setAutoNext (value) {
    const next = value !== false
    if (next !== this.autoNext) {
      this.autoNext = next
      this._changed()
    }
    return this.autoNext
  }

  setAutoSkip (value) {
    const next = value === true
    if (next !== this.autoSkip) {
      this.autoSkip = next
      this._changed()
    }
    return this.autoSkip
  }

  setPersistPlaylist (value) {
    const next = value === true
    if (next !== this.persistPlaylist) {
      this.persistPlaylist = next
      this._changed()
    }
    return this.persistPlaylist
  }

  _serializeItem (item) {
    const status = item.status === 'done' || item.status === 'error' ? item.status : 'idle'
    if (item.kind === 'magnet') {
      return { kind: 'magnet', magnet: item.magnet, status, error: item.error || '' }
    }
    return {
      kind: 'torrent',
      torrentBase64: item.torrentBase64,
      name: item.name,
      status,
      error: item.error || ''
    }
  }

  // Only settings are persisted normally. When persistPlaylist is enabled the
  // queue items are stored too; "playing" status is never restored.
  toJSON () {
    const data = {
      version: 3,
      delaySec: this.delaySec,
      autoNext: this.autoNext,
      autoSkip: this.autoSkip,
      persistPlaylist: this.persistPlaylist
    }
    if (this.persistPlaylist) {
      data.items = this.items.map(item => this._serializeItem(item))
    }
    return data
  }

  static fromJSON (data = {}) {
    const playlist = new Playlist({
      delaySec: data && data.delaySec,
      autoNext: !data || data.autoNext !== false,
      autoSkip: !!(data && data.autoSkip),
      persistPlaylist: !!(data && data.persistPlaylist)
    })
    if (playlist.persistPlaylist && data && Array.isArray(data.items)) {
      for (const raw of data.items.slice(0, MAX_ITEMS)) {
        if (!raw || typeof raw !== 'object') continue
        try {
          const result = raw.kind === 'magnet'
            ? playlist.addMagnet(raw.magnet)
            : raw.kind === 'torrent'
              ? playlist.addTorrent(raw.torrentBase64, raw.name)
              : null
          if (!result?.item) continue
          if (raw.status === 'done' || raw.status === 'error') {
            result.item.status = raw.status
            result.item.error = raw.status === 'error' ? String(raw.error || 'Ошибка') : ''
          }
        } catch {}
      }
    }
    return playlist
  }
}

module.exports = {
  Playlist,
  normalizeMagnet,
  decodeTorrentBase64,
  cleanTorrentName,
  clampDelaySec,
  MAX_TORRENT_BYTES,
  MAX_TOTAL_TORRENT_BYTES,
  MAX_ITEMS,
  DEFAULT_DELAY_SEC,
  MAX_DELAY_SEC
}
