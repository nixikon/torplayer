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
 * 2. portable.nsi — the stock portable stub extracts into a random/ksuid temp
 *    folder and wipes it on exit. Windows Firewall rules are bound to the
 *    program path, so a new random path on every launch means the "allow
 *    access" prompt appears every time. This patch extracts into a stable
 *    per-user folder (%LOCALAPPDATA%\TorPlayer\app) and keeps it between
 *    launches, so one "Allow access" click is remembered by Windows Firewall.
 *    An exclusive lock file and a version marker make concurrent launches
 *    safe: a second launch reuses the extracted app and forwards its
 *    arguments through Electron's single-instance lock instead of overwriting
 *    the files of the running instance.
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
const PORTABLE_MARKER = 'TorPlayer patch: stable extraction v2'

const PORTABLE_SOURCE = `!include "common.nsh"
!include "extractAppPackage.nsh"

# https://github.com/electron-userland/electron-builder/issues/3972#issuecomment-505171582
CRCCheck off
WindowIcon Off
AutoCloseWindow True
RequestExecutionLevel \${REQUEST_EXECUTION_LEVEL}

Function .onInit
  !ifndef SPLASH_IMAGE
    SetSilent silent
  !endif

  !insertmacro check64BitAndSetRegView
FunctionEnd

Function .onGUIInit
  InitPluginsDir

  !ifdef SPLASH_IMAGE
    File /oname=$PLUGINSDIR\\splash.bmp "\${SPLASH_IMAGE}"
    BgImage::SetBg $PLUGINSDIR\\splash.bmp
    BgImage::Redraw
  !endif
FunctionEnd

Section
  !ifdef SPLASH_IMAGE
    HideWindow
  !endif

  ; TorPlayer patch: stable extraction folder (v2). Windows Firewall rules match
  ; the program path, so a random temp path asked for access on every launch.
  StrCpy $INSTDIR "$LOCALAPPDATA\\TorPlayer\\app"
  CreateDirectory "$LOCALAPPDATA\\TorPlayer"

  ; Exclusive lock held for the lifetime of the launcher. A second launch
  ; (for example opening a .torrent while the app is running) must not wipe
  ; or overwrite the files used by the first instance.
  System::Call 'kernel32::CreateFileW(w "$LOCALAPPDATA\\TorPlayer\\portable.lock", i 0x40000000, i 0, p 0, i 4, i 0x80, p 0) p .R1'
  StrCmp $R1 "-1" second_launch lock_acquired

second_launch:
  !ifdef SPLASH_IMAGE
    BgImage::Destroy
  !endif
  ; Another launcher owns the folder. Wait for its extracted app, then run
  ; that copy: Electron's single-instance lock forwards our arguments and
  ; exits, without touching the files of the first instance.
  StrCpy $R4 0
wait_for_ready:
  IfFileExists "$INSTDIR\\.torplayer-ready" 0 wait_more
  IfFileExists "$INSTDIR\\\${APP_EXECUTABLE_FILENAME}" 0 wait_more
  Goto launch_app
wait_more:
  IntOp $R4 $R4 + 1
  IntCmp $R4 300 second_launch_timeout wait_continue second_launch_timeout
wait_continue:
  Sleep 100
  Goto wait_for_ready
second_launch_timeout:
  ; Still locked after 30 s: retry taking the lock, or run the extracted exe
  ; if it exists (a stuck first launcher should not block the user forever).
  System::Call 'kernel32::CreateFileW(w "$LOCALAPPDATA\\TorPlayer\\portable.lock", i 0x40000000, i 0, p 0, i 4, i 0x80, p 0) p .R1'
  StrCmp $R1 "-1" retry_wait lock_acquired
retry_wait:
  IfFileExists "$INSTDIR\\\${APP_EXECUTABLE_FILENAME}" launch_app
  SetErrorLevel 1
  Goto done

lock_acquired:
  ; Reuse the extracted copy when the marker matches this build version.
  StrCpy $R2 ""
  ClearErrors
  FileOpen $R3 "$INSTDIR\\.torplayer-ready" r
  IfErrors extract_app
  FileRead $R3 $R2
  FileClose $R3
  StrCmp $R2 "\${VERSION}" version_ok extract_app
version_ok:
  IfFileExists "$INSTDIR\\\${APP_EXECUTABLE_FILENAME}" launch_app extract_app

extract_app:
  RMDir /r $INSTDIR
  SetOutPath $INSTDIR

  !ifdef APP_DIR_64
    !ifdef APP_DIR_ARM64
      !ifdef APP_DIR_32
        \${if} \${IsNativeARM64}
          File /r "\${APP_DIR_ARM64}\\*.*"
        \${elseif} \${RunningX64}
          File /r "\${APP_DIR_64}\\*.*"
        \${else}
          File /r "\${APP_DIR_32}\\*.*"
        \${endIf}
      !else
        \${if} \${IsNativeARM64}
          File /r "\${APP_DIR_ARM64}\\*.*"
        \${else}
          File /r "\${APP_DIR_64}\\*.*"
        \${endIf}
      !endif
    !else
      !ifdef APP_DIR_32
        \${if} \${RunningX64}
          File /r "\${APP_DIR_64}\\*.*"
        \${else}
          File /r "\${APP_DIR_32}\\*.*"
        \${endIf}
      !else
        File /r "\${APP_DIR_64}\\*.*"
      !endif
    !endif
  !else
    !ifdef APP_DIR_32
      File /r "\${APP_DIR_32}\\*.*"
    !else
      !insertmacro extractEmbeddedAppPackage
    !endif
  !endif

  ; Written last: its presence means the extraction finished completely.
  FileOpen $R3 "$INSTDIR\\.torplayer-ready" w
  FileWrite $R3 "\${VERSION}"
  FileClose $R3
  Goto launch_app

launch_app:
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_DIR", "$EXEDIR").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_FILE", "$EXEPATH").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_APP_FILENAME", "\${APP_FILENAME}").r0'
  \${StdUtils.GetAllParameters} $R0 0

  !ifdef SPLASH_IMAGE
    BgImage::Destroy
  !endif

  ExecWait "$INSTDIR\\\${APP_EXECUTABLE_FILENAME} $R0" $0
  SetErrorLevel $0

  SetOutPath $EXEDIR
done:
SectionEnd
`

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
    if (!source.includes(PORTABLE_MARKER)) {
      fs.writeFileSync(portableFile, PORTABLE_SOURCE)
      console.log('[patch-builder] patched portable.nsi for stable extraction and firewall rules')
    }
  }
  return ok
}

if (require.main === module) patch()

module.exports = { patch }
