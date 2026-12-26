import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  FFMPEG,
  FFPROBE,
  Mp4Segmenter,
  analyzeProbe,
  buildFfmpegArgs,
  detectVideoEncoders,
  extractAvcMime,
  probeFile,
  run,
  videoEncoderFor
} from '../src/media-tools.js'
import { TranscodeSession } from '../src/transcode.js'

if (!FFMPEG || !FFPROBE) {
  console.log('REMUX TOOLS: SKIP (ffmpeg/ffprobe not found)')
  process.exit(0)
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torplayer-remux-test-'))
const source = path.join(dir, 'source.mkv')

function makeSource () {
  const result = spawnSync(FFMPEG, [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=6',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
    '-g', '48', '-c:a', 'ac3', '-b:a', '192k', '-ac', '6',
    source
  ], { windowsHide: true })
  if (result.status !== 0) throw new Error('failed to generate test MKV')
}

function transcode (args, output) {
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, args, { windowsHide: true })
    let init = null
    const segments = []
    const segmenter = new Mp4Segmenter({
      onInit: (buffer) => { init = buffer },
      onSegment: (buffer) => segments.push(buffer)
    })
    child.stdout.on('data', (chunk) => segmenter.push(chunk))
    child.stderr.on('data', (chunk) => process.stderr.write(chunk))
    child.on('error', reject)
    child.on('close', (code) => {
      segmenter.end()
      if (code !== 0) return reject(new Error(`ffmpeg exited with ${code}`))
      if (!init) return reject(new Error('no init segment'))
      fs.writeFileSync(output, Buffer.concat([init, ...segments]))
      resolve({ init, segments })
    })
  })
}

class FakeWs extends EventEmitter {
  constructor () {
    super()
    this.readyState = 1
    this.messages = []
  }

  send (data) {
    this.messages.push(data)
  }

  close () {
    this.readyState = 3
  }
}

function hasMessageType (ws, type) {
  return ws.messages.some((data) => {
    if (Buffer.isBuffer(data)) return false
    try { return JSON.parse(String(data)).type === type } catch { return false }
  })
}

async function waitFor (predicate, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return false
}

async function main () {
  makeSource()
  const probe = await probeFile(source)
  const playback = analyzeProbe(probe, { ffmpegAvailable: true, ffprobeAvailable: true })
  assert.equal(playback.mode, 'remux')
  assert.equal(playback.video.codec, 'h264')
  assert.equal(playback.audioTracks[0].codec, 'ac3')
  assert.equal(playback.copyVideo, true)
  console.log('probe: remux h264 + ac3, duration', playback.duration.toFixed(2))

  const start0 = await transcode(buildFfmpegArgs({
    input: source,
    start: 0,
    videoStream: probe.video.index,
    audioStream: playback.audioTracks[0].index,
    copyVideo: true,
    audioCopy: false
  }), path.join(dir, 'start0.mp4'))
  const mime0 = extractAvcMime(start0.init, true)
  assert.match(mime0, /^video\/mp4; codecs="avc1\.[0-9a-f]{6},mp4a\.40\.2"$/)
  assert.ok(start0.segments.length > 0)
  const duration0 = Number((await run(FFPROBE, [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0',
    path.join(dir, 'start0.mp4')
  ])).stdout.trim())
  assert.ok(duration0 > 5.5 && duration0 < 7, `unexpected start0 duration ${duration0}`)
  console.log('start0: segments', start0.segments.length, 'duration', duration0.toFixed(2), mime0)

  const seekArgs = (videoEncoder) => buildFfmpegArgs({
    input: source,
    start: 3,
    videoStream: probe.video.index,
    audioStream: playback.audioTracks[0].index,
    copyVideo: false,
    audioCopy: false,
    videoEncoder
  })

  const checkSeek = async (result, output, label) => {
    const mime = extractAvcMime(result.init, true)
    assert.match(mime, /^video\/mp4; codecs="avc1\.[0-9a-f]{6},mp4a\.40\.2"$/)
    const duration = Number((await run(FFPROBE, [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', output
    ])).stdout.trim())
    assert.ok(duration > 2.5 && duration < 4, `unexpected ${label} seek duration ${duration}`)
    console.log(`${label} seek/transcode: segments`, result.segments.length, 'duration', duration.toFixed(2), mime)
  }

  const start3 = await transcode(seekArgs('libx264'), path.join(dir, 'start3.mp4'))
  await checkSeek(start3, path.join(dir, 'start3.mp4'), 'x264')

  const available = detectVideoEncoders()
  const preferred = videoEncoderFor('auto', available)
  console.log('encoders:', Object.keys(available).filter(key => available[key]).join(', '), 'preferred:', preferred)
  if (available.h264_nvenc) {
    assert.equal(preferred, 'h264_nvenc')
    const nvencOutput = path.join(dir, 'start3-nvenc.mp4')
    const start3Nvenc = await transcode(seekArgs('h264_nvenc'), nvencOutput)
    await checkSeek(start3Nvenc, nvencOutput, 'NVENC')
    // The CPU fallback must produce a valid, independent argument set.
    const fallbackArgs = seekArgs('libx264')
    assert.ok(fallbackArgs.includes('libx264'))
    assert.ok(!fallbackArgs.includes('h264_nvenc'))
  }

  // EOF must be sent only after every segment; the player uses it to finish
  // the MediaSource. A regression here truncates the last seconds of video.
  {
    const ws = new FakeWs()
    const credits = setInterval(() => ws.emit('message', JSON.stringify({ type: 'credits', n: 12 })), 50)
    const transcoding = new TranscodeSession({
      session: {},
      fileIndex: 0,
      requestedStart: 0,
      start: 0,
      audioIndex: playback.audioTracks[0].index,
      audioTrack: playback.audioTracks[0],
      playback,
      args: buildFfmpegArgs({
        input: source,
        start: 0,
        videoStream: probe.video.index,
        audioStream: playback.audioTracks[0].index,
        copyVideo: true,
        audioCopy: false
      }),
      ws,
      encoder: 'copy',
      fallback: null,
      log: { info () {}, warn () {}, error () {} }
    })
    try {
      transcoding.begin()
      const gotEnd = await waitFor(() => hasMessageType(ws, 'end'), 30_000)
      assert.ok(gotEnd, 'transcode did not send an end message')
      const endIndex = ws.messages.findIndex((data) => {
        if (Buffer.isBuffer(data)) return false
        try { return JSON.parse(String(data)).type === 'end' } catch { return false }
      })
      const binaryAfterEnd = ws.messages.slice(endIndex + 1).some(data => Buffer.isBuffer(data))
      assert.equal(binaryAfterEnd, false, 'binary segments arrived after end')
      assert.ok(ws.messages.some(data => Buffer.isBuffer(data)), 'no media segments were sent')
      console.log('transcode end: all segments sent before EOF')
    } finally {
      clearInterval(credits)
      transcoding.stop('test-done')
    }
  }

  if (available.h264_qsv) {
    const ws = new FakeWs()
    const credits = setInterval(() => ws.emit('message', JSON.stringify({ type: 'credits', n: 12 })), 100)
    const transcoding = new TranscodeSession({
      session: {},
      fileIndex: 0,
      requestedStart: 3,
      start: 3,
      audioIndex: playback.audioTracks[0].index,
      audioTrack: playback.audioTracks[0],
      playback,
      args: seekArgs('h264_qsv'),
      ws,
      encoder: 'h264_qsv',
      fallback: { encoder: 'libx264', args: seekArgs('libx264') },
      log: { info () {}, warn () {}, error () {} }
    })
    try {
      transcoding.begin()
      const gotInit = await waitFor(() => hasMessageType(ws, 'init'))
      assert.ok(gotInit, 'fallback did not produce an init segment')
      await waitFor(() => transcoding.info().segments > 0)
      const info = transcoding.info()
      assert.equal(info.encoder, 'libx264')
      assert.equal(info.fallbackUsed, true)
      assert.ok(info.segments > 0)
      console.log('encoder fallback: qsv -> libx264, segments', info.segments)
    } finally {
      clearInterval(credits)
      const child = transcoding.child
      transcoding.stop('test-done')
      if (child && child.exitCode === null && child.signalCode === null) {
        await Promise.race([
          new Promise((resolve) => child.once('exit', resolve)),
          new Promise((resolve) => setTimeout(resolve, 1000))
        ])
      }
    }
  }

  console.log('\nREMUX TOOLS: PASS')
}

main()
  .catch((err) => {
    console.error('\nREMUX TOOLS: FAIL')
    console.error(err)
    process.exitCode = 1
  })
  .finally(async () => {
    // A killed ffmpeg may still hold the source file open for a moment.
    await new Promise((resolve) => setTimeout(resolve, 300))
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {}
  })
