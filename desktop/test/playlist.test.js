'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const {
  Playlist,
  normalizeMagnet,
  decodeTorrentBase64,
  cleanTorrentName,
  clampDelaySec
} = require('../src/playlist.js')

const MAGNET_A = 'magnet:?xt=urn:btih:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&dn=Alpha+Movie&tr=http%3A%2F%2Ftracker.example%2Fannounce'
const MAGNET_A_SAME_HASH = 'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const MAGNET_B = 'magnet:?xt=urn%3Abtih%3Abbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

function makeTorrentBase64 (content = 'd8:announce4:test4:infod4:name4:testee') {
  return Buffer.from(content, 'utf8').toString('base64')
}

test('normalizeMagnet extracts name and info hash', () => {
  const norm = normalizeMagnet(MAGNET_A)
  assert.equal(norm.name, 'Alpha Movie')
  assert.equal(norm.infoHash, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
  assert.equal(norm.key, 'magnet:urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
  assert.equal(norm.magnet, MAGNET_A)
})

test('normalizeMagnet builds a placeholder name and validates input', () => {
  const norm = normalizeMagnet('magnet:?xt=urn:btih:abcdef1234567890')
  assert.equal(norm.name, 'Magnet abcdef12')
  assert.throws(() => normalizeMagnet(''), /Вставьте magnet/)
  assert.throws(() => normalizeMagnet('http://example.com/a.torrent'), /magnet:/)
  assert.throws(() => normalizeMagnet('magnet:?dn=no-hash'), /xt=urn:btih/)
})

test('normalizeMagnet accepts URL-encoded xt and base32 hashes', () => {
  const norm = normalizeMagnet(MAGNET_B)
  assert.equal(norm.infoHash, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
  const base32 = normalizeMagnet('magnet:?xt=urn:btih:MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U')
  assert.match(base32.name, /^Magnet mfrggzdf/)
})

test('decodeTorrentBase64 validates bencoded files and size limits', () => {
  const good = decodeTorrentBase64(makeTorrentBase64())
  assert.equal(good.key.startsWith('torrent:'), true)
  assert.throws(() => decodeTorrentBase64(''), /Пустой/)
  assert.throws(() => decodeTorrentBase64(Buffer.from('<html>login</html>').toString('base64')), /не похож/)
  const huge = Buffer.alloc(16 * 1024 * 1024 + 1, 0x64).toString('base64')
  assert.throws(() => decodeTorrentBase64(huge), /слишком большой/)
})

test('cleanTorrentName strips paths and defaults', () => {
  assert.equal(cleanTorrentName('C:\\Downloads\\Movie.torrent'), 'Movie.torrent')
  assert.equal(cleanTorrentName('/tmp/movie.torrent'), 'movie.torrent')
  assert.equal(cleanTorrentName(''), 'download.torrent')
})

test('clampDelaySec keeps 0..30 and defaults to 5', () => {
  assert.equal(clampDelaySec(undefined), 5)
  assert.equal(clampDelaySec('abc'), 5)
  assert.equal(clampDelaySec(-4), 0)
  assert.equal(clampDelaySec(12.4), 12)
  assert.equal(clampDelaySec(999), 30)
})

test('addMagnet adds items and rejects duplicates by info hash', () => {
  const playlist = new Playlist()
  const first = playlist.addMagnet(MAGNET_A)
  assert.equal(first.duplicate, false)
  assert.equal(first.item.name, 'Alpha Movie')
  const second = playlist.addMagnet(MAGNET_A_SAME_HASH)
  assert.equal(second.duplicate, true)
  assert.equal(second.item.id, first.item.id)
  assert.equal(playlist.length, 1)
})

test('addTorrent dedupes identical files and stores display name', () => {
  const playlist = new Playlist()
  const b64 = makeTorrentBase64()
  const first = playlist.addTorrent(b64, 'C:\\files\\Matrix.torrent')
  assert.equal(first.duplicate, false)
  assert.equal(first.item.name, 'Matrix.torrent')
  assert.equal(first.item.kind, 'torrent')
  const second = playlist.addTorrent(b64, 'copy.torrent')
  assert.equal(second.duplicate, true)
  assert.equal(playlist.length, 1)
  assert.notEqual(playlist.addTorrent(makeTorrentBase64('d4:infod4:name5:otheree'), 'b.torrent').duplicate, true)
})

test('move, remove and clear keep the playlist consistent', () => {
  const playlist = new Playlist()
  const a = playlist.addMagnet(MAGNET_A).item
  const b = playlist.addMagnet(MAGNET_B).item
  const c = playlist.addTorrent(makeTorrentBase64(), 'c.torrent').item
  assert.deepEqual(playlist.items.map(i => i.id), [a.id, b.id, c.id])
  assert.equal(playlist.move(a.id, 1), true)
  assert.deepEqual(playlist.items.map(i => i.id), [b.id, a.id, c.id])
  assert.equal(playlist.move(b.id, -1), false)
  assert.equal(playlist.move(c.id, 5), false)
  assert.equal(playlist.move(b.id, 1), true)
  assert.deepEqual(playlist.items.map(i => i.id), [a.id, b.id, c.id])
  assert.equal(playlist.remove(b.id), true)
  assert.deepEqual(playlist.items.map(i => i.id), [a.id, c.id])
  // A removed magnet can be added again.
  assert.equal(playlist.addMagnet(MAGNET_B).duplicate, false)
  assert.equal(playlist.clear(), true)
  assert.equal(playlist.length, 0)
  assert.equal(playlist.clear(), false)
})

test('status changes and resetPlaying', () => {
  const playlist = new Playlist()
  const item = playlist.addMagnet(MAGNET_A).item
  playlist.setStatus(item.id, 'playing')
  playlist.setStatus(item.id, 'error', 'нет пиров')
  assert.equal(item.status, 'error')
  assert.equal(item.error, 'нет пиров')
  playlist.resetPlaying()
  assert.equal(item.status, 'error')
  playlist.setStatus(item.id, 'playing')
  playlist.resetPlaying()
  assert.equal(item.status, 'idle')
  assert.equal(item.error, '')
  playlist.setStatus(item.id, 'weird')
  assert.equal(item.status, 'idle')
})

test('toJSON/fromJSON persist settings only and never playlist items', () => {
  const playlist = new Playlist({ delaySec: 8, autoNext: false, autoSkip: true })
  playlist.addMagnet(MAGNET_A)
  playlist.addTorrent(makeTorrentBase64(), 'episode.torrent')
  assert.equal(playlist.length, 2)

  const json = playlist.toJSON()
  assert.equal(json.delaySec, 8)
  assert.equal(json.autoNext, false)
  assert.equal(json.autoSkip, true)
  assert.equal(Object.hasOwn(json, 'items'), false)

  const restored = Playlist.fromJSON(JSON.parse(JSON.stringify(json)))
  assert.equal(restored.length, 0)
  assert.equal(restored.delaySec, 8)
  assert.equal(restored.autoNext, false)
  assert.equal(restored.autoSkip, true)
})

test('fromJSON ignores legacy saved items and clamps settings', () => {
  const torrent = makeTorrentBase64()
  const restored = Playlist.fromJSON({
    delaySec: 100,
    autoNext: true,
    items: [
      { id: 'x1', kind: 'magnet', magnet: MAGNET_A, name: 'Alpha Movie' },
      { id: 'x2', kind: 'torrent', torrentBase64: torrent, name: 'Ep 1' }
    ]
  })
  assert.equal(restored.delaySec, 30)
  assert.equal(restored.autoNext, true)
  assert.equal(restored.length, 0)
})

test('persistPlaylist saves and restores queue items without playing status', () => {
  const torrent = makeTorrentBase64()
  const playlist = new Playlist({ persistPlaylist: true, delaySec: 7 })
  const a = playlist.addMagnet(MAGNET_A).item
  const b = playlist.addTorrent(torrent, 'episode.torrent').item
  playlist.setStatus(a.id, 'done')
  playlist.setStatus(b.id, 'playing')
  const json = playlist.toJSON()
  assert.equal(json.persistPlaylist, true)
  assert.equal(json.items.length, 2)

  const restored = Playlist.fromJSON(JSON.parse(JSON.stringify(json)))
  assert.equal(restored.persistPlaylist, true)
  assert.equal(restored.delaySec, 7)
  assert.equal(restored.length, 2)
  assert.equal(restored.items[0].kind, 'magnet')
  assert.equal(restored.items[0].status, 'done')
  assert.equal(restored.items[1].kind, 'torrent')
  assert.equal(restored.items[1].name, 'episode.torrent')
  assert.equal(restored.items[1].status, 'idle')
})

test('settings changes notify and clamp', () => {
  let changes = 0
  const playlist = new Playlist({ onChange: () => { changes++ } })
  playlist.setDelaySec(7)
  playlist.setDelaySec(7)
  playlist.setAutoNext(false)
  playlist.setAutoSkip(true)
  assert.equal(changes, 3)
  assert.equal(playlist.delaySec, 7)
  assert.equal(playlist.autoNext, false)
  assert.equal(playlist.autoSkip, true)
})
