'use strict'

// Bumps the TorPlayer version everywhere it is duplicated:
//   package.json, helper/package.json, desktop/package.json,
//   their package-lock.json files and helper/src/config.js (APP_VERSION).
// Usage: node scripts/bump-version.cjs 0.0.2

const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')

function readJson (rel) {
  return JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'))
}

function writeJson (rel, data) {
  fs.writeFileSync(path.join(root, rel), JSON.stringify(data, null, 2) + '\n')
}

function bumpPackage (rel, version) {
  const data = readJson(rel)
  const previous = data.version
  data.version = version
  writeJson(rel, data)
  return previous
}

function bumpLock (rel, version) {
  const data = readJson(rel)
  const previous = data.version
  data.version = version
  if (data.packages && data.packages['']) data.packages[''].version = version
  writeJson(rel, data)
  return previous
}

function bumpConfig (version) {
  const rel = 'helper/src/config.js'
  const file = path.join(root, rel)
  const source = fs.readFileSync(file, 'utf8')
  const next = source.replace(/export const APP_VERSION = '[^']+'/, `export const APP_VERSION = '${version}'`)
  if (next === source && !source.includes(`APP_VERSION = '${version}'`)) {
    throw new Error(`APP_VERSION not found in ${rel}`)
  }
  fs.writeFileSync(file, next)
}

function main () {
  const version = String(process.argv[2] || '').trim()
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    console.error(`Usage: node scripts/bump-version.cjs X.Y.Z (got "${version}")`)
    process.exit(1)
  }
  const results = []
  for (const rel of ['package.json', 'helper/package.json', 'desktop/package.json']) {
    results.push([rel, bumpPackage(rel, version)])
  }
  for (const rel of ['package-lock.json', 'helper/package-lock.json', 'desktop/package-lock.json']) {
    if (fs.existsSync(path.join(root, rel))) results.push([rel, bumpLock(rel, version)])
  }
  bumpConfig(version)
  results.push(['helper/src/config.js', 'APP_VERSION'])
  for (const [rel, previous] of results) {
    console.log(`  ${previous === version ? '=' : '~'} ${rel}: ${previous} -> ${version}`)
  }
  console.log(`VERSION: ${version}`)
}

if (require.main === module) main()

module.exports = { bumpConfig }
