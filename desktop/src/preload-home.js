'use strict'

const { contextBridge, ipcRenderer } = require('electron')

function on (channel, cb) {
  ipcRenderer.on(channel, (_event, payload) => {
    try { cb(payload) } catch {}
  })
}

contextBridge.exposeInMainWorld('torplayer', {
  getState: () => ipcRenderer.invoke('app:get-state'),
  openMagnet: (magnet) => ipcRenderer.invoke('app:open-magnet', { magnet }),
  addMagnet: (magnet) => ipcRenderer.invoke('app:add-magnet', { magnet }),
  addMagnets: (magnets) => ipcRenderer.invoke('app:add-magnets', { magnets }),
  addTorrents: (torrents) => ipcRenderer.invoke('app:add-torrents', { torrents }),
  playTorrents: (torrents) => ipcRenderer.invoke('app:play-torrents', { torrents }),
  pickTorrents: (action) => ipcRenderer.invoke('app:pick-torrents', { action }),
  playPlaylist: (index) => ipcRenderer.invoke('app:play-playlist', { index }),
  playlistRemove: (id) => ipcRenderer.invoke('app:playlist-remove', { id }),
  playlistMove: (id, dir) => ipcRenderer.invoke('app:playlist-move', { id, dir }),
  resumeChoice: (choice) => ipcRenderer.invoke('app:resume-choice', { choice }),
  playlistClear: () => ipcRenderer.invoke('app:playlist-clear'),
  playlistSettings: (patch) => ipcRenderer.invoke('app:playlist-settings', patch),
  stop: () => ipcRenderer.invoke('app:stop'),
  helperStart: () => ipcRenderer.invoke('helper:start'),
  helperStop: () => ipcRenderer.invoke('helper:stop'),
  saveBuffer: (payload) => ipcRenderer.invoke('settings:save-buffer', payload),
  saveAdvanced: (payload) => ipcRenderer.invoke('settings:save-advanced', payload),
  readClipboard: () => ipcRenderer.invoke('clipboard:read-text'),
  openLog: () => ipcRenderer.invoke('app:open-log'),
  openDataDir: () => ipcRenderer.invoke('app:open-data-dir'),
  quit: () => ipcRenderer.send('app:quit'),

  // Self-update
  updaterGetState: () => ipcRenderer.invoke('updater:get-state'),
  updaterCheck: () => ipcRenderer.invoke('updater:check'),
  updaterDownload: () => ipcRenderer.invoke('updater:download'),
  updaterApply: () => ipcRenderer.invoke('updater:apply'),
  updaterDismiss: (version) => ipcRenderer.send('updater:dismiss', { version }),
  onUpdaterState: (cb) => on('tp:updater-state', cb),

  // Shell <-> main
  setVideoBounds: (bounds) => ipcRenderer.send('tp:video-bounds', bounds),
  toggleFullscreen: () => ipcRenderer.send('tp:toggle-fullscreen'),
  toggleCompact: () => ipcRenderer.send('tp:toggle-compact'),
  setFullscreenIdle: (idle) => ipcRenderer.send('tp:fullscreen-idle', { idle: !!idle }),
  playerCommand: (cmd, value) => ipcRenderer.send('tp:player-command', { cmd, value }),
  setPanelVisible: (visible) => ipcRenderer.send('tp:panel-visibility', { visible }),
  setModalOpen: (open) => ipcRenderer.send('tp:modal', { open: !!open }),
  onState: (cb) => on('state:changed', () => cb()),
  onPlayerState: (cb) => on('tp:player-state', cb),
  onPlayerAttached: (cb) => on('tp:player-attached', cb),
  onPlayerDetached: (cb) => on('tp:player-detached', cb),
  onTitle: (cb) => on('tp:title', cb),
  onFullscreen: (cb) => on('tp:fullscreen', cb),
  onCompact: (cb) => on('tp:compact', cb),
  onActivity: (cb) => on('tp:activity', () => cb()),
  onEscape: (cb) => on('tp:escape', () => cb()),
  onDeleteSelected: (cb) => on('tp:delete-selected', () => cb()),
  onNotice: (cb) => on('tp:notice', cb),
  onOpenDialog: (cb) => on('tp:open-dialog', cb),
  onPlaylistVisible: (cb) => on('tp:playlist-visible', cb),
  onRefreshBounds: (cb) => on('tp:refresh-bounds', () => cb())
})
