#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// "Kép mentése…" and "Kép másolása" in the message's right-click menu, in the real app (headless Electron + Playwright).
// Not part of `npm test`.
//
//   node test/e2e/image-menu-e2e.mjs        (E2E_LANG=en: the same in English)
//
// A POP3 account with an HTML message of images: an embedded PNG (cid:), an embedded JPEG labelled image/png, an
// embedded GIF, a PNG that does not decode, an SVG part labelled image/png, a data: PNG and a data: JPEG, a data: PNG
// longer than Chromium passes on (~2.5 MB), an embedded image inside a link, an external image from a local HTTP
// server (with a request counter), and a second message. Measured: the menu items on each (on screen too, in the
// language): copy only on a PNG / JPEG that decodes, save on every image of the message, on the external one nothing
// before "Képek betöltése" and save only after it (its download is measured in external-image-e2e); save = the bytes of the part / the data: URL with the extension of the REAL type,
// cancel = nothing written; copy = a PNG of the image's size on the clipboard (PNG and JPEG); a failed copy keeps the
// text on the clipboard and shows a notice; the old menu after another message was opened writes nothing; no request
// to the external server from the menu; the frame's sandbox is unchanged; the logs name no file, URL, cid or host.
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
const MASTER = 'Teszt-mesterjelszo-kep-menu'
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
/** A real RGB PNG; level 0 and noise make it incompressible (the long data: URL). */
function png(w, h, rgb, { level = 6, noise = false } = {}) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) for (let i = 0; i < 3; i++) raw[y * (w * 3 + 1) + 1 + x * 3 + i] = noise ? (x * 7 + y * 13 + i * 31) & 255 : rgb[i]
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level })), chunk('IEND', Buffer.alloc(0))])
}
const b64lines = buf => buf.toString('base64').replace(/.{76}/g, '$&\r\n')
const GIF = Buffer.from('R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64')
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30" fill="red"/></svg>')
const cidPng = png(40, 30, [200, 30, 30])
const dataPng = png(36, 24, [30, 200, 30])
const longPng = png(800, 800, null, { level: 0, noise: true })
const extPng = png(40, 30, [30, 30, 200])
// a PNG whose header is fine and whose pixel data is not: the decoder gives nothing
const brokenPng = (() => {
  const p = png(40, 30, [90, 90, 90])
  const idat = p.indexOf('IDAT', 0, 'latin1')
  const b = Buffer.from(p)
  b.fill(0x55, idat + 4, idat + 4 + 20)
  return b
})()

let hits = 0
const web = http.createServer((req, res) => {
  hits++
  res.writeHead(200, { 'content-type': 'image/png' })
  res.end(extPng)
})
await new Promise(r => web.listen(0, '127.0.0.1', r))
const EXT = `http://127.0.0.1:${web.address().port}/kepek/kulso-logo.png?u=42`

const server = await new FakePop3Server().listen()
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'shadowmail-image-menu-e2e-'))
const dataDir = path.join(work, 'data')
const saveTo = path.join(work, 'saved')
fs.mkdirSync(dataDir)
fs.mkdirSync(saveTo)
seedLanguage(dataDir)
{
  const { db, vault } = await createVaultedDatabase(dataDir, MASTER)
  const store = new AccountStore(db, vault, { storeDir: path.join(dataDir, 'store') })
  store.save({ ...newAccountDefaults('pop3'), name: 'Fiok', email: 'p@example.invalid', in_host: '127.0.0.1', in_port: server.port, in_security: 'none', in_user: server.user, in_password: server.pass, smtp_host: '127.0.0.1', smtp_port: 1, smtp_security: 'none' })
  db.close()
}

/** The image message; the JPEG comes from the app's own encoder (no JPEG encoder in Node). */
function imageMessage(jpeg) {
  const img = (id, src) => `<p><img id="${id}" src="${src}" alt="" width="40" height="30"></p>`
  const html = `<div><p>Kepek:</p>${img('cidpng', 'cid:kep1@x')}${img('cidjpg', 'cid:fenykep@x')}${img('cidgif', 'cid:anim@x')}${img('fake', 'cid:fake@x')}${img('broken', 'cid:torott@x')}${img('datapng', `data:image/png;base64,${dataPng.toString('base64')}`)}${img('datajpg', `data:image/jpeg;base64,${jpeg.toString('base64')}`)}${img('long', `data:image/png;base64,${longPng.toString('base64')}`)}<p><a href="https://example.com/x"><img id="linked" src="cid:kep1@x" alt="" width="40" height="30"></a></p>${img('ext', EXT)}<p id="txt">szoveg</p></div>`
  const b = 'BOUNDARY42'
  const part = (type, cid, name, bytes) =>
    `--${b}\r\nContent-Type: ${type}; name="${name}"\r\nContent-ID: <${cid}>\r\nContent-Disposition: inline; filename="${name}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64lines(bytes)}\r\n`
  return Buffer.from(
    `From: f@example.invalid\r\nSubject: Kepes level\r\nDate: ${new Date(2025, 3, 6, 12).toUTCString()}\r\nMIME-Version: 1.0\r\nContent-Type: multipart/related; boundary="${b}"\r\n\r\n` +
      `--${b}\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${html}\r\n` +
      part('image/png', 'kep1@x', 'piros.png', cidPng) +
      part('image/png', 'fenykep@x', 'fenykep.png', jpeg) +
      part('image/gif', 'anim@x', 'mozgo.gif', GIF) +
      part('image/png', 'fake@x', 'alcazott.png', SVG) +
      part('image/png', 'torott@x', 'torott.png', brokenPng) +
      `--${b}--\r\n`,
  )
}

const results = []
const check = (name, ok, detail = '') => {
  results.push(Boolean(ok))
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`)
}
const problems = []
let app
let jpeg = null
try {
  app = await _electron.launch({ executablePath: electronBin, args: [repo, '--ozone-platform=headless', '--disable-gpu'], cwd: repo, env: { ...process.env, SHADOWMAIL_DATA: dataDir } })
  const page = await app.firstWindow()
  page.on('console', m => m.type() === 'error' && !/ERR_CONNECTION_REFUSED|connect ECONNREFUSED|^Blocked script execution in 'mail-view:/.test(m.text()) && problems.push(m.text()))
  page.on('pageerror', e => problems.push(e.message))
  await page.setViewportSize({ width: 1400, height: 1000 })
  // a real JPEG of 48 x 32 from the app's own encoder, before the POP3 fetch starts (after the unlock)
  jpeg = Buffer.from(
    await app.evaluate(({ nativeImage }) => {
      const bmp = Buffer.alloc(48 * 32 * 4, 0x80)
      return nativeImage.createFromBitmap(bmp, { width: 48, height: 32 }).toJPEG(90).toString('base64')
    }),
    'base64',
  )
  server.add(imageMessage(jpeg))
  server.add(Buffer.from(`From: g@example.invalid\r\nSubject: Masik level\r\nDate: ${new Date(2025, 3, 5, 12).toUTCString()}\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSima szoveg.\r\n`))
  // the save dialog answered here (a file under saveTo, or a cancel)
  await app.evaluate(({ dialog }, dir) => {
    globalThis.__saved = []
    globalThis.__cancel = false
    dialog.showSaveDialog = async (...args) => {
      const opts = args[args.length - 1]
      globalThis.__saved.push(opts.defaultPath)
      if (globalThis.__cancel) return { canceled: true }
      return { canceled: false, filePath: `${dir}/${globalThis.__saved.length}-${opts.defaultPath}` }
    }
  }, saveTo)
  const saved = () => app.evaluate(() => globalThis.__saved.slice())
  const clipboardPng = () =>
    app.evaluate(async ({ clipboard, nativeImage }) => {
      const items = await clipboard.read()
      const it = items.find(i => i.types.includes('image/png'))
      if (!it) return null
      const b = Buffer.from(await (await it.getType('image/png')).arrayBuffer())
      return nativeImage.createFromBuffer(b).getSize()
    })
  const clearClipboard = () => app.evaluate(({ clipboard }) => clipboard.writeText('elotte'))
  const clipboardText = () => app.evaluate(({ clipboard }) => clipboard.readText())

  await page.locator('#vault-unlock').fill(MASTER)
  await page.getByRole('button', { name: t.vaultUnlockButton, exact: true }).click()
  await page.evaluate(() => {
    window.__menus = []
    window.shadowMail.onStatus(p => p && p.kind === 'contextMenu' && window.__menus.push(p))
  })
  await page.locator('.msg-row', { hasText: 'Kepes level' }).waitFor({ timeout: 30_000 })
  await page.locator('.msg-row', { hasText: 'Kepes level' }).click()
  const frameEl = page.locator('iframe.mail-frame')
  await frameEl.waitFor()
  let frame = await (await frameEl.elementHandle()).contentFrame()
  await frame.locator('#txt').waitFor()
  await sleep(500)
  check('the frame keeps its sandbox (no script, no same-origin)', (await frameEl.getAttribute('sandbox')) === 'allow-popups allow-popups-to-escape-sandbox')
  check('no request to the external server before "Képek betöltése"', hits === 0, String(hits))

  const menus = () => page.evaluate(() => window.__menus.slice())
  const closeMenu = async () => {
    if (await page.locator('[role="menu"]').count()) {
      await page.keyboard.press('Escape')
      await page.locator('[role="menu"]').waitFor({ state: 'detached', timeout: 3000 }).catch(() => {})
    }
  }
  const rightClick = async sel => {
    await closeMenu()
    const before = (await menus()).length
    await frame.locator(sel).click({ button: 'right' })
    for (let i = 0; i < 50 && (await menus()).length === before; i++) await sleep(40)
    const all = await menus()
    return all.length > before ? all[all.length - 1] : null
  }
  const choose = (token, item) => page.evaluate(([tk, it]) => window.shadowMail.contextMenuChoose(tk, it), [token, item])
  const items = m => JSON.stringify(m && m.items)
  const waitSaved = async n => {
    for (let i = 0; i < 50 && (await saved()).length < n; i++) await sleep(40)
    await sleep(150)
  }

  // 1. the items on each image
  let m = await rightClick('#cidpng')
  check('an embedded PNG: save and copy before select all', items(m) === '["saveImage","copyImage","selectAll"]', items(m))
  check('the notice to the page carries no image URL', m && !/cid|kep1|data:|http/.test(JSON.stringify(m)), JSON.stringify(m))
  const shown = await page.locator('.reader-context-menu [role="menuitem"]').allTextContents()
  check('on screen, in the language: the image items first', JSON.stringify(shown.slice(0, 2)) === JSON.stringify([t.readerContextMenu.saveImage, t.readerContextMenu.copyImage]), JSON.stringify(shown))
  m = await rightClick('#linked')
  check('an image in a link: the link items, then the image items', items(m) === '["copyLink","openLink","saveImage","copyImage"]', items(m))
  m = await rightClick('#fake')
  check('an SVG part labelled image/png: no image item', items(m) === '["selectAll"]', items(m))
  m = await rightClick('#long')
  check('a data: URL longer than Chromium passes on: no image item', items(m) === '["selectAll"]', items(m))
  m = await rightClick('#ext')
  check('an external image before "Képek betöltése": no image item', items(m) === '["selectAll"]', items(m))
  m = await rightClick('#cidgif')
  check('an embedded GIF: save only (no copy from its bytes here)', items(m) === '["saveImage","selectAll"]', items(m))
  m = await rightClick('#broken')
  check('a PNG that does not decode: save only', items(m) === '["saveImage","selectAll"]', items(m))
  m = await rightClick('#txt')
  check('the text: the old menu', items(m) === '["selectAll"]', items(m))

  // 2. save: from the menu on screen, the embedded PNG byte for byte with its own name
  await rightClick('#cidpng')
  await page.locator('.reader-context-menu [role="menuitem"]', { hasText: t.readerContextMenu.saveImage }).click()
  await waitSaved(1)
  let names = await saved()
  let file = path.join(saveTo, `1-${names[0]}`)
  check('save (menu on screen): the main process\'s dialog offers the part\'s name', names[0] === 'piros.png', JSON.stringify(names))
  check('save: the file is the part, byte for byte', fs.existsSync(file) && fs.readFileSync(file).equals(cidPng))
  // the JPEG labelled image/png: the real type's extension
  m = await rightClick('#cidjpg')
  await choose(m.token, 'saveImage')
  await waitSaved(2)
  names = await saved()
  file = path.join(saveTo, `2-${names[1]}`)
  check('a JPEG labelled image/png: offered as .jpg', names[1] === 'fenykep.jpg', JSON.stringify(names))
  check('the JPEG: the part, byte for byte', fs.existsSync(file) && fs.readFileSync(file).equals(jpeg))
  // data: PNG and JPEG
  m = await rightClick('#datapng')
  check('a data: PNG: save and copy', items(m) === '["saveImage","copyImage","selectAll"]', items(m))
  await choose(m.token, 'saveImage')
  await waitSaved(3)
  names = await saved()
  file = path.join(saveTo, `3-${names[2]}`)
  check('a data: PNG: the fallback name, the decoded bytes', names[2] === `${t.imageFileFallback}.png` && fs.existsSync(file) && fs.readFileSync(file).equals(dataPng), names[2])
  m = await rightClick('#datajpg')
  await choose(m.token, 'saveImage')
  await waitSaved(4)
  names = await saved()
  file = path.join(saveTo, `4-${names[3]}`)
  check('a data: JPEG: .jpg, the decoded bytes', names[3] === `${t.imageFileFallback}.jpg` && fs.existsSync(file) && fs.readFileSync(file).equals(jpeg), names[3])
  // cancel: nothing written
  await app.evaluate(() => (globalThis.__cancel = true))
  const filesBefore = fs.readdirSync(saveTo).length
  m = await rightClick('#cidpng')
  await choose(m.token, 'saveImage')
  await waitSaved(5)
  check('cancel: the dialog was asked, nothing written', (await saved()).length === 5 && fs.readdirSync(saveTo).length === filesBefore)
  await app.evaluate(() => (globalThis.__cancel = false))

  // 3. copy: a PNG of the image's size on the clipboard, PNG and JPEG
  await clearClipboard()
  m = await rightClick('#cidpng')
  check('copy: answered when done', JSON.stringify(await choose(m.token, 'copyImage')) === '{"ok":true}')
  let size = await clipboardPng()
  check('copy an embedded PNG: a 40 x 30 PNG on the clipboard', size && size.width === 40 && size.height === 30, JSON.stringify(size))
  await clearClipboard()
  m = await rightClick('#datajpg')
  await choose(m.token, 'copyImage')
  size = await clipboardPng()
  check('copy a data: JPEG: a 48 x 32 PNG on the clipboard', size && size.width === 48 && size.height === 32, JSON.stringify(size))
  // a copy that fails (the decoder gives nothing by the time the item is chosen), from the menu on screen: the text
  // stays on the clipboard, and the notice says so
  await clearClipboard()
  await rightClick('#cidpng')
  await app.evaluate(({ nativeImage }) => {
    globalThis.__decode = nativeImage.createFromBuffer
    nativeImage.createFromBuffer = () => ({ isEmpty: () => true })
  })
  await page.locator('.reader-context-menu [role="menuitem"]', { hasText: t.readerContextMenu.copyImage }).click()
  const notice = page.locator('.action-notice', { hasText: t.imageMenuFailed.copy_failed })
  await notice.waitFor({ timeout: 5000 }).catch(() => {})
  await app.evaluate(({ nativeImage }) => (nativeImage.createFromBuffer = globalThis.__decode))
  check('a failed copy: the notice shows', (await notice.count()) === 1)
  check('a failed copy: the text stays on the clipboard', (await clipboardText()) === 'elotte' && (await clipboardPng()) === null, await clipboardText())
  await page.locator('.action-notice button').first().click().catch(() => {})

  // 4. the old menu after another message was opened: nothing written, the clipboard as it was
  m = await rightClick('#cidpng')
  await closeMenu()
  // the reader shows in the list's place here: back to the list first
  const back = page.getByRole('button', { name: t.backToList, exact: true })
  await back.click()
  await page.locator('.msg-row', { hasText: 'Masik level' }).click()
  await page.locator('pre.mail-text').waitFor()
  const savedBefore = (await saved()).length
  await clearClipboard()
  const gone = await choose(m.token, 'copyImage')
  check('the old menu after another message was opened: gone, the clipboard as it was', gone.ok === false && gone.error === 'gone' && (await clipboardText()) === 'elotte', JSON.stringify(gone))
  check('the old menu after another message was opened: no save asked', (await saved()).length === savedBefore)

  // 5. the external image after "Képek betöltése": save only (its download: external-image-e2e), no copy; the right
  // click and an item not offered send nothing to its server
  await back.click()
  await page.locator('.msg-row', { hasText: 'Kepes level' }).click()
  await frameEl.waitFor()
  await page.getByRole('button', { name: t.readerLoadImages }).click()
  await sleep(1500)
  frame = await (await frameEl.elementHandle()).contentFrame()
  await frame.locator('#txt').waitFor()
  const loadedHits = hits
  check('"Képek betöltése": the external image loaded', loadedHits >= 1, String(loadedHits))
  m = await rightClick('#ext')
  check('a loaded external image: save only', items(m) === '["saveImage","selectAll"]', items(m))
  check('a loaded external image: copy is not offered', (await choose(m.token, 'copyImage')).error === 'not_offered')
  await sleep(500)
  check('the menu on the external image: no request to its server', hits === loadedHits, `${loadedHits} -> ${hits}`)
} catch (err) {
  check('the run finished', false, err && err.stack ? err.stack.split('\n').slice(0, 14).join(' | ') : String(err))
} finally {
  if (app) await app.close().catch(() => {})
  await server.close()
  web.close()
}
const logs = path.join(dataDir, 'electron', 'logs')
const mainLog = fs.readFileSync(path.join(logs, 'main.log'), 'utf8')
const netLog = fs.existsSync(path.join(logs, 'net-guard.log')) ? fs.readFileSync(path.join(logs, 'net-guard.log'), 'utf8') : ''
const leak = /piros|fenykep|mozgo|alcazott|torott|kep1@|fenykep@|anim@|kulso-logo|kepek\/|127\.0\.0\.1:\d+\/|example\.com/i
check('the logs name no file, URL, cid or host', !leak.test(mainLog) && !leak.test(netLog), [...mainLog.split('\n'), ...netLog.split('\n')].filter(l => leak.test(l)).slice(0, 2).join(' | '))
check('the main log has the image lines', /image saved \(png, \d+ bytes\)/.test(mainLog) && /image copied \(png\)/.test(mainLog) && /image copied \(jpeg\)/.test(mainLog) && /image copy failed \(not_decodable\)/.test(mainLog), mainLog.split('\n').filter(l => /image/.test(l)).join(' | '))
check('no console error on the page', problems.length === 0, problems.slice(0, 3).join(' | '))
fs.rmSync(work, { recursive: true, force: true })
console.log(`\n${results.filter(Boolean).length} / ${results.length} OK`)
process.exit(results.every(Boolean) ? 0 : 1)
