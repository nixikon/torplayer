'use strict'

/*
 * Preload for the embedded player page inside the TorPlayer shell.
 * The helper still serves the same player.js engine (direct / remux / MSE /
 * subtitles / audio tracks). This script:
 *   - hides the engine's own top bar and controls so only the picture remains
 *   - reports playback state to the shell (time, duration, volume, tracks…)
 *   - executes shell commands on the engine through its own DOM controls
 *   - draws the "next torrent" countdown / error / finished overlays
 *   - draws the compact mini-player bar (P) and handles fullscreen hotkeys
 */

const { ipcRenderer, webUtils, contextBridge } = require('electron')

let initialPlayerPrefs = {}
try {
  const stored = ipcRenderer.sendSync('player:prefs-get')
  if (stored && typeof stored === 'object') initialPlayerPrefs = stored
} catch {}
try {
  contextBridge.exposeInMainWorld('torplayerPrefs', {
    get: () => initialPlayerPrefs,
    set: (prefs) => {
      try { ipcRenderer.send('player:prefs-set', prefs) } catch {}
    }
  })
} catch {}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let ui = null
let playlistInfo = null
let overlayMode = 'idle' // idle | countdown | loading | error | finished | manual
let overlayTimer = null
let overlayInfo = null
let remaining = 0
let advancing = false
let lastTotal = 0
let compactMode = false
let fullscreenMode = false
let miniBar = null
let miniUpdateTimer = null
let miniBarHideTimer = null
let lastSnapshot = ''
let playlistRefreshAt = 0
let activityAt = 0
let lastPointer = { x: null, y: null }
let dragOverlay = null
let dragDepth = 0

const CSS = `
html.tp-shell {
  --accent: #3b4ef0;
  --accent-soft: #26308f;
  --ok: #00cd63;
  --danger: #e31f44;
  --panel: #1c1f27;
  --panel-2: #232733;
  --line: #303646;
  --bg: #101216;
  overflow: hidden;
}
html.tp-shell, html.tp-shell body { margin: 0; height: 100%; overflow: hidden; background: #0c0e12; }
html.tp-shell .app { position: relative; height: 100vh; min-height: 0 !important; }
html.tp-shell .topbar, html.tp-shell .bottom { display: none !important; }
html.tp-shell .stage { min-height: 0 !important; height: 100%; background: #000; }
html.tp-shell .stage video { object-fit: contain; }
html.tp-shell .overlay { background: rgba(8, 10, 14, .78); }
html.tp-shell .overlay-text { color: #f2f4f8; }
html.tp-shell .overlay-sub { color: #a6aec2; }
html.tp-shell .spinner { border-color: #2c3344; border-top-color: #3b4ef0; }

/* The engine's error message and retry button lived in the hidden bottom bar;
   keep them usable as shell notices over the video. */
#message {
  position: fixed;
  left: 50%;
  bottom: 64px;
  z-index: 55;
  max-width: min(720px, 86%);
  margin: 0;
  padding: 9px 13px;
  transform: translateX(-50%);
  border: 1px solid #6d2634;
  border-radius: 7px;
  background: rgba(38, 16, 22, .94);
  color: #ffc2cb;
  font: 13px/1.45 "Segoe UI", system-ui, sans-serif;
  box-shadow: 0 12px 34px rgba(0, 0, 0, .5);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
#message[hidden] { display: none; }
#retryBtn {
  position: fixed;
  left: 50%;
  bottom: 18px;
  z-index: 56;
  height: 34px;
  margin: 0;
  padding: 0 16px;
  transform: translateX(-50%);
  border: 1px solid #5a6bff;
  border-radius: 7px;
  background: #2b36a8;
  color: #fff;
  font: 600 13px "Segoe UI", system-ui, sans-serif;
  cursor: pointer;
}
#retryBtn:hover { background: #3b4ef0; }
#retryBtn[hidden] { display: none; }

#tp-ov {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(8, 10, 14, .86);
  backdrop-filter: blur(4px);
  color: #eef1f7;
  font: 14px/1.45 "Segoe UI", system-ui, sans-serif;
}
#tp-ov[hidden] { display: none; }
.tp-ov-card {
  width: min(600px, 100%);
  max-height: 100%;
  overflow: auto;
  padding: 20px 22px 18px;
  border: 1px solid #2f3647;
  border-radius: 8px;
  background: linear-gradient(180deg, #1e222c, #15171e);
  box-shadow: 0 26px 70px rgba(0, 0, 0, .65);
}
.tp-ov-kicker {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 12px;
  color: #98a0b3;
  font-size: 11.5px;
  text-transform: uppercase;
  letter-spacing: .09em;
  font-weight: 600;
}
.tp-ov-kicker .tp-ov-pos {
  padding: 2px 9px;
  border: 1px solid #3b4ef0;
  border-radius: 99px;
  background: #1d245c;
  color: #b9c2ff;
  letter-spacing: .03em;
  text-transform: none;
  font-weight: 500;
}
.tp-ov-title { margin: 0 0 5px; font-size: 13px; font-weight: 600; color: #9aa3b8; }
.tp-ov-name {
  margin: 0 0 10px;
  font-size: 21px;
  font-weight: 700;
  line-height: 1.28;
  overflow-wrap: anywhere;
}
.tp-ov-sub { color: #aab3c7; font-size: 13.5px; }
.tp-ov-sub b { color: #00cd63; font-variant-numeric: tabular-nums; font-size: 15px; }
.tp-ov-error {
  margin-top: 10px;
  padding: 9px 11px;
  border: 1px solid #6d2634;
  border-radius: 7px;
  background: #261017;
  color: #ffc2cb;
  font-size: 13px;
  overflow-wrap: anywhere;
}
.tp-ov-error[hidden] { display: none; }
.tp-ov-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 18px; }
.tp-ov-actions button {
  height: 36px;
  padding: 0 15px;
  border: 1px solid #353c4f;
  border-radius: 7px;
  background: #232733;
  color: #eef1f7;
  font: 500 13.5px "Segoe UI", system-ui, sans-serif;
  cursor: pointer;
}
.tp-ov-actions button:hover { border-color: #4a5470; background: #2b3040; }
.tp-ov-actions button.primary { border-color: #5a6bff; background: #2b36a8; color: #fff; font-weight: 600; }
.tp-ov-actions button.primary:hover { border-color: #7c8aff; background: #3b4ef0; }
.tp-ov-actions button.danger { border-color: #7a2a3a; color: #ffb3bd; background: #241016; }
.tp-ov-actions button.danger:hover { background: #381720; border-color: #e31f44; }
.tp-ov-spinner {
  width: 26px;
  height: 26px;
  margin-bottom: 14px;
  border: 3px solid #2c3344;
  border-top-color: #3b4ef0;
  border-radius: 50%;
  animation: tp-ov-spin .8s linear infinite;
}
@keyframes tp-ov-spin { to { transform: rotate(360deg); } }

/* Cursor auto-hide in fullscreen when the controls are hidden. */
html.tp-fs-idle, html.tp-fs-idle * { cursor: none !important; }

/* Compact mini-player bar (P). */
#tp-mini-bar {
  position: fixed;
  left: 50%;
  bottom: 10px;
  z-index: 70;
  display: flex;
  align-items: center;
  gap: 5px;
  max-width: calc(100% - 16px);
  padding: 6px 8px;
  border: 1px solid #2f3647;
  border-radius: 8px;
  background: rgba(14, 16, 21, .9);
  backdrop-filter: blur(6px);
  color: #eef1f7;
  font: 12px/1.2 "Segoe UI", system-ui, sans-serif;
  box-shadow: 0 10px 30px rgba(0, 0, 0, .55);
  transform: translateX(-50%);
  transition: opacity .2s ease, transform .2s ease;
}
#tp-mini-bar[hidden] { display: none; }
#tp-mini-bar.tp-mini-idle {
  opacity: 0;
  pointer-events: none;
  transform: translateX(-50%) translateY(6px);
}
#tp-mini-bar button {
  height: 28px;
  min-width: 30px;
  padding: 0 7px;
  border: 1px solid #353c4f;
  border-radius: 6px;
  background: #232733;
  color: #eef1f7;
  font: inherit;
  cursor: pointer;
}
#tp-mini-bar button:hover { border-color: #5a6bff; background: #2b36a8; }
#tp-mini-bar button.tp-mini-play { border-color: #00a552; background: #0b5a34; color: #fff; }
#tp-mini-time { padding: 0 3px; color: #cfd6e6; font-variant-numeric: tabular-nums; white-space: nowrap; }
#tp-mini-progress {
  position: relative;
  flex: 0 0 auto;
  width: 64px;
  height: 4px;
  border-radius: 99px;
  background: #2d3446;
  overflow: hidden;
}
#tp-mini-progress > div { position: absolute; left: 0; top: 0; bottom: 0; width: 0; background: #00cd63; }
#tp-mini-panel {
  position: fixed;
  left: 50%;
  bottom: 54px;
  z-index: 71;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px 10px;
  width: min(360px, calc(100% - 16px));
  padding: 9px 10px;
  border: 1px solid #2f3647;
  border-radius: 8px;
  background: rgba(14, 16, 21, .96);
  backdrop-filter: blur(6px);
  color: #eef1f7;
  font: 12px/1.2 "Segoe UI", system-ui, sans-serif;
  box-shadow: 0 10px 30px rgba(0, 0, 0, .55);
  transform: translateX(-50%);
}
#tp-mini-panel[hidden] { display: none; }
.tp-mini-field { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.tp-mini-field > span { color: #8a92a6; font-size: 9.5px; text-transform: uppercase; letter-spacing: .06em; }
.tp-mini-field select {
  width: 100%;
  height: 26px;
  padding: 1px 4px;
  border: 1px solid #353c4f;
  border-radius: 5px;
  background: #232733;
  color: #eef1f7;
  font: inherit;
  outline: none;
}
#tp-mini-leveler {
  align-self: end;
  height: 26px;
  padding: 0 8px;
  border: 1px solid #353c4f;
  border-radius: 5px;
  background: #232733;
  color: #eef1f7;
  font: inherit;
  cursor: pointer;
}
#tp-mini-leveler.active { border-color: #5a6bff; background: #2b36a8; color: #fff; }
#tp-mini-bar button.tp-mini-settings { border-color: #4a5470; }
#tp-drop {
  position: fixed;
  inset: 10px;
  z-index: 90;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 2px dashed rgba(90, 107, 255, .85);
  border-radius: 12px;
  background: rgba(12, 14, 20, .9);
  color: #dfe4ff;
  font: 17px/1.4 "Segoe UI", system-ui, sans-serif;
  font-weight: 600;
  pointer-events: none;
}
#tp-drop[hidden] { display: none; }
`

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function el (tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function parseTime (text) {
  const parts = String(text || '').trim().split(':').map(Number)
  if (!parts.length || parts.some(n => !Number.isFinite(n))) return 0
  return parts.reduce((acc, value) => acc * 60 + value, 0)
}

function injectStyle () {
  if (document.getElementById('tp-shell-style')) return
  const style = document.createElement('style')
  style.id = 'tp-shell-style'
  style.textContent = CSS
  ;(document.head || document.documentElement).appendChild(style)
}

function initUi () {
  document.documentElement.classList.add('tp-shell')
  injectStyle()
  const app = document.getElementById('app') || document.body

  // Move the engine's error message and retry button out of the hidden bottom bar.
  const message = document.getElementById('message')
  const retry = document.getElementById('retryBtn')
  if (message && message.parentNode !== app) app.appendChild(message)
  if (retry && retry.parentNode !== app) app.appendChild(retry)

  const overlay = el('div')
  overlay.id = 'tp-ov'
  overlay.hidden = true
  app.appendChild(overlay)

  dragOverlay = el('div', '', 'Отпустите .torrent или magnet — добавить в плейлист')
  dragOverlay.id = 'tp-drop'
  dragOverlay.hidden = true
  document.body.appendChild(dragOverlay)

  ui = { overlay, card: null }
  buildMiniBar()
  refreshPlaylistUi().catch(() => {})
  emitState(true)
  setInterval(() => {
    emitState(false)
    const now = Date.now()
    if (now - playlistRefreshAt > 1200) {
      playlistRefreshAt = now
      refreshPlaylistUi().catch(() => {})
    }
  }, 250)
}

// ---------------------------------------------------------------------------
// State snapshots for the shell
// ---------------------------------------------------------------------------

function optionsOf (select) {
  if (!select) return []
  return [...select.options].map(option => ({ value: option.value, text: option.textContent }))
}

function percentOf (value) {
  const n = Number.parseFloat(value)
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 0
}

function buildSnapshot () {
  const video = document.getElementById('video')
  const currentTime = parseTime(document.getElementById('currentTime')?.textContent)
  const duration = parseTime(document.getElementById('durationTime')?.textContent)
  const played = percentOf(document.getElementById('timelinePlayed')?.style.width)
  let buffered = 0
  for (const segment of document.querySelectorAll('#timelineBuffered .buffer-seg')) {
    const left = percentOf(segment.style.left)
    const width = percentOf(segment.style.width)
    buffered = Math.max(buffered, left + width)
  }
  const audio = document.getElementById('audioSelect')
  const sub = document.getElementById('subSelect')
  const file = document.getElementById('fileSelect')
  const rate = document.getElementById('rateSelect')
  const overlayText = document.getElementById('overlay')?.hidden
    ? ''
    : (document.getElementById('overlayText')?.textContent || '')
  const message = document.getElementById('message')
  const retry = document.getElementById('retryBtn')
  const volumeBar = document.getElementById('volumeBar')
  const barVolume = volumeBar ? Number(volumeBar.value) : NaN
  return {
    title: document.getElementById('title')?.textContent || '',
    mode: (() => {
      const badge = document.getElementById('modeBadge')
      return badge && !badge.hidden ? badge.textContent : ''
    })(),
    paused: video ? !!video.paused : true,
    ended: video ? !!video.ended : false,
    currentTime: Math.round(currentTime * 100) / 100,
    duration: Math.round(duration * 100) / 100,
    playedPercent: played,
    bufferedPercent: buffered,
    volume: video
      ? (video.muted ? 0 : Math.round((Number.isFinite(barVolume) ? barVolume : video.volume) * 100) / 100)
      : 1,
    muted: video ? !!video.muted : false,
    rate: rate ? rate.value : '1',
    leveler: !!(document.getElementById('levelerBtn')?.classList.contains('active')),
    audioOptions: optionsOf(audio),
    audioValue: audio ? audio.value : '',
    audioDisabled: audio ? !!audio.disabled : true,
    subOptions: optionsOf(sub),
    subValue: sub ? sub.value : '',
    subDisabled: sub ? !!sub.disabled : true,
    fileOptions: optionsOf(file),
    fileValue: file ? file.value : '',
    fileDisabled: file ? !!file.disabled : true,
    loading: overlayText,
    message: message && !message.hidden ? message.textContent : '',
    retryVisible: retry ? !retry.hidden : false
  }
}

function emitState (force = false) {
  let json
  try {
    json = JSON.stringify(buildSnapshot())
  } catch {
    return
  }
  if (!force && json === lastSnapshot) return
  lastSnapshot = json
  ipcRenderer.send('tp:player-state', JSON.parse(json))
}

// ---------------------------------------------------------------------------
// Shell commands -> engine DOM controls
// ---------------------------------------------------------------------------

function clickIfPresent (id) {
  const node = document.getElementById(id)
  if (node && !node.disabled) {
    node.click()
    return true
  }
  return false
}

function setRange (id, value) {
  const input = document.getElementById(id)
  if (!input) return
  input.value = String(value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

function setSelect (id, value) {
  const select = document.getElementById(id)
  if (!select || select.disabled) return false
  const known = [...select.options].some(option => String(option.value) === String(value))
  if (!known) return false
  select.value = String(value)
  select.dispatchEvent(new Event('change', { bubbles: true }))
  return true
}

function handleCommand (cmd, value) {
  switch (cmd) {
    case 'play-pause':
      clickIfPresent('playBtn')
      break
    case 'back10':
      clickIfPresent('back10')
      break
    case 'fwd10':
      clickIfPresent('fwd10')
      break
    case 'mute':
      clickIfPresent('muteBtn')
      break
    case 'next':
      manualNext()
      break
    case 'seek': {
      const video = document.getElementById('video')
      const seekBar = document.getElementById('seekBar')
      const max = Number(seekBar?.max) || 0
      const seconds = Math.min(Math.max(0, Number(value) || 0), max > 1 ? max : Math.max(0, Number(value) || 0))
      setRange('seekBar', seconds)
      void video
      break
    }
    case 'volume': {
      const v = Math.min(3, Math.max(0, Number(value) || 0))
      const bar = document.getElementById('volumeBar')
      if (bar) {
        bar.value = String(v)
        bar.dispatchEvent(new Event('input', { bubbles: true }))
      }
      break
    }
    case 'volume-step': {
      const video = document.getElementById('video')
      const bar = document.getElementById('volumeBar')
      const barVolume = bar ? Number(bar.value) : NaN
      const current = Number.isFinite(barVolume) ? barVolume : (video ? (video.muted ? 0 : video.volume) : 1)
      const v = Math.min(3, Math.max(0, current + (Number(value) || 0)))
      if (bar) {
        bar.value = String(v)
        bar.dispatchEvent(new Event('input', { bubbles: true }))
      }
      break
    }
    case 'audio':
      setSelect('audioSelect', value)
      break
    case 'sub':
      setSelect('subSelect', value)
      break
    case 'file': {
      const apply = (remaining) => {
        if (setSelect('fileSelect', value)) {
          setTimeout(() => emitState(true), 60)
          return
        }
        if (remaining > 0) setTimeout(() => apply(remaining - 1), 150)
      }
      apply(10)
      break
    }
    case 'rate':
      setSelect('rateSelect', value)
      break
    case 'leveler':
      clickIfPresent('levelerBtn')
      break
    case 'retry':
      clickIfPresent('retryBtn')
      break
    default:
      break
  }
  setTimeout(() => emitState(true), 60)
}

// ---------------------------------------------------------------------------
// Compact mini-player bar & fullscreen modes
// ---------------------------------------------------------------------------

function buildMiniBar () {
  if (miniBar) return
  const bar = el('div')
  bar.id = 'tp-mini-bar'
  bar.hidden = true
  const button = (label, title, onClick, className = '') => {
    const b = el('button', className, label)
    b.type = 'button'
    b.title = title
    b.addEventListener('click', (event) => {
      event.stopPropagation()
      onClick()
    })
    return b
  }
  const play = button('▶', 'Play / Pause (Пробел)', () => clickIfPresent('playBtn'), 'tp-mini-play')
  const back = button('↺10', 'Назад на 10 секунд (←)', () => clickIfPresent('back10'))
  const fwd = button('10↻', 'Вперёд на 10 секунд (→)', () => clickIfPresent('fwd10'))
  const time = el('span')
  time.id = 'tp-mini-time'
  time.textContent = '0:00 / 0:00'
  const progress = el('div')
  progress.id = 'tp-mini-progress'
  const fill = el('div')
  progress.appendChild(fill)
  const mute = button('🔊', 'Звук (M)', () => clickIfPresent('muteBtn'))
  const settings = button('⚙', 'Файл, аудио, субтитры, скорость', () => toggleMiniPanel(), 'tp-mini-settings')
  const restore = button('⤢', 'Вернуть обычное окно (P)', () => ipcRenderer.send('tp:request', { type: 'compact-toggle' }))
  bar.append(play, back, fwd, time, progress, mute, settings, restore)
  document.body.appendChild(bar)

  const panel = el('div')
  panel.id = 'tp-mini-panel'
  panel.hidden = true
  panel.addEventListener('click', (event) => event.stopPropagation())
  const field = (labelText, tag) => {
    const wrap = el('label', 'tp-mini-field')
    wrap.appendChild(el('span', '', labelText))
    const control = el(tag)
    wrap.appendChild(control)
    panel.appendChild(wrap)
    return control
  }
  const file = field('Файл', 'select')
  const audio = field('Аудио', 'select')
  const sub = field('Субтитры', 'select')
  const rate = field('Скорость', 'select')
  const leveler = el('button', '', 'Выровнять')
  leveler.id = 'tp-mini-leveler'
  leveler.type = 'button'
  leveler.title = 'Выровнять громкость'
  leveler.addEventListener('click', (event) => {
    event.stopPropagation()
    clickIfPresent('levelerBtn')
    updateMiniBar()
    syncMiniPanel()
  })
  const levelerWrap = el('label', 'tp-mini-field')
  levelerWrap.appendChild(el('span', '', 'Громкость'))
  levelerWrap.appendChild(leveler)
  panel.appendChild(levelerWrap)
  document.body.appendChild(panel)

  file.addEventListener('change', () => {
    handleCommand('file', file.value)
    syncMiniPanel()
  })
  audio.addEventListener('change', () => { handleCommand('audio', audio.value); syncMiniPanel() })
  sub.addEventListener('change', () => { handleCommand('sub', sub.value); syncMiniPanel() })
  rate.addEventListener('change', () => { handleCommand('rate', rate.value); syncMiniPanel() })
  for (const select of [file, audio, sub, rate]) {
    select.addEventListener('pointerdown', (event) => event.stopPropagation())
  }

  miniBar = { root: bar, play, time, fill, mute, settings, panel, file, audio, sub, rate, leveler }
}

function toggleMiniPanel () {
  if (!compactMode || !miniBar) return
  miniBar.panel.hidden = !miniBar.panel.hidden
  if (!miniBar.panel.hidden) {
    syncMiniPanel()
    showMiniBar()
  }
}

function syncMiniPanel () {
  if (!compactMode || !miniBar) return
  const syncSelect = (engineId, target, allowSingle = false) => {
    const source = document.getElementById(engineId)
    if (!source) return
    const options = [...source.options].map(option => ({ value: option.value, text: option.textContent }))
    const unavailable = source.disabled || (!allowSingle && options.length <= 1)
    const sig = JSON.stringify([options, unavailable])
    if (target.dataset.sig !== sig) {
      target.dataset.sig = sig
      target.replaceChildren()
      for (const option of options) {
        const node = el('option', '', option.text)
        node.value = option.value
        target.appendChild(node)
      }
      target.disabled = unavailable
    }
    if (document.activeElement !== target && target.value !== source.value) {
      target.value = source.value
    }
  }
  syncSelect('fileSelect', miniBar.file, false)
  syncSelect('audioSelect', miniBar.audio, false)
  syncSelect('subSelect', miniBar.sub, true)
  syncSelect('rateSelect', miniBar.rate, true)
  const active = !!document.getElementById('levelerBtn')?.classList.contains('active')
  miniBar.leveler.classList.toggle('active', active)
  miniBar.leveler.textContent = active ? 'Выровнено' : 'Выровнять'
}

function showMiniBar () {
  if (!compactMode || !miniBar) return
  miniBar.root.classList.remove('tp-mini-idle')
  clearTimeout(miniBarHideTimer)
  miniBarHideTimer = setTimeout(() => {
    if (!compactMode || !miniBar) return
    if (miniBar.panel && !miniBar.panel.hidden) {
      showMiniBar()
      return
    }
    miniBar.root.classList.add('tp-mini-idle')
  }, 3000)
}

function updateMiniBar () {
  if (!compactMode || !miniBar) return
  const video = document.getElementById('video')
  const cur = document.getElementById('currentTime')?.textContent || '0:00'
  const dur = document.getElementById('durationTime')?.textContent || '0:00'
  miniBar.play.textContent = video && !video.paused && !video.ended ? '❚❚' : '▶'
  miniBar.time.textContent = `${cur} / ${dur}`
  miniBar.fill.style.width = `${percentOf(document.getElementById('timelinePlayed')?.style.width)}%`
  const volumeBar = document.getElementById('volumeBar')
  const volume = Number.isFinite(Number(volumeBar?.value)) ? Number(volumeBar.value) : (video ? video.volume : 0)
  miniBar.mute.textContent = video && (video.muted || volume === 0) ? '🔇' : '🔊'
  if (miniBar.panel && !miniBar.panel.hidden) syncMiniPanel()
}

function applyCompact (active) {
  active = !!active
  if (active === compactMode) return
  compactMode = active
  clearInterval(miniUpdateTimer)
  miniUpdateTimer = null
  clearTimeout(miniBarHideTimer)
  if (miniBar) {
    miniBar.root.hidden = !compactMode
    if (miniBar.panel) miniBar.panel.hidden = true
  }
  if (compactMode) {
    showMiniBar()
    updateMiniBar()
    miniUpdateTimer = setInterval(updateMiniBar, 250)
  } else if (miniBar) {
    miniBar.root.classList.add('tp-mini-idle')
  }
}

function applyFullscreen (active, idle = false) {
  fullscreenMode = !!active
  document.documentElement.classList.toggle('tp-fs-idle', fullscreenMode && !!idle)
  if (!fullscreenMode) emitActivity(true)
}

function emitActivity (force = false) {
  if (!fullscreenMode) return
  // Restore the cursor over the video immediately instead of waiting for the
  // shell round-trip; the shell reconciles its controls in parallel.
  document.documentElement.classList.remove('tp-fs-idle')
  const now = Date.now()
  if (!force && now - activityAt < 120) return
  activityAt = now
  ipcRenderer.send('tp:activity')
}

ipcRenderer.on('tp:compact', (_event, payload = {}) => { applyCompact(!!payload.active) })
ipcRenderer.on('tp:fullscreen', (_event, payload = {}) => { applyFullscreen(!!payload.active, !!payload.idle) })
ipcRenderer.on('tp:fullscreen-idle', (_event, payload = {}) => {
  document.documentElement.classList.toggle('tp-fs-idle', fullscreenMode && !!payload.idle)
})
ipcRenderer.on('tp:player-cmd', (_event, payload = {}) => { handleCommand(payload.cmd, payload.value) })

window.addEventListener('mousemove', (event) => {
  // Chromium can synthesize a mousemove at the unchanged cursor position when
  // this view is resized (e.g. the fullscreen controls hide); such an event
  // must not wake the controls up again, otherwise they never auto-hide.
  const moved = lastPointer.x !== event.clientX || lastPointer.y !== event.clientY
  lastPointer = { x: event.clientX, y: event.clientY }
  if (compactMode) showMiniBar()
  if (fullscreenMode && moved) emitActivity()
}, { passive: true })

for (const eventName of ['mousedown', 'pointerdown', 'touchstart']) {
  window.addEventListener(eventName, () => {
    if (compactMode) showMiniBar()
    if (fullscreenMode) emitActivity(true)
  }, { passive: true })
}

// Mouse wheel over the video adjusts volume by ±5% per notch.
let wheelAccum = 0
let wheelAt = 0
window.addEventListener('wheel', (event) => {
  if (event.ctrlKey) return
  const target = event.target instanceof Element ? event.target : null
  if (target && target.closest('select, textarea')) return
  const delta = event.deltaMode === 1 ? event.deltaY * 33 : event.deltaY
  if (!delta) return
  event.preventDefault()
  const now = Date.now()
  if (now - wheelAt > 260) wheelAccum = 0
  wheelAt = now
  wheelAccum += delta
  if (Math.abs(wheelAccum) < 100) return
  const dir = wheelAccum > 0 ? 1 : -1 // wheel up = louder, down = quieter
  wheelAccum = 0
  handleCommand('volume-step', dir > 0 ? -0.05 : 0.05)
  if (compactMode) showMiniBar()
  if (fullscreenMode) emitActivity(true)
}, { passive: false })

// Capture-phase interception: the engine must not open browser fullscreen /
// PiP or its own shortcuts for keys that belong to the shell now.
window.addEventListener('keydown', (event) => {
  if (fullscreenMode) emitActivity()
  if (compactMode) showMiniBar()
  const key = String(event.key || '').toLowerCase()
  const code = event.code
  if (code === 'KeyF' || key === 'f' || key === 'а') {
    event.preventDefault()
    event.stopImmediatePropagation()
    ipcRenderer.send('tp:request', { type: 'fullscreen-toggle' })
  } else if (code === 'KeyP' || key === 'p' || key === 'з') {
    event.preventDefault()
    event.stopImmediatePropagation()
    ipcRenderer.send('tp:request', { type: 'compact-toggle' })
  } else if (event.key === 'Escape') {
    event.preventDefault()
    event.stopImmediatePropagation()
    ipcRenderer.send('tp:request', { type: 'escape' })
  } else if (event.key === 'Delete' || event.key === 'Backspace') {
    const tag = event.target?.tagName
    const typing = tag === 'SELECT' || tag === 'INPUT' || tag === 'TEXTAREA' || event.target?.isContentEditable
    if (!typing && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      event.stopImmediatePropagation()
      ipcRenderer.send('tp:request', { type: 'delete-selected' })
    }
  }
}, true)

let videoClickTimer = null

function hasDroppedFiles (event) {
  const types = [...(event.dataTransfer?.types || [])]
  return types.includes('Files') || types.includes('text/uri-list') || types.includes('text/plain')
}

function extractDroppedMagnets (text) {
  const found = String(text || '').match(/magnet:\?[^\s"'<>]+/gi) || []
  return [...new Set(found)]
}

function setDragOverlay (visible) {
  if (dragOverlay) dragOverlay.hidden = !visible
}

function fileToBase64 (file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = String(reader.result || '')
      resolve(result.slice(result.indexOf(',') + 1))
    }
    reader.onerror = () => reject(reader.error || new Error('Не удалось прочитать файл'))
    reader.readAsDataURL(file)
  })
}

async function droppedFilesPayload (files) {
  const paths = []
  const torrents = []
  for (const file of files.slice(0, 100)) {
    let filePath = ''
    try { filePath = webUtils?.getPathForFile?.(file) || '' } catch {}
    if (filePath) paths.push(filePath)
    else if (file.size <= 16 * 1024 * 1024) {
      try { torrents.push({ name: file.name, base64: await fileToBase64(file) }) } catch {}
    }
  }
  return { paths, torrents }
}

window.addEventListener('dragenter', (event) => {
  if (!hasDroppedFiles(event)) return
  event.preventDefault()
  dragDepth++
  setDragOverlay(true)
}, true)

window.addEventListener('dragover', (event) => {
  if (!hasDroppedFiles(event)) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
}, true)

window.addEventListener('dragleave', (event) => {
  if (!hasDroppedFiles(event)) return
  event.preventDefault()
  dragDepth = Math.max(0, dragDepth - 1)
  if (!dragDepth || event.relatedTarget === null) {
    dragDepth = 0
    setDragOverlay(false)
  }
}, true)

window.addEventListener('drop', (event) => {
  if (!hasDroppedFiles(event)) return
  event.preventDefault()
  event.stopPropagation()
  dragDepth = 0
  setDragOverlay(false)
  const files = [...(event.dataTransfer?.files || [])]
  if (files.length) {
    droppedFilesPayload(files).then((payload) => {
      if (payload.paths.length || payload.torrents.length) {
        ipcRenderer.send('tp:files-dropped', payload)
      }
    }).catch(() => {})
    return
  }
  const text = event.dataTransfer?.getData('text/uri-list') || event.dataTransfer?.getData('text/plain') || ''
  const magnets = extractDroppedMagnets(text)
  if (magnets.length) ipcRenderer.send('tp:files-dropped', { magnets })
}, true)

// Single click on the video/stage toggles playback after the double-click
// window; a double click becomes fullscreen instead of also pausing the video
// (the engine's own click timer would otherwise still fire after a dblclick).
window.addEventListener('click', (event) => {
  const target = event.target
  if (!target || !(target.id === 'video' || target.closest?.('.stage'))) return
  event.preventDefault()
  event.stopImmediatePropagation()
  clearTimeout(videoClickTimer)
  videoClickTimer = setTimeout(() => {
    videoClickTimer = null
    clickIfPresent('playBtn')
    setTimeout(() => emitState(true), 60)
  }, 220)
}, true)

window.addEventListener('dblclick', (event) => {
  const target = event.target
  if (target && (target.id === 'video' || target.closest?.('.stage'))) {
    clearTimeout(videoClickTimer)
    videoClickTimer = null
    event.preventDefault()
    event.stopImmediatePropagation()
    ipcRenderer.send('tp:request', { type: 'fullscreen-toggle' })
  }
}, true)

// ---------------------------------------------------------------------------
// Playlist UI: "next torrent" overlay with countdown, errors, finished state
// ---------------------------------------------------------------------------

async function invoke (channel) {
  try {
    return await ipcRenderer.invoke(channel)
  } catch (err) {
    return { ok: false, error: err?.message || String(err) }
  }
}

async function refreshPlaylistUi () {
  try {
    const info = await ipcRenderer.invoke('playlist:state')
    playlistInfo = info || null
  } catch {}
}

function ensureOverlayDom () {
  if (!ui || !ui.overlay) return false
  if (ui.card) return true
  const card = el('div', 'tp-ov-card')
  const kicker = el('div', 'tp-ov-kicker')
  const kickerText = el('span', '', 'Плейлист')
  const pos = el('span', 'tp-ov-pos')
  kicker.append(kickerText, pos)
  const spinner = el('div', 'tp-ov-spinner')
  const title = el('div', 'tp-ov-title')
  const name = el('div', 'tp-ov-name')
  const sub = el('div', 'tp-ov-sub')
  const error = el('div', 'tp-ov-error')
  error.hidden = true
  const actions = el('div', 'tp-ov-actions')
  card.append(kicker, spinner, title, name, sub, error, actions)
  ui.overlay.replaceChildren(card)
  ui.card = card
  ui.kicker = kicker
  ui.kickerText = kickerText
  ui.pos = pos
  ui.spinner = spinner
  ui.title = title
  ui.name = name
  ui.sub = sub
  ui.error = error
  ui.actions = actions
  return true
}

function clearOverlayTimer () {
  if (overlayTimer !== null) {
    clearInterval(overlayTimer)
    overlayTimer = null
  }
}

function hideOverlay () {
  clearOverlayTimer()
  overlayMode = 'idle'
  overlayInfo = null
  if (ui && ui.overlay) ui.overlay.hidden = true
}

function renderOverlay (mode, view) {
  if (!ui || !ensureOverlayDom()) return
  overlayMode = mode
  const { overlay, kicker, kickerText, pos, spinner, title, name, sub, error, actions } = ui
  overlay.hidden = false
  kicker.hidden = !view.kicker && !view.pos
  kickerText.textContent = view.kicker || 'Плейлист'
  pos.hidden = !view.pos
  pos.textContent = view.pos || ''
  spinner.hidden = !view.spinner
  title.hidden = !view.title
  title.textContent = view.title || ''
  name.hidden = !view.name
  name.textContent = view.name || ''
  sub.hidden = !view.sub && !view.subHtml
  if (view.subHtml) sub.innerHTML = view.subHtml
  else sub.textContent = view.sub || ''
  error.hidden = !view.error
  error.textContent = view.error || ''
  actions.replaceChildren()
  for (const action of view.actions || []) {
    const button = el('button', action.kind || '', action.label)
    button.type = 'button'
    button.addEventListener('click', () => {
      button.blur()
      try { action.onClick() } catch {}
    })
    actions.appendChild(button)
  }
}

function stopFromOverlay () {
  clearOverlayTimer()
  advancing = false
  ipcRenderer.invoke('playlist:stop').catch(() => {})
}

function stayOnVideo () {
  hideOverlay()
  refreshPlaylistUi().catch(() => {})
}

function positionLabel (info) {
  if (!info || info.index < 0 || !info.total) return ''
  return `${info.index + 1} из ${info.total}`
}

function showCountdown (info) {
  lastTotal = info.total
  overlayInfo = info
  remaining = Math.max(0, Math.round(Number(info.delaySec) || 0))
  if (remaining <= 0) {
    runAdvance()
    return
  }
  const paint = () => {
    renderOverlay('countdown', {
      kicker: info.mode === 'playlist' ? 'Плейлист · Далее' : 'Далее',
      pos: positionLabel(info),
      title: info.next?.kind === 'file' ? 'Следующий файл' : 'Следующий торрент',
      name: info.next.title,
      subHtml: `Запустится автоматически через <b>${remaining}</b> с`,
      actions: [
        { label: 'Смотреть сейчас', kind: 'primary', onClick: () => runAdvance() },
        { label: 'Остаться на этом видео', onClick: stayOnVideo },
        { label: 'Остановить плейлист', kind: 'danger', onClick: stopFromOverlay }
      ]
    })
  }
  paint()
  overlayTimer = setInterval(() => {
    remaining -= 1
    if (remaining <= 0) {
      clearOverlayTimer()
      runAdvance()
      return
    }
    if (ui && ui.sub) ui.sub.innerHTML = `Запустится автоматически через <b>${remaining}</b> с`
  }, 1000)
}

function showManualNext (info) {
  lastTotal = info.total
  overlayInfo = info
  renderOverlay('manual', {
    kicker: info.mode === 'playlist' ? 'Плейлист · Далее' : 'Далее',
    pos: positionLabel(info),
    title: info.next?.kind === 'file' ? 'Следующий файл' : 'Следующий торрент',
    name: info.next.title,
    sub: 'Автопереход выключен — запустите следующий элемент вручную.',
    actions: [
      { label: 'Смотреть следующий', kind: 'primary', onClick: () => runAdvance() },
      { label: 'Остаться на этом видео', onClick: stayOnVideo },
      { label: 'Остановить плейлист', kind: 'danger', onClick: stopFromOverlay }
    ]
  })
}

function showLoading (text, name) {
  renderOverlay('loading', {
    kicker: 'Плейлист',
    spinner: true,
    title: text,
    name: name || '',
    sub: 'Получаю метаданные торрента и первые куски в буфер…',
    actions: [
      { label: 'Остановить плейлист', kind: 'danger', onClick: stopFromOverlay }
    ]
  })
}

function showError (result) {
  const title = result?.title || ''
  const info = overlayInfo
  renderOverlay('error', {
    kicker: 'Плейлист · Ошибка',
    pos: info ? positionLabel(info) : '',
    title: title ? `Не удалось запустить: ${title}` : 'Не удалось запустить элемент плейлиста',
    sub: 'Можно повторить попытку или пропустить этот торрент.',
    error: result?.error || 'Неизвестная ошибка',
    actions: [
      { label: 'Повторить', kind: 'primary', onClick: () => runRetry() },
      { label: 'Пропустить', onClick: () => runAdvance() },
      { label: 'Остановить плейлист', kind: 'danger', onClick: stopFromOverlay }
    ]
  })
}

function showFinished (info, detail = '') {
  clearOverlayTimer()
  overlayInfo = info
  const total = Number(info?.total ?? lastTotal) || playlistInfo?.total || 0
  renderOverlay('finished', {
    kicker: 'Плейлист',
    title: 'Плейлист завершён',
    name: '',
    sub: detail || (total ? `Пройдено элементов: ${total}.` : 'Все элементы плейлиста пройдены.'),
    error: info?.error && info.exhausted ? info.error : '',
    actions: [
      { label: 'Запустить заново', kind: 'primary', onClick: () => runRestart() },
      { label: 'Остановить и вернуться', kind: 'danger', onClick: stopFromOverlay }
    ]
  })
}

function reportResult (result) {
  advancing = false
  if (!result) {
    showError({ error: 'Приложение не ответило' })
    return
  }
  if (result.ok) {
    // A file switch happens inside the same player page; hide the shell
    // overlay and let the engine prepare the next file in this torrent.
    if (result.fileSwitch) {
      hideOverlay()
      refreshPlaylistUi().catch(() => {})
    }
    return
  }
  if (result.exhausted) {
    showFinished(result)
    return
  }
  showError(result)
}

async function runAdvance () {
  if (advancing) return
  advancing = true
  clearOverlayTimer()
  const nextTitle = overlayInfo?.next?.title || playlistInfo?.nextTitle || ''
  showLoading('Запускаю следующий торрент…', nextTitle)
  reportResult(await invoke('playlist:advance'))
}

async function runRetry () {
  if (advancing) return
  advancing = true
  clearOverlayTimer()
  showLoading('Повторяю попытку…', overlayInfo?.next?.title || '')
  reportResult(await invoke('playlist:retry'))
}

async function runRestart () {
  if (advancing) return
  advancing = true
  clearOverlayTimer()
  showLoading('Запускаю плейлист заново…')
  reportResult(await invoke('playlist:restart'))
}

function manualNext () {
  if (advancing) return
  if ((overlayMode === 'countdown' || overlayMode === 'manual' || overlayMode === 'error') && ui && !ui.overlay.hidden) {
    runAdvance()
    return
  }
  if (!playlistInfo || playlistInfo.mode !== 'playlist') return
  runAdvance()
}

async function onEnded () {
  if (advancing) return
  // playlist:ended also leaves the compact mini player in the main process,
  // so the countdown overlay is shown in the restored window.
  const info = await invoke('playlist:ended')
  if (!info || (!info.next && info.mode !== 'playlist')) return
  lastTotal = info.total
  overlayInfo = info
  if (overlayMode !== 'idle' && ui && !ui.overlay.hidden) return
  if (info.next) {
    if (info.autoNext) showCountdown(info)
    else showManualNext(info)
  } else {
    showFinished(info)
  }
}

document.addEventListener('torplayer-ended', () => { onEnded() })

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', initUi, { once: true })
} else {
  initUi()
}
