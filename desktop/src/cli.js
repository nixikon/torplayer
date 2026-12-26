'use strict'

/**
 * argv -> application arguments. In a packaged build argv[0] is the exe; in
 * development (`electron .`) argv[0] is electron and argv[1] is the app path.
 */
function extractAppArgs (argv, isPackaged) {
  const start = isPackaged ? 1 : 2
  return Array.isArray(argv) ? argv.slice(start) : []
}

/**
 * Sources can be magnet links or paths to .torrent files. Unknown switches
 * (Chromium/Electron flags such as --remote-debugging-port) are ignored.
 */
function parseLaunchArgs (args) {
  const result = { mode: 'play', sources: [], invalid: [] }
  for (const arg of args || []) {
    if (typeof arg !== 'string') continue
    const value = arg.trim()
    if (!value) continue
    if (value === '--enqueue' || value === '-e' || value === '--add') {
      result.mode = 'enqueue'
      continue
    }
    if (value === '--play') {
      result.mode = 'play'
      continue
    }
    if (value.startsWith('-')) continue
    if (/^magnet:/i.test(value)) {
      result.sources.push({ type: 'magnet', value })
      continue
    }
    result.sources.push({ type: 'file', value })
  }
  return result
}

module.exports = { extractAppArgs, parseLaunchArgs }
