'use strict'

function cleanTitle (name) {
  const text = String(name || '').trim()
  if (!text || text === 'magnet' || text === 'download.torrent') return ''
  return text.slice(0, 300)
}

function pickTitle (session, fallback) {
  return cleanTitle(session?.name) || cleanTitle(fallback) || 'TorPlayer'
}

/**
 * Playback state machine shared by single playback and the playlist.
 *
 * The helper has exactly one active session: creating a session for the next
 * playlist item stops the previous one and frees its RAM buffer. This class
 * keeps the playlist item statuses, the "next item" decision and window
 * hand-offs in sync with that single session.
 */
class PlaybackController {
  constructor ({ helper, playlist, windows, onChange = () => {}, onSave = () => {}, log = console }) {
    this.helper = helper
    this.playlist = playlist
    this.windows = windows
    this.onChange = onChange
    this.onSave = onSave
    this.log = log
    this.mode = null // 'single' | 'playlist' | null
    this.sessionId = null
    this.currentItemId = null
    this.detachedNextId = null
    this.singleTitle = ''
    this.singleSource = null
    this.files = []
    this.currentFileIndex = null
    this.transitioning = 0
  }

  _playableFiles () {
    const files = Array.isArray(this.files) ? this.files : []
    const videos = files.filter(file => file.isVideo)
    const audios = files.filter(file => file.isAudio)
    const pool = videos.length ? videos : audios
    return pool.slice().sort((a, b) => Number(a.index) - Number(b.index))
  }

  _nextFile () {
    const pool = this._playableFiles()
    if (pool.length < 2) return null
    const current = Number(this.currentFileIndex)
    const pos = pool.findIndex(file => Number(file.index) === current)
    if (pos < 0) return null
    return pool[pos + 1] || null
  }

  setCurrentFileIndex (index) {
    const n = Number(index)
    if (!Number.isInteger(n) || n < 0) return false
    this.currentFileIndex = n
    return true
  }

  _switchToFile (file) {
    if (!file || !this.sessionId) return null
    if (typeof this.windows.switchPlayerFile !== 'function') return null
    this.currentFileIndex = Number(file.index)
    this.windows.switchPlayerFile(this.currentFileIndex)
    this._emit()
    return {
      ok: true,
      fileSwitch: true,
      fileIndex: this.currentFileIndex,
      title: file.name || file.path || `Файл ${this.currentFileIndex + 1}`
    }
  }

  get playing () {
    return this.mode !== null
  }

  _emit () {
    try { this.onChange() } catch {}
  }

  _save () {
    try { this.onSave() } catch {}
  }

  _nextIndex () {
    const currentIndex = this.currentItemId ? this.playlist.indexOf(this.currentItemId) : -1
    if (currentIndex >= 0) {
      return currentIndex + 1 < this.playlist.length ? currentIndex + 1 : -1
    }
    if (this.detachedNextId) {
      const index = this.playlist.indexOf(this.detachedNextId)
      if (index >= 0) return index
    }
    return -1
  }

  playlistView () {
    const activeIndex = this.currentItemId ? this.playlist.indexOf(this.currentItemId) : -1
    const nextIndex = this.mode === 'playlist' ? this._nextIndex() : -1
    return {
      items: this.playlist.items.map((item, index) => ({
        id: item.id,
        kind: item.kind,
        name: item.name,
        status: item.status,
        error: item.error || '',
        index
      })),
      autoNext: this.playlist.autoNext,
      autoSkip: this.playlist.autoSkip,
      delaySec: this.playlist.delaySec,
      persistPlaylist: !!this.playlist.persistPlaylist,
      mode: this.mode || 'idle',
      activeId: this.currentItemId,
      activeIndex,
      nextIndex,
      total: this.playlist.length
    }
  }

  /**
   * Remove an item from the playlist without interrupting playback. If the
   * playing playlist item is removed, playback continues and the next item
   * (the one that followed the removed item) is remembered for auto-advance.
   */
  removePlaylistItem (id) {
    const index = this.playlist.indexOf(id)
    if (index < 0) return false
    const removingCurrent = this.mode === 'playlist' && this.currentItemId === id
    const nextItem = removingCurrent ? this.playlist.at(index + 1) : null
    const removingDetachedNext = !removingCurrent && this.detachedNextId === id
    const afterDetached = removingDetachedNext ? this.playlist.at(index + 1) : null
    const removed = this.playlist.remove(id)
    if (!removed) return false
    if (removingCurrent) {
      this.currentItemId = null
      this.detachedNextId = nextItem ? nextItem.id : null
    } else if (removingDetachedNext) {
      this.detachedNextId = afterDetached ? afterDetached.id : null
    }
    return true
  }

  async _createSession (item) {
    const payload = item.kind === 'magnet'
      ? { magnet: item.magnet }
      : { torrentBase64: item.torrentBase64, name: item.name }
    const data = await this.helper.api('/api/sessions', {
      method: 'POST',
      body: JSON.stringify(payload)
    })
    const session = data?.session
    const playerUrl = data?.playerUrl || session?.playerUrl
    if (!session?.id || !playerUrl) throw new Error('Helper не вернул данные сессии')
    return { session, playerUrl }
  }

  _deleteSessionQuietly (sessionId = this.sessionId) {
    if (!sessionId) return
    this.helper.api(`/api/sessions/${sessionId}`, { method: 'DELETE' }, {
      retry: false,
      ensure: false,
      timeout: 3000
    }).catch(() => {})
  }

  /** Plays a single magnet/.torrent. The playlist itself stays untouched. */
  async playSingle (source) {
    this.transitioning++
    try {
      this.playlist.resetPlaying()
      // The helper stops its previous session even when the new source is
      // rejected, so the old playback state must be dropped before the call.
      this.mode = null
      this.sessionId = null
      this.currentItemId = null
      this.detachedNextId = null
      this.singleSource = null
      let created
      try {
        created = await this._createSession(source)
      } catch (err) {
        this._emit()
        throw err
      }
      this.mode = 'single'
      this.sessionId = created.session.id
      this.currentItemId = null
      this.singleSource = { ...source }
      this.files = Array.isArray(created.session.files) ? created.session.files : []
      this.currentFileIndex = Number.isInteger(Number(created.session.selectedFileIndex))
        ? Number(created.session.selectedFileIndex)
        : null
      this.singleTitle = pickTitle(created.session, source.name)
      this.windows.openPlayer(created.playerUrl, { title: this.singleTitle })
      this._emit()
      return { ok: true, session: created.session }
    } finally {
      this.transitioning--
    }
  }

  async playItemAt (index) {
    const item = this.playlist.at(index)
    if (!item) throw new Error('Элемент плейлиста не найден')
    this.transitioning++
    try {
      this.playlist.resetPlaying()
      item.status = 'playing'
      item.error = ''
      this.mode = 'playlist'
      this.currentItemId = item.id
      this.detachedNextId = null
      this.singleTitle = ''
      this.singleSource = null
      this.sessionId = null
      let created
      try {
        created = await this._createSession(item)
      } catch (err) {
        item.status = 'error'
        item.error = err.message || String(err)
        this._emit()
        this._save()
        throw err
      }
      this.sessionId = created.session.id
      this.files = Array.isArray(created.session.files) ? created.session.files : []
      this.currentFileIndex = Number.isInteger(Number(created.session.selectedFileIndex))
        ? Number(created.session.selectedFileIndex)
        : null
      const title = pickTitle(created.session, item.name)
      this.windows.openPlayer(created.playerUrl, { title })
      this._emit()
      this._save()
      return { ok: true, index, itemId: item.id, sessionId: created.session.id, title }
    } finally {
      this.transitioning--
    }
  }

  /**
   * Try to start the playlist item at `startIndex`; when autoSkip is enabled,
   * failed items are skipped until one starts or the list is exhausted.
   */
  async _advanceFrom (startIndex) {
    const total = this.playlist.length
    let index = Math.max(0, startIndex)
    let lastError = null
    while (index < total) {
      const item = this.playlist.at(index)
      if (!item) break
      try {
        const result = await this.playItemAt(index)
        return { ok: true, ...result }
      } catch (err) {
        lastError = err
        if (!this.playlist.autoSkip) {
          return {
            ok: false,
            error: err.message || String(err),
            title: item.name,
            index,
            exhausted: false
          }
        }
        index++
      }
    }
    return {
      ok: false,
      exhausted: true,
      error: lastError ? (lastError.message || String(lastError)) : '',
      title: lastError && this.playlist.at(Math.min(index, total - 1)) ? this.playlist.at(Math.min(index, total - 1)).name : '',
      index: Math.min(index, Math.max(0, total - 1))
    }
  }

  async startPlaylist (startIndex = 0) {
    if (!this.playlist.length) throw new Error('Плейлист пуст — добавьте magnet-ссылки или .torrent файлы')
    let index = Math.trunc(Number(startIndex) || 0)
    if (index < 0 || index >= this.playlist.length) index = 0
    this.detachedNextId = null
    const previousSessionId = this.sessionId
    const result = await this._advanceFrom(index)
    if (!result.ok) {
      this.mode = 'playlist'
      const item = this.playlist.at(result.index)
      if (item) this.currentItemId = item.id
      if (result.exhausted) {
        this.sessionId = null
        this._deleteSessionQuietly(previousSessionId || this.sessionId)
      }
      this._emit()
      this._save()
    }
    return result
  }

  /**
   * Called by the player when the video has ended. Marks the item as watched
   * and tells the player what comes next (the player shows the countdown and
   * then asks for advance()).
   */
  handleEnded () {
    const total = this.playlist.length
    const info = {
      mode: this.mode,
      index: -1,
      total,
      next: null,
      autoNext: this.playlist.autoNext,
      delaySec: this.playlist.delaySec,
      finished: false
    }
    const nextFile = this._nextFile()
    if (nextFile) {
      const playlistIndex = this.mode === 'playlist' && this.currentItemId
        ? this.playlist.indexOf(this.currentItemId)
        : -1
      info.index = playlistIndex
      info.next = {
        title: nextFile.name || nextFile.path || `Файл ${Number(nextFile.index) + 1}`,
        kind: 'file',
        fileIndex: Number(nextFile.index)
      }
      this._emit()
      this._save()
      return info
    }
    if (this.mode !== 'playlist') return info
    const index = this.currentItemId ? this.playlist.indexOf(this.currentItemId) : -1
    const current = this.playlist.at(index)
    if (current && current.status !== 'error') {
      current.status = 'done'
      current.error = ''
    }
    info.index = index
    const nextIndex = this._nextIndex()
    const next = nextIndex >= 0 ? this.playlist.at(nextIndex) : null
    if (next) {
      info.next = { title: next.name, index: nextIndex }
    } else {
      info.finished = true
      // Nothing follows: free the RAM buffer right away.
      const sid = this.sessionId
      this.sessionId = null
      this.detachedNextId = null
      this._deleteSessionQuietly(sid)
    }
    this._emit()
    this._save()
    return info
  }

  /** Same shape as handleEnded() but without side effects (for overlay refresh). */
  preview () {
    const total = this.playlist.length
    const info = {
      mode: this.mode,
      index: -1,
      total,
      next: null,
      autoNext: this.playlist.autoNext,
      delaySec: this.playlist.delaySec,
      finished: false
    }
    const nextFile = this._nextFile()
    if (nextFile) {
      const playlistIndex = this.mode === 'playlist' && this.currentItemId
        ? this.playlist.indexOf(this.currentItemId)
        : -1
      info.index = playlistIndex
      info.next = {
        title: nextFile.name || nextFile.path || `Файл ${Number(nextFile.index) + 1}`,
        kind: 'file',
        fileIndex: Number(nextFile.index)
      }
      return info
    }
    if (this.mode !== 'playlist') return info
    const index = this.currentItemId ? this.playlist.indexOf(this.currentItemId) : -1
    if (index < 0 && !this.detachedNextId) return info
    info.index = index
    const nextIndex = this._nextIndex()
    const next = nextIndex >= 0 ? this.playlist.at(nextIndex) : null
    if (next) info.next = { title: next.name, index: nextIndex }
    else info.finished = true
    return info
  }

  /** Advance to the next file in the torrent or the next playlist item. */
  async advance () {
    const nextFile = this._nextFile()
    if (nextFile) {
      const switched = this._switchToFile(nextFile)
      if (switched) return switched
    }
    if (this.mode !== 'playlist') {
      return { ok: false, error: 'Плейлист не активен', exhausted: false }
    }
    const index = this.currentItemId ? this.playlist.indexOf(this.currentItemId) : -1
    const current = this.playlist.at(index)
    if (current && current.status !== 'error' && current.status !== 'done') {
      current.status = 'done'
      current.error = ''
    }
    // playItemAt() clears sessionId before the request; keep the id we may
    // still need to stop if no following item can be started.
    const previousSessionId = this.sessionId
    const nextIndex = this._nextIndex()
    const result = await this._advanceFrom(nextIndex < 0 ? this.playlist.length : nextIndex)
    if (!result.ok && result.exhausted) {
      this.sessionId = null
      this._deleteSessionQuietly(previousSessionId || this.sessionId)
      this._emit()
      this._save()
    }
    return result
  }

  /** Retry the item that just failed to start. */
  async retryCurrent () {
    if (this.mode !== 'playlist') return { ok: false, error: 'Плейлист не активен', exhausted: false }
    const index = this.currentItemId ? this.playlist.indexOf(this.currentItemId) : -1
    const item = this.playlist.at(index)
    if (!item) return { ok: false, error: 'Элемент не найден', exhausted: false }
    try {
      const result = await this.playItemAt(index)
      return { ok: true, ...result }
    } catch (err) {
      return {
        ok: false,
        error: err.message || String(err),
        title: item.name,
        index,
        exhausted: false
      }
    }
  }

  /** Start the playlist from the first item again after "Плейлист завершён". */
  async restartPlaylist () {
    return this.startPlaylist(0)
  }

  async stopPlayback ({ closePlayer = false, showHome = false } = {}) {
    this.transitioning++
    const sessionId = this.sessionId
    this.mode = null
    this.sessionId = null
    this.currentItemId = null
    this.detachedNextId = null
    this.singleTitle = ''
    this.singleSource = null
    this.files = []
    this.currentFileIndex = null
    this.playlist.resetPlaying()
    try {
      if (sessionId) {
        try {
          await this.helper.api(`/api/sessions/${sessionId}`, { method: 'DELETE' }, {
            retry: false,
            ensure: false,
            timeout: 3000
          })
        } catch {
          // Session may already be gone.
        }
      }
    } finally {
      this.transitioning--
    }
    if (closePlayer) this.windows.closePlayerWindow()
    if (showHome) this.windows.showMainWindow()
    this._emit()
    this._save()
  }

  /** Player window closed by the user ("X" or the player's "Стоп"). */
  handlePlayerWindowClosed () {
    if (!this.mode) return
    this.stopPlayback({ closePlayer: false, showHome: true }).catch(() => {})
  }

  /** Called while reading helper status: detect a session replaced elsewhere. */
  syncWithActive (active) {
    if (this.transitioning > 0) return
    if (active && this.sessionId && active.id === this.sessionId) {
      if (Array.isArray(active.files) && active.files.length) this.files = active.files
      const selected = Number(active.selectedFileIndex)
      if (active.selectedFileIndex !== null && active.selectedFileIndex !== undefined && Number.isInteger(selected)) {
        this.currentFileIndex = selected
      }
    }
    if (this.mode && this.sessionId && (!active || active.id !== this.sessionId)) {
      this.log.info?.('[playback] active session changed externally; leaving playback mode')
      this.mode = null
      this.sessionId = null
      this.currentItemId = null
      this.detachedNextId = null
      this.singleTitle = ''
      this.singleSource = null
      this.files = []
      this.currentFileIndex = null
      this.playlist.resetPlaying()
      this._emit()
      this._save()
    }
  }

  /** Replace a placeholder title with the real torrent name once it is known. */
  syncActiveName (active) {
    if (!active || this.transitioning > 0) return false
    if (!this.sessionId || active.id !== this.sessionId) return false
    const name = cleanTitle(active.name)
    if (!name) return false
    if (this.mode === 'single') {
      if (name === this.singleTitle) return false
      this.singleTitle = name
      this.windows.updatePlayerTitle?.(name)
      return true
    }
    if (this.mode !== 'playlist') return false
    const index = this.currentItemId ? this.playlist.indexOf(this.currentItemId) : -1
    const item = this.playlist.at(index)
    if (!item || item.name === name) return false
    item.name = name
    this.windows.updatePlayerTitle?.(name)
    this._save()
    this._emit()
    return true
  }
}

module.exports = { PlaybackController, pickTitle, cleanTitle }
