'use strict'

/*
 * Self-updater for the portable torplayer.exe.
 *
 * The portable build wraps the Electron app in an NSIS stub that extracts into
 * %LOCALAPPDATA%\TorPlayer\app, sets PORTABLE_EXECUTABLE_FILE to the stub path
 * and waits for the app to exit. Updates are published as GitHub releases of
 * the public repository together with a latest.json:
 *
 *   { version, tag, publishedAt, notes, asset, size, sha256, url }
 *
 * The updater checks latest.json, downloads the new exe on demand and verifies
 * its size and SHA-256. Windows refuses to rename the running portable stub
 * (EBUSY) and Electron terminates its direct child processes on quit, so the
 * file swap is done by a hidden PowerShell helper started through a detached
 * cmd.exe launcher (survives the app exit): it waits for the old app and its
 * stub to exit, moves torplayer.exe aside to torplayer.exe.old, puts the
 * verified torplayer.exe in place, starts it and removes the .old file. The
 * app only quits; if the swap cannot be done the old exe stays in place and the
 * verified download is reused on the next attempt.
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')

const REPO = 'nixikon/torplayer'
const DEFAULT_LATEST_URL = `https://github.com/${REPO}/releases/latest/download/latest.json`
const CHECK_TIMEOUT_MS = 15000
const STALL_TIMEOUT_MS = 45000
const AUTO_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
const AUTO_CHECK_DELAY_MS = 2500
const PROGRESS_EMIT_MS = 150
const MAX_UPDATE_BYTES = 1024 ** 3
const PS_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

// ASCII only: Windows PowerShell 5.1 reads BOM-less .ps1 files as ANSI.
const APPLY_SCRIPT = String.raw`param(
  [Parameter(Mandatory = $true)][string]$Target,
  [Parameter(Mandatory = $true)][string]$Update,
  [Parameter(Mandatory = $true)][string]$Old,
  [int]$AppPid = 0,
  [int]$StubPid = 0,
  [string]$LogFile = '',
  [switch]$NoStart
)
$ErrorActionPreference = 'Continue'
function Write-Log([string]$Message) {
  if (-not $LogFile) { return }
  try { Add-Content -LiteralPath $LogFile -Value ("{0} {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message) -Encoding UTF8 } catch {}
}
Write-Log "apply started: target=$Target appPid=$AppPid stubPid=$StubPid"
foreach ($procId in @($AppPid, $StubPid)) {
  if ($procId -le 0) { continue }
  try {
    $proc = Get-Process -Id $procId -ErrorAction Stop
    [void]$proc.WaitForExit(30000)
  } catch {}
}
Start-Sleep -Milliseconds 400
$moved = $false
$lastError = ''
for ($i = 0; $i -lt 120; $i++) {
  try {
    if (Test-Path -LiteralPath $Old) { Remove-Item -LiteralPath $Old -Force -ErrorAction Stop }
    Move-Item -LiteralPath $Target -Destination $Old -Force -ErrorAction Stop
    $moved = $true
    break
  } catch {
    $lastError = $_.Exception.Message
    Start-Sleep -Milliseconds 500
  }
}
if (-not $moved) {
  Write-Log "failed to move old exe aside: $lastError"
  exit 1
}
Write-Log 'old exe moved aside'
try {
  Move-Item -LiteralPath $Update -Destination $Target -Force -ErrorAction Stop
  Write-Log 'new exe placed'
} catch {
  Write-Log ("failed to place new exe: " + $_.Exception.Message)
  try {
    Move-Item -LiteralPath $Old -Destination $Target -Force -ErrorAction Stop
    Write-Log 'rolled back to old exe'
  } catch {
    Write-Log ("rollback failed: " + $_.Exception.Message)
  }
  exit 2
}
if (-not $NoStart) {
  $started = $false
  for ($i = 0; $i -lt 20; $i++) {
    try {
      Start-Process -FilePath $Target -WorkingDirectory (Split-Path -Parent $Target) -ErrorAction Stop
      $started = $true
      break
    } catch {
      Start-Sleep -Milliseconds 500
    }
  }
  if ($started) { Write-Log 'new exe started' } else { Write-Log 'failed to start new exe automatically' }
}
for ($i = 0; $i -lt 40; $i++) {
  try {
    if (Test-Path -LiteralPath $Old) { Remove-Item -LiteralPath $Old -Force -ErrorAction Stop }
    break
  } catch {
    Start-Sleep -Milliseconds 500
  }
}
Write-Log 'done'
`

// ---------------------------------------------------------------------------
// Process helpers (used by --wait-pid before the single-instance lock)
// ---------------------------------------------------------------------------

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4))

function sleepSync (ms) {
  Atomics.wait(sleepBuffer, 0, 0, Math.max(1, Math.round(ms)))
}

function isProcessAlive (pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err && err.code === 'EPERM'
  }
}

/** Blocks until `pid` exits or `timeoutMs` elapses. Returns true if it exited. */
function waitForProcessExit (pid, timeoutMs = 15000) {
  if (!Number.isInteger(pid) || pid <= 0) return true
  const deadline = Date.now() + timeoutMs
  while (isProcessAlive(pid)) {
    if (Date.now() >= deadline) return false
    sleepSync(120)
  }
  return true
}

// ---------------------------------------------------------------------------
// Versions & latest.json
// ---------------------------------------------------------------------------

function parseVersion (value) {
  const clean = String(value || '').trim().replace(/^v/i, '')
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(clean)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] || ''
  }
}

/** Returns 1 if a > b, -1 if a < b, 0 if equal/incomparable. */
function compareVersions (a, b) {
  const va = parseVersion(a)
  const vb = parseVersion(b)
  if (!va || !vb) return 0
  for (const key of ['major', 'minor', 'patch']) {
    if (va[key] !== vb[key]) return va[key] > vb[key] ? 1 : -1
  }
  if (va.pre === vb.pre) return 0
  if (!va.pre) return 1
  if (!vb.pre) return -1
  return va.pre > vb.pre ? 1 : -1
}

function isNewerVersion (candidate, current) {
  return compareVersions(candidate, current) > 0
}

/**
 * Validates a parsed latest.json and returns a normalized update descriptor.
 * Throws an Error with a user-facing message when the data is unusable.
 */
function parseLatest (data, { baseUrl } = {}) {
  if (!data || typeof data !== 'object') throw new Error('Некорректный ответ сервера обновлений')
  const version = String(data.version || '').trim().replace(/^v/i, '')
  if (!parseVersion(version)) throw new Error('В latest.json не указана корректная версия')
  const sha256 = String(data.sha256 || '').trim().toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('В latest.json нет контрольной суммы SHA-256')
  const size = Number(data.size)
  if (!Number.isFinite(size) || size <= 0 || size > MAX_UPDATE_BYTES) {
    throw new Error('В latest.json указан некорректный размер файла')
  }
  let url
  try {
    const raw = String(data.url || data.asset || '')
    if (!raw) throw new Error('empty')
    url = new URL(raw, baseUrl || undefined)
  } catch {
    throw new Error('В latest.json не указана ссылка на файл обновления')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Ссылка на обновление должна вести на https')
  }
  return {
    version,
    tag: String(data.tag || `v${version}`),
    publishedAt: String(data.publishedAt || ''),
    notes: String(data.notes || '').slice(0, 8000),
    asset: String(data.asset || 'torplayer.exe'),
    size: Math.round(size),
    sha256,
    url: url.toString()
  }
}

function sha256File (filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(filePath)
    stream.on('error', reject)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

function describeNetError (err) {
  const text = String(err?.message || err || '')
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError' || /abort|timeout/i.test(text)) {
    return 'Сервер обновлений не отвечает'
  }
  if (/fetch failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|network/i.test(text)) {
    return 'Нет связи с сервером обновлений'
  }
  return text || 'Неизвестная ошибка'
}

// ---------------------------------------------------------------------------
// Updater
// ---------------------------------------------------------------------------

class Updater {
  constructor (options = {}) {
    this.version = options.version || '0.0.0'
    this.portableExe = options.portableExe ? path.resolve(options.portableExe) : ''
    this.fetchFn = options.fetchFn || globalThis.fetch
    this.logFile = options.logFile || ''
    this.log = typeof options.log === 'function' ? options.log : () => {}
    this.onState = typeof options.onState === 'function' ? options.onState : () => {}
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.spawnFn = options.spawnFn || spawn
    this.updateDir = options.updateDir || path.join(os.tmpdir(), 'TorPlayerUpdate')
    this.latestUrl = options.latestUrl || process.env.TORPLAYER_UPDATE_URL || DEFAULT_LATEST_URL
    this.checkTimeoutMs = options.checkTimeoutMs || CHECK_TIMEOUT_MS
    this.stallTimeoutMs = options.stallTimeoutMs || STALL_TIMEOUT_MS

    this.latest = null
    this.abort = null
    this.startupTimer = null
    this.intervalTimer = null
    this.cleanupTimers = []
    this.state = {
      status: 'idle',
      currentVersion: this.version,
      latestVersion: '',
      tag: '',
      notes: '',
      publishedAt: '',
      size: 0,
      downloaded: 0,
      percent: 0,
      speed: 0,
      error: '',
      checkedAt: 0,
      canSelfUpdate: !!this.portableExe
    }
  }

  snapshot () {
    return { ...this.state }
  }

  _log (message) {
    const line = `${new Date().toISOString()} ${message}`
    try { this.log(line) } catch {}
    if (!this.logFile) return
    try {
      fs.mkdirSync(path.dirname(this.logFile), { recursive: true })
      fs.appendFileSync(this.logFile, line + '\n')
    } catch {}
  }

  _set (patch) {
    this.state = { ...this.state, ...patch }
    try { this.onState(this.snapshot()) } catch {}
  }

  _applyLatestToState (info, extra = {}) {
    this._set({
      latestVersion: info.version,
      tag: info.tag,
      notes: info.notes,
      publishedAt: info.publishedAt,
      size: info.size,
      downloaded: 0,
      percent: 0,
      speed: 0,
      error: '',
      ...extra
    })
  }

  _pendingMetaFile () {
    return path.join(this.updateDir, 'pending.json')
  }

  _pendingExeFile (version) {
    return path.join(this.updateDir, `torplayer-${version}.exe`)
  }

  _partFile () {
    return path.join(this.updateDir, 'download.part')
  }

  _readPending () {
    try {
      const raw = JSON.parse(fs.readFileSync(this._pendingMetaFile(), 'utf8'))
      const info = parseLatest(raw, { baseUrl: this.latestUrl })
      const file = this._pendingExeFile(info.version)
      if (!fs.existsSync(file)) return null
      if (fs.statSync(file).size !== info.size) return null
      return info
    } catch {
      return null
    }
  }

  _clearPending () {
    try { fs.rmSync(this._pendingMetaFile(), { force: true }) } catch {}
    try {
      for (const name of fs.readdirSync(this.updateDir)) {
        if (/^torplayer-.*\.exe$/i.test(name) || name === 'download.part') {
          try { fs.rmSync(path.join(this.updateDir, name), { force: true }) } catch {}
        }
      }
    } catch {}
  }

  _savePending (info) {
    fs.mkdirSync(this.updateDir, { recursive: true })
    const meta = this._pendingMetaFile()
    const tmp = `${meta}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(info, null, 2))
    fs.renameSync(tmp, meta)
  }

  _scheduleExeCleanup () {
    if (!this.portableExe) return
    const stale = [`${this.portableExe}.old`, `${this.portableExe}.update`]
    const attempt = () => {
      let left = false
      for (const file of stale) {
        try {
          if (fs.existsSync(file)) fs.rmSync(file, { force: true })
        } catch {
          left = true
        }
      }
      return !left
    }
    if (attempt()) return
    // The old stub may still be releasing the renamed exe for a few seconds.
    for (const delay of [2000, 5000, 10000]) {
      const timer = setTimeout(() => {
        if (attempt()) {
          for (const other of this.cleanupTimers) clearTimeout(other)
          this.cleanupTimers = []
        }
      }, delay)
      timer.unref?.()
      this.cleanupTimers.push(timer)
    }
  }

  /** Startup: remove leftovers of a previous update and reuse a downloaded file. */
  async init () {
    this._scheduleExeCleanup()
    try {
      if (fs.existsSync(this._partFile())) fs.rmSync(this._partFile(), { force: true })
    } catch {}
    const pendingMetaExists = fs.existsSync(this._pendingMetaFile())
    const pending = pendingMetaExists ? this._readPending() : null
    if (pendingMetaExists && !pending) {
      this._log('[updater] pending update is incomplete or damaged, discarding')
      this._clearPending()
    }
    if (pending) {
      if (isNewerVersion(pending.version, this.version)) {
        try {
          const digest = await sha256File(this._pendingExeFile(pending.version))
          if (digest === pending.sha256) {
            this.latest = pending
            this._applyLatestToState(pending, { status: 'ready', downloaded: pending.size, percent: 100 })
            this._log(`[updater] found downloaded update ${pending.version} in ${this.updateDir}`)
          } else {
            this._log('[updater] pending update failed SHA-256 check, discarding')
            this._clearPending()
          }
        } catch {
          this._clearPending()
        }
      } else {
        this._clearPending()
      }
    }
    this._set({})
    return this.snapshot()
  }

  async check ({ manual = false } = {}) {
    if (['checking', 'downloading', 'applying'].includes(this.state.status)) return this.snapshot()
    const previousStatus = this.state.status
    const previousError = this.state.error
    const hadUpdate = !!this.latest && ['available', 'ready'].includes(previousStatus)
    this._set({ status: 'checking', error: '' })
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.checkTimeoutMs)
    timer.unref?.()
    try {
      const sep = this.latestUrl.includes('?') ? '&' : '?'
      const response = await this.fetchFn(`${this.latestUrl}${sep}t=${this.now()}`, {
        signal: controller.signal,
        redirect: 'follow',
        headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' }
      })
      if (!response.ok) throw new Error(`Сервер обновлений ответил HTTP ${response.status}`)
      const data = await response.json()
      const info = parseLatest(data, { baseUrl: this.latestUrl })
      const checkedAt = this.now()
      if (!isNewerVersion(info.version, this.version)) {
        if (hadUpdate && this.latest && this.latest.version === this.state.latestVersion) {
          // An already downloaded update stays usable even if the release was pulled.
          this._set({ status: 'ready', checkedAt })
        } else {
          this.latest = null
          this._set({
            status: 'up-to-date',
            checkedAt,
            latestVersion: '',
            tag: '',
            notes: '',
            publishedAt: '',
            size: 0,
            downloaded: 0,
            percent: 0,
            speed: 0,
            error: ''
          })
        }
        this._log(`[updater] up to date (${this.version})`)
        return this.snapshot()
      }
      this.latest = info
      const pending = this._readPending()
      const ready = !!(pending && pending.version === info.version && pending.sha256 === info.sha256 &&
        fs.existsSync(this._pendingExeFile(info.version)))
      this._applyLatestToState(info, { status: ready ? 'ready' : 'available', checkedAt, downloaded: ready ? info.size : 0, percent: ready ? 100 : 0 })
      this._log(`[updater] update available: ${this.version} -> ${info.version}`)
      return this.snapshot()
    } catch (err) {
      const message = describeNetError(err)
      this._log(`[updater] check failed: ${message}`)
      if (manual) {
        this._set({ status: 'error', error: message, checkedAt: this.now() })
      } else if (hadUpdate) {
        this._set({ status: previousStatus, error: '' })
      } else {
        this._set({ status: previousError && previousStatus === 'error' ? 'error' : 'idle', error: previousStatus === 'error' ? previousError : '' })
      }
      return this.snapshot()
    } finally {
      clearTimeout(timer)
    }
  }

  async download () {
    if (!this.latest) return this.snapshot()
    if (['downloading', 'applying'].includes(this.state.status)) return this.snapshot()
    const info = this.latest
    // Already downloaded and intact (e.g. a previous apply attempt failed
    // because the exe folder was locked): reuse it instead of re-downloading.
    const existing = this._readPending()
    if (existing && existing.version === info.version && existing.sha256 === info.sha256) {
      try {
        if (await sha256File(this._pendingExeFile(info.version)) === info.sha256) {
          this._applyLatestToState(info, { status: 'ready', downloaded: info.size, percent: 100, speed: 0 })
          return this.snapshot()
        }
      } catch {}
    }
    const part = this._partFile()
    const target = this._pendingExeFile(info.version)
    this._set({ status: 'downloading', downloaded: 0, percent: 0, speed: 0, error: '' })
    this._log(`[updater] downloading ${info.url}`)

    const controller = new AbortController()
    this.abort = controller
    let stallTimer = null
    const armStall = () => {
      clearTimeout(stallTimer)
      stallTimer = setTimeout(() => controller.abort(), this.stallTimeoutMs)
      stallTimer.unref?.()
    }
    let ws = null
    try {
      fs.mkdirSync(this.updateDir, { recursive: true })
      try { fs.rmSync(part, { force: true }) } catch {}
      armStall()
      const response = await this.fetchFn(info.url, { signal: controller.signal, redirect: 'follow' })
      if (!response.ok || !response.body) throw new Error(`Сервер обновлений ответил HTTP ${response.status}`)
      const reader = response.body.getReader()
      const hash = crypto.createHash('sha256')
      ws = fs.createWriteStream(part)
      let received = 0
      const started = this.now()
      let lastEmit = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || !value.byteLength) continue
        armStall()
        received += value.byteLength
        if (received > MAX_UPDATE_BYTES) throw new Error('Файл обновления слишком большой')
        hash.update(value)
        const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
        if (!ws.write(chunk)) {
          await new Promise((resolve, reject) => {
            ws.once('drain', resolve)
            ws.once('error', reject)
          })
        }
        const stamp = this.now()
        if (stamp - lastEmit >= PROGRESS_EMIT_MS) {
          lastEmit = stamp
          const elapsed = Math.max(0.05, (stamp - started) / 1000)
          this._set({
            downloaded: received,
            percent: info.size ? Math.min(100, Math.round((received / info.size) * 1000) / 10) : 0,
            speed: Math.round(received / elapsed)
          })
        }
      }
      await new Promise((resolve, reject) => {
        ws.end((err) => (err ? reject(err) : resolve()))
      })
      ws = null
      clearTimeout(stallTimer)
      const digest = hash.digest('hex')
      if (received !== info.size) {
        throw new Error(`Размер скачанного файла (${received} байт) не совпадает с ожидаемым (${info.size} байт)`)
      }
      if (digest !== info.sha256) {
        throw new Error('Контрольная сумма SHA-256 не совпадает — файл повреждён или подменён')
      }
      try { fs.rmSync(target, { force: true }) } catch {}
      fs.renameSync(part, target)
      for (const name of fs.existsSync(this.updateDir) ? fs.readdirSync(this.updateDir) : []) {
        if (/^torplayer-.*\.exe$/i.test(name) && path.join(this.updateDir, name) !== target) {
          try { fs.rmSync(path.join(this.updateDir, name), { force: true }) } catch {}
        }
      }
      this._savePending(info)
      this._applyLatestToState(info, { status: 'ready', downloaded: info.size, percent: 100, speed: 0 })
      this._log(`[updater] downloaded and verified ${info.version} (${info.size} bytes)`)
      return this.snapshot()
    } catch (err) {
      clearTimeout(stallTimer)
      if (ws) {
        try { ws.destroy() } catch {}
      }
      try { fs.rmSync(part, { force: true }) } catch {}
      const aborted = controller.signal.aborted
      const message = aborted
        ? 'Загрузка обновления прервана'
        : (err?.name === 'AbortError' ? 'Загрузка обновления прервана' : describeNetError(err))
      this._set({ status: 'error', error: message, speed: 0 })
      this._log(`[updater] download failed: ${message}`)
      return this.snapshot()
    } finally {
      if (this.abort === controller) this.abort = null
    }
  }

  cancelDownload () {
    if (this.abort) {
      try { this.abort.abort() } catch {}
    }
  }

  /**
   * Stages the verified update next to the portable exe and starts the hidden
   * PowerShell helper that swaps the exe once this instance has exited.
   * Returns { ok, error }. On success the caller must quit the current app.
   */
  async apply () {
    if (this.state.status !== 'ready' || !this.latest) {
      return { ok: false, error: 'Обновление ещё не скачано' }
    }
    if (!this.portableExe) {
      return { ok: false, error: 'Автообновление работает только в портативной сборке torplayer.exe' }
    }
    if (process.platform !== 'win32') {
      return { ok: false, error: 'Автообновление поддерживается только в Windows' }
    }
    const info = this.latest
    const pending = this._pendingExeFile(info.version)
    const target = this.portableExe
    const staged = `${target}.update`
    const old = `${target}.old`
    const script = path.join(this.updateDir, 'apply-update.ps1')
    const logFile = path.join(this.updateDir, 'apply.log')
    this._set({ status: 'applying', error: '' })
    try {
      if (!fs.existsSync(pending)) throw new Error('Скачанный файл обновления не найден — скачайте обновление заново')
      try { fs.rmSync(staged, { force: true }) } catch {}
      try {
        fs.copyFileSync(pending, staged)
      } catch (err) {
        throw new Error(`Не удалось подготовить обновление рядом с ${target}: ${err?.code === 'EPERM' || err?.code === 'EACCES' ? 'нет прав на запись в папку с приложением' : (err?.message || err)}`, { cause: err })
      }
      const digest = await sha256File(staged)
      if (digest !== info.sha256) throw new Error('Скопированный файл обновления повреждён')
      fs.mkdirSync(this.updateDir, { recursive: true })
      fs.writeFileSync(script, APPLY_SCRIPT, 'utf8')
      try { fs.rmSync(logFile, { force: true }) } catch {}
      const args = [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
        '-File', script,
        '-Target', target,
        '-Update', staged,
        '-Old', old,
        '-AppPid', String(process.pid),
        '-StubPid', String(process.ppid || 0),
        '-LogFile', logFile
      ]
      // cmd.exe launcher: Electron terminates its direct children on quit, so
      // the helper is started via a detached cmd.exe (DETACHED_PROCESS), which
      // survives the exit and runs the hidden PowerShell helper.
      const escapeForBatch = (value) => String(value).replace(/%/g, '%%').replace(/"/g, '""')
      const cmdFile = path.join(this.updateDir, 'run-update.cmd')
      const cmdLine = [`"${escapeForBatch(PS_EXE)}"`, ...args.map((arg) => (/^-[A-Za-z]+$/.test(arg) ? arg : `"${escapeForBatch(arg)}"`))].join(' ')
      fs.writeFileSync(cmdFile, `@echo off\r\n${cmdLine}\r\n`, 'utf8')
      const child = this.spawnFn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', cmdFile], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        cwd: path.dirname(target)
      })
      child?.unref?.()
      this._log(`[updater] apply helper started for ${target} (${info.version})`)
      return { ok: true }
    } catch (err) {
      const message = err?.message || String(err)
      this._log(`[updater] apply failed: ${message}`)
      try { fs.rmSync(staged, { force: true }) } catch {}
      this._set({ status: 'error', error: message })
      return { ok: false, error: message }
    }
  }

  startAutoCheck ({ delayMs = AUTO_CHECK_DELAY_MS, intervalMs = AUTO_CHECK_INTERVAL_MS } = {}) {
    this.stopAutoCheck()
    this.startupTimer = setTimeout(() => { this.check({ manual: false }) }, delayMs)
    this.startupTimer.unref?.()
    this.intervalTimer = setInterval(() => { this.check({ manual: false }) }, intervalMs)
    this.intervalTimer.unref?.()
  }

  stopAutoCheck () {
    if (this.startupTimer) clearTimeout(this.startupTimer)
    if (this.intervalTimer) clearInterval(this.intervalTimer)
    this.startupTimer = null
    this.intervalTimer = null
    for (const timer of this.cleanupTimers) clearTimeout(timer)
    this.cleanupTimers = []
  }
}

module.exports = {
  Updater,
  DEFAULT_LATEST_URL,
  AUTO_CHECK_INTERVAL_MS,
  APPLY_SCRIPT,
  parseVersion,
  compareVersions,
  isNewerVersion,
  parseLatest,
  sha256File,
  waitForProcessExit,
  isProcessAlive,
  sleepSync
}
