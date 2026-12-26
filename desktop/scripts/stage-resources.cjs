'use strict'

/*
 * Stages everything the packaged desktop app needs next to app.asar:
 *   resources/helper  — helper sources, player page and production node_modules
 *   resources/ffmpeg  — ffmpeg.exe + ffprobe.exe (remux/transcode)
 *   resources/node    — optional node.exe (--with-node) instead of Electron-as-Node
 */

const fs = require('node:fs')
const path = require('node:path')

const DESKTOP = path.join(__dirname, '..')
const ROOT = path.join(DESKTOP, '..')
const OUT = path.join(DESKTOP, 'resources')
const HELPER_SRC = path.join(ROOT, 'helper')
const FFMPEG_SRC = path.join(ROOT, 'runtime', 'ffmpeg', 'bin')
const NODE_SRC = path.join(ROOT, 'runtime', 'node', 'node.exe')

function fail (message) {
  console.error(`\n[stage] ERROR: ${message}`)
  process.exit(1)
}

function dirSize (dir) {
  let total = 0
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) total += dirSize(full)
    else if (entry.isFile()) total += fs.statSync(full).size
  }
  return total
}

function mb (bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function main () {
  const webtorrent = path.join(HELPER_SRC, 'node_modules', 'webtorrent', 'package.json')
  if (!fs.existsSync(webtorrent)) {
    fail('helper/node_modules is missing. Run setup.cmd or `npm install` in helper first.')
  }
  for (const name of ['ffmpeg.exe', 'ffprobe.exe']) {
    if (!fs.existsSync(path.join(FFMPEG_SRC, name))) {
      fail(`runtime/ffmpeg/bin/${name} is missing. Run setup.cmd or put ffmpeg essentials into runtime/ffmpeg/bin.`)
    }
  }

  fs.rmSync(OUT, { recursive: true, force: true })
  const helperOut = path.join(OUT, 'helper')
  fs.mkdirSync(helperOut, { recursive: true })
  fs.cpSync(path.join(HELPER_SRC, 'src'), path.join(helperOut, 'src'), { recursive: true })
  fs.copyFileSync(path.join(HELPER_SRC, 'package.json'), path.join(helperOut, 'package.json'))
  fs.cpSync(path.join(HELPER_SRC, 'node_modules'), path.join(helperOut, 'node_modules'), { recursive: true })
  fs.cpSync(FFMPEG_SRC, path.join(OUT, 'ffmpeg', 'bin'), { recursive: true })

  if (process.argv.includes('--with-node')) {
    if (fs.existsSync(NODE_SRC)) {
      fs.mkdirSync(path.join(OUT, 'node'), { recursive: true })
      fs.copyFileSync(NODE_SRC, path.join(OUT, 'node', 'node.exe'))
      console.log('[stage] bundled node.exe (helper will use it instead of Electron-as-Node)')
    } else {
      console.warn('[stage] WARNING: runtime/node/node.exe not found; --with-node ignored')
    }
  }

  for (const name of ['helper', 'ffmpeg']) {
    console.log(`[stage] resources/${name}: ${mb(dirSize(path.join(OUT, name)))}`)
  }
  console.log('[stage] done')
}

main()
