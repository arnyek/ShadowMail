// "Kép mentése…" and "Kép másolása" in the message's right-click menu, the main-process side: which image is under
// the click (message-image.js: the type from the BYTES, a data: URL strictly, an embedded part only of the open
// message, an external image copy-only), the items (context-menu.js), and what saving and copying do
// (image-actions.js: the save dialog + Mark-of-the-Web, a PNG on the clipboard, the screen copy, the pixel cap).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import {
  COPY_MAX_PIXELS,
  IMAGE_MAX_BYTES,
  cidImageRef,
  copyable,
  dataImageBytes,
  imageFileName,
  imageItems,
  imageKindOf,
  imageSizeOf,
  resolveImage,
} from '../app/main/message-image.js'
import { ContextMenus, menuItems } from '../app/main/context-menu.js'
import { createImageActions } from '../app/main/image-actions.js'

const FRAME = 'mail-view://view/35c3f22845548eee9d288c6'

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(zlib.crc32(body))
  return Buffer.concat([len, body, crc])
}

/** A real PNG (RGB, one colour) of the given size; the IHDR may claim another size (claimW / claimH). */
function png(w, h, { claimW = w, claimH = h } = {}) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(claimW, 0)
  ihdr.writeUInt32BE(claimH, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const rows = Buffer.alloc((w * 3 + 1) * h, 0x7f)
  for (let y = 0; y < h; y++) rows[y * (w * 3 + 1)] = 0
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

/** A JPEG header up to its frame (APP0 JFIF, then SOF0 with the size): enough for the type and the size. */
function jpeg(w, h) {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 1, 1, 0, 0, 1, 0, 1, 0, 0])
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 8, h >> 8, h & 0xff, w >> 8, w & 0xff, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1])
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])])
}

const GIF = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.from([2, 0, 2, 0, 0, 0, 0]), Buffer.from([0x3b])])
const WEBP = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.from([20, 0, 0, 0]), Buffer.from('WEBPVP8 ', 'latin1'), Buffer.alloc(12)])
const BMP = (() => {
  const b = Buffer.alloc(58)
  b.write('BM', 0, 'latin1')
  b.writeUInt32LE(58, 2)
  b.writeUInt32LE(54, 10)
  b.writeUInt32LE(40, 14)
  return b
})()
/** An icon file whose one image is a PNG (the directory entry points at it). */
function ico(image) {
  const head = Buffer.from([0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0, 0, 0, 0, 0, 22, 0, 0, 0])
  head.writeUInt32LE(image.length, 14)
  return Buffer.concat([head, image])
}
const ICO = ico(png(16, 16))
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="1" height="1"/></svg>')
const HTML = Buffer.from('<!doctype html><script>alert(1)</script>')

const dataUrl = (mime, bytes) => `data:${mime};base64,${bytes.toString('base64')}`

test('the type comes from the bytes: png, jpeg, gif, webp, bmp, ico; SVG, HTML, text and a bare "BM" are none', () => {
  assert.equal(imageKindOf(png(2, 2)), 'png')
  assert.equal(imageKindOf(jpeg(3, 2)), 'jpeg')
  assert.equal(imageKindOf(GIF), 'gif')
  assert.equal(imageKindOf(WEBP), 'webp')
  assert.equal(imageKindOf(BMP), 'bmp')
  assert.equal(imageKindOf(ICO), 'ico')
  const bad = (edit) => {
    const b = Buffer.from(ICO)
    edit(b)
    return b
  }
  for (const [name, b] of [
    ['00 00 01 00 and text', Buffer.concat([Buffer.from([0, 0, 1, 0, 5, 0]), Buffer.from('not an icon directory at all, just text')])],
    ['icon: no image', bad(b => b.writeUInt16LE(0, 4))],
    ['icon: the image past the end', bad(b => b.writeUInt32LE(ICO.length, 14))],
    ['icon: the image inside the directory', bad(b => b.writeUInt32LE(6, 18))],
    ['icon: a directory longer than the bytes', bad(b => b.writeUInt16LE(200, 4))],
    ['icon: reserved byte set', bad(b => (b[9] = 1))],
    ['svg', SVG],
    ['html', HTML], ['text', Buffer.from('hello world, a text part')], ['bare BM', Buffer.from('BM this is no bitmap at all')], ['empty', Buffer.alloc(0)]]) {
    assert.equal(imageKindOf(b), null, name)
  }
  assert.equal(imageKindOf('not a buffer'), null)
})

test('the size from the header: PNG IHDR, JPEG SOF (past APPn and fill bytes); none for a broken one', () => {
  assert.deepEqual(imageSizeOf(png(40, 30), 'png'), { width: 40, height: 30 })
  assert.deepEqual(imageSizeOf(jpeg(640, 480), 'jpeg'), { width: 640, height: 480 })
  const filled = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xff]), jpeg(7, 5).subarray(3)])
  assert.deepEqual(imageSizeOf(filled, 'jpeg'), { width: 7, height: 5 })
  assert.equal(imageSizeOf(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 2]), 'jpeg'), null, 'the scan before any frame header')
  assert.equal(imageSizeOf(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 1]), 'jpeg'), null, 'a length under 2')
  assert.equal(imageSizeOf(png(2, 2).subarray(0, 20), 'png'), null)
  assert.deepEqual(imageSizeOf(GIF, 'gif'), { width: 2, height: 2 }, 'GIF: the logical screen')
})

test('a data: URL strictly: the five image types in base64 only; SVG, HTML, not base64, broken or too big: none', () => {
  const p = png(4, 3)
  assert.ok(dataImageBytes(dataUrl('image/png', p)).equals(p))
  assert.ok(dataImageBytes(dataUrl('IMAGE/JPG', jpeg(2, 2))).equals(jpeg(2, 2)), 'the sanitizer is case-blind and takes jpg')
  assert.ok(dataImageBytes(`data:image/png;base64,${p.toString('base64').replace(/(.{20})/g, '$1\n')}`).equals(p), 'white space in the payload')
  for (const url of [
    dataUrl('image/svg+xml', p),
    dataUrl('text/html', p),
    dataUrl('application/octet-stream', p),
    dataUrl('image/svg+xml', SVG),
    dataUrl('text/html', HTML),
    `data:image/png,${encodeURIComponent(p.toString('latin1'))}`,
    'data:image/png;base64,iVBOR%30',
    'data:image/png;base64,A',
    'data:image/png;base64,',
    'image/png;base64,AAAA',
    null,
  ]) {
    assert.equal(dataImageBytes(url), null, String(url).slice(0, 40))
  }
  const big = `data:image/png;base64,${'A'.repeat(Math.ceil(((IMAGE_MAX_BYTES + 8) * 4) / 3 / 4) * 4)}`
  assert.equal(dataImageBytes(big), null, 'over IMAGE_MAX_BYTES decoded')
})

test('cid-img URL: the open message id and the cid, %-decoded; anything else is none', () => {
  assert.deepEqual(cidImageRef('cid-img://m12/kep1%40x'), { id: 12, cid: 'kep1@x' })
  assert.equal(cidImageRef('cid-img://x12/kep'), null)
  assert.equal(cidImageRef('cid-img://m12/%E9'), null)
  assert.equal(cidImageRef('https://m12/kep'), null)
})

test('resolveImage: an embedded part only of the open message, a data: image, an external one of an allowed host; the rest none', () => {
  const p = png(5, 4)
  const parts = { 'kep1@x': { contentType: 'image/png', content: p, filename: 'logo.png' }, 'fake@x': { contentType: 'image/png', content: SVG, filename: 'logo.png' }, 'html@x': { contentType: 'image/png', content: HTML } }
  const cidImage = (id, cid) => (id === 7 ? parts[cid] || null : null)
  const img = resolveImage({ mediaType: 'image', srcURL: 'cid-img://m7/kep1%40x' }, { cidImage })
  assert.equal(img.source, 'cid')
  assert.equal(img.kind, 'png')
  assert.ok(img.bytes.equals(p))
  assert.equal(img.name, 'logo.png')
  assert.equal(resolveImage({ mediaType: 'image', srcURL: 'cid-img://m8/kep1%40x' }, { cidImage }), null, 'another message (not the open one)')
  assert.equal(resolveImage({ mediaType: 'image', srcURL: 'cid-img://m7/fake%40x' }, { cidImage }), null, 'an SVG labelled image/png')
  assert.equal(resolveImage({ mediaType: 'image', srcURL: 'cid-img://m7/html%40x' }, { cidImage }), null, 'HTML labelled image/png')
  const d = resolveImage({ mediaType: 'image', srcURL: dataUrl('image/png', jpeg(3, 3)) }, { cidImage })
  assert.equal(d.source, 'data')
  assert.equal(d.kind, 'jpeg', 'a JPEG in a data:image/png URL is a JPEG')
  assert.equal(resolveImage({ mediaType: 'image', srcURL: 'https://img.example.com/a.png' }, { cidImage }), null, 'an external image whose host is not allowed')
  const webAllowed = host => host === 'img.example.com'
  assert.deepEqual(resolveImage({ mediaType: 'image', srcURL: 'https://IMG.example.com/a.png?u=1' }, { cidImage, webAllowed }), { source: 'web', url: 'https://IMG.example.com/a.png?u=1' }, 'the host compared in lower case')
  assert.equal(resolveImage({ mediaType: 'image', srcURL: 'https://other.example.com/a.png' }, { cidImage, webAllowed }), null)
  assert.equal(resolveImage({ mediaType: 'image', srcURL: '' }, { cidImage }), null, 'a data: URL over ~2 MB comes empty from Chromium')
  assert.equal(resolveImage({ mediaType: 'none', srcURL: '' }, { cidImage }), null, 'an external image before "Képek betöltése"')
  assert.equal(resolveImage({ mediaType: 'image', srcURL: dataUrl('image/svg+xml', SVG) }, { cidImage }), null)
  assert.equal(resolveImage({ mediaType: 'image', srcURL: 'file:///C:/x.png' }, { cidImage }), null)
  assert.equal(resolveImage({ mediaType: 'video', srcURL: 'cid-img://m7/kep1%40x' }, { cidImage }), null)
  const decodes = () => true
  assert.deepEqual(imageItems(img, decodes), ['saveImage', 'copyImage'])
  assert.deepEqual(imageItems(img, () => false), ['saveImage'], 'the decoder gives no picture: save only')
  assert.deepEqual(imageItems(img), ['saveImage'], 'no decoder given: save only')
  assert.deepEqual(imageItems({ source: 'cid', kind: 'gif', bytes: GIF }, () => false), ['saveImage', 'copyImage'], 'GIF: copy by the decoder window, not decoded before the choice')
  assert.deepEqual(imageItems({ source: 'web', url: 'https://img.example.com/a.png' }, decodes), ['saveImage', 'copyImage'], 'a loaded external image: save and copy (each a download)')
  assert.deepEqual(imageItems(null, decodes), [])
})

test('the offered file name: the real type\'s extension, the part name safe, the fallback without one', () => {
  assert.equal(imageFileName('logo.png', 'jpeg', 'kep'), 'logo.jpg', 'image/png label, JPEG bytes')
  assert.equal(imageFileName('', 'png', 'kep'), 'kep.png')
  assert.equal(imageFileName('', 'gif', 'image'), 'image.gif')
  assert.equal(imageFileName('a/b\\c:d.exe', 'png', 'kep'), 'a_b_c_d.png')
  assert.equal(imageFileName('con.png', 'png', 'kep'), '_con.png')
  assert.equal(imageFileName('noext', 'webp', 'kep'), 'noext.webp')
  assert.equal(imageFileName('.png', 'png', 'kep'), 'kep.png', 'no hidden dot-file')
  assert.equal(imageFileName('.hidden.jpg', 'jpeg', 'kep'), 'kep.jpg')
  assert.equal(imageFileName('x\u202egnp.exe', 'png', 'kep'), 'x_gnp.png', 'no right-to-left override')
})

test('copyable: any image of the message\'s own whose header gives a size up to COPY_MAX_PIXELS; nothing else', () => {
  assert.equal(copyable({ source: 'cid', kind: 'png', bytes: png(4, 4) }), true)
  assert.equal(copyable({ source: 'data', kind: 'jpeg', bytes: jpeg(800, 600) }), true)
  assert.equal(copyable({ source: 'cid', kind: 'gif', bytes: GIF }), true, 'GIF: a 2 x 2 logical screen')
  assert.equal(copyable({ source: 'cid', kind: 'webp', bytes: WEBP }), false, 'a VP8 chunk without its start code: no size')
  assert.equal(copyable({ source: 'cid', kind: 'bmp', bytes: BMP }), false, 'a BMP of width 0')
  assert.equal(copyable({ source: 'cid', kind: 'ico', bytes: ICO }), true, 'an icon whose one image is a 16 x 16 PNG')
  assert.equal(copyable({ source: 'web' }), false)
  assert.equal(copyable(null), false)
  assert.equal(copyable({ source: 'cid', kind: 'png', bytes: png(1, 1, { claimW: 10000, claimH: 5001 }) }), false, 'over 50 megapixels')
  assert.equal(copyable({ source: 'cid', kind: 'png', bytes: png(1, 1, { claimW: 10000, claimH: 5000 }) }), true, 'exactly 50 megapixels')
  assert.equal(10000 * 5000, COPY_MAX_PIXELS)
  assert.equal(copyable({ source: 'cid', kind: 'png', bytes: png(1, 1, { claimW: 0, claimH: 5 }) }), false)
  assert.equal(copyable({ source: 'cid', kind: 'jpeg', bytes: Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 2]) }), false, 'a JPEG without a frame header')
})

function menus(parts = {}, { decodes = () => true, save = 'saved', copy = 'copied' } = {}) {
  const done = []
  let n = 0
  let open = 7
  const m = new ContextMenus({
    act: {
      writeText: text => done.push(['clipboard', text]),
      open: url => done.push(['open', url]),
      selectAll: source => done.push(['selectAll', source]),
      saveImage: async img => (done.push(['saveImage', img.kind, img.bytes.length]), save),
      copyImage: async img => (done.push(['copyImage', img.source, img.kind]), copy),
    },
    newToken: () => `token-${++n}`,
    cidImage: (id, cid) => (id === open ? parts[cid] || null : null),
    decodes: bytes => (done.push(['decodes', bytes.length]), decodes(bytes)),
    now: () => 1000,
    log: line => done.push(['log', line]),
  })
  return { m, done, openOther: () => (open = 8) }
}

test('the items: image items after the link items, before copy / select all; no image place = the old menu', () => {
  const p = png(5, 4)
  const parts = { 'kep1@x': { contentType: 'image/png', content: p }, 'anim@x': { contentType: 'image/gif', content: GIF }, 'big@x': { contentType: 'image/png', content: png(1, 1, { claimW: 20000, claimH: 20000 }) } }
  const { m, done } = menus(parts)
  const at = { frameUrl: FRAME, isMainFrame: false }
  assert.deepEqual(m.open({ mediaType: 'image', srcURL: 'cid-img://m7/kep1%40x', selectionText: '' }, at).items, ['saveImage', 'copyImage', 'selectAll'])
  assert.deepEqual(m.open({ mediaType: 'image', srcURL: 'cid-img://m7/kep1%40x', linkURL: 'https://x.example/', selectionText: '' }, at).items, ['copyLink', 'openLink', 'saveImage', 'copyImage'])
  assert.deepEqual(m.open({ mediaType: 'image', srcURL: 'cid-img://m7/kep1%40x', selectionText: 'szöveg' }, at).items, ['saveImage', 'copyImage', 'copy'])
  // GIF: copy by the decoder window on the choice; an over-the-cap PNG: save only; the main decoder asked for neither
  done.length = 0
  assert.deepEqual(m.open({ mediaType: 'image', srcURL: 'cid-img://m7/anim%40x', selectionText: '' }, at).items, ['saveImage', 'copyImage', 'selectAll'])
  assert.deepEqual(m.open({ mediaType: 'image', srcURL: 'cid-img://m7/big%40x', selectionText: '' }, at).items, ['saveImage', 'selectAll'])
  assert.ok(!done.some(d => d[0] === 'decodes'), 'no decoding for a GIF or over 50 megapixels')
  // an external image without "Képek betöltése" for its host: no image item (the allowed one: test/external-image.test.js)
  assert.deepEqual(m.open({ mediaType: 'image', srcURL: 'https://img.example.com/a.png', selectionText: '' }, at).items, ['selectAll'])
  // a PNG the decoder gives nothing for: save only
  const broken = menus(parts, { decodes: () => false }).m
  assert.deepEqual(broken.open({ mediaType: 'image', srcURL: 'cid-img://m7/kep1%40x', selectionText: '' }, at).items, ['saveImage', 'selectAll'])
  // no image: byte for byte the old items
  for (const params of [{ linkURL: '', selectionText: '' }, { linkURL: 'https://x.example/', selectionText: '' }, { linkURL: 'mailto:a@example.invalid', selectionText: 'x' }, { mediaType: 'none', srcURL: '', selectionText: '' }]) {
    assert.deepEqual(m.open(params, at).items, menuItems(params), JSON.stringify(params))
  }
  // the page itself (a plain-text body) gets no image items
  assert.deepEqual(m.open({ mediaType: 'image', srcURL: 'cid-img://m7/kep1%40x', selectionText: '' }, { frameUrl: 'file:///app/index.html', isMainFrame: true }).items, ['selectAll'])
  // what the page gets: no image URL
  const sent = m.open({ mediaType: 'image', srcURL: 'cid-img://m7/kep1%40x', selectionText: '', x: 10, y: 20 }, at)
  assert.ok(!JSON.stringify(sent).includes('cid-img'), JSON.stringify(sent))
})

test('choosing: save and copy from the kept parameters, answered when done; another message opened since, a failure, an old token: shown, nothing written', async () => {
  const p = png(5, 4)
  const parts = { 'kep1@x': { contentType: 'image/png', content: p } }
  const { m, done, openOther } = menus(parts)
  const at = { frameUrl: FRAME, isMainFrame: false }
  const img = { mediaType: 'image', srcURL: 'cid-img://m7/kep1%40x', selectionText: '' }
  let sent = m.open(img, at)
  assert.deepEqual(await m.choose(sent.token, 'saveImage'), { ok: true })
  sent = m.open(img, at)
  assert.deepEqual(await m.choose(sent.token, 'copyImage'), { ok: true })
  assert.deepEqual(done.filter(d => d[0] === 'saveImage' || d[0] === 'copyImage'), [['saveImage', 'png', p.length], ['copyImage', 'cid', 'png']])
  done.length = 0
  // the old menu after another message was opened: the cid is not the open message's any more
  sent = m.open(img, at)
  openOther()
  assert.deepEqual(await m.choose(sent.token, 'copyImage'), { ok: false, error: 'gone' })
  assert.deepEqual(m.choose(sent.token, 'saveImage'), { ok: false, error: 'stale' }, 'used once')
  assert.ok(!done.some(d => d[0] === 'saveImage' || d[0] === 'copyImage'))
  // a failed save or copy: an error the page shows; a cancelled save is no error
  for (const [opts, item, want] of [
    [{ save: 'failed' }, 'saveImage', { ok: false, error: 'save_failed' }],
    [{ save: 'canceled' }, 'saveImage', { ok: true }],
    [{ copy: 'failed' }, 'copyImage', { ok: false, error: 'copy_failed' }],
  ]) {
    const x = menus(parts, opts).m
    const s = x.open(img, at)
    assert.deepEqual(await x.choose(s.token, item), want, JSON.stringify(opts))
  }
  // an external image: nothing offered
  assert.equal(m.open({ mediaType: 'image', srcURL: 'https://img.example.com/a.png', selectionText: '' }, at).items.includes('copyImage'), false)
  assert.deepEqual(m.choose('token-0', 'copyImage'), { ok: false, error: 'stale' })
})

function fakes({ decodeEmpty = false, hasPng = true, canceled = false, writeFails = false, saveFails = false } = {}) {
  const calls = []
  const win = { isDestroyed: () => false }
  const deps = {
    dialog: {
      showSaveDialog: async (w, opts) => {
        calls.push(['dialog', w === win, opts.defaultPath, opts.properties])
        return canceled ? { canceled: true } : { canceled: false, filePath: '/tmp/never-written/x' }
      },
    },
    clipboard: {
      write: async items => {
        if (writeFails) throw Object.assign(new Error('x'), { code: 'EBUSY' })
        calls.push(['write', items.length, Object.keys(items[0].types)])
      },
      has: async mime => (calls.push(['has', mime]), hasPng),
      clear: () => calls.push(['clear']),
    },
    ClipboardItem: class {
      constructor(types) {
        this.types = types
      }
    },
    nativeImage: {
      createFromBuffer: bytes => {
        calls.push(['decode', bytes.length])
        return { isEmpty: () => decodeEmpty, toPNG: () => Buffer.from('png-out') }
      },
    },
    getWindow: () => win,
    fileFallback: () => 'kep',
    saveMarked: ({ filePath, content }) => {
      if (saveFails) throw Object.assign(new Error('x'), { code: 'EACCES' })
      calls.push(['saveMarked', filePath, content.length])
    },
    log: line => calls.push(['log', line]),
  }
  return { deps, calls }
}

test('save: the main process\'s dialog with the real type\'s name, then the bytes marked; cancel writes nothing; a failure is an answer', async () => {
  const p = png(5, 4)
  let { deps, calls } = fakes()
  assert.equal(await createImageActions(deps).saveImage({ source: 'cid', kind: 'jpeg', bytes: p, name: 'logo.png' }), 'saved')
  assert.deepEqual(calls.slice(0, 2), [['dialog', true, 'logo.jpg', ['dontAddToRecent']], ['saveMarked', '/tmp/never-written/x', p.length]])
  assert.match(calls.at(-1)[1], /^image saved \(jpeg, \d+ bytes\)$/)
  ;({ deps, calls } = fakes({ canceled: true }))
  assert.equal(await createImageActions(deps).saveImage({ source: 'data', kind: 'png', bytes: p, name: '' }), 'canceled')
  assert.deepEqual(calls, [['dialog', true, 'kep.png', ['dontAddToRecent']]])
  ;({ deps, calls } = fakes({ saveFails: true }))
  assert.equal(await createImageActions(deps).saveImage({ source: 'data', kind: 'png', bytes: p, name: '' }), 'failed')
  assert.equal(calls.at(-1)[1], 'image save failed (EACCES)')
})

test('copy: only a PNG / JPEG decoded here, a PNG written; never a clear; anything else or a failure leaves the clipboard', async () => {
  let { deps, calls } = fakes()
  assert.equal(await createImageActions(deps).copyImage({ source: 'cid', kind: 'png', bytes: png(4, 4) }), 'copied')
  assert.deepEqual(calls.filter(c => c[0] !== 'log').map(c => c[0]), ['decode', 'write', 'has'])
  assert.deepEqual(calls.find(c => c[0] === 'write'), ['write', 1, ['image/png']])
  assert.equal(calls.at(-1)[1], 'image copied (png)')
  ;({ deps, calls } = fakes())
  assert.equal(await createImageActions(deps).copyImage({ source: 'data', kind: 'jpeg', bytes: jpeg(4, 4) }), 'copied')
  // no decoder window given (this test's actions): a GIF fails; a WebP without a size and an over-the-cap PNG are no
  // copy at all; never a clipboard call
  for (const img of [{ source: 'cid', kind: 'gif', bytes: GIF }, { source: 'data', kind: 'webp', bytes: WEBP }, { source: 'cid', kind: 'png', bytes: png(1, 1, { claimW: 20000, claimH: 20000 }) }]) {
    ;({ deps, calls } = fakes())
    assert.equal(await createImageActions(deps).copyImage(img), 'failed', img.kind || img.source)
    assert.deepEqual(calls.filter(c => c[0] !== 'log'), [], 'no decoding, no clipboard call at all')
  }
  // does not decode, the write throws, nothing on the clipboard afterwards: failed, never a clear
  for (const [opts, code] of [[{ decodeEmpty: true }, 'not_decodable'], [{ writeFails: true }, 'EBUSY'], [{ hasPng: false }, 'empty']]) {
    ;({ deps, calls } = fakes(opts))
    assert.equal(await createImageActions(deps).copyImage({ source: 'cid', kind: 'png', bytes: png(4, 4) }), 'failed', code)
    assert.equal(calls.at(-1)[1], `image copy failed (${code})`)
    assert.ok(!calls.some(c => c[0] === 'clear'), 'the clipboard is never cleared')
  }
})
