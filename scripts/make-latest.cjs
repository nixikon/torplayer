'use strict'

// Generates latest.json for a GitHub release of TorPlayer. The app's updater
// reads it from releases/latest/download/latest.json:
//   { version, tag, publishedAt, notes, asset, size, sha256, url }
//
// Usage:
//   node scripts/make-latest.cjs --version 0.0.2 [--notes "…" | --notes-file file]
//        [--repo nixikon/torplayer] [--exe desktop/dist/torplayer.exe]
//        [--out desktop/dist/latest.json]

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const DEFAULT_REPO = 'nixikon/torplayer'
const ASSET_NAME = 'torplayer.exe'

function sha256File (file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function buildLatest ({ version, notes = '', repo = DEFAULT_REPO, tag, exePath, publishedAt }) {
  const clean = String(version || '').trim().replace(/^v/i, '')
  if (!/^\d+\.\d+\.\d+$/.test(clean)) throw new Error(`Некорректная версия: "${version}"`)
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error(`Некорректный репозиторий: "${repo}"`)
  const stat = fs.statSync(exePath)
  if (!stat.isFile() || stat.size <= 0) throw new Error(`Файл не найден или пуст: ${exePath}`)
  const releaseTag = tag || `v${clean}`
  return {
    version: clean,
    tag: releaseTag,
    publishedAt: publishedAt || new Date().toISOString(),
    notes: String(notes || '').trim(),
    asset: ASSET_NAME,
    size: stat.size,
    sha256: sha256File(exePath),
    url: `https://github.com/${repo}/releases/download/${releaseTag}/${ASSET_NAME}`
  }
}

function parseArgs (argv) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]
    if (!key.startsWith('--')) continue
    const eq = key.indexOf('=')
    if (eq > 0) {
      args[key.slice(2, eq)] = key.slice(eq + 1)
    } else {
      args[key.slice(2)] = argv[i + 1] !== undefined && !String(argv[i + 1]).startsWith('--') ? argv[++i] : 'true'
    }
  }
  return args
}

function main () {
  const args = parseArgs(process.argv.slice(2))
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const version = args.version || pkg.version
  let notes = args.notes || ''
  if (args['notes-file']) notes = fs.readFileSync(path.resolve(args['notes-file']), 'utf8')
  const exePath = path.resolve(root, args.exe || path.join('desktop', 'dist', 'torplayer.exe'))
  const out = path.resolve(root, args.out || path.join('desktop', 'dist', 'latest.json'))
  const latest = buildLatest({ version, notes, repo: args.repo || DEFAULT_REPO, exePath })
  fs.writeFileSync(out, JSON.stringify(latest, null, 2) + '\n')
  console.log(`wrote ${path.relative(root, out)}`)
  console.log(`  version ${latest.version} (${latest.tag})`)
  console.log(`  size    ${latest.size} bytes`)
  console.log(`  sha256  ${latest.sha256}`)
  console.log(`  url     ${latest.url}`)
}

if (require.main === module) main()

module.exports = { buildLatest, parseArgs, DEFAULT_REPO }
