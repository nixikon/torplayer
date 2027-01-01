import net from 'node:net'
import path from 'node:path'
import iconv from 'iconv-lite'

const MIME = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.f4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.wmv': 'video/x-ms-wmv',
  '.asf': 'video/x-ms-asf',
  '.flv': 'video/x-flv',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.m2v': 'video/mpeg',
  '.vob': 'video/dvd',
  '.divx': 'video/divx',
  '.rm': 'application/vnd.rn-realmedia',
  '.rmvb': 'application/vnd.rn-realmedia-vbr',
  '.ts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.mts': 'video/mp2t',
  '.ogv': 'video/ogg',
  '.ogm': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.opus': 'audio/ogg',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.wav': 'audio/wav',
  '.wma': 'audio/x-ms-wma',
  '.ape': 'audio/ape',
  '.alac': 'audio/mp4',
  '.aiff': 'audio/aiff',
  '.aif': 'audio/aiff',
  '.mka': 'audio/x-matroska',
  '.srt': 'application/x-subrip',
  '.vtt': 'text/vtt',
  '.ass': 'text/x-ssa',
  '.ssa': 'text/x-ssa'
}

const VIDEO_EXT = new Set(['.mp4', '.m4v', '.f4v', '.webm', '.mkv', '.mov', '.avi', '.wmv', '.asf', '.flv', '.mpg', '.mpeg', '.m2v', '.vob', '.divx', '.rm', '.rmvb', '.ts', '.m2ts', '.mts', '.ogv', '.ogm', '.3gp', '.3g2'])
const SUBTITLE_EXT = new Set(['.srt', '.vtt', '.ass', '.ssa'])
const AUDIO_EXT = new Set(['.mp3', '.aac', '.flac', '.opus', '.ogg', '.oga', '.wav', '.wma', '.ape', '.alac', '.aiff', '.aif', '.mka', '.ac3', '.dts', '.m4a'])

export function extname (name) {
  return path.extname(String(name || '')).toLowerCase()
}

export function mimeFor (name) {
  return MIME[extname(name)] || 'application/octet-stream'
}

export function isVideo (name) {
  return VIDEO_EXT.has(extname(name))
}

export function isSubtitle (name) {
  return SUBTITLE_EXT.has(extname(name))
}

export function isAudio (name) {
  return AUDIO_EXT.has(extname(name))
}

export function escapeHtml (value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function formatBytes (bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '?'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

function isPrivateAddress (host) {
  const family = net.isIP(host)
  if (family === 4) {
    const [a, b] = host.split('.').map(Number)
    return a === 0 || a === 10 || a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
  }
  if (family === 6) {
    const value = host.toLowerCase()
    return value === '::1' || value === '::' ||
      /^f[cd]/.test(value) ||
      /^fe[89ab]/.test(value) ||
      /^::ffff:(127\.|10\.|192\.168\.|169\.254\.)/.test(value)
  }
  return false
}

/**
 * A tracker is usable for fallback purposes only if it lives on a public
 * HTTP(S) host. `retracker.local`, localhost and LAN addresses are common in
 * rutor magnets, but they never yield peers outside the local network.
 */
export function isUsablePublicTracker (value) {
  let url
  try {
    url = new URL(String(value || ''))
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false

  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!host) return false
  if (host === 'localhost' || host.endsWith('.localhost') ||
      host.endsWith('.local') || host.endsWith('.lan') ||
      host.endsWith('.home') || host.endsWith('.internal')) {
    return false
  }
  if (net.isIP(host)) return !isPrivateAddress(host)
  // Public tracker hostnames are normally fully qualified; single-label
  // names are LAN/mDNS hosts.
  return host.includes('.')
}

export function parseRange (header, size, maxBytes) {
  if (!header) return { start: 0, end: size - 1, partial: false, capped: false }
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim())
  if (!match) return null

  let start
  let end

  if (match[1] === '' && match[2] !== '') {
    const suffix = Number(match[2])
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] === '' ? size - 1 : Number(match[2])
  }

  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null
  if (start < 0 || start >= size || end < start) return null
  end = Math.min(end, size - 1)

  const cappedEnd = Math.min(end, start + Math.max(1, maxBytes) - 1)
  return { start, end: cappedEnd, partial: true, capped: cappedEnd !== end }
}

export function decodeText (buffer) {
  if (!buffer || buffer.length === 0) return ''

  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return buffer.subarray(3).toString('utf8')
  }
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString('utf16le')
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    const swapped = Buffer.from(buffer.subarray(2))
    swapped.swap16()
    return swapped.toString('utf16le')
  }

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    // Russian subtitle files are very often CP1251.
    return iconv.decode(buffer, 'win1251')
  }
}

export function srtToVtt (text) {
  const clean = String(text)
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim()

  const blocks = clean.split(/\n{2,}/)
  const cues = []

  for (const block of blocks) {
    const lines = block.split('\n').filter(line => line.length > 0)
    if (!lines.length) continue
    if (lines[0].trim() === 'WEBVTT') continue

    let index = 0
    if (/^\d+$/.test(lines[0].trim())) index = 1
    if (index >= lines.length) continue
    const timeLine = lines[index]
    if (!timeLine.includes('-->')) continue

    const times = timeLine
      .replace(/,/g, '.')
      .replace(/\s+/g, ' ')
      .trim()
    const body = lines.slice(index + 1).join('\n')
    cues.push(`${times}\n${body}`)
  }

  return `WEBVTT\n\n${cues.join('\n\n')}${cues.length ? '\n' : ''}`
}

function assTime (value) {
  const match = /^(\d+):(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(String(value).trim())
  if (!match) return null
  const h = String(Number(match[1])).padStart(2, '0')
  const m = String(Number(match[2])).padStart(2, '0')
  const s = String(Number(match[3])).padStart(2, '0')
  const ms = String(Number((match[4] || '0').padEnd(3, '0').slice(0, 3))).padStart(3, '0')
  return `${h}:${m}:${s}.${ms}`
}

export function assToVtt (text) {
  const clean = String(text)
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')

  const lines = clean.split('\n')
  let inEvents = false
  let format = null
  const cues = []

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (/^\[events\]$/i.test(line)) {
      inEvents = true
      continue
    }
    if (/^\[.+\]$/.test(line)) {
      inEvents = false
      continue
    }
    if (!inEvents) continue

    if (/^format\s*:/i.test(line)) {
      format = line
        .replace(/^format\s*:/i, '')
        .split(',')
        .map(part => part.trim().toLowerCase())
      continue
    }
    if (!/^dialogue\s*:/i.test(line)) continue

    const payload = line.replace(/^dialogue\s*:/i, '')
    const fields = payload.split(',')
    if (fields.length < 3) continue

    let start
    let end
    let text

    if (format && format.length >= 10) {
      const startIndex = format.indexOf('start')
      const endIndex = format.indexOf('end')
      const textIndex = format.indexOf('text')
      if (startIndex >= 0 && endIndex >= 0 && textIndex >= 0) {
        start = fields[startIndex]
        end = fields[endIndex]
        text = fields.slice(textIndex).join(',')
      }
    }

    if (!start || !end || text === undefined) {
      // Default ASS v4+ field order: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
      start = fields[1]
      end = fields[2]
      text = fields.slice(9).join(',')
    }

    const startTime = assTime(start)
    const endTime = assTime(end)
    if (!startTime || !endTime) continue

    const body = text
      .replace(/\{[^}]*\}/g, '')
      .replace(/\\N/g, '\n')
      .replace(/\\n/g, '\n')
      .trim()
    if (body) cues.push(`${startTime} --> ${endTime}\n${body}`)
  }

  return `WEBVTT\n\n${cues.join('\n\n')}${cues.length ? '\n' : ''}`
}

export function subtitlesToVtt (name, buffer) {
  const text = decodeText(buffer)
  switch (extname(name)) {
    case '.vtt': {
      const clean = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim()
      return clean.startsWith('WEBVTT') ? `${clean}\n` : `WEBVTT\n\n${clean}\n`
    }
    case '.ass':
    case '.ssa':
      return assToVtt(text)
    default:
      return srtToVtt(text)
  }
}

export function redactMagnet (magnet) {
  const match = /^magnet:\?xt=urn:btih:([a-z0-9]+)/i.exec(String(magnet || ''))
  return match ? `magnet:?xt=urn:btih:${match[1]}` : 'magnet'
}

export function playerBaseName (name) {
  return String(name || 'TorPlayer').replace(/[\\/:*?"<>|]/g, '_')
}
