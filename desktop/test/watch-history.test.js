'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { WatchHistory, sourceKey, isResumableEntry } = require('../src/watch-history.js')

const MAGNET_A = 'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&dn=Alpha'
const TORRENT_B64 = Buffer.from('d8:announce4:test4:infod4:name4:testee', 'utf8').toString('base64')

function tmpFile () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torplayer-history-'))
  return path.join(dir, 'watch-history.json')
}

test('sourceKey matches Playlist keys for magnets and torrents', () => {
  assert.equal(sourceKey({ kind: 'magnet', magnet: MAGNET_A }), 'magnet:urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
  assert.equal(sourceKey({ kind: 'torrent', torrentBase64: TORRENT_B64 }), require('../src/playlist.js').decodeTorrentBase64(TORRENT_B64).key)
  assert.equal(sourceKey({ kind: 'magnet', magnet: 'nope' }), '')
})

test('WatchHistory stores, persists, clears and filters progress', () => {
  const file = tmpFile()
  const history = new WatchHistory(file)
  history.load()
  assert.equal(history.setProgress('k1#file#0', { positionSec: 120.5, durationSec: 3600, title: 'Movie', fileIndex: 0 }), true)
  assert.equal(history.get('k1#file#0').positionSec, 120.5)
  assert.equal(history.setProgress('k2#file#0', { positionSec: 3, durationSec: 3600, fileIndex: 0 }), true)
  assert.equal(history.get('k2#file#0'), null)
  assert.equal(history.setProgress('k1#file#0', { positionSec: 3595, durationSec: 3600, fileIndex: 0 }), true)
  assert.equal(history.get('k1#file#0'), null)
  assert.equal(history.clear('missing'), false)

  history.setProgress('k3#file#1', { positionSec: 42, durationSec: 1000, title: 'Clip', fileIndex: 1 })
  const found = history.findForSource('k3')
  assert.equal(found.positionSec, 42)
  assert.equal(found.fileIndex, 1)
  assert.equal(found.key, 'k3#file#1')
  history.flush()
  const reloaded = new WatchHistory(file).load()
  assert.equal(reloaded.get('k3#file#1').positionSec, 42)
  assert.equal(reloaded.get('k3#file#1').title, 'Clip')
  assert.equal(reloaded.get('k3#file#1').fileIndex, 1)
  assert.equal(isResumableEntry({ positionSec: 10, durationSec: 100 }), true)
  assert.equal(isResumableEntry({ positionSec: 95, durationSec: 100 }), false)
})
