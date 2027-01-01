import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import WebTorrent from 'webtorrent'
import { WebSocketServer } from 'ws'

import './webtorrent-compat.js'

import {
  APP_NAME,
  APP_VERSION,
  PORT_SCAN_COUNT,
  isAllowedOrigin,
  isExtensionOrigin,
  loadConfig,
  saveConfig
} from './config.js'
import {
  FFMPEG,
  buildFfmpegArgs,
  detectVideoEncoders,
  videoEncoderFor
} from './media-tools.js'
import { SessionManager } from './session-manager.js'
import { TranscodeSession } from './transcode.js'
import { escapeHtml, formatBytes, mimeFor, parseRange } from './util.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const playerDir = path.join(__dirname, 'player')

const config = loadConfig()
const log = {
  info: (...args) => console.log(...args),
  warn: (...args) => console.warn(...args),
  error: (...args) => console.error(...args)
}

const availableEncoders = detectVideoEncoders(FFMPEG)
let preferredEncoder = videoEncoderFor(config.videoEncoder, availableEncoders)
log.info(
  `[media] video encoder: ${preferredEncoder || 'unavailable'} ` +
  `(available: ${Object.keys(availableEncoders).filter(key => availableEncoders[key]).join(', ') || 'none'})`
)

let sessionManager = null
let server = null
let wss = null
let statusHtml = ''

const client = new WebTorrent({
  dht: {
    bootstrap: [
      'router.bittorrent.com:6881',
      'router.utorrent.com:6881',
      'dht.transmissionbt.com:6881',
      'dht.libtorrent.org:25401',
      'router.bitcomet.com:6881'
    ]
  },
  tracker: true,
  lsd: true,
  utPex: true,
  // Classic TCP peers only. With uTP enabled WebTorrent queues every IPv4 peer
  // as a uTP connection first; the Windows uTP transport often never completes
  // the handshake with qBittorrent/libtorrent peers, and TCP is only tried
  // after ~30 s of retries. uTP also gains nothing here: our own listener still
  // accepts TCP, which every BitTorrent client speaks.
  utp: false,
  maxConns: 120,
  natUpnp: false,
  natPmp: false
})

client.on('error', (err) => log.error('[webtorrent]', err.message))
client.on('warning', (err) => log.warn('[webtorrent] warning:', err.message))
client.on('listening', () => {
  log.info(`[webtorrent] TCP port ${client.torrentPort}, DHT port ${client.dhtPort || '-'}`)
})

function corsHeaders (req) {
  const origin = req.headers.origin
  if (!origin) return {}
  if (isAllowedOrigin(origin, config)) {
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Credentials': 'true',
      Vary: 'Origin'
    }
  }
  return {}
}

function sendJson (req, res, status, body) {
  const payload = Buffer.from(JSON.stringify(body))
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...corsHeaders(req)
  })
  res.end(payload)
}

function sendText (req, res, status, body, type = 'text/plain; charset=utf-8') {
  const payload = Buffer.from(String(body))
  res.writeHead(status, {
    'Content-Type': type,
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...corsHeaders(req)
  })
  res.end(payload)
}

function sendError (req, res, status, message) {
  sendJson(req, res, status, { ok: false, error: message })
}

function readBody (req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('Слишком большой запрос'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function readJsonBody (req) {
  const raw = await readBody(req)
  if (!raw.length) return {}
  try {
    return JSON.parse(raw.toString('utf8'))
  } catch {
    throw new Error('Некорректный JSON')
  }
}

function originOf (req) {
  const origin = req.headers.origin
  if (origin) return origin
  const referer = req.headers.referer
  if (!referer) return null
  try {
    return new URL(referer).origin
  } catch {
    return null
  }
}

function isHelperOrigin (req) {
  const origin = originOf(req)
  if (!origin) return true
  return origin === `http://127.0.0.1:${sessionManager?.port}` ||
    origin === `http://localhost:${sessionManager?.port}` ||
    origin === `http://[::1]:${sessionManager?.port}`
}

function isAuthorized (req) {
  const auth = req.headers.authorization || ''
  if (auth === `Bearer ${config.token}`) return true
  return isHelperOrigin(req)
}

function requireAuth (req, res) {
  if (isAuthorized(req)) return true
  sendError(req, res, 401, 'Нужен токен helper-а.')
  return false
}

function checkHost (req) {
  const host = req.headers.host
  if (!host) return false
  const allowed = [
    `127.0.0.1:${sessionManager?.port}`,
    `localhost:${sessionManager?.port}`,
    `[::1]:${sessionManager?.port}`
  ]
  return allowed.includes(host)
}

function authFromMediaToken (req, url) {
  const token = url.searchParams.get('k')
  return token && sessionManager?.active?.mediaToken === token
}

function sessionFromUrl (url) {
  const match = /^\/api\/sessions\/([a-f0-9]+)(?:\/(.*))?$/.exec(url.pathname)
  if (!match) return null
  return { session: sessionManager?.getSession(match[1]), tail: match[2] || '' }
}

async function handleApi (req, res, url) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      ...corsHeaders(req),
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Max-Age': '600',
      'Content-Length': '0'
    })
    res.end()
    return
  }

  if (url.pathname === '/api/health') {
    const buffer = sessionManager?.bufferStatus() || null
    sendJson(req, res, 200, {
      ok: true,
      app: 'torplayer-helper',
      version: APP_VERSION,
      port: sessionManager?.port || null,
      bufferLimitBytes: buffer?.effectiveBytes || config.bufferLimitBytes,
      buffer,
      active: sessionManager?.active
        ? {
            id: sessionManager.active.id,
            state: sessionManager.active.state,
            name: sessionManager.active.name
          }
        : null
    })
    return
  }

  if (url.pathname === '/api/pair') {
    const origin = req.headers.origin
    if (!isExtensionOrigin(origin)) {
      sendError(req, res, 403, 'Pairing разрешён только Chrome-расширению')
      return
    }
    if (!config.allowedOrigins.includes(origin)) {
      if (config.allowedOrigins.length === 0) {
        config.allowedOrigins.push(origin)
        saveConfig(config)
      } else {
        sendError(req, res, 403, `Расширение ${origin} не разрешено. Удалите ${config.configFile} и перезапустите helper.`)
        return
      }
    }
    const buffer = sessionManager?.bufferStatus() || null
    sendJson(req, res, 200, {
      ok: true,
      token: config.token,
      port: sessionManager?.port,
      bufferLimitBytes: buffer?.effectiveBytes || config.bufferLimitBytes,
      buffer
    })
    return
  }

  if (url.pathname === '/api/settings') {
    if (!requireAuth(req, res)) return
    if (req.method === 'GET') {
      sendJson(req, res, 200, { ok: true, settings: sessionManager.bufferStatus() })
      return
    }
    if (req.method === 'POST') {
      try {
        const body = await readJsonBody(req)
        const settings = sessionManager.updateBufferSettings({
          mode: body.bufferMode,
          limitBytes: body.bufferLimitBytes,
          videoEncoder: body.videoEncoder,
          uploads: body.uploads
        })
        preferredEncoder = videoEncoderFor(config.videoEncoder, availableEncoders)
        saveConfig(config)
        sendJson(req, res, 200, { ok: true, settings })
      } catch (err) {
        sendError(req, res, 400, err.message)
      }
      return
    }
  }

  if (url.pathname === '/api/status') {
    if (!requireAuth(req, res)) return
    sendJson(req, res, 200, {
      ok: true,
      active: sessionManager?.summary() || null,
      stats: sessionManager?.active ? sessionManager.stats(sessionManager.active) : null,
      settings: sessionManager?.bufferStatus() || null,
      dataDir: config.dataDir,
      logFile: path.join(config.dataDir, 'logs', 'helper.log')
    })
    return
  }

  if (url.pathname === '/api/shutdown' && req.method === 'POST') {
    if (!requireAuth(req, res)) return
    sendJson(req, res, 200, { ok: true })
    setTimeout(() => {
      shutdown('api').catch((err) => {
        log.warn?.(err?.message || String(err))
        process.exit(0)
      })
    }, 150)
    return
  }

  if (url.pathname === '/api/sessions' && req.method === 'POST') {
    if (!requireAuth(req, res)) return
    try {
      const body = await readJsonBody(req)
      if (body.bufferMode !== undefined || body.bufferLimitBytes !== undefined) {
        // Apply and persist before the session is created: if the torrent is
        // rejected afterwards, the saved settings still match the running helper.
        sessionManager.updateBufferSettings({
          mode: body.bufferMode,
          limitBytes: body.bufferLimitBytes
        })
        saveConfig(config)
      }
      const summary = await sessionManager.createSession(body)
      sendJson(req, res, 200, { ok: true, session: summary, playerUrl: summary.playerUrl })
    } catch (err) {
      sendError(req, res, 400, err.message)
    }
    return
  }

  if (url.pathname === '/api/stop' && req.method === 'POST') {
    if (!requireAuth(req, res)) return
    try {
      await sessionManager.stopSession('extension')
      sendJson(req, res, 200, { ok: true })
    } catch (err) {
      sendError(req, res, 500, err.message)
    }
    return
  }

  const parsed = sessionFromUrl(url)
  if (parsed) {
    const { session, tail } = parsed
    if (!requireAuth(req, res)) return
    if (!session) {
      sendError(req, res, 404, 'Сессия не найдена или уже закрыта')
      return
    }

    sessionManager.touch(session)

    if (!tail && req.method === 'GET') {
      sendJson(req, res, 200, {
        ok: true,
        session: sessionManager.summary(session),
        stats: sessionManager.stats(session)
      })
      return
    }

    if (tail === 'stats' && req.method === 'GET') {
      sendJson(req, res, 200, { ok: true, stats: sessionManager.stats(session) })
      return
    }

    if (tail === 'subtitles' && req.method === 'GET') {
      sendJson(req, res, 200, { ok: true, subtitles: sessionManager.listSubtitles(session) })
      return
    }

    if (tail === 'file' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req)
        const result = await sessionManager.selectFile(session, Number(body.index))
        sendJson(req, res, 200, { ok: true, ...result })
      } catch (err) {
        sendError(req, res, 400, err.message)
      }
      return
    }

    if (!tail && req.method === 'DELETE') {
      await sessionManager.stopSession('player')
      sendJson(req, res, 200, { ok: true })
      return
    }
  }

  sendError(req, res, 404, 'Неизвестный API-метод')
}

/**
 * The browser and ffmpeg abort Range requests all the time (seeking, closing
 * the player). Those aborts are routine and must not flood the log as warnings.
 */
function isAbortError (err) {
  if (!err) return false
  const code = err.code || ''
  if (['ERR_STREAM_PREMATURE_CLOSE', 'ERR_STREAM_DESTROYED', 'ECONNRESET', 'EPIPE'].includes(code)) return true
  return /premature close|writable stream closed|stream was destroyed|aborted/i.test(String(err.message || ''))
}

async function handleMedia (req, res, url) {
  const match = /^\/media\/([a-f0-9]+)\/(\d+)$/.exec(url.pathname)
  if (!match) {
    sendError(req, res, 404, 'Медиа не найдено')
    return
  }
  if (!authFromMediaToken(req, url)) {
    sendError(req, res, 403, 'Неверный токен медиа')
    return
  }

  const session = sessionManager.getSession(match[1])
  const index = Number(match[2])
  if (!session || session.state !== 'ready') {
    sendError(req, res, 409, 'Торрент ещё не готов')
    return
  }
  const file = sessionManager.getFile(session, index)
  if (!file) {
    sendError(req, res, 404, 'Файл не найден')
    return
  }

  sessionManager.touch(session)
  const size = file.length
  if (!size || size <= 0) {
    sendError(req, res, 416, 'Пустой файл')
    return
  }

  const range = parseRange(req.headers.range, size, config.maxRangeBytes)
  if (!range) {
    res.writeHead(416, {
      'Content-Range': `bytes */${size}`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    })
    res.end()
    return
  }

  const { start, end } = range
  const length = end - start + 1
  const torrent = session.torrent
  const pieceLength = torrent.pieceLength
  const fileStart = file.offset
  const startPiece = Math.floor((fileStart + start) / pieceLength)
  const endPiece = Math.floor((fileStart + end) / pieceLength)
  const store = session.store || sessionManager._getStore?.(session)
  const status = range.partial ? 206 : 200

  const headers = {
    'Content-Type': mimeFor(file.name),
    'Content-Length': length,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store, no-transform',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  }
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`

  if (req.method === 'HEAD') {
    res.writeHead(status, headers)
    res.end()
    return
  }

  if (store) store.protectPieces(startPiece, endPiece)
  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    if (store) store.unprotectPieces(startPiece, endPiece)
    if (stream && !stream.destroyed) stream.destroy()
  }

  let stream
  try {
    stream = file.createReadStream({ start, end })
  } catch (err) {
    if (store) store.unprotectPieces(startPiece, endPiece)
    sendError(req, res, 500, err.message)
    return
  }

  res.writeHead(status, headers)
  res.flushHeaders?.()
  stream.on('error', (err) => {
    if (!isAbortError(err)) log.warn(`[media] stream error: ${err.message}`)
    cleanup()
    if (!res.headersSent) res.writeHead(500)
    res.destroy(err)
  })
  stream.pipe(res)
  // req 'close' fires after the request body is complete in newer Node
  // versions, so rely on the response closing instead.
  res.on('close', cleanup)
  stream.on('end', cleanup)
}

async function handleInput (req, res, url) {
  const match = /^\/input\/([a-f0-9]+)\/(\d+)$/.exec(url.pathname)
  if (!match) {
    sendError(req, res, 404, 'Входной поток не найден')
    return
  }
  if (!authFromMediaToken(req, url)) {
    sendError(req, res, 403, 'Неверный токен медиа')
    return
  }
  const session = sessionManager.getSession(match[1])
  const index = Number(match[2])
  if (!session || session.state !== 'ready') {
    sendError(req, res, 409, 'Торрент ещё не готов')
    return
  }
  const file = sessionManager.getFile(session, index)
  if (!file) {
    sendError(req, res, 404, 'Файл не найден')
    return
  }

  sessionManager.touch(session)
  const size = file.length
  if (!size || size <= 0) {
    sendError(req, res, 416, 'Пустой файл')
    return
  }
  const range = parseRange(req.headers.range, size, size)
  if (!range) {
    res.writeHead(416, { 'Content-Range': `bytes */${size}`, 'Cache-Control': 'no-store' })
    res.end()
    return
  }

  const { start, end } = range
  const length = end - start + 1
  const status = range.partial ? 206 : 200
  const headers = {
    'Content-Type': mimeFor(file.name),
    'Content-Length': length,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store, no-transform',
    'X-Content-Type-Options': 'nosniff'
  }
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`

  if (req.method === 'HEAD') {
    res.writeHead(status, headers)
    res.end()
    return
  }

  const store = session.store || sessionManager._getStore?.(session)
  const torrent = session.torrent
  const pieceLength = torrent.pieceLength
  const fileStart = file.offset
  // Protect at most half of the RAM budget. A fixed 192 MB window would pin
  // the whole store when the effective limit is 256 MB - 1 GB (low free RAM),
  // so eviction could not keep the process within the limit.
  const storeBytes = Math.max(0, Number(store?.maxBytes) || 0)
  const halfBudget = Math.floor(storeBytes / 2)
  const behind = Math.min(64 * 1024 * 1024, Math.max(pieceLength, halfBudget))
  const ahead = Math.min(128 * 1024 * 1024, Math.max(pieceLength * 2, halfBudget - behind))
  let protectedStart = null
  let protectedEnd = null
  let consumed = 0

  const protectWindow = (position) => {
    if (!store) return
    const winStart = Math.max(start, position - behind)
    const winEnd = Math.min(end, position + ahead)
    const pieceStart = Math.max(0, Math.floor((fileStart + winStart) / pieceLength))
    const pieceEnd = Math.floor((fileStart + winEnd) / pieceLength)
    if (pieceStart === protectedStart && pieceEnd === protectedEnd) return
    if (protectedStart === null) {
      store.protectPieces(pieceStart, pieceEnd)
    } else if (pieceStart === protectedStart && pieceEnd > protectedEnd) {
      // Only the leading edge moved: touch just the newly covered pieces.
      store.protectPieces(protectedEnd + 1, pieceEnd)
    } else if (pieceStart > protectedStart && pieceEnd >= protectedEnd) {
      // Sliding window: protect new pieces first so the overlap never drops
      // to a zero refcount, then release the pieces left behind.
      store.protectPieces(Math.max(pieceStart, protectedEnd + 1), pieceEnd)
      store.unprotectPieces(protectedStart, pieceStart - 1)
    } else {
      // The window jumped or shrank: protect the new one before releasing the old.
      store.protectPieces(pieceStart, pieceEnd)
      store.unprotectPieces(protectedStart, protectedEnd)
    }
    protectedStart = pieceStart
    protectedEnd = pieceEnd
  }

  protectWindow(start)
  let stream
  try {
    stream = file.createReadStream({ start, end })
  } catch (err) {
    if (store && protectedStart !== null) store.unprotectPieces(protectedStart, protectedEnd)
    sendError(req, res, 500, err.message)
    return
  }

  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    if (store && protectedStart !== null) store.unprotectPieces(protectedStart, protectedEnd)
    protectedStart = null
    protectedEnd = null
    if (!stream.destroyed) stream.destroy()
  }

  stream.on('data', (chunk) => {
    consumed += chunk.length
    protectWindow(start + consumed)
  })
  stream.on('error', (err) => {
    if (!isAbortError(err)) log.warn(`[input] stream error: ${err.message}`)
    cleanup()
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('stream error')
    } else {
      res.destroy(err)
    }
  })

  res.writeHead(status, headers)
  res.flushHeaders?.()
  stream.pipe(res)
  res.on('close', cleanup)
  stream.on('end', cleanup)
}

function clamp (value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function rejectUpgrade (socket, status, message) {
  try {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  } catch {}
  socket.destroy()
}

async function runTranscodeSocket (ws, { session, fileIndex, url }) {
  const send = (object) => {
    if (ws.readyState === 1) {
      try { ws.send(JSON.stringify(object)) } catch {}
    }
  }

  send({ type: 'status', message: 'Готовлю поток…' })
  const playback = await sessionManager.getPlayback(session, fileIndex)
  if (ws.readyState !== 1) return
  if (playback.mode !== 'remux') {
    send({ type: 'error', message: `Remux недоступен: ${playback.reason || playback.mode}` })
    setTimeout(() => { try { ws.close() } catch {} }, 100)
    return
  }
  if (!sessionManager.ffmpegAvailable) {
    send({ type: 'error', message: 'ffmpeg не найден. Запустите scripts/setup.ps1 в папке проекта, чтобы скачать его автоматически.' })
    setTimeout(() => { try { ws.close() } catch {} }, 100)
    return
  }
  if (!playback.video) {
    send({ type: 'error', message: 'В файле нет видеодорожки' })
    setTimeout(() => { try { ws.close() } catch {} }, 100)
    return
  }

  const duration = Number(playback.duration) || 0
  const requestedStart = clamp(Number(url.searchParams.get('start')) || 0, 0, Math.max(0, duration - 0.5))
  const audioParam = Number(url.searchParams.get('audio'))
  let audioTrack = null
  if (playback.audioTracks?.length) {
    audioTrack = playback.audioTracks.find(track => track.index === audioParam) ||
      playback.audioTracks.find(track => track.index === playback.defaultAudio) ||
      playback.audioTracks[0]
  }

  const input = sessionManager.getInputUrl(session, fileIndex)
  const seekTarget = requestedStart > 0.35 ? requestedStart : 0
  if (seekTarget > 0) {
    // Stream copy cannot start exactly at an arbitrary position, and seeking
    // video and audio streams independently causes A/V drift. Transcode both
    // for seeks so the output starts exactly at the requested time.
    send({ type: 'status', message: 'Перекодирую видео для точной перемотки…' })
  }
  if (ws.readyState !== 1) return

  const audioCopy = !!audioTrack && audioTrack.codec === 'aac' &&
    (!audioTrack.profile || /LC/i.test(audioTrack.profile))
  const copyVideo = seekTarget === 0 ? !!playback.copyVideo : false
  const videoEncoder = !copyVideo ? (preferredEncoder || 'libx264') : 'libx264'
  const encoderArgs = {
    input,
    start: seekTarget,
    videoStream: playback.video.index,
    audioStream: audioTrack?.index ?? null,
    copyVideo,
    audioCopy
  }
  const args = buildFfmpegArgs({ ...encoderArgs, videoEncoder })
  // Keep a CPU plan in reserve. If a hardware encoder fails to initialise,
  // TranscodeSession restarts ffmpeg before any segment reaches MSE.
  const fallback = !copyVideo && videoEncoder !== 'libx264'
    ? { encoder: 'libx264', args: buildFfmpegArgs({ ...encoderArgs, videoEncoder: 'libx264' }) }
    : null

  session.videoEncoder = copyVideo ? 'copy' : videoEncoder
  sessionManager.stopTranscode(session, 'new-transcode')
  const transcode = new TranscodeSession({
    session,
    fileIndex,
    requestedStart,
    start: seekTarget,
    audioIndex: audioTrack?.index ?? null,
    audioTrack,
    playback,
    args,
    ws,
    encoder: copyVideo ? 'copy' : videoEncoder,
    fallback,
    onFallback: (failedEncoder, fallbackEncoder) => {
      if (preferredEncoder !== failedEncoder) return
      preferredEncoder = fallbackEncoder
      log.warn(`[media] ${failedEncoder} failed at runtime; switching to ${fallbackEncoder} for this helper session`)
    },
    log
  })
  session.transcode = transcode
  transcode.begin()
}

function handleUpgrade (req, socket, head) {
  socket.on('error', () => {})
  try {
    if (!checkHost(req)) {
      rejectUpgrade(socket, 403, 'Forbidden')
      return
    }
    let url
    try {
      url = new URL(req.url, `http://127.0.0.1:${sessionManager?.port || 0}`)
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request')
      return
    }
    if (!url.pathname.startsWith('/ws/transcode/')) {
      rejectUpgrade(socket, 404, 'Not Found')
      return
    }
    if (req.headers.origin && !isHelperOrigin(req)) {
      rejectUpgrade(socket, 403, 'Forbidden')
      return
    }
    if (!authFromMediaToken(req, url)) {
      rejectUpgrade(socket, 403, 'Forbidden')
      return
    }
    const match = /^\/ws\/transcode\/([a-f0-9]+)\/(\d+)$/.exec(url.pathname)
    if (!match) {
      rejectUpgrade(socket, 404, 'Not Found')
      return
    }
    const session = sessionManager.getSession(match[1])
    const fileIndex = Number(match[2])
    if (!session || session.state !== 'ready') {
      rejectUpgrade(socket, 409, 'Session not ready')
      return
    }
    if (!sessionManager.getFile(session, fileIndex)) {
      rejectUpgrade(socket, 404, 'File not found')
      return
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('error', () => {})
      runTranscodeSocket(ws, { session, fileIndex, url }).catch((err) => {
        log.warn(`[transcode] ${err.message}`)
        try {
          ws.send(JSON.stringify({ type: 'error', message: err.message }))
          ws.close()
        } catch {}
      })
    })
  } catch (err) {
    log.warn(`[ws] upgrade error: ${err.message}`)
    socket.destroy()
  }
}

async function handleSubtitles (req, res, url) {
  const match = /^\/subs\/([a-f0-9]+)\/(\d+)\.vtt$/.exec(url.pathname)
  if (!match) {
    sendError(req, res, 404, 'Субтитры не найдены')
    return
  }
  if (!authFromMediaToken(req, url)) {
    sendError(req, res, 403, 'Неверный токен медиа')
    return
  }
  const session = sessionManager.getSession(match[1])
  if (!session || session.state !== 'ready') {
    sendError(req, res, 409, 'Торрент ещё не готов')
    return
  }
  try {
    sessionManager.touch(session)
    const { vtt } = await sessionManager.getSubtitleVtt(session, Number(match[2]))
    sendText(req, res, 200, vtt, 'text/vtt; charset=utf-8')
  } catch (err) {
    sendError(req, res, err.status || 500, err.message)
  }
}

async function servePlayer (req, res, url) {
  const match = /^\/play\/([a-f0-9]+)$/.exec(url.pathname)
  if (!match) {
    sendText(req, res, 404, 'Страница не найдена')
    return
  }
  const session = sessionManager.getSession(match[1])
  if (!session) {
    sendText(req, res, 410, 'Сессия закрыта. Откройте фильм заново из TorPlayer.', 'text/plain; charset=utf-8')
    return
  }
  if (req.method === 'HEAD') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end()
    return
  }
  // Read from disk on every request: player.js is also served fresh, so a
  // long-running helper can never serve an outdated HTML/JS pair.
  const playerHtml = await fs.readFile(path.join(playerDir, 'index.html'), 'utf8')
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(playerHtml),
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; media-src 'self' http://127.0.0.1:* http://localhost:* blob:; img-src 'self' data: http://127.0.0.1:* http://localhost:*; connect-src 'self' http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*; frame-ancestors 'none'; base-uri 'none'",
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff'
  })
  res.end(playerHtml)
}

async function handleRequest (req, res) {
  if (!checkHost(req)) {
    sendText(req, res, 403, 'Forbidden host')
    return
  }

  let url
  try {
    url = new URL(req.url, `http://127.0.0.1:${sessionManager?.port || 0}`)
  } catch {
    sendText(req, res, 400, 'Bad request')
    return
  }

  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url)
      return
    }
    if (url.pathname.startsWith('/input/')) {
      await handleInput(req, res, url)
      return
    }
    if (url.pathname.startsWith('/media/')) {
      await handleMedia(req, res, url)
      return
    }
    if (url.pathname.startsWith('/subs/')) {
      await handleSubtitles(req, res, url)
      return
    }
    if (url.pathname.startsWith('/play/')) {
      await servePlayer(req, res, url)
      return
    }
    if (url.pathname === '/assets/player.js') {
      const content = await fs.readFile(path.join(playerDir, 'player.js'))
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Content-Length': content.length,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff'
      })
      res.end(content)
      return
    }
    if (url.pathname === '/assets/player.css') {
      const content = await fs.readFile(path.join(playerDir, 'player.css'))
      res.writeHead(200, {
        'Content-Type': 'text/css; charset=utf-8',
        'Content-Length': content.length,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff'
      })
      res.end(content)
      return
    }
    if (url.pathname === '/assets/pip.css') {
      const content = await fs.readFile(path.join(playerDir, 'pip.css'))
      res.writeHead(200, {
        'Content-Type': 'text/css; charset=utf-8',
        'Content-Length': content.length,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff'
      })
      res.end(content)
      return
    }
    if (url.pathname === '/favicon.svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'max-age=86400' })
      res.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0f1115"/><path d="M24 18l24 14-24 14z" fill="#7c5cff"/></svg>')
      return
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const active = sessionManager?.active
      const link = active ? `${sessionManager.playerOrigin}/play/${active.id}` : null
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        'X-Frame-Options': 'DENY'
      })
      const buffer = sessionManager?.bufferStatus()
      res.end(statusHtml
        .replace('{{VERSION}}', APP_VERSION)
        .replace('{{BUFFER}}', formatBytes(buffer?.effectiveBytes || config.bufferLimitBytes))
        .replace('{{BUFFER_MODE}}', buffer?.mode === 'dynamic' ? 'динамический' : 'фиксированный')
        .replace('{{ACTIVE}}', active ? `${escapeHtml(active.name || active.infoHash || active.id)} (${active.state})` : 'нет')
        .replace('{{LINK}}', link ? `<p><a href="${link}">Открыть текущий плеер</a></p>` : ''))
      return
    }

    sendText(req, res, 404, 'Not found')
  } catch (err) {
    log.error('[http]', err)
    if (!res.headersSent) sendError(req, res, 500, err.message)
    else res.destroy()
  }
}

// ---------------------------------------------------------------------------
// Single-instance lock. Without it, two launchers started at the same moment
// (browser startup + setup.cmd) both pass the health check and the second
// helper silently binds port 35766, keeping idle DHT/tracker sockets open.
// ---------------------------------------------------------------------------

const LOCK_FILE = path.join(config.dataDir, 'helper.lock')
const LOCK_GRACE_MS = 20_000
let lockOwned = false
let lockFd = null

function readLock () {
  try {
    const raw = JSON.parse(fsSync.readFileSync(LOCK_FILE, 'utf8'))
    return { pid: Number(raw?.pid) || 0, startedAt: Number(raw?.startedAt) || 0 }
  } catch {
    return null
  }
}

function pidAlive (pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

function tryWriteLock () {
  const fd = fsSync.openSync(LOCK_FILE, 'wx')
  try {
    fsSync.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }))
  } catch (err) {
    try { fsSync.closeSync(fd) } catch {}
    throw err
  }
  lockFd = fd
  lockOwned = true
}

function removeLockFile () {
  try { fsSync.unlinkSync(LOCK_FILE) } catch {}
}

function releaseInstanceLock () {
  if (!lockOwned) return
  lockOwned = false
  try { if (lockFd !== null) fsSync.closeSync(lockFd) } catch {}
  lockFd = null
  removeLockFile()
}

async function findRunningHelper (basePort) {
  const probes = []
  for (let offset = 0; offset < PORT_SCAN_COUNT; offset++) {
    const port = basePort + offset
    probes.push((async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(600) })
        if (!response.ok) return null
        const data = await response.json()
        return data?.app === 'torplayer-helper' ? port : null
      } catch {
        return null
      }
    })())
  }
  const results = await Promise.all(probes)
  return results.find(port => port !== null) ?? null
}

async function acquireInstanceLock () {
  fsSync.mkdirSync(config.dataDir, { recursive: true })
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      tryWriteLock()
      return { acquired: true }
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
    }
    const lock = readLock()
    if (!lock || !pidAlive(lock.pid)) {
      removeLockFile()
      continue
    }
    const now = Date.now()
    if (lock.startedAt && now - lock.startedAt > LOCK_GRACE_MS) {
      const running = await findRunningHelper(config.port)
      if (running) return { acquired: false, port: running }
      // The PID was reused by an unrelated process, or a previous helper hung
      // before it could serve HTTP: the lock is stale.
      removeLockFile()
      continue
    }
    // Another helper holds a fresh lock and is still starting up. Wait for it.
    const deadline = (lock.startedAt || now) + LOCK_GRACE_MS
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 250))
      const running = await findRunningHelper(config.port)
      if (running) return { acquired: false, port: running }
      const current = readLock()
      if (!current || current.pid !== lock.pid) break
      if (!pidAlive(lock.pid)) break
    }
  }
  const running = await findRunningHelper(config.port)
  return { acquired: false, port: running }
}

async function start () {
  const lock = await acquireInstanceLock()
  if (!lock.acquired) {
    if (lock.port) {
      log.info(`[helper] already running on port ${lock.port}; exiting duplicate instance`)
      process.exit(0)
    }
    throw new Error('Другой экземпляр helper уже запущен и ещё не отвечает на /api/health')
  }
  statusHtml = await fs.readFile(path.join(playerDir, 'status.html'), 'utf8')

  sessionManager = new SessionManager({
    client,
    config,
    port: 0,
    log
  })

  for (let offset = 0; offset < PORT_SCAN_COUNT; offset++) {
    const port = config.port + offset
    server = http.createServer((req, res) => {
      handleRequest(req, res).catch((err) => {
        log.error('[http]', err)
        if (!res.headersSent) sendText(req, res, 500, 'Internal error')
      })
    })
    server.keepAliveTimeout = 30_000
    server.requestTimeout = 0

    try {
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.removeListener('listening', onListening)
          reject(err)
        }
        const onListening = () => {
          server.removeListener('error', onError)
          resolve()
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(port, '127.0.0.1')
      })
      sessionManager.port = port
      wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1024 * 1024 })
      wss.on('error', (err) => log.warn('[ws]', err.message))
      server.on('upgrade', handleUpgrade)
      const budget = sessionManager.bufferStatus()
      log.info(`\n${APP_NAME} helper ${APP_VERSION}`)
      log.info(`  http://127.0.0.1:${port}`)
      log.info(`  player: http://localhost:${port}`)
      log.info(`  buffer: ${budget.mode}, limit ${formatBytes(budget.effectiveBytes)} ` +
        `(target ${formatBytes(budget.targetBytes)}, free ${formatBytes(budget.freeBytes)})`)
      log.info(`  config: ${config.configFile}\n`)
      return
    } catch (err) {
      server.close()
      if (err.code !== 'EADDRINUSE') throw err
      log.warn(`port ${port} busy, trying ${port + 1}`)
    }
  }

  throw new Error(`Не удалось найти свободный порт ${config.port}-${config.port + PORT_SCAN_COUNT - 1}`)
}

let shuttingDown = false
async function shutdown (signal) {
  if (shuttingDown) return
  shuttingDown = true
  log.info(`\n[helper] ${signal}, stopping...`)
  try {
    await sessionManager?.destroy()
  } catch (err) {
    log.warn(err.message)
  }
  await new Promise(resolve => client.destroy(() => resolve()))
  if (wss) await new Promise(resolve => wss.close(() => resolve()))
  await new Promise(resolve => server?.close(() => resolve()))
  releaseInstanceLock()
  process.exit(0)
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('exit', releaseInstanceLock)
process.on('unhandledRejection', (err) => log.error('[helper] unhandled rejection:', err))
process.on('uncaughtException', (err) => log.error('[helper] uncaught exception:', err))

start().catch((err) => {
  log.error('[helper] failed to start:', err)
  releaseInstanceLock()
  process.exit(1)
})
