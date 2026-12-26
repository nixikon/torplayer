import assert from 'node:assert/strict'
import crypto from 'node:crypto'

import MemoryChunkStore from 'memory-chunk-store'
import WebTorrent from 'webtorrent'
import { Server as TrackerServer } from 'bittorrent-tracker'

import { loadConfig } from '../src/config.js'

const FILE_SIZE = 8 * 1024 * 1024
const PIECE_LENGTH = 64 * 1024
const TRACKER_PORT = 18080
const TRACKER_URL = `http://127.0.0.1:${TRACKER_PORT}/announce`
const BASE = 'http://127.0.0.1:35765'

function makeFixture (size) {
  const buffer = Buffer.allocUnsafe(size)
  for (let i = 0; i < size; i++) buffer[i] = (i * 17 + 11) & 0xff
  return buffer
}

function sha256 (buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function wait (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitFor (fn, timeoutMs = 45_000, interval = 300) {
  const started = Date.now()
  let lastError
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn()
      if (value) return value
    } catch (err) {
      lastError = err
    }
    await wait(interval)
  }
  throw new Error(`waitFor timeout${lastError ? `: ${lastError.message}` : ''}`)
}

async function api (path, options = {}, token) {
  const response = await fetch(BASE + path, {
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {})
    }
  })
  const text = await response.text()
  let data
  try { data = JSON.parse(text) } catch { data = text }
  if (!response.ok) throw new Error(`${response.status}: ${typeof data === 'string' ? data : data.error}`)
  return data
}

async function main () {
  const config = loadConfig()
  const fixture = makeFixture(FILE_SIZE)
  const expectedHash = sha256(fixture)

  const tracker = new TrackerServer({ http: true, udp: false, ws: false })
  await new Promise((resolve, reject) => {
    tracker.once('error', reject)
    tracker.listen(TRACKER_PORT, '127.0.0.1', resolve)
  })
  console.log('tracker listening on', TRACKER_URL)

  const seeder = new WebTorrent({ dht: false, lsd: false, utp: false, natUpnp: false, natPmp: false })
  await new Promise((resolve) => {
    if (seeder.listening) return resolve()
    seeder.once('listening', resolve)
  })

  const seeded = await new Promise((resolve, reject) => {
    const torrent = seeder.seed(fixture, {
      name: 'local-e2e.mp4',
      pieceLength: PIECE_LENGTH,
      announce: [TRACKER_URL],
      announceList: [[TRACKER_URL]],
      store: MemoryChunkStore,
      storeCacheSlots: 0
    }, resolve)
    torrent.once('error', reject)
  })
  console.log('seeder torrent:', seeded.infoHash, 'announce:', seeded.announce, 'port:', seeder.torrentPort)

  await wait(1000)
  const created = await api('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({
      torrentBase64: Buffer.from(seeded.torrentFile).toString('base64'),
      name: 'local-e2e.mp4'
    })
  }, config.token)
  const sessionId = created.session.id
  console.log('session:', sessionId, created.session.playerUrl)

  const ready = await waitFor(async () => {
    const data = await api(`/api/sessions/${sessionId}`, {}, config.token)
    if (data.session.state === 'error') throw new Error(data.session.error)
    if (data.session.state === 'ready') return data
    return null
  }, 60_000)
  console.log('ready, peers:', ready.stats.peers, 'files:', ready.session.files.length)

  assert.ok(ready.session.files.length === 1)
  assert.ok(ready.session.mediaUrl)
  assert.ok(ready.session.mediaToken)

  const first = await fetch(ready.session.mediaUrl, { headers: { Range: 'bytes=0-1048575' } })
  assert.equal(first.status, 206)
  assert.equal(first.headers.get('content-type'), 'video/mp4')
  assert.equal(first.headers.get('content-length'), '1048576')
  const firstBuffer = Buffer.from(await first.arrayBuffer())
  assert.equal(firstBuffer.length, 1048576)
  assert.equal(sha256(firstBuffer), sha256(fixture.subarray(0, 1048576)))
  console.log('range 0-1MB ok')

  const middleStart = 4 * 1024 * 1024
  const middleUrl = ready.session.mediaUrl
  const middle = await fetch(middleUrl, { headers: { Range: `bytes=${middleStart}-${middleStart + 524287}` } })
  assert.equal(middle.status, 206)
  const middleBuffer = Buffer.from(await middle.arrayBuffer())
  assert.equal(sha256(middleBuffer), sha256(fixture.subarray(middleStart, middleStart + 524288)))
  console.log('range 4MB+512KB ok')

  const full = await fetch(middleUrl)
  assert.equal(full.status, 200)
  const fullBuffer = Buffer.from(await full.arrayBuffer())
  assert.equal(fullBuffer.length, FILE_SIZE)
  assert.equal(sha256(fullBuffer), expectedHash)
  console.log('full file ok')

  const stats = await api(`/api/sessions/${sessionId}/stats`, {}, config.token)
  console.log('stats:', JSON.stringify(stats.stats, null, 2))

  await api(`/api/sessions/${sessionId}`, { method: 'DELETE' }, config.token)
  console.log('session deleted')

  await new Promise(resolve => seeder.destroy(() => resolve()))
  await new Promise(resolve => tracker.close(() => resolve()))
  console.log('\nLOCAL E2E: PASS')
}

main().catch(async (err) => {
  console.error('\nLOCAL E2E: FAIL')
  console.error(err)
  process.exitCode = 1
})
