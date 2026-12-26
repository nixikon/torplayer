import assert from 'node:assert/strict'

import { FALLBACK_TRACKERS } from '../src/config.js'
import { isUsablePublicTracker } from '../src/util.js'

const unusable = [
  'http://retracker.local/announce',
  'http://tracker.local/announce',
  'http://localhost:8080/announce',
  'http://127.0.0.1:18080/announce',
  'http://192.168.1.10:6969/announce',
  'http://10.0.0.5/announce',
  'http://172.16.0.1/announce',
  'http://169.254.1.1/announce',
  'http://[::1]:8080/announce',
  'udp://tracker.opentrackr.org:1337/announce',
  'wss://tracker.example.com/announce',
  'not a url'
]

for (const url of unusable) {
  assert.equal(isUsablePublicTracker(url), false, `${url} must not count as usable`)
}

const usable = [
  'http://bt.t-ru.org/ann?magnet=01',
  'http://rutor.info/announce',
  'https://tracker.example.com/announce',
  'http://93.158.213.92:1337/announce'
]

for (const url of usable) {
  assert.equal(isUsablePublicTracker(url), true, `${url} must count as usable`)
}

assert.ok(FALLBACK_TRACKERS.length >= 4, 'fallback tracker list is too small')
for (const url of FALLBACK_TRACKERS) {
  assert.equal(isUsablePublicTracker(url), true, `fallback tracker ${url} must be public`)
  assert.match(url, /^http:\/\//, 'fallbacks should be plain HTTP for blocked-UDP/HTTPS networks')
}

console.log('TRACKERS: PASS')
