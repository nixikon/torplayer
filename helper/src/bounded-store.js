import { EventEmitter } from 'node:events'

/**
 * In-memory chunk store with an LRU byte cap.
 *
 * WebTorrent normally treats a verified piece as present forever. For streaming
 * with a fixed-size RAM budget we evict old pieces and mark them unverified in
 * the torrent so they can be fetched again if the user seeks back.
 *
 * This intentionally uses one WebTorrent internal (`torrent._markUnverified`).
 * The version is pinned and the spike test guards against changes.
 */
export class BoundedMemoryStore extends EventEmitter {
  constructor (chunkLength, opts = {}) {
    super()
    this.chunkLength = chunkLength
    this.length = opts.length || 0
    // A cap below a few pieces makes streaming impossible because every new
    // piece would immediately evict itself. Keep a small floor.
    const requested = Number(opts.maxBytes) || 3 * 1024 ** 3
    this.maxBytes = Math.max(requested, chunkLength * 4)
    this.torrent = opts.torrent || null

    /** @type {Map<number, Buffer>} insertion order is the LRU order */
    this.chunks = new Map()
    this.bytes = 0

    /** index -> number of active readers that must not be evicted */
    this.protectedPieces = new Map()

    this.evictions = 0
    this.refetches = 0
    /** @type {Set<number>} pieces removed from RAM and waiting to be fetched again */
    this.evictedIndices = new Set()
    this.closed = false
    this._evictScheduled = false

    this._onVerified = (index) => {
      if (this.evictedIndices.delete(index)) this.refetches++
    }
  }

  _attachTorrent () {
    if (!this.torrent || this._attached) return
    this._attached = true
    this.torrent.on('verified', this._onVerified)
  }

  put (index, chunk, cb) {
    if (this.closed) {
      if (cb) cb(new Error('store is closed'))
      return
    }

    this._attachTorrent()

    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    const previous = this.chunks.get(index)
    if (previous) {
      this.bytes -= previous.length
      this.chunks.delete(index)
    }

    this.chunks.set(index, buffer)
    this.bytes += buffer.length

    if (cb) cb(null)
    this._scheduleEvict()
  }

  get (index, opts, cb) {
    if (typeof opts === 'function') {
      cb = opts
      opts = {}
    }
    if (!cb) throw new Error('get() requires a callback')

    if (this.closed) return cb(new Error('store is closed'))

    const chunk = this.chunks.get(index)
    if (!chunk) return cb(new Error(`chunk ${index} is not in the buffer`))

    // Refresh LRU order.
    this.chunks.delete(index)
    this.chunks.set(index, chunk)

    const offset = opts.offset || 0
    const length = opts.length === undefined ? chunk.length - offset : opts.length
    if (offset < 0 || length < 0 || offset + length > chunk.length) {
      return cb(new Error('invalid chunk slice'))
    }

    cb(null, chunk.subarray(offset, offset + length))
  }

  close (cb) {
    if (this.closed) {
      if (cb) cb(null)
      return
    }
    this.closed = true
    if (this.torrent && this._onVerified) {
      this.torrent.removeListener('verified', this._onVerified)
    }
    this.chunks.clear()
    this.bytes = 0
    this.protectedPieces.clear()
    this.evictedIndices.clear()
    if (cb) cb(null)
  }

  destroy (cb) {
    this.close(cb)
  }

  /** Protect every piece touched by a byte range of the torrent. */
  protectPieces (startPiece, endPiece) {
    for (let index = startPiece; index <= endPiece; index++) {
      this.protectedPieces.set(index, (this.protectedPieces.get(index) || 0) + 1)
    }
  }

  unprotectPieces (startPiece, endPiece) {
    for (let index = startPiece; index <= endPiece; index++) {
      const count = this.protectedPieces.get(index) || 0
      if (count <= 1) this.protectedPieces.delete(index)
      else this.protectedPieces.set(index, count - 1)
    }
  }

  /**
   * Change the RAM cap at runtime. Growing the cap only lets the store keep
   * more pieces; shrinking it schedules eviction immediately.
   */
  setMaxBytes (value) {
    const requested = Number(value)
    if (!Number.isFinite(requested) || requested <= 0) return this.maxBytes
    const next = Math.max(requested, this.chunkLength * 4)
    if (next === this.maxBytes) return this.maxBytes
    this.maxBytes = next
    this._scheduleEvict()
    return this.maxBytes
  }

  _scheduleEvict () {
    if (this._evictScheduled || this.closed) return
    this._evictScheduled = true
    // The bitfield is updated synchronously right after our put() callback
    // returns. A microtask runs after that, so eviction sees the verified
    // bitfield and can safely mark the piece unverified.
    queueMicrotask(() => {
      this._evictScheduled = false
      this._evict()
    })
  }

  _evict () {
    if (this.closed || !this.torrent || this.torrent.destroyed) return
    if (!this.torrent.bitfield) return

    while (this.bytes > this.maxBytes && this.chunks.size > 0) {
      let victim = null

      for (const index of this.chunks.keys()) {
        if (this.protectedPieces.has(index)) continue
        victim = index
        break
      }

      if (victim === null) {
        // Everything left is being read right now. Temporary overage is safer
        // than breaking an active response.
        break
      }

      const chunk = this.chunks.get(victim)
      this.chunks.delete(victim)
      this.bytes -= chunk.length
      this.evictedIndices.add(victim)

      try {
        // This is the key operation: make WebTorrent forget the piece so a
        // later range request will download it again.
        this.torrent._markUnverified(victim)
      } catch (err) {
        // Put the chunk back so the bitfield and the store stay consistent.
        this.chunks.set(victim, chunk)
        this.bytes += chunk.length
        this.evictedIndices.delete(victim)
        this.emit('warning', err)
        break
      }

      try {
        if (Array.isArray(this.torrent._critical)) {
          this.torrent._critical[victim] = false
        }
        this.torrent._updateSelections?.()

        // Tell peers that support BEP54 that we no longer have this piece.
        for (const wire of this.torrent.wires || []) {
          try {
            wire.lt_donthave?.donthave(victim)
          } catch {
            // Optional extension; ignore peers that don't support it.
          }
        }
      } catch (err) {
        this.emit('warning', err)
      }

      this.evictions++
      this.emit('evict', { index: victim, bytes: chunk.length, total: this.bytes })
    }
  }

  stats () {
    return {
      bytes: this.bytes,
      maxBytes: this.maxBytes,
      chunks: this.chunks.size,
      protectedPieces: this.protectedPieces.size,
      evictions: this.evictions,
      refetches: this.refetches
    }
  }
}
