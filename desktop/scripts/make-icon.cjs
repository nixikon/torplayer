'use strict'

// Builds the multi-size Windows icon (build/icon.ico) from the 8-bit film
// strip artwork drawn in Aseprite. The source of truth is assets/icon-8bit.aseprite;
// assets/icon-32.png and assets/icon.png (256x256) are exported from it.
// Every .ico entry is a nearest-neighbour resample of that 32x32 pixel art, so
// the icon stays crisp pixel art at every size instead of being blurred.

const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')

const ROOT = path.join(__dirname, '..')
const ASSETS = path.join(ROOT, 'assets')
const BUILD = path.join(ROOT, 'build')
const SOURCE = path.join(ASSETS, 'icon-32.png')
const SIZES = [16, 24, 32, 48, 64, 128, 256]

function decodePng (buffer) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  if (!buffer.subarray(0, 8).equals(sig)) throw new Error('not a PNG file')
  let offset = 8
  let width = 0
  let height = 0
  let colorType = 0
  const idat = []
  while (offset < buffer.length) {
    const len = buffer.readUInt32BE(offset)
    const typeBuf = buffer.subarray(offset + 4, offset + 8)
    const data = buffer.subarray(offset + 8, offset + 8 + len)
    const type = typeBuf.toString('ascii')
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      const bitDepth = data[8]
      colorType = data[9]
      if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
        throw new Error(`unsupported PNG format (bit depth ${bitDepth}, colour type ${colorType})`)
      }
      if (data[12] !== 0) throw new Error('interlaced PNG is not supported')
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
    offset += 12 + len
  }
  if (!width || !height) throw new Error('PNG has no IHDR chunk')
  const channels = colorType === 6 ? 4 : 3
  const stride = width * channels
  const raw = zlib.inflateSync(Buffer.concat(idat))
  const pixels = Buffer.alloc(width * height * 4)
  const prev = Buffer.alloc(stride)
  const row = Buffer.alloc(stride)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const line = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride)
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? row[i - channels] : 0
      const b = prev[i]
      const c = i >= channels ? prev[i - channels] : 0
      let value = line[i]
      if (filter === 1) value += a
      else if (filter === 2) value += b
      else if (filter === 3) value += (a + b) >> 1
      else if (filter === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        value += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c)
      } else if (filter !== 0) {
        throw new Error(`unknown PNG filter ${filter}`)
      }
      row[i] = value & 0xff
    }
    for (let x = 0; x < width; x++) {
      const s = x * channels
      const d = (y * width + x) * 4
      pixels[d] = row[s]
      pixels[d + 1] = row[s + 1]
      pixels[d + 2] = row[s + 2]
      pixels[d + 3] = channels === 4 ? row[s + 3] : 255
    }
    row.copy(prev)
  }
  return { width, height, rgba: pixels }
}

function resampleNearest (src, size) {
  const out = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y++) {
    const sy = Math.min(src.height - 1, Math.floor(y * src.height / size))
    for (let x = 0; x < size; x++) {
      const sx = Math.min(src.width - 1, Math.floor(x * src.width / size))
      const s = (sy * src.width + sx) * 4
      const d = (y * size + x) * 4
      out[d] = src.rgba[s]
      out[d + 1] = src.rgba[s + 1]
      out[d + 2] = src.rgba[s + 2]
      out[d + 3] = src.rgba[s + 3]
    }
  }
  return out
}

function crc32 (buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}

function chunk (type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([len, typeBuf, data, crc])
}

function encodePng (size, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const stride = size * 4
  const raw = Buffer.alloc((stride + 1) * size)
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

function encodeIcoBmp (size, rgba) {
  const header = Buffer.alloc(40)
  header.writeUInt32LE(40, 0)
  header.writeInt32LE(size, 4)
  header.writeInt32LE(size * 2, 8)
  header.writeUInt16LE(1, 12)
  header.writeUInt16LE(32, 14)
  header.writeUInt32LE(0, 16)
  const xorSize = size * size * 4
  const andRow = Math.ceil(size / 32) * 4
  const andSize = andRow * size
  header.writeUInt32LE(xorSize + andSize, 20)

  const xor = Buffer.alloc(xorSize)
  for (let y = 0; y < size; y++) {
    const srcRow = (size - 1 - y) * size * 4
    for (let x = 0; x < size; x++) {
      const s = srcRow + x * 4
      const d = (y * size + x) * 4
      xor[d] = rgba[s + 2]
      xor[d + 1] = rgba[s + 1]
      xor[d + 2] = rgba[s]
      xor[d + 3] = rgba[s + 3]
    }
  }
  const and = Buffer.alloc(andSize)
  return Buffer.concat([header, xor, and])
}

function encodeIco (entries) {
  const dir = Buffer.alloc(6 + entries.length * 16)
  dir.writeUInt16LE(0, 0)
  dir.writeUInt16LE(1, 2)
  dir.writeUInt16LE(entries.length, 4)
  let offset = dir.length
  entries.forEach((entry, i) => {
    const base = 6 + i * 16
    dir[base] = entry.size >= 256 ? 0 : entry.size
    dir[base + 1] = entry.size >= 256 ? 0 : entry.size
    dir[base + 2] = 0
    dir[base + 3] = 0
    dir.writeUInt16LE(1, base + 4)
    dir.writeUInt16LE(32, base + 6)
    dir.writeUInt32LE(entry.data.length, base + 8)
    dir.writeUInt32LE(offset, base + 12)
    offset += entry.data.length
  })
  return Buffer.concat([dir, ...entries.map(entry => entry.data)])
}

if (!fs.existsSync(SOURCE)) {
  console.error(`missing ${path.relative(ROOT, SOURCE)} — export it from assets/icon-8bit.aseprite`)
  process.exit(1)
}
const source = decodePng(fs.readFileSync(SOURCE))
console.log(`source assets/icon-32.png (${source.width}x${source.height})`)

const icoEntries = SIZES.map((size) => {
  const rgba = resampleNearest(source, size)
  return { size, data: size >= 256 ? encodePng(size, rgba) : encodeIcoBmp(size, rgba) }
})
fs.mkdirSync(BUILD, { recursive: true })
fs.writeFileSync(path.join(BUILD, 'icon.ico'), encodeIco(icoEntries))
console.log('wrote build/icon.ico', `(${fs.statSync(path.join(BUILD, 'icon.ico')).size} bytes, ${SIZES.join('/')})`)
