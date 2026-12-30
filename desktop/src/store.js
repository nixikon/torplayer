'use strict'

const fs = require('node:fs')
const path = require('node:path')

const { Playlist } = require('./playlist.js')

function sanitizeBounds (bounds) {
  if (!bounds || typeof bounds !== 'object') return null
  const x = Number(bounds.x)
  const y = Number(bounds.y)
  const width = Number(bounds.width)
  const height = Number(bounds.height)
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 200 || height < 150) return null
  const out = { width: Math.round(width), height: Math.round(height) }
  if (Number.isFinite(x) && Number.isFinite(y)) {
    out.x = Math.round(x)
    out.y = Math.round(y)
  }
  return out
}

class AppStore {
  constructor (file) {
    this.file = file
    this.playlist = new Playlist()
    this.windowBounds = { main: null, player: null }
  }

  load () {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      this.playlist = Playlist.fromJSON(raw?.playlist || {})
      const bounds = raw?.windowBounds || {}
      this.windowBounds = {
        main: sanitizeBounds(bounds.main),
        player: sanitizeBounds(bounds.player)
      }
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn('[store] cannot read state:', err.message)
      this.playlist = new Playlist()
      this.windowBounds = { main: null, player: null }
    }
    return this
  }

  save () {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const payload = {
        version: 2,
        // Playlist items are intentionally not persisted: the playlist starts
        // empty after every app restart, while its settings survive.
        playlist: this.playlist.toJSON(),
        windowBounds: this.windowBounds
      }
      const tmp = `${this.file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2))
      fs.renameSync(tmp, this.file)
    } catch (err) {
      console.warn('[store] cannot save state:', err.message)
    }
  }
}

module.exports = { AppStore, sanitizeBounds }
