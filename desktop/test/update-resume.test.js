'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { Playlist } = require('../src/playlist.js')
const {
  RESUME_VERSION,
  serializeSource,
  buildResumeSnapshot,
  normalizeResumePayload,
  saveResumeFile,
  loadResumeFile
} = require('../src/update-resume.js')

const MAGNET_A = 'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&dn=Alpha'
const MAGNET_B = 'magnet:?xt=urn:btih:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb&dn=Beta'
const TORRENT_B64 = Buffer.from('d8:announce4:test4:infod4:name4:testee', 'utf8').toString('base64')

function tmpFile () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torplayer-resume-'))
  return path.join(dir, 'resume-after-update.json')
}

test('serializeSource validates magnets and torrents', () => {
  assert.deepEqual(serializeSource({ kind: 'magnet', magnet: MAGNET_A }), {
    kind: 'magnet',
    magnet: MAGNET_A,
    name: 'Alpha'
  })
  assert.deepEqual(serializeSource({ kind: 'torrent', torrentBase64: TORRENT_B64, name: 'C:\\Downloads\\Movie.torrent' }), {
    kind: 'torrent',
    torrentBase64: TORRENT_B64,
    name: 'Movie.torrent'
  })
  assert.equal(serializeSource({ kind: 'magnet', magnet: 'https://example.test' }), null)
  assert.equal(serializeSource({ kind: 'torrent', torrentBase64: 'bm90LWEtdG9ycmVudA==' }), null)
  assert.equal(serializeSource(null), null)
})

test('buildResumeSnapshot returns null when nothing is playing', () => {
  const playlist = new Playlist()
  playlist.addMagnet(MAGNET_A)
  assert.equal(buildResumeSnapshot({ controller: { playing: false }, playlist, playerState: null }), null)
  assert.equal(buildResumeSnapshot({ controller: { playing: true, mode: null }, playlist, playerState: null }), null)
})

test('buildResumeSnapshot captures single playback and position', () => {
  const source = { kind: 'magnet', magnet: MAGNET_A, name: 'Alpha' }
  const snapshot = buildResumeSnapshot({
    controller: { playing: true, mode: 'single', singleSource: source },
    playlist: new Playlist(),
    playerState: { currentTime: 123.456, ended: false, fileValue: '2' }
  })
  assert.equal(snapshot.version, RESUME_VERSION)
  assert.equal(snapshot.mode, 'single')
  assert.deepEqual(snapshot.source, { kind: 'magnet', magnet: MAGNET_A, name: 'Alpha' })
  assert.equal(snapshot.positionSec, 123.46)
  assert.equal(snapshot.fileIndex, 2)

  const ended = buildResumeSnapshot({
    controller: { playing: true, mode: 'single', singleSource: source },
    playlist: new Playlist(),
    playerState: { currentTime: 500, ended: true }
  })
  assert.equal(ended.positionSec, 0)
})

test('buildResumeSnapshot captures the full playlist and active index', () => {
  const playlist = new Playlist()
  playlist.addMagnet(MAGNET_A)
  playlist.addTorrent(TORRENT_B64, 'Movie.torrent')
  playlist.addMagnet(MAGNET_B)
  const snapshot = buildResumeSnapshot({
    controller: {
      playing: true,
      mode: 'playlist',
      currentItemId: playlist.items[1].id
    },
    playlist,
    playerState: { currentTime: 77, ended: false }
  })
  assert.equal(snapshot.mode, 'playlist')
  assert.equal(snapshot.items.length, 3)
  assert.equal(snapshot.items[0].kind, 'magnet')
  assert.equal(snapshot.items[1].kind, 'torrent')
  assert.equal(snapshot.items[1].name, 'Movie.torrent')
  assert.equal(snapshot.items[2].magnet, MAGNET_B)
  assert.equal(snapshot.activeIndex, 1)
  assert.equal(snapshot.positionSec, 77)
})

test('saveResumeFile and loadResumeFile round-trip once and remove the file', async () => {
  const file = tmpFile()
  const snapshot = {
    version: RESUME_VERSION,
    savedAt: 123,
    mode: 'single',
    source: { kind: 'magnet', magnet: MAGNET_A },
    positionSec: 42.5
  }
  assert.equal(await saveResumeFile(file, snapshot), true)
  assert.equal(fs.existsSync(file), true)
  const loaded = loadResumeFile(file)
  assert.equal(loaded.mode, 'single')
  assert.equal(loaded.positionSec, 42.5)
  assert.equal(loaded.fileIndex, 0)
  assert.equal(loaded.source.magnet, MAGNET_A)
  assert.equal(fs.existsSync(file), false)
  assert.equal(loadResumeFile(file), null)
})

test('loadResumeFile discards corrupted or invalid files', async () => {
  const file = tmpFile()
  fs.writeFileSync(file, '{broken')
  assert.equal(loadResumeFile(file), null)
  assert.equal(fs.existsSync(file), false)

  assert.equal(normalizeResumePayload({ version: 2, mode: 'single' }), null)
  assert.equal(normalizeResumePayload({
    version: RESUME_VERSION,
    mode: 'playlist',
    items: [{ kind: 'magnet', magnet: MAGNET_A }],
    activeIndex: 3
  }), null)
  assert.equal(normalizeResumePayload({
    version: RESUME_VERSION,
    mode: 'playlist',
    items: [],
    activeIndex: 0
  }), null)
})
