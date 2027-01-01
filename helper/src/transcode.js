import { spawn } from 'node:child_process'

import {
  FFMPEG,
  Mp4Segmenter,
  extractAvcMime,
  videoEncoderLabel
} from './media-tools.js'

export class TranscodeSession {
  constructor ({
    session,
    fileIndex,
    requestedStart,
    start,
    audioIndex,
    audioTrack,
    playback,
    args,
    ws,
    encoder = 'libx264',
    fallback = null,
    onFallback = null,
    log = console
  }) {
    this.session = session
    this.fileIndex = fileIndex
    this.requestedStart = requestedStart
    this.start = start
    this.audioIndex = audioIndex
    this.audioTrack = audioTrack
    this.playback = playback
    this.args = args
    this.ws = ws
    this.encoder = encoder
    this.fallback = fallback
    this.onFallback = onFallback
    this.fallbackUsed = false
    this.attempt = 0
    this.log = log

    this.child = null
    this.segmenter = null
    this.init = null
    this.initSent = false
    this.credits = 0
    this.mediaQueue = []
    this.segments = 0
    this.bytes = 0
    this.startedAt = Date.now()
    this.stopped = false
    this.wsClosed = false
    this.initTimer = null
    this.endTimer = null
    this.stderr = []
    this.childExited = false
    this.sentEnd = false

    this._onMessage = (data) => this._handleMessage(data)
    this._onClose = () => this.stop('ws-closed')
    this._onError = () => this.stop('ws-error')
  }

  begin () {
    if (!FFMPEG) {
      this._sendError('ffmpeg не найден. Запустите scripts/setup.ps1 в папке проекта, чтобы скачать его автоматически.')
      return
    }

    this.ws.on('message', this._onMessage)
    this.ws.on('close', this._onClose)
    this.ws.on('error', this._onError)

    this._spawnAttempt(this.args, this.encoder)

    this.ws.send(JSON.stringify({ type: 'status', message: 'Запускаю ffmpeg…' }))
  }

  _spawnAttempt (args, encoder) {
    this.attempt++
    this.encoder = encoder
    const attempt = this.attempt

    this.segmenter = new Mp4Segmenter({
      onInit: (init) => this._onInit(init),
      onSegment: (segment) => this._onSegment(segment)
    })
    this.stderr = []
    this.init = null
    this.initSent = false
    this.mediaQueue = []
    clearTimeout(this.endTimer)
    this.endTimer = null
    this.childExited = false
    this.sentEnd = false
    this.segments = 0
    this.bytes = 0

    this.log.info?.(
      `[transcode] start file ${this.fileIndex} at ${this.start.toFixed(2)}s ` +
      `(requested ${this.requestedStart.toFixed(2)}s), audio ${this.audioIndex}, ` +
      `encoder ${encoder}${this.attempt > 1 ? ' (fallback)' : ''}`
    )

    // Handlers of a killed process can still fire while the fallback is
    // starting, so ignore anything that is not from the current attempt.
    const isCurrent = () => !this.stopped && attempt === this.attempt

    try {
      this.child = spawn(FFMPEG, args, { windowsHide: true })
    } catch (err) {
      this._handleFailure(`ffmpeg: ${err.message}`)
      return
    }

    this.child.stdout.on('data', (chunk) => {
      if (isCurrent()) this.segmenter.push(chunk)
    })
    this.child.stderr.on('data', (chunk) => {
      if (!isCurrent()) return
      this.stderr.push(chunk)
      if (this.stderr.length > 30) this.stderr.shift()
    })
    this.child.on('error', (err) => {
      if (isCurrent()) this._handleFailure(`ffmpeg: ${err.message}`)
    })
    this.child.on('close', (code) => {
      if (!isCurrent()) return
      this.segmenter.end()
      if (code !== 0) {
        const tail = Buffer.concat(this.stderr).toString('utf8').trim().split('\n').slice(-4).join('\n')
        this._handleFailure(`ffmpeg завершился с кодом ${code}${tail ? `: ${tail}` : ''}`)
        return
      }
      if (!this.init) {
        this._handleFailure('ffmpeg завершился, не выдав MP4-сегмент')
        return
      }
      // Report EOF only after every queued segment has been sent. Stopping
      // instantly here used to drop the last few seconds when the player had
      // no outstanding credits.
      this.childExited = true
      this._maybeSendEnd()
    })

    clearTimeout(this.initTimer)
    this.initTimer = setTimeout(() => {
      if (attempt === this.attempt && !this.init && !this.stopped) {
        this._handleFailure('ffmpeg не выдал начальный MP4-сегмент за 30 секунд')
      }
    }, 30_000)
    this.initTimer.unref?.()
  }

  _handleFailure (message) {
    if (this.stopped) return
    // A retry is only safe before any segment reached MSE: restarting later
    // would duplicate media the player has already appended.
    if (this.fallback && !this.fallbackUsed && !this.init) {
      this.fallbackUsed = true
      const { encoder, args } = this.fallback
      this.log.warn?.(`[transcode] ${message}; fallback to ${encoder}`)
      try { this.onFallback?.(this.encoder, encoder) } catch {}
      this._send({
        type: 'status',
        message: `${videoEncoderLabel(this.encoder)} недоступен, переключаюсь на ${videoEncoderLabel(encoder)}…`
      })
      if (this.child && !this.child.killed) {
        try { this.child.kill() } catch {}
      }
      this._spawnAttempt(args, encoder)
      return
    }
    this._sendError(message)
  }

  _onInit (init) {
    if (this.stopped) return
    this.init = init
    clearTimeout(this.initTimer)
    this.initTimer = null
    const mime = extractAvcMime(init, this.audioIndex !== null && this.audioIndex !== undefined)
    this.log.info?.(`[transcode] init ${init.length} bytes, ${mime}`)
    this._send({
      type: 'init',
      mime,
      duration: this.playback.duration,
      start: this.start,
      requestedStart: this.requestedStart,
      audioIndex: this.audioIndex,
      audioTracks: this.playback.audioTracks,
      video: this.playback.video,
      audio: this.audioTrack
    })
    this.pump()
  }

  _onSegment (segment) {
    if (this.stopped) return
    this.mediaQueue.push(segment)
    this.segments++
    this.bytes += segment.length
    this.pump()
  }

  _handleMessage (raw) {
    if (this.stopped) return
    let message
    try {
      message = JSON.parse(String(raw))
    } catch {
      return
    }
    if (message.type === 'credits') {
      const n = Math.max(0, Math.min(12, Number(message.n) || 0))
      this.credits = Math.min(12, this.credits + n)
      if (this.credits > 0 && this.child?.stdout.isPaused()) this.child.stdout.resume()
      this.pump()
    }
  }

  pump () {
    if (this.stopped || this.wsClosed || !this.init) return
    if (!this.initSent) {
      if (this.credits <= 0) {
        this.child?.stdout.pause()
        return
      }
      this._sendBinary(1, this.init)
      this.initSent = true
      this.credits--
    }

    while (this.credits > 0 && this.mediaQueue.length > 0) {
      const segment = this.mediaQueue.shift()
      this._sendBinary(2, segment)
      this.credits--
    }

    if (this.credits <= 0 || this.mediaQueue.length > 20) {
      this.child?.stdout.pause()
    } else {
      this.child?.stdout.resume()
    }
    this._maybeSendEnd()
  }

  _maybeSendEnd () {
    if (this.stopped || this.wsClosed || this.sentEnd) return
    if (!this.childExited || !this.initSent || this.mediaQueue.length > 0) return
    this.sentEnd = true
    this._send({ type: 'end' })
    clearTimeout(this.endTimer)
    // Keep the socket open long enough for the player to append the tail and
    // finish the MediaSource; the client normally closes it sooner.
    this.endTimer = setTimeout(() => this.stop('ffmpeg-done'), 10_000)
    this.endTimer.unref?.()
  }

  _send (object) {
    if (this.wsClosed || this.stopped) return
    if (this.ws.readyState !== 1) return
    try {
      this.ws.send(JSON.stringify(object))
    } catch {
      // ignore
    }
  }

  _sendBinary (tag, buffer) {
    if (this.wsClosed || this.stopped) return
    if (this.ws.readyState !== 1) return
    try {
      this.ws.send(Buffer.concat([Buffer.from([tag]), buffer]))
    } catch {
      // ignore
    }
  }

  _sendError (message) {
    this.log.warn?.(`[transcode] ${message}`)
    this._send({ type: 'error', message })
    this.stop('error', true)
  }

  stop (reason = 'stopped', keepSocket = false) {
    if (this.stopped) return
    this.stopped = true
    clearTimeout(this.initTimer)
    this.initTimer = null
    clearTimeout(this.endTimer)
    this.endTimer = null
    this.mediaQueue = []

    if (this.child && !this.child.killed) {
      try { this.child.kill() } catch {}
    }

    try {
      this.ws.removeListener('message', this._onMessage)
      this.ws.removeListener('close', this._onClose)
      this.ws.removeListener('error', this._onError)
    } catch {}

    if (!keepSocket && !this.wsClosed && this.ws.readyState === 1) {
      try { this.ws.close(1000, reason) } catch {}
    }
    this.wsClosed = true
    if (this.session?.transcode === this) this.session.transcode = null
    this.log.info?.(`[transcode] stop (${reason}), segments=${this.segments}`)
  }

  info () {
    return {
      active: !this.stopped,
      fileIndex: this.fileIndex,
      audioIndex: this.audioIndex,
      encoder: this.encoder,
      fallbackUsed: this.fallbackUsed,
      start: this.start,
      requestedStart: this.requestedStart,
      segments: this.segments,
      bytes: this.bytes,
      startedAt: this.startedAt
    }
  }
}
