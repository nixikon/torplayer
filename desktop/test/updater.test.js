'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { Updater, APPLY_SCRIPT, parseVersion, compareVersions, isNewerVersion, parseLatest, sha256File } = require('../src/updater.js')
const { execFileSync } = require('node:child_process')

function tmpDir (prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function sha256 (buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function makeLatest (version, buffer, extra = {}) {
  return {
    version,
    tag: `v${version}`,
    publishedAt: '2026-12-26T10:00:00.000Z',
    notes: `Что нового в ${version}`,
    asset: 'torplayer.exe',
    size: buffer.length,
    sha256: sha256(buffer),
    url: `https://example.test/releases/download/v${version}/torplayer.exe`,
    ...extra
  }
}

function jsonResponse (data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
}

function binaryResponse (buffer, status = 200) {
  return new Response(buffer, { status, headers: { 'content-type': 'application/octet-stream', 'content-length': String(buffer.length) } })
}

test('parseVersion accepts plain and v-prefixed versions', () => {
  assert.deepEqual(parseVersion('0.0.1'), { major: 0, minor: 0, patch: 1, pre: '' })
  assert.deepEqual(parseVersion('v1.2.3'), { major: 1, minor: 2, patch: 3, pre: '' })
  assert.equal(parseVersion('v1.2.3').patch, 3)
  assert.equal(parseVersion('1.2'), null)
  assert.equal(parseVersion('abc'), null)
  assert.equal(parseVersion(''), null)
})

test('compareVersions and isNewerVersion order releases', () => {
  assert.equal(compareVersions('0.0.2', '0.0.1'), 1)
  assert.equal(compareVersions('0.0.1', '0.0.2'), -1)
  assert.equal(compareVersions('v0.1.0', '0.1.0'), 0)
  assert.equal(compareVersions('1.0.0', '0.9.9'), 1)
  assert.equal(compareVersions('0.10.0', '0.9.0'), 1)
  assert.equal(compareVersions('1.0.0', '1.0.0-beta.1'), 1)
  assert.equal(compareVersions('1.0.0-beta.2', '1.0.0-beta.1'), 1)
  assert.equal(compareVersions('garbage', '1.0.0'), 0)
  assert.equal(isNewerVersion('0.0.2', '0.0.1'), true)
  assert.equal(isNewerVersion('0.0.1', '0.0.1'), false)
  assert.equal(isNewerVersion('0.0.1', '0.0.2'), false)
})

test('parseLatest normalizes latest.json and rejects broken data', () => {
  const buffer = Buffer.from('exe-bytes')
  const parsed = parseLatest(makeLatest('0.0.2', buffer), { baseUrl: 'https://example.test/releases/latest/download/latest.json' })
  assert.equal(parsed.version, '0.0.2')
  assert.equal(parsed.tag, 'v0.0.2')
  assert.equal(parsed.size, buffer.length)
  assert.equal(parsed.sha256, sha256(buffer))
  assert.equal(parsed.url, 'https://example.test/releases/download/v0.0.2/torplayer.exe')

  const relative = parseLatest({ version: 'v0.0.3', size: 10, sha256: 'a'.repeat(64), asset: 'torplayer.exe' }, { baseUrl: 'https://example.test/releases/latest/download/latest.json' })
  assert.equal(relative.version, '0.0.3')
  assert.equal(relative.url, 'https://example.test/releases/latest/download/torplayer.exe')

  assert.throws(() => parseLatest(null), /Некорректный ответ/)
  assert.throws(() => parseLatest({ version: 'x', size: 1, sha256: 'a'.repeat(64), url: 'https://e.test/a.exe' }), /версия/)
  assert.throws(() => parseLatest({ version: '0.0.2', size: 1, sha256: 'abc', url: 'https://e.test/a.exe' }), /SHA-256/)
  assert.throws(() => parseLatest({ version: '0.0.2', size: 0, sha256: 'a'.repeat(64), url: 'https://e.test/a.exe' }), /размер/)
  assert.throws(() => parseLatest({ version: '0.0.2', size: 1, sha256: 'a'.repeat(64), url: 'ftp://e.test/a.exe' }), /https/)
})

test('sha256File hashes file contents', async () => {
  const dir = tmpDir('torplayer-upd-hash-')
  const file = path.join(dir, 'blob.bin')
  const buffer = Buffer.from('hello updater')
  fs.writeFileSync(file, buffer)
  assert.equal(await sha256File(file), sha256(buffer))
})

test('check reports available update and up-to-date state', async () => {
  const latest = makeLatest('0.0.2', Buffer.from('new-version-bytes'))
  const requests = []
  const updater = new Updater({
    version: '0.0.1',
    updateDir: tmpDir('torplayer-upd-check-'),
    latestUrl: 'https://example.test/releases/latest/download/latest.json',
    fetchFn: async (url) => {
      requests.push(url)
      return jsonResponse(latest)
    }
  })
  const available = await updater.check({ manual: false })
  assert.equal(available.status, 'available')
  assert.equal(available.latestVersion, '0.0.2')
  assert.equal(available.notes, 'Что нового в 0.0.2')
  assert.equal(available.canSelfUpdate, false)
  assert.match(requests[0], /^https:\/\/example\.test\/releases\/latest\/download\/latest\.json\?t=\d+$/)

  const current = new Updater({
    version: '0.0.2',
    updateDir: tmpDir('torplayer-upd-check-'),
    latestUrl: 'https://example.test/releases/latest/download/latest.json',
    fetchFn: async () => jsonResponse(latest)
  })
  const upToDate = await current.check({ manual: true })
  assert.equal(upToDate.status, 'up-to-date')
  assert.equal(upToDate.latestVersion, '')
})

test('automatic check failures stay silent, manual ones report an error', async () => {
  const broken = new Updater({
    version: '0.0.1',
    updateDir: tmpDir('torplayer-upd-fail-'),
    latestUrl: 'https://example.test/latest.json',
    fetchFn: async () => { throw new TypeError('fetch failed') }
  })
  const auto = await broken.check({ manual: false })
  assert.equal(auto.status, 'idle')
  assert.equal(auto.error, '')
  const manual = await broken.check({ manual: true })
  assert.equal(manual.status, 'error')
  assert.equal(manual.error, 'Нет связи с сервером обновлений')

  const http404 = new Updater({
    version: '0.0.1',
    updateDir: tmpDir('torplayer-upd-fail-'),
    latestUrl: 'https://example.test/latest.json',
    fetchFn: async () => jsonResponse({ message: 'Not Found' }, 404)
  })
  const notFound = await http404.check({ manual: true })
  assert.equal(notFound.status, 'error')
  assert.match(notFound.error, /HTTP 404/)
})

test('download verifies SHA-256, stores a pending file and survives init', async () => {
  const buffer = Buffer.from('portable-exe-payload-'.repeat(64))
  const latest = makeLatest('0.0.2', buffer)
  const dir = tmpDir('torplayer-upd-dlp-')
  const updater = new Updater({
    version: '0.0.1',
    updateDir: dir,
    latestUrl: 'https://example.test/latest.json',
    fetchFn: async (url) => (url.includes('latest.json') ? jsonResponse(latest) : binaryResponse(buffer))
  })
  assert.equal((await updater.check({ manual: true })).status, 'available')
  const done = await updater.download()
  assert.equal(done.status, 'ready')
  assert.equal(done.percent, 100)
  assert.equal(done.downloaded, buffer.length)
  const saved = path.join(dir, 'torplayer-0.0.2.exe')
  assert.equal(fs.readFileSync(saved).toString(), buffer.toString())
  assert.equal(fs.existsSync(path.join(dir, 'pending.json')), true)
  assert.equal(fs.existsSync(path.join(dir, 'download.part')), false)

  const restarted = new Updater({
    version: '0.0.1',
    updateDir: dir,
    latestUrl: 'https://example.test/latest.json',
    fetchFn: async () => { throw new Error('network must not be used') }
  })
  const initial = await restarted.init()
  assert.equal(initial.status, 'ready')
  assert.equal(initial.latestVersion, '0.0.2')
  assert.equal(initial.notes, latest.notes)
})

test('download rejects a file with a wrong hash or size', async () => {
  const buffer = Buffer.from('tampered-payload')
  const latest = makeLatest('0.0.2', buffer, { sha256: 'f'.repeat(64) })
  const dir = tmpDir('torplayer-upd-badhash-')
  const updater = new Updater({
    version: '0.0.1',
    updateDir: dir,
    latestUrl: 'https://example.test/latest.json',
    fetchFn: async (url) => (url.includes('latest.json') ? jsonResponse(latest) : binaryResponse(buffer))
  })
  await updater.check({ manual: true })
  const failed = await updater.download()
  assert.equal(failed.status, 'error')
  assert.match(failed.error, /Контрольная сумма/)
  assert.equal(fs.existsSync(path.join(dir, 'torplayer-0.0.2.exe')), false)
  assert.equal(fs.existsSync(path.join(dir, 'download.part')), false)

  const shortBuffer = Buffer.from('short')
  const latest2 = makeLatest('0.0.3', buffer)
  const updater2 = new Updater({
    version: '0.0.1',
    updateDir: tmpDir('torplayer-upd-badsize-'),
    latestUrl: 'https://example.test/latest.json',
    fetchFn: async (url) => (url.includes('latest.json') ? jsonResponse(latest2) : binaryResponse(shortBuffer))
  })
  await updater2.check({ manual: true })
  const failed2 = await updater2.download()
  assert.equal(failed2.status, 'error')
  assert.match(failed2.error, /Размер/)
})

test('apply stages the update next to the exe and starts the PowerShell swap helper', async () => {
  const buffer = Buffer.from('new-portable-exe-payload'.repeat(32))
  const latest = makeLatest('0.0.2', buffer)
  const root = tmpDir('torplayer-upd-apply-')
  const updateDir = path.join(root, 'updates')
  const exeDir = path.join(root, 'app')
  fs.mkdirSync(exeDir, { recursive: true })
  const exe = path.join(exeDir, 'torplayer.exe')
  fs.writeFileSync(exe, 'old-version')
  const spawns = []
  const updater = new Updater({
    version: '0.0.1',
    portableExe: exe,
    updateDir,
    latestUrl: 'https://example.test/latest.json',
    fetchFn: async (url) => (url.includes('latest.json') ? jsonResponse(latest) : binaryResponse(buffer)),
    spawnFn: (file, args, options) => {
      spawns.push({ file, args, options })
      return { unref () {} }
    }
  })
  await updater.check({ manual: true })
  assert.equal((await updater.download()).status, 'ready')
  const result = await updater.apply()
  assert.deepEqual(result, { ok: true })
  // The running exe is untouched until the helper takes over after exit.
  assert.equal(fs.readFileSync(exe).toString(), 'old-version')
  assert.equal(fs.readFileSync(`${exe}.update`).toString(), buffer.toString())
  assert.equal(fs.existsSync(`${exe}.old`), false)
  assert.equal(spawns.length, 1)
  assert.match(spawns[0].file, /cmd\.exe$/i)
  const cmdFile = path.join(updateDir, 'run-update.cmd')
  assert.deepEqual(spawns[0].args, ['/d', '/c', cmdFile])
  const script = path.join(updateDir, 'apply-update.ps1')
  assert.equal(fs.readFileSync(script, 'utf8'), APPLY_SCRIPT)
  const launcher = fs.readFileSync(cmdFile, 'utf8')
  assert.match(launcher, /^@echo off\r\n/)
  assert.ok(launcher.includes(`-File "${script}"`))
  assert.ok(launcher.includes(`-Target "${exe}"`))
  assert.ok(launcher.includes(`-Update "${exe}.update"`))
  assert.ok(launcher.includes(`-Old "${exe}.old"`))
  assert.ok(launcher.includes(`-AppPid "${process.pid}"`))
  assert.match(launcher, /-StubPid "\d+"/)
  assert.ok(launcher.includes(`-LogFile "${path.join(updateDir, 'apply.log')}"`))
  assert.equal(spawns[0].options.detached, true)
  assert.equal(spawns[0].options.windowsHide, true)
})

test('PowerShell apply helper swaps the exe, removes the old copy and writes a log', { skip: process.platform !== 'win32' }, () => {
  const root = tmpDir('torplayer-upd-ps-')
  const appDir = path.join(root, 'app')
  fs.mkdirSync(appDir, { recursive: true })
  const target = path.join(appDir, 'torplayer.exe')
  const update = `${target}.update`
  const old = `${target}.old`
  const script = path.join(root, 'apply-update.ps1')
  const logFile = path.join(root, 'apply.log')
  fs.writeFileSync(target, 'old-version')
  fs.writeFileSync(update, 'new-version')
  fs.writeFileSync(old, 'stale-old')
  fs.writeFileSync(script, APPLY_SCRIPT, 'utf8')
  const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  execFileSync(psExe, [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-Target', target, '-Update', update, '-Old', old,
    '-AppPid', '0', '-StubPid', '0', '-LogFile', logFile, '-NoStart'
  ], { timeout: 30000 })
  assert.equal(fs.readFileSync(target, 'utf8'), 'new-version')
  assert.equal(fs.existsSync(update), false)
  assert.equal(fs.existsSync(old), false)
  const log = fs.readFileSync(logFile, 'utf8')
  assert.match(log, /old exe moved aside/)
  assert.match(log, /new exe placed/)
  assert.match(log, /done/)
})

test('download reuses an already verified pending file after a failed apply', async () => {
  const buffer = Buffer.from('reusable-payload-'.repeat(32))
  const latest = makeLatest('0.0.2', buffer)
  const dir = tmpDir('torplayer-upd-reuse-')
  let exeRequests = 0
  const updater = new Updater({
    version: '0.0.1',
    updateDir: dir,
    latestUrl: 'https://example.test/latest.json',
    fetchFn: async (url) => {
      if (url.includes('latest.json')) return jsonResponse(latest)
      exeRequests++
      return binaryResponse(buffer)
    }
  })
  await updater.check({ manual: true })
  assert.equal((await updater.download()).status, 'ready')
  assert.equal(exeRequests, 1)
  updater._set({ status: 'error', error: 'Не удалось заменить exe' })
  const retried = await updater.download()
  assert.equal(retried.status, 'ready')
  assert.equal(retried.error, '')
  assert.equal(exeRequests, 1)
})

test('apply refuses to run without a portable exe or a downloaded update', async () => {
  const dev = new Updater({ version: '0.0.1', updateDir: tmpDir('torplayer-upd-dev-'), latestUrl: 'https://example.test/latest.json' })
  const notReady = await dev.apply()
  assert.equal(notReady.ok, false)
  assert.match(notReady.error, /не скачано/)
  const noExe = new Updater({ version: '0.0.1', updateDir: tmpDir('torplayer-upd-dev-'), latestUrl: 'https://example.test/latest.json' })
  noExe.latest = parseLatest({ version: '0.0.2', size: 10, sha256: 'a'.repeat(64), url: 'https://example.test/torplayer.exe' })
  noExe._set({ status: 'ready', latestVersion: '0.0.2' })
  const res = await noExe.apply()
  assert.equal(res.ok, false)
  assert.match(res.error, /портативной сборке/)
})

test('startAutoCheck checks for a new version on startup and periodically', async () => {
  let checks = 0
  const updater = new Updater({
    version: '0.0.1',
    updateDir: tmpDir('torplayer-upd-auto-'),
    latestUrl: 'https://example.test/releases/latest/download/latest.json',
    fetchFn: async () => {
      checks++
      return jsonResponse(makeLatest('0.0.2', Buffer.from('new-version')))
    }
  })
  updater.startAutoCheck({ delayMs: 10, intervalMs: 60000 })
  await new Promise(resolve => setTimeout(resolve, 60))
  updater.stopAutoCheck()
  assert.equal(checks, 1)
  assert.equal(updater.snapshot().status, 'available')
  assert.equal(updater.snapshot().latestVersion, '0.0.2')
})

test('init discards a pending update whose file was changed', async () => {
  const buffer = Buffer.from('good-payload'.repeat(16))
  const latest = makeLatest('0.0.2', buffer)
  const dir = tmpDir('torplayer-upd-corrupt-')
  const updater = new Updater({
    version: '0.0.1',
    updateDir: dir,
    latestUrl: 'https://example.test/latest.json',
    fetchFn: async (url) => (url.includes('latest.json') ? jsonResponse(latest) : binaryResponse(buffer))
  })
  await updater.check({ manual: true })
  await updater.download()
  fs.writeFileSync(path.join(dir, 'torplayer-0.0.2.exe'), 'corrupted!')
  const restarted = new Updater({ version: '0.0.1', updateDir: dir, latestUrl: 'https://example.test/latest.json' })
  const state = await restarted.init()
  assert.equal(state.status, 'idle')
  assert.equal(state.latestVersion, '')
  assert.equal(fs.existsSync(path.join(dir, 'pending.json')), false)
})
