import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import MemoryChunkStore from 'memory-chunk-store'
import WebTorrent from 'webtorrent'

import { BoundedMemoryStore } from '../src/bounded-store.js'

const FILE_SIZE = 24 * 1024 * 1024
const PIECE_LENGTH = 64 * 1024
const RAM_LIMIT = 2 * 1024 * 1024
const TIMEOUT_MS = 60_000

function makeFixture (size) {
  const buffer = Buffer.allocUnsafe(size)
  for (let i = 0; i < size; i++) buffer[i] = (i * 31 + 7) & 0xff
  return buffer
}

function sha256 (buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function waitForEvent (emitter, event, timeoutMs = TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.removeListener(event, onEvent)
      reject(new Error(`timed out waiting for ${event}`))
    }, timeoutMs)
    function onEvent (...args) {
      clearTimeout(timer)
      resolve(args)
    }
    emitter.once(event, onEvent)
  })
}

async function readRange (file, start, end) {
  const chunks = []
  for await (const chunk of file.createReadStream({ start, end })) {
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function main () {
  const fixture = makeFixture(FILE_SIZE)
  const expectedHash = sha256(fixture)

  const seeder = new WebTorrent({ dht: false, tracker: false, lsd: false, utp: false, natUpnp: false, natPmp: false })
  const leecher = new WebTorrent({ dht: false, tracker: false, lsd: false, utp: false, natUpnp: false, natPmp: false })

  const cleanup = async () => {
    await new Promise(resolve => leecher.destroy(() => resolve()))
    await new Promise(resolve => seeder.destroy(() => resolve()))
  }

  try {
    await Promise.all([waitForEvent(seeder, 'listening'), waitForEvent(leecher, 'listening')])
    console.log('seeder port:', seeder.torrentPort, 'leecher port:', leecher.torrentPort)

    const seeded = await new Promise((resolve, reject) => {
      seeder.seed(fixture, {
        name: 'ring-test.bin',
        pieceLength: PIECE_LENGTH,
        store: MemoryChunkStore,
        storeCacheSlots: 0
      }, (torrent) => resolve(torrent))
      seeder.once('error', reject)
    })
    console.log('seeded:', seeded.infoHash, 'pieceLength:', seeded.pieceLength, 'pieces:', seeded.pieces.length)

    let store
    const leeched = await new Promise((resolve, reject) => {
      const torrent = leecher.add(seeded.torrentFile, {
        deselect: true,
        store: BoundedMemoryStore,
        storeOpts: { maxBytes: RAM_LIMIT },
        storeCacheSlots: 0,
        uploads: 0
      }, (ready) => resolve(ready))
      torrent.once('error', reject)
    })

    store = leeched.store.store
    assert.ok(store instanceof BoundedMemoryStore, 'custom store was not used')
    console.log('leecher ready, store:', store.stats())

    leeched.addPeer(`127.0.0.1:${seeder.torrentPort}`)
    await waitForEvent(leeched, 'wire', 20_000)
    console.log('peer connected, wires:', leeched.numPeers)

    const file = leeched.files[0]
    console.log('file:', file.name, file.length)

    const full = await readRange(file, 0, FILE_SIZE - 1)
    assert.equal(full.length, FILE_SIZE)
    assert.equal(sha256(full), expectedHash, 'full file hash mismatch')
    console.log('full read ok, store stats:', store.stats())
    console.log('evictions:', store.evictions, 'bitfield pieces:', countPieces(leecher.torrents[0]))

    assert.ok(store.evictions > 0, 'expected evictions with a 2 MB cap')
    assert.ok(store.bytes <= RAM_LIMIT + PIECE_LENGTH, `store exceeded cap: ${store.bytes}`)

    const first = await readRange(file, 0, 1024 * 1024 - 1)
    assert.equal(sha256(first), sha256(fixture.subarray(0, 1024 * 1024)), 're-read from start mismatch')
    console.log('re-read start ok, store stats:', store.stats())

    const middleStart = 12 * 1024 * 1024
    const middle = await readRange(file, middleStart, middleStart + 1024 * 1024 - 1)
    assert.equal(
      sha256(middle),
      sha256(fixture.subarray(middleStart, middleStart + 1024 * 1024)),
      'seek read mismatch'
    )
    console.log('seek read ok, store stats:', store.stats())

    assert.ok(store.bytes <= RAM_LIMIT + PIECE_LENGTH, `store exceeded cap after refetch: ${store.bytes}`)
    console.log('\nRING BUFFER SPIKE: PASS')
    console.log(JSON.stringify(store.stats(), null, 2))
  } finally {
    await cleanup()
  }
}

function countPieces (torrent) {
  if (!torrent.bitfield) return 0
  let count = 0
  for (let i = 0; i < torrent.pieces.length; i++) {
    if (torrent.bitfield.get(i)) count++
  }
  return count
}

main().catch((err) => {
  console.error('\nRING BUFFER SPIKE: FAIL')
  console.error(err)
  process.exitCode = 1
})
