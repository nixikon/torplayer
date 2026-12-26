import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'

import { BoundedMemoryStore } from '../src/bounded-store.js'
import { computeBufferBudget, freeMemoryBytes, memoryReserveBytes } from '../src/buffer-budget.js'
import {
  Mp4Segmenter,
  analyzeProbe,
  buildFfmpegArgs,
  extractAvcMime
} from '../src/media-tools.js'
import { SessionManager } from '../src/session-manager.js'
import { assToVtt, parseRange, srtToVtt, subtitlesToVtt } from '../src/util.js'

const GIB = 1024 ** 3
const MIB = 1024 ** 2

test('parseRange: full, partial, capped and invalid ranges', () => {
  assert.deepEqual(parseRange(undefined, 1000, 32 * MIB), { start: 0, end: 999, partial: false, capped: false })
  assert.deepEqual(parseRange('bytes=0-99', 1000, 32 * MIB), { start: 0, end: 99, partial: true, capped: false })
  assert.deepEqual(parseRange('bytes=900-', 1000, 32 * MIB), { start: 900, end: 999, partial: true, capped: false })
  assert.deepEqual(parseRange('bytes=0-', 1000, 100), { start: 0, end: 99, partial: true, capped: true })
  assert.deepEqual(parseRange('bytes=100-99999', 1000, 32 * MIB), { start: 100, end: 999, partial: true, capped: false })
  assert.deepEqual(parseRange('bytes=-50', 1000, 32 * MIB), { start: 950, end: 999, partial: true, capped: false })
  assert.deepEqual(parseRange('bytes=-5000', 1000, 32 * MIB), { start: 0, end: 999, partial: true, capped: false })
  assert.equal(parseRange('bytes=5-2', 1000, 32 * MIB), null)
  assert.equal(parseRange('bytes=1000-', 1000, 32 * MIB), null)
  assert.equal(parseRange('bytes=0-10, 20-30', 1000, 32 * MIB), null)
  assert.equal(parseRange('bytes=abc', 1000, 32 * MIB), null)
  assert.equal(parseRange('bytes=-0', 1000, 32 * MIB), null)
  assert.equal(parseRange('items=0-10', 1000, 32 * MIB), null)
})

test('subtitles: SRT and ASS are converted to WEBVTT', () => {
  const srt = '1\r\n00:00:01,000 --> 00:00:02,500\r\nПривет\r\nмир\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nПока\r\n'
  const vtt = srtToVtt(srt)
  assert.match(vtt, /^WEBVTT\n\n/)
  assert.match(vtt, /00:00:01\.000 --> 00:00:02\.500\nПривет\nмир/)
  assert.match(vtt, /00:00:03\.000 --> 00:00:04\.000\nПока/)
  assert.equal(srtToVtt('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nx\n'), 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nx\n')

  const ass = [
    '[Script Info]',
    'Title: demo',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Dialogue: 0,0:00:01.50,0:00:03.00,Default,,0,0,0,,{\\i1}Строка\\Nвторая, с запятой',
    'Comment: 0,0:00:04.00,0:00:05.00,Default,,0,0,0,,ignored'
  ].join('\n')
  const fromAss = assToVtt(ass)
  assert.match(fromAss, /00:00:01\.500 --> 00:00:03\.000\nСтрока\nвторая, с запятой/)
  assert.ok(!fromAss.includes('ignored'))

  // Plain VTT gets a header if missing; BOM is stripped.
  assert.equal(subtitlesToVtt('a.vtt', Buffer.from('\uFEFF00:00:01.000 --> 00:00:02.000\nhi\n')), 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nhi\n')
})

function makeProbe ({ video, audioTracks = [], formatName = 'matroska,webm' }) {
  return {
    duration: 120,
    formatName,
    video,
    audio: audioTracks[0] || null,
    audioTracks,
    videoTracks: [],
    raw: {}
  }
}

const H264_8BIT = { index: 0, codec_name: 'h264', pix_fmt: 'yuv420p' }
const AAC = { index: 1, codec: 'aac', channels: 2 }
const AC3 = { index: 1, codec: 'ac3', channels: 6 }

test('analyzeProbe: direct, remux, transcode and unsupported modes', () => {
  const missing = analyzeProbe(null, { ffmpegAvailable: false, ffprobeAvailable: false })
  assert.equal(missing.mode, 'direct')
  assert.equal(missing.probed, false)

  const direct = analyzeProbe(
    makeProbe({ video: H264_8BIT, audioTracks: [AAC], formatName: 'mov,mp4,m4a,3gp,3g2,mj2' }),
    { ffmpegAvailable: true, ffprobeAvailable: true }
  )
  assert.equal(direct.mode, 'direct')

  const remuxCopy = analyzeProbe(
    makeProbe({ video: H264_8BIT, audioTracks: [AC3] }),
    { ffmpegAvailable: true, ffprobeAvailable: true }
  )
  assert.equal(remuxCopy.mode, 'remux')
  assert.equal(remuxCopy.copyVideo, true)
  assert.equal(remuxCopy.transcodeVideo, false)

  const multiAudio = analyzeProbe(
    makeProbe({ video: H264_8BIT, audioTracks: [AAC, AC3] }),
    { ffmpegAvailable: true, ffprobeAvailable: true }
  )
  assert.equal(multiAudio.mode, 'remux')
  assert.equal(multiAudio.copyVideo, true)

  const multiAudioNoFfmpeg = analyzeProbe(
    makeProbe({ video: H264_8BIT, audioTracks: [AAC, AC3] }),
    { ffmpegAvailable: false, ffprobeAvailable: true }
  )
  assert.equal(multiAudioNoFfmpeg.mode, 'direct')

  const tenBit = analyzeProbe(
    makeProbe({ video: { index: 0, codec_name: 'h264', pix_fmt: 'yuv420p10le' }, audioTracks: [AAC] }),
    { ffmpegAvailable: true, ffprobeAvailable: true }
  )
  assert.equal(tenBit.mode, 'remux')
  assert.equal(tenBit.copyVideo, false)
  assert.equal(tenBit.transcodeVideo, true)

  const hevc = analyzeProbe(
    makeProbe({ video: { index: 0, codec_name: 'hevc', pix_fmt: 'yuv420p10le' }, audioTracks: [AAC] }),
    { ffmpegAvailable: true, ffprobeAvailable: true }
  )
  assert.equal(hevc.mode, 'remux')

  const hevcNoFfmpeg = analyzeProbe(
    makeProbe({ video: { index: 0, codec_name: 'hevc', pix_fmt: 'yuv420p' }, audioTracks: [AAC] }),
    { ffmpegAvailable: false, ffprobeAvailable: true }
  )
  assert.equal(hevcNoFfmpeg.mode, 'unsupported')

  const unknownCodec = analyzeProbe(
    makeProbe({ video: { index: 0, codec_name: 'mpeg1video', pix_fmt: 'yuv420p' }, audioTracks: [AAC] }),
    { ffmpegAvailable: true, ffprobeAvailable: true }
  )
  assert.equal(unknownCodec.mode, 'unsupported')

  const audioOnly = analyzeProbe(
    makeProbe({ video: null, audioTracks: [AAC], formatName: 'mp3' }),
    { ffmpegAvailable: true, ffprobeAvailable: true }
  )
  assert.equal(audioOnly.mode, 'direct')
  assert.equal(audioOnly.reason, 'Аудиофайл')

  const audioUnsupported = analyzeProbe(
    makeProbe({ video: null, audioTracks: [AC3], formatName: 'matroska,webm' }),
    { ffmpegAvailable: true, ffprobeAvailable: true }
  )
  assert.equal(audioUnsupported.mode, 'unsupported')
})

test('buildFfmpegArgs: copy, transcode, audio and seek arguments', () => {
  const copy = buildFfmpegArgs({ input: 'http://in', videoStream: 0, audioStream: 1, copyVideo: true, audioCopy: false })
  assert.ok(copy.includes('-c:v') && copy[copy.indexOf('-c:v') + 1] === 'copy')
  assert.ok(copy.includes('-c:a') && copy[copy.indexOf('-c:a') + 1] === 'aac')
  assert.ok(copy.includes('-ac') && copy[copy.indexOf('-ac') + 1] === '2')
  assert.ok(!copy.includes('-ss'))

  const nvenc = buildFfmpegArgs({ input: 'http://in', start: 42.5, videoStream: 0, audioStream: null, copyVideo: false, videoEncoder: 'nvenc' })
  assert.ok(nvenc.indexOf('-ss') >= 0 && nvenc.indexOf('-ss') < nvenc.indexOf('-i'))
  assert.equal(nvenc[nvenc.indexOf('-ss') + 1], '42.5')
  assert.ok(nvenc.includes('h264_nvenc'))
  assert.ok(nvenc.includes('-an'))
  assert.ok(nvenc.includes('pipe:1'))

  const aacCopy = buildFfmpegArgs({ input: 'http://in', videoStream: 0, audioStream: 2, copyVideo: false, audioCopy: true })
  assert.equal(aacCopy[aacCopy.indexOf('-c:a') + 1], 'copy')
  assert.ok(aacCopy.includes('libx264'))
})

test('extractAvcMime reads profile/compat/level from avcC', () => {
  const init = Buffer.concat([
    Buffer.from([0, 0, 0, 16]),
    Buffer.from('avcC', 'ascii'),
    Buffer.from([1, 0x64, 0x00, 0x29, 0, 0, 0, 0])
  ])
  assert.equal(extractAvcMime(init, true), 'video/mp4; codecs="avc1.640029,mp4a.40.2"')
  assert.equal(extractAvcMime(init, false), 'video/mp4; codecs="avc1.640029"')
  assert.equal(extractAvcMime(Buffer.from('moov without codec config'), false), 'video/mp4; codecs="avc1.640029"')
})

function box (type, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(8 + payload.length, 0)
  header.write(type, 4, 'ascii')
  return Buffer.concat([header, payload])
}

test('Mp4Segmenter: buffers split boxes, splits init and fragments', () => {
  const initEvents = []
  const segments = []
  const segmenter = new Mp4Segmenter({
    onInit: (buffer) => initEvents.push(buffer),
    onSegment: (buffer) => segments.push(buffer)
  })
  const init = Buffer.concat([box('ftyp'), box('moov', Buffer.from('moov-data'))])
  const fragment = Buffer.concat([box('moof', Buffer.from('moof-data')), box('mdat', Buffer.from('media-data'))])
  // Feed the init in two chunks that split inside the moov box.
  segmenter.push(init.subarray(0, init.length - 4))
  assert.equal(initEvents.length, 0)
  segmenter.push(init.subarray(init.length - 4))
  assert.equal(initEvents.length, 1)
  assert.deepEqual(initEvents[0], init)
  // sidx between fragments is ignored; a fragment is emitted on mdat.
  segmenter.push(Buffer.concat([box('sidx'), fragment]))
  assert.equal(segments.length, 1)
  assert.deepEqual(segments[0], fragment)
  // Truncated trailing fragment is flushed by end().
  segmenter.push(box('moof', Buffer.from('tail')))
  segmenter.end()
  assert.equal(segments.length, 2)
})

test('computeBufferBudget: clamping, critical RAM and reserve bounds', () => {
  assert.equal(memoryReserveBytes(2 * GIB), 1.5 * GIB)
  assert.equal(memoryReserveBytes(10 * GIB), 2.5 * GIB)

  const noFree = computeBufferBudget({ mode: 'fixed', fixedBytes: 100, freeBytes: 0, totalBytes: 0 })
  assert.equal(noFree.fixedBytes, 1 * GIB)
  assert.equal(noFree.effectiveBytes, 256 * MIB)
  assert.equal(noFree.limitedBySystem, true)
  assert.ok(noFree.warning)

  const tooBig = computeBufferBudget({ mode: 'fixed', fixedBytes: 99 * GIB, freeBytes: 64 * GIB, totalBytes: 64 * GIB })
  assert.equal(tooBig.fixedBytes, 5 * GIB)
  assert.equal(tooBig.effectiveBytes, 5 * GIB)
  assert.equal(tooBig.limitedBySystem, false)
  assert.equal(tooBig.warning, null)

  const dynamicCritical = computeBufferBudget({ mode: 'dynamic', freeBytes: 1.2 * GIB, totalBytes: 4 * GIB })
  assert.equal(dynamicCritical.effectiveBytes, 256 * MIB)
  assert.equal(dynamicCritical.belowMinimum, true)
  assert.equal(dynamicCritical.limitedBySystem, true)
  assert.ok(dynamicCritical.warning)

  // A live system always reports some free memory; make sure the helper works on it.
  const free = freeMemoryBytes()
  assert.ok(Number.isFinite(free) && free > 0, 'freeMemoryBytes must return a positive number')
})

test('SessionManager._pickDefaultFile: episodes, samples, multi-part and audio', () => {
  const pick = (files) => SessionManager.prototype._pickDefaultFile(files)
  const file = (index, name, length, kind = 'video') => ({
    index,
    name,
    path: name,
    length,
    isVideo: kind === 'video',
    isAudio: kind === 'audio'
  })

  // Season pack: start with the first episode in natural order.
  const pack = [
    file(0, 'Show.S02E03.mkv', 2200 * MIB),
    file(1, 'Show.S02E01.mkv', 2000 * MIB),
    file(2, 'Show.S02E02.mkv', 2100 * MIB),
    file(3, 'Show.S02E10.mkv', 2050 * MIB)
  ]
  assert.equal(pick(pack), 1)

  // Sample/trailer files must not win even when they are the only small video.
  const movieWithSample = [
    file(0, 'Sample.mkv', 30 * MIB),
    file(1, 'Movie.2026.1080p.mkv', 4000 * MIB),
    file(2, 'Трейлер.mkv', 20 * MIB)
  ]
  assert.equal(pick(movieWithSample), 1)

  // Bonus feature (< 75% of the main movie) does not turn the movie into a pack.
  const movieWithBonus = [
    file(0, 'Bonus.mkv', 1200 * MIB),
    file(1, 'Movie.mkv', 4000 * MIB)
  ]
  assert.equal(pick(movieWithBonus), 1)

  // Two-part movie: natural order picks CD1.
  const twoPart = [
    file(0, 'Film.CD2.mkv', 4000 * MIB),
    file(1, 'Film.CD1.mkv', 3990 * MIB)
  ]
  assert.equal(pick(twoPart), 1)

  // Audio-only torrent falls back to audio files.
  const audio = [
    file(0, 'track02.mp3', 8 * MIB, 'audio'),
    file(1, 'track01.mp3', 8 * MIB, 'audio')
  ]
  assert.equal(pick(audio), 1)

  assert.equal(pick([]), null)
  assert.equal(pick([file(0, 'readme.txt', 100, 'other')]), null)
})

function makeManager () {
  const config = {
    bufferMode: 'fixed',
    bufferLimitBytes: 2 * GIB,
    dynamicBufferMinBytes: GIB,
    dynamicBufferMaxBytes: 8 * GIB,
    videoEncoder: 'auto',
    uploads: false
  }
  const log = { info () {}, warn () {}, error () {} }
  return new SessionManager({ client: {}, config, port: 0, log })
}

test('SessionManager.updateBufferSettings validates before mutating config', async () => {
  const manager = makeManager()
  try {
    assert.throws(() => manager.updateBufferSettings({ mode: 'dynamic', limitBytes: 0 }), /от 1 до 5 ГБ/)
    assert.equal(manager.config.bufferMode, 'fixed', 'mode must not change when limit is rejected')
    assert.equal(manager.config.bufferLimitBytes, 2 * GIB)

    assert.throws(() => manager.updateBufferSettings({ mode: 'weird' }), /fixed или dynamic/)
    assert.throws(() => manager.updateBufferSettings({ videoEncoder: 'av1' }), /videoEncoder/)
    assert.equal(manager.config.videoEncoder, 'auto')
    assert.equal(manager.config.bufferMode, 'fixed')

    const status = manager.updateBufferSettings({
      mode: 'dynamic',
      limitBytes: 3 * GIB,
      videoEncoder: 'nvenc',
      uploads: true
    })
    assert.equal(manager.config.bufferMode, 'dynamic')
    assert.equal(manager.config.bufferLimitBytes, 3 * GIB)
    assert.equal(manager.config.videoEncoder, 'nvenc')
    assert.equal(manager.config.uploads, true)
    assert.equal(status.mode, 'dynamic')
    assert.equal(status.videoEncoder, 'nvenc')
    assert.equal(status.uploads, true)
    const bufferStatus = manager.bufferStatus()
    assert.equal(bufferStatus.configuredFixedBytes, 3 * GIB)
    assert.equal(bufferStatus.videoEncoder, 'nvenc')
    assert.equal(bufferStatus.uploads, true)
  } finally {
    await manager.destroy()
  }
})

test('SessionManager.getSubtitleVtt accepts only subtitle files', async () => {
  const manager = makeManager()
  try {
    const srt = '1\n00:00:01,000 --> 00:00:02,000\nПривет\n'
    const subFile = { name: 'rus.srt', length: Buffer.byteLength(srt), arrayBuffer: async () => Buffer.from(srt) }
    const videoFile = { name: 'movie.mkv', length: 1000, arrayBuffer: async () => Buffer.alloc(1000) }

    const good = {
      torrent: { files: [videoFile, subFile] },
      files: [
        { index: 0, name: 'movie.mkv', isSubtitle: false },
        { index: 1, name: 'rus.srt', isSubtitle: true }
      ]
    }
    const { vtt, name } = await manager.getSubtitleVtt(good, 1)
    assert.equal(name, 'rus.srt')
    assert.match(vtt, /^WEBVTT\n\n00:00:01\.000 --> 00:00:02\.000\nПривет/)

    await assert.rejects(manager.getSubtitleVtt(good, 0), (err) => err.status === 404)
    await assert.rejects(manager.getSubtitleVtt(good, 5), (err) => err.status === 404)
  } finally {
    await manager.destroy()
  }
})

class FakeBitfield {
  constructor (size) {
    this.bits = new Array(size).fill(false)
  }

  get (index) { return this.bits[index] }
  set (index, value) { this.bits[index] = value }
}

class FakeTorrent extends EventEmitter {
  constructor (pieces) {
    super()
    this.destroyed = false
    this.bitfield = new FakeBitfield(pieces)
    this._critical = []
    this.wires = []
    this.unverified = []
  }

  _markUnverified (index) {
    this.bitfield.set(index, false)
    this.unverified.push(index)
  }

  _updateSelections () {}
}

test('BoundedMemoryStore: LRU eviction, protection and refetch accounting', async () => {
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const torrent = new FakeTorrent(10)
  const store = new BoundedMemoryStore(1024, { maxBytes: 4096, torrent })
  try {
    for (let i = 0; i < 4; i++) {
      store.put(i, Buffer.alloc(1024, i), null)
      torrent.bitfield.set(i, true)
    }
    await flush()
    assert.equal(store.evictions, 0)
    assert.equal(store.bytes, 4096)

    // Piece 0 is protected by an active reader: piece 1 is evicted instead.
    store.protectPieces(0, 0)
    store.put(4, Buffer.alloc(1024, 4), null)
    torrent.bitfield.set(4, true)
    await flush()
    assert.equal(store.bytes, 4096)
    assert.ok(store.chunks.has(0))
    assert.ok(!store.chunks.has(1))
    assert.deepEqual(torrent.unverified, [1])
    assert.equal(torrent.bitfield.get(1), false)
    torrent.unverified.length = 0

    // Next put evicts piece 2 (oldest unprotected), not the protected piece 0.
    store.put(5, Buffer.alloc(1024, 5), null)
    torrent.bitfield.set(5, true)
    await flush()
    assert.ok(!store.chunks.has(2))
    assert.ok(store.chunks.has(0))
    torrent.unverified.length = 0

    // Re-downloading a previously evicted piece counts as a refetch.
    store.put(1, Buffer.alloc(1024, 1), null)
    torrent.bitfield.set(1, true)
    torrent.emit('verified', 1)
    await flush()
    assert.equal(store.refetches, 1)
    assert.equal(store.stats().evictions, 3)

    // get() refreshes LRU order and validates slices.
    store.get(0, { offset: 10, length: 5 }, (err, slice) => {
      assert.equal(err, null)
      assert.equal(slice.length, 5)
    })
    store.get(999, {}, (err) => assert.match(err.message, /not in the buffer/))

    // The cap never drops below four pieces.
    assert.equal(store.setMaxBytes(1024), 4096)
  } finally {
    store.close()
  }
  assert.equal(store.bytes, 0)
  assert.equal(store.chunks.size, 0)
})
