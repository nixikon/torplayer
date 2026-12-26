'use strict'

/*
 * Two idempotent patches for electron-builder 26.x, applied automatically by
 * scripts/build.cjs before packaging:
 *
 * 1. WineVm.js — electron-builder runs the intermediate NSIS "uninstaller
 *    builder" through a helper that passes `env: { __COMPAT_LAYER:
 *    "RunAsInvoker" }` to child_process. On Windows that REPLACES the whole
 *    environment (Node does not merge it), so the stub starts without
 *    TEMP/TMP/PATH and dies with "NSIS Error: Error writing temporary file".
 *    The patch merges the current process environment into that call.
 *
 * 2. portable.nsi — the portable stub extracts the app into a shared folder
 *    `%TEMP%\<ksuid>` baked into the exe and runs `RMDir /r` on it both before
 *    extraction and on exit. A second launch (e.g. forwarding a .torrent to the
 *    already running single instance) therefore wipes the files of the first
 *    instance while it is still running: ffprobe disappears, helper breaks.
 *    The patch always extracts into NSIS's per-process `$PLUGINSDIR\app`, so
 *    every launch has its own folder and only cleans up its own copy.
 */

const fs = require('node:fs')
const path = require('node:path')

const RELATIVE = path.join('node_modules', 'app-builder-lib', 'out', 'vm', 'WineVm.js')
const PATTERN = 'return (0, builder_util_1.exec)(target, appArgs, options);'
const REPLACEMENT = [
  '// TorPlayer patch: merge process.env so the NSIS stub keeps TEMP/TMP/PATH.',
  '            {',
  '                const patchedOptions = options && options.env',
  '                    ? Object.assign({}, options, { env: Object.assign({}, process.env, options.env) })',
  '                    : options;',
  '                return (0, builder_util_1.exec)(target, appArgs, patchedOptions);',
  '            }'
].join('\n            ')

const PORTABLE_RELATIVE = path.join('node_modules', 'app-builder-lib', 'templates', 'nsis', 'portable.nsi')
const PORTABLE_PATTERN = [
  '  StrCpy $INSTDIR "$PLUGINSDIR\\app"',
  '  !ifdef UNPACK_DIR_NAME',
  '    StrCpy $INSTDIR "$TEMP\\${UNPACK_DIR_NAME}"',
  '  !endif'
].join('\n')
const PORTABLE_REPLACEMENT = [
  '  StrCpy $INSTDIR "$PLUGINSDIR\\app"',
  '  ; TorPlayer patch: per-process extraction folder inside $PLUGINSDIR.',
  '  ; The shared $TEMP\\<ksuid> folder is wiped by any second launch while the',
  '  ; first instance is still running from it (breaks ffmpeg/helper resources).'
].join('\n')

function patch () {
  const desktopDir = path.join(__dirname, '..')
  let ok = true

  const file = path.join(desktopDir, RELATIVE)
  if (!fs.existsSync(file)) {
    console.warn('[patch-builder] WineVm.js not found, skipping (only needed for installer builds)')
    ok = false
  } else {
    const source = fs.readFileSync(file, 'utf8')
    if (!source.includes('TorPlayer patch')) {
      if (!source.includes(PATTERN)) {
        console.warn('[patch-builder] unexpected WineVm.js layout, skipping patch')
        ok = false
      } else {
        fs.writeFileSync(file, source.replace(PATTERN, REPLACEMENT))
        console.log('[patch-builder] patched WineVm.js for NSIS uninstaller generation')
      }
    }
  }

  const portableFile = path.join(desktopDir, PORTABLE_RELATIVE)
  if (!fs.existsSync(portableFile)) {
    console.warn('[patch-builder] portable.nsi not found, skipping portable extraction patch')
    ok = false
  } else {
    const source = fs.readFileSync(portableFile, 'utf8')
    if (!source.includes('TorPlayer patch')) {
      if (!source.includes(PORTABLE_PATTERN)) {
        console.warn('[patch-builder] unexpected portable.nsi layout, skipping portable extraction patch')
        ok = false
      } else {
        fs.writeFileSync(portableFile, source.replace(PORTABLE_PATTERN, PORTABLE_REPLACEMENT))
        console.log('[patch-builder] patched portable.nsi to extract into $PLUGINSDIR\\app')
      }
    }
  }
  return ok
}

if (require.main === module) patch()

module.exports = { patch }
