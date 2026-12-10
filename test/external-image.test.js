// "Kép mentése…" on a loaded external image, the main-process side: the net guard's one-shot entry (exact URL, used
// once, expires), the download (no redirect followed, size cut before and while reading, type from the bytes, time
// limit), the menu (only while the host's images are on), and the save (one at a time, the dialog after the download,
// the log without a URL).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import { ONCE_TTL_MS, createOnceAllow, netDecision, guardLogLine } from '../app/main/net-guard.js'
import { DOWNLOAD_ERRORS, downloadImage, externalImageName } from '../app/main/external-image.js'
import { IMAGE_MAX_BYTES } from '../app/main/message-image.js'
import { ContextMenus } from '../app/main/context-menu.js'
import { createImageActions } from '../app/main/image-actions.js'

const FRAME = 'mail-view://view/35c3f22845548eee9d288c6'
const URL1 = 'https://img.example.com/hirlevel/logo.png?u=42'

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
const PNG = png(8, 6)
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')

test('the one-shot entry: exactly that URL, once, within its time; nothing else passes', () => {
  let now = 1000
  const once = createOnceAllow({ now: () => now })
  const d = (url, type = 'other', o = once) => netDecision({ url, resourceType: type }, new Set(), o)
  assert.equal(d(URL1), 'block', 'no entry: blocked as before')
  once.add(URL1)
  for (const other of ['https://img.example.com/hirlevel/logo.png?u=43', 'https://img.example.com/hirlevel/logo.png', 'http://img.example.com/hirlevel/logo.png?u=42', 'https://img2.example.com/hirlevel/logo.png?u=42', 'wss://img.example.com/hirlevel/logo.png?u=42']) {
    assert.equal(d(other), 'block', other)
  }
  assert.equal(d(URL1), 'allow-once')
  assert.equal(d(URL1), 'block', 'used up: a second request is blocked')
  assert.equal(d(URL1, 'image'), 'block')
  // expiry, with a stepped clock
  once.add(URL1)
  now += ONCE_TTL_MS
  assert.equal(d(URL1), 'block', 'expired at the limit')
  assert.equal(once.size(), 0)
  once.add(URL1)
  now += ONCE_TTL_MS - 1
  assert.equal(d(URL1), 'allow-once', 'just inside the limit')
  // every other decision as before
  const hosts = new Set(['img.example.com'])
  assert.equal(netDecision({ url: URL1, resourceType: 'image' }, hosts, once), 'allow')
  assert.equal(netDecision({ url: 'mail-view://view/x', resourceType: 'subFrame' }, hosts, once), 'pass')
  assert.equal(netDecision({ url: URL1, resourceType: 'other' }, hosts, null), 'block')
  assert.match(guardLogLine('allow-once', { url: URL1, resourceType: 'other' }), / allow-once other https:\/\/img\.example\.com$/, 'host only in the log')
})

/** A WHATWG-fetch stand-in: status, headers, a body in chunks (or one that never ends), what it was asked. */
function fakeFetch({ status = 200, type = 'basic', headers = {}, chunks = [PNG], hang = false, throws = null } = {}) {
  const asked = []
  let cancelled = false
  const fetch = async (url, init) => {
    asked.push({ url, init })
    if (throws) throw throws
    if (hang) {
      return new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))))
    }
    let i = 0
    return {
      status,
      type,
      headers: { get: k => (k.toLowerCase() in headers ? String(headers[k.toLowerCase()]) : null) },
      body: {
        getReader: () => ({
          read: async () => (i < chunks.length ? { done: false, value: new Uint8Array(chunks[i++]) } : { done: true }),
          cancel: async () => {
            cancelled = true
          },
        }),
      },
    }
  }
  return { fetch, asked, cancelled: () => cancelled }
}

// the time limit of its own: without the download's timer the hanging fetch would never end
test('the download: a bare request, the bytes and their real type; every failure a code', { timeout: 20_000 }, async () => {
  let f = fakeFetch({ headers: { 'content-type': 'image/gif' }, chunks: [PNG.subarray(0, 10), PNG.subarray(10)] })
  let r = await downloadImage(URL1, { fetch: f.fetch })
  assert.equal(r.ok, true)
  assert.equal(r.kind, 'png', 'the type from the bytes, not Content-Type')
  assert.ok(r.bytes.equals(PNG))
  const init = f.asked[0].init
  assert.equal(f.asked.length, 1)
  assert.equal(f.asked[0].url, URL1)
  assert.equal(init.redirect, 'manual')
  assert.equal(init.credentials, 'omit')
  assert.equal(init.cache, 'no-store')
  assert.equal(init.referrerPolicy, 'no-referrer')
  for (const [opts, code] of [
    [{ status: 302, headers: { location: 'https://evil.example/x.png' } }, 'redirect'],
    [{ status: 0, type: 'opaqueredirect' }, 'redirect'],
    [{ throws: new Error('Redirect was cancelled') }, 'redirect'],
    [{ status: 404 }, 'http_status'],
    [{ status: 500 }, 'http_status'],
    [{ chunks: [SVG] }, 'not_image'],
    [{ headers: { 'content-type': 'image/png' }, chunks: [Buffer.from('<!doctype html><p>x')] }, 'not_image'],
    [{ throws: new Error('net::ERR_CONNECTION_REFUSED') }, 'network'],
  ]) {
    f = fakeFetch(opts)
    r = await downloadImage(URL1, { fetch: f.fetch })
    assert.deepEqual(r, { ok: false, error: code }, JSON.stringify(opts).slice(0, 60))
    assert.ok(DOWNLOAD_ERRORS.includes(code))
  }
  // too large: from Content-Length before the body, and while reading a body without one (chunked)
  f = fakeFetch({ headers: { 'content-length': IMAGE_MAX_BYTES + 1 }, chunks: [] })
  assert.deepEqual(await downloadImage(URL1, { fetch: f.fetch }), { ok: false, error: 'too_large' })
  const mb = Buffer.alloc(1024 * 1024, 1)
  const many = Array.from({ length: 25 }, () => mb)
  f = fakeFetch({ chunks: many })
  assert.deepEqual(await downloadImage(URL1, { fetch: f.fetch }), { ok: false, error: 'too_large' })
  assert.equal(f.cancelled(), true, 'the read stops at the limit')
  f = fakeFetch({ chunks: [Buffer.concat([PNG, Buffer.alloc(100)])] })
  assert.deepEqual(await downloadImage(URL1, { fetch: f.fetch, maxBytes: PNG.length }), { ok: false, error: 'too_large' }, 'one byte over the limit')
  f = fakeFetch({ chunks: [PNG] })
  assert.equal((await downloadImage(URL1, { fetch: f.fetch, maxBytes: PNG.length })).ok, true, 'exactly at the limit')
  // a server that never answers: the time limit
  f = fakeFetch({ hang: true })
  assert.deepEqual(await downloadImage(URL1, { fetch: f.fetch, timeoutMs: 30 }), { ok: false, error: 'timeout' })
})

test('the offered name: the last path segment, %-decoded, without folders', () => {
  assert.equal(externalImageName(URL1), 'logo.png')
  assert.equal(externalImageName('https://x.example/a/b/K%C3%A9p%201.JPG'), 'Kép 1.JPG')
  assert.equal(externalImageName('https://x.example/a/..%2F..%2Fwin.ini'), 'win.ini')
  assert.equal(externalImageName('https://x.example/a/x%5Cy.png'), 'y.png')
  assert.equal(externalImageName('https://x.example/'), '')
  assert.equal(externalImageName('https://x.example/%E9.png'), '%E9.png')
  assert.equal(externalImageName('not a url'), '')
})

function menus({ allowed = new Set(['img.example.com']), save = 'saved' } = {}) {
  const done = []
  let n = 0
  const hosts = { set: allowed }
  const m = new ContextMenus({
    act: {
      writeText: () => {},
      open: () => {},
      selectAll: () => {},
      saveImage: async img => (done.push(['saveImage', img.source, img.url]), save),
      copyImage: async img => (done.push(['copyImage', img.source]), 'copied'),
    },
    newToken: () => `token-${++n}`,
    webAllowed: host => hosts.set.has(host),
    decodes: () => true,
    now: () => 1000,
  })
  return { m, done, hosts }
}

test('the menu: "Kép mentése…" and "Kép másolása" on an external image only while its host is allowed, again when chosen', async () => {
  const at = { frameUrl: FRAME, isMainFrame: false }
  const ext = { mediaType: 'image', srcURL: URL1, selectionText: '' }
  let { m, done, hosts } = menus()
  let sent = m.open(ext, at)
  assert.deepEqual(sent.items, ['saveImage', 'copyImage', 'selectAll'], 'save and copy')
  assert.ok(!JSON.stringify(sent).includes('example'), 'no URL to the page')
  assert.deepEqual(await m.choose(sent.token, 'saveImage'), { ok: true })
  assert.deepEqual(done, [['saveImage', 'web', URL1]])
  // in a link: the link items first
  assert.deepEqual(m.open({ ...ext, linkURL: 'https://x.example/' }, at).items, ['copyLink', 'openLink', 'saveImage', 'copyImage'])
  // before "Képek betöltése" (mediaType none) and for another host: nothing
  assert.deepEqual(m.open({ mediaType: 'none', srcURL: '', selectionText: '' }, at).items, ['selectAll'])
  assert.deepEqual(m.open({ ...ext, srcURL: 'https://other.example.com/a.png' }, at).items, ['selectAll'])
  // the host's images off since the right click (another message opened): gone, no save asked
  done.length = 0
  sent = m.open(ext, at)
  hosts.set = new Set()
  assert.deepEqual(await m.choose(sent.token, 'saveImage'), { ok: false, error: 'gone' })
  assert.deepEqual(done, [])
  // the answers the page shows
  for (const [save, want] of [['canceled', { ok: true }], ['busy', { ok: false, error: 'busy' }], ['redirect', { ok: false, error: 'redirect' }], ['too_large', { ok: false, error: 'too_large' }], ['failed', { ok: false, error: 'save_failed' }]]) {
    ;({ m } = menus({ save }))
    sent = m.open(ext, at)
    assert.deepEqual(await m.choose(sent.token, 'saveImage'), want, save)
  }
  ;({ m } = menus())
  sent = m.open(ext, at)
  assert.deepEqual(await m.choose(sent.token, 'copyImage'), { ok: true }, 'copy: a download too, on the choice')
})

function actions({ result = { ok: true, bytes: PNG, kind: 'png' }, canceled = false, gate = null } = {}) {
  const calls = []
  const deps = {
    dialog: {
      showSaveDialog: async (w, opts) => {
        calls.push(['dialog', opts.defaultPath])
        return canceled ? { canceled: true } : { canceled: false, filePath: '/tmp/never-written/x' }
      },
    },
    clipboard: {},
    ClipboardItem: class {},
    nativeImage: {},
    getWindow: () => ({ isDestroyed: () => false }),
    fileFallback: () => 'kep',
    saveMarked: ({ content }) => calls.push(['saveMarked', content.length]),
    download: async url => {
      calls.push(['download', url])
      if (gate) await gate
      return result
    },
    log: line => calls.push(['log', line]),
  }
  return { a: createImageActions(deps), calls }
}

test('the save: download, then the dialog with the URL\'s name and the real type; one at a time; the log without a URL', async () => {
  let { a, calls } = actions()
  assert.equal(await a.saveImage({ source: 'web', url: 'https://img.example.com/x/banner.gif?u=1' }), 'saved')
  assert.deepEqual(calls.filter(c => c[0] !== 'log'), [['download', 'https://img.example.com/x/banner.gif?u=1'], ['dialog', 'banner.png'], ['saveMarked', PNG.length]])
  assert.match(calls.at(-1)[1], /^image saved \(external, png, \d+ bytes\)$/)
  ;({ a, calls } = actions({ canceled: true }))
  assert.equal(await a.saveImage({ source: 'web', url: URL1 }), 'canceled')
  assert.ok(!calls.some(c => c[0] === 'saveMarked'), 'cancel: nothing written')
  ;({ a, calls } = actions({ result: { ok: false, error: 'redirect' } }))
  assert.equal(await a.saveImage({ source: 'web', url: URL1 }), 'redirect')
  assert.ok(!calls.some(c => c[0] === 'dialog'), 'no dialog after a failed download')
  assert.equal(calls.at(-1)[1], 'image save failed (external, redirect)')
  // one at a time: a second save while the first downloads sends nothing
  let release
  const gate = new Promise(r => (release = r))
  ;({ a, calls } = actions({ gate }))
  const first = a.saveImage({ source: 'web', url: URL1 })
  assert.equal(await a.saveImage({ source: 'web', url: URL1 }), 'busy')
  release()
  assert.equal(await first, 'saved')
  assert.equal(calls.filter(c => c[0] === 'download').length, 1)
  assert.equal(await a.saveImage({ source: 'web', url: URL1 }), 'saved', 'free again afterwards')
  assert.ok(calls.every(c => c[0] !== 'log' || !/example|logo|banner|\?u=/.test(c[1])), 'no URL, host or name in the log')
})
