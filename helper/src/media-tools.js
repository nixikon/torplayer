import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..', '..')

function bundledBinary (name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name
  const candidates = [
    path.join(rootDir, 'runtime', 'ffmpeg', 'bin', exe),
    path.join(rootDir, 'runtime', 'bin', exe),
    path.join(rootDir, 'helper', 'bin', exe)
  ]
  return candidates.find(file => existsSync(file)) || null
}

export function locateBinary (envName, command) {
  const fromEnv = process.env[envName]
  if (fromEnv && existsSync(fromEnv)) return fromEnv

  const bundled = bundledBinary(command)
  if (bundled) return bundled

  try {
    const probe = spawnSync(command, ['-version'], {
      windowsHide: true,
      timeout: 5000,
      stdio: 'ignore'
    })
    if (probe.status === 0) return command
  } catch {
    // not found
  }
  return null
}

export const FFMPEG = locateBinary('FFMPEG_PATH', 'ffmpeg')
export const FFPROBE = locateBinary('FFPROBE_PATH', 'ffprobe')

// Hardware encoders keep the CPU free during remux. `auto` prefers NVENC when
// the ffmpeg build has it; QSV/AMF are opt-in because -encoders lists them
// even on machines without Intel/AMD hardware.
export const VIDEO_ENCODERS = {
  nvenc: 'h264_nvenc',
  qsv: 'h264_qsv',
  amf: 'h264_amf',
  libx264: 'libx264'
}

const VIDEO_ENCODER_ARGS = {
  h264_nvenc: ['-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', '21', '-b:v', '0', '-pix_fmt', 'yuv420p', '-profile:v', 'high'],
  h264_qsv: ['-c:v', 'h264_qsv', '-preset', 'medium', '-global_quality', '21', '-pix_fmt', 'yuv420p', '-profile:v', 'high'],
  h264_amf: ['-c:v', 'h264_amf', '-quality', 'balanced', '-rc', 'cq', '-cq', '21', '-pix_fmt', 'yuv420p', '-profile:v', 'high'],
  libx264: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-threads', '0']
}

function probeHardwareEncoder (binary, encoder) {
  try {
    const result = spawnSync(binary, [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-f', 'lavfi', '-i', 'color=c=black:s=64x64:d=0.2',
      '-frames:v', '3', '-pix_fmt', 'yuv420p',
      '-c:v', encoder, '-f', 'null', '-'
    ], {
      windowsHide: true,
      timeout: 6000,
      stdio: 'ignore'
    })
    return result.status === 0
  } catch {
    return false
  }
}

export function detectVideoEncoders (binary = FFMPEG) {
  const available = {
    libx264: false,
    h264_nvenc: false,
    h264_qsv: false,
    h264_amf: false
  }
  if (!binary) return available
  try {
    const result = spawnSync(binary, ['-hide_banner', '-encoders'], {
      windowsHide: true,
      timeout: 10_000,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024
    })
    const output = `${result.stdout || ''}${result.stderr || ''}`
    for (const encoder of Object.keys(available)) {
      available[encoder] = new RegExp(`(^|\\s)${encoder}(\\s|$)`, 'm').test(output)
    }
  } catch {
    // An old/broken binary just falls back to software encoding.
  }
  // `-encoders` lists hardware encoders even when the GPU/driver cannot open
  // them (e.g. NVENC API mismatch). Run a tiny real encode so auto never picks
  // an encoder that fails on every seek and has to fall back to x264.
  for (const encoder of ['h264_nvenc', 'h264_qsv', 'h264_amf']) {
    if (available[encoder]) available[encoder] = probeHardwareEncoder(binary, encoder)
  }
  return available
}

export function videoEncoderFor (preference, available = detectVideoEncoders()) {
  const key = String(preference || 'auto').toLowerCase()
  if (key === 'auto' || key === 'h264_nvenc') {
    return available.h264_nvenc ? 'h264_nvenc' : 'libx264'
  }
  const encoder = VIDEO_ENCODERS[key]
  if (encoder && available[encoder]) return encoder
  return available.libx264 ? 'libx264' : null
}

export function videoEncoderLabel (encoder) {
  return {
    h264_nvenc: 'NVENC (GPU)',
    h264_qsv: 'QSV (GPU)',
    h264_amf: 'AMF (GPU)',
    libx264: 'x264 (CPU)',
    copy: 'копирование'
  }[encoder] || encoder || '—'
}

export function run (binary, args, { timeout = 30_000, maxBuffer = 16 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    if (!binary) return reject(new Error('ffmpeg/ffprobe not found'))
    const child = spawn(binary, args, { windowsHide: true })
    const stdout = []
    const stderr = []
    let size = 0
    let settled = false
    const finish = (err, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(value)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      finish(new Error(`${binary} timed out`))
    }, timeout)
    timer.unref?.()

    child.stdout.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBuffer) {
        try { child.kill() } catch {}
        finish(new Error('probe output is too large'))
        return
      }
      stdout.push(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr.push(chunk)
      if (stderr.length > 40) stderr.shift()
    })
    child.on('error', (err) => finish(err))
    child.on('close', (code) => {
      if (code !== 0) {
        const message = Buffer.concat(stderr).toString('utf8').trim().split('\n').slice(-4).join('\n')
        finish(new Error(message || `${binary} exited with ${code}`))
        return
      }
      finish(null, {
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8')
      })
    })
  })
}

export async function probeFile (url, timeout = 25_000) {
  if (!FFPROBE) throw new Error('ffprobe not found')
  const { stdout } = await run(FFPROBE, [
    '-v', 'error',
    '-rw_timeout', String(timeout * 1000),
    '-show_format',
    '-show_streams',
    '-of', 'json',
    url
  ], { timeout })

  let data
  try {
    data = JSON.parse(stdout)
  } catch {
    throw new Error('ffprobe returned invalid JSON')
  }

  const streams = Array.isArray(data.streams) ? data.streams : []
  // Embedded cover art (mp3/m4a/flac) is reported as a video stream with
  // disposition.attached_pic. It must not turn an audio file into "video".
  const videos = streams.filter(stream =>
    stream.codec_type === 'video' && !(stream.disposition && stream.disposition.attached_pic)
  )
  const audios = streams.filter(stream => stream.codec_type === 'audio')
  const duration = Number(data.format?.duration) || 0
  const formatName = String(data.format?.format_name || '')

  return {
    duration,
    formatName,
    video: videos[0] || null,
    audio: audios[0] || null,
    audioTracks: audios.map(stream => ({
      index: stream.index,
      codec: stream.codec_name || 'unknown',
      channels: stream.channels || null,
      channelLayout: stream.channel_layout || null,
      language: stream.tags?.language || null,
      title: stream.tags?.title || null,
      profile: stream.profile || null
    })),
    videoTracks: videos.map(stream => ({
      index: stream.index,
      codec: stream.codec_name || 'unknown',
      profile: stream.profile || null,
      level: stream.level ?? null,
      pixFmt: stream.pix_fmt || null,
      width: stream.width || null,
      height: stream.height || null
    })),
    raw: data
  }
}

const DIRECT_VIDEO = new Set(['h264', 'vp8', 'vp9', 'av1', 'theora'])
const DIRECT_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac'])
const DIRECT_FORMATS = new Set(['mov,mp4,m4a,3gp,3g2,mj2', 'matroska,webm', 'webm'])
const H264_8BIT = new Set(['yuv420p', 'yuvj420p', 'nv12'])

function is8BitH264 (video) {
  if (!video || video.codec !== 'h264') return false
  if (!video.pixFmt) return true
  return H264_8BIT.has(video.pixFmt)
}

function canTranscodeVideo (video) {
  if (!video) return false
  return ['h264', 'hevc', 'vp8', 'vp9', 'av1', 'mpeg2video', 'mpeg4', 'vc1', 'theora'].includes(video.codec)
}

function isDirectVideo (video) {
  if (!video) return false
  if (video.codec === 'h264') return is8BitH264(video)
  return DIRECT_VIDEO.has(video.codec)
}

export function analyzeProbe (probe, { ffmpegAvailable, ffprobeAvailable, containerSupported = true } = {}) {
  if (!probe) {
    return {
      mode: 'direct',
      probed: false,
      reason: 'ffprobe недоступен или не смог прочитать файл',
      duration: 0,
      video: null,
      audioTracks: [],
      defaultAudio: null
    }
  }

  const video = probe.video ? {
    index: probe.video.index,
    codec: probe.video.codec_name || 'unknown',
    profile: probe.video.profile || null,
    level: probe.video.level ?? null,
    pixFmt: probe.video.pix_fmt || null,
    width: probe.video.width || null,
    height: probe.video.height || null
  } : null
  const audioTracks = probe.audioTracks || []
  const defaultAudio = audioTracks[0]?.index ?? null
  const audio = audioTracks[0] || null
  const directAudio = !audio || DIRECT_AUDIO.has(audio.codec)
  const directVideo = isDirectVideo(video)
  const formatOk = !probe.formatName || DIRECT_FORMATS.has(probe.formatName)
  const multipleAudio = audioTracks.length > 1
  const copyVideo = is8BitH264(video)
  const ffmpeg = !!ffmpegAvailable

  let mode
  let reason

  if (!video) {
    if (directAudio) {
      mode = 'direct'
      reason = 'Аудиофайл'
    } else if (ffmpeg) {
      mode = 'unsupported'
      reason = 'Аудио без видео: remux не поддерживается в v1'
    } else {
      mode = 'unsupported'
      reason = 'Нет видео и ffmpeg'
    }
    return { mode, probed: true, reason, duration: probe.duration, video, audioTracks, defaultAudio, ffmpegAvailable: ffmpeg, ffprobeAvailable, copyVideo: false, container: probe.formatName }
  }

  const direct = directVideo && directAudio && formatOk
  if (direct && !multipleAudio) {
    mode = 'direct'
    reason = 'Кодеки поддерживаются Chrome напрямую'
  } else if (direct && multipleAudio) {
    if (ffmpeg && copyVideo) {
      mode = 'remux'
      reason = 'Несколько аудиодорожек: remux с копией видео'
    } else {
      mode = 'direct'
      reason = 'Несколько аудиодорожек, но remux недоступен; Chrome выберет дорожку сам'
    }
  } else if (ffmpeg) {
    if (copyVideo || canTranscodeVideo(video)) {
      mode = 'remux'
      reason = !directVideo || !is8BitH264(video)
        ? 'Видео/контейнер требуют remux или транскода'
        : 'Аудиокодек не поддерживается Chrome: перекодирую в AAC'
    } else {
      mode = 'unsupported'
      reason = `Кодек ${video.codec} не поддерживается`
    }
  } else {
    mode = 'unsupported'
    reason = 'Нужен ffmpeg для remux/транскода, но он не найден. Запустите scripts/setup.ps1.'
  }

  return {
    mode,
    probed: true,
    reason,
    duration: probe.duration,
    video,
    audioTracks,
    defaultAudio,
    ffmpegAvailable: ffmpeg,
    ffprobeAvailable,
    copyVideo: ffmpeg ? copyVideo : false,
    transcodeVideo: ffmpeg ? !copyVideo : false,
    audioCopy: !!audio && audio.codec === 'aac',
    container: probe.formatName
  }
}

export function buildFfmpegArgs ({
  input,
  start = 0,
  videoStream,
  audioStream = null,
  copyVideo = true,
  audioCopy = false,
  videoEncoder = 'libx264'
}) {
  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-nostdin'
  ]
  if (start > 0.01) args.push('-ss', String(start))
  args.push('-i', input)
  args.push('-max_muxing_queue_size', '2048')
  if (videoStream !== undefined && videoStream !== null) args.push('-map', `0:${videoStream}`)
  if (audioStream !== undefined && audioStream !== null) args.push('-map', `0:${audioStream}`)
  else args.push('-an')

  if (copyVideo) args.push('-c:v', 'copy')
  else {
    const encoder = VIDEO_ENCODERS[videoEncoder] || videoEncoder
    args.push(...(VIDEO_ENCODER_ARGS[encoder] || VIDEO_ENCODER_ARGS.libx264))
  }

  if (audioStream !== undefined && audioStream !== null) {
    if (audioCopy) args.push('-c:a', 'copy')
    else args.push('-c:a', 'aac', '-b:a', '192k', '-ac', '2')
  }

  args.push(
    '-sn', '-dn', '-map_metadata', '-1',
    '-avoid_negative_ts', 'make_zero',
    '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
    '-frag_duration', '2000000',
    '-f', 'mp4',
    'pipe:1'
  )
  return args
}

export class Mp4Segmenter {
  constructor ({ onInit, onSegment }) {
    this.onInit = onInit
    this.onSegment = onSegment
    this.buffer = Buffer.alloc(0)
    this.initParts = []
    this.initDone = false
    this.current = []
    this.error = null
  }

  push (chunk) {
    if (this.error) return
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
    this._parse()
  }

  _parse () {
    while (true) {
      if (this.buffer.length < 8) return
      let size = this.buffer.readUInt32BE(0)
      const type = this.buffer.toString('ascii', 4, 8)
      let header = 8
      if (size === 1) {
        if (this.buffer.length < 16) return
        const big = this.buffer.readBigUInt64BE(8)
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
          this.error = new Error('MP4 box is too large')
          return
        }
        size = Number(big)
        header = 16
      } else if (size === 0) {
        // Box extends to the end of the stream; wait for EOF.
        return
      }
      if (size < header) {
        this.error = new Error('Invalid MP4 box size')
        return
      }
      if (this.buffer.length < size) return
      const box = this.buffer.subarray(0, size)
      this.buffer = this.buffer.subarray(size)
      this._onBox(type, box)
    }
  }

  _onBox (type, box) {
    if (!this.initDone) {
      this.initParts.push(box)
      if (type === 'moov') {
        this.initDone = true
        this.onInit(Buffer.concat(this.initParts))
        this.initParts = []
      }
      return
    }

    if (type === 'moof') {
      if (this.current.length) {
        // A moof without a following mdat. Forward what we have so the
        // player is not stuck, though ffmpeg normally pairs moof+mdat.
        this._emitCurrent()
      }
      this.current = [box]
      return
    }

    if (!this.current.length) {
      // sidx/styp/free between fragments are not needed by MSE.
      return
    }

    this.current.push(box)
    if (type === 'mdat') this._emitCurrent()
  }

  _emitCurrent () {
    if (!this.current.length) return
    const segment = Buffer.concat(this.current)
    this.current = []
    this.onSegment(segment)
  }

  end () {
    if (this.current.length) this._emitCurrent()
  }
}

export function extractAvcMime (init, hasAudio) {
  const needle = Buffer.from('avcC', 'ascii')
  const at = init.indexOf(needle)
  let videoCodec = null
  if (at >= 0 && at + 8 <= init.length) {
    const profile = init[at + 5]
    const compat = init[at + 6]
    const level = init[at + 7]
    videoCodec = `avc1.${profile.toString(16).padStart(2, '0')}${compat.toString(16).padStart(2, '0')}${level.toString(16).padStart(2, '0')}`
  }
  if (!videoCodec) videoCodec = 'avc1.640029'
  const codecs = hasAudio ? `${videoCodec},mp4a.40.2` : videoCodec
  return `video/mp4; codecs="${codecs}"`
}

export function formatDuration (seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—'
  const total = Math.floor(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${m}:${String(s).padStart(2, '0')}`
}
