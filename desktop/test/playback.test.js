'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const { Playlist } = require('../src/playlist.js')
const { PlaybackController } = require('../src/playback.js')

const MAGNET_A = 'magnet:?xt=urn:btih:1111111111111111111111111111111111111111&dn=Alpha'
const MAGNET_B = 'magnet:?xt=urn:btih:2222222222222222222222222222222222222222&dn=Beta'
const MAGNET_C = 'magnet:?xt=urn:btih:3333333333333333333333333333333333333333&dn=Gamma'

class FakeHelper {
  constructor () {
    this.counter = 0
    this.activeId = null
    this.deleted = []
    this.failNext = null
    this.calls = []
  }

  async api (pathname, options = {}, apiOptions = {}) {
    this.calls.push({ pathname, method: options.method || 'GET', apiOptions })
    if (pathname === '/api/sessions' && options.method === 'POST') {
      const body = JSON.parse(options.body)
      if (this.failNext) {
        const message = this.failNext
        this.failNext = null
        // The real helper stops the active session before validating the new source.
        this.activeId = null
        throw new Error(message)
      }
      const id = `s${++this.counter}`
      const session = {
        id,
        name: body.magnet ? 'magnet' : body.name,
        playerUrl: `http://localhost:4000/play/${id}`
      }
      this.activeId = id
      return { ok: true, session, playerUrl: session.playerUrl }
    }
    if (options.method === 'DELETE') {
      this.deleted.push(pathname)
      const id = pathname.split('/').pop()
      if (this.activeId === id) this.activeId = null
      return { ok: true }
    }
    throw new Error(`unexpected ${options.method || 'GET'} ${pathname}`)
  }
}

class FakeWindows {
  constructor () {
    this.opened = []
    this.titles = []
    this.playerClosed = 0
    this.homeShown = 0
  }

  openPlayer (url, { title } = {}) {
    this.opened.push({ url, title })
  }

  updatePlayerTitle (title) {
    this.titles.push(title)
  }

  switchPlayerFile (index) {
    this.switchedFiles = this.switchedFiles || []
    this.switchedFiles.push(index)
  }

  closePlayerWindow () {
    this.playerClosed++
  }

  showMainWindow () {
    this.homeShown++
  }
}

function setup ({ items = [MAGNET_A, MAGNET_B, MAGNET_C], autoSkip = false, autoNext = true, delaySec = 5 } = {}) {
  const playlist = new Playlist({ autoSkip, autoNext, delaySec })
  for (const magnet of items) playlist.addMagnet(magnet)
  const helper = new FakeHelper()
  const windows = new FakeWindows()
  let changes = 0
  let saves = 0
  const controller = new PlaybackController({
    helper,
    playlist,
    windows,
    onChange: () => { changes++ },
    onSave: () => { saves++ },
    log: { info: () => {} }
  })
  return { playlist, helper, windows, controller, counts: () => ({ changes, saves }) }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

test('playSingle opens the player and leaves the playlist untouched', async () => {
  const { playlist, helper, windows, controller } = setup({ items: [MAGNET_A, MAGNET_B] })
  await controller.playSingle({ kind: 'magnet', magnet: MAGNET_A, name: 'Alpha' })
  assert.equal(controller.mode, 'single')
  assert.equal(controller.sessionId, 's1')
  assert.equal(windows.opened.length, 1)
  assert.equal(windows.opened[0].url, 'http://localhost:4000/play/s1')
  assert.equal(windows.opened[0].title, 'Alpha')
  assert.deepEqual(playlist.items.map(i => i.status), ['idle', 'idle'])

  // A single torrent ends: no playlist overlay, no next item.
  const ended = controller.handleEnded()
  assert.equal(ended.mode, 'single')
  assert.equal(ended.next, null)

  await controller.stopPlayback({ closePlayer: true, showHome: true })
  assert.equal(controller.mode, null)
  assert.equal(windows.playerClosed, 1)
  assert.equal(windows.homeShown, 1)
  assert.deepEqual(helper.deleted, ['/api/sessions/s1'])
})

test('multi-file torrent auto-advances to the next video file in the same session', async () => {
  const { windows, controller, helper } = setup({ items: [] })
  await controller.playSingle({ kind: 'magnet', magnet: MAGNET_A, name: 'Season pack' })
  controller.files = [
    { index: 0, name: 'Episode 1.mkv', isVideo: true, isAudio: false },
    { index: 1, name: 'Episode 2.mkv', isVideo: true, isAudio: false }
  ]
  controller.currentFileIndex = 0

  const ended = controller.handleEnded()
  assert.equal(ended.next.kind, 'file')
  assert.equal(ended.next.fileIndex, 1)
  assert.equal(ended.next.title, 'Episode 2.mkv')
  assert.equal(controller.preview().next.fileIndex, 1)

  const advanced = await controller.advance()
  assert.equal(advanced.ok, true)
  assert.equal(advanced.fileSwitch, true)
  assert.deepEqual(windows.switchedFiles, [1])

  controller.currentFileIndex = 1
  const lastEnded = controller.handleEnded()
  assert.equal(lastEnded.next, null)
  assert.equal(helper.deleted.includes('/api/sessions/s1'), false)
})

test('playlist multi-file item advances files before moving to the next torrent', async () => {
  const { playlist, windows, controller } = setup({ items: [MAGNET_A, MAGNET_B] })
  await controller.startPlaylist(0)
  controller.files = [
    { index: 0, name: 'Ep1.mkv', isVideo: true, isAudio: false },
    { index: 1, name: 'Ep2.mkv', isVideo: true, isAudio: false }
  ]
  controller.currentFileIndex = 0

  const ended = controller.handleEnded()
  assert.equal(ended.next.kind, 'file')
  assert.equal(playlist.items[0].status, 'playing')

  await controller.advance()
  assert.deepEqual(windows.switchedFiles, [1])
  controller.files = []
  controller.currentFileIndex = 1
  const lastEnded = controller.handleEnded()
  assert.equal(lastEnded.next.kind, undefined)
  assert.equal(playlist.items[0].status, 'done')
})

test('playSingle replaces the .torrent file name with the real video name once known', async () => {
  const { windows, controller } = setup({ items: [] })
  await controller.playSingle({ kind: 'torrent', torrentBase64: 'ZDE6YWQ=', name: 'Furious.torrent' })
  assert.equal(windows.opened[0].title, 'Furious.torrent')
  assert.equal(controller.syncActiveName({ id: 's1', name: 'Furious.7.mkv' }), true)
  assert.equal(windows.titles.at(-1), 'Furious.7.mkv')
  assert.equal(controller.syncActiveName({ id: 's1', name: 'Furious.7.mkv' }), false)
  assert.equal(controller.syncActiveName({ id: 'other', name: 'Something else' }), false)
})

test('playlist plays items in order, advances on end and finishes cleanly', async () => {
  const { playlist, helper, windows, controller } = setup()
  const started = await controller.startPlaylist(0)
  assert.equal(started.ok, true)
  assert.equal(controller.mode, 'playlist')
  assert.equal(controller.sessionId, 's1')
  assert.equal(playlist.items[0].status, 'playing')
  assert.equal(windows.opened[0].url, 'http://localhost:4000/play/s1')

  let info = controller.handleEnded()
  assert.equal(info.index, 0)
  assert.equal(info.next.title, 'Beta')
  assert.equal(info.finished, false)
  assert.equal(info.delaySec, 5)
  assert.equal(playlist.items[0].status, 'done')

  let result = await controller.advance()
  assert.equal(result.ok, true)
  assert.equal(result.index, 1)
  assert.equal(controller.sessionId, 's2')
  assert.equal(playlist.items[1].status, 'playing')
  assert.equal(windows.opened[1].url, 'http://localhost:4000/play/s2')

  // The magnet placeholder name is replaced by the real torrent name.
  assert.equal(controller.syncActiveName({ id: 's2', name: 'Beta (real)' }), true)
  assert.equal(playlist.items[1].name, 'Beta (real)')
  assert.equal(windows.titles.at(-1), 'Beta (real)')

  info = controller.handleEnded()
  assert.equal(info.next.title, 'Gamma')
  result = await controller.advance()
  assert.equal(result.ok, true)
  assert.equal(controller.sessionId, 's3')

  info = controller.handleEnded()
  assert.equal(info.finished, true)
  assert.equal(info.next, null)
  assert.equal(controller.sessionId, null)
  await tick()
  assert.ok(helper.deleted.includes('/api/sessions/s3'))

  // Restart from the finished overlay.
  result = await controller.restartPlaylist()
  assert.equal(result.ok, true)
  assert.equal(result.index, 0)
  assert.equal(controller.sessionId, 's4')
  assert.equal(playlist.items[0].status, 'playing')
})

test('autoNext=false still reports the next item (manual switch in the player)', async () => {
  const { controller } = setup({ autoNext: false })
  await controller.startPlaylist(0)
  const info = controller.handleEnded()
  assert.equal(info.autoNext, false)
  assert.equal(info.next.title, 'Beta')
})

test('failed item is reported and can be retried or skipped', async () => {
  const { playlist, helper, controller } = setup({ items: [MAGNET_A, MAGNET_B, MAGNET_C] })
  await controller.startPlaylist(0)
  controller.handleEnded()

  helper.failNext = 'нет пиров'
  const failed = await controller.advance()
  assert.deepEqual(failed, {
    ok: false,
    error: 'нет пиров',
    title: 'Beta',
    index: 1,
    exhausted: false
  })
  assert.equal(controller.mode, 'playlist')
  assert.equal(controller.sessionId, null)
  assert.equal(controller.currentItemId, playlist.items[1].id)
  assert.equal(playlist.items[1].status, 'error')
  assert.equal(playlist.items[1].error, 'нет пиров')

  // Retry fails again, then succeeds.
  helper.failNext = 'всё ещё нет пиров'
  const retriedFail = await controller.retryCurrent()
  assert.equal(retriedFail.ok, false)
  assert.equal(retriedFail.error, 'всё ещё нет пиров')
  const retried = await controller.retryCurrent()
  assert.equal(retried.ok, true)
  assert.equal(controller.sessionId, 's2')
  assert.equal(playlist.items[1].status, 'playing')
  assert.equal(playlist.items[1].error, '')

  // Skip an item that fails during advance (autoSkip is off).
  controller.handleEnded()
  helper.failNext = 'битый magnet'
  const nextFailed = await controller.advance()
  assert.equal(nextFailed.ok, false)
  assert.equal(nextFailed.title, 'Gamma')
  assert.equal(playlist.items[2].status, 'error')
  // "Пропустить" from the error overlay: no items remain.
  const skipped = await controller.advance()
  assert.equal(skipped.ok, false)
  assert.equal(skipped.exhausted, true)
})

test('autoSkip skips failed items during auto-advance', async () => {
  const { playlist, helper, controller } = setup({ items: [MAGNET_A, MAGNET_B, MAGNET_C], autoSkip: true })
  await controller.startPlaylist(0)
  controller.handleEnded()
  helper.failNext = 'Beta недоступен'
  const result = await controller.advance()
  assert.equal(result.ok, true)
  assert.equal(result.index, 2)
  assert.equal(playlist.items[1].status, 'error')
  assert.equal(playlist.items[2].status, 'playing')
  assert.equal(controller.sessionId, 's2')
})

test('autoSkip exhaustion reports the last error and frees the session', async () => {
  const { helper, controller, playlist } = setup({ items: [MAGNET_A, MAGNET_B], autoSkip: true })
  await controller.startPlaylist(0)
  controller.handleEnded()
  const realApi = helper.api.bind(helper)
  let failuresLeft = 1
  helper.api = async (pathname, options, apiOptions) => {
    if (pathname === '/api/sessions' && options?.method === 'POST' && failuresLeft > 0) {
      failuresLeft--
      helper.activeId = null
      throw new Error('Beta недоступен')
    }
    return realApi(pathname, options, apiOptions)
  }
  const exhausted = await controller.advance()
  assert.equal(exhausted.ok, false)
  assert.equal(exhausted.exhausted, true)
  assert.equal(exhausted.error, 'Beta недоступен')
  assert.equal(playlist.items[1].status, 'error')
  assert.equal(controller.sessionId, null)
  assert.equal(controller.mode, 'playlist')
  await tick()
  assert.ok(helper.deleted.includes('/api/sessions/s1'))
})

test('startPlaylist on an empty playlist throws', async () => {
  const { controller } = setup({ items: [] })
  await assert.rejects(() => controller.startPlaylist(0), /Плейлист пуст/)
})

test('session replaced by another client resets playback mode', async () => {
  const { playlist, controller, counts } = setup({ items: [MAGNET_A, MAGNET_B] })
  await controller.startPlaylist(0)
  const before = counts().changes
  controller.syncWithActive({ id: 's1', name: 'Alpha' })
  assert.equal(controller.mode, 'playlist')
  controller.syncWithActive({ id: 'foreign' })
  assert.equal(controller.mode, null)
  assert.equal(controller.sessionId, null)
  assert.equal(controller.currentItemId, null)
  assert.equal(playlist.items[0].status, 'idle')
  assert.equal(counts().changes, before + 1)
})

test('closing the player window stops playback and returns to the main window', async () => {
  const { helper, windows, controller } = setup({ items: [MAGNET_A, MAGNET_B] })
  await controller.startPlaylist(0)
  controller.handlePlayerWindowClosed()
  await tick()
  assert.equal(controller.mode, null)
  assert.equal(windows.homeShown, 1)
  assert.deepEqual(helper.deleted, ['/api/sessions/s1'])
  // A second notification (mode already cleared) does nothing.
  const shown = windows.homeShown
  controller.handlePlayerWindowClosed()
  assert.equal(windows.homeShown, shown)
})

test('playlist view reflects active and next item indices', async () => {
  const { controller } = setup()
  await controller.startPlaylist(1)
  const view = controller.playlistView()
  assert.equal(view.mode, 'playlist')
  assert.equal(view.activeIndex, 1)
  assert.equal(view.nextIndex, 2)
  assert.equal(view.total, 3)
  assert.equal(view.items[1].status, 'playing')
  assert.deepEqual(controller.preview().next, { title: 'Gamma', index: 2 })
  const info = controller.handleEnded()
  assert.equal(info.index, 1)
  assert.equal(controller.playlistView().nextIndex, 2)
})

test('removing the playing playlist item keeps playback and continues with the next item', async () => {
  const { playlist, controller } = setup()
  await controller.startPlaylist(0)
  const playingId = playlist.items[0].id
  const nextId = playlist.items[1].id
  assert.equal(controller.removePlaylistItem(playingId), true)
  assert.equal(playlist.length, 2)
  assert.equal(controller.mode, 'playlist')
  assert.equal(controller.sessionId, 's1')
  assert.equal(controller.currentItemId, null)
  const view = controller.playlistView()
  assert.equal(view.activeId, null)
  assert.equal(view.activeIndex, -1)
  assert.equal(view.nextIndex, 0)
  assert.deepEqual(controller.preview().next, { title: 'Beta', index: 0 })

  const info = controller.handleEnded()
  assert.equal(info.finished, false)
  assert.equal(info.next.title, 'Beta')
  const result = await controller.advance()
  assert.equal(result.ok, true)
  assert.equal(result.index, 0)
  assert.equal(controller.currentItemId, nextId)
  assert.equal(controller.sessionId, 's2')
})

test('removing the detached next item advances to the following one', async () => {
  const { playlist, controller } = setup()
  await controller.startPlaylist(0)
  controller.removePlaylistItem(playlist.items[0].id)
  const betaId = playlist.items[0].id
  assert.equal(controller.removePlaylistItem(betaId), true)
  assert.equal(playlist.length, 1)
  assert.deepEqual(controller.preview().next, { title: 'Gamma', index: 0 })
  const info = controller.handleEnded()
  assert.equal(info.next.title, 'Gamma')
  const result = await controller.advance()
  assert.equal(result.ok, true)
  assert.equal(controller.sessionId, 's2')
})

test('removing a regular playlist item leaves playback intact', async () => {
  const { playlist, controller } = setup()
  await controller.startPlaylist(0)
  const currentId = playlist.items[0].id
  const removed = controller.removePlaylistItem(playlist.items[2].id)
  assert.equal(removed, true)
  assert.equal(playlist.length, 2)
  assert.equal(controller.currentItemId, currentId)
  assert.equal(controller.mode, 'playlist')
  assert.equal(controller.removePlaylistItem('missing'), false)
})
