'use strict'

/*
 * One-shot Windows build: patches electron-builder's NSIS env bug, stages the
 * helper + ffmpeg, then builds the single-file portable exe (dist\torplayer.exe).
 * No installer, zip or unpacked folder is shipped: after the build only
 * torplayer.exe remains in desktop/dist.
 *
 * NSIS decompresses its own data through a temporary file; an overgrown or
 * otherwise unusual %TEMP% can make that fail, so the build gets a private
 * clean temp directory instead of the user's.
 */

const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const { patch } = require('./patch-builder.cjs')

const desktopDir = path.join(__dirname, '..')
const distDir = path.join(desktopDir, 'dist')
const buildTmp = path.join(desktopDir, '.build-tmp')

function run (label, args) {
  const result = spawnSync(process.execPath, args, {
    cwd: desktopDir,
    stdio: 'inherit',
    env: { ...process.env, TMP: buildTmp, TEMP: buildTmp }
  })
  if (result.status !== 0) {
    console.error(`[build] ${label} failed with exit code ${result.status}`)
    process.exit(result.status || 1)
  }
}

function portableName () {
  const pkg = JSON.parse(fs.readFileSync(path.join(desktopDir, 'package.json'), 'utf8'))
  const template = pkg.build?.portable?.artifactName || 'torplayer.exe'
  return template.replace(/\$\{version\}/g, pkg.version).replace(/\$\{ext\}/g, 'exe')
}

patch()
fs.rmSync(buildTmp, { recursive: true, force: true })
fs.mkdirSync(buildTmp, { recursive: true })

run('stage-resources', [path.join(__dirname, 'stage-resources.cjs')])

const builderCli = path.join(desktopDir, 'node_modules', 'electron-builder', 'cli.js')
if (!fs.existsSync(builderCli)) {
  console.error('[build] electron-builder is not installed. Run `npm install` in desktop/ first.')
  process.exit(1)
}
const extraArgs = process.argv.slice(2)
run('electron-builder', [builderCli, '--win', '--x64', ...extraArgs])

const output = portableName()
if (!fs.existsSync(path.join(distDir, output))) {
  console.error(`[build] expected portable exe was not produced: dist\\${output}`)
  process.exit(1)
}

// Portable-only delivery: drop the unpacked folder, blockmap, debug files and
// any stale artifacts from previous builds so dist contains just torplayer.exe.
for (const entry of fs.readdirSync(distDir)) {
  if (entry === output) continue
  fs.rmSync(path.join(distDir, entry), { recursive: true, force: true })
}
// Staged resources are already embedded into the exe; remove the staging folder.
fs.rmSync(path.join(desktopDir, 'resources'), { recursive: true, force: true })

// Files created inside a folder that carries a Low mandatory integrity label
// inherit that label, and Windows then starts the exe at Low integrity:
// Electron cannot create %APPDATA%\TorPlayer\desktop (EPERM) and the
// portable wrapper dies with "Error writing temporary file". Give dist the
// normal Medium label so torplayer.exe runs from anywhere.
if (process.platform === 'win32') {
  spawnSync('icacls', [distDir, '/setintegritylevel', '(OI)(CI)M', '/T', '/C', '/Q'], { stdio: 'ignore' })
}

const size = (fs.statSync(path.join(distDir, output)).size / 1024 / 1024).toFixed(1)
console.log(`[build] dist\\${output}: ${size} MB`)

try { fs.rmSync(buildTmp, { recursive: true, force: true }) } catch {}
