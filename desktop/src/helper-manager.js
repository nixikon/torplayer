'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')

const paths = require('./paths.js')

const HOST = '127.0.0.1'
const DEFAULT_PORT = 35765
const PORT_COUNT = 20
const HEALTH_TIMEOUT_MS = 900
const START_TIMEOUT_MS = 25000
const REQUEST_TIMEOUT_MS = 30000

function sleep (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Owns the local TorPlayer helper: finds an already running instance (for
 * example one started by the browser extension), starts a bundled one when
 * needed and proxies authenticated API calls.
 */
class HelperManager {
  constructor ({ helperDir, ffmpegDir, resourcesDir, logFile, log = console }) {
    this.helperDir = helperDir
    this.ffmpegDir = ffmpegDir
    this.resourcesDir = resourcesDir
    this.logFile = logFile || paths.helperLogFile()
    this.log = log
    this.info = null
    this.child = null
    this.childExited = false
    this.startedByApp = false
    this.stopping = false
    this._ensurePromise = null
  }

  get owned () {
    return this.startedByApp
  }

  async probeHealth (port, timeout = HEALTH_TIMEOUT_MS) {
    try {
      const response = await fetch(`http://${HOST}:${port}/api/health`, {
        signal: AbortSignal.timeout(timeout),
        cache: 'no-store'
      })
      if (!response.ok) return null
      const data = await response.json()
      return data?.app === 'torplayer-helper' ? data : null
    } catch {
      return null
    }
  }

  async findRunning () {
    // TORPLAYER_PORT shifts the whole range for tests and side-by-side setups,
    // matching the helper's own TORPLAYER_PORT override.
    const envPort = Number(process.env.TORPLAYER_PORT)
    const base = Number.isInteger(envPort) && envPort > 0 && envPort < 65536 ? envPort : DEFAULT_PORT
    const ports = []
    for (let i = 0; i < PORT_COUNT; i++) ports.push(base + i)
    const results = await Promise.all(ports.map(async (port) => ({
      port,
      health: await this.probeHealth(port)
    })))
    return results.find(item => item.health) || null
  }

  readToken () {
    try {
      const raw = JSON.parse(fs.readFileSync(paths.helperConfigFile(), 'utf8'))
      return typeof raw?.token === 'string' ? raw.token : ''
    } catch {
      return ''
    }
  }

  helperIndex () {
    return path.join(this.helperDir, 'src', 'index.js')
  }

  helperModules () {
    return path.join(this.helperDir, 'node_modules', 'webtorrent', 'package.json')
  }

  /**
   * A packaged build may ship its own node.exe next to the helper. Otherwise
   * the Electron binary itself runs as Node via ELECTRON_RUN_AS_NODE, so the
   * app does not need Node.js installed on the PC.
   */
  resolveNode () {
    const bundled = process.env.TORPLAYER_NODE || path.join(this.resourcesDir, 'node', 'node.exe')
    if (fs.existsSync(bundled)) return { exe: bundled, electronAsNode: false }
    return { exe: process.execPath, electronAsNode: true }
  }

  async ensure () {
    if (this.stopping) throw new Error('Helper останавливается…')
    if (this.info) {
      const health = await this.probeHealth(this.info.port)
      if (health) return this.info
      this.info = null
    }
    // An explicit shutdown may have started while the health probe was in
    // flight; never respawn the helper the user just stopped.
    if (this.stopping) throw new Error('Helper останавливается…')
    if (!this._ensurePromise) {
      this._ensurePromise = this._startOrAttach().finally(() => { this._ensurePromise = null })
    }
    return this._ensurePromise
  }

  async _startOrAttach () {
    if (this.stopping) throw new Error('Helper останавливается…')
    const running = await this.findRunning()
    if (running) {
      const token = this.readToken()
      if (!token) {
        throw new Error('Helper уже запущен, но токен не найден в config.json. Перезапустите helper.')
      }
      this.info = { port: running.port, token }
      return this.info
    }

    await this._spawnHelper()
    const deadline = Date.now() + START_TIMEOUT_MS
    while (Date.now() < deadline) {
      const found = await this.findRunning()
      if (found) {
        const token = this.readToken()
        if (token) {
          // Our child may have lost the single-instance lock to a helper
          // started by the browser extension at the same moment.
          if (this.childExited) this.startedByApp = false
          this.info = { port: found.port, token }
          return this.info
        }
      }
      if (this.childExited) {
        // Another instance may have won the lock and be starting right now.
        await sleep(500)
        const again = await this.findRunning()
        if (again) {
          const token = this.readToken()
          if (token) {
            this.startedByApp = false
            this.info = { port: again.port, token }
            return this.info
          }
        }
        throw new Error(`Helper завершился при запуске. См. лог: ${this.logFile}`)
      }
      await sleep(250)
    }
    throw new Error(`Helper не ответил за ${Math.round(START_TIMEOUT_MS / 1000)} с. См. лог: ${this.logFile}`)
  }

  async _spawnHelper () {
    const index = this.helperIndex()
    if (!fs.existsSync(index)) throw new Error(`Не найден helper: ${index}`)
    if (!fs.existsSync(this.helperModules())) {
      throw new Error('Не найдены зависимости helper (node_modules). Переустановите приложение.')
    }
    fs.mkdirSync(path.dirname(this.logFile), { recursive: true })
    const fd = fs.openSync(this.logFile, 'a')
    const node = this.resolveNode()
    const env = {
      ...process.env,
      TORPLAYER_ROOT: path.dirname(this.helperDir)
    }
    if (node.electronAsNode) env.ELECTRON_RUN_AS_NODE = '1'
    else delete env.ELECTRON_RUN_AS_NODE
    const ffmpeg = path.join(this.ffmpegDir, 'ffmpeg.exe')
    const ffprobe = path.join(this.ffmpegDir, 'ffprobe.exe')
    if (fs.existsSync(ffmpeg)) env.FFMPEG_PATH = ffmpeg
    if (fs.existsSync(ffprobe)) env.FFPROBE_PATH = ffprobe

    let child
    try {
      child = spawn(node.exe, [index], {
        cwd: this.helperDir,
        env,
        stdio: ['ignore', fd, fd],
        windowsHide: true
      })
    } finally {
      try { fs.closeSync(fd) } catch {}
    }
    this.child = child
    this.childExited = false
    this.startedByApp = true
    // Identity check: the exit event of a previously stopped helper must not
    // mark a freshly spawned child as exited.
    child.once('exit', () => { if (this.child === child) this.childExited = true })
    child.once('error', (err) => {
      if (this.child === child) this.childExited = true
      this.log.warn?.(`[helper] spawn error: ${err.message}`)
    })
    this.log.info?.(`[helper] spawned pid ${child.pid} using ${node.exe}${node.electronAsNode ? ' (ELECTRON_RUN_AS_NODE)' : ''}`)
  }

  async api (pathname, options = {}, { retry = true, timeout = REQUEST_TIMEOUT_MS, ensure = true } = {}) {
    let info
    if (ensure) {
      info = await this.ensure()
    } else {
      info = this.info
      if (!info) {
        const error = new Error('Helper не запущен')
        error.network = true
        throw error
      }
    }
    try {
      return await this._request(info, pathname, options, timeout)
    } catch (err) {
      // Stopping a session must not start a helper just to receive a 404.
      if (!retry || !ensure || !(err.status === 401 || err.network)) throw err
      this.info = null
      const fresh = await this.ensure()
      return this._request(fresh, pathname, options, timeout)
    }
  }

  async _request (info, pathname, options = {}, timeout = REQUEST_TIMEOUT_MS) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeout)
    try {
      let response
      try {
        response = await fetch(`http://${HOST}:${info.port}${pathname}`, {
          method: options.method || 'GET',
          headers: {
            ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            Authorization: `Bearer ${info.token}`
          },
          body: options.body !== undefined
            ? (typeof options.body === 'string' ? options.body : JSON.stringify(options.body))
            : undefined,
          signal: controller.signal,
          cache: 'no-store'
        })
      } catch (err) {
        const error = new Error(`Helper недоступен: ${err.name === 'AbortError' ? 'таймаут' : err.message}`)
        error.network = true
        throw error
      }
      const text = await response.text()
      let data = null
      try { data = text ? JSON.parse(text) : null } catch {}
      if (!response.ok) {
        const error = new Error(data?.error || `HTTP ${response.status}`)
        error.status = response.status
        throw error
      }
      return data
    } finally {
      clearTimeout(timer)
    }
  }

  _forget () {
    this.child = null
    this.childExited = false
    this.info = null
    this.startedByApp = false
  }

  /** Resolves once an explicit shutdown() has fully finished. */
  async waitStopped (timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs
    while (this.stopping && Date.now() < deadline) {
      await sleep(100)
    }
  }

  /** Stops the helper on explicit user request (settings). */
  async shutdown () {
    this.stopping = true
    const info = this.info
    // Clear the cached instance first: concurrent status polls must not
    // mistake the shutting-down helper for a crashed one and respawn it.
    this.info = null
    this.startedByApp = false
    try {
      let target = info
      if (!target) {
        const running = await this.findRunning()
        const token = this.readToken()
        if (running && token) target = { port: running.port, token }
      }
      if (target) {
        try {
          await this._request(target, '/api/shutdown', { method: 'POST' }, 2000)
        } catch {
          // The helper may already be gone.
        }
      }
      await this._waitChildExit(2000)
      if (this.child && !this.childExited) {
        try { this.child.kill() } catch {}
      }
    } finally {
      this._forget()
      this.stopping = false
    }
  }

  /** Called on app quit: stops only a helper that this app started. */
  async shutdownIfOwned () {
    if (!this.startedByApp) return
    try {
      if (this.info) {
        await this._request(this.info, '/api/shutdown', { method: 'POST' }, 1500)
      }
    } catch {
      // Ignore: the child is killed below if it does not exit by itself.
    }
    await this._waitChildExit(2500)
    if (this.child && !this.childExited) {
      try { this.child.kill() } catch {}
    }
    this._forget()
  }

  async _waitChildExit (timeoutMs) {
    if (!this.child || this.childExited) return true
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (this.childExited) return true
      await sleep(100)
    }
    return this.childExited
  }
}

module.exports = { HelperManager, DEFAULT_PORT, PORT_COUNT }
