// "Kép másolása" for GIF / WebP / BMP / ICO: the decoder window (image-decoder.js: its settings, its partition's request
// rule, the image as a JSON literal in a fixed function, the checks on its PNG, one at a time, the time limit, idle and
// stop), the sizes from the headers (message-image.js), and the routing in image-actions.js (PNG / JPEG here, the rest
// in the window, an external image downloaded first; the clipboard written only with a good PNG).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import { DECODER_DOC, DECODER_PARTITION, createImageDecoder, decodeScript, decoderRequestAllowed } from '../app/main/image-decoder.js'
import { COPY_MAX_PIXELS, copyable, imageItems, imageKindOf, imageSizeOf } from '../app/main/message-image.js'
import { createImageActions } from '../app/main/image-actions.js'

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(zlib.crc32(body))
  return Buffer.concat([len, body, crc])
}
function png(w, h) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.alloc((w * 3 + 1) * h, 0x40)
  for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}
/** A 24-bit BMP with a zeroed header (a header left with junk does not decode in Chromium, measured). */
function bmp(w, h) {
  const row = Math.ceil((w * 3) / 4) * 4
  const b = Buffer.alloc(54 + row * Math.abs(h))
  b.write('BM', 0, 'latin1')
  b.writeUInt32LE(b.length, 2)
  b.writeUInt32LE(54, 10)
  b.writeUInt32LE(40, 14)
  b.writeInt32LE(w, 18)
  b.writeInt32LE(h, 22)
  b.writeUInt16LE(1, 26)
  b.writeUInt16LE(24, 28)
  b.writeUInt32LE(row * Math.abs(h), 34)
  b.fill(0x60, 54)
  return b
}
/** An icon file; each entry { claim: [w, h], data }; the directory may claim another size than the data's. */
function ico(entries) {
  const head = Buffer.alloc(6 + 16 * entries.length)
  head.writeUInt16LE(1, 2)
  head.writeUInt16LE(entries.length, 4)
  let off = head.length
  entries.forEach((e, i) => {
    const at = 6 + 16 * i
    head[at] = e.claim[0] % 256
    head[at + 1] = e.claim[1] % 256
    head.writeUInt16LE(1, at + 4)
    head.writeUInt16LE(32, at + 6)
    head.writeUInt32LE(e.data.length, at + 8)
    head.writeUInt32LE(off, at + 12)
    off += e.data.length
  })
  return Buffer.concat([head, ...entries.map(e => e.data)])
}
const GIF = Buffer.from('R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64')
const WEBP_LOSSY = Buffer.from('UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=', 'base64')
const WEBP_LOSSLESS = Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64')

test('the sizes from the headers: GIF screen, WebP VP8 / VP8L / VP8X, BMP (top-down too), ICO by its largest entry\'s own data', () => { // public-check: allow card-code WebP chunk names
  assert.deepEqual(imageSizeOf(GIF, 'gif'), { width: 1, height: 1 })
  assert.deepEqual(imageSizeOf(WEBP_LOSSY, 'webp'), { width: 1, height: 1 })
  assert.deepEqual(imageSizeOf(WEBP_LOSSLESS, 'webp'), { width: 1, height: 1 })
  const vp8x = Buffer.alloc(30)
  vp8x.write('RIFF', 0, 'latin1')
  vp8x.write('WEBPVP8X', 8, 'latin1')
  vp8x.writeUIntLE(799, 24, 3)
  vp8x.writeUIntLE(599, 27, 3)
  assert.deepEqual(imageSizeOf(vp8x, 'webp'), { width: 800, height: 600 })
  assert.deepEqual(imageSizeOf(bmp(40, 30), 'bmp'), { width: 40, height: 30 })
  assert.deepEqual(imageSizeOf(bmp(40, -30), 'bmp'), { width: 40, height: 30 }, 'top-down')
  assert.equal(imageKindOf(ico([{ claim: [16, 16], data: png(16, 16) }])), 'ico')
  assert.deepEqual(imageSizeOf(ico([{ claim: [16, 16], data: png(16, 16) }, { claim: [32, 32], data: png(32, 32) }]), 'ico'), { width: 32, height: 32 }, 'the largest (measured: Chromium shows it)')
  // a directory claiming 16 x 16 for a 9000 x 9000 PNG: the PNG's own size counts, so the cap holds
  const liar = ico([{ claim: [16, 16], data: Buffer.alloc(30, 0x41) }])
  const big = png(1, 1)
  big.writeUInt32BE(9000, 16)
  big.writeUInt32BE(9000, 20)
  const lying = ico([{ claim: [16, 16], data: big }])
  assert.deepEqual(imageSizeOf(lying, 'ico'), { width: 9000, height: 9000 })
  assert.equal(copyable({ source: 'cid', kind: 'ico', bytes: lying }), false, '81 megapixels behind a 16 x 16 claim: no copy')
  assert.equal(imageSizeOf(liar, 'ico'), null, 'an entry whose data is neither PNG nor DIB: no size, no copy')
  // a DIB entry: its height counts the mask too
  const dib = Buffer.alloc(40)
  dib.writeUInt32LE(40, 0)
  dib.writeInt32LE(48, 4)
  dib.writeInt32LE(96, 8)
  assert.deepEqual(imageSizeOf(ico([{ claim: [48, 48], data: dib }]), 'ico'), { width: 48, height: 48 })
  // the cap for every type
  const gifBig = Buffer.from(GIF)
  gifBig.writeUInt16LE(65535, 6)
  gifBig.writeUInt16LE(65535, 8)
  assert.equal(copyable({ source: 'cid', kind: 'gif', bytes: gifBig }), false, 'a 65535 x 65535 GIF screen')
  assert.ok(65535 * 65535 > COPY_MAX_PIXELS)
  assert.equal(copyable({ source: 'cid', kind: 'webp', bytes: vp8x }), true)
  assert.deepEqual(imageItems({ source: 'cid', kind: 'gif', bytes: gifBig }, () => true), ['saveImage'])
})

test('the decoder\'s rules: only data: requests; the image as a JSON literal, never code', () => {
  assert.equal(decoderRequestAllowed(DECODER_DOC), true)
  assert.equal(decoderRequestAllowed('data:image/gif;base64,R0lG'), true)
  for (const url of ['http://127.0.0.1/x.png', 'https://x.example/', 'ws://x', 'file:///etc/passwd', 'blob:null/x', 'mail-view://view/x', 'cid-img://m1/x', 'devtools://x', '', null]) {
    assert.equal(decoderRequestAllowed(url), false, String(url))
  }
  assert.match(DECODER_DOC, /^data:text\/html/)
  assert.ok(decodeURIComponent(DECODER_DOC).includes("default-src 'none'; img-src data:"))
  // a hostile "URL" stays one string argument: the function's source is fixed, the argument is JSON
  const evil = 'data:image/gif;base64,")+alert(1)+("\\u2028</script>`${x}`'
  const script = decodeScript(evil)
  assert.ok(script.endsWith(`)(${JSON.stringify(evil)})`))
  const fn = script.slice(0, script.lastIndexOf(')(') + 1)
  assert.equal(decodeScript('data:x'), `${fn}(${JSON.stringify('data:x')})`, 'the same function for every image')
  assert.equal(new Function(`return ${JSON.stringify(evil)}`)(), evil, 'the literal gives back exactly the string')
})

/** A fake Electron: windows that record their options, a partition whose handlers we can call, a decoder page. */
function fakeElectron({ answer = async () => 'data:image/png;base64,' + png(4, 3).toString('base64') } = {}) {
  const made = []
  const ses = { handlers: {}, webRequest: { onBeforeRequest: fn => (ses.handlers.request = fn) }, setPermissionRequestHandler: fn => (ses.handlers.permission = fn), setPermissionCheckHandler: fn => (ses.handlers.check = fn) }
  class BrowserWindow {
    constructor(opts) {
      this.opts = opts
      this.destroyed = false
      this.scripts = []
      this.webContents = {
        setWindowOpenHandler: fn => (this.openHandler = fn),
        on: (ev, fn) => ((this.events ||= {})[ev] = fn),
        loadURL: async url => (this.loaded = url),
        executeJavaScript: async code => {
          this.scripts.push(code)
          return answer(code)
        },
      }
      made.push(this)
    }
    isDestroyed() {
      return this.destroyed
    }
    destroy() {
      this.destroyed = true
    }
  }
  const session = { fromPartition: name => ((ses.name = name), ses) }
  const nativeImage = {
    createFromBuffer: buf => {
      const size = imageSizeOf(buf, imageKindOf(buf))
      return { isEmpty: () => !size, getSize: () => size }
    },
  }
  return { BrowserWindow, session, nativeImage, made, ses }
}

/** Timers we step by hand. */
function stepTimers() {
  let now = 0
  let id = 0
  const list = new Map()
  return {
    setTimeout: (fn, ms) => (list.set(++id, { at: now + ms, fn }), id),
    clearTimeout: i => list.delete(i),
    advance: ms => {
      now += ms
      for (const [i, t] of [...list]) if (t.at <= now) (list.delete(i), t.fn())
    },
  }
}

test('the decoder window: hidden, sandboxed, no preload, its own partition that lets only data: through', async () => {
  const e = fakeElectron()
  const dec = createImageDecoder({ ...e, idleMs: 60_000 })
  const r = await dec.decode(GIF, 'gif', { width: 4, height: 3 })
  assert.equal(r.ok, true)
  const w = e.made[0]
  assert.equal(e.ses.name, DECODER_PARTITION)
  assert.ok(!DECODER_PARTITION.startsWith('persist:'), 'memory only')
  assert.equal(w.opts.show, false)
  assert.equal(w.opts.webPreferences.preload, undefined)
  assert.equal(w.opts.webPreferences.sandbox, true)
  assert.equal(w.opts.webPreferences.contextIsolation, true)
  assert.equal(w.opts.webPreferences.nodeIntegration, false)
  assert.equal(w.opts.webPreferences.session, e.ses)
  assert.equal(w.loaded, DECODER_DOC)
  assert.deepEqual(w.openHandler(), { action: 'deny' })
  let prevented = false
  w.events['will-navigate']({ preventDefault: () => (prevented = true) })
  assert.equal(prevented, true)
  const decided = url => new Promise(res => e.ses.handlers.request({ url }, res))
  assert.deepEqual(await decided('http://127.0.0.1/a.png'), { cancel: true })
  assert.deepEqual(await decided('data:image/gif;base64,AA=='), { cancel: false })
  let granted = null
  e.ses.handlers.permission(null, 'media', g => (granted = g))
  assert.equal(granted, false)
  assert.equal(e.ses.handlers.check(), false)
  // the image went in as the JSON literal of its data: URL
  assert.ok(w.scripts[0].endsWith(`(${JSON.stringify(`data:image/gif;base64,${GIF.toString('base64')}`)})`))
  dec.stop()
  assert.equal(w.destroyed, true)
  assert.equal(dec.alive(), false)
})

test('the decoder\'s result is checked: a PNG, decodable, of the header\'s size; anything else is no copy', async () => {
  for (const [answer, want] of [
    [async () => 'data:image/jpeg;base64,' + png(4, 3).toString('base64'), 'bad_result'],
    [async () => 'data:image/png;base64,' + Buffer.from('not a png').toString('base64'), 'bad_result'],
    [async () => 'data:image/png;base64,' + png(5, 3).toString('base64'), 'bad_result'],
    [async () => 42, 'bad_result'],
    [async () => {
      throw new Error('EncodingError: The source image cannot be decoded.')
    }, 'failed'],
  ]) {
    const dec = createImageDecoder({ ...fakeElectron({ answer }), idleMs: 60_000 })
    const r = await dec.decode(GIF, 'gif', { width: 4, height: 3 })
    assert.deepEqual(r, { ok: false, error: want })
    dec.stop()
  }
})

test('one at a time, the time limit takes the window, idle closes it', async () => {
  // busy
  let release
  const slow = fakeElectron({ answer: () => new Promise(res => (release = () => res('data:image/png;base64,' + png(4, 3).toString('base64')))) })
  let dec = createImageDecoder({ ...slow, idleMs: 60_000 })
  const first = dec.decode(GIF, 'gif', { width: 4, height: 3 })
  await new Promise(r => setImmediate(r))
  assert.deepEqual(await dec.decode(GIF, 'gif', { width: 4, height: 3 }), { ok: false, error: 'busy' })
  release()
  assert.equal((await first).ok, true)
  dec.stop()
  // the time limit: the window is destroyed, the next decoding gets a new one
  const timers = stepTimers()
  let hang = true
  const e = fakeElectron({ answer: () => (hang ? new Promise(() => {}) : Promise.resolve('data:image/png;base64,' + png(4, 3).toString('base64'))) })
  dec = createImageDecoder({ ...e, timers, timeoutMs: 5000, idleMs: 30_000 })
  const stuck = dec.decode(GIF, 'gif', { width: 4, height: 3 })
  await new Promise(r => setImmediate(r))
  timers.advance(5000)
  assert.deepEqual(await stuck, { ok: false, error: 'timeout' })
  assert.equal(e.made[0].destroyed, true)
  hang = false
  assert.equal((await dec.decode(GIF, 'gif', { width: 4, height: 3 })).ok, true)
  assert.equal(e.made.length, 2, 'a new window')
  // idle
  timers.advance(29_999)
  assert.equal(dec.alive(), true)
  timers.advance(1)
  assert.equal(dec.alive(), false)
  assert.equal(e.made[1].destroyed, true)
})

function actions({ decoder = null, download = null } = {}) {
  const calls = []
  const deps = {
    dialog: {},
    clipboard: {
      write: async items => calls.push(['write', Object.keys(items[0].types)]),
      has: async () => true,
      clear: () => calls.push(['clear']),
    },
    ClipboardItem: class {
      constructor(types) {
        this.types = types
      }
    },
    nativeImage: {
      createFromBuffer: buf => (calls.push(['native', imageKindOf(buf)]), { isEmpty: () => false, toPNG: () => png(1, 1) }),
    },
    getWindow: () => null,
    fileFallback: () => 'kep',
    decoder,
    download: download || (async () => ({ ok: false, error: 'network' })),
    log: line => calls.push(['log', line]),
  }
  return { a: createImageActions(deps), calls }
}

test('copy routing: PNG / JPEG here, GIF / WebP / BMP / ICO in the window with the header\'s size; a failure writes nothing', async () => {
  const asked = []
  const decoder = {
    decode: async (bytes, kind, size) => (asked.push([kind, size]), kind === 'bmp' ? { ok: false, error: 'timeout' } : { ok: true, png: png(1, 1) }),
  }
  let { a, calls } = actions({ decoder })
  for (const [kind, bytes] of [['gif', GIF], ['webp', WEBP_LOSSY], ['ico', ico([{ claim: [16, 16], data: png(16, 16) }])]]) {
    assert.equal(await a.copyImage({ source: 'cid', kind, bytes }), 'copied', kind)
  }
  assert.deepEqual(asked, [['gif', { width: 1, height: 1 }], ['webp', { width: 1, height: 1 }], ['ico', { width: 16, height: 16 }]])
  assert.ok(!calls.some(c => c[0] === 'native'), 'the main process does not try them itself')
  assert.match(calls.filter(c => c[0] === 'log').at(-1)[1], /^image copied \(ico, decoded\)$/)
  ;({ a, calls } = actions({ decoder }))
  assert.equal(await a.copyImage({ source: 'cid', kind: 'bmp', bytes: bmp(40, 30) }), 'failed')
  assert.ok(!calls.some(c => c[0] === 'write' || c[0] === 'clear'), 'nothing on the clipboard, nothing cleared')
  assert.equal(calls.at(-1)[1], 'image copy failed (decode_timeout)')
  ;({ a, calls } = actions({ decoder }))
  assert.equal(await a.copyImage({ source: 'cid', kind: 'png', bytes: png(4, 4) }), 'copied')
  assert.deepEqual(calls.find(c => c[0] === 'native'), ['native', 'png'])
})

test('copy of an external image: one download, then the same routing; busy shared with its save', async () => {
  const decoder = { decode: async () => ({ ok: true, png: png(1, 1) }) }
  let release
  const gate = new Promise(r => (release = r))
  const got = []
  const download = async url => {
    got.push(url)
    await gate
    return { ok: true, kind: 'gif', bytes: GIF }
  }
  const { a, calls } = actions({ decoder, download })
  const first = a.copyImage({ source: 'web', url: 'https://img.example.com/a.gif' })
  assert.equal(await a.copyImage({ source: 'web', url: 'https://img.example.com/a.gif' }), 'busy')
  assert.equal(await a.saveImage({ source: 'web', url: 'https://img.example.com/a.gif' }), 'busy', 'a save waits for the copy too')
  release()
  assert.equal(await first, 'copied')
  assert.equal(got.length, 1)
  assert.match(calls.filter(c => c[0] === 'log').at(-1)[1], /^image copied \(external, gif, decoded\)$/)
  const failing = actions({ decoder, download: async () => ({ ok: false, error: 'redirect' }) })
  assert.equal(await failing.a.copyImage({ source: 'web', url: 'https://img.example.com/a.gif' }), 'redirect')
  assert.ok(!failing.calls.some(c => c[0] === 'write'))
})
