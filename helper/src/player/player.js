'use strict'

const $ = (id) => document.getElementById(id)
const sessionId = location.pathname.split('/').filter(Boolean).pop()
const startParam = Number(new URLSearchParams(location.search).get('start'))
let initialStartSec = Number.isFinite(startParam) && startParam > 0 ? startParam : 0
const fileParamRaw = new URLSearchParams(location.search).get('file')
const fileParamNum = Number(fileParamRaw)
let initialFileIndex = fileParamRaw !== null && fileParamRaw !== '' && Number.isInteger(fileParamNum) && fileParamNum >= 0
  ? fileParamNum
  : null

const video = $('video')
const app = $('app')
const overlay = $('overlay')
const overlayText = $('overlayText')
const overlaySub = $('overlaySub')
const spinner = overlay.querySelector('.spinner')
const subtitleOverlay = $('subtitleOverlay')
const subtitleText = $('subtitleText')
const osd = $('osd')
const title = $('title')
const modeBadge = $('modeBadge')
const topstats = $('topstats')

const seekBar = $('seekBar')
const currentTimeEl = $('currentTime')
const durationTimeEl = $('durationTime')
const timelineBuffered = $('timelineBuffered')
const timelinePlayed = $('timelinePlayed')
const playBtn = $('playBtn')
const back10 = $('back10')
const fwd10 = $('fwd10')
const muteBtn = $('muteBtn')
const levelerBtn = $('levelerBtn')
const volumeBar = $('volumeBar')
const audioSelect = $('audioSelect')
const subSelect = $('subSelect')
const fileSelect = $('fileSelect')
const pipBtn = $('pipBtn')
const fullscreenBtn = $('fullscreenBtn')
const infoBtn = $('infoBtn')
const stopBtn = $('stopBtn')
const bufferText = $('bufferText')
const transferText = $('transferText')
const statsPanel = $('statsPanel')
const message = $('message')
const hint = $('hint')

const stPeers = $('stPeers')
const stDown = $('stDown')
const stUp = $('stUp')
const stTotal = $('stTotal')
const stBuffer = $('stBuffer')
const stEvict = $('stEvict')
const stRss = $('stRss')
const stProgress = $('stProgress')
const stRanges = $('stRanges')
const stTrackers = $('stTrackers')
const stDht = $('stDht')
const stTrackerError = $('stTrackerError')
const stMode = $('stMode')
const stEncoder = $('stEncoder')
const stTranscode = $('stTranscode')
const rateSelect = $('rateSelect')
const retryBtn = $('retryBtn')

// TorPlayer has its own Document PiP window (no CC/IP buttons, auto-hides
// after 3s). Disable the browser's native video PiP where the richer API is
// available so Opera/Chrome do not open their own pop-out instead.
if (window.documentPictureInPicture?.requestWindow) {
  video.disablePictureInPicture = true
}

let session = null
let stats = null
let playback = null
let mode = null
let duration = 0
let offset = 0
let preparedKey = ''
let prepareFailed = false
let preparePromise = null
let prepareToken = 0
let prepareRetryAt = 0
let probeAttempts = 0
let probeAttemptKey = ''
let directUrl = ''
let audioTracks = []
let selectedAudio = null
let subtitleCues = []
let subtitleAbort = null
let subtitlesKey = ''
let filesKey = ''
// The user's file choice must survive poll responses that were already in
// flight (and still carry the previous selectedFileIndex) while /file probes.
let selectedFileOverride = null
let scrubbing = false
let pollTimer = null
let stopped = false
let clickTimer = null
let lastCreditsAt = 0
let remux = null
let remuxGeneration = 0
let osdTimer = null
let fullscreenIdleTimer = null
let pipWindow = null
let pipUi = null
let pipHeartbeat = null
const FULLSCREEN_IDLE_MS = 3000
const PIP_IDLE_MS = 3000

// Player preferences survive reloads of the player window (same localhost origin).
const PREFS_KEY = 'torplayer.prefs.v1'
const prefs = { volume: 1, muted: false, rate: 1, subtitleName: '', audioLanguage: '', leveler: false }
let bufferedKey = ''

function loadPrefs () {
  try {
    let raw = null
    const desktopPrefs = window.torplayerPrefs?.get?.()
    if (desktopPrefs && typeof desktopPrefs === 'object' && Object.keys(desktopPrefs).length) {
      raw = desktopPrefs
    } else {
      raw = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}')
      if (raw && typeof raw === 'object' && Object.keys(raw).length) {
        try { window.torplayerPrefs?.set?.({ ...prefs, ...raw }) } catch {}
      }
    }
    raw = raw && typeof raw === 'object' ? raw : {}
    if (Number.isFinite(Number(raw.volume))) prefs.volume = Math.min(3, Math.max(0, Number(raw.volume)))
    prefs.muted = !!raw.muted
    if (Number.isFinite(Number(raw.rate)) && Number(raw.rate) >= 0.25 && Number(raw.rate) <= 4) prefs.rate = Number(raw.rate)
    if (typeof raw.subtitleName === 'string') prefs.subtitleName = raw.subtitleName
    if (typeof raw.audioLanguage === 'string') prefs.audioLanguage = raw.audioLanguage
    prefs.leveler = !!raw.leveler
  } catch {
    // Corrupted or unavailable storage: keep defaults.
  }
  return prefs
}

function savePrefs () {
  try {
    if (window.torplayerPrefs?.set) {
      window.torplayerPrefs.set({ ...prefs })
      return
    }
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
  } catch {}
}

function savePref (key, value) {
  if (prefs[key] === value) return
  prefs[key] = value
  savePrefs()
}

function applyPlaybackRate () {
  const rate = Number(prefs.rate) || 1
  video.defaultPlaybackRate = rate
  video.playbackRate = rate
}

function setRate (value) {
  const rate = Math.min(4, Math.max(0.25, Number(value) || 1))
  prefs.rate = rate
  savePrefs()
  applyPlaybackRate()
  if (rateSelect) {
    const known = [...rateSelect.options].some(option => Number(option.value) === rate)
    rateSelect.value = known ? String(rate) : '1'
  }
  showOsd(`Скорость ${rate}×`)
}

function setRetryVisible (visible) {
  if (retryBtn) retryBtn.hidden = !visible
}

function formatBytes (bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

function formatSpeed (bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B/s'
  return `${formatBytes(bytes)}/s`
}

function formatPct (value) {
  if (!Number.isFinite(value)) return '—'
  return `${(value * 100).toFixed(1)}%`
}

function formatTime (seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const total = Math.floor(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${m}:${String(s).padStart(2, '0')}`
}

function trackerDiagnostics () {
  const trackers = stats?.trackers || session?.trackers || []
  const states = stats?.trackerStates || session?.trackerStates || []
  const errors = states.filter(state => state.status === 'error')
  const ok = states.filter(state => state.status === 'ok')
  const lastError = errors.length
    ? errors[errors.length - 1].error
    : (stats?.warnings?.slice(-1)[0] || session?.warnings?.slice(-1)[0] || '')
  return {
    trackers: trackers.length,
    errors: errors.length,
    ok: ok.length,
    announces: Number(stats?.trackerAnnounceCount || session?.trackerAnnounceCount || 0),
    private: !!session?.private,
    fallbackTrackers: Number(session?.fallbackTrackers || 0),
    dhtNodes: Number.isFinite(Number(stats?.dhtNodes)) ? Number(stats.dhtNodes) : 0,
    dhtWarning: stats?.dhtWarning || session?.dhtWarning || '',
    lastError: String(lastError || '').replace(/\s+/g, ' ').slice(0, 180)
  }
}

function trackerDiagnosticText () {
  const d = trackerDiagnostics()
  const parts = [
    `Трекеров: ${d.trackers}`,
    `DHT: ${d.dhtNodes}`
  ]
  if (d.ok || d.errors) parts.push(`ответили: ${d.ok}, ошибок: ${d.errors}`)
  if (d.announces) parts.push(`объявлений: ${d.announces}`)
  if (d.private) parts.push('приватный торрент')
  if (!d.private && d.fallbackTrackers) parts.push(`fallback: ${d.fallbackTrackers}`)
  if (d.dhtWarning) parts.push('DHT недоступен')
  if (d.lastError) parts.push(d.lastError)
  return parts.join(' · ')
}

function peersLabel (count) {
  const n = Math.abs(Number(count) || 0)
  const mod10 = n % 10
  const mod100 = n % 100
  if (mod10 === 1 && mod100 !== 11) return 'пир'
  if (mod10 >= 2 && mod10 <= 4 && !(mod100 >= 12 && mod100 <= 14)) return 'пира'
  return 'пиров'
}

function setOverlay (text, sub = '', showSpinner = true) {
  overlay.hidden = false
  overlayText.textContent = text
  overlaySub.textContent = sub
  spinner.hidden = !showSpinner
}

function hideOverlay () {
  overlay.hidden = true
}

function setMessage (text) {
  if (!text) {
    message.hidden = true
    message.textContent = ''
    return
  }
  message.hidden = false
  message.textContent = text
}

function showOsd (text) {
  if (!osd || !text) return
  osd.textContent = text
  osd.hidden = false
  clearTimeout(osdTimer)
  osdTimer = setTimeout(() => {
    osd.hidden = true
  }, 900)
  if (pipUi?.osd) {
    pipUi.osd.textContent = text
    pipUi.osd.hidden = false
    clearTimeout(pipUi.osdTimer)
    pipUi.osdTimer = setTimeout(() => {
      if (pipUi?.osd) pipUi.osd.hidden = true
    }, 900)
  }
}

function notifyExtension (type) {
  let attempts = 0
  // One nonce for all retries: the bridge deduplicates repeated deliveries.
  const nonce = `${type}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const send = () => {
    const detail = {
      source: 'torplayer-player',
      type,
      sessionId,
      href: location.href,
      nonce
    }
    try {
      window.postMessage(detail, '*')
    } catch {}
    try {
      document.dispatchEvent(new CustomEvent('torplayer-pip', { detail }))
    } catch {}
    // The content script can be injected a moment after the PiP window
    // appears (and the extension may be waking its service worker), so send
    // a few idempotent retries instead of relying on one delivery channel.
    if (++attempts < 5) setTimeout(send, 250)
  }
  send()
}

let audioContext = null
let audioSource = null
let audioCompressor = null
let audioLevelGain = null
let audioGain = null
let audioGraphFailed = false
let volumeLevel = 1
let levelerEnabled = false
const MAX_VOLUME = 3

function resumeAudioContext () {
  if (!audioContext || audioContext.state !== 'suspended') return
  audioContext.resume().catch(() => {})
}

function applyMediaVolume () {
  if (audioGain) {
    video.volume = 1
    audioGain.gain.value = video.muted ? 0 : volumeLevel
    return
  }
  video.volume = Math.min(1, volumeLevel)
}

function applyAudioRouting () {
  if (!audioSource || !audioGain) return
  try { audioSource.disconnect() } catch {}
  try { audioCompressor?.disconnect() } catch {}
  try { audioLevelGain?.disconnect() } catch {}
  if (levelerEnabled && audioCompressor && audioLevelGain) {
    audioSource.connect(audioCompressor)
    audioCompressor.connect(audioLevelGain)
    audioLevelGain.connect(audioGain)
  } else {
    audioSource.connect(audioGain)
  }
}

function ensureAudioGraph () {
  if (audioGain) return audioGain
  if (audioGraphFailed) return null
  const Ctx = window.AudioContext || window.webkitAudioContext
  if (!Ctx) {
    audioGraphFailed = true
    return null
  }
  try {
    audioContext = audioContext || new Ctx()
    audioSource = audioContext.createMediaElementSource(video)
    audioCompressor = audioContext.createDynamicsCompressor()
    // Loudness leveling: tame sudden loud scenes and bring quiet dialog up.
    audioCompressor.threshold.value = -24
    audioCompressor.knee.value = 24
    audioCompressor.ratio.value = 12
    audioCompressor.attack.value = 0.005
    audioCompressor.release.value = 0.25
    audioLevelGain = audioContext.createGain()
    audioLevelGain.gain.value = 1.6
    audioGain = audioContext.createGain()
    audioGain.connect(audioContext.destination)
    applyAudioRouting()
  } catch {
    audioGraphFailed = true
    audioGain = null
    return null
  }
  resumeAudioContext()
  applyMediaVolume()
  return audioGain
}

function updateLevelerUI () {
  if (!levelerBtn) return
  levelerBtn.classList.toggle('active', levelerEnabled)
  levelerBtn.setAttribute('aria-pressed', levelerEnabled ? 'true' : 'false')
  levelerBtn.title = levelerEnabled
    ? 'Выравнивание громкости: включено (нажмите, чтобы выключить)'
    : 'Выровнять громкость: убрать громкие скачки и выровнять звук'
  levelerBtn.textContent = levelerEnabled ? 'Выровнено' : 'Выровнять'
}

function setLeveler (enabled) {
  const next = !!enabled
  if (next) {
    const previous = levelerEnabled
    levelerEnabled = true
    if (!ensureAudioGraph()) {
      levelerEnabled = previous
      updateLevelerUI()
      return false
    }
  } else {
    levelerEnabled = false
  }
  if (audioGain) {
    applyAudioRouting()
    resumeAudioContext()
  }
  savePref('leveler', levelerEnabled)
  updateLevelerUI()
  return levelerEnabled
}

function toggleLeveler () {
  const on = setLeveler(!levelerEnabled)
  showOsd(on ? 'Выравнивание громкости: вкл' : 'Выравнивание громкости: выкл')
}

function volumeLabel () {
  if (video.muted || volumeLevel === 0) return 'Звук выключен'
  return `Громкость ${Math.round(volumeLevel * 100)}%`
}

function fullscreenActive () {
  // Desktop app: after a playlist transition the window may be fullscreen at
  // the OS level without an HTML fullscreen element (torplayerDesktop bridge).
  return document.fullscreenElement === app || !!window.torplayerDesktop?.isFullscreen?.()
}

function showFullscreenUi () {
  app.classList.remove('ui-hidden')
  if (!fullscreenActive()) return
  clearTimeout(fullscreenIdleTimer)
  fullscreenIdleTimer = setTimeout(() => {
    if (!fullscreenActive()) return
    app.classList.add('ui-hidden')
  }, FULLSCREEN_IDLE_MS)
}

function hideFullscreenUi () {
  clearTimeout(fullscreenIdleTimer)
  fullscreenIdleTimer = null
  app.classList.remove('ui-hidden')
}

async function api (path, options = {}) {
  const response = await fetch(path, {
    cache: 'no-store',
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {})
    }
  })
  const text = await response.text()
  let data = null
  try { data = text ? JSON.parse(text) : null } catch {}
  if (!response.ok) {
    const err = new Error(data?.error || `HTTP ${response.status}`)
    err.status = response.status
    throw err
  }
  return data
}

function modeLabel () {
  if (mode === 'remux') return 'AAC remux'
  if (mode === 'direct') return 'Direct'
  if (mode === 'unsupported') return 'Не поддерживается'
  return ''
}

function encoderLabel (encoder) {
  return {
    h264_nvenc: 'NVENC (GPU)',
    h264_qsv: 'QSV (GPU)',
    h264_amf: 'AMF (GPU)',
    libx264: 'x264 (CPU)',
    copy: 'копирование'
  }[encoder] || encoder || '—'
}

function updateModeBadge () {
  const label = modeLabel()
  modeBadge.hidden = !label
  modeBadge.textContent = label
  modeBadge.classList.toggle('remux', mode === 'remux')
  if (stMode) stMode.textContent = label || '—'
}

function currentAbsolute () {
  const rel = Number.isFinite(video.currentTime) ? video.currentTime : 0
  const value = mode === 'remux' ? offset + rel : rel
  return Math.min(duration || Infinity, Math.max(0, value))
}

function isBuffered (relativeTime) {
  if (!Number.isFinite(relativeTime)) return false
  const buffered = video.buffered
  for (let i = 0; i < buffered.length; i++) {
    if (relativeTime >= buffered.start(i) - 0.15 && relativeTime <= buffered.end(i) - 0.08) return true
  }
  return false
}

function bufferAhead () {
  const buffered = video.buffered
  const rel = video.currentTime || 0
  for (let i = 0; i < buffered.length; i++) {
    if (rel >= buffered.start(i) - 0.2 && rel <= buffered.end(i) + 0.2) {
      return Math.max(0, buffered.end(i) - rel)
    }
    if (buffered.start(i) > rel) return Math.max(0, buffered.end(i) - rel)
  }
  return 0
}

function updateTimeline () {
  const total = duration > 0 ? duration : 0
  seekBar.disabled = total <= 0
  seekBar.max = total > 0 ? String(total) : '1'
  const display = scrubbing ? Number(seekBar.value) || 0 : currentAbsolute()
  if (!scrubbing) seekBar.value = String(Math.min(total || 1, Math.max(0, display)))
  currentTimeEl.textContent = formatTime(display)
  durationTimeEl.textContent = formatTime(total)
  const played = total > 0 ? Math.min(100, (display / total) * 100) : 0
  timelinePlayed.style.width = `${played}%`

  // Rebuilding the buffered bars on every timeupdate (4x/s) causes needless
  // layout work. Compare the rounded ranges first and touch the DOM only on change.
  const segments = []
  if (total > 0) {
    const buffered = video.buffered
    for (let i = 0; i < buffered.length; i++) {
      const base = mode === 'remux' ? offset : 0
      const start = Math.max(0, base + buffered.start(i))
      const end = Math.min(total, base + buffered.end(i))
      if (end <= start) continue
      segments.push([start, end])
    }
  }
  const key = segments.map(([start, end]) => `${start.toFixed(1)}:${end.toFixed(1)}`).join('|')
  if (key !== bufferedKey) {
    bufferedKey = key
    timelineBuffered.innerHTML = ''
    for (const [start, end] of segments) {
      const segment = document.createElement('div')
      segment.className = 'buffer-seg'
      segment.style.left = `${(start / total) * 100}%`
      segment.style.width = `${Math.max(0.2, ((end - start) / total) * 100)}%`
      timelineBuffered.appendChild(segment)
    }
  }
  updatePipUi()
}

function updateVolumeUI () {
  const volume = video.muted ? 0 : volumeLevel
  volumeBar.value = String(volume)
  muteBtn.textContent = volume === 0 ? '🔇' : (volume < 0.5 ? '🔉' : '🔊')
  if (pipUi) {
    pipUi.volume.value = String(volume)
    pipUi.mute.textContent = volume === 0 ? '🔇' : (volume < 0.5 ? '🔉' : '🔊')
  }
  savePref('volume', Math.round(volumeLevel * 100) / 100)
  savePref('muted', !!video.muted)
}

function updatePlayUI () {
  playBtn.textContent = video.paused || video.ended ? '▶' : '❚❚'
  if (pipUi) pipUi.play.textContent = video.paused || video.ended ? '▶' : '❚❚'
}

function setVolume (value) {
  const v = Math.min(MAX_VOLUME, Math.max(0, Number(value) || 0))
  volumeLevel = v
  if (v > 1 && !ensureAudioGraph()) volumeLevel = 1
  if (volumeLevel > 0) video.muted = false
  applyMediaVolume()
  updateVolumeUI()
}

function toggleMute () {
  if (video.muted || volumeLevel === 0) {
    video.muted = false
    if (volumeLevel === 0) volumeLevel = 1
  } else {
    video.muted = true
  }
  applyMediaVolume()
  updateVolumeUI()
}

function togglePlay () {
  if (stopped) return
  resumeAudioContext()
  if (video.ended && mode === 'remux') {
    // The MediaSource is closed and older parts of the MSE buffer were trimmed,
    // so video.play() would seek to 0 and stall without data. Restart ffmpeg.
    startRemux(0, selectedAudio)
    return
  }
  if (video.paused || video.ended) {
    video.play().catch(() => {
      setOverlay('Нажмите Play', 'Браузер не разрешил автозапуск. Управление — кнопками плеера.', false)
    })
  } else {
    video.pause()
  }
}

function seekTo (target) {
  if (!Number.isFinite(target)) return
  const total = duration || video.duration || 0
  const t = Math.min(Math.max(0, target), Math.max(0, total || target))
  if (!total && mode === 'direct') {
    video.currentTime = t
    return
  }

  if (mode === 'remux') {
    const relative = t - offset
    if (relative >= 0 && isBuffered(relative)) {
      video.currentTime = Math.min(relative, Math.max(0, (video.duration || relative) - 0.05))
      video.play().catch(() => {})
      updateTimeline()
      updateSubtitleOverlay()
      return
    }
    startRemux(t, selectedAudio)
    return
  }

  if (mode === 'direct') {
    video.currentTime = t
    video.play().catch(() => {})
  }
  updateTimeline()
  updateSubtitleOverlay()
}

function seekBy (delta) {
  if (!duration) return
  seekTo(currentAbsolute() + delta)
}

function toggleFullscreen () {
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {})
    return
  }
  if (window.torplayerDesktop?.isFullscreen?.()) {
    window.torplayerDesktop.setFullscreen(false)
    return
  }
  if (pipWindow) closeCustomPip()
  app.requestFullscreen().catch(() => setMessage('Полноэкранный режим недоступен'))
}

function togglePip () {
  if (pipWindow) {
    closeCustomPip()
    return
  }
  if (document.pictureInPictureElement) {
    document.exitPictureInPicture().catch(() => {})
    return
  }
  // Desktop app: Electron has no Document PiP window, so the app turns the
  // player window itself into a compact always-on-top mini player.
  if (window.torplayerDesktop?.togglePip) {
    ;(async () => {
      if (document.fullscreenElement) await document.exitFullscreen().catch(() => {})
      if (window.torplayerDesktop?.isFullscreen?.()) window.torplayerDesktop.setFullscreen(false)
      window.torplayerDesktop.togglePip()
    })().catch(() => {})
    return
  }
  if (window.documentPictureInPicture?.requestWindow) {
    openCustomPip().catch((err) => {
      console.warn('[pip] document PiP failed:', err)
      if (pipWindow) closeCustomPip()
      setMessage(`Не удалось открыть PiP: ${err.message}. Пробую системный PiP.`)
      startNativePip()
    })
  } else {
    startNativePip()
  }
}

function startNativePip () {
  video.disablePictureInPicture = false
  video.requestPictureInPicture()
    .then(() => {
      // Not every Chromium build fires enterpictureinpicture for its
      // built-in pop-out. Request the window hide explicitly as well.
      notifyExtension('pip-enter')
    })
    .catch(() => setMessage('PiP недоступен для этого видео'))
}

function updatePipUi () {
  if (!pipUi || !pipWindow) return
  const total = duration || (mode === 'direct' ? video.duration : 0) || 0
  const current = currentAbsolute()
  pipUi.play.textContent = video.paused || video.ended ? '▶' : '❚❚'
  pipUi.time.textContent = formatTime(current)
  pipUi.duration.textContent = formatTime(total)
  pipUi.seek.max = total > 0 ? String(total) : '1'
  if (!pipUi.seeking) pipUi.seek.value = String(Math.min(total || 1, Math.max(0, current)))
  const volume = video.muted ? 0 : volumeLevel
  pipUi.volume.value = String(volume)
  pipUi.mute.textContent = volume === 0 ? '🔇' : (volume < 0.5 ? '🔉' : '🔊')
}

function showPipUi () {
  if (!pipUi || !pipWindow) return
  pipUi.root.classList.remove('ui-hidden')
  if (pipUi.idleTimer !== null) {
    try { pipWindow.clearTimeout(pipUi.idleTimer) } catch {}
  }
  pipUi.idleTimer = pipWindow.setTimeout(() => {
    if (!pipUi || !pipWindow) return
    pipUi.root.classList.add('ui-hidden')
  }, PIP_IDLE_MS)
}

function hidePipUiTimer () {
  if (!pipUi || pipUi.idleTimer === null) return
  try { pipWindow?.clearTimeout(pipUi.idleTimer) } catch {}
  pipUi.idleTimer = null
}

function restoreFromPip () {
  const stage = app.querySelector('.stage')
  if (!stage) return
  if (video.parentNode !== stage) stage.insertBefore(video, stage.firstChild)
  if (subtitleOverlay.parentNode !== stage) stage.insertBefore(subtitleOverlay, osd)
}

async function openCustomPip () {
  if (!session || stopped) return
  if (document.fullscreenElement) await document.exitFullscreen().catch(() => {})
  if (window.torplayerDesktop?.isFullscreen?.()) window.torplayerDesktop.setFullscreen(false)

  const pip = await window.documentPictureInPicture.requestWindow({
    width: 520,
    height: 320,
    disallowReturnToOpener: false
  })
  if (!pip) throw new Error('браузер не вернул PiP-окно')
  pipWindow = pip
  pip.document.title = 'TorPlayer'
  const link = pip.document.createElement('link')
  link.rel = 'stylesheet'
  link.href = '/assets/pip.css'
  ;(pip.document.head || pip.document.documentElement).appendChild(link)

  const root = pip.document.createElement('div')
  root.className = 'pip-root'
  root.innerHTML = `
    <div class="pip-stage">
      <div class="pip-osd" id="pipOsd" hidden></div>
    </div>
    <div class="pip-bar">
      <button type="button" id="pipPlay" class="pip-play" title="Play / Pause (Space)">▶</button>
      <button type="button" id="pipBack" title="−10 секунд (←)">↺10</button>
      <button type="button" id="pipFwd" title="+10 секунд (→)">10↻</button>
      <span class="pip-time" id="pipTime">0:00</span>
      <input class="pip-seek" id="pipSeek" type="range" min="0" max="1" step="0.1" value="0" aria-label="Перемотка">
      <span class="pip-time" id="pipDuration">0:00</span>
      <button type="button" id="pipMute" title="Звук (M), громкость ↑/↓">🔊</button>
      <input class="pip-volume" id="pipVolume" type="range" min="0" max="3" step="0.01" value="1" aria-label="Громкость">
      <button type="button" id="pipClose" class="pip-close" title="Закрыть PiP и вернуть основное окно">✕</button>
    </div>
  `
  pip.document.body.appendChild(root)

  const stage = root.querySelector('.pip-stage')
  stage.insertBefore(video, stage.firstChild)
  stage.insertBefore(subtitleOverlay, root.querySelector('#pipOsd'))

  pipUi = {
    root,
    play: root.querySelector('#pipPlay'),
    back: root.querySelector('#pipBack'),
    fwd: root.querySelector('#pipFwd'),
    seek: root.querySelector('#pipSeek'),
    time: root.querySelector('#pipTime'),
    duration: root.querySelector('#pipDuration'),
    mute: root.querySelector('#pipMute'),
    volume: root.querySelector('#pipVolume'),
    close: root.querySelector('#pipClose'),
    osd: root.querySelector('#pipOsd'),
    osdTimer: null,
    idleTimer: null,
    seeking: false
  }

  pipUi.play.addEventListener('click', togglePlay)
  pipUi.back.addEventListener('click', () => {
    seekBy(-10)
    showOsd('−10 секунд')
  })
  pipUi.fwd.addEventListener('click', () => {
    seekBy(10)
    showOsd('+10 секунд')
  })
  pipUi.mute.addEventListener('click', toggleMute)
  pipUi.volume.addEventListener('input', () => {
    setVolume(pipUi.volume.value)
    showOsd(volumeLabel())
  })
  pipUi.seek.addEventListener('input', () => {
    pipUi.seeking = true
    pipUi.time.textContent = formatTime(Number(pipUi.seek.value) || 0)
  })
  pipUi.seek.addEventListener('change', () => {
    const value = Number(pipUi.seek.value) || 0
    pipUi.seeking = false
    seekTo(value)
    showOsd(`Перемотка: ${formatTime(value)}`)
  })
  pipUi.close.addEventListener('click', closeCustomPip)
  pip.document.addEventListener('keydown', handleKeyDown)
  pip.document.addEventListener('keydown', showPipUi)
  for (const eventName of ['mousemove', 'mousedown', 'touchstart', 'pointerdown']) {
    pip.document.addEventListener(eventName, showPipUi, { passive: true })
  }

  pip.addEventListener('pagehide', () => {
    if (pipWindow !== pip) return
    hidePipUiTimer()
    pipWindow = null
    if (pipHeartbeat !== null) {
      try { pip.clearInterval(pipHeartbeat) } catch {}
      pipHeartbeat = null
    }
    pipUi = null
    restoreFromPip()
    notifyExtension('pip-leave')
  }, { once: true })

  updatePipUi()
  updateSubtitleOverlay()
  showPipUi()
  notifyExtension('pip-enter')
  // The main window is minimized by the extension while PiP is open.
  // Timers there can be throttled, so keep remux credits alive from the
  // visible PiP document.
  pipHeartbeat = pip.setInterval(() => {
    requestCreditsIfNeeded()
    maybeApplyPendingSeek()
    updatePipUi()
  }, 1000)
  try { await video.play() } catch {}
}

function closeCustomPip () {
  if (!pipWindow) return
  const pip = pipWindow
  try { pip.close() } catch {
    hidePipUiTimer()
    pipWindow = null
    if (pipHeartbeat !== null) {
      try { pip.clearInterval(pipHeartbeat) } catch {}
      pipHeartbeat = null
    }
    pipUi = null
    restoreFromPip()
    notifyExtension('pip-leave')
  }
}

function newRemuxState () {
  return {
    ws: null,
    mediaSource: null,
    sourceBuffer: null,
    objectUrl: null,
    queue: [],
    appending: false,
    trimming: false,
    ready: false,
    info: null,
    offset: 0,
    target: 0,
    audioIndex: null,
    pendingSeek: null,
    ended: false,
    endOfStreamDone: false,
    generation: ++remuxGeneration
  }
}

function stopRemux () {
  const state = remux
  if (!state) return
  remux = null
  state.generation = ++remuxGeneration
  try {
    if (state.ws) {
      state.ws.onmessage = null
      state.ws.onerror = null
      state.ws.onclose = null
      state.ws.onopen = null
      state.ws.close()
    }
  } catch {}
  state.queue = []
  state.ready = false
  state.appending = false
  if (state.sourceBuffer && state.mediaSource?.readyState === 'open') {
    try { state.mediaSource.endOfStream() } catch {}
  }
  state.sourceBuffer = null
  state.mediaSource = null
  if (state.objectUrl) {
    URL.revokeObjectURL(state.objectUrl)
    state.objectUrl = null
  }
  if (video.src.startsWith('blob:')) {
    video.removeAttribute('src')
    video.load()
  }
}

function stopAllPlayback () {
  stopDirect()
  stopRemux()
  mode = null
  offset = 0
  updateModeBadge()
}

function stopDirect () {
  if (mode !== 'direct' && !directUrl) return
  directUrl = ''
  try { video.pause() } catch {}
  if (video.src && !video.src.startsWith('blob:')) {
    video.removeAttribute('src')
    video.load()
  }
  updatePlayUI()
}

function localMediaUrl (url) {
  try {
    const parsed = new URL(url, location.href)
    if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') {
      return `${parsed.pathname}${parsed.search}`
    }
  } catch {}
  return url
}

function setDirectSource (url) {
  mode = 'direct'
  offset = 0
  directUrl = url
  updateModeBadge()
  video.src = url
  video.load()
  video.play().catch(() => {
    setOverlay('Нажмите Play', 'Браузер не разрешил автозапуск. Управление — кнопками плеера.', false)
  })
  setOverlay('Буферизация…', 'Запрашиваю первые куски у пиров.')
  updateTimeline()
}

function sendCredits (n) {
  const state = remux
  if (!state || state.ws?.readyState !== WebSocket.OPEN) return
  try {
    state.ws.send(JSON.stringify({ type: 'credits', n }))
    lastCreditsAt = Date.now()
  } catch {}
}

function requestCreditsIfNeeded () {
  if (!remux || !remux.ready || mode !== 'remux') return
  if (Date.now() - lastCreditsAt < 500) return
  if (video.paused && remux.pendingSeek === null) return
  if (bufferAhead() < 14) sendCredits(3)
}

function pumpAppend () {
  const state = remux
  if (!state || !state.ready || !state.sourceBuffer) return
  if (state.appending || state.trimming || state.sourceBuffer.updating || state.queue.length === 0) return
  const item = state.queue.shift()
  state.appending = true
  try {
    state.sourceBuffer.appendBuffer(item.data)
  } catch (err) {
    state.appending = false
    if (err?.name === 'QuotaExceededError') {
      // Free old media and retry the same segment: dropping it would leave a
      // hole in the MSE timeline. If nothing can be freed, report and move on.
      state.queue.unshift(item)
      if (trimBuffer(true)) return
      state.queue.shift()
    }
    setMessage(`Не удалось добавить remux-сегмент: ${err.message}`)
    requestCreditsIfNeeded()
  }
}

function maybeApplyPendingSeek () {
  const state = remux
  if (!state || !state.ready || state.pendingSeek === null) return
  const target = state.pendingSeek
  const relative = target - state.offset
  if (!isBuffered(relative) && relative > 0.2) {
    if (bufferAhead() > 0) updateTimeline()
    return
  }
  const max = Math.max(0, (video.duration || (duration - state.offset) || relative) - 0.05)
  try { video.currentTime = Math.min(Math.max(0, relative), max) } catch {}
  state.pendingSeek = null
  updateTimeline()
  updateSubtitleOverlay()
  video.play().catch(() => {
    setOverlay('Нажмите Play', 'Буфер готов. Нажмите Play, чтобы начать.', false)
  })
}

function trimBuffer (force = false) {
  const state = remux
  if (!state || !state.ready || !state.sourceBuffer) return false
  if (state.appending || state.trimming || state.sourceBuffer.updating) return false
  const buffered = video.buffered
  if (!buffered.length) return false
  const start = buffered.start(0)
  const current = video.currentTime
  let removeEnd
  if (force) {
    // MSE quota is exhausted: keep only a short tail before the playhead.
    removeEnd = current - 5
  } else {
    if (current < 35) return false
    if (start >= current - 30) return false
    removeEnd = current - 25
  }
  if (removeEnd <= start || removeEnd <= 0) return false
  state.trimming = true
  try {
    state.sourceBuffer.remove(0, removeEnd)
    return true
  } catch {
    state.trimming = false
    return false
  }
}

function finishRemuxStream (state) {
  if (!state || remux !== state || !state.ended || state.endOfStreamDone) return
  if (!state.ready || !state.sourceBuffer || !state.mediaSource) return
  if (state.mediaSource.readyState !== 'open') return
  if (state.appending || state.sourceBuffer.updating || state.queue.length > 0) return
  try {
    state.mediaSource.endOfStream()
    state.endOfStreamDone = true
  } catch {
    // Some Chromium builds throw when the last append has not been fully
    // committed yet; the next updateend will retry.
  }
}

function onSourceBufferUpdateEnd (state) {
  if (!state || remux !== state) return
  state.appending = false
  if (state.trimming) state.trimming = false
  updateTimeline()
  maybeApplyPendingSeek()
  requestCreditsIfNeeded()
  trimBuffer()
  finishRemuxStream(state)
  pumpAppend()
}

function createSourceBuffer (state, mime) {
  if (remux !== state || !state.mediaSource) return
  if (state.mediaSource.readyState !== 'open') return
  try {
    const sourceBuffer = state.mediaSource.addSourceBuffer(mime)
    sourceBuffer.addEventListener('updateend', () => onSourceBufferUpdateEnd(state))
    sourceBuffer.addEventListener('error', () => {
      if (remux !== state) return
      setMessage('MSE не смог обработать remux-поток (кодек или сегмент).')
    })
    state.sourceBuffer = sourceBuffer
    state.ready = true
    try {
      const total = Math.max(0.1, (duration || 0) - state.offset)
      state.mediaSource.duration = total
    } catch {}
    sendCredits(6)
    pumpAppend()
    maybeApplyPendingSeek()
    updateTimeline()
  } catch (err) {
    setMessage(`MSE не поддерживает ${mime}: ${err.message}`)
    mode = 'unsupported'
    updateModeBadge()
    renderAudioTracks()
    stopRemux()
  }
}

function handleRemuxInit (state, info) {
  if (remux !== state) return
  state.info = info
  state.offset = Number(info.start) || 0
  offset = state.offset
  if (Number(info.duration) > 0) duration = Number(info.duration)
  if (Array.isArray(info.audioTracks) && info.audioTracks.length) {
    audioTracks = info.audioTracks
    selectedAudio = info.audioIndex
    renderAudioTracks()
  }
  updateModeBadge()
  updateTimeline()

  const mime = String(info.mime || '')
  if (!mime) {
    setMessage('ffmpeg не вернул MIME remux-потока')
    mode = 'unsupported'
    updateModeBadge()
    renderAudioTracks()
    stopRemux()
    return
  }
  if (typeof MediaSource === 'undefined' || !MediaSource.isTypeSupported(mime)) {
    setOverlay('Кодек не поддерживается', `Chrome MSE не поддерживает ${mime}`, false)
    setMessage(`MSE не поддерживает ${mime}`)
    mode = 'unsupported'
    updateModeBadge()
    renderAudioTracks()
    stopRemux()
    return
  }

  setOverlay('Буферизация…', 'Получаю первые remux-сегменты.')
  const ms = new MediaSource()
  state.mediaSource = ms
  state.objectUrl = URL.createObjectURL(ms)
  video.src = state.objectUrl
  video.load()

  ms.addEventListener('sourceopen', () => {
    if (remux !== state) return
    createSourceBuffer(state, mime)
  }, { once: true })
}

function handleRemuxBinary (state, arrayBuffer) {
  if (remux !== state) return
  const bytes = new Uint8Array(arrayBuffer)
  if (bytes.length < 2) return
  const tag = bytes[0]
  const payload = bytes.slice(1)
  if (tag !== 1 && tag !== 2) return
  state.queue.push({ tag, data: payload })
  pumpAppend()
}

function startRemux (target, audioIndex) {
  if (!session) return
  stopRemux()
  const state = newRemuxState()
  state.target = target
  state.audioIndex = audioIndex
  state.pendingSeek = target
  remux = state
  mode = 'remux'
  offset = 0
  updateModeBadge()
  renderAudioTracks()
  const needsVideoTranscode = target > 0.35 || !playback?.copyVideo
  setOverlay(
    'Готовлю remux…',
    needsVideoTranscode
      ? 'ffmpeg перекодирует видео (точная перемотка). Запуск может занять несколько секунд.'
      : 'ffmpeg перекодирует звук в AAC. Первый запуск может занять несколько секунд.'
  )
  setMessage('')
  setRetryVisible(false)
  directUrl = ''
  try { video.pause() } catch {}
  if (video.src) {
    video.removeAttribute('src')
    video.load()
  }

  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  const url = `${proto}://${location.host}/ws/transcode/${session.id}/${session.selectedFileIndex}` +
    `?k=${encodeURIComponent(session.mediaToken)}&start=${encodeURIComponent(target)}` +
    `&audio=${encodeURIComponent(audioIndex ?? '')}`
  const ws = new WebSocket(url)
  ws.binaryType = 'arraybuffer'
  state.ws = ws
  lastCreditsAt = 0

  ws.onopen = () => {
    if (remux !== state) return
    setOverlay('Готовлю remux…', 'Ожидаю ffmpeg и ключевой кадр…')
  }
  ws.onmessage = (event) => {
    if (remux !== state) return
    if (typeof event.data === 'string') {
      let msg
      try { msg = JSON.parse(event.data) } catch { return }
      if (msg.type === 'status') {
        overlaySub.textContent = msg.message || ''
      } else if (msg.type === 'init') {
        handleRemuxInit(state, msg)
      } else if (msg.type === 'error') {
        setMessage(msg.message || 'Ошибка remux')
        setOverlay('Remux недоступен', msg.message || 'ffmpeg вернул ошибку', false)
        mode = 'unsupported'
        updateModeBadge()
        renderAudioTracks()
        stopRemux()
      } else if (msg.type === 'end') {
        state.ended = true
        finishRemuxStream(state)
      }
    } else if (event.data instanceof ArrayBuffer) {
      handleRemuxBinary(state, event.data)
    }
  }
  ws.onerror = () => {
    if (remux !== state) return
    setMessage('Ошибка WebSocket remux-потока')
  }
  ws.onclose = () => {
    if (remux !== state) return
    if (!state.info) {
      mode = 'unsupported'
      updateModeBadge()
      renderAudioTracks()
      setOverlay('Remux недоступен', 'WebSocket закрылся до начала потока.', false)
      setMessage('Remux-поток закрылся до получения init-сегмента')
      stopRemux()
    }
    // If init already happened, the MSE buffer can finish on its own.
  }
}

function parseVttTime (value) {
  const clean = String(value).trim().split(/\s+/)[0]
  const parts = clean.split(':').map(Number)
  if (parts.some(part => !Number.isFinite(part))) return null
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  return null
}

function plainSubtitleText (text) {
  return String(text)
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .trim()
}

function parseVtt (text) {
  const lines = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  const cues = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i].trim()
    if (!line.includes('-->')) {
      i++
      continue
    }
    const parts = line.split('-->')
    if (parts.length < 2) {
      i++
      continue
    }
    const start = parseVttTime(parts[0])
    const end = parseVttTime(parts[1])
    if (start === null || end === null || end <= start) {
      i++
      continue
    }
    i++
    const body = []
    while (i < lines.length && lines[i].trim() !== '') {
      body.push(lines[i])
      i++
    }
    const cueText = plainSubtitleText(body.join('\n'))
    if (cueText) cues.push({ start, end, text: cueText })
    i++
  }
  return cues
}

function updateSubtitleOverlay () {
  if (!subtitleText) return
  if (!subtitleCues.length || !subSelect.value) {
    subtitleText.textContent = ''
    return
  }
  const t = currentAbsolute()
  const active = []
  for (const cue of subtitleCues) {
    if (t >= cue.start && t < cue.end) active.push(cue.text)
  }
  subtitleText.textContent = active.join('\n').trim()
}

async function loadSubtitle (index) {
  subtitleAbort?.abort()
  subtitleAbort = null
  subtitleCues = []
  updateSubtitleOverlay()
  if (!index) return
  const controller = new AbortController()
  subtitleAbort = controller
  try {
    const response = await fetch(`/subs/${session.id}/${index}.vtt?k=${session.mediaToken}`, {
      signal: controller.signal,
      cache: 'no-store'
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const text = await response.text()
    if (subtitleAbort !== controller) return
    subtitleCues = parseVtt(text)
    updateSubtitleOverlay()
  } catch (err) {
    if (err.name === 'AbortError') return
    setMessage(`Не удалось загрузить субтитры: ${err.message}`)
  }
}

async function loadSubtitleList () {
  if (!session || session.state !== 'ready') return
  const key = `${session.id}:${session.mediaToken}`
  if (key === subtitlesKey) return
  subtitlesKey = key
  subSelect.disabled = true
  const previous = subSelect.value
  subSelect.innerHTML = '<option value="">Нет</option>'
  try {
    const data = await api(`/api/sessions/${session.id}/subtitles`)
    for (const subtitle of data.subtitles || []) {
      const option = document.createElement('option')
      option.value = String(subtitle.index)
      option.textContent = subtitle.name
      subSelect.appendChild(option)
    }
    subSelect.disabled = !(data.subtitles || []).length
    if (previous && [...subSelect.options].some(option => option.value === previous)) {
      subSelect.value = previous
    } else if (!previous && prefs.subtitleName) {
      // Restore the subtitle track chosen during an earlier playback.
      const match = [...subSelect.options].find(option => option.value && option.textContent === prefs.subtitleName)
      if (match) {
        subSelect.value = match.value
        loadSubtitle(match.value)
      }
    }
  } catch (err) {
    subSelect.disabled = true
    setMessage(`Не удалось получить субтитры: ${err.message}`)
  }
}

function audioLabel (track, index) {
  const language = track.language ? String(track.language).toUpperCase() : (track.title || `Дорожка ${index + 1}`)
  const codec = String(track.codec || 'audio').toUpperCase()
  const channels = track.channels ? ` ${track.channels}ch` : ''
  return `${language} · ${codec}${channels}`
}

function renderAudioTracks () {
  audioSelect.innerHTML = ''
  if (!audioTracks.length) {
    const option = document.createElement('option')
    option.value = ''
    option.textContent = 'Нет аудио'
    audioSelect.appendChild(option)
    audioSelect.disabled = true
    return
  }
  for (let i = 0; i < audioTracks.length; i++) {
    const track = audioTracks[i]
    const option = document.createElement('option')
    option.value = String(track.index)
    option.textContent = audioLabel(track, i)
    audioSelect.appendChild(option)
  }
  audioSelect.value = selectedAudio !== null && selectedAudio !== undefined
    ? String(selectedAudio)
    : String(audioTracks[0].index)
  audioSelect.disabled = !(mode === 'remux' && audioTracks.length > 1)
  audioSelect.title = audioSelect.disabled
    ? (mode === 'remux' ? 'В файле одна аудиодорожка' : 'Переключение аудио доступно в remux-режиме')
    : 'Выбор аудиодорожки (remux)'
}

function renderFiles () {
  if (!session) return
  const files = Array.isArray(session.files) ? session.files : []
  const videos = files.filter(file => file.isVideo)
  const audios = files.filter(file => file.isAudio)
  const pool = videos.length ? videos : audios
  const key = pool.map(file => `${file.index}:${file.name}:${file.length}`).join('|')
  if (key !== filesKey) {
    filesKey = key
    fileSelect.innerHTML = pool.length ? '' : '<option value="">Нет видео или аудио</option>'
    for (const file of pool) {
      const option = document.createElement('option')
      option.value = String(file.index)
      option.textContent = `${file.name} · ${formatBytes(file.length)}`
      fileSelect.appendChild(option)
    }
  }
  fileSelect.disabled = session.state !== 'ready' || pool.length === 0
  const selectedIndex = selectedFileOverride && selectedFileOverride.sessionId === session.id
    ? selectedFileOverride.index
    : session.selectedFileIndex
  if (selectedIndex !== null && selectedIndex !== undefined) {
    const value = String(selectedIndex)
    if ([...fileSelect.options].some(option => option.value === value)) fileSelect.value = value
  }
}

function renderStats () {
  if (!stats) return
  const buffer = stats.buffer || {}
  const limit = stats.bufferLimit || 1
  const dynamic = stats.bufferMode === 'dynamic'
  bufferText.textContent = `${formatBytes(buffer.bytes || 0)} / ${formatBytes(limit)}` +
    (dynamic ? ' · динамический' : '')
  transferText.textContent = [
    `${stats.peers || 0} ${peersLabel(stats.peers)}`,
    `↓ ${formatSpeed(stats.downloadSpeed || 0)}`,
    `↑ ${formatSpeed(stats.uploadSpeed || 0)}`
  ].join(' · ')
  topstats.textContent = `${stats.peers || 0} ${peersLabel(stats.peers)} · ↓ ${formatSpeed(stats.downloadSpeed || 0)}`

  stPeers.textContent = String(stats.peers || 0)
  stDown.textContent = formatSpeed(stats.downloadSpeed || 0)
  stUp.textContent = formatSpeed(stats.uploadSpeed || 0)
  stTotal.textContent = formatBytes(stats.totalDownloaded || 0)
  stBuffer.textContent = `${formatBytes(buffer.bytes || 0)} / ${formatBytes(limit)}` +
    (dynamic ? ' · динамический' : '')
  stEvict.textContent = `${buffer.evictions || 0} / повторно ${buffer.refetches || 0}`
  stRss.textContent = `${formatBytes(stats.memory?.rss || 0)} (свободно ${formatBytes(stats.memory?.free || 0)})`
  stProgress.textContent = stats.fileProgress === null || stats.fileProgress === undefined
    ? '—'
    : formatPct(stats.fileProgress)
  stRanges.textContent = (stats.bufferedRanges || []).length
    ? stats.bufferedRanges.map(([start, end]) => `${formatBytes(start)}–${formatBytes(end)}`).join(', ')
    : '—'
  const trackers = stats.trackers || []
  const trackerStates = stats.trackerStates || []
  const trackerErrors = trackerStates.filter(state => state.status === 'error')
  const trackerOk = trackerStates.filter(state => state.status === 'ok')
  stTrackers.textContent = `${trackers.length} · ответили ${trackerOk.length}` +
    (trackerErrors.length ? ` · ошибок ${trackerErrors.length}` : '')
  stTrackers.title = `Объявлений: ${stats.trackerAnnounceCount || 0}`
  stDht.textContent = Number.isFinite(Number(stats.dhtNodes)) ? String(stats.dhtNodes) : '—'
  const lastTrackerError = trackerErrors.length
    ? trackerErrors[trackerErrors.length - 1].error
    : (session?.warnings?.slice(-1)[0] || stats.dhtWarning || '')
  stTrackerError.textContent = lastTrackerError || '—'
  stTrackerError.title = lastTrackerError || ''
  stMode.textContent = mode === 'remux'
    ? `AAC remux${playback?.reason ? ` · ${playback.reason}` : ''}`
    : (mode === 'direct' ? 'Direct' : (mode === 'unsupported' ? 'Не поддерживается' : '—'))
  if (stEncoder) stEncoder.textContent = encoderLabel(stats.videoEncoder || stats.transcode?.encoder)
  stTranscode.textContent = stats.transcode
    ? `${stats.transcode.segments || 0} сегм. · ${formatBytes(stats.transcode.bytes || 0)}` +
      (stats.transcode.fallbackUsed ? ' · CPU-фолбэк' : '')
    : (mode === 'remux' ? 'ожидание' : '—')

  if (hint && limit) {
    hint.textContent = `RAM-буфер ${formatBytes(limit)}${dynamic ? ' (динамический)' : ''}: ` +
      'старые куски вытесняются. ←/→ — перемотка, ↑/↓ — громкость. ' +
      'Перемотка вне буфера запускает докачку или перезапуск remux.'
  }
}

function renderSession () {
  if (!session) return
  if (initialFileIndex !== null && Array.isArray(session.files) && session.files.length) {
    if (session.files.some(file => file.index === initialFileIndex)) {
      selectedFileOverride = { sessionId: session.id, index: initialFileIndex }
      session.selectedFileIndex = initialFileIndex
    }
    initialFileIndex = null
  }
  title.textContent = `${session.name || 'Торрент'}${session.infoHash ? ` · ${session.infoHash.slice(0, 8)}` : ''}`
  document.title = `${session.name || 'TorPlayer'} — TorPlayer`
  renderFiles()
  renderStats()
  updateModeBadge()
  updateTimeline()

  if (session.state === 'adding' || session.state === 'metadata') {
    const peers = stats?.peers || 0
    const elapsed = session.createdAt ? Date.now() - session.createdAt : 0
    const diagnostics = trackerDiagnosticText()
    if (peers === 0 && elapsed >= 15000) {
      setOverlay(
        'Пиров нет',
        `${diagnostics}. Проверьте системный VPN, firewall, другой трекер или другую раздачу.`,
        false
      )
    } else {
      setOverlay(
        'Получение метаданных…',
        `Пиры: ${peers}. ${diagnostics}`,
        true
      )
    }
    return
  }

  if (session.state === 'error') {
    setOverlay('Ошибка', session.error || 'Не удалось запустить торрент', false)
    setMessage(session.error || 'Неизвестная ошибка')
    return
  }

  if (session.state === 'ready') {
    if (session.selectedFileIndex === null) {
      setOverlay(
        'Нет видеофайлов',
        'В этой раздаче нет поддерживаемых видео или аудиофайлов. Выберите другой торрент.',
        false
      )
      return
    }
    const key = `${session.id}:${session.selectedFileIndex}`
    // Do not wait for stats.peers here. With deselect:true WebTorrent may
    // keep numPeers at 0 until a file range is requested; waiting for peers
    // before prepareFile would deadlock on a perfectly healthy torrent.
    if (preparedKey !== key && !preparePromise && Date.now() >= prepareRetryAt) {
      prepareFile(session.selectedFileIndex)
    }
    loadSubtitleList()
  }
}

async function prepareFile (index) {
  if (!session) return
  const key = `${session.id}:${index}`
  if (preparePromise && preparedKey === key) return
  if (probeAttemptKey !== key) {
    probeAttemptKey = key
    probeAttempts = 0
    prepareRetryAt = 0
  }
  preparePromise = true
  preparedKey = key
  const token = ++prepareToken
  // Compare with the previous selection rather than preparedKey: the file
  // <select> handler clears preparedKey before calling us, which used to hide
  // a manual file switch and kept the subtitles of the previous file on screen.
  const previousIndex = session.selectedFileIndex
  const changedFile = previousIndex !== null && previousIndex !== undefined && previousIndex !== index
  prepareFailed = false
  setRetryVisible(false)
  session.selectedFileIndex = index
  playback = null
  audioTracks = []
  selectedAudio = null
  renderAudioTracks()
  stopAllPlayback()
  duration = 0
  updateTimeline()
  setOverlay('Анализирую кодеки…', 'ffprobe читает заголовки файла. Первый раз может занять несколько секунд.')
  setMessage('')
  if (changedFile) {
    subSelect.value = ''
    subtitleCues = []
    updateSubtitleOverlay()
  }

  try {
    const data = await api(`/api/sessions/${session.id}/file`, {
      method: 'POST',
      body: JSON.stringify({ index })
    })
    if (token !== prepareToken) return
    session.selectedFileIndex = data.file.index
    session.playback = data.playback
    playback = data.playback
    duration = Number(playback.duration) || 0
    audioTracks = playback.audioTracks || []
    selectedAudio = playback.defaultAudio !== null && playback.defaultAudio !== undefined
      ? Number(playback.defaultAudio)
      : (audioTracks[0]?.index ?? null)
    if (playback.mode === 'remux' && audioTracks.length > 1 && prefs.audioLanguage) {
      const preferred = audioTracks.find(track => String(track.language || '').toLowerCase() === prefs.audioLanguage)
      if (preferred) selectedAudio = Number(preferred.index)
    }
    renderAudioTracks()
    updateModeBadge()
    updateTimeline()

    if (playback.probeFailed) {
      probeAttempts++
      preparedKey = ''
      if (probeAttempts >= 4) {
        preparedKey = key
        prepareRetryAt = 0
        setOverlay(
          'Не удалось прочитать файл',
          `${playback.reason}. Проверьте пиров/трекеры или выберите другой файл.`,
          false
        )
        setMessage(`${playback.reason}. Повторный анализ остановлен.`)
        prepareFailed = true
        setRetryVisible(true)
      } else {
        prepareRetryAt = Date.now() + 15000
        setOverlay(
          'Пиров нет',
          `${trackerDiagnosticText()}. ${playback.reason}. Повторю анализ через 15 секунд.`,
          false
        )
        setMessage(`${playback.reason}. Жду данные от пиров.`)
      }
      return
    }

    prepareRetryAt = 0

    if (playback.mode === 'direct') {
      setDirectSource(localMediaUrl(data.mediaUrl))
    } else if (playback.mode === 'remux') {
      const resumeAt = initialStartSec
      initialStartSec = 0
      startRemux(resumeAt, selectedAudio)
    } else {
      mode = 'unsupported'
      updateModeBadge()
      setOverlay('Воспроизведение не поддерживается', playback.reason || 'Нет подходящего режима', false)
      setMessage(playback.reason || 'Кодек или контейнер не поддерживается')
    }
  } catch (err) {
    if (token !== prepareToken) return
    probeAttempts++
    const fatal = err.status === 404 || err.status === 409 || err.status === 410
    if (!fatal && probeAttempts < 4) {
      preparedKey = ''
      prepareRetryAt = Date.now() + 10000
      setOverlay('Повторю подготовку файла', `${err.message}. Повтор через 10 секунд.`, false)
    } else {
      preparedKey = key
      prepareRetryAt = 0
      setOverlay('Не удалось подготовить файл', err.message, false)
      prepareFailed = true
      setRetryVisible(true)
    }
    setMessage(err.message)
  } finally {
    if (token === prepareToken) preparePromise = null
  }
}

async function refresh () {
  if (stopped) return
  try {
    const data = await api(`/api/sessions/${sessionId}`)
    session = data.session
    if (session && selectedFileOverride) {
      if (selectedFileOverride.sessionId === session.id) {
        session.selectedFileIndex = selectedFileOverride.index
      } else {
        selectedFileOverride = null
      }
    }
    stats = data.stats
  } catch (err) {
    if (err.status === 404 || err.status === 410) {
      stopPolling()
      stopAllPlayback()
      setOverlay('Сессия закрыта', 'Откройте фильм заново из расширения TorPlayer.', false)
      setMessage('')
      return
    }
    setMessage(`Нет связи с helper: ${err.message}`)
    setRetryVisible(true)
    schedule()
    return
  }
  if (!prepareFailed) setRetryVisible(false)
  try {
    renderSession()
  } catch (err) {
    // Rendering failures are not connection failures: keep polling, but show
    // the real error instead of blaming the helper.
    console.error('[player] render failed', err)
    setMessage(`Ошибка отображения: ${err.message}`)
  }
  schedule()
}

function schedule () {
  if (stopped) return
  clearTimeout(pollTimer)
  pollTimer = setTimeout(refresh, session?.state === 'ready' ? 1300 : 1500)
}

function stopPolling () {
  clearTimeout(pollTimer)
  pollTimer = null
}

async function stopEverything () {
  if (stopped) return
  stopped = true
  stopPolling()
  clearTimeout(fullscreenIdleTimer)
  if (pipWindow) closeCustomPip()
  stopAllPlayback()
  try {
    await api(`/api/sessions/${sessionId}`, { method: 'DELETE' })
  } catch {}
  if (window.torplayerDesktop?.close) window.torplayerDesktop.close()
  else window.close()
  setOverlay('Остановлено', 'Можно закрыть это окно.', false)
}

playBtn.addEventListener('click', togglePlay)
back10.addEventListener('click', () => {
  seekBy(-10)
  showOsd('−10 секунд')
})
fwd10.addEventListener('click', () => {
  seekBy(10)
  showOsd('+10 секунд')
})
muteBtn.addEventListener('click', () => {
  toggleMute()
  showOsd(volumeLabel())
})
if (levelerBtn) levelerBtn.addEventListener('click', toggleLeveler)
volumeBar.addEventListener('input', () => setVolume(volumeBar.value))
pipBtn.addEventListener('click', togglePip)
fullscreenBtn.addEventListener('click', toggleFullscreen)
infoBtn.addEventListener('click', () => { statsPanel.hidden = !statsPanel.hidden })
stopBtn.addEventListener('click', stopEverything)

audioSelect.addEventListener('change', () => {
  if (mode !== 'remux' || audioSelect.disabled) return
  selectedAudio = Number(audioSelect.value)
  const track = audioTracks.find(item => Number(item.index) === selectedAudio)
  if (track?.language) savePref('audioLanguage', String(track.language).toLowerCase())
  audioSelect.blur()
  setOverlay('Переключаю аудио…', 'Перезапускаю remux с выбранной дорожкой.')
  startRemux(currentAbsolute(), selectedAudio)
})

subSelect.addEventListener('change', () => {
  const option = subSelect.options[subSelect.selectedIndex]
  savePref('subtitleName', subSelect.value && option ? option.textContent : '')
  subSelect.blur()
  loadSubtitle(subSelect.value)
})
fileSelect.addEventListener('change', () => {
  if (fileSelect.value === '') return
  const index = Number(fileSelect.value)
  if (session) selectedFileOverride = { sessionId: session.id, index }
  // An explicit file choice always starts a fresh probe sequence.
  preparedKey = ''
  probeAttemptKey = ''
  probeAttempts = 0
  prepareRetryAt = 0
  fileSelect.blur()
  prepareFile(index)
})
if (rateSelect) {
  rateSelect.addEventListener('change', () => {
    setRate(rateSelect.value)
    rateSelect.blur()
  })
}
if (retryBtn) {
  retryBtn.addEventListener('click', () => {
    setRetryVisible(false)
    retryBtn.blur()
    if (session?.state === 'ready' && session.selectedFileIndex !== null && session.selectedFileIndex !== undefined) {
      preparedKey = ''
      preparePromise = null
      probeAttemptKey = ''
      probeAttempts = 0
      prepareRetryAt = 0
      prepareFile(session.selectedFileIndex)
    } else {
      refresh()
    }
  })
}

seekBar.addEventListener('input', () => {
  scrubbing = true
  const value = Number(seekBar.value) || 0
  currentTimeEl.textContent = formatTime(value)
  const total = duration || 0
  timelinePlayed.style.width = `${total > 0 ? Math.min(100, (value / total) * 100) : 0}%`
})
seekBar.addEventListener('change', () => {
  scrubbing = false
  seekTo(Number(seekBar.value) || 0)
})

video.addEventListener('loadedmetadata', () => {
  // load() resets playbackRate to defaultPlaybackRate; re-apply the saved speed.
  applyPlaybackRate()
  if (initialStartSec > 0) {
    let target = initialStartSec
    initialStartSec = 0
    try {
      const total = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : duration
      if (total > 0) target = Math.min(target, Math.max(0, total - 0.25))
      if (target > 0) video.currentTime = target
    } catch {}
  }
  if (mode === 'direct' && Number.isFinite(video.duration) && video.duration > 0) {
    duration = video.duration
    updateTimeline()
    hideOverlay()
  } else if (mode !== 'remux') {
    hideOverlay()
  }
  updateTimeline()
  updateSubtitleOverlay()
})
video.addEventListener('canplay', () => {
  if (mode !== 'remux' || bufferAhead() > 0) hideOverlay()
})
video.addEventListener('playing', () => {
  hideOverlay()
  updatePlayUI()
  requestCreditsIfNeeded()
  updateSubtitleOverlay()
})
video.addEventListener('pause', updatePlayUI)
video.addEventListener('ended', () => {
  updatePlayUI()
  // Desktop app playlist hook: the preload shows the "next torrent" countdown.
  try {
    document.dispatchEvent(new CustomEvent('torplayer-ended', { detail: { sessionId } }))
  } catch {}
})
video.addEventListener('timeupdate', () => {
  if (!scrubbing) updateTimeline()
  updateSubtitleOverlay()
  maybeApplyPendingSeek()
  requestCreditsIfNeeded()
  trimBuffer()
})
video.addEventListener('progress', updateTimeline)
video.addEventListener('durationchange', () => {
  if (mode === 'direct' && Number.isFinite(video.duration) && video.duration > 0) {
    duration = video.duration
    updateTimeline()
  }
})
video.addEventListener('waiting', () => {
  if (!video.paused) setOverlay('Буферизация…', 'Докачиваю или перекодирую нужные куски.')
})
video.addEventListener('error', () => {
  const code = video.error?.code
  setOverlay(
    'Видео не воспроизводится',
    `Chrome не смог открыть этот файл${code ? ` (код ${code})` : ''}. ` +
    'Проверьте ffmpeg/remux в статистике или выберите другой файл.',
    false
  )
})
video.addEventListener('volumechange', updateVolumeUI)

video.addEventListener('click', () => {
  clearTimeout(clickTimer)
  clickTimer = setTimeout(togglePlay, 220)
})
video.addEventListener('dblclick', () => {
  clearTimeout(clickTimer)
  toggleFullscreen()
})

document.addEventListener('fullscreenchange', () => {
  fullscreenBtn.textContent = document.fullscreenElement ? '⛉' : '⛶'
  if (fullscreenActive()) showFullscreenUi()
  else hideFullscreenUi()
})

// Desktop app: OS-level window fullscreen (restored after a playlist switch).
window.addEventListener('torplayer-fullscreen', () => {
  fullscreenBtn.textContent = fullscreenActive() ? '⛉' : '⛶'
  if (fullscreenActive()) showFullscreenUi()
  else hideFullscreenUi()
})

for (const eventName of ['mousemove', 'mousedown', 'touchstart', 'pointerdown']) {
  window.addEventListener(eventName, () => {
    if (fullscreenActive()) showFullscreenUi()
  }, { passive: true })
}

video.addEventListener('enterpictureinpicture', () => {
  notifyExtension('pip-enter')
})
video.addEventListener('leavepictureinpicture', () => {
  notifyExtension('pip-leave')
})

// Some Chromium/Opera builds open their own video pop-out without firing
// enterpictureinpicture. Polling the standard property covers those builds
// and browser-triggered PiP as well as our own button.
let lastNativePip = false
setInterval(() => {
  const active = !!document.pictureInPictureElement
  if (active === lastNativePip) return
  lastNativePip = active
  notifyExtension(active ? 'pip-enter' : 'pip-leave')
}, 500)

function handleKeyDown (event) {
  // Do not hijack browser shortcuts such as Ctrl+F / Ctrl+P / Ctrl+S.
  if (event.ctrlKey || event.metaKey || event.altKey) return
  const tag = event.target?.tagName
  if (tag === 'SELECT' || tag === 'INPUT' || tag === 'TEXTAREA') return
  if (event.target?.isContentEditable) return
  if (fullscreenActive()) showFullscreenUi()

  if (event.code === 'Space') {
    event.preventDefault()
    togglePlay()
  } else if (event.code === 'ArrowLeft') {
    event.preventDefault()
    const step = event.shiftKey ? 1 : 10
    seekBy(-step)
    showOsd(`−${step} секунд`)
  } else if (event.code === 'ArrowRight') {
    event.preventDefault()
    const step = event.shiftKey ? 1 : 10
    seekBy(step)
    showOsd(`+${step} секунд`)
  } else if (event.code === 'ArrowUp') {
    event.preventDefault()
    const step = event.shiftKey ? 0.01 : 0.05
    setVolume((video.muted ? 0 : volumeLevel) + step)
    showOsd(volumeLabel())
  } else if (event.code === 'ArrowDown') {
    event.preventDefault()
    const step = event.shiftKey ? 0.01 : 0.05
    setVolume((video.muted ? 0 : volumeLevel) - step)
    showOsd(volumeLabel())
  } else if (event.key === 'f' || event.key === 'F' || event.key === 'а' || event.key === 'А') {
    event.preventDefault()
    toggleFullscreen()
  } else if (event.key === 'm' || event.key === 'M' || event.key === 'ь' || event.key === 'Ь') {
    event.preventDefault()
    toggleMute()
    showOsd(volumeLabel())
  } else if (event.key === 'p' || event.key === 'P' || event.key === 'з' || event.key === 'З') {
    event.preventDefault()
    togglePip()
  } else if (event.key === 's' || event.key === 'S' || event.key === 'ы' || event.key === 'Ы') {
    event.preventDefault()
    statsPanel.hidden = !statsPanel.hidden
  }
}

window.addEventListener('keydown', handleKeyDown)

window.addEventListener('pagehide', () => {
  stopPolling()
  clearTimeout(fullscreenIdleTimer)
  clearTimeout(osdTimer)
  if (pipWindow) {
    try { pipWindow.close() } catch {}
    pipWindow = null
    pipUi = null
  }
  notifyExtension('pip-leave')
  stopAllPlayback()
})

loadPrefs()
volumeLevel = prefs.volume
video.muted = prefs.muted
levelerEnabled = !!prefs.leveler
if (volumeLevel > 1 || levelerEnabled) {
  const graph = ensureAudioGraph()
  if (levelerEnabled && !graph) levelerEnabled = false
}
applyMediaVolume()
video.addEventListener('play', resumeAudioContext)
window.addEventListener('pointerdown', resumeAudioContext, { passive: true })
window.addEventListener('keydown', resumeAudioContext)
applyPlaybackRate()
if (rateSelect) {
  const known = [...rateSelect.options].some(option => Number(option.value) === prefs.rate)
  rateSelect.value = known ? String(prefs.rate) : '1'
  if (!known) prefs.rate = 1
}
updateVolumeUI()
updateLevelerUI()
updatePlayUI()
updateTimeline()
refresh()
