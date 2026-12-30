'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const { extractAppArgs, parseLaunchArgs } = require('../src/cli.js')
const { sanitizeBounds, AppStore } = require('../src/store.js')
const fs = require('node:fs')
const os = require('node:os')

test('extractAppArgs handles packaged and development argv', () => {
  assert.deepEqual(extractAppArgs(['C:\\TorPlayer.exe', '--enqueue', 'C:\\a.torrent'], true), ['--enqueue', 'C:\\a.torrent'])
  assert.deepEqual(extractAppArgs(['electron.exe', '.', 'magnet:?xt=urn:btih:abc'], false), ['magnet:?xt=urn:btih:abc'])
  assert.deepEqual(extractAppArgs(null, true), [])
})

test('parseLaunchArgs separates magnets, files, flags and ignores switches', () => {
  const parsed = parseLaunchArgs([
    '--remote-debugging-port=9222',
    'magnet:?xt=urn:btih:abc',
    'C:\\Movies\\My Film.torrent',
    '--enqueue',
    '-e',
    '--play'
  ])
  assert.equal(parsed.mode, 'play')
  assert.deepEqual(parsed.sources, [
    { type: 'magnet', value: 'magnet:?xt=urn:btih:abc' },
    { type: 'file', value: 'C:\\Movies\\My Film.torrent' }
  ])
  const enqueue = parseLaunchArgs(['--enqueue', 'one.torrent', 'magnet:?xt=urn:btih:def'])
  assert.equal(enqueue.mode, 'enqueue')
  assert.equal(enqueue.sources.length, 2)
  const empty = parseLaunchArgs(['--inspect=0', '--user-data-dir=C:\\tmp'])
  assert.deepEqual(empty, { mode: 'play', sources: [], invalid: [] })
})

test('parseLaunchArgs ignores empty values', () => {
  assert.deepEqual(parseLaunchArgs(['', '   ', null, 42]), { mode: 'play', sources: [], invalid: [] })
})

test('sanitizeBounds keeps valid geometry and rejects garbage', () => {
  assert.deepEqual(sanitizeBounds({ x: 10.4, y: -20.6, width: 900.2, height: 700.9 }), { x: 10, y: -21, width: 900, height: 701 })
  assert.deepEqual(sanitizeBounds({ width: 900, height: 700 }), { width: 900, height: 700 })
  assert.equal(sanitizeBounds({ width: 100, height: 700 }), null)
  assert.equal(sanitizeBounds('nope'), null)
  assert.equal(sanitizeBounds(null), null)
})

test('AppStore persists playlist settings and bounds but never playlist items', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torplayer-store-'))
  const file = path.join(dir, 'nested', 'state.json')
  const store = new AppStore(file)
  store.load()
  assert.equal(store.playlist.length, 0)
  store.playlist.addMagnet('magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&dn=Stored')
  store.playlist.addTorrent(Buffer.from('d4:infod4:name4:testee').toString('base64'), 'Stored.torrent')
  store.playlist.setDelaySec(9)
  store.windowBounds.player = { x: 5, y: 6, width: 1280, height: 720 }
  store.save()

  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(Object.hasOwn(raw.playlist, 'items'), false)

  const reloaded = new AppStore(file).load()
  assert.equal(reloaded.playlist.length, 0)
  assert.equal(reloaded.playlist.delaySec, 9)
  assert.deepEqual(reloaded.windowBounds.player, { x: 5, y: 6, width: 1280, height: 720 })

  // Legacy state files with saved items still load with an empty playlist.
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    playlist: {
      delaySec: 4,
      autoNext: false,
      autoSkip: true,
      items: [
        { id: 'old', kind: 'magnet', magnet: 'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', name: 'Old' }
      ]
    },
    windowBounds: {}
  }))
  const legacy = new AppStore(file).load()
  assert.equal(legacy.playlist.length, 0)
  assert.equal(legacy.playlist.delaySec, 4)
  assert.equal(legacy.playlist.autoNext, false)
  assert.equal(legacy.playlist.autoSkip, true)

  fs.writeFileSync(file, '{broken json')
  const warn = console.warn
  let warned = ''
  console.warn = (...args) => { warned = args.join(' ') }
  let broken
  try {
    broken = new AppStore(file).load()
  } finally {
    console.warn = warn
  }
  assert.match(warned, /cannot read state/)
  assert.equal(broken.playlist.length, 0)
  assert.deepEqual(broken.windowBounds, { main: null, player: null })
  fs.rmSync(dir, { recursive: true, force: true })
})
