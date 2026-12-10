// SPDX-License-Identifier: GPL-3.0-or-later
// The image under a right click in a message ("Kép mentése…", "Kép másolása"): which image it is and what may be done
// with it, decided in the main process from the kept context-menu parameters, never from the page. An embedded (cid:)
// image comes from the open message's own part, a data: image from its own URL; the type always from the BYTES (magic),
// so an SVG or HTML part labelled image/png is no image here. A loaded external image (http, https) has no bytes here
// (the HTTP cache is off): it gets "Kép mentése…" only, while its host is allowed for the open message ("Képek
// betöltése"), and saving downloads it once more (external-image.js). Copying needs a PNG
// from the bytes in the main process (Electron's nativeImage decodes PNG and JPEG only, measured); the screen copy
// (copyImageAt) cannot reach the message frame, which runs in a process of its own. No Electron import.
import path from 'node:path'
import { safeFileName } from '../../core/mime/message.js'
import { CID_SCHEME } from './protocols.js'

/** The largest image saved or copied from its own bytes (a decoded data: URL, an embedded part). */
export const IMAGE_MAX_BYTES = 20 * 1024 * 1024
/** Above this (width x height from the header) the main process does not decode the image: no copy item. */
export const COPY_MAX_PIXELS = 50_000_000

// the types the reader shows (reader.js CID_IMAGE_TYPES, the sanitizer's data: rule), named by their bytes
const KINDS = Object.freeze({
  png: { mime: 'image/png', ext: 'png' },
  jpeg: { mime: 'image/jpeg', ext: 'jpg' },
  gif: { mime: 'image/gif', ext: 'gif' },
  webp: { mime: 'image/webp', ext: 'webp' },
  bmp: { mime: 'image/bmp', ext: 'bmp' },
  ico: { mime: 'image/x-icon', ext: 'ico' },
})
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
// the sizes of a BMP's info header (BITMAPCOREHEADER .. BITMAPV5HEADER): 'BM' alone is too weak a sign
const BMP_INFO_SIZES = new Set([12, 40, 52, 56, 64, 108, 124])

/** 'png' | 'jpeg' | 'gif' | 'webp' | 'bmp' | 'ico' | null, from the first bytes only. */
export function imageKindOf(buf) {
  if (!Buffer.isBuffer(buf)) return null
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) return 'png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg'
  const ascii = (a, b) => buf.toString('latin1', a, b)
  if (buf.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return 'gif'
  if (buf.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp'
  if (buf.length >= 18 && ascii(0, 2) === 'BM' && BMP_INFO_SIZES.has(buf.readUInt32LE(14))) return 'bmp'
  if (isIco(buf)) return 'ico'
  return null
}

/**
 * An icon file: reserved 0, type 1, 1..255 images, and the whole directory and its first image inside the bytes
 * ("00 00 01 00" alone would make any part an icon).
 */
function isIco(buf) {
  if (buf.length < 22 || buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) return false
  const count = buf.readUInt16LE(4)
  const dirEnd = 6 + 16 * count
  if (count < 1 || count > 255 || buf.length < dirEnd) return false
  if (buf[9] !== 0) return false // the first entry's reserved byte
  const size = buf.readUInt32LE(14)
  const offset = buf.readUInt32LE(18)
  return size > 0 && offset >= dirEnd && offset + size <= buf.length
}

/** { width, height } of one icon entry from its OWN data (an embedded PNG's IHDR, or a DIB: height counts twice). */
function icoEntrySize(buf, offset, size) {
  const part = buf.subarray(offset, offset + size)
  if (imageKindOf(part) === 'png') return imageSizeOf(part, 'png')
  if (part.length >= 12) {
    const info = part.readUInt32LE(0)
    if (info === 12) return { width: part.readUInt16LE(4), height: Math.floor(part.readUInt16LE(6) / 2) }
    if (BMP_INFO_SIZES.has(info)) return { width: Math.abs(part.readInt32LE(4)), height: Math.floor(Math.abs(part.readInt32LE(8)) / 2) }
  }
  return null
}

/**
 * { width, height } from the header (no decoding), else null. PNG IHDR, JPEG SOF (one pass over the markers), GIF the
 * logical screen, WebP VP8 / VP8L / VP8X, BMP the DIB header (a negative height is top-down), ICO the largest entry (public-check: allow card-code WebP chunk names)
 * by its OWN data (measured: Chromium shows the largest; the directory's bytes could claim a small size for a big one).
 */
export function imageSizeOf(buf, kind) {
  if (kind === 'gif') return buf.length >= 10 ? { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) } : null
  if (kind === 'webp') {
    if (buf.length < 30) return null
    const fourcc = buf.toString('latin1', 12, 16)
    if (fourcc === 'VP8 ' && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff }
    }
    if (fourcc === 'VP8L' && buf[20] === 0x2f) {
      const b = buf.readUInt32LE(21)
      return { width: (b & 0x3fff) + 1, height: ((b >>> 14) & 0x3fff) + 1 }
    }
    if (fourcc === 'VP8X') return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 }
    return null
  }
  if (kind === 'bmp') {
    if (buf.length < 26) return null
    if (buf.readUInt32LE(14) === 12) return { width: buf.readUInt16LE(18), height: buf.readUInt16LE(20) }
    return { width: Math.abs(buf.readInt32LE(18)), height: Math.abs(buf.readInt32LE(22)) }
  }
  if (kind === 'ico') {
    const count = buf.length >= 6 ? buf.readUInt16LE(4) : 0
    let best = null
    for (let i = 0; i < count && 6 + 16 * (i + 1) <= buf.length; i++) {
      const at = 6 + 16 * i
      const one = icoEntrySize(buf, buf.readUInt32LE(at + 12), buf.readUInt32LE(at + 8))
      if (!one) return null // an entry we cannot size: no copy
      if (!best || one.width * one.height > best.width * best.height) best = one
    }
    return best
  }
  if (kind === 'png') {
    if (buf.length < 24 || buf.toString('latin1', 12, 16) !== 'IHDR') return null
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
  }
  if (kind === 'jpeg') {
    let at = 2
    while (at + 4 <= buf.length) {
      if (buf[at] !== 0xff) return null
      const marker = buf[at + 1]
      if (marker === 0xff) {
        at += 1 // fill byte
        continue
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        at += 2 // no length
        continue
      }
      if (marker === 0xd9 || marker === 0xda) return null // end, or the scan before any frame header
      const len = buf.readUInt16BE(at + 2)
      if (len < 2) return null
      // SOF0..SOF15 except DHT (c4), JPG (c8) and DAC (cc)
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (at + 9 > buf.length) return null
        return { width: buf.readUInt16BE(at + 7), height: buf.readUInt16BE(at + 5) }
      }
      at += 2 + len
    }
  }
  return null
}

const DATA_IMAGE = /^data:image\/(png|jpe?g|gif|webp|bmp);base64,/i

/** The bytes of a data:image/(png|jpeg|gif|webp|bmp);base64 URL, or null (any other type, broken, over the limit). */
export function dataImageBytes(url) {
  if (typeof url !== 'string') return null
  const m = DATA_IMAGE.exec(url)
  if (!m) return null
  const b64 = url.slice(m[0].length).replace(/[\t\n\f\r ]+/g, '')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 === 1) return null
  if (Math.floor((b64.length * 3) / 4) > IMAGE_MAX_BYTES + 3) return null
  const bytes = Buffer.from(b64, 'base64')
  return bytes.length && bytes.length <= IMAGE_MAX_BYTES ? bytes : null
}

/** cid-img://m<id>/<cid> -> { id, cid }, or null (as protocols.js serves it). */
export function cidImageRef(url) {
  if (typeof url !== 'string' || !url.startsWith(`${CID_SCHEME}://`)) return null
  let u
  try {
    u = new URL(url)
  } catch {
    return null
  }
  const m = /^m(\d+)$/.exec(u.host)
  if (!m) return null
  try {
    return { id: Number(m[1]), cid: decodeURIComponent(u.pathname.replace(/^\//, '')) }
  } catch {
    return null
  }
}

/** The lower-case host[:port] of an http(s) URL, or null. */
function webHost(url) {
  try {
    const u = new URL(url)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.host.toLowerCase() : null
  } catch {
    return null
  }
}

/**
 * The file name to offer: the part's name with the extension of its REAL type; without a name, or with a name that
 * would be a hidden dot-file (".png"), the fallback.
 */
export function imageFileName(name, kind, fallback) {
  const base = safeFileName(name || '', fallback)
  const ext = path.extname(base)
  let stem = ext ? base.slice(0, -ext.length) : base
  if (stem.startsWith('.')) stem = fallback
  return `${safeFileName(stem, fallback)}.${KINDS[kind].ext}`
}

/**
 * The image under the click, from the kept context-menu parameters:
 *   { source: 'cid' | 'data', kind, mime, bytes, name }  (an image of the message itself, saved and copied from its bytes)
 *   { source: 'web', url }                                (a loaded external image of an allowed host: saved by a download)
 *   null                                                  (no image, or none we would touch)
 * cidImage(id, cid): the reader's own (only the OPEN message's part of a shown type, else null); webAllowed(host): the
 * host's images are on for the open message (reader.allowedImageHosts).
 */
export function resolveImage(params, { cidImage, webAllowed = () => false }) {
  if (!params || params.mediaType !== 'image') return null
  const src = typeof params.srcURL === 'string' ? params.srcURL : ''
  if (!src) return null // a data: URL longer than Chromium passes on (~2 MB) comes empty
  let bytes = null
  let name = ''
  let source
  const ref = cidImageRef(src)
  if (ref) {
    const part = cidImage(ref.id, ref.cid)
    if (!part || !Buffer.isBuffer(part.content) || part.content.length > IMAGE_MAX_BYTES) return null
    bytes = part.content
    name = part.filename || ''
    source = 'cid'
  } else if (/^data:/i.test(src)) {
    bytes = dataImageBytes(src)
    source = 'data'
  } else {
    const host = webHost(src)
    if (host) return webAllowed(host) ? { source: 'web', url: src } : null
  }
  const kind = imageKindOf(bytes)
  if (!kind) return null
  return { source, kind, mime: KINDS[kind].mime, bytes, name }
}

/**
 * Whether "Kép másolása" may decode the image's bytes: its header gives a size of at most COPY_MAX_PIXELS (no decoding
 * bomb, neither in the main process nor in the decoder window). A header without a size, or an image without bytes
 * (an external one before its download): no.
 */
export function copyable(img) {
  if (!img || !Buffer.isBuffer(img.bytes) || !KINDS[img.kind]) return false
  const size = imageSizeOf(img.bytes, img.kind)
  return Boolean(size && size.width && size.height && size.width * size.height <= COPY_MAX_PIXELS)
}

/** PNG and JPEG are decoded by the main process itself (nativeImage); the others by the decoder window. */
export function decodedHere(kind) {
  return kind === 'png' || kind === 'jpeg'
}

/**
 * The menu items for a resolved image: its own bytes -> save, and copy when copyable (a PNG / JPEG only if decodes(bytes):
 * the main process's decoder gives a picture; the other types are not decoded before the choice); a loaded external
 * one -> save and copy (each a download on the choice).
 */
export function imageItems(img, decodes = () => false) {
  if (!img) return []
  if (img.source === 'web') return ['saveImage', 'copyImage']
  if (!copyable(img)) return ['saveImage']
  return !decodedHere(img.kind) || decodes(img.bytes) ? ['saveImage', 'copyImage'] : ['saveImage']
}
