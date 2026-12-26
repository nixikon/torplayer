'use strict'

// Verifies that the release version is identical everywhere it is duplicated:
// root/helper/desktop package.json, their lockfiles and helper config.

const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'))

const rootPkg = readJson('package.json')
const helperPkg = readJson('helper/package.json')
const helperLock = readJson('helper/package-lock.json')
const desktopPkg = readJson('desktop/package.json')
const desktopLock = readJson('desktop/package-lock.json')
const configSource = fs.readFileSync(path.join(root, 'helper', 'src', 'config.js'), 'utf8')
const configVersion = (/export const APP_VERSION = '([^']+)'/.exec(configSource) || [])[1]

const versions = {
  'package.json': rootPkg.version,
  'helper/package.json': helperPkg.version,
  'helper/package-lock.json': helperLock.version,
  'helper/package-lock.json packages[""]': helperLock.packages?.['']?.version,
  'desktop/package.json': desktopPkg.version,
  'desktop/package-lock.json': desktopLock.version,
  'desktop/package-lock.json packages[""]': desktopLock.packages?.['']?.version,
  'helper/src/config.js APP_VERSION': configVersion
}

const expected = rootPkg.version
let failed = false
for (const [file, version] of Object.entries(versions)) {
  const ok = version === expected
  if (!ok) failed = true
  console.log(`${ok ? 'ok  ' : 'DIFF'} ${file}: ${version ?? '(missing)'}`)
}

if (failed) {
  console.error(`\nVERSIONS: FAIL (expected ${expected} everywhere)`)
  process.exit(1)
}
console.log(`\nVERSIONS: PASS (${expected})`)
