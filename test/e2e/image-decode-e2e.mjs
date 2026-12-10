#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// "Kép másolása" for GIF / WebP / BMP / ICO through the hidden decoder window, in the real app (headless Electron +
// Playwright). Not part of `npm test`.
//
//   node test/e2e/image-decode-e2e.mjs        (E2E_LANG=en: the same in English)
//
// A POP3 account with an HTML message of embedded (cid:) and data: images: GIF, WebP lossy and lossless, BMP (bottom-up
// and top-down), ICO with two entries, a GIF claiming a 65535 x 65535 screen, a GIF that does not decode. Measured:
// "Kép másolása" on each, the clipboard holds a PNG of the image's size whose pixels equal Chromium's own decoding of
// the original in the page (the reference); the over-the-cap GIF has no copy item; the undecodable one shows the notice
// and the clipboard keeps its text; the decoder window is hidden, has no bridge and lets no request out (a fetch, an
// image and a stylesheet to a local server: 0 requests; a fetch through the partition from the main process, past the
// page's CSP: blocked, while a partition without the rule reaches the server); after a lock no decoder window is left; when the main window
// closes the app ends; the logs name no file, cid or URL.
// Playwright: PW=<path of the playwright package> (default: the repo's playwright-core devDependency).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import zlib from 'node:zlib'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { FakePop3Server } from '../helpers/fake-pop3.js'
import { createVaultedDatabase } from '../../core/vault/vaulted-db.js'
import { AccountStore } from '../../core/accounts/model.js'
import { newAccountDefaults } from '../../core/accounts/defaults.js'
import { t, seedLanguage } from './lang.mjs'

const require = createRequire(import.meta.url)
const { _electron } = require(process.env.PW || 'playwright-core')
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const electronBin = path.join(repo, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
const MASTER = 'Teszt-mesterjelszo-kep-dekodolas'
const sleep = ms => new Promise(r => setTimeout(r, ms))

const watchdog = setTimeout(() => {
  console.log('FAIL watchdog: the run took more than 4 minutes')
  process.exit(1)
}, 240_000)
watchdog.unref()

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(zlib.crc32(body))
  return Buffer.concat([len, body, crc])
}
/** An RGB PNG with a pattern (so a wrong orientation or offset shows in the pixels). */
function png(w, h) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let i = 0; i < 3; i++) raw[y * (w * 3 + 1) + 1 + x * 3 + i] = (x * 6 + y * 3 + i * 80) & 255
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}
/** A 24-bit BMP with a pattern; a negative height is top-down. */
function bmp(w, h) {
  const rows = Math.abs(h)
  const row = Math.ceil((w * 3) / 4) * 4
  const b = Buffer.alloc(54 + row * rows)
  b.write('BM', 0, 'latin1')
  b.writeUInt32LE(b.length, 2)
  b.writeUInt32LE(54, 10)
  b.writeUInt32LE(40, 14)
  b.writeInt32LE(w, 18)
  b.writeInt32LE(h, 22)
  b.writeUInt16LE(1, 26)
  b.writeUInt16LE(24, 28)
  b.writeUInt32LE(row * rows, 34)
  for (let y = 0; y < rows; y++) for (let x = 0; x < w; x++) for (let i = 0; i < 3; i++) b[54 + y * row + x * 3 + i] = (x * 5 + y * 7 + i * 60) & 255
  return b
}
function ico(pngs) {
  const head = Buffer.alloc(6 + 16 * pngs.length)
  head.writeUInt16LE(1, 2)
  head.writeUInt16LE(pngs.length, 4)
  let off = head.length
  pngs.forEach(([w, h, data], i) => {
    const at = 6 + 16 * i
    head[at] = w % 256
    head[at + 1] = h % 256
    head.writeUInt16LE(1, at + 4)
    head.writeUInt16LE(32, at + 6)
    head.writeUInt32LE(data.length, at + 8)
    head.writeUInt32LE(off, at + 12)
    off += data.length
  })
  return Buffer.concat([head, ...pngs.map(p => p[2])])
}
const b64lines = buf => buf.toString('base64').replace(/.{76}/g, '$&\r\n')
const GIF = Buffer.from('R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64')
const WEBP_LOSSLESS = Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64')
const GIF_HUGE = (() => {
  const b = Buffer.from(GIF)
  b.writeUInt16LE(65535, 6)
  b.writeUInt16LE(65535, 8)
  return b
})()
// a BMP whose header has a size but 0 bits per pixel: no decoder takes it (measured: a GIF without image data and a WebP
// with garbage data are no failure, Chromium draws something of the header's size for both)
const BMP_BROKEN = (() => {
  const b = bmp(40, 30)
  b.writeUInt16LE(0, 28)
  return b
})()
const BMP_UP = bmp(40, 30)
const BMP_DOWN = bmp(40, -30)
const ICO = ico([[16, 16, png(16, 16)], [32, 32, png(32, 32)]])

let hits = 0
const web = http.createServer((req, res) => {
  hits++
  res.end('x')
})
await new Promise(r => web.listen(0, '127.0.0.1', r))

const server = await new FakePop3Server().listen()
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'shadowmail-image-decode-e2e-'))
const dataDir = path.join(work, 'data')
fs.mkdirSync(dataDir)
seedLanguage(dataDir)
{
  const { db, vault } = await createVaultedDatabase(dataDir, MASTER)
  const store = new AccountStore(db, vault, { storeDir: path.join(dataDir, 'store') })
  store.save({ ...newAccountDefaults('pop3'), name: 'Fiok', email: 'p@example.invalid', in_host: '127.0.0.1', in_port: server.port, in_security: 'none', in_user: server.user, in_password: server.pass, smtp_host: '127.0.0.1', smtp_port: 1, smtp_security: 'none' })
  db.close()
}

const results = []
const check = (name, ok, detail = '') => {
  results.push(Boolean(ok))
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`)
}
const problems = []
let app
let ended = null
try {
  app = await _electron.launch({ executablePath: electronBin, args: [repo, '--ozone-platform=headless', '--disable-gpu'], cwd: repo, env: { ...process.env, SHADOWMAIL_DATA: dataDir } })
  app.process().once('exit', () => (ended = performance.now()))
  const page = await app.firstWindow()
  page.on('console', m => m.type() === 'error' && !/ERR_CONNECTION_REFUSED|connect ECONNREFUSED|^Blocked script execution in 'mail-view:/.test(m.text()) && problems.push(m.text()))
  page.on('pageerror', e => problems.push(e.message))
  await page.setViewportSize({ width: 1400, height: 1000 })
  // a lossy WebP from Chromium's own encoder (no WebP encoder in Node)
  const webpLossy = Buffer.from(
    await page.evaluate(() => {
      const c = document.createElement('canvas')
      c.width = 40
      c.height = 30
      const g = c.getContext('2d')
      for (let x = 0; x < 40; x += 10) {
        g.fillStyle = `rgb(${x * 6}, 100, ${255 - x * 6})`
        g.fillRect(x, 0, 10, 30)
      }
      return c.toDataURL('image/webp', 0.9).split(',')[1]
    }),
    'base64',
  )
  const IMAGES = {
    gif: ['image/gif', GIF],
    webplossy: ['image/webp', webpLossy],
    webplossless: ['image/webp', WEBP_LOSSLESS],
    bmpup: ['image/bmp', BMP_UP],
    bmpdown: ['image/bmp', BMP_DOWN],
    ico: ['image/x-icon', ICO],
    gifhuge: ['image/gif', GIF_HUGE],
    bmpbroken: ['image/bmp', BMP_BROKEN],
  }
  const b = 'BOUNDARY42'
  const imgs = Object.keys(IMAGES).map(k => `<p><img id="${k}" src="cid:${k}@x" alt="" width="40" height="30"></p>`).join('')
  const html = `<div><p>Kepek</p>${imgs}<p><img id="datagif" src="data:image/gif;base64,${GIF.toString('base64')}" width="40" height="30"></p><p><img id="databmp" src="data:image/bmp;base64,${BMP_UP.toString('base64')}" width="40" height="30"></p><p id="txt">szoveg</p></div>`
  const parts = Object.entries(IMAGES)
    .map(([k, [type, bytes]]) => `--${b}\r\nContent-Type: ${type}; name="${k}.bin"\r\nContent-ID: <${k}@x>\r\nContent-Disposition: inline; filename="${k}.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64lines(bytes)}\r\n`)
    .join('')
  server.add(Buffer.from(`From: f@example.invalid\r\nSubject: Dekodolando kepek\r\nDate: ${new Date(2025, 3, 6, 12).toUTCString()}\r\nMIME-Version: 1.0\r\nContent-Type: multipart/related; boundary="${b}"\r\n\r\n--${b}\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${html}\r\n${parts}--${b}--\r\n`))

  await page.locator('#vault-unlock').fill(MASTER)
  await page.getByRole('button', { name: t.vaultUnlockButton, exact: true }).click()
  await page.evaluate(() => {
    window.__menus = []
    window.shadowMail.onStatus(p => p && p.kind === 'contextMenu' && window.__menus.push(p))
  })
  await page.locator('.msg-row', { hasText: 'Dekodolando kepek' }).waitFor({ timeout: 30_000 })
  await page.locator('.msg-row', { hasText: 'Dekodolando kepek' }).click()
  const frameEl = page.locator('iframe.mail-frame')
  await frameEl.waitFor()
  const frame = await (await frameEl.elementHandle()).contentFrame()
  await frame.locator('#txt').waitFor()
  await sleep(500)

  const menus = () => page.evaluate(() => window.__menus.slice())
  const closeMenu = async () => {
    if (await page.locator('[role="menu"]').count()) {
      await page.keyboard.press('Escape')
      await page.locator('[role="menu"]').waitFor({ state: 'detached', timeout: 3000 }).catch(() => {})
    }
  }
  const rightClick = async id => {
    await closeMenu()
    const before = (await menus()).length
    await frame.locator(`#${id}`).click({ button: 'right' })
    for (let i = 0; i < 50 && (await menus()).length === before; i++) await sleep(40)
    const all = await menus()
    return all.length > before ? all[all.length - 1] : null
  }
  const choose = (token, item) => page.evaluate(([tk, it]) => window.shadowMail.contextMenuChoose(tk, it), [token, item])
  const setText = s => app.evaluate(({ clipboard }, x) => clipboard.writeText(x), s)
  const clipText = () => app.evaluate(({ clipboard }) => clipboard.readText())
  const clipPng = () =>
    app.evaluate(async ({ clipboard }) => {
      const items = await clipboard.read()
      const it = items.find(i => i.types.includes('image/png'))
      return it ? Buffer.from(await (await it.getType('image/png')).arrayBuffer()).toString('base64') : null
    })
  // the reference: Chromium's own decoding of an image in the page, as RGBA pixels (and the clipboard's PNG the same way)
  const pixels = (mime, b64) =>
    page.evaluate(async ([m, d]) => {
      const img = new Image()
      img.src = `data:${m};base64,${d}`
      await img.decode()
      const c = document.createElement('canvas')
      c.width = img.naturalWidth
      c.height = img.naturalHeight
      const g = c.getContext('2d')
      g.drawImage(img, 0, 0)
      return { w: c.width, h: c.height, px: Array.from(g.getImageData(0, 0, c.width, c.height).data) }
    }, [mime, b64])
  const same = (a, b) => a && b && a.w === b.w && a.h === b.h && a.px.every((v, i) => Math.abs(v - b.px[i]) <= 1)

  // 1. each type: copy, a PNG of its size, its pixels = the reference
  for (const id of ['gif', 'webplossy', 'webplossless', 'bmpup', 'bmpdown', 'ico']) {
    await setText('elotte')
    const m = await rightClick(id)
    const offered = m && m.items.includes('copyImage')
    const r = offered ? await choose(m.token, 'copyImage') : null
    const got = await clipPng()
    const ref = await pixels(IMAGES[id][0], IMAGES[id][1].toString('base64'))
    const mine = got ? await pixels('image/png', got) : null
    check(`${id}: copied as a PNG, the pixels of Chromium's own decoding`, offered && r && r.ok && same(mine, ref), `${JSON.stringify(m && m.items)} ${JSON.stringify(r)} ${mine ? `${mine.w}x${mine.h}` : 'none'} vs ${ref.w}x${ref.h}`)
  }
  for (const [id, mime, bytes] of [['datagif', 'image/gif', GIF], ['databmp', 'image/bmp', BMP_UP]]) {
    await setText('elotte')
    const m = await rightClick(id)
    const r = await choose(m.token, 'copyImage')
    const got = await clipPng()
    check(`${id} (data:): copied, the reference pixels`, r.ok && same(got && (await pixels('image/png', got)), await pixels(mime, bytes.toString('base64'))), JSON.stringify(r))
  }

  // 2. the cap and a failure
  let m = await rightClick('gifhuge')
  check('a GIF claiming 65535 x 65535: save only, no copy', m && JSON.stringify(m.items) === '["saveImage","selectAll"]', JSON.stringify(m && m.items))
  await setText('elotte')
  await rightClick('bmpbroken')
  await page.locator('.reader-context-menu [role="menuitem"]', { hasText: t.readerContextMenu.copyImage }).click()
  const notice = page.locator('.action-notice', { hasText: t.imageMenuFailed.copy_failed })
  await notice.waitFor({ timeout: 8000 }).catch(() => {})
  check('a BMP that does not decode: the notice shows', (await notice.count()) === 1)
  check('a BMP that does not decode: the text stays on the clipboard', (await clipText()) === 'elotte' && (await clipPng()) === null, await clipText())

  // 3. the decoder window: hidden, no bridge, nothing leaves it
  const probe = await app.evaluate(async ({ BrowserWindow }, url) => {
    const w = BrowserWindow.getAllWindows().find(x => !x.isDestroyed() && x.webContents.getURL().startsWith('data:text/html'))
    if (!w) return { found: false }
    const inside = await w.webContents.executeJavaScript(`(async () => {
      const r = { bridge: typeof window.shadowMail, require: typeof window.require, process: typeof window.process }
      try { await fetch(${JSON.stringify(`${url}/f`)}); r.fetch = 'ok' } catch { r.fetch = 'blocked' }
      const img = new Image(); img.src = ${JSON.stringify(`${url}/i.png`)}
      try { await img.decode(); r.img = 'ok' } catch { r.img = 'blocked' }
      const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = ${JSON.stringify(`${url}/c.css`)}; document.head.appendChild(l)
      await new Promise(res => setTimeout(res, 500))
      return r
    })()`)
    return { found: true, visible: w.isVisible(), ...inside }
  }, `http://127.0.0.1:${web.address().port}`)
  check('the decoder window exists after a copy, hidden', probe.found && probe.visible === false, JSON.stringify(probe))
  check('the decoder window has no bridge, no Node', probe.bridge === 'undefined' && probe.require === 'undefined' && probe.process === 'undefined', JSON.stringify(probe))
  check('nothing leaves the decoder window (fetch, image, stylesheet)', probe.fetch === 'blocked' && probe.img === 'blocked' && hits === 0, `${JSON.stringify(probe)} hits=${hits}`)
  // the page above is also held back by its own CSP; this goes through the partition's request rule alone. The
  // fresh partition without any rule reaching the same server is the control that the probe itself can get out (the
  // default session has the net guard on it).
  const viaSession = await app.evaluate(async ({ session }, url) => {
    const one = async ses => { try { await (await ses.fetch(url)).text(); return 'ok' } catch { return 'blocked' } }
    return { decoder: await one(session.fromPartition('image-decode')), plain: await one(session.fromPartition('e2e-unguarded-control')) }
  }, `http://127.0.0.1:${web.address().port}/s`)
  check('the decoder partition itself lets no request out', viaSession.decoder === 'blocked' && viaSession.plain === 'ok' && hits === 1, `${JSON.stringify(viaSession)} hits=${hits}`)

  // 4. after a lock no decoder window is left
  await page.evaluate(() => window.shadowMail.vault.lock())
  await sleep(500)
  // the page learns of an API lock on its next load
  const left = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter(x => !x.isDestroyed() && x.webContents.getURL().startsWith('data:text/html')).length)
  check('after a lock: no decoder window', left === 0, String(left))

  // 5. a copy again (a new decoder window), then the main window closes: the app ends
  await page.reload()
  await page.locator('#vault-unlock').waitFor()
  await page.evaluate(() => {
    window.__menus = []
    window.shadowMail.onStatus(p => p && p.kind === 'contextMenu' && window.__menus.push(p))
  })
  await page.locator('#vault-unlock').fill(MASTER)
  await page.getByRole('button', { name: t.vaultUnlockButton, exact: true }).click()
  await page.locator('.msg-row', { hasText: 'Dekodolando kepek' }).click()
  const frame2 = await (await (await page.locator('iframe.mail-frame').elementHandle()).contentFrame())
  await frame2.locator('#txt').waitFor()
  await closeMenu()
  const before = (await menus()).length
  await frame2.locator('#gif').click({ button: 'right' })
  for (let i = 0; i < 50 && (await menus()).length === before; i++) await sleep(40)
  const m2 = (await menus()).at(-1)
  check('after the unlock a copy works again (a new window)', (await choose(m2.token, 'copyImage')).ok === true)
  const t0 = performance.now()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.isVisible()).close())
  for (let i = 0; i < 100 && ended === null; i++) await sleep(100)
  check('the main window closed: the app ended (no decoder window keeps it)', ended !== null, ended ? `${Math.round(ended - t0)} ms` : 'still running')
} catch (err) {
  check('the run finished', false, err && err.stack ? err.stack.split('\n').slice(0, 14).join(' | ') : String(err))
} finally {
  if (app && ended === null) await app.close().catch(() => {})
  await server.close()
  web.close()
}
const mainLog = fs.readFileSync(path.join(dataDir, 'electron', 'logs', 'main.log'), 'utf8')
const leak = /\.bin|@x|gifhuge|webplossy|127\.0\.0\.1:\d+\//i
check('main.log names no file, cid or URL', !leak.test(mainLog), mainLog.split('\n').filter(l => leak.test(l)).slice(0, 2).join(' | '))
check('main.log has the decoded copy lines', /image copied \(gif, decoded\)/.test(mainLog) && /image copied \(ico, decoded\)/.test(mainLog) && /image copy failed \(decode_/.test(mainLog), mainLog.split('\n').filter(l => /image cop/.test(l)).join(' | '))
check('no console error on the page', problems.length === 0, problems.slice(0, 3).join(' | '))
fs.rmSync(work, { recursive: true, force: true })
console.log(`\n${results.filter(Boolean).length} / ${results.length} OK`)
process.exit(results.every(Boolean) ? 0 : 1)
