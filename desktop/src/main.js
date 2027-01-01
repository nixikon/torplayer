'use strict'

// stdout/stderr may be a closed pipe (app started from a script or shortcut
// with redirected output); console.log must never crash the main process with
// an unhandled EPIPE.
process.stdout?.on?.('error', () => {})
process.stderr?.on?.('error', () => {})

const fs = require('node:fs')
const path = require('node:path')
const {
  app,
  BrowserWindow,
  WebContentsView,
  Menu,
  ipcMain,
  dialog,
  shell,
  clipboard,
  session,
  screen,
  net
} = require('electron')

const paths = require('./paths.js')
const { AppStore } = require('./store.js')
const { HelperManager } = require('./helper-manager.js')
const { PlaybackController, cleanTitle } = require('./playback.js')
const {
  normalizeMagnet,
  decodeTorrentBase64,
  cleanTorrentName,
  MAX_TORRENT_BYTES
} = require('./playlist.js')
const { extractAppArgs, parseLaunchArgs } = require('./cli.js')
const { Updater, waitForProcessExit, sleepSync } = require('./updater.js')
const {
  buildResumeSnapshot,
  saveResumeFile,
  loadResumeFile,
  clearResumeFile
} = require('./update-resume.js')
const { WatchHistory, sourceKey, watchEntryKey } = require('./watch-history.js')

const APP_ID = 'ru.torplayer.desktop'
const APP_TITLE = 'TorPlayer'
const isDev = !app.isPackaged
const APP_ROOT = path.join(__dirname, '..')
const PRELOAD_SHELL = path.join(__dirname, 'preload-home.js')
const PRELOAD_PLAYER = path.join(__dirname, 'preload-player.js')
const RENDERER_INDEX = path.join(__dirname, 'renderer', 'index.html')
const RESOURCES_DIR = isDev ? APP_ROOT : process.resourcesPath
const HELPER_DIR = isDev ? path.resolve(APP_ROOT, '..', 'helper') : path.join(process.resourcesPath, 'helper')
const FFMPEG_DIR = isDev
  ? path.resolve(APP_ROOT, '..', 'runtime', 'ffmpeg', 'bin')
  : path.join(process.resourcesPath, 'ffmpeg', 'bin')
const VIDEO_ENCODERS = ['auto', 'nvenc', 'qsv', 'amf', 'libx264']
const RATES = ['0.5', '0.75', '1', '1.25', '1.5', '2']
const GIB = 1024 ** 3
const DEFAULT_BUFFER_BYTES = 3 * GIB
const MIN_BUFFER_BYTES = 1 * GIB
const MAX_BUFFER_BYTES = 5 * GIB

// Keep Electron's profile data inside %APPDATA%\TorPlayer\desktop, next to
// state.json and separate from the helper's config.json / logs.
paths.ensureDir(paths.desktopDataDir())
app.setPath('userData', paths.desktopDataDir())

let store = null
let helper = null
let controller = null
let mainWindow = null
let videoView = null
let shellLoaded = false
let shellQueue = []
let quitInProgress = false
let helperManualStop = false
let helperBootError = ''
let stateBroadcastTimer = null
let boundsSaveTimer = null
let statusSyncTimer = null
let menuTimer = null
let menuSignature = ''
let lastSnapshot = null
let playerTitle = ''
let videoBounds = { x: 0, y: 0, width: 0, height: 0 }
let modalOpen = false
let compactMode = false
let compactRestore = null
let fullscreenMode = false
let fullscreenIdle = false
let playlistVisible = true
let updater = null
let updaterNotifiedVersion = ''
let updaterDismissedVersion = ''
let updaterPendingPromptVersion = ''
// Set while restoring playback after an update; consumed by attachPlayer()
// once and appended to the player URL as ?start=<seconds>.
let pendingResumeStart = 0
let pendingResumeFile = null
let watchHistory = null
let activeWatchKey = ''
let pendingResumePrompt = null
let playerPrefs = {}

function loadPlayerPrefs () {
  try {
    const raw = JSON.parse(fs.readFileSync(paths.playerPrefsFile(), 'utf8'))
    playerPrefs = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  } catch {
    playerPrefs = {}
  }
}

function sanitizePlayerPrefs (raw = {}) {
  const next = {}
  if (raw.volume !== undefined && Number.isFinite(Number(raw.volume))) {
    next.volume = Math.min(3, Math.max(0, Number(raw.volume)))
  }
  if (raw.muted !== undefined) next.muted = !!raw.muted
  if (raw.rate !== undefined && Number.isFinite(Number(raw.rate))) {
    next.rate = Math.min(4, Math.max(0.25, Number(raw.rate)))
  }
  if (typeof raw.subtitleName === 'string') next.subtitleName = raw.subtitleName.slice(0, 300)
  if (typeof raw.audioLanguage === 'string') next.audioLanguage = raw.audioLanguage.slice(0, 32)
  if (raw.leveler !== undefined) next.leveler = !!raw.leveler
  return next
}

function savePlayerPrefs () {
  try {
    const file = paths.playerPrefsFile()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(playerPrefs, null, 2))
    fs.renameSync(tmp, file)
  } catch (err) {
    console.warn('[player-prefs] cannot save:', err.message)
  }
}

function currentWatchKey () {
  if (!controller?.playing) return ''
  if (controller.mode === 'single') return sourceKey(controller.singleSource)
  if (controller.mode === 'playlist' && controller.currentItemId) {
    const item = store?.playlist?.get(controller.currentItemId)
    return item?.key || ''
  }
  return ''
}

function snapshotFileIndex (snapshot) {
  const raw = snapshot?.fileValue
  if (raw === undefined || raw === null || raw === '') return 0
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 ? n : 0
}

function updateWatchProgress (snapshot) {
  if (!watchHistory || !activeWatchKey || !snapshot) return
  const fileIndex = snapshotFileIndex(snapshot)
  const key = watchEntryKey(activeWatchKey, fileIndex)
  if (snapshot.ended) {
    watchHistory.clear(key)
    return
  }
  const position = Number(snapshot.currentTime)
  const duration = Number(snapshot.duration)
  if (!Number.isFinite(position) || position < 1) return
  watchHistory.setProgress(key, {
    positionSec: position,
    durationSec: Number.isFinite(duration) && duration > 0 ? duration : 0,
    title: playerTitle || snapshot.title || '',
    fileIndex
  })
}

function promptResume ({ key, name, entry, run }) {
  pendingResumePrompt = {
    key,
    positionSec: entry.positionSec,
    fileIndex: Number.isInteger(Number(entry.fileIndex)) && Number(entry.fileIndex) >= 0 ? Number(entry.fileIndex) : 0,
    run
  }
  showMainWindow()
  sendToShell('tp:open-dialog', {
    name: 'resume',
    resume: {
      name: name || entry.title || 'Торрент',
      positionSec: entry.positionSec,
      durationSec: entry.durationSec
    }
  })
}

function iconFile (name) {
  return path.join(APP_ROOT, 'assets', name)
}

// ---------------------------------------------------------------------------
// Single instance
// ---------------------------------------------------------------------------

// After replacing torplayer.exe the updater starts the new exe while the old
// instance is still shutting down. Wait for the old portable stub (its pid is
// passed as --wait-pid) and retry the single-instance lock, otherwise the new
// instance would immediately hand its arguments to the dying one and exit.
const waitPidArg = process.argv.find((arg) => typeof arg === 'string' && arg.startsWith('--wait-pid='))
if (waitPidArg) {
  const waitPid = Number(waitPidArg.slice('--wait-pid='.length))
  waitForProcessExit(waitPid, 15000)
}
let gotLock = app.requestSingleInstanceLock()
if (!gotLock && waitPidArg) {
  for (let attempt = 0; attempt < 40 && !gotLock; attempt++) {
    sleepSync(200)
    gotLock = app.requestSingleInstanceLock()
  }
}
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    const parsed = parseLaunchArgs(extractAppArgs(argv, app.isPackaged))
    if (!parsed.sources.length) {
      showMainWindow()
      return
    }
    launchSources(parsed).catch((err) => {
      sendNotice(err.message || String(err), 'error')
      showMainWindow()
    })
  })
  main().catch((err) => {
    console.error('[app] fatal:', err)
    try { dialog.showErrorBox(APP_TITLE, err.message || String(err)) } catch {}
    app.quit()
  })
}

// ---------------------------------------------------------------------------
// Shell window messaging
// ---------------------------------------------------------------------------

function sendToShell (channel, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (!shellLoaded || mainWindow.webContents.isLoadingMainFrame()) {
    shellQueue.push([channel, payload])
    return
  }
  mainWindow.webContents.send(channel, payload)
}

function noticeKind (text) {
  return /не удалось|ошибка|ошибки|не найден|завершился|не ответил/i.test(String(text)) ? 'error' : 'info'
}

function sendNotice (text, kind) {
  if (!text) return
  sendToShell('tp:notice', { text, kind: kind || noticeKind(text) })
}

function showMainWindow () {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function updateWindowTitle () {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const title = controller && controller.playing && playerTitle
    ? `${playerTitle} - ${APP_TITLE}`
    : APP_TITLE
  mainWindow.setTitle(title)
}

function saveWindowBounds () {
  if (!store || !mainWindow || mainWindow.isDestroyed() || compactMode) return
  const b = mainWindow.getNormalBounds()
  store.windowBounds.main = { x: b.x, y: b.y, width: b.width, height: b.height }
  store.save()
}

function scheduleBoundsSave () {
  clearTimeout(boundsSaveTimer)
  boundsSaveTimer = setTimeout(() => saveWindowBounds(), 600)
}

function createMainWindow () {
  const saved = store.windowBounds.main || {}
  const options = {
    width: saved.width || 1280,
    height: saved.height || 800,
    minWidth: 960,
    minHeight: 620,
    show: false,
    title: APP_TITLE,
    icon: iconFile('icon.png'),
    backgroundColor: '#1b1b1b',
    autoHideMenuBar: false,
    webPreferences: {
      preload: PRELOAD_SHELL,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  }
  if (Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
    options.x = saved.x
    options.y = saved.y
  }
  mainWindow = new BrowserWindow(options)
  mainWindow.on('page-title-updated', (event) => event.preventDefault())
  shellLoaded = false
  shellQueue = []
  mainWindow.webContents.on('did-finish-load', () => {
    shellLoaded = true
    const queue = shellQueue
    shellQueue = []
    for (const [channel, payload] of queue) {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload)
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('tp:fullscreen', { active: fullscreenMode })
      mainWindow.webContents.send('tp:compact', { active: compactMode })
      mainWindow.webContents.send('tp:playlist-visible', { visible: playlistVisible })
    }
  })
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault())
  mainWindow.webContents.on('before-input-event', (_event, input) => {
    if (input.type === 'keyDown' && (isDev || process.env.TORPLAYER_DEVTOOLS === '1') && input.key === 'F12') {
      mainWindow.webContents.toggleDevTools()
    }
  })
  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show()
  })
  // Window geometry changes (including fullscreen transitions and the compact
  // restore animation) must make the shell re-report the video rect: the shell
  // may be occluded by the video view and cannot rely on rAF to do it.
  const refreshShellBounds = () => sendToShell('tp:refresh-bounds', {})
  mainWindow.on('resize', () => {
    scheduleBoundsSave()
    refreshShellBounds()
  })
  mainWindow.on('move', scheduleBoundsSave)
  for (const eventName of ['enter-full-screen', 'leave-full-screen', 'maximize', 'unmaximize', 'restore']) {
    mainWindow.on(eventName, refreshShellBounds)
  }
  mainWindow.on('close', () => { saveWindowBounds() })
  mainWindow.on('closed', () => {
    destroyVideoView()
    mainWindow = null
  })
  mainWindow.loadFile(RENDERER_INDEX)
  return mainWindow
}

// ---------------------------------------------------------------------------
// Embedded player (WebContentsView) & compact / fullscreen modes
// ---------------------------------------------------------------------------

function applyVideoBounds () {
  if (!videoView) return
  const x = Math.max(0, Math.round(Number(videoBounds.x) || 0))
  const y = Math.max(0, Math.round(Number(videoBounds.y) || 0))
  const width = Math.max(1, Math.round(Number(videoBounds.width) || 0))
  const height = Math.max(1, Math.round(Number(videoBounds.height) || 0))
  try { videoView.setBounds({ x, y, width, height }) } catch {}
}

function createVideoView () {
  const view = new WebContentsView({
    webPreferences: {
      preload: PRELOAD_PLAYER,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
      spellcheck: false
    }
  })
  view.setBackgroundColor('#000000')
  const wc = view.webContents
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  wc.on('before-input-event', (_event, input) => {
    if (input.type === 'keyDown' && (isDev || process.env.TORPLAYER_DEVTOOLS === '1') && input.key === 'F12') {
      wc.toggleDevTools()
    }
  })
  wc.on('did-finish-load', () => {
    if (videoView !== view) return
    // A freshly loaded page (including auto-next navigation) must know the
    // current window modes.
    wc.send('tp:compact', { active: compactMode })
    wc.send('tp:fullscreen', { active: fullscreenMode, idle: fullscreenMode && fullscreenIdle })
  })
  wc.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
    if (videoView === view && isMainFrame && code !== -3) {
      sendNotice(`Не удалось загрузить плеер: ${description || code}`, 'error')
    }
  })
  wc.on('render-process-gone', () => {
    if (videoView === view) detachPlayer()
  })
  // The engine page must never take over the native window with its own HTML
  // fullscreen: the shell owns fullscreen (F, double click, toolbar).
  wc.on('enter-html-full-screen', () => {
    if (videoView !== view) return
    const alreadyFullscreen = fullscreenMode
    try { wc.executeJavaScript('document.exitFullscreen && document.exitFullscreen().catch(() => {})') } catch {}
    // Wait for Chromium to finish leaving HTML fullscreen before switching the
    // window into the shell's own fullscreen mode.
    if (!alreadyFullscreen) {
      setTimeout(() => {
        if (videoView === view && !fullscreenMode) setFullscreen(true)
      }, 150)
    }
  })
  mainWindow.contentView.addChildView(view)
  videoView = view
  if (modalOpen) {
    try { view.setVisible(false) } catch {}
  }
  applyVideoBounds()
  return view
}

function destroyVideoView () {
  if (!videoView) return
  const view = videoView
  videoView = null
  try {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.contentView.removeChildView(view)
  } catch {}
  try { view.webContents.close() } catch {}
}

function attachPlayer (url, { title } = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (!videoView) createVideoView()
  let targetUrl = url
  if (pendingResumeStart > 0) {
    const start = pendingResumeStart
    pendingResumeStart = 0
    targetUrl += `${targetUrl.includes('?') ? '&' : '?'}start=${encodeURIComponent(String(start))}`
  }
  if (pendingResumeFile !== null) {
    const fileIndex = pendingResumeFile
    pendingResumeFile = null
    targetUrl += `${targetUrl.includes('?') ? '&' : '?'}file=${encodeURIComponent(String(fileIndex))}`
  }
  playerTitle = title || ''
  activeWatchKey = currentWatchKey()
  lastSnapshot = null
  updateWindowTitle()
  try { videoView.webContents.loadURL(targetUrl).catch(() => {}) } catch {}
  sendToShell('tp:player-attached', { title: playerTitle, url: targetUrl })
  rebuildMenuSoon()
}

function detachPlayer () {
  if (compactMode) setCompact(false)
  destroyVideoView()
  playerTitle = ''
  activeWatchKey = ''
  lastSnapshot = null
  updateWindowTitle()
  sendToShell('tp:player-detached', {})
  rebuildMenuSoon()
  maybeShowDeferredUpdatePrompt()
}

function setFullscreen (active) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  active = !!active
  if (active === fullscreenMode) return
  if (active && compactMode) setCompact(false)
  fullscreenMode = active
  fullscreenIdle = false
  if (active) {
    mainWindow.setMenuBarVisibility(false)
    mainWindow.setFullScreen(true)
    // Keep the fullscreen video above other windows on this monitor; Windows
    // otherwise lets an activated window cover an unfocused fullscreen one.
    mainWindow.setAlwaysOnTop(true, 'screen-saver')
    mainWindow.show()
    mainWindow.focus()
  } else {
    mainWindow.setAlwaysOnTop(false)
    mainWindow.setFullScreen(false)
    if (!compactMode) mainWindow.setMenuBarVisibility(true)
  }
  sendToShell('tp:fullscreen', { active: fullscreenMode })
  if (videoView && !videoView.webContents.isDestroyed()) {
    videoView.webContents.send('tp:fullscreen', { active: fullscreenMode, idle: fullscreenMode && fullscreenIdle })
  }
  rebuildMenuSoon()
  if (!active) maybeShowDeferredUpdatePrompt()
}

function setCompact (active) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  active = !!active
  if (active === compactMode) return
  if (active) {
    if (fullscreenMode) setFullscreen(false)
    compactRestore = mainWindow.getNormalBounds()
    compactMode = true
    mainWindow.setMinimumSize(360, 240)
    mainWindow.setAlwaysOnTop(true, 'floating')
    mainWindow.setMenuBarVisibility(false)
    const width = 480
    const height = 300
    let x = compactRestore.x + compactRestore.width - width - 24
    let y = compactRestore.y + compactRestore.height - height - 24
    try {
      const display = screen.getDisplayMatching(compactRestore)
      x = Math.round(display.workArea.x + display.workArea.width - width - 20)
      y = Math.round(display.workArea.y + display.workArea.height - height - 20)
    } catch {}
    mainWindow.setBounds({ x, y, width, height }, true)
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  } else {
    const restore = compactRestore
    compactMode = false
    compactRestore = null
    mainWindow.setAlwaysOnTop(false)
    mainWindow.setMinimumSize(960, 620)
    if (!fullscreenMode) mainWindow.setMenuBarVisibility(true)
    if (restore) mainWindow.setBounds(restore, true)
  }
  sendToShell('tp:compact', { active: compactMode })
  if (videoView && !videoView.webContents.isDestroyed()) {
    videoView.webContents.send('tp:compact', { active: compactMode })
  }
  rebuildMenuSoon()
  if (!active) maybeShowDeferredUpdatePrompt()
}

const windowsFacade = {
  openPlayer: (url, options) => attachPlayer(url, options),
  closePlayerWindow: () => detachPlayer(),
  showMainWindow: () => showMainWindow(),
  updatePlayerTitle: (title) => {
    const clean = cleanTitle(title)
    if (!clean) return
    playerTitle = clean
    updateWindowTitle()
    sendToShell('tp:title', { title: playerTitle })
  },
  switchPlayerFile: (index) => playerCommand('file', String(index))
}

// ---------------------------------------------------------------------------
// Menu (native window menu bar)
// ---------------------------------------------------------------------------

function playerCommand (cmd, value) {
  if (!videoView || videoView.webContents.isDestroyed()) return
  videoView.webContents.send('tp:player-cmd', { cmd, value })
}

function openMagnetDialog () {
  if (fullscreenMode) setFullscreen(false)
  if (compactMode) setCompact(false)
  showMainWindow()
  sendToShell('tp:open-dialog', { name: 'magnet' })
}

function openSettingsDialog () {
  if (fullscreenMode) setFullscreen(false)
  if (compactMode) setCompact(false)
  showMainWindow()
  sendToShell('tp:open-dialog', { name: 'settings' })
}

function togglePlaylistPanel () {
  playlistVisible = !playlistVisible
  sendToShell('tp:playlist-visible', { visible: playlistVisible })
}

// ---------------------------------------------------------------------------
// Self-update
// ---------------------------------------------------------------------------

function sendUpdaterState () {
  if (!updater) return
  sendToShell('tp:updater-state', updater.snapshot())
}

function openUpdateDialog () {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (fullscreenMode) setFullscreen(false)
  if (compactMode) setCompact(false)
  showMainWindow()
  sendToShell('tp:open-dialog', { name: 'update' })
}

function canShowUpdateDialogNow () {
  if (fullscreenMode || compactMode || modalOpen) return false
  if (controller?.playing && lastSnapshot && !lastSnapshot.paused && !lastSnapshot.ended) return false
  return true
}

function maybeShowDeferredUpdatePrompt () {
  if (!updaterPendingPromptVersion) return
  if (!canShowUpdateDialogNow()) return
  const version = updaterPendingPromptVersion
  updaterPendingPromptVersion = ''
  if (version === updaterDismissedVersion) return
  openUpdateDialog()
}

function handleUpdaterState (snapshot) {
  sendUpdaterState()
  const found = snapshot && ['available', 'ready'].includes(snapshot.status)
  if (!found || !snapshot.latestVersion) {
    if (snapshot && snapshot.status === 'up-to-date') updaterPendingPromptVersion = ''
    return
  }
  if (snapshot.latestVersion === updaterNotifiedVersion) return
  updaterNotifiedVersion = snapshot.latestVersion
  if (snapshot.latestVersion === updaterDismissedVersion) return
  if (canShowUpdateDialogNow()) {
    updaterPendingPromptVersion = ''
    openUpdateDialog()
    return
  }
  updaterPendingPromptVersion = snapshot.latestVersion
  sendNotice(`Доступно обновление TorPlayer ${snapshot.latestVersion}. Окно обновления появится на паузе или после остановки воспроизведения.`, 'info')
}

function menuStateSignature () {
  const snap = lastSnapshot || {}
  return JSON.stringify([
    !!(controller && controller.playing),
    controller?.mode || null,
    store?.playlist.length || 0,
    store?.playlist.autoNext,
    store?.playlist.autoSkip,
    compactMode,
    fullscreenMode,
    snap.rate || '1',
    snap.audioOptions || [],
    snap.audioValue,
    snap.audioDisabled,
    snap.subOptions || [],
    snap.subValue,
    snap.subDisabled,
    snap.fileOptions || [],
    snap.fileValue,
    !!snap.leveler
  ])
}

function rebuildMenu (force = false) {
  const signature = menuStateSignature()
  if (!force && signature === menuSignature) return
  menuSignature = signature
  const playing = !!(controller && controller.playing)
  const snap = lastSnapshot || {}
  const audioOptions = Array.isArray(snap.audioOptions) ? snap.audioOptions : []
  const subOptions = Array.isArray(snap.subOptions) ? snap.subOptions : []
  const fileOptions = Array.isArray(snap.fileOptions) ? snap.fileOptions : []
  const playlist = store ? store.playlist : null
  const template = [
    {
      label: 'Медиа',
      submenu: [
        { label: 'Открыть magnet-ссылку…', accelerator: 'CmdOrCtrl+M', click: () => openMagnetDialog() },
        { label: 'Открыть .torrent…', accelerator: 'CmdOrCtrl+O', click: () => { pickTorrentsFromMenu('play') } },
        { label: 'Добавить .torrent в плейлист…', click: () => { pickTorrentsFromMenu('add') } },
        { type: 'separator' },
        { label: 'Выход', accelerator: 'CmdOrCtrl+Q', click: () => { quitApp().catch(() => {}) } }
      ]
    },
    {
      label: 'Воспроизведение',
      submenu: [
        { label: playing ? 'Пауза / Продолжить  (Пробел)' : 'Воспроизвести  (Пробел)', enabled: playing, click: () => playerCommand('play-pause') },
        { label: 'Стоп', enabled: playing, click: () => { stopPlaybackAndFocus().catch(() => {}) } },
        { label: 'Следующий торрент', enabled: playing && controller.mode === 'playlist', click: () => playerCommand('next') },
        { type: 'separator' },
        { label: 'Назад на 10 секунд', enabled: playing, click: () => playerCommand('back10') },
        { label: 'Вперёд на 10 секунд', enabled: playing, click: () => playerCommand('fwd10') },
        { type: 'separator' },
        {
          label: 'Скорость',
          enabled: playing,
          submenu: RATES.map(rate => ({
            label: `${rate}×`,
            type: 'radio',
            checked: String(snap.rate || '1') === rate,
            click: () => playerCommand('rate', rate)
          }))
        },
        {
          label: 'Файл в торренте',
          enabled: playing && fileOptions.length > 1,
          submenu: fileOptions.length
            ? fileOptions.map(opt => ({
                label: opt.text,
                type: 'radio',
                checked: String(snap.fileValue) === String(opt.value),
                click: () => playerCommand('file', opt.value)
              }))
            : [{ label: '—', enabled: false }]
        }
      ]
    },
    {
      label: 'Аудио',
      submenu: [
        {
          label: 'Аудиодорожка',
          enabled: playing && audioOptions.length > 0 && !snap.audioDisabled,
          submenu: audioOptions.length
            ? audioOptions.map(opt => ({
                label: opt.text,
                type: 'radio',
                checked: String(snap.audioValue) === String(opt.value),
                click: () => playerCommand('audio', opt.value)
              }))
            : [{ label: '—', enabled: false }]
        },
        { label: 'Приглушить / Включить звук  (M)', enabled: playing, click: () => playerCommand('mute') },
        { label: 'Выровнять громкость', type: 'checkbox', checked: !!snap.leveler, enabled: playing, click: () => playerCommand('leveler') },
        { type: 'separator' },
        { label: 'Громкость +5%  (↑)', enabled: playing, click: () => playerCommand('volume-step', 0.05) },
        { label: 'Громкость −5%  (↓)', enabled: playing, click: () => playerCommand('volume-step', -0.05) }
      ]
    },
    {
      label: 'Видео',
      submenu: [
        {
          label: 'Субтитры',
          enabled: playing && subOptions.length > 0 && !snap.subDisabled,
          submenu: subOptions.length
            ? subOptions.map(opt => ({
                label: opt.text,
                type: 'radio',
                checked: String(snap.subValue) === String(opt.value),
                click: () => playerCommand('sub', opt.value)
              }))
            : [{ label: '—', enabled: false }]
        },
        { type: 'separator' },
        { label: 'Полный экран  (F)', click: () => setFullscreen(!fullscreenMode) },
        { label: 'Компактный режим  (P)', click: () => setCompact(!compactMode) }
      ]
    },
    {
      label: 'Плейлист',
      submenu: [
        { label: 'Показать / скрыть плейлист', click: () => togglePlaylistPanel() },
        { type: 'separator' },
        {
          label: 'Запустить плейлист',
          enabled: !!playlist && playlist.length > 0,
          click: () => { startPlaylist(0) }
        },
        { label: 'Следующий торрент', enabled: playing && controller.mode === 'playlist', click: () => playerCommand('next') },
        { label: 'Остановить воспроизведение', enabled: playing, click: () => { stopPlaybackAndFocus().catch(() => {}) } },
        { type: 'separator' },
        {
          label: 'Автопереход',
          type: 'checkbox',
          checked: !!playlist?.autoNext,
          click: (item) => { setPlaylistSetting({ autoNext: item.checked }) }
        },
        {
          label: 'Пропускать недоступные',
          type: 'checkbox',
          checked: !!playlist?.autoSkip,
          click: (item) => { setPlaylistSetting({ autoSkip: item.checked }) }
        },
        {
          label: 'Сохранять плейлист',
          type: 'checkbox',
          checked: !!playlist?.persistPlaylist,
          click: (item) => { setPlaylistSetting({ persistPlaylist: item.checked }) }
        },
        { type: 'separator' },
        {
          label: 'Очистить плейлист',
          enabled: (!!playlist && playlist.length > 0) || playing,
          click: () => { clearPlaylist() }
        }
      ]
    },
    {
      label: 'Инструменты',
      submenu: [
        { label: 'Настройки…', accelerator: 'CmdOrCtrl+P', click: () => openSettingsDialog() },
        { label: 'Открыть лог helper', click: () => { openLog() } }
      ]
    },
    {
      label: 'Справка',
      submenu: [
        {
          label: 'О программе TorPlayer',
          click: () => {
            if (fullscreenMode) setFullscreen(false)
            if (compactMode) setCompact(false)
            sendToShell('tp:open-dialog', { name: 'about' })
          }
        }
      ]
    }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

function rebuildMenuSoon () {
  if (menuTimer) return
  menuTimer = setTimeout(() => {
    menuTimer = null
    rebuildMenu()
  }, 80)
}

// ---------------------------------------------------------------------------
// State broadcast
// ---------------------------------------------------------------------------

function broadcastState () {
  if (stateBroadcastTimer) return
  stateBroadcastTimer = setTimeout(() => {
    stateBroadcastTimer = null
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('state:changed')
    rebuildMenuSoon()
  }, 40)
}

// ---------------------------------------------------------------------------
// Sources: magnets, dropped/selected .torrent files, command line
// ---------------------------------------------------------------------------

function readTorrentFile (filePath) {
  let stat
  try {
    stat = fs.statSync(filePath)
  } catch {
    throw new Error(`Файл не найден: ${filePath}`)
  }
  if (!stat.isFile()) throw new Error(`Это не файл .torrent: ${filePath}`)
  if (stat.size > MAX_TORRENT_BYTES) throw new Error('.torrent файл слишком большой (максимум 16 МБ)')
  const raw = fs.readFileSync(filePath)
  const decoded = decodeTorrentBase64(raw.toString('base64'))
  return { kind: 'torrent', torrentBase64: decoded.base64, name: cleanTorrentName(path.basename(filePath)) }
}

function resolveMagnetSource (magnet) {
  const norm = normalizeMagnet(magnet)
  return { kind: 'magnet', magnet: norm.magnet, name: norm.name }
}

function addSourceToPlaylist (source) {
  if (source.kind === 'magnet') return store.playlist.addMagnet(source.magnet)
  return store.playlist.addTorrent(source.torrentBase64, source.name)
}

function addResolvedSources (resolved) {
  const added = []
  const duplicates = []
  const errors = []
  for (const source of resolved) {
    try {
      const result = addSourceToPlaylist(source)
      if (result.duplicate) duplicates.push(result.item)
      else added.push(result.item)
    } catch (err) {
      errors.push(err.message || String(err))
    }
  }
  return { added, duplicates, errors }
}

function errorSummary (errors, prefix = '') {
  if (!errors.length) return ''
  return `${prefix}${errors.slice(0, 3).join('; ')}${errors.length > 3 ? ` (+ ещё ${errors.length - 3})` : ''}`
}

/**
 * Add or play decoded sources. action 'add' only fills the playlist; action
 * 'play' plays a single source right away or starts the playlist with the
 * new sources (several files dropped at once).
 */
async function handlePlaylistSources (resolved, errors, { action = 'add' } = {}) {
  if (action === 'add') {
    const summary = addResolvedSources(resolved)
    const allErrors = [...summary.errors, ...errors]
    return {
      ok: !allErrors.length || summary.added.length > 0 || summary.duplicates.length > 0,
      added: summary.added.length,
      duplicates: summary.duplicates.length,
      errors: allErrors
    }
  }
  if (!resolved.length) {
    const message = errorSummary(errors, 'Не удалось открыть: ') || 'Нет торрентов для запуска'
    return { ok: false, error: message, added: 0, duplicates: 0, errors: [] }
  }
  if (resolved.length === 1) {
    const source = resolved[0]
    const baseKey = sourceKey(source)
    const entry = baseKey ? watchHistory?.findForSource(baseKey) : null
    if (entry) {
      const singleErrors = [...errors]
      promptResume({
        key: entry.key,
        name: source.name,
        entry,
        run: async (startSec) => {
          pendingResumeStart = startSec
          try {
            await controller.playSingle(source)
            return { ok: true, single: true, added: 0, duplicates: 0, errors: singleErrors }
          } catch (err) {
            return { ok: false, error: err.message || String(err), added: 0, duplicates: 0, errors: singleErrors }
          } finally {
            pendingResumeStart = 0
          }
        }
      })
      return { ok: true, prompted: true, added: 0, duplicates: 0, errors: singleErrors }
    }
    try {
      await controller.playSingle(source)
      return { ok: true, single: true, added: 0, duplicates: 0, errors: [...errors] }
    } catch (err) {
      return { ok: false, error: err.message || String(err), added: 0, duplicates: 0, errors: [...errors] }
    }
  }
  const summary = addResolvedSources(resolved)
  const allErrors = [...summary.errors, ...errors]
  const first = summary.added[0] || summary.duplicates[0]
  if (!first) {
    return { ok: false, error: errorSummary(allErrors, 'Не удалось добавить: ') || 'Не удалось добавить торренты', added: 0, duplicates: 0, errors: [] }
  }
  const index = store.playlist.indexOf(first.id)
  const entry = watchHistory?.findForSource(first.key)
  if (entry) {
    promptResume({
      key: entry.key,
      name: first.name,
      entry,
      run: async (startSec) => {
        pendingResumeStart = startSec
        try {
          const result = await controller.startPlaylist(index)
          if (!result.ok) {
            return {
              ok: false,
              error: result.error || 'Не удалось запустить плейлист',
              exhausted: !!result.exhausted,
              added: summary.added.length,
              duplicates: summary.duplicates.length,
              errors: allErrors
            }
          }
          return {
            ok: true,
            started: true,
            added: summary.added.length,
            duplicates: summary.duplicates.length,
            errors: allErrors
          }
        } catch (err) {
          return {
            ok: false,
            error: err.message || String(err),
            added: summary.added.length,
            duplicates: summary.duplicates.length,
            errors: allErrors
          }
        } finally {
          pendingResumeStart = 0
        }
      }
    })
    return {
      ok: true,
      prompted: true,
      added: summary.added.length,
      duplicates: summary.duplicates.length,
      errors: allErrors
    }
  }
  try {
    const result = await controller.startPlaylist(index)
    if (!result.ok) {
      return { ok: false, error: result.error || 'Не удалось запустить плейлист', exhausted: !!result.exhausted, added: summary.added.length, duplicates: summary.duplicates.length, errors: allErrors }
    }
    return { ok: true, started: true, added: summary.added.length, duplicates: summary.duplicates.length, errors: allErrors }
  } catch (err) {
    return { ok: false, error: err.message || String(err), added: summary.added.length, duplicates: summary.duplicates.length, errors: allErrors }
  }
}

function summarizePlaylistResult (result, actionLabel) {
  const parts = []
  if (result.added) parts.push(`добавлено: ${result.added}`)
  if (result.duplicates) parts.push(`уже в плейлисте: ${result.duplicates}`)
  if (result.errors?.length) parts.push(errorSummary(result.errors, 'ошибки: '))
  if (parts.length) sendNotice(`${actionLabel}: ${parts.join(' · ')}`, result.errors?.length ? 'error' : 'info')
}

/** Handles argv/file sources: magnets and .torrent paths from the OS. */
async function launchSources (parsed) {
  const resolved = []
  const errors = []
  for (const source of parsed.sources) {
    try {
      if (source.type === 'magnet') resolved.push(resolveMagnetSource(source.value))
      else resolved.push(readTorrentFile(source.value))
    } catch (err) {
      errors.push(err.message || String(err))
    }
  }
  showMainWindow()
  if (parsed.mode === 'enqueue') {
    const result = await handlePlaylistSources(resolved, errors, { action: 'add' })
    summarizePlaylistResult(result, 'Плейлист')
    if (!playlistVisible) togglePlaylistPanel()
    return
  }
  const result = await handlePlaylistSources(resolved, errors, { action: 'play' })
  if (result.ok) {
    if (result.started) summarizePlaylistResult(result, 'Плейлист')
    return
  }
  const text = [result.error, errorSummary(result.errors || [])].filter(Boolean).join('\n')
  sendNotice(text || 'Не удалось открыть торрент', 'error')
}

async function pickTorrents (action) {
  const mode = action === 'play' ? 'play' : 'add'
  const owner = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
  let picked
  try {
    picked = await dialog.showOpenDialog(owner, {
      title: mode === 'play' ? 'Открыть .torrent' : 'Добавить .torrent в плейлист',
      buttonLabel: mode === 'play' ? 'Открыть' : 'Добавить',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'Torrent-файлы', extensions: ['torrent'] },
        { name: 'Все файлы', extensions: ['*'] }
      ]
    })
  } catch (err) {
    return { ok: false, error: err.message || String(err) }
  }
  if (picked.canceled || !picked.filePaths?.length) return { ok: true, canceled: true }
  const resolved = []
  const errors = []
  for (const filePath of picked.filePaths) {
    try {
      resolved.push(readTorrentFile(filePath))
    } catch (err) {
      errors.push(`${path.basename(filePath)}: ${err.message || String(err)}`)
    }
  }
  return handlePlaylistSources(resolved, errors, { action: mode })
}

/**
 * Resumes the torrent/playlist that was playing when the update was applied.
 * The resume file is one-shot and removed as soon as it is read.
 */
async function restoreAfterUpdate () {
  const snapshot = loadResumeFile(paths.resumeFile())
  if (!snapshot) return false
  try {
    showMainWindow()
    if (snapshot.mode === 'single') {
      const source = snapshot.source.kind === 'magnet'
        ? resolveMagnetSource(snapshot.source.magnet)
        : { kind: 'torrent', torrentBase64: snapshot.source.torrentBase64, name: snapshot.source.name }
      pendingResumeStart = snapshot.positionSec
      pendingResumeFile = snapshot.fileIndex || 0
      await controller.playSingle(source)
      return true
    }
    if (snapshot.mode === 'playlist') {
      for (const item of snapshot.items) {
        if (item.kind === 'magnet') store.playlist.addMagnet(item.magnet)
        else store.playlist.addTorrent(item.torrentBase64, item.name)
      }
      const activeIndex = Math.min(snapshot.activeIndex, store.playlist.length - 1)
      if (activeIndex < 0) return false
      pendingResumeStart = snapshot.positionSec
      pendingResumeFile = snapshot.fileIndex || 0
      const result = await controller.startPlaylist(activeIndex)
      if (!result.ok) throw new Error(result.error || 'Не удалось возобновить воспроизведение')
      return true
    }
    return false
  } catch (err) {
    const message = err?.message || String(err)
    console.warn('[update-resume] failed:', message)
    sendNotice(`Не удалось возобновить воспроизведение после обновления: ${message}`, 'error')
    broadcastState()
    return false
  } finally {
    pendingResumeStart = 0
    pendingResumeFile = null
  }
}

/** Menu-triggered picker: there is no renderer promise to report back to. */
function pickTorrentsFromMenu (action) {
  const mode = action === 'play' ? 'play' : 'add'
  pickTorrents(mode).then((result) => {
    if (!result || result.canceled) return
    if (mode === 'add') {
      if (result.ok) summarizePlaylistResult(result, 'Плейлист')
      else sendNotice(result.error || errorSummary(result.errors, 'Не удалось добавить: '), 'error')
    } else if (result.ok) {
      if (result.started) summarizePlaylistResult(result, 'Плейлист')
      else if (result.errors?.length) sendNotice(errorSummary(result.errors, 'Ошибки: '), 'info')
    } else {
      sendNotice([result.error, errorSummary(result.errors || [])].filter(Boolean).join('\n'), 'error')
    }
  }).catch((err) => sendNotice(err.message || String(err), 'error'))
}

function setPlaylistSetting (patch = {}) {
  if (patch.delaySec !== undefined) store.playlist.setDelaySec(patch.delaySec)
  if (patch.autoNext !== undefined) store.playlist.setAutoNext(!!patch.autoNext)
  if (patch.autoSkip !== undefined) store.playlist.setAutoSkip(!!patch.autoSkip)
  if (patch.persistPlaylist !== undefined) store.playlist.setPersistPlaylist(!!patch.persistPlaylist)
  broadcastState()
}

async function startPlaylist (index = 0) {
  try {
    const result = await controller.startPlaylist(index)
    if (!result.ok) {
      sendNotice(result.error || 'Не удалось запустить элемент плейлиста', 'error')
      broadcastState()
      return { ok: false, error: result.error || 'Не удалось запустить элемент плейлиста', exhausted: !!result.exhausted }
    }
    return { ok: true }
  } catch (err) {
    const message = err.message || String(err)
    sendNotice(message, 'error')
    return { ok: false, error: message }
  }
}

async function clearPlaylist () {
  if (controller.playing) await controller.stopPlayback({ closePlayer: true, showHome: false })
  store.playlist.clear()
  broadcastState()
}

async function stopPlaybackAndFocus () {
  await controller.stopPlayback({ closePlayer: true, showHome: true })
}

async function openLog () {
  const logFile = paths.helperLogFile()
  if (fs.existsSync(logFile)) {
    const error = await shell.openPath(logFile)
    if (!error) return { ok: true }
  }
  await shell.openPath(path.dirname(logFile))
  return { ok: true }
}

// ---------------------------------------------------------------------------
// State for the shell window
// ---------------------------------------------------------------------------

async function buildState () {
  const base = {
    version: app.getVersion(),
    helper: {
      online: false,
      port: null,
      error: helperBootError || '',
      logFile: paths.helperLogFile(),
      dataDir: paths.helperDataDir(),
      owned: false
    },
    active: null,
    stats: null,
    buffer: null,
    settings: null,
    playlist: controller.playlistView(),
    playing: controller.playing,
    mode: controller.mode,
    ui: { compact: compactMode, fullscreen: fullscreenMode, playlistVisible, title: playerTitle },
    updater: updater ? updater.snapshot() : null,
    appInfo: {
      dataDir: paths.desktopDataDir(),
      helperDataDir: paths.helperDataDir(),
      updateLogFile: paths.updateLogFile(),
      ffmpegDir: FFMPEG_DIR,
      packaged: app.isPackaged
    }
  }
  let info = null
  let startError = ''
  // Passive status polling must not resurrect a helper the user stopped on
  // purpose. Playback actions and the "Запустить helper" button call ensure()
  // directly and bring it back.
  if (helper.info || !helperManualStop) {
    try {
      info = await helper.ensure()
    } catch (err) {
      startError = err.message || String(err)
    }
  }
  if (!info) {
    helperBootError = startError
    base.helper.error = startError
    controller.syncWithActive(null)
    base.playlist = controller.playlistView()
    base.playing = controller.playing
    base.mode = controller.mode
    base.ui.title = playerTitle
    return base
  }
  try {
    const [status, settingsResponse] = await Promise.all([
      helper.api('/api/status'),
      helper.api('/api/settings')
    ])
    helperBootError = ''
    helperManualStop = false
    controller.syncWithActive(status.active || null)
    controller.syncActiveName(status.active || null)
    const s = settingsResponse?.settings || status.settings || {}
    base.helper = {
      online: true,
      port: info.port,
      error: '',
      logFile: status.logFile || paths.helperLogFile(),
      dataDir: status.dataDir || paths.helperDataDir(),
      owned: helper.owned
    }
    base.active = status.active || null
    base.stats = status.stats || null
    base.buffer = status.settings || s
    base.settings = {
      bufferMode: s.mode === 'dynamic' ? 'dynamic' : 'fixed',
      bufferLimitBytes: Number(s.fixedBytes) || DEFAULT_BUFFER_BYTES,
      videoEncoder: VIDEO_ENCODERS.includes(s.videoEncoder) ? s.videoEncoder : 'auto',
      uploads: !!s.uploads
    }
    base.playlist = controller.playlistView()
    base.playing = controller.playing
    base.mode = controller.mode
    base.ui.title = playerTitle
    return base
  } catch (err) {
    base.helper.error = err.message || String(err)
    return base
  }
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

function clampBufferSettings (payload = {}) {
  const mode = payload.bufferMode === 'dynamic' ? 'dynamic' : 'fixed'
  const raw = Number(payload.bufferLimitBytes)
  const limit = Number.isFinite(raw)
    ? Math.min(MAX_BUFFER_BYTES, Math.max(MIN_BUFFER_BYTES, raw))
    : DEFAULT_BUFFER_BYTES
  return { bufferMode: mode, bufferLimitBytes: limit }
}

function isPlayerSender (event) {
  return !!(videoView && !videoView.webContents.isDestroyed() && event.sender === videoView.webContents)
}

function registerIpc () {
  ipcMain.handle('app:get-state', () => buildState())

  ipcMain.handle('app:open-magnet', async (_event, payload = {}) => {
    try {
      const source = resolveMagnetSource(payload.magnet)
      const key = sourceKey(source)
      const entry = key ? watchHistory?.findForSource(key) : null
      if (entry) {
        promptResume({
          key: entry.key,
          name: source.name,
          entry,
          run: async (startSec) => {
            pendingResumeStart = startSec
            try {
              await controller.playSingle(source)
              return { ok: true, single: true }
            } catch (err) {
              return { ok: false, error: err.message || String(err) }
            } finally {
              pendingResumeStart = 0
            }
          }
        })
        return { ok: true, prompted: true }
      }
      await controller.playSingle(source)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err.message || String(err) }
    }
  })

  ipcMain.handle('app:add-magnet', async (_event, payload = {}) => {
    try {
      const result = store.playlist.addMagnet(payload.magnet)
      return { ok: true, duplicate: result.duplicate, name: result.item.name, total: store.playlist.length }
    } catch (err) {
      return { ok: false, error: err.message || String(err) }
    }
  })

  ipcMain.handle('app:add-magnets', async (_event, payload = {}) => {
    const resolved = []
    const errors = []
    for (const magnet of Array.isArray(payload.magnets) ? payload.magnets : []) {
      try {
        resolved.push(resolveMagnetSource(String(magnet)))
      } catch (err) {
        errors.push(err.message || String(err))
      }
    }
    return handlePlaylistSources(resolved, errors, { action: 'add' })
  })

  ipcMain.handle('app:add-torrents', async (_event, payload = {}) => {
    const resolved = []
    const errors = []
    for (const torrent of Array.isArray(payload.torrents) ? payload.torrents : []) {
      try {
        const decoded = decodeTorrentBase64(torrent?.base64)
        resolved.push({ kind: 'torrent', torrentBase64: decoded.base64, name: cleanTorrentName(torrent?.name) })
      } catch (err) {
        errors.push(`${cleanTorrentName(torrent?.name)}: ${err.message || String(err)}`)
      }
    }
    return handlePlaylistSources(resolved, errors, { action: 'add' })
  })

  ipcMain.handle('app:pick-torrents', async (_event, payload = {}) => {
    return pickTorrents(payload.action === 'add' ? 'add' : 'play')
  })

  ipcMain.handle('app:play-torrents', async (_event, payload = {}) => {
    const resolved = []
    const errors = []
    for (const torrent of Array.isArray(payload.torrents) ? payload.torrents : []) {
      try {
        const decoded = decodeTorrentBase64(torrent?.base64)
        resolved.push({ kind: 'torrent', torrentBase64: decoded.base64, name: cleanTorrentName(torrent?.name) })
      } catch (err) {
        errors.push(`${cleanTorrentName(torrent?.name)}: ${err.message || String(err)}`)
      }
    }
    return handlePlaylistSources(resolved, errors, { action: 'play' })
  })

  ipcMain.handle('app:play-playlist', async (_event, payload = {}) => {
    const index = payload.index === undefined || payload.index === null ? 0 : Number(payload.index)
    const safeIndex = Number.isInteger(index) && index >= 0 && index < store.playlist.length ? index : 0
    const item = store.playlist.at(safeIndex)
    const entry = item ? watchHistory?.findForSource(item.key) : null
    if (entry) {
      promptResume({
        key: entry.key,
        name: item.name,
        entry,
        run: async (startSec) => {
          pendingResumeStart = startSec
          try {
            return await startPlaylist(safeIndex)
          } finally {
            pendingResumeStart = 0
          }
        }
      })
      return { ok: true, prompted: true }
    }
    return startPlaylist(index)
  })

  ipcMain.handle('app:resume-choice', async (_event, payload = {}) => {
    const pending = pendingResumePrompt
    pendingResumePrompt = null
    if (!pending) return { ok: true, ignored: true }
    const choice = String(payload.choice || 'cancel')
    if (choice === 'cancel') return { ok: true, canceled: true }
    if (choice === 'restart' && watchHistory) watchHistory.clear(pending.key)
    const startSec = choice === 'resume' ? pending.positionSec : 0
    pendingResumeFile = pending.fileIndex
    try {
      return await pending.run(startSec)
    } catch (err) {
      return { ok: false, error: err.message || String(err) }
    } finally {
      pendingResumeFile = null
    }
  })

  ipcMain.handle('app:playlist-remove', (_event, payload = {}) => {
    const id = String(payload.id || '')
    return { ok: controller.removePlaylistItem(id) }
  })

  ipcMain.handle('app:playlist-move', (_event, payload = {}) => {
    const delta = Math.trunc(Number(payload.dir) || 0)
    const moved = store.playlist.move(String(payload.id || ''), delta)
    if (moved) broadcastState()
    return { ok: moved }
  })

  ipcMain.handle('app:playlist-clear', async () => {
    await clearPlaylist()
    return { ok: true }
  })

  ipcMain.handle('app:playlist-settings', (_event, patch = {}) => {
    setPlaylistSetting(patch)
    return {
      ok: true,
      delaySec: store.playlist.delaySec,
      autoNext: store.playlist.autoNext,
      autoSkip: store.playlist.autoSkip,
      persistPlaylist: store.playlist.persistPlaylist
    }
  })

  ipcMain.handle('app:stop', async () => {
    await controller.stopPlayback({ closePlayer: true, showHome: true })
    return { ok: true }
  })

  ipcMain.handle('helper:start', async () => {
    // A click on "Запустить helper" right after "Остановить" should wait for
    // the shutdown to finish instead of failing with "останавливается".
    await helper.waitStopped()
    helperManualStop = false
    try {
      await helper.ensure()
      helperBootError = ''
      broadcastState()
      return { ok: true }
    } catch (err) {
      helperBootError = err.message || String(err)
      broadcastState()
      return { ok: false, error: helperBootError }
    }
  })

  ipcMain.handle('helper:stop', async () => {
    helperManualStop = true
    await controller.stopPlayback({ closePlayer: true, showHome: false })
    await helper.shutdown()
    broadcastState()
    return { ok: true }
  })

  ipcMain.handle('settings:save-buffer', async (_event, payload = {}) => {
    const settings = clampBufferSettings(payload)
    try {
      const data = await helper.api('/api/settings', {
        method: 'POST',
        body: JSON.stringify(settings)
      })
      broadcastState()
      return { ok: true, settings, applied: data?.settings || null }
    } catch (err) {
      return { ok: false, error: err.message || String(err) }
    }
  })

  ipcMain.handle('settings:save-advanced', async (_event, payload = {}) => {
    const videoEncoder = VIDEO_ENCODERS.includes(String(payload.videoEncoder || '').toLowerCase())
      ? String(payload.videoEncoder).toLowerCase()
      : 'auto'
    try {
      const data = await helper.api('/api/settings', {
        method: 'POST',
        body: JSON.stringify({ videoEncoder, uploads: !!payload.uploads })
      })
      broadcastState()
      return { ok: true, settings: data?.settings || null }
    } catch (err) {
      return { ok: false, error: err.message || String(err) }
    }
  })

  ipcMain.handle('clipboard:read-text', () => clipboard.readText())
  ipcMain.handle('app:open-log', () => openLog())
  ipcMain.handle('app:open-data-dir', async () => {
    await shell.openPath(paths.desktopDataDir())
    return { ok: true }
  })
  ipcMain.on('app:quit', () => { quitApp().catch(() => {}) })

  // --- self-update ---
  ipcMain.handle('updater:get-state', () => (updater ? updater.snapshot() : null))
  ipcMain.handle('updater:check', async () => {
    if (!updater) return null
    return updater.check({ manual: true })
  })
  ipcMain.handle('updater:download', async () => {
    if (!updater) return null
    return updater.download()
  })
  ipcMain.handle('updater:apply', async () => {
    if (!updater) return { ok: false, restarted: false, error: 'Обновление недоступно' }
    // Capture what is playing before the exe swap. The restarted app reads
    // this one-shot file and automatically resumes the same torrent/playlist.
    const resume = buildResumeSnapshot({
      controller,
      playlist: store.playlist,
      playerState: lastSnapshot
    })
    const result = await updater.apply()
    if (result.ok) {
      if (resume) {
        const saved = await saveResumeFile(paths.resumeFile(), resume)
        if (!saved) console.warn('[updater] could not save resume state')
      } else {
        clearResumeFile(paths.resumeFile())
      }
      // Let the renderer receive the reply and show "Перезапуск…", give the
      // hidden PowerShell swap helper a moment to start, then quit normally.
      setTimeout(() => { quitApp().catch(() => app.quit()) }, 800)
    }
    return result
  })
  ipcMain.on('updater:dismiss', (_event, payload = {}) => {
    const version = String(payload.version || '')
    if (version) {
      updaterDismissedVersion = version
      if (updaterPendingPromptVersion === version) updaterPendingPromptVersion = ''
    }
  })

  // --- shell (renderer) ---
  ipcMain.on('tp:video-bounds', (_event, payload = {}) => {
    videoBounds = {
      x: Number(payload.x) || 0,
      y: Number(payload.y) || 0,
      width: Number(payload.width) || 0,
      height: Number(payload.height) || 0
    }
    applyVideoBounds()
  })
  ipcMain.on('tp:toggle-fullscreen', () => setFullscreen(!fullscreenMode))
  ipcMain.on('tp:toggle-compact', () => setCompact(!compactMode))
  ipcMain.on('tp:player-command', (_event, payload = {}) => playerCommand(payload.cmd, payload.value))
  ipcMain.on('tp:panel-visibility', (_event, payload = {}) => {
    playlistVisible = !!payload.visible
  })
  ipcMain.on('tp:modal', (_event, payload = {}) => {
    // Dialogs live in the shell DOM, which sits under the native WebContentsView.
    // Hide the video view while a modal is open so the dialog is visible.
    modalOpen = !!payload.open
    if (videoView && !videoView.webContents.isDestroyed()) {
      try { videoView.setVisible(!modalOpen) } catch {}
    }
    if (!modalOpen) maybeShowDeferredUpdatePrompt()
  })
  ipcMain.on('tp:fullscreen-idle', (_event, payload = {}) => {
    fullscreenIdle = fullscreenMode && !!payload.idle
    if (videoView && !videoView.webContents.isDestroyed()) {
      videoView.webContents.send('tp:fullscreen-idle', { idle: fullscreenIdle })
    }
  })

  // --- embedded player ---
  ipcMain.on('tp:player-state', (event, snapshot) => {
    if (!isPlayerSender(event)) return
    lastSnapshot = snapshot || null
    if (lastSnapshot && lastSnapshot.fileValue !== '' && lastSnapshot.fileValue !== undefined && lastSnapshot.fileValue !== null) {
      controller?.setCurrentFileIndex(Number(lastSnapshot.fileValue))
    }
    updateWatchProgress(lastSnapshot)
    sendToShell('tp:player-state', lastSnapshot)
    rebuildMenuSoon()
    if (lastSnapshot && (lastSnapshot.paused || lastSnapshot.ended)) maybeShowDeferredUpdatePrompt()
  })
  ipcMain.on('tp:request', (event, payload = {}) => {
    if (!isPlayerSender(event)) return
    switch (payload.type) {
      case 'fullscreen-toggle':
        setFullscreen(!fullscreenMode)
        break
      case 'compact-toggle':
        setCompact(!compactMode)
        break
      case 'escape':
        if (fullscreenMode) setFullscreen(false)
        else if (compactMode) setCompact(false)
        else sendToShell('tp:escape', {})
        break
      case 'delete-selected':
        sendToShell('tp:delete-selected', {})
        break
      default:
        break
    }
  })
  ipcMain.on('player:prefs-get', (event) => {
    event.returnValue = isPlayerSender(event) ? { ...playerPrefs } : {}
  })
  ipcMain.on('player:prefs-set', (event, prefs = {}) => {
    if (!isPlayerSender(event)) return
    playerPrefs = sanitizePlayerPrefs(prefs)
    savePlayerPrefs()
  })
  ipcMain.on('tp:activity', (event) => {
    if (!isPlayerSender(event)) return
    if (fullscreenMode) sendToShell('tp:activity', {})
  })
  ipcMain.on('tp:files-dropped', async (event, payload = {}) => {
    if (!isPlayerSender(event)) return
    const resolved = []
    const errors = []
    for (const filePath of Array.isArray(payload.paths) ? payload.paths : []) {
      try {
        resolved.push(readTorrentFile(String(filePath)))
      } catch (err) {
        errors.push(`${path.basename(String(filePath))}: ${err.message || err}`)
      }
    }
    for (const torrent of Array.isArray(payload.torrents) ? payload.torrents : []) {
      try {
        const decoded = decodeTorrentBase64(torrent?.base64)
        resolved.push({ kind: 'torrent', torrentBase64: decoded.base64, name: cleanTorrentName(torrent?.name) })
      } catch (err) {
        errors.push(`${cleanTorrentName(torrent?.name)}: ${err.message || err}`)
      }
    }
    for (const magnet of Array.isArray(payload.magnets) ? payload.magnets : []) {
      try {
        resolved.push(resolveMagnetSource(String(magnet)))
      } catch (err) {
        errors.push(err.message || String(err))
      }
    }
    if (!resolved.length && !errors.length) return
    const result = await handlePlaylistSources(resolved, errors, { action: 'add' })
    summarizePlaylistResult(result, 'Плейлист')
    if (!playlistVisible) togglePlaylistPanel()
    broadcastState()
  })

  // --- player playlist IPC (same contract as the standalone player window) ---
  ipcMain.handle('playlist:state', () => {
    const info = controller.preview()
    return {
      mode: info.mode,
      index: info.index,
      total: info.total,
      nextTitle: info.next?.title || '',
      autoNext: info.autoNext,
      delaySec: info.delaySec
    }
  })
  ipcMain.handle('playlist:preview', () => controller.preview())
  ipcMain.handle('playlist:ended', () => {
    // Leave the compact mini player before the countdown overlay: the overlay
    // needs the full window and the next torrent continues in normal size.
    if (compactMode) setCompact(false)
    return controller.handleEnded()
  })
  ipcMain.handle('playlist:advance', () => controller.advance())
  ipcMain.handle('playlist:retry', () => controller.retryCurrent())
  ipcMain.handle('playlist:restart', () => controller.restartPlaylist())
  ipcMain.handle('playlist:stop', async () => {
    await controller.stopPlayback({ closePlayer: true, showHome: true })
    return { ok: true }
  })
}

// ---------------------------------------------------------------------------
// Quit & lifecycle
// ---------------------------------------------------------------------------

async function quitApp () {
  if (quitInProgress) return
  quitInProgress = true
  try {
    updater?.stopAutoCheck()
    updater?.cancelDownload()
  } catch {}
  try {
    if (controller?.playing) await controller.stopPlayback({ closePlayer: true, showHome: false })
  } catch {}
  try { saveWindowBounds() } catch {}
  try { watchHistory?.flush() } catch {}
  try { await helper?.shutdownIfOwned() } catch {}
  clearInterval(statusSyncTimer)
  app.quit()
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main () {
  await app.whenReady()
  app.setAppUserModelId(APP_ID)

  try {
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(['fullscreen', 'clipboard-read', 'clipboard-sanitized-write'].includes(permission))
    })
  } catch {}

  store = new AppStore(paths.stateFile()).load()
  watchHistory = new WatchHistory(paths.watchHistoryFile()).load()
  loadPlayerPrefs()
  store.playlist.setOnChange(() => {
    store.save()
    broadcastState()
  })
  helper = new HelperManager({
    helperDir: HELPER_DIR,
    ffmpegDir: FFMPEG_DIR,
    resourcesDir: RESOURCES_DIR,
    logFile: paths.helperLogFile(),
    log: console
  })
  controller = new PlaybackController({
    helper,
    playlist: store.playlist,
    windows: windowsFacade,
    onChange: () => broadcastState(),
    onSave: () => store.save(),
    log: console
  })

  registerIpc()
  rebuildMenu(true)
  createMainWindow()

  // Self-update: only the packaged portable build can replace its own exe.
  // In development the check still works, applying is disabled.
  updater = new Updater({
    version: app.getVersion(),
    portableExe: app.isPackaged ? (process.env.PORTABLE_EXECUTABLE_FILE || '') : '',
    fetchFn: (url, init) => net.fetch(url, init),
    logFile: paths.updateLogFile(),
    log: (line) => console.log(line),
    onState: handleUpdaterState
  })
  updater.init().then(() => {
    if (app.isPackaged) updater.startAutoCheck()
  }).catch((err) => console.warn('[updater] init failed:', err.message || err))

  // Warm up the helper right away.
  helper.ensure().then(() => broadcastState()).catch((err) => {
    helperBootError = err.message || String(err)
    broadcastState()
  })

  statusSyncTimer = setInterval(async () => {
    if (!controller?.playing || !helper?.info) return
    try {
      const status = await helper.api('/api/status', {}, { ensure: false, retry: false, timeout: 2500 })
      controller.syncWithActive(status.active || null)
      controller.syncActiveName(status.active || null)
    } catch {}
  }, 2500)
  statusSyncTimer.unref?.()

  const initial = parseLaunchArgs(extractAppArgs(process.argv, app.isPackaged))
  if (initial.sources.length) {
    clearResumeFile(paths.resumeFile())
    launchSources(initial).catch((err) => {
      sendNotice(err.message || String(err), 'error')
      showMainWindow()
    })
  } else {
    restoreAfterUpdate().catch((err) => console.warn('[update-resume] failed:', err?.message || err))
  }

  app.on('activate', () => {
    if (!mainWindow) createMainWindow()
    showMainWindow()
  })

  app.on('window-all-closed', () => {
    quitApp().catch(() => app.quit())
  })
}
