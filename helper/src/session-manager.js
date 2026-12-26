import crypto from 'node:crypto'
import os from 'node:os'

import parseTorrent from 'parse-torrent'

import { BoundedMemoryStore } from './bounded-store.js'
import { computeBufferBudget, freeMemoryBytes } from './buffer-budget.js'
import {
  FALLBACK_TRACKERS,
  MAX_FIXED_BUFFER_BYTES,
  MIN_FIXED_BUFFER_BYTES,
  VIDEO_ENCODER_MODES
} from './config.js'
import {
  FFMPEG,
  FFPROBE,
  analyzeProbe,
  probeFile
} from './media-tools.js'
import {
  isAudio,
  isSubtitle,
  isUsablePublicTracker,
  isVideo,
  mimeFor,
  redactMagnet,
  subtitlesToVtt
} from './util.js'

function randomId (bytes = 16) {
  return crypto.randomBytes(bytes).toString('hex')
}

function errorText (err) {
  if (!err) return 'Unknown error'
  return err.message || String(err)
}

export class SessionManager {
  constructor ({ client, config, host = '127.0.0.1', port, log = console }) {
    this.client = client
    this.config = config
    this.host = host
    this.port = port
    this.log = log
    this.active = null
    this.ffmpegAvailable = !!FFMPEG
    this.ffprobeAvailable = !!FFPROBE
    this.bufferState = this._computeBudget()
    this.log.info?.(`[media] ffmpeg: ${FFMPEG || 'not found'}, ffprobe: ${FFPROBE || 'not found'}`)
    this._idleTimer = setInterval(() => this._checkIdle(), 30_000)
    this._idleTimer.unref?.()
    this._bufferTimer = setInterval(() => this._refreshBufferBudget(), 15_000)
    this._bufferTimer.unref?.()
  }

  get origin () {
    return `http://${this.host}:${this.port}`
  }

  /**
   * Player pages are served under "localhost" instead of the raw loopback
   * IP. Chromium shows the page origin in the PiP window/header; a hostname
   * keeps the address bar and PiP chrome free of 127.0.0.1.
   */
  get playerOrigin () {
    return `http://localhost:${this.port}`
  }

  _magnetTrackers (magnet) {
    try {
      return new URL(String(magnet)).searchParams.getAll('tr').filter(Boolean)
    } catch {
      return []
    }
  }

  _trackerFromWarning (message) {
    const match = String(message || '').match(/(?:udp|https?|wss?):\/\/[^\s)]+/i)
    return match ? match[0] : null
  }

  _setTrackerState (session, url, status, error = '') {
    if (!session || !url) return
    const previous = session.trackerStates.get(url) || { url }
    session.trackerStates.set(url, {
      ...previous,
      status,
      error: String(error || '').slice(0, 300),
      at: Date.now()
    })
  }

  _attachTrackerEvents (session) {
    if (!session || session.trackerHooked) return
    const tracker = session.torrent?.discovery?.tracker
    if (!tracker) return
    session.trackerHooked = true
    session.trackerClient = tracker
    tracker.on('update', (response) => {
      const url = response?.announce
      if (url) this._setTrackerState(session, url, 'ok')
    })
  }

  _dhtNodeCount () {
    try {
      const dht = this.client?.dht
      if (!dht) return 0
      const nodes = dht.nodes
      if (Array.isArray(nodes)) return nodes.length
      if (typeof nodes?.toArray === 'function') return nodes.toArray().length
      if (typeof nodes?.length === 'number') return nodes.length
      return 0
    } catch {
      return 0
    }
  }

  _trackerInfo (session) {
    if (!session) {
      return {
        trackers: [],
        trackerStates: [],
        trackerErrors: 0,
        trackerOk: 0,
        trackerAnnounceCount: 0,
        trackerAnnounceAt: 0,
        dhtNodes: this._dhtNodeCount(),
        dhtWarning: null
      }
    }
    const states = [...session.trackerStates.values()]
    return {
      trackers: session.trackerUrls,
      trackerStates: states,
      trackerErrors: states.filter(state => state.status === 'error').length,
      trackerOk: states.filter(state => state.status === 'ok').length,
      trackerAnnounceCount: session.trackerAnnounceCount,
      trackerAnnounceAt: session.trackerAnnounceAt,
      dhtNodes: this._dhtNodeCount(),
      dhtWarning: session.dhtWarning
    }
  }

  _reannounce (session) {
    if (!session || this.active !== session) return
    const torrent = session.torrent
    if (!torrent || torrent.destroyed) return
    if ((torrent.numPeers || 0) > 0) {
      session.reannounceAttempts = 0
      // If peers are already connected there is no need to hammer trackers.
      if (session.state === 'ready') return
    }
    if (session.reannounceAttempts >= 5) return
    session.reannounceAttempts++
    try {
      session.torrent.discovery?.tracker?.update?.()
      this.log.info?.(
        `[session] re-announce trackers (no peers yet, attempt ${session.reannounceAttempts}/5)`
      )
    } catch (err) {
      this.log.warn?.(`[session] re-announce failed: ${err.message}`)
    }
  }

  async createSession ({ magnet, torrentBase64, name, bufferMode, bufferLimitBytes } = {}) {
    if (!magnet && !torrentBase64) throw new Error('Нужен magnet или .torrent файл')

    if (bufferMode !== undefined || bufferLimitBytes !== undefined) {
      this.updateBufferSettings({
        mode: bufferMode,
        limitBytes: bufferLimitBytes
      })
    }

    if (this.active) await this.stopSession('replaced')

    let source
    let sourceLabel
    let parsedTorrent = null
    if (magnet) {
      source = String(magnet).trim()
      if (!source.startsWith('magnet:')) throw new Error('Некорректная magnet-ссылка')
      sourceLabel = 'magnet'
      this.log.info?.(`[session] adding ${redactMagnet(source)}`)
    } else {
      const buffer = Buffer.from(String(torrentBase64), 'base64')
      if (!buffer.length) throw new Error('Пустой .torrent файл')
      if (buffer.length > 16 * 1024 * 1024) throw new Error('.torrent файл слишком большой')
      source = buffer
      sourceLabel = name || '.torrent'
      try {
        parsedTorrent = await parseTorrent(buffer)
      } catch (err) {
        throw new Error(`Не удалось прочитать .torrent: ${err.message}`, { cause: err })
      }
      if (!parsedTorrent?.infoHash) throw new Error('В .torrent файле отсутствует info hash')
      this.log.info?.(
        `[session] adding torrent file (${buffer.length} bytes, ` +
        `${parsedTorrent.announce?.length || 0} trackers)`
      )
    }

    const budget = this._computeBudget()
    this.bufferState = budget
    const sessionBufferLimit = budget.effectiveBytes
    const isMagnet = !!magnet
    const magnetTrackers = isMagnet ? this._magnetTrackers(source) : []
    const torrentTrackers = parsedTorrent?.announce || []
    // `null` means "not known yet" (magnet before metadata).
    const torrentPrivate = isMagnet
      ? null
      : (parsedTorrent?.private === true || parsedTorrent?.private === 1)

    // Magnets: add public HTTP fallbacks only when the magnet has no usable
    // public HTTP(S) tracker (retracker.local and LAN hosts do not count).
    // .torrent files: public torrents always get fallbacks because their own
    // trackers are frequently dead/blocked; private torrents never do.
    const sourceTrackers = isMagnet ? magnetTrackers : torrentTrackers
    const hasUsableTracker = sourceTrackers.some(isUsablePublicTracker)
    const fallbackTrackers = isMagnet
      ? (hasUsableTracker ? [] : FALLBACK_TRACKERS)
      : (torrentPrivate ? [] : FALLBACK_TRACKERS)

    if (isMagnet && !hasUsableTracker) {
      this.log.info?.(`[session] no usable HTTP tracker in magnet; adding ${fallbackTrackers.length} fallbacks`)
    } else if (!isMagnet) {
      this.log.info?.(
        `[session] ${torrentPrivate ? 'private' : 'public'} torrent; ` +
        `fallback trackers: ${fallbackTrackers.length}`
      )
    }

    const trackerUrls = [...new Set([...sourceTrackers, ...fallbackTrackers])]
    const session = {
      id: randomId(16),
      mediaToken: randomId(24),
      state: 'adding',
      error: null,
      warnings: [],
      createdAt: Date.now(),
      lastActivity: Date.now(),
      sourceLabel,
      name: name || '',
      infoHash: null,
      torrent: null,
      store: null,
      files: [],
      selectedFileIndex: null,
      totalDownloaded: 0,
      metadataTimer: null,
      bufferLimitBytes: sessionBufferLimit,
      torrentPrivate,
      fallbackTrackers,
      trackerUrls,
      trackerStates: new Map(),
      trackerAnnounceCount: 0,
      trackerAnnounceAt: 0,
      trackerClient: null,
      trackerHooked: false,
      dhtWarning: null,
      lastPeerAt: 0,
      reannounceTimer: null,
      reannounceAttempts: 0,
      probes: new Map(),
      probePromises: new Map(),
      playback: null,
      transcode: null
    }

    if (budget.warning) {
      session.warnings.push(budget.warning)
      this.log.warn?.(`[session] ${budget.warning}`)
    }

    this.active = session

    let torrent
    try {
      torrent = this.client.add(source, {
        store: BoundedMemoryStore,
        storeOpts: { maxBytes: session.bufferLimitBytes },
        storeCacheSlots: 0,
        deselect: true,
        uploads: this.config.uploads ? 10 : 0,
        strategy: 'sequential',
        // Public magnet/.torrent fallback. Private .torrent files keep only
        // their own tracker list.
        ...(fallbackTrackers.length ? { announce: fallbackTrackers } : {})
      })
    } catch (err) {
      this.active = null
      throw err
    }

    session.torrent = torrent

    torrent.once('infoHash', () => {
      const timer = setTimeout(() => this._attachTrackerEvents(session), 0)
      timer.unref?.()
    })
    torrent.on('metadata', () => this._onMetadata(session))
    torrent.on('ready', () => this._onReady(session))
    torrent.on('error', (err) => this._fail(session, errorText(err)))
    torrent.on('warning', (err) => {
      const message = errorText(err)
      session.warnings.push(message)
      if (session.warnings.length > 8) session.warnings.shift()
      if (/no nodes to query/i.test(message)) session.dhtWarning = message
      const trackerUrl = this._trackerFromWarning(message)
      if (trackerUrl) this._setTrackerState(session, trackerUrl, 'error', message)
      this.log.warn?.(`[session] warning: ${message}`)
    })
    torrent.on('trackerAnnounce', () => {
      session.trackerAnnounceCount++
      session.trackerAnnounceAt = Date.now()
    })
    torrent.on('download', (bytes) => {
      session.totalDownloaded += bytes
      session.lastActivity = Date.now()
    })
    torrent.on('peer', () => {
      session.lastPeerAt = Date.now()
      session.lastActivity = Date.now()
    })

    session.metadataTimer = setTimeout(() => {
      if (this.active === session && session.state !== 'ready') {
        const seconds = Math.round(this.config.metadataTimeoutMs / 1000)
        this._fail(session, `Не удалось получить метаданные торрента за ${seconds} секунд. Проверьте magnet, трекеры и доступность пиров.`)
        this._destroyTorrent(session)
      }
    }, this.config.metadataTimeoutMs)
    session.metadataTimer.unref?.()

    session.reannounceTimer = setInterval(() => this._reannounce(session), 20_000)
    session.reannounceTimer.unref?.()

    return this.summary(session)
  }

  _onMetadata (session) {
    if (this.active !== session || !session.torrent || session.torrent.destroyed) return

    const torrent = session.torrent
    this._attachTrackerEvents(session)
    if (session.torrentPrivate === null) session.torrentPrivate = !!torrent.private
    session.infoHash = torrent.infoHash
    session.name = torrent.name || session.name || session.sourceLabel
    session.files = torrent.files.map((file, index) => this._fileInfo(file, index))
    if (Array.isArray(torrent.announce) && torrent.announce.length) {
      session.trackerUrls = [...new Set([...session.trackerUrls, ...torrent.announce])]
    }

    if (session.selectedFileIndex === null) {
      session.selectedFileIndex = this._pickDefaultFile(session.files)
    }

    if (session.state === 'adding') session.state = 'metadata'
    clearTimeout(session.metadataTimer)
    session.metadataTimer = null
    this.log.info?.(`[session] metadata: ${session.name} / ${session.files.length} files / ${torrent.infoHash}`)
  }

  _onReady (session) {
    if (this.active !== session || !session.torrent || session.torrent.destroyed) return
    clearTimeout(session.metadataTimer)
    session.metadataTimer = null
    session.state = 'ready'
    session.store = this._getStore(session)
    if (session.store) {
      const budget = this._computeBudget()
      this.bufferState = budget
      session.bufferLimitBytes = session.store.setMaxBytes(budget.effectiveBytes)
      session.store.on('evict', ({ index, bytes, total }) => {
        session.lastEviction = { index, bytes, total, at: Date.now() }
      })
    }
    this.log.info?.(`[session] ready: ${session.name} / peers ${session.torrent.numPeers}`)
  }

  _fail (session, message) {
    if (this.active !== session) return
    session.state = 'error'
    session.error = message
    this.log.error?.(`[session] ${message}`)
  }

  _getStore (session) {
    try {
      return session.torrent?.store?.store || null
    } catch {
      return null
    }
  }

  _computeBudget () {
    let freeBytes = 0
    let totalBytes = 0
    try {
      freeBytes = freeMemoryBytes()
      totalBytes = os.totalmem()
    } catch {
      // Free memory is not available on every exotic platform; the budget
      // module falls back to a safe 256 MB minimum.
    }
    return {
      ...computeBufferBudget({
        mode: this.config.bufferMode,
        fixedBytes: this.config.bufferLimitBytes,
        freeBytes,
        totalBytes,
        minDynamicBytes: this.config.dynamicBufferMinBytes,
        maxDynamicBytes: this.config.dynamicBufferMaxBytes
      }),
      updatedAt: Date.now()
    }
  }

  _refreshBufferBudget ({ force = false } = {}) {
    const next = this._computeBudget()
    this.bufferState = next
    const session = this.active
    if (!session) return next

    const store = session.store || this._getStore(session)
    if (!store) {
      session.bufferLimitBytes = next.effectiveBytes
      return next
    }

    const current = Number(store.maxBytes) || 0
    const threshold = 128 * 1024 ** 2
    if (force || Math.abs(next.effectiveBytes - current) >= threshold) {
      const applied = store.setMaxBytes(next.effectiveBytes)
      session.bufferLimitBytes = applied
      if (applied !== current) {
        this.log.info?.(
          `[buffer] ${next.mode} limit ${Math.round(current / 1024 ** 2)} MB -> ` +
          `${Math.round(applied / 1024 ** 2)} MB (free ${Math.round(next.freeBytes / 1024 ** 2)} MB)`
        )
      }
    }
    return next
  }

  bufferStatus () {
    if (this.active) this._refreshBufferBudget()
    else this.bufferState = this._computeBudget()
    return {
      ...this.bufferState,
      configuredFixedBytes: this.config.bufferLimitBytes,
      activeSession: this.active?.id || null,
      videoEncoder: this.config.videoEncoder,
      uploads: !!this.config.uploads
    }
  }

  updateBufferSettings ({ mode, limitBytes, videoEncoder, uploads } = {}) {
    let nextMode
    let nextLimit
    let nextEncoder
    let nextUploads
    if (mode !== undefined) {
      if (mode !== 'fixed' && mode !== 'dynamic') throw new Error('bufferMode должен быть fixed или dynamic')
      nextMode = mode
    }
    if (limitBytes !== undefined) {
      const value = Number(limitBytes)
      if (!Number.isFinite(value) || value < MIN_FIXED_BUFFER_BYTES || value > MAX_FIXED_BUFFER_BYTES) {
        throw new Error('Фиксированный буфер должен быть от 1 до 5 ГБ')
      }
      nextLimit = value
    }
    if (videoEncoder !== undefined) {
      const value = String(videoEncoder || '').toLowerCase()
      if (!VIDEO_ENCODER_MODES.includes(value)) {
        throw new Error(`videoEncoder должен быть одним из: ${VIDEO_ENCODER_MODES.join(', ')}`)
      }
      nextEncoder = value
    }
    if (uploads !== undefined) nextUploads = !!uploads

    // Validate everything first: a rejected request must not leave the shared
    // in-memory config different from what is stored in config.json.
    if (nextMode !== undefined) this.config.bufferMode = nextMode
    if (nextLimit !== undefined) this.config.bufferLimitBytes = nextLimit
    if (nextEncoder !== undefined) this.config.videoEncoder = nextEncoder
    if (nextUploads !== undefined) this.config.uploads = nextUploads
    this._refreshBufferBudget({ force: true })
    return this.bufferStatus()
  }

  _fileInfo (file, index) {
    return {
      index,
      name: file.name,
      path: file.path,
      length: file.length,
      offset: file.offset,
      type: file.type || mimeFor(file.name),
      isVideo: isVideo(file.name),
      isSubtitle: isSubtitle(file.name),
      isAudio: isAudio(file.name)
    }
  }

  _pickDefaultFile (files) {
    const videos = files.filter(file => file.isVideo)
    const audios = files.filter(file => file.isAudio)
    const pool = videos.length ? videos : audios
    if (!pool.length) return null
    const nameOf = file => String(file.path || file.name || '')
    const sampleLike = file => /(^|[\\/._ -])(sample|trailer|трейлер)([._ -]|$)/i.test(nameOf(file))
    const real = pool.filter(file => !sampleLike(file))
    const candidates = real.length ? real : pool
    const largest = candidates.reduce((best, file) => (file.length > best.length ? file : best))
    // A season pack / multi-part movie: several files of comparable size.
    // Start with the first one in natural order instead of an arbitrary pick.
    const comparable = candidates.filter(file => file.length >= largest.length * 0.75)
    if (comparable.length > 1) {
      const natural = (a, b) => nameOf(a).localeCompare(nameOf(b), 'ru', { numeric: true, sensitivity: 'base' })
      return comparable.slice().sort(natural)[0].index
    }
    return largest.index
  }

  summary (session = this.active) {
    if (!session) return null
    const torrent = session.torrent
    return {
      id: session.id,
      state: session.state,
      error: session.error,
      warnings: session.warnings.slice(-4),
      name: session.name || session.sourceLabel,
      infoHash: session.infoHash || torrent?.infoHash || null,
      createdAt: session.createdAt,
      files: session.files,
      selectedFileIndex: session.selectedFileIndex,
      selectedFile: session.files.find(file => file.index === session.selectedFileIndex) || null,
      playerUrl: `${this.playerOrigin}/play/${session.id}`,
      mediaToken: session.mediaToken,
      bufferMode: this.config.bufferMode,
      bufferLimit: session.bufferLimitBytes || this.bufferState.effectiveBytes,
      private: !!session.torrentPrivate,
      fallbackTrackers: session.fallbackTrackers?.length || 0,
      ...this._trackerInfo(session),
      playback: session.playback || null,
      mediaUrl: session.selectedFileIndex === null
        ? null
        : `${this.origin}/media/${session.id}/${session.selectedFileIndex}?k=${session.mediaToken}`
    }
  }

  getSession (id) {
    if (!this.active || this.active.id !== id) return null
    return this.active
  }

  touch (session) {
    if (session) session.lastActivity = Date.now()
  }

  async selectFile (session, index) {
    const file = session?.files.find(item => item.index === index)
    if (!file) throw new Error('Файл не найден в торренте')
    if (session.selectedFileIndex !== index) {
      this.stopTranscode(session, 'file-changed')
      session.playback = null
    }
    session.selectedFileIndex = index
    session.lastActivity = Date.now()
    const playback = await this.getPlayback(session, index)
    return {
      file,
      mediaUrl: `${this.origin}/media/${session.id}/${index}?k=${session.mediaToken}`,
      inputUrl: this.getInputUrl(session, index),
      playback
    }
  }

  getInputUrl (session, index) {
    return `${this.origin}/input/${session.id}/${index}?k=${session.mediaToken}`
  }

  async getPlayback (session, index, { force = false } = {}) {
    if (!force && session.probes.has(index)) return session.probes.get(index)
    if (!force && session.probePromises.has(index)) return session.probePromises.get(index)

    const promise = (async () => {
      let playback
      if (!this.ffprobeAvailable) {
        playback = analyzeProbe(null, {
          ffmpegAvailable: this.ffmpegAvailable,
          ffprobeAvailable: false
        })
        playback.reason = 'ffprobe не найден; пробую прямой режим (ffmpeg ставится скриптом scripts/setup.ps1)'
      } else {
        try {
          const input = this.getInputUrl(session, index)
          const probe = await probeFile(input, 25_000)
          playback = analyzeProbe(probe, {
            ffmpegAvailable: this.ffmpegAvailable,
            ffprobeAvailable: true
          })
          this.log.info?.(
            `[probe] file ${index}: ${playback.mode} / ${playback.video?.codec || 'no-video'} + ` +
            `${playback.audioTracks?.map(a => a.codec).join(',') || 'no-audio'} / ${Math.round(playback.duration)}s`
          )
        } catch (err) {
          this.log.warn?.(`[probe] file ${index}: ${err.message}`)
          playback = analyzeProbe(null, {
            ffmpegAvailable: this.ffmpegAvailable,
            ffprobeAvailable: true
          })
          playback.reason = `Не удалось проанализировать кодеки: ${err.message}`
          // Usually caused by missing peers. Do not cache it: once peers
          // connect, the player may retry the probe and pick the right mode.
          playback.probeFailed = true
        }
      }
      if (playback.probeFailed) session.probes.delete(index)
      else session.probes.set(index, playback)
      if (session.selectedFileIndex === index) session.playback = playback
      return playback
    })()

    session.probePromises.set(index, promise)
    try {
      return await promise
    } finally {
      session.probePromises.delete(index)
    }
  }

  stopTranscode (session, reason = 'stopped') {
    if (!session?.transcode) return
    const transcode = session.transcode
    session.transcode = null
    try {
      transcode.stop(reason)
    } catch (err) {
      this.log.warn?.(`[transcode] stop: ${err.message}`)
    }
  }

  getFile (session, index) {
    if (!session?.torrent || session.torrent.destroyed) return null
    return session.torrent.files[index] || null
  }

  listSubtitles (session) {
    return session.files.filter(file => file.isSubtitle)
  }

  async getSubtitleVtt (session, index) {
    const file = this.getFile(session, index)
    const info = session?.files?.find(item => item.index === index)
    if (!file || !info?.isSubtitle) {
      const err = new Error('Субтитры не найдены')
      err.status = 404
      throw err
    }
    if (file.length > 8 * 1024 * 1024) throw new Error('Файл субтитров слишком большой')
    const buffer = Buffer.from(await file.arrayBuffer())
    return {
      name: file.name,
      vtt: subtitlesToVtt(file.name, buffer)
    }
  }

  stats (session) {
    if (!session) return null
    const torrent = session.torrent
    const store = session.store || this._getStore(session)
    const storeStats = store ? store.stats() : null
    const selected = session.files.find(file => file.index === session.selectedFileIndex) || null
    let bufferedRanges = []
    let bufferedPieces = 0

    if (torrent && torrent.bitfield && selected) {
      const file = torrent.files[selected.index]
      if (file) {
        const pieceLength = torrent.pieceLength
        const fileStart = file.offset
        const fileEnd = file.offset + file.length - 1
        let rangeStart = null
        let rangeEnd = null

        for (let piece = file._startPiece; piece <= file._endPiece; piece++) {
          if (!torrent.bitfield.get(piece)) continue
          bufferedPieces++
          const pieceStart = Math.max(fileStart, piece * pieceLength) - fileStart
          const pieceEnd = Math.min(fileEnd, (piece + 1) * pieceLength - 1) - fileStart
          if (rangeStart === null) {
            rangeStart = pieceStart
            rangeEnd = pieceEnd
          } else if (pieceStart <= rangeEnd + 1) {
            rangeEnd = pieceEnd
          } else {
            bufferedRanges.push([rangeStart, rangeEnd])
            rangeStart = pieceStart
            rangeEnd = pieceEnd
          }
        }
        if (rangeStart !== null) bufferedRanges.push([rangeStart, rangeEnd])
        if (bufferedRanges.length > 24) {
          bufferedRanges = [...bufferedRanges.slice(0, 12), ...bufferedRanges.slice(-12)]
        }
      }
    }

    const file = selected ? torrent?.files[selected.index] : null

    return {
      id: session.id,
      state: session.state,
      error: session.error,
      name: session.name || session.sourceLabel,
      infoHash: session.infoHash,
      selectedFileIndex: session.selectedFileIndex,
      selectedFile: selected,
      createdAt: session.createdAt,
      totalDownloaded: session.totalDownloaded,
      buffer: storeStats,
      bufferMode: this.config.bufferMode,
      bufferLimit: storeStats?.maxBytes || session.bufferLimitBytes || this.bufferState.effectiveBytes,
      bufferTarget: this.bufferState.targetBytes,
      bufferReserve: this.bufferState.reserveBytes,
      bufferLimitedBySystem: this.bufferState.limitedBySystem,
      bufferedPieces,
      bufferedRanges,
      fileProgress: file?.progress ?? null,
      fileDownloaded: file?.downloaded ?? null,
      peers: torrent?.numPeers ?? 0,
      downloaded: torrent?.downloaded ?? 0,
      uploaded: torrent?.uploaded ?? 0,
      downloadSpeed: torrent?.downloadSpeed ?? 0,
      uploadSpeed: torrent?.uploadSpeed ?? 0,
      progress: torrent?.progress ?? 0,
      ratio: torrent?.ratio ?? 0,
      lastEviction: session.lastEviction || null,
      lastPeerAt: session.lastPeerAt || 0,
      private: !!session.torrentPrivate,
      fallbackTrackers: session.fallbackTrackers?.length || 0,
      ...this._trackerInfo(session),
      playbackMode: session.playback?.mode || null,
      videoEncoder: session.videoEncoder || null,
      transcode: session.transcode?.info?.() || null,
      memory: {
        rss: process.memoryUsage().rss,
        heapUsed: process.memoryUsage().heapUsed,
        free: freeMemoryBytes(),
        total: os.totalmem()
      }
    }
  }

  async stopSession (reason = 'stopped') {
    const session = this.active
    if (!session) return
    this.active = null
    clearTimeout(session.metadataTimer)
    clearInterval(session.reannounceTimer)
    this.stopTranscode(session, reason)
    this.log.info?.(`[session] stopping ${session.id} (${reason})`)

    const torrent = session.torrent
    session.torrent = null
    session.store = null
    if (torrent && !torrent.destroyed) {
      await new Promise((resolve) => {
        let settled = false
        const done = () => {
          if (settled) return
          settled = true
          resolve()
        }
        const timer = setTimeout(done, 5000)
        timer.unref?.()
        try {
          torrent.destroy({ destroyStore: true }, done)
        } catch {
          done()
        }
      })
    }
  }

  _destroyTorrent (session) {
    clearInterval(session.reannounceTimer)
    const torrent = session.torrent
    session.torrent = null
    session.store = null
    if (torrent && !torrent.destroyed) {
      try {
        torrent.destroy({ destroyStore: true })
      } catch {
        // ignore
      }
    }
  }

  _checkIdle () {
    const session = this.active
    if (!session) return
    if (Date.now() - session.lastActivity > this.config.idleTimeoutMs) {
      this.log.info?.(`[session] idle timeout for ${session.id}`)
      this.stopSession('idle').catch(err => this.log.warn?.(err.message))
    }
  }

  async destroy () {
    clearInterval(this._idleTimer)
    clearInterval(this._bufferTimer)
    await this.stopSession('shutdown')
  }
}
