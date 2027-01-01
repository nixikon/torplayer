'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const APP_NAME = 'TorPlayer'

function appDataDir () {
  if (process.platform === 'win32') {
    return process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  }
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support')
  return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
}

// The helper owns %APPDATA%\TorPlayer (config.json, logs, lock). The desktop
// app shares it so both use the same token and can attach to the same helper.
function helperDataDir () {
  if (process.env.TORPLAYER_DATA_DIR) return path.resolve(process.env.TORPLAYER_DATA_DIR)
  return path.join(appDataDir(), APP_NAME)
}

function desktopDataDir () {
  return path.join(helperDataDir(), 'desktop')
}

function stateFile () {
  return path.join(desktopDataDir(), 'state.json')
}

function helperConfigFile () {
  return path.join(helperDataDir(), 'config.json')
}

function helperLogFile () {
  return path.join(helperDataDir(), 'logs', 'helper.log')
}

function updateLogFile () {
  return path.join(helperDataDir(), 'logs', 'update.log')
}

function resumeFile () {
  return path.join(desktopDataDir(), 'resume-after-update.json')
}

function watchHistoryFile () {
  return path.join(desktopDataDir(), 'watch-history.json')
}

function playerPrefsFile () {
  return path.join(desktopDataDir(), 'player-prefs.json')
}

function ensureDir (dir) {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

module.exports = {
  APP_NAME,
  appDataDir,
  helperDataDir,
  desktopDataDir,
  stateFile,
  helperConfigFile,
  helperLogFile,
  updateLogFile,
  resumeFile,
  watchHistoryFile,
  playerPrefsFile,
  ensureDir
}
