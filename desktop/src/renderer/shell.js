'use strict'

const $ = (id) => document.getElementById(id)
const api = window.torplayer

const GIB = 1024 ** 3
const VIDEO_ENCODERS = ['auto', 'nvenc', 'qsv', 'amf', 'libx264']
const RATES = ['0.5', '0.75', '1', '1.25', '1.5', '2']
const PREFS_SECTIONS = ['helper', 'buffer', 'advanced', 'updates', 'about']

let state = null
let pstate = null
let attached = false
let refreshing = false
let uiSynced = false

// Layout flags
let playlistVisible = true
let compact = false
let fullscreen = false
let fsIdle = false
let fsIdleTimer = null

// Playlist UI
let selectedId = null
let searchQuery = ''
let playlistSig = ''
let dragPlaylistId = null
let scrubbing = false
let volDragging = false
let pendingFileValue = null
let pendingFileTimer = null
let resumeChoiceBusy = false

// Dialogs / toasts
let dialogOpen = null
let bufferDirty = false
let advancedDirty = false
let armedTimers = new Map()

// Self-update
let updater = null
let updateActionPending = false

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

function pad2 (n) {
  return String(n).padStart(2, '0')
}

function fmtTime (seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const total = Math.floor(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}:${pad2(m)}:${pad2(s)}`
  return `${m}:${pad2(s)}`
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

function formatGbLabel (gb) {
  return `${Number(gb).toFixed(1).replace(/\.0$/, '')} ГБ`
}

function stateLabel (value) {
  switch (value) {
    case 'adding': return 'Добавляю'
    case 'metadata': return 'Метаданные'
    case 'ready': return 'Готов'
    case 'error': return 'Ошибка'
    default: return value || '—'
  }
}

function peersLabel (count) {
  const n = Math.abs(Number(count) || 0)
  const mod10 = n % 10
  const mod100 = n % 100
  if (mod10 === 1 && mod100 !== 11) return 'пир'
  if (mod10 >= 2 && mod10 <= 4 && !(mod100 >= 12 && mod100 <= 14)) return 'пира'
  return 'пиров'
}

// ---------------------------------------------------------------------------
// Toasts & armed buttons
// ---------------------------------------------------------------------------

function showToast (text, kind = 'info', timeout = 0) {
  if (!text) return
  const box = document.createElement('div')
  box.className = `toast ${kind === 'error' ? 'error' : ''}`
  box.textContent = text
  box.title = 'Нажмите, чтобы скрыть'
  box.addEventListener('click', () => box.remove())
  const stack = $('toasts')
  stack.appendChild(box)
  while (stack.children.length > 4) stack.firstElementChild.remove()
  const ms = timeout || (kind === 'error' ? 12000 : 7000)
  setTimeout(() => { if (box.isConnected) box.remove() }, ms)
}

function armButton (button, armedLabel, onConfirm) {
  if (button.dataset.armed === '1') {
    disarmButton(button)
    onConfirm()
    return
  }
  button.dataset.armed = '1'
  if (!button.dataset.originalText) button.dataset.originalText = button.textContent
  button.textContent = armedLabel
  button.classList.add('armed')
  armedTimers.set(button, setTimeout(() => disarmButton(button), 3500))
}

function disarmButton (button) {
  const timer = armedTimers.get(button)
  if (timer) clearTimeout(timer)
  armedTimers.delete(button)
  if (button.dataset.armed === '1') {
    button.dataset.armed = ''
    button.classList.remove('armed')
    if (button.dataset.originalText) button.textContent = button.dataset.originalText
  }
}

// ---------------------------------------------------------------------------
// Layout: playlist panel, fullscreen, compact, video view bounds
// ---------------------------------------------------------------------------

function reportBounds () {
  const r = $('videoArea').getBoundingClientRect()
  api.setVideoBounds({ x: r.left, y: r.top, width: r.width, height: r.height })
}

// Bounds are read and sent synchronously. When the embedded video view covers
// the whole shell (compact mode, fullscreen with hidden controls) Chromium marks
// the shell page as occluded and stops requestAnimationFrame, so an rAF-based
// update would never be delivered and the view would stay full-size.
function scheduleBounds () {
  reportBounds()
}

function applyLayoutFlags () {
  const app = $('app')
  app.classList.toggle('no-playlist', !playlistVisible)
  app.classList.toggle('fullscreen', fullscreen)
  app.classList.toggle('compact', compact)
  app.classList.toggle('fs-idle', fullscreen && fsIdle)
  $('tbPlaylist').classList.toggle('active', playlistVisible)
  scheduleBounds()
  setTimeout(scheduleBounds, 60)
  setTimeout(scheduleBounds, 250)
}

function clearFsIdleTimer () {
  clearTimeout(fsIdleTimer)
  fsIdleTimer = null
}

function controlsInUse () {
  // Only real ongoing interactions pause the idle timer. Checking focused
  // selects/sliders kept the controls visible forever after one click because
  // focus stayed on them; keyboard use already resets the timer on every key.
  return scrubbing || volDragging
}

function armFsIdleTimer () {
  clearFsIdleTimer()
  fsIdleTimer = setTimeout(() => {
    if (controlsInUse()) {
      armFsIdleTimer()
      return
    }
    setFsIdle(true)
  }, 3000)
}

function setFsIdle (idle, force = false) {
  idle = fullscreen && !!idle
  if (!force && fsIdle === idle) return
  const changed = fsIdle !== idle
  fsIdle = idle
  if (changed) {
    if (idle && document.activeElement instanceof HTMLElement && $('bottomBar').contains(document.activeElement)) {
      document.activeElement.blur()
    }
    applyLayoutFlags()
  }
  api.setFullscreenIdle(fsIdle)
}

function showFsControls () {
  if (!fullscreen) return
  // Always re-send idle=false: the embedded player may have been loaded or
  // toggled into its hidden-cursor state while the shell already shows controls.
  setFsIdle(false, true)
  armFsIdleTimer()
}

function togglePlaylistPanel () {
  playlistVisible = !playlistVisible
  applyLayoutFlags()
  api.setPanelVisible(playlistVisible)
}

function toggleFullscreen () {
  api.toggleFullscreen()
}

function toggleCompact () {
  api.toggleCompact()
}

// ---------------------------------------------------------------------------
// Player transport
// ---------------------------------------------------------------------------

function cmd (name, value) {
  if (!attached) return
  api.playerCommand(name, value)
}

function syncSelect (select, options, value, disabled) {
  const sig = JSON.stringify([options, disabled])
  if (select.dataset.sig !== sig) {
    select.dataset.sig = sig
    select.replaceChildren()
    for (const opt of options) {
      const option = document.createElement('option')
      option.value = String(opt.value)
      option.textContent = opt.text
      select.appendChild(option)
    }
    select.disabled = !!disabled
  }
  const has = options.some(opt => String(opt.value) === String(value))
  if (has && select.value !== String(value)) select.value = String(value)
  else if (!options.length && select.value !== '') select.value = ''
}

function renderTransport () {
  const s = state
  const p = attached ? pstate : null
  const hasPlaylist = !!(s && s.playlist.total > 0)
  const canPlay = attached || hasPlaylist
  const showPause = !!(p && !p.paused && !p.ended)

  $('btnPlayBottom').disabled = !canPlay
  // Toggle persistent SVG children instead of replacing innerHTML. Player
  // snapshots arrive several times per second while playing; rebuilding the
  // icon under the cursor between mousedown and mouseup swallowed clicks.
  $('btnPlayBottom').classList.toggle('playing', showPause)
  $('btnBack').disabled = !attached
  $('btnFwd').disabled = !attached
  $('btnNextBottom').disabled = !(attached && s && s.mode === 'playlist')
  $('btnStopBottom').disabled = !attached
  $('btnMute').disabled = !p
  $('btnLeveler').disabled = !p
  $('btnLeveler').classList.toggle('active', !!(p && p.leveler))
  $('vol').disabled = !p
  $('seekWrap').classList.toggle('disabled', !p)
  $('seek').disabled = !p

  const dur = p ? Number(p.duration) || 0 : 0
  const cur = p ? Number(p.currentTime) || 0 : 0
  $('durTime').textContent = fmtTime(dur)
  if (!scrubbing) {
    const value = dur > 0 ? Math.min(dur, cur) : 0
    $('seek').max = dur > 0 ? String(dur) : '100'
    $('seek').value = String(value)
    $('curTime').textContent = fmtTime(cur)
    const played = dur > 0 ? (value / dur) * 100 : 0
    const buffered = Math.max(played, p ? Number(p.bufferedPercent) || 0 : 0)
    $('seekWrap').style.setProperty('--pct', played.toFixed(2))
    $('seekWrap').style.setProperty('--buf', buffered.toFixed(2))
  }

  const vol = p ? (p.muted ? 0 : Number(p.volume)) : 1
  // Only skip updates while the user is actually dragging the slider. Checking
  // activeElement instead left the thumb frozen after the first click whenever
  // volume changed from the keyboard, wheel, mute button or fullscreen controls.
  if (!volDragging) $('vol').value = String(vol)
  $('volLabel').textContent = `${Math.round(vol * 100)}%`
  $('btnMute').classList.toggle('muted', !!(p && (p.muted || vol === 0)))

  const emptyOptions = [{ value: '', text: '—' }]
  const fileOptions = p && Array.isArray(p.fileOptions) ? p.fileOptions : []
  const multipleFiles = fileOptions.length > 1
  $('selFileField').hidden = !multipleFiles
  if (pendingFileValue !== null && p && String(p.fileValue) === String(pendingFileValue)) {
    clearTimeout(pendingFileTimer)
    pendingFileTimer = null
    pendingFileValue = null
  }
  if (multipleFiles) {
    const fileValue = pendingFileValue !== null ? pendingFileValue : (p ? p.fileValue : '')
    const selected = fileOptions.find(opt => String(opt.value) === String(fileValue))
    const label = selected ? selected.text : 'Выбрать файл…'
    if ($('selFileLabel').textContent !== label) $('selFileLabel').textContent = label
    $('selFileBtn').disabled = !!p.fileDisabled
    $('selFileBtn').title = selected ? selected.text : 'Выбрать файл в торренте'
  } else {
    $('selFileBtn').disabled = true
    $('selFileLabel').textContent = 'Файл'
    $('selFileBtn').title = ''
  }
  syncSelect($('selAudio'), p && p.audioOptions.length ? p.audioOptions : emptyOptions, p ? p.audioValue : '', !p || p.audioDisabled)
  syncSelect($('selSub'), p && p.subOptions.length ? p.subOptions : emptyOptions, p ? p.subValue : '', !p || p.subDisabled)
  syncSelect($('selRate'), RATES.map(rate => ({ value: rate, text: `${rate}×` })), p ? p.rate : '1', !p)
}

function renderStatus () {
  const s = state
  const dot = $('stDot')
  const main = $('stMain')
  const right = $('stRight')
  if (!s) {
    dot.className = 'st-dot busy'
    main.textContent = 'Подключение к helper…'
    right.textContent = ''
    return
  }
  const online = !!s.helper.online
  dot.className = `st-dot ${online ? 'on' : 'off'}`
  let text
  const active = s.active
  if (!online) {
    text = s.helper.error
      ? `Helper не запущен: ${s.helper.error}`
      : 'Helper не запущен — «Настройки → Helper» или запуск воспроизведения поднимут его'
  } else if (s.playing && active) {
    const pos = s.mode === 'playlist' && s.playlist.activeIndex >= 0
      ? ` · плейлист ${s.playlist.activeIndex + 1}/${s.playlist.total}`
      : ''
    const paused = attached && pstate && pstate.paused && !pstate.ended ? ' · пауза' : ''
    text = `${active.name || active.infoHash || 'Торрент'} — ${stateLabel(active.state)}${pos}${paused}`
    if (active.error) text += ` · ${active.error}`
  } else if (s.playing) {
    text = s.mode === 'single' ? 'Воспроизведение' : 'Плейлист'
  } else if (s.playlist.total > 0) {
    text = `Готов · в плейлисте ${s.playlist.total}`
  } else {
    text = `Готов · helper :${s.helper.port}`
  }
  main.textContent = text
  main.title = text

  if (online) {
    const stats = s.stats || {}
    const buf = s.buffer || {}
    const parts = []
    if (active) {
      parts.push(`${stats.peers || 0} ${peersLabel(stats.peers)}`)
      parts.push(`↓ ${formatSpeed(stats.downloadSpeed || 0)}`)
      const used = stats.buffer?.bytes || 0
      const limit = stats.bufferLimit || buf.effectiveBytes || s.settings?.bufferLimitBytes || 0
      parts.push(`буфер ${formatBytes(used)} / ${formatBytes(limit)}`)
      if (pstate?.mode) parts.push(pstate.mode)
    } else {
      parts.push(`буфер ${formatBytes(buf.effectiveBytes || 0)}${buf.mode === 'dynamic' ? ' · динам.' : ''}`)
    }
    right.textContent = parts.join(' · ')
  } else {
    right.textContent = ''
  }
}

// ---------------------------------------------------------------------------
// Playback actions
// ---------------------------------------------------------------------------

async function playFrom (index) {
  const res = await api.playPlaylist(index)
  if (!res.ok) showToast(res.error || 'Не удалось запустить элемент плейлиста', 'error')
  refresh()
}

function playSelected () {
  if (!state) return
  const sel = state.playlist.items.find(item => item.id === selectedId)
  if (sel) playFrom(sel.index)
}

function playSmart () {
  if (attached) {
    cmd('play-pause')
    return
  }
  if (!state || state.playlist.total === 0) return
  const sel = state.playlist.items.find(item => item.id === selectedId)
  playFrom(sel ? sel.index : 0)
}

async function stopPlayback () {
  await api.stop()
  refresh()
}

function selectItem (id) {
  selectedId = id
  $('plList').focus({ preventScroll: true })
  if (state) renderPlaylist(state)
}

async function removeSelected () {
  if (!selectedId) return
  const id = selectedId
  const res = await api.playlistRemove(id)
  if (!res.ok) showToast(res.error || 'Не удалось удалить элемент', 'error')
  else selectedId = null
  refresh()
}

function clearPlaylistArmed () {
  armButton($('plClear'), 'Точно очистить?', async () => {
    await api.playlistClear()
    selectedId = null
    refresh()
  })
}

// ---------------------------------------------------------------------------
// Playlist rendering & drag reordering
// ---------------------------------------------------------------------------

function clearPlaylistDropMarks () {
  for (const row of $('plList').querySelectorAll('.pl-row.drop-before, .pl-row.drop-after')) {
    row.classList.remove('drop-before', 'drop-after')
  }
}

function markPlaylistDropTarget (row, after) {
  clearPlaylistDropMarks()
  if (row) row.classList.add(after ? 'drop-after' : 'drop-before')
}

async function reorderPlaylistItem (draggedId, targetId, after) {
  if (!state || !draggedId || !targetId || draggedId === targetId) return
  const items = state.playlist.items
  const from = items.findIndex(item => item.id === draggedId)
  const target = items.findIndex(item => item.id === targetId)
  if (from < 0 || target < 0) return
  const finalIndex = after
    ? target + 1 - (from < target ? 1 : 0)
    : target - (from < target ? 1 : 0)
  const delta = finalIndex - from
  if (!delta) return
  const res = await api.playlistMove(draggedId, delta)
  if (!res.ok) showToast(res.error || 'Не удалось переместить элемент', 'error')
  refresh()
}

function renderPlaylist (s) {
  const pl = s.playlist
  $('plCount').textContent = String(pl.total)
  const items = pl.items
  const q = searchQuery.trim().toLowerCase()
  const visible = q
    ? items.filter(item => item.name.toLowerCase().includes(q) || (item.kind === 'magnet' ? 'magnet' : '.torrent').includes(q))
    : items
  if (selectedId && !items.some(item => item.id === selectedId)) selectedId = null

  const sig = JSON.stringify([
    items.map(item => [item.id, item.name, item.status, item.error, item.index]),
    pl.activeId, pl.activeIndex, pl.nextIndex, pl.mode, pl.total, selectedId, q
  ])
  if (sig !== playlistSig) {
    playlistSig = sig
    const list = $('plList')
    list.replaceChildren()
    for (const item of visible) {
      const isActive = pl.mode === 'playlist' && pl.activeId === item.id && item.status === 'playing'
      const isNext = pl.mode === 'playlist' && pl.activeIndex >= 0 && item.index === pl.nextIndex
      const row = document.createElement('div')
      row.className = 'pl-row'
      row.dataset.id = item.id
      row.draggable = true
      if (isActive) row.classList.add('playing')
      else if (isNext) row.classList.add('next')
      if (item.status === 'done') row.classList.add('done')
      if (item.status === 'error') row.classList.add('error')
      if (item.id === selectedId) row.classList.add('selected')

      const num = document.createElement('span')
      num.className = 'pl-num'
      num.textContent = isActive ? '▶' : String(item.index + 1)

      const wrap = document.createElement('div')
      wrap.className = 'pl-name-wrap'
      const name = document.createElement('div')
      name.className = 'pl-name'
      name.textContent = item.name
      name.title = item.name
      wrap.appendChild(name)
      if (item.error) {
        const err = document.createElement('div')
        err.className = 'pl-err'
        err.textContent = item.error
        err.title = item.error
        wrap.appendChild(err)
      }

      const meta = document.createElement('span')
      meta.className = 'pl-meta'
      const flags = [item.kind === 'magnet' ? 'magnet' : '.torrent']
      if (isActive) flags.push('играет')
      else if (isNext) flags.push('следующий')
      else if (item.status === 'done') flags.push('просмотрен')
      else if (item.status === 'error') flags.push('ошибка')
      meta.textContent = flags.join(' · ')

      row.append(num, wrap, meta)
      row.addEventListener('click', () => selectItem(item.id))
      row.addEventListener('dblclick', () => playFrom(item.index))
      list.appendChild(row)
    }
    $('plEmpty').hidden = items.length > 0
  }

  $('plClear').disabled = pl.total === 0 && !s.playing

  const autoNext = $('optAutoNext')
  if (document.activeElement !== autoNext) autoNext.checked = !!pl.autoNext
  const autoSkip = $('optAutoSkip')
  if (document.activeElement !== autoSkip) autoSkip.checked = !!pl.autoSkip
  const persist = $('optPersist')
  if (document.activeElement !== persist) persist.checked = !!pl.persistPlaylist
  const delay = $('optDelay')
  if (document.activeElement !== delay) delay.value = String(pl.delaySec)
}

// ---------------------------------------------------------------------------
// Settings (preferences) rendering & actions
// ---------------------------------------------------------------------------

function refreshBufferLabels () {
  const gb = Number($('bufferRange').value) || 3
  $('bufferValue').textContent = $('dynamicBuffer').checked ? '1–8 ГБ' : formatGbLabel(gb)
  $('bufferRange').disabled = $('dynamicBuffer').checked
}

function renderBufferSettings (s) {
  const settings = s.settings || { bufferMode: 'fixed', bufferLimitBytes: 3 * GIB }
  const mode = settings.bufferMode === 'dynamic' ? 'dynamic' : 'fixed'
  const gb = Math.min(5, Math.max(1, (Number(settings.bufferLimitBytes) || 3 * GIB) / GIB))
  if (!bufferDirty) {
    $('bufferRange').value = String(gb)
    $('dynamicBuffer').checked = mode === 'dynamic'
  }
  refreshBufferLabels()
  const dynamic = $('dynamicBuffer').checked
  let hint = dynamic
    ? 'Лимит подстраивается под свободную RAM: от 1 до 8 ГБ. Helper всегда оставляет резерв для системы.'
    : 'Фиксированный лимит от 1 до 5 ГБ. Если свободной RAM меньше, helper временно снизит его для безопасности.'
  const buf = s.helper.online ? s.buffer : null
  if (buf?.warning) hint += ` ${buf.warning}`
  $('bufferHint').textContent = hint
  if (buf) {
    $('bufferEffective').textContent = formatBytes(buf.effectiveBytes)
    $('bufferFree').textContent = formatBytes(buf.freeBytes)
    $('bufferReserve').textContent = formatBytes(buf.reserveBytes)
    $('bufferMode').textContent = buf.mode === 'dynamic' ? 'динамический' : 'фиксированный'
  } else {
    $('bufferEffective').textContent = `${formatGbLabel(gb)} (настройка)`
    $('bufferFree').textContent = '—'
    $('bufferReserve').textContent = '—'
    $('bufferMode').textContent = dynamic ? 'динамический' : 'фиксированный'
  }
}

function renderSettings (s) {
  if (!s) return
  const online = !!s.helper.online
  $('helperDot').className = `dot ${online ? 'on' : 'off'}`
  $('helperStatus2').textContent = online ? `Helper работает (:${s.helper.port})` : 'Helper не запущен'
  $('helperPort').textContent = online ? String(s.helper.port) : '—'
  $('bufferLimit').textContent = online && s.buffer?.effectiveBytes ? formatBytes(s.buffer.effectiveBytes) : '—'
  $('activeInfo').textContent = s.active
    ? `${s.active.name || s.active.id} (${stateLabel(s.active.state)})`
    : 'нет'
  $('helperOwner').textContent = online
    ? (s.helper.owned ? 'запущен приложением' : 'подключён к запущенному')
    : '—'
  $('helperError').textContent = s.helper.error || s.active?.error || ''
  $('logPath').textContent = s.helper.logFile || '—'
  $('stopHelper').disabled = !online
  $('startHelper').disabled = online
  $('videoEncoder').disabled = !online
  $('uploads').disabled = !online
  $('saveAdvanced').disabled = !online
  if (!advancedDirty) {
    $('videoEncoder').value = VIDEO_ENCODERS.includes(s.settings?.videoEncoder) ? s.settings.videoEncoder : 'auto'
    $('uploads').checked = !!s.settings?.uploads
  }
  $('aboutVersion').textContent = `v${s.version}`
  $('aboutDataDir').textContent = s.appInfo?.dataDir || '—'
  $('aboutLogPath').textContent = s.helper.logFile || '—'
  $('updLogPath').textContent = s.appInfo?.updateLogFile || '—'
  renderBufferSettings(s)
  if (s.updater) renderUpdater(s.updater)
}

function selectPrefsSection (section) {
  if (!PREFS_SECTIONS.includes(section)) section = 'helper'
  for (const btn of $('prefsNav').querySelectorAll('button')) {
    btn.classList.toggle('active', btn.dataset.sec === section)
  }
  for (const name of PREFS_SECTIONS) $('sec-' + name).hidden = name !== section
}

async function startHelperFlow () {
  $('helperError').textContent = ''
  $('helperStatus2').textContent = 'Запускаю helper…'
  const res = await api.helperStart()
  if (!res.ok) {
    $('helperError').textContent = res.error || 'Не удалось запустить helper'
    showToast(res.error || 'Не удалось запустить helper', 'error')
  }
  refresh()
}

// ---------------------------------------------------------------------------
// Self-update UI
// ---------------------------------------------------------------------------

function formatCheckedAt (ts) {
  if (!ts) return '—'
  const d = new Date(Number(ts))
  if (Number.isNaN(d.getTime())) return '—'
  const now = new Date()
  const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  if (d.toDateString() === now.toDateString()) return `сегодня, ${hhmm}`
  return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}, ${hhmm}`
}

function updaterStatusText (u) {
  switch (u.status) {
    case 'checking': return 'Проверка обновлений…'
    case 'up-to-date': return 'Установлена последняя версия'
    case 'available': return `Доступна версия ${u.latestVersion}`
    case 'downloading': return `Скачивание ${Math.round(Number(u.percent) || 0)}%`
    case 'ready': return `Версия ${u.latestVersion} скачана и проверена`
    case 'applying': return 'Установка и перезапуск…'
    case 'error': return u.latestVersion ? 'Ошибка обновления' : 'Не удалось проверить обновления'
    default: return '—'
  }
}

function updaterProgressText (u) {
  if (u.status === 'downloading') {
    const done = formatBytes(Number(u.downloaded) || 0)
    const total = u.size ? ` из ${formatBytes(u.size)}` : ''
    const speed = u.speed ? ` · ${formatSpeed(u.speed)}` : ''
    return `Скачивание… ${Math.round(Number(u.percent) || 0)}% (${done}${total})${speed}`
  }
  if (u.status === 'ready') return `Файл проверен по SHA-256 · ${formatBytes(u.size)} · установлена v${u.currentVersion}`
  if (u.status === 'applying') return 'Файл заменён, приложение перезапускается…'
  if (u.status === 'available') return `Размер: ${formatBytes(u.size)} · установлена v${u.currentVersion}`
  return ''
}

function updaterActionLabel (u) {
  if (u.status === 'downloading') return `Скачивание… ${Math.round(Number(u.percent) || 0)}%`
  if (u.status === 'ready') return 'Перезапустить и обновить'
  if (u.status === 'applying') return 'Перезапуск…'
  if (u.status === 'checking') return 'Проверка…'
  return 'Обновить и перезапустить'
}

function updaterActionDisabled (u) {
  if (['checking', 'downloading', 'applying'].includes(u.status)) return true
  if (u.status === 'ready' && !u.canSelfUpdate) return true
  if (u.status === 'available') return false
  if (u.status === 'error' && u.latestVersion) return false
  return true
}

function renderUpdater (u) {
  if (!u) return
  updater = u
  const known = !!(u.latestVersion && u.latestVersion !== u.currentVersion)
  const active = ['available', 'downloading', 'ready', 'applying'].includes(u.status) || (u.status === 'error' && known)

  // Settings -> Обновления
  $('updCurrent').textContent = `v${u.currentVersion}`
  $('updChecked').textContent = formatCheckedAt(u.checkedAt)
  $('updStatus').textContent = updaterStatusText(u)
  $('updBox').hidden = !known || ['up-to-date'].includes(u.status)
  if (known) {
    $('updBoxTitle').textContent = u.status === 'ready'
      ? `TorPlayer ${u.latestVersion} готов к установке`
      : u.status === 'applying'
        ? `Установка TorPlayer ${u.latestVersion}…`
        : `Доступно обновление TorPlayer ${u.latestVersion}`
    $('updNotes').textContent = u.notes || ''
  }
  const showProgress = ['downloading', 'ready', 'applying'].includes(u.status)
  $('updProgress').hidden = !showProgress
  $('updBar').style.width = `${Math.max(0, Math.min(100, Number(u.percent) || 0))}%`
  $('updLine').textContent = updaterProgressText(u)
  const checkErr = u.status === 'error' && u.error
  $('updError').hidden = !checkErr
  $('updError').textContent = checkErr ? u.error : ''
  $('updHint').hidden = !!known
  const checkBtn = $('updCheck')
  checkBtn.disabled = ['checking', 'downloading', 'applying'].includes(u.status)
  checkBtn.textContent = u.status === 'checking' ? 'Проверяю…' : 'Проверить обновления'
  const actionBtn = $('updAction')
  actionBtn.hidden = !active
  actionBtn.textContent = updaterActionLabel(u)
  actionBtn.disabled = updaterActionDisabled(u)
  actionBtn.title = u.status === 'ready' && !u.canSelfUpdate
    ? 'Установка доступна только в собранной портативной версии torplayer.exe'
    : ''

  // Startup notification dialog
  $('updModalVersion').textContent = known ? `TorPlayer ${u.latestVersion}` : 'TorPlayer'
  $('updModalCurrent').textContent = `установлена v${u.currentVersion}`
  $('updModalNotes').textContent = u.notes || ''
  $('updModalProgress').hidden = !showProgress
  $('updModalBar').style.width = `${Math.max(0, Math.min(100, Number(u.percent) || 0))}%`
  $('updModalStatus').textContent = updaterProgressText(u)
  $('updModalError').hidden = !checkErr
  $('updModalError').textContent = checkErr ? u.error : ''
  const modalBtn = $('updModalAction')
  modalBtn.hidden = !active
  modalBtn.textContent = updaterActionLabel(u)
  modalBtn.disabled = updaterActionDisabled(u)
  modalBtn.title = u.status === 'ready' && !u.canSelfUpdate
    ? 'Установка доступна только в собранной портативной версии torplayer.exe'
    : ''
  $('updModalLater').disabled = u.status === 'applying'
}

function openUpdateDialog () {
  if (!updater || !updater.latestVersion) return
  renderUpdater(updater)
  openDialog('dUpdate')
}

async function runUpdateAction () {
  const u = updater
  if (!u) return
  if (u.status === 'available' || (u.status === 'error' && u.latestVersion)) {
    updateActionPending = true
    if (dialogOpen !== 'dUpdate') openUpdateDialog()
    try {
      const after = await api.updaterDownload()
      if (after) renderUpdater(after)
    } catch (err) {
      updateActionPending = false
      showToast(err.message || 'Не удалось скачать обновление', 'error')
    }
    return
  }
  if (u.status === 'ready') {
    if (!u.canSelfUpdate) {
      updateActionPending = false
      showToast('Установка обновления доступна только в собранной портативной версии torplayer.exe', 'error')
      return
    }
    try {
      const res = await api.updaterApply()
      if (res && !res.ok) {
        updateActionPending = false
        showToast(res.error || 'Не удалось установить обновление', 'error')
      }
    } catch (err) {
      updateActionPending = false
      showToast(err.message || 'Не удалось установить обновление', 'error')
    }
  }
}

async function checkUpdatesManually () {
  try {
    const res = await api.updaterCheck()
    if (res) {
      renderUpdater(res)
      if (res.latestVersion && ['available', 'ready'].includes(res.status)) openUpdateDialog()
    }
  } catch (err) {
    showToast(err.message || 'Не удалось проверить обновления', 'error')
  }
}

// ---------------------------------------------------------------------------
// Rendering entry point
// ---------------------------------------------------------------------------

function renderAll () {
  if (!state) {
    renderTransport()
    renderStatus()
    return
  }
  if (!uiSynced) {
    uiSynced = true
    playlistVisible = state.ui?.playlistVisible !== false
    compact = !!state.ui?.compact
    fullscreen = !!state.ui?.fullscreen
    fsIdle = fullscreen
    applyLayoutFlags()
  }
  renderPlaylist(state)
  renderSettings(state)
  renderTransport()
  renderStatus()
}

async function refresh () {
  if (refreshing) return
  refreshing = true
  try {
    const next = await api.getState()
    if (next) {
      state = next
      renderAll()
    }
  } catch {
    // The next poll will retry.
  } finally {
    refreshing = false
  }
}

// ---------------------------------------------------------------------------
// Dialogs
// ---------------------------------------------------------------------------

function syncModalLayer () {
  // The embedded video is a native layer above the shell DOM; hide it while a
  // modal dialog is open, otherwise it covers the dialog box.
  api.setModalOpen(!!dialogOpen)
}

function openDialog (id) {
  for (const name of ['dMagnet', 'dSettings', 'dUpdate', 'dFiles', 'dResume']) {
    if (name !== id) $(name).hidden = true
  }
  $(id).hidden = false
  dialogOpen = id
  syncModalLayer()
}

function closeDialog (id) {
  if (id) $(id).hidden = true
  if (id === 'dResume' && !resumeChoiceBusy) {
    api.resumeChoice('cancel').catch(() => {})
  }
  if (id === 'dUpdate' && updater?.latestVersion) {
    // "Позже": remember the version for this session; the update stays
    // available in Настройки → Обновления and is offered again next launch.
    updateActionPending = false
    api.updaterDismiss(updater.latestVersion)
  }
  if (!id || dialogOpen === id) dialogOpen = null
  syncModalLayer()
}

function showMagnetError (text) {
  const box = $('magnetError')
  box.hidden = !text
  box.textContent = text || ''
}

function openResumeDialog (info = {}) {
  const position = fmtTime(Number(info.positionSec) || 0)
  $('resumeName').textContent = info.name || 'Торрент'
  $('resumePosition').textContent = position
  $('resumePlay').textContent = `Воспроизвести с ${position}`
  openDialog('dResume')
}

async function resumeChoice (choice) {
  resumeChoiceBusy = true
  try {
    closeDialog('dResume')
  } finally {
    resumeChoiceBusy = false
  }
  let res
  try {
    res = await api.resumeChoice(choice)
  } catch (err) {
    showToast(err.message || 'Не удалось запустить торрент', 'error')
    return
  }
  if (!res || res.canceled || res.ignored) return
  handleResult(res, 'play')
  refresh()
}

function openFilePicker () {
  if (!pstate || !Array.isArray(pstate.fileOptions) || pstate.fileOptions.length <= 1) return
  const list = $('fileList')
  list.replaceChildren()
  const current = pendingFileValue !== null ? pendingFileValue : pstate.fileValue
  for (const opt of pstate.fileOptions) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'file-option'
    btn.dataset.value = String(opt.value)
    const active = String(opt.value) === String(current)
    if (active) btn.classList.add('active')
    const name = document.createElement('span')
    name.className = 'file-option-name'
    name.textContent = opt.text
    btn.appendChild(name)
    if (active) {
      const mark = document.createElement('span')
      mark.className = 'file-option-mark'
      mark.textContent = 'сейчас'
      btn.appendChild(mark)
    }
    btn.addEventListener('click', () => {
      pickFile(String(opt.value))
      closeDialog('dFiles')
    })
    list.appendChild(btn)
  }
  openDialog('dFiles')
}

function pickFile (value) {
  pendingFileValue = value
  clearTimeout(pendingFileTimer)
  pendingFileTimer = setTimeout(() => {
    pendingFileTimer = null
    pendingFileValue = null
    if (state) renderTransport()
  }, 4000)
  cmd('file', value)
  if (state) renderTransport()
  showFsControls()
}

function openMagnetDialog () {
  showMagnetError('')
  openDialog('dMagnet')
  setTimeout(() => $('magnetInput').focus(), 30)
}

function openSettingsDialog (section = 'helper') {
  openDialog('dSettings')
  selectPrefsSection(section)
  renderSettings(state)
}

async function magnetPlay () {
  const value = $('magnetInput').value.trim()
  if (!value) {
    showMagnetError('Вставьте magnet-ссылку')
    $('magnetInput').focus()
    return
  }
  if (!/^magnet:/i.test(value)) {
    showMagnetError('Ссылка должна начинаться с magnet:')
    return
  }
  showMagnetError('')
  $('magnetPlay').disabled = true
  try {
    const res = await api.openMagnet(value)
    if (!res.ok) {
      showMagnetError(res.error || 'Не удалось открыть торрент')
      return
    }
    $('magnetInput').value = ''
    closeDialog('dMagnet')
    refresh()
  } finally {
    $('magnetPlay').disabled = false
  }
}

async function magnetAdd () {
  const value = $('magnetInput').value.trim()
  if (!value) {
    showMagnetError('Вставьте magnet-ссылку')
    $('magnetInput').focus()
    return
  }
  const res = await api.addMagnet(value)
  if (!res.ok) {
    showMagnetError(res.error || 'Не удалось добавить magnet')
    return
  }
  showMagnetError('')
  if (res.duplicate) {
    showToast(`Уже в плейлисте: ${res.name}`, 'info')
  } else {
    showToast(`Добавлено в плейлист: ${res.name} (всего: ${res.total})`, 'info')
    $('magnetInput').value = ''
    closeDialog('dMagnet')
  }
  refresh()
}

function handleResult (res, action, extraErrors = []) {
  if (!res) {
    showToast('Приложение не ответило', 'error')
    return
  }
  if (res.canceled) return
  const errors = [...(res.errors || []), ...extraErrors]
  const parts = []
  if (res.added) parts.push(`добавлено: ${res.added}`)
  if (res.duplicates) parts.push(`уже в плейлисте: ${res.duplicates}`)
  if (errors.length) {
    parts.push(`ошибки: ${errors.slice(0, 3).join('; ')}${errors.length > 3 ? ` (+ ещё ${errors.length - 3})` : ''}`)
  }
  if (res.ok) {
    if (action === 'add') {
      if (parts.length) showToast(`Плейлист — ${parts.join(' · ')}`, errors.length ? 'error' : 'info')
    } else if (res.started) {
      showToast(`Плейлист запущен${parts.length ? ` — ${parts.join(' · ')}` : ''}`, errors.length ? 'error' : 'info')
    } else if (errors.length) {
      showToast(`Ошибки: ${errors.join('; ')}`, 'error')
    }
  } else {
    const text = [res.error, errors.length ? errors.join('; ') : ''].filter(Boolean).join('\n')
    showToast(text || 'Не удалось выполнить действие', 'error')
  }
}

async function pickTorrents (action) {
  let res
  try {
    res = await api.pickTorrents(action)
  } catch (err) {
    showToast(err.message || 'Не удалось открыть диалог выбора файла', 'error')
    return
  }
  handleResult(res, action)
  refresh()
}

// ---------------------------------------------------------------------------
// Drag & drop
// ---------------------------------------------------------------------------

function hasFiles (event) {
  return [...(event.dataTransfer?.types || [])].includes('Files')
}

function hasDraggedText (event) {
  if (dragPlaylistId) return false
  if (event.target instanceof Element && event.target.closest('input, textarea, select')) return false
  const types = [...(event.dataTransfer?.types || [])]
  return types.includes('text/uri-list') || types.includes('text/plain')
}

function hasDropPayload (event) {
  return hasFiles(event) || hasDraggedText(event)
}

function extractMagnets (text) {
  const found = String(text || '').match(/magnet:\?[^\s"'<>]+/gi) || []
  return [...new Set(found)]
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

async function filesToTorrents (files) {
  const torrents = []
  const errors = []
  for (const file of files) {
    try {
      if (file.size > 16 * 1024 * 1024) throw new Error('файл больше 16 МБ')
      torrents.push({ name: file.name, base64: await fileToBase64(file) })
    } catch (err) {
      errors.push(`${file.name}: ${err.message || err}`)
    }
  }
  return { torrents, errors }
}

window.addEventListener('dragenter', (event) => {
  if (!hasDropPayload(event)) return
  event.preventDefault()
  $('dropOverlay').hidden = false
})
window.addEventListener('dragover', (event) => {
  if (!hasDropPayload(event)) return
  event.preventDefault()
  event.dataTransfer.dropEffect = 'copy'
})
window.addEventListener('dragleave', (event) => {
  if (!hasDropPayload(event)) return
  if (event.relatedTarget === null) $('dropOverlay').hidden = true
})
window.addEventListener('drop', async (event) => {
  if (!hasDropPayload(event)) return
  event.preventDefault()
  $('dropOverlay').hidden = true
  const files = [...(event.dataTransfer?.files || [])]
  if (!files.length) {
    const text = event.dataTransfer?.getData('text/uri-list') || event.dataTransfer?.getData('text/plain') || ''
    const magnets = extractMagnets(text)
    if (!magnets.length) return
    const res = await api.addMagnets(magnets)
    handleResult(res, 'add')
    refresh()
    return
  }
  if (files.length > 100) {
    showToast('Слишком много файлов за один раз (максимум 100)', 'error')
    return
  }
  const { torrents, errors } = await filesToTorrents(files)
  if (!torrents.length) {
    showToast(errors.join('\n') || 'Не удалось прочитать файлы', 'error')
    return
  }
  const res = await api.addTorrents(torrents)
  handleResult(res, 'add', errors)
  refresh()
})

// ---------------------------------------------------------------------------
// Main-process events
// ---------------------------------------------------------------------------

api.onState(() => { refresh() })

api.onPlayerAttached(() => {
  attached = true
  pstate = null
  pendingFileValue = null
  clearTimeout(pendingFileTimer)
  pendingFileTimer = null
  $('videoArea').classList.add('playing')
  renderTransport()
  renderStatus()
  scheduleBounds()
})

api.onPlayerDetached(() => {
  attached = false
  pstate = null
  pendingFileValue = null
  clearTimeout(pendingFileTimer)
  pendingFileTimer = null
  scrubbing = false
  $('videoArea').classList.remove('playing')
  $('seekWrap').style.setProperty('--pct', '0')
  $('seekWrap').style.setProperty('--buf', '0')
  renderTransport()
  renderStatus()
  scheduleBounds()
})

api.onPlayerState((snapshot) => {
  pstate = snapshot || null
  renderTransport()
  renderStatus()
})

api.onFullscreen((payload = {}) => {
  fullscreen = !!payload.active
  lastShellPointer = { x: null, y: null }
  if (fullscreen) {
    fsIdle = false
    applyLayoutFlags()
    armFsIdleTimer()
  } else {
    clearFsIdleTimer()
    fsIdle = false
    api.setFullscreenIdle(false)
    applyLayoutFlags()
  }
})

api.onCompact((payload = {}) => {
  compact = !!payload.active
  applyLayoutFlags()
})

api.onRefreshBounds(() => scheduleBounds())

api.onPlaylistVisible((payload = {}) => {
  playlistVisible = !!payload.visible
  applyLayoutFlags()
})

api.onActivity(() => { showFsControls() })

api.onEscape(() => {
  if (dialogOpen) {
    closeDialog(dialogOpen)
    return
  }
  if (fullscreen) toggleFullscreen()
  else if (compact) toggleCompact()
})

api.onDeleteSelected(() => {
  if (dialogOpen || isTypingTarget(document.activeElement)) return
  removeSelected()
})

api.onNotice((payload = {}) => {
  showToast(payload.text || '', payload.kind || 'info')
  refresh()
})

api.onOpenDialog((payload = {}) => {
  if (payload.name === 'magnet') openMagnetDialog()
  else if (payload.name === 'settings') openSettingsDialog('helper')
  else if (payload.name === 'about') openSettingsDialog('about')
  else if (payload.name === 'update') openUpdateDialog()
  else if (payload.name === 'resume') openResumeDialog(payload.resume || {})
})

api.onUpdaterState((snapshot) => {
  if (!snapshot) return
  renderUpdater(snapshot)
  // The user clicked «Обновить и перезапустить»: apply as soon as the
  // download is verified, without a second click.
  if (snapshot.status === 'ready' && updateActionPending) {
    updateActionPending = false
    runUpdateAction()
  } else if (snapshot.status === 'error' && updateActionPending && snapshot.latestVersion) {
    updateActionPending = false
  } else if (snapshot.status === 'up-to-date' && dialogOpen === 'dUpdate') {
    closeDialog('dUpdate')
  }
})

// ---------------------------------------------------------------------------
// Static events
// ---------------------------------------------------------------------------

// Toolbar
$('tbOpenMagnet').addEventListener('click', () => openMagnetDialog())
$('tbOpenTorrent').addEventListener('click', () => { pickTorrents('play') })
$('tbPlaylist').addEventListener('click', () => togglePlaylistPanel())
$('tbCompact').addEventListener('click', () => toggleCompact())
$('tbFullscreen').addEventListener('click', () => toggleFullscreen())
$('tbSettings').addEventListener('click', () => openSettingsDialog('helper'))

$('bottomBar').addEventListener('pointerdown', () => { if (fullscreen) showFsControls() })
$('bottomBar').addEventListener('focusin', () => { if (fullscreen) showFsControls() })

// Bottom transport
$('btnPlayBottom').addEventListener('click', () => playSmart())
$('btnStopBottom').addEventListener('click', () => { stopPlayback() })
$('btnBack').addEventListener('click', () => { cmd('back10'); showFsControls() })
$('btnFwd').addEventListener('click', () => { cmd('fwd10'); showFsControls() })
$('btnNextBottom').addEventListener('click', () => { cmd('next'); showFsControls() })
$('btnMute').addEventListener('click', () => { cmd('mute'); showFsControls() })
$('btnLeveler').addEventListener('click', () => { cmd('leveler'); showFsControls() })

$('seek').addEventListener('input', () => {
  scrubbing = true
  const value = Number($('seek').value) || 0
  $('curTime').textContent = fmtTime(value)
  const dur = pstate ? Number(pstate.duration) || 0 : 0
  const pct = dur > 0 ? (value / dur) * 100 : 0
  $('seekWrap').style.setProperty('--pct', Math.min(100, Math.max(0, pct)).toFixed(2))
})
$('seek').addEventListener('change', () => {
  scrubbing = false
  const value = Number($('seek').value) || 0
  cmd('seek', value)
  showFsControls()
})
$('vol').addEventListener('pointerdown', () => { volDragging = true })
$('vol').addEventListener('input', () => {
  const value = Math.min(3, Math.max(0, Number($('vol').value) || 0))
  $('volLabel').textContent = `${Math.round(value * 100)}%`
  cmd('volume', value)
})
const endVolDrag = () => { volDragging = false }
window.addEventListener('pointerup', endVolDrag)
window.addEventListener('pointercancel', endVolDrag)
$('vol').addEventListener('change', endVolDrag)
$('vol').addEventListener('blur', endVolDrag)
$('selFileBtn').addEventListener('click', () => openFilePicker())
$('selAudio').addEventListener('change', () => { cmd('audio', $('selAudio').value); $('selAudio').blur() })
$('selSub').addEventListener('change', () => { cmd('sub', $('selSub').value); $('selSub').blur() })
$('selRate').addEventListener('change', () => { cmd('rate', $('selRate').value); $('selRate').blur() })

// Playlist panel
$('plSearch').addEventListener('input', () => {
  searchQuery = $('plSearch').value
  if (state) renderPlaylist(state)
})
$('plClear').addEventListener('click', () => clearPlaylistArmed())
const plList = $('plList')
plList.addEventListener('dragstart', (event) => {
  const row = event.target instanceof Element ? event.target.closest('.pl-row') : null
  if (!row) return
  dragPlaylistId = row.dataset.id
  row.classList.add('dragging')
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', dragPlaylistId)
  }
})
plList.addEventListener('dragover', (event) => {
  if (!dragPlaylistId || !event.dataTransfer) return
  const row = event.target instanceof Element ? event.target.closest('.pl-row') : null
  if (row && row.dataset.id === dragPlaylistId) {
    clearPlaylistDropMarks()
    event.preventDefault()
    return
  }
  let target = row
  let after
  if (target) {
    const rect = target.getBoundingClientRect()
    after = event.clientY > rect.top + rect.height / 2
  } else {
    const rows = plList.querySelectorAll('.pl-row:not(.dragging)')
    target = rows[rows.length - 1] || null
    after = true
  }
  if (!target) return
  event.preventDefault()
  event.dataTransfer.dropEffect = 'move'
  markPlaylistDropTarget(target, after)
})
plList.addEventListener('dragleave', (event) => {
  if (!dragPlaylistId) return
  if (!event.relatedTarget || !plList.contains(event.relatedTarget)) clearPlaylistDropMarks()
})
plList.addEventListener('drop', (event) => {
  if (!dragPlaylistId) return
  event.preventDefault()
  const hoverRow = event.target instanceof Element ? event.target.closest('.pl-row') : null
  const draggedId = dragPlaylistId
  if (hoverRow && hoverRow.dataset.id === draggedId) {
    dragPlaylistId = null
    clearPlaylistDropMarks()
    return
  }
  let row = hoverRow
  let after
  if (row) {
    const rect = row.getBoundingClientRect()
    after = event.clientY > rect.top + rect.height / 2
  } else {
    const rows = plList.querySelectorAll('.pl-row:not(.dragging)')
    row = rows[rows.length - 1] || null
    after = true
  }
  dragPlaylistId = null
  clearPlaylistDropMarks()
  if (row) reorderPlaylistItem(draggedId, row.dataset.id, after)
})
plList.addEventListener('dragend', () => {
  dragPlaylistId = null
  clearPlaylistDropMarks()
  for (const row of plList.querySelectorAll('.pl-row.dragging')) row.classList.remove('dragging')
})
$('plList').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && selectedId) {
    event.preventDefault()
    playSelected()
  } else if ((event.key === 'Delete' || event.key === 'Backspace') && selectedId) {
    event.preventDefault()
    removeSelected()
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (!state) return
    const items = state.playlist.items
    if (!items.length) return
    event.preventDefault()
    const cur = items.findIndex(item => item.id === selectedId)
    const next = event.key === 'ArrowDown'
      ? Math.min(items.length - 1, cur + 1)
      : Math.max(0, cur < 0 ? 0 : cur - 1)
    selectedId = items[next].id
    renderPlaylist(state)
    const row = $('plList').querySelector(`[data-id="${items[next].id}"]`)
    if (row) row.scrollIntoView({ block: 'nearest' })
  }
})
$('optAutoNext').addEventListener('change', async () => {
  await api.playlistSettings({ autoNext: $('optAutoNext').checked })
  refresh()
})
$('optAutoSkip').addEventListener('change', async () => {
  await api.playlistSettings({ autoSkip: $('optAutoSkip').checked })
  refresh()
})
$('optPersist').addEventListener('change', async () => {
  await api.playlistSettings({ persistPlaylist: $('optPersist').checked })
  refresh()
})
$('optDelay').addEventListener('change', async () => {
  let value = Math.round(Number($('optDelay').value))
  if (!Number.isFinite(value)) value = 5
  value = Math.min(30, Math.max(0, value))
  $('optDelay').value = String(value)
  await api.playlistSettings({ delaySec: value })
  refresh()
})

// Magnet dialog
$('magnetPaste').addEventListener('click', async () => {
  try {
    const text = String(await api.readClipboard() || '').trim()
    if (!text) {
      showMagnetError('Буфер обмена пуст')
      return
    }
    $('magnetInput').value = text
    $('magnetInput').focus()
    if (!/^magnet:/i.test(text)) showMagnetError('В буфере обмена не magnet-ссылка — проверьте текст в поле выше')
    else showMagnetError('')
  } catch (err) {
    showMagnetError(`Не удалось прочитать буфер обмена: ${err.message || err}`)
  }
})
$('magnetPlay').addEventListener('click', () => { magnetPlay() })
$('magnetAdd').addEventListener('click', () => { magnetAdd() })
$('magnetInput').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault()
    magnetPlay()
  }
})

// Dialogs close buttons / backdrop clicks
for (const btn of document.querySelectorAll('[data-close]')) {
  btn.addEventListener('click', () => closeDialog(btn.dataset.close))
}
for (const id of ['dMagnet', 'dSettings', 'dUpdate', 'dFiles', 'dResume']) {
  $(id).addEventListener('mousedown', (event) => {
    if (event.target === $(id)) closeDialog(id)
  })
}
$('resumePlay').addEventListener('click', () => resumeChoice('resume'))
$('resumeRestart').addEventListener('click', () => resumeChoice('restart'))

// Update dialog & settings section
$('updModalAction').addEventListener('click', () => { runUpdateAction() })
$('updAction').addEventListener('click', () => { runUpdateAction() })
$('updCheck').addEventListener('click', () => { checkUpdatesManually() })

// Preferences navigation & controls
$('prefsNav').addEventListener('click', (event) => {
  const btn = event.target.closest('button[data-sec]')
  if (btn) selectPrefsSection(btn.dataset.sec)
})

$('bufferRange').addEventListener('input', () => {
  bufferDirty = true
  refreshBufferLabels()
})
$('bufferRange').addEventListener('change', () => {
  $('bufferStatus').textContent = 'Нажмите «Сохранить», чтобы применить'
})
$('dynamicBuffer').addEventListener('change', () => {
  bufferDirty = true
  refreshBufferLabels()
  $('bufferStatus').textContent = 'Нажмите «Сохранить», чтобы применить'
})
$('saveBuffer').addEventListener('click', async () => {
  const payload = {
    bufferMode: $('dynamicBuffer').checked ? 'dynamic' : 'fixed',
    bufferLimitBytes: Math.round(Number($('bufferRange').value) * GIB)
  }
  $('saveBuffer').disabled = true
  $('bufferStatus').textContent = 'Сохраняю…'
  try {
    const res = await api.saveBuffer(payload)
    if (!res.ok) {
      $('bufferStatus').textContent = res.error || 'Не удалось сохранить настройки'
      return
    }
    bufferDirty = false
    const applied = Number(res.applied?.effectiveBytes ?? res.applied?.fixedBytes)
    if (payload.bufferMode === 'fixed' && Number.isFinite(applied) && Math.abs(applied - payload.bufferLimitBytes) > 1) {
      $('bufferStatus').textContent = `Helper применил ${formatBytes(applied)} вместо ${formatBytes(payload.bufferLimitBytes)}: свободной RAM меньше лимита`
    } else {
      $('bufferStatus').textContent = payload.bufferMode === 'dynamic'
        ? 'Сохранено: динамический режим'
        : `Сохранено и применено: ${formatBytes(payload.bufferLimitBytes)}`
    }
    refresh()
  } finally {
    $('saveBuffer').disabled = false
  }
})

$('videoEncoder').addEventListener('change', () => {
  advancedDirty = true
  $('advancedStatus').textContent = 'Нажмите «Сохранить», чтобы применить'
})
$('uploads').addEventListener('change', () => {
  advancedDirty = true
  $('advancedStatus').textContent = 'Нажмите «Сохранить», чтобы применить'
})
$('saveAdvanced').addEventListener('click', async () => {
  $('saveAdvanced').disabled = true
  $('advancedStatus').textContent = 'Сохраняю…'
  try {
    const res = await api.saveAdvanced({
      videoEncoder: $('videoEncoder').value,
      uploads: $('uploads').checked
    })
    if (!res.ok) {
      $('advancedStatus').textContent = res.error || 'Не удалось сохранить настройки'
      return
    }
    advancedDirty = false
    $('advancedStatus').textContent = 'Сохранено: кодер применится к новым запускам transcode, раздача — к новым сессиям.'
    refresh()
  } finally {
    $('saveAdvanced').disabled = !(state?.helper.online)
  }
})

$('checkHelper').addEventListener('click', () => refresh())
$('startHelper').addEventListener('click', () => { startHelperFlow() })
$('stopHelper').addEventListener('click', () => {
  armButton($('stopHelper'), 'Точно остановить?', async () => {
    await api.helperStop()
    refresh()
  })
})
$('openLog').addEventListener('click', () => { api.openLog() })
$('openDataDir').addEventListener('click', () => { api.openDataDir() })

// ---------------------------------------------------------------------------
// Keyboard (shell) & idle handling in fullscreen
// ---------------------------------------------------------------------------

function isTypingTarget (target) {
  if (!target) return false
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
}

let lastShellPointer = { x: null, y: null }
window.addEventListener('mousemove', (event) => {
  // Filter synthetic mousemove events Chromium emits at the unchanged cursor
  // position when layout/view bounds change; otherwise the panel reappears
  // immediately after hiding and the cursor never disappears.
  const moved = lastShellPointer.x !== event.clientX || lastShellPointer.y !== event.clientY
  lastShellPointer = { x: event.clientX, y: event.clientY }
  if (!moved) return
  if (fullscreen) {
    if (fsIdle) showFsControls()
    else armFsIdleTimer()
  }
}, { passive: true })

// Mouse wheel: over the time bar it seeks ±10 s, over the volume slider or
// anywhere else in the window it changes volume by ±5% per notch.
let wheelAccum = 0
let wheelAt = 0
window.addEventListener('wheel', (event) => {
  if (dialogOpen || event.ctrlKey) return
  const target = event.target instanceof Element ? event.target : null
  const overSeek = !!(target && target.closest('#seekWrap'))
  const overVolume = !!(target && target.closest('.vol-group'))
  if (!overSeek && !overVolume && target) {
    const list = target.closest('.pl-list')
    if (list && list.scrollHeight > list.clientHeight + 1) return
  }
  if (!attached) return
  if (overSeek && !(pstate && Number(pstate.duration) > 0)) return
  const delta = event.deltaMode === 1 ? event.deltaY * 33 : event.deltaY
  if (!delta) return
  event.preventDefault()
  const now = performance.now()
  if (now - wheelAt > 260) wheelAccum = 0
  wheelAt = now
  wheelAccum += delta
  if (Math.abs(wheelAccum) < 100) return
  // Wheel up (negative deltaY) raises volume / seeks forward; down lowers / back.
  const dir = wheelAccum > 0 ? 1 : -1
  wheelAccum = 0
  if (overSeek) cmd(dir > 0 ? 'back10' : 'fwd10')
  else cmd('volume-step', dir > 0 ? -0.05 : 0.05)
  if (fullscreen) showFsControls()
}, { passive: false })

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (dialogOpen) {
      event.preventDefault()
      closeDialog(dialogOpen)
      return
    }
  }
  if (fullscreen) showFsControls()
  if (event.defaultPrevented) return
  if (dialogOpen) return
  if (isTypingTarget(event.target)) return
  if (event.ctrlKey || event.metaKey || event.altKey) return
  switch (event.code) {
    case 'Space':
      event.preventDefault()
      playSmart()
      break
    case 'ArrowLeft':
      event.preventDefault()
      cmd('back10')
      break
    case 'ArrowRight':
      event.preventDefault()
      cmd('fwd10')
      break
    case 'ArrowUp':
      event.preventDefault()
      cmd('volume-step', 0.05)
      break
    case 'ArrowDown':
      event.preventDefault()
      cmd('volume-step', -0.05)
      break
    case 'KeyM':
      event.preventDefault()
      cmd('mute')
      break
    case 'KeyF':
      event.preventDefault()
      toggleFullscreen()
      break
    case 'KeyP':
      event.preventDefault()
      toggleCompact()
      break
    case 'Delete':
    case 'Backspace':
      if (selectedId) {
        event.preventDefault()
        removeSelected()
      }
      break
    default:
      break
  }
})

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

const videoArea = $('videoArea')
if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(() => scheduleBounds()).observe(videoArea)
}
window.addEventListener('resize', () => scheduleBounds())

applyLayoutFlags()
refresh()
setInterval(() => { if (document.visibilityState === 'visible') refresh() }, 2000)
window.addEventListener('focus', () => refresh())
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refresh()
})
