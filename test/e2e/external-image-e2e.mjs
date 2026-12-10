#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// "Kép mentése…" on a loaded external image, in the real app (headless Electron + Playwright). Not part of `npm test`.
//
//   node test/e2e/external-image-e2e.mjs        (E2E_LANG=en: the same in English)
//
// A POP3 account with an HTML message whose images come from a local HTTP server that logs every request with its
// headers (it also sets a cookie on its answers, and the app's cookie store gets one for its host). Measured: before "Képek betöltése" no image item; after it "Kép
// mentése…" only (no copy); saving PNG / JPEG / GIF = exactly one new request, without Cookie and Referer, the file =
// the server's bytes with the real type's extension; the same URL fetched again by the main process afterwards is
// blocked (net-guard.log); a redirect (to another host and to the same one) sends nothing to the target and saves
// nothing; a 25 MB answer with and without Content-Length is cut (the server sees the connection close early); 404;
// SVG and HTML sent as image/png: nothing saved; cancel: nothing saved; a second save while one runs: one request; the
// old menu after another message was opened: nothing; the failures show on screen; the frame's sandbox is unchanged;
// main.log names no URL, host, path or file name; net-guard.log only hosts.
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
const MASTER = 'Teszt-mesterjelszo-kulso-kep'
const sleep = ms => new Promise(r => setTimeout(r, ms))

const watchdog = setTimeout(() => {
  console.log('FAIL watchdog: the run took more than 5 minutes')
  process.exit(1)
}, 300_000)
watchdog.unref()

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(zlib.crc32(body))
  return Buffer.concat([len, body, crc])
}
function png(w, h, rgb) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let i = 0; i < 3; i++) raw[y * (w * 3 + 1) + 1 + x * 3 + i] = rgb[i]
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}
const LOGO = png(40, 30, [30, 30, 200])
const GIF = Buffer.from('R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64')
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30"/></svg>')
const HTML = Buffer.from('<!doctype html><title>x</title><p>nem kep</p>')
const BIG = 25 * 1024 * 1024
let JPEG = null

// the redirect target on another host:port: it must never get a request
let targetHits = 0
const target = http.createServer((req, res) => {
  targetHits++
  res.writeHead(200, { 'content-type': 'image/png' })
  res.end(LOGO)
})
await new Promise(r => target.listen(0, '127.0.0.1', r))

const log = [] // { path, cookie, referer }
const big = {} // path -> { sent, closedEarly }
const web = http.createServer((req, res) => {
  const p = req.url.split('?')[0]
  log.push({ path: p, cookie: req.headers.cookie || null, referer: req.headers.referer || null })
  const image = (type, body) => {
    res.writeHead(200, { 'content-type': type, 'set-cookie': 'sid=nyomkoveto; Path=/' })
    res.end(body)
  }
  if (p === '/kepek/logo.png') return image('image/png', LOGO)
  if (p === '/kepek/foto.jpg') return image('image/jpeg', JPEG)
  if (p === '/kepek/mozgo.gif') return image('image/gif', GIF)
  if (p === '/kepek/alcazott.png') return image('image/png', SVG)
  if (p === '/kepek/oldal.png') return image('image/png', HTML)
  if (p === '/kepek/lassu.png') return setTimeout(() => image('image/png', LOGO), 1500)
  if (p === '/kepek/mashova.png') {
    res.writeHead(302, { location: `http://127.0.0.1:${target.address().port}/cel.png` })
    return res.end()
  }
  if (p === '/kepek/ide.png') {
    res.writeHead(302, { location: '/kepek/logo.png' })
    return res.end()
  }
  if (p === '/kepek/hianyzik.png') {
    res.writeHead(404, { 'content-type': 'text/plain' })
    return res.end('nincs')
  }
  if (p === '/kepek/nagy.png' || p === '/kepek/nagy-chunked.png') {
    const withLength = p === '/kepek/nagy.png'
    res.writeHead(200, { 'content-type': 'image/png', ...(withLength ? { 'content-length': BIG } : {}) })
    const state = { sent: 0, closedEarly: false }
    big[`${p}#${log.length}`] = state
    // the chunked answer is paced (256 KB per 2 ms): on localhost Chromium's own buffer would otherwise take all of it
    // before the client's stop reaches the socket
    const piece = Buffer.concat([LOGO, Buffer.alloc(256 * 1024 - LOGO.length, 7)])
    const pump = () => {
      while (state.sent < BIG && !res.destroyed) {
        state.sent += piece.length
        const more = res.write(piece)
        if (!withLength) return setTimeout(pump, 2)
        if (!more) return res.once('drain', pump)
      }
      if (!res.destroyed) res.end()
    }
    res.on('close', () => (state.closedEarly = state.sent < BIG || !res.writableFinished))
    return pump()
  }
  res.writeHead(404)
  res.end()
})
await new Promise(r => web.listen(0, '127.0.0.1', r))
const HOST = `127.0.0.1:${web.address().port}`
const U = name => `http://${HOST}/kepek/${name}?u=42`
const hits = p => log.filter(l => l.path === `/kepek/${p}`).length

const server = await new FakePop3Server().listen()
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'shadowmail-external-image-e2e-'))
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
const IDS = ['logo.png', 'foto.jpg', 'mozgo.gif', 'alcazott.png', 'oldal.png', 'lassu.png', 'mashova.png', 'ide.png', 'hianyzik.png', 'nagy.png', 'nagy-chunked.png']
const idOf = name => name.replace(/[.-]/g, '_')
const html = `<div><p>Hirlevel</p>${IDS.map(n => `<p><img id="${idOf(n)}" src="${U(n)}" alt="" width="40" height="30"></p>`).join('')}<p id="txt">szoveg</p></div>`
const message = Buffer.from(`From: f@example.invalid\r\nSubject: Kulso kepes level\r\nDate: ${new Date(2025, 3, 6, 12).toUTCString()}\r\nMIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${html}\r\n`)

const results = []
const check = (name, ok, detail = '') => {
  results.push(Boolean(ok))
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`)
}
const problems = []
let app
try {
  app = await _electron.launch({ executablePath: electronBin, args: [repo, '--ozone-platform=headless', '--disable-gpu'], cwd: repo, env: { ...process.env, SHADOWMAIL_DATA: dataDir } })
  const page = await app.firstWindow()
  page.on('console', m => m.type() === 'error' && !/ERR_CONNECTION_REFUSED|connect ECONNREFUSED|ERR_BLOCKED_BY_CLIENT|Failed to load resource|^Blocked script execution in 'mail-view:/.test(m.text()) && problems.push(m.text()))
  page.on('pageerror', e => problems.push(e.message))
  await page.setViewportSize({ width: 1400, height: 1000 })
  JPEG = Buffer.from(
    await app.evaluate(({ nativeImage }) => nativeImage.createFromBitmap(Buffer.alloc(48 * 32 * 4, 0x80), { width: 48, height: 32 }).toJPEG(90).toString('base64')),
    'base64',
  )
  server.add(message)
  server.add(Buffer.from(`From: g@example.invalid\r\nSubject: Masik level\r\nDate: ${new Date(2025, 3, 5, 12).toUTCString()}\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSima szoveg.\r\n`))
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
  const fileOf = async n => path.join(saveTo, `${n}-${(await saved())[n - 1]}`)

  await page.locator('#vault-unlock').fill(MASTER)
  await page.getByRole('button', { name: t.vaultUnlockButton, exact: true }).click()
  await page.evaluate(() => {
    window.__menus = []
    window.shadowMail.onStatus(p => p && p.kind === 'contextMenu' && window.__menus.push(p))
  })
  await page.locator('.msg-row', { hasText: 'Kulso kepes level' }).waitFor({ timeout: 30_000 })
  await page.locator('.msg-row', { hasText: 'Kulso kepes level' }).click()
  const frameEl = page.locator('iframe.mail-frame')
  await frameEl.waitFor()
  let frame = await (await frameEl.elementHandle()).contentFrame()
  await frame.locator('#txt').waitFor()
  check('the frame keeps its sandbox (no script, no same-origin)', (await frameEl.getAttribute('sandbox')) === 'allow-popups allow-popups-to-escape-sandbox')
  check('no request to the image server before "Képek betöltése"', log.length === 0, String(log.length))

  const menus = () => page.evaluate(() => window.__menus.slice())
  const closeMenu = async () => {
    if (await page.locator('[role="menu"]').count()) {
      await page.keyboard.press('Escape')
      await page.locator('[role="menu"]').waitFor({ state: 'detached', timeout: 3000 }).catch(() => {})
    }
  }
  const rightClick = async name => {
    await closeMenu()
    const before = (await menus()).length
    await frame.locator(`#${idOf(name)}`).click({ button: 'right' })
    for (let i = 0; i < 50 && (await menus()).length === before; i++) await sleep(40)
    const all = await menus()
    return all.length > before ? all[all.length - 1] : null
  }
  const choose = (token, item) => page.evaluate(([tk, it]) => window.shadowMail.contextMenuChoose(tk, it), [token, item])
  const items = m => JSON.stringify(m && m.items)

  let m = await rightClick('logo.png')
  check('before "Képek betöltése": no image item', items(m) === '["selectAll"]', items(m))

  await page.getByRole('button', { name: t.readerLoadImages }).click()
  for (let i = 0; i < 100 && hits('logo.png') === 0; i++) await sleep(50)
  await sleep(2500) // the slow one and the big ones load too
  frame = await (await frameEl.elementHandle()).contentFrame()
  await frame.locator('#txt').waitFor()
  check('"Képek betöltése": the images loaded once', hits('logo.png') >= 1 && hits('foto.jpg') === 1, `${hits('logo.png')} ${hits('foto.jpg')}`)

  // a cookie for the image host in the app's own store, so that "no Cookie" below is a real test and not only the
  // absence of one (the server's set-cookie on an image answer may not be kept)
  const cookies = await app.evaluate(async ({ session }, url) => {
    await session.defaultSession.cookies.set({ url, name: 'sid', value: 'tarolt' })
    return (await session.defaultSession.cookies.get({ url })).map(c => `${c.name}=${c.value}`)
  }, `http://${HOST}/`)
  check('control: the store holds a cookie for the image host', cookies.includes('sid=tarolt'), JSON.stringify(cookies))

  // 1. PNG from the menu on screen: one new request, no Cookie, no Referer; the file = the server's bytes
  m = await rightClick('logo.png')
  check('after "Képek betöltése": save and copy', items(m) === '["saveImage","copyImage","selectAll"]', items(m))
  check('the notice to the page carries no URL', m && !/127\.0\.0\.1|kepek|http/.test(JSON.stringify(m)), JSON.stringify(m))
  const shown = await page.locator('.reader-context-menu [role="menuitem"]').allTextContents()
  check('on screen, in the language', shown[0] === t.readerContextMenu.saveImage, JSON.stringify(shown))
  let before = log.length
  const logoBefore = hits('logo.png')
  await page.locator('.reader-context-menu [role="menuitem"]', { hasText: t.readerContextMenu.saveImage }).click()
  for (let i = 0; i < 100 && (await saved()).length < 1; i++) await sleep(50)
  await sleep(300)
  const fresh = log.slice(before)
  check('save a PNG: exactly one new request, for that image', hits('logo.png') === logoBefore + 1 && fresh.length === 1, JSON.stringify(fresh))
  check('the request has no Cookie and no Referer', fresh.length === 1 && fresh[0].cookie === null && fresh[0].referer === null, JSON.stringify(fresh))
  let names = await saved()
  check('the dialog offers the URL\'s name', names[0] === 'logo.png', JSON.stringify(names))
  let file = await fileOf(1)
  check('the file is the server\'s bytes', fs.existsSync(file) && fs.readFileSync(file).equals(LOGO))
  // the same URL once more from the main process: blocked
  before = log.length
  const again = await app.evaluate(async ({ net }, url) => {
    try {
      await net.fetch(url)
      return 'fetched'
    } catch (err) {
      return String(err && err.message).slice(0, 80)
    }
  }, U('logo.png'))
  await sleep(300)
  check('the same URL fetched again afterwards: blocked, the server gets nothing', again !== 'fetched' && log.length === before, again)

  // 2. JPEG and GIF: the real extension, the bytes
  m = await rightClick('foto.jpg')
  await choose(m.token, 'saveImage')
  m = await rightClick('mozgo.gif')
  await choose(m.token, 'saveImage')
  names = await saved()
  check('a JPEG and a GIF: their names and bytes', names[1] === 'foto.jpg' && names[2] === 'mozgo.gif' && fs.readFileSync(await fileOf(2)).equals(JPEG) && fs.readFileSync(await fileOf(3)).equals(GIF), JSON.stringify(names))
  check('each: exactly one new request', hits('foto.jpg') === 2 && hits('mozgo.gif') === 2, `${hits('foto.jpg')} ${hits('mozgo.gif')}`)

  // 3. failures: no file, a code, and what the server saw
  const fails = async (name, want) => {
    const savedBefore = (await saved()).length
    const r = await choose((await rightClick(name)).token, 'saveImage')
    const ok = r.ok === false && r.error === want && (await saved()).length === savedBefore
    check(`${name}: nothing saved, "${want}"`, ok, JSON.stringify(r))
  }
  const logoHits = hits('logo.png')
  await fails('mashova.png', 'redirect')
  await fails('ide.png', 'redirect')
  await sleep(300)
  check('a redirect: no request to its target (another host or the same one)', targetHits === 0 && hits('logo.png') === logoHits, `${targetHits} ${hits('logo.png')}`)
  await fails('hianyzik.png', 'http_status')
  await fails('alcazott.png', 'not_image')
  await fails('oldal.png', 'not_image')
  await fails('nagy.png', 'too_large')
  await fails('nagy-chunked.png', 'too_large')
  await sleep(500)
  const cut = Object.entries(big).filter(([k]) => Number(k.split('#')[1]) > 0).slice(-2)
  check('25 MB with and without Content-Length: the connection closed early', cut.length === 2 && cut.every(([, s]) => s.closedEarly && s.sent < BIG), JSON.stringify(cut))

  // 4. a failure from the menu on screen: the notice
  await rightClick('hianyzik.png')
  await page.locator('.reader-context-menu [role="menuitem"]', { hasText: t.readerContextMenu.saveImage }).click()
  const notice = page.locator('.action-notice', { hasText: t.imageMenuFailed.http_status })
  await notice.waitFor({ timeout: 5000 }).catch(() => {})
  check('a failure shows on screen', (await notice.count()) === 1)
  await page.locator('.action-notice button').first().click().catch(() => {})

  // 5. cancel: nothing written (the request went: the price of the choice)
  await app.evaluate(() => (globalThis.__cancel = true))
  const files = fs.readdirSync(saveTo).length
  m = await rightClick('logo.png')
  const r = await choose(m.token, 'saveImage')
  check('cancel: nothing written', r.ok === true && fs.readdirSync(saveTo).length === files)
  await app.evaluate(() => (globalThis.__cancel = false))

  // 6. a second save while one runs: one request
  const slowBefore = hits('lassu.png')
  const m1 = await rightClick('lassu.png')
  const first = choose(m1.token, 'saveImage')
  await sleep(200)
  const m2 = await rightClick('lassu.png')
  const second = await choose(m2.token, 'saveImage')
  const firstDone = await first
  check('a second save while one runs: busy, one request', second.error === 'busy' && firstDone.ok === true && hits('lassu.png') === slowBefore + 1, `${JSON.stringify(second)} ${hits('lassu.png') - slowBefore}`)

  // 7. copy: one download each, the image on the clipboard (PNG / JPEG here, GIF by the decoder window); a redirect:
  // the target gets nothing, the clipboard keeps its text
  const setText = s => app.evaluate(({ clipboard }, x) => clipboard.writeText(x), s)
  const clipSize = () =>
    app.evaluate(async ({ clipboard, nativeImage }) => {
      const items = await clipboard.read()
      const it = items.find(i => i.types.includes('image/png'))
      return it ? nativeImage.createFromBuffer(Buffer.from(await (await it.getType('image/png')).arrayBuffer())).getSize() : null
    })
  for (const [name, w, h] of [['logo.png', 40, 30], ['foto.jpg', 48, 32], ['mozgo.gif', 1, 1]]) {
    await setText('elotte')
    const n = hits(name)
    const from = log.length
    const r = await choose((await rightClick(name)).token, 'copyImage')
    const size = await clipSize()
    const fresh = log.slice(from)
    check(`copy ${name}: one new request, no Cookie / Referer, a ${w} x ${h} PNG on the clipboard`, r.ok && hits(name) === n + 1 && fresh.length === 1 && fresh[0].cookie === null && fresh[0].referer === null && size && size.width === w && size.height === h, `${JSON.stringify(r)} ${hits(name) - n} ${JSON.stringify(size)}`)
  }
  await setText('elotte')
  const tBefore = targetHits
  const rr = await choose((await rightClick('mashova.png')).token, 'copyImage')
  check('copy a redirect: "redirect", the target gets nothing, the clipboard keeps its text', rr.error === 'redirect' && targetHits === tBefore && (await app.evaluate(({ clipboard }) => clipboard.readText())) === 'elotte', JSON.stringify(rr))

  // 8. the old menu after another message was opened: nothing sent
  m = await rightClick('logo.png')
  await closeMenu()
  await page.getByRole('button', { name: t.backToList, exact: true }).click()
  await page.locator('.msg-row', { hasText: 'Masik level' }).click()
  await page.locator('pre.mail-text').waitFor()
  before = log.length
  const gone = await choose(m.token, 'saveImage')
  await sleep(300)
  check('the old menu after another message was opened: gone, nothing sent', gone.error === 'gone' && log.length === before, JSON.stringify(gone))
} catch (err) {
  check('the run finished', false, err && err.stack ? err.stack.split('\n').slice(0, 14).join(' | ') : String(err))
} finally {
  if (app) await app.close().catch(() => {})
  await server.close()
  web.close()
  target.close()
}
const logs = path.join(dataDir, 'electron', 'logs')
const mainLog = fs.readFileSync(path.join(logs, 'main.log'), 'utf8')
const netLog = fs.existsSync(path.join(logs, 'net-guard.log')) ? fs.readFileSync(path.join(logs, 'net-guard.log'), 'utf8') : ''
const leak = /127\.0\.0\.1|kepek|logo|foto|mozgo|lassu|hianyzik|\?u=/i
check('main.log names no URL, host, path or file name', !leak.test(mainLog), mainLog.split('\n').filter(l => leak.test(l)).slice(0, 2).join(' | '))
check('main.log has the external save lines', /image saved \(external, png, \d+ bytes\)/.test(mainLog) && /image save failed \(external, redirect\)/.test(mainLog) && /image save failed \(external, too_large\)/.test(mainLog), mainLog.split('\n').filter(l => /image/.test(l)).join(' | '))
check('net-guard.log: allow-once for the saves, hosts only', /allow-once \S+ http:\/\/127\.0\.0\.1:\d+$/m.test(netLog) && !/kepek|\?u=/.test(netLog), netLog.split('\n').filter(l => /allow-once/.test(l)).slice(0, 2).join(' | '))
check('net-guard.log: the fetch afterwards blocked', /block \S+ http:\/\/127\.0\.0\.1:\d+$/m.test(netLog))
check('no console error on the page', problems.length === 0, problems.slice(0, 3).join(' | '))
fs.rmSync(work, { recursive: true, force: true })
console.log(`\n${results.filter(Boolean).length} / ${results.length} OK`)
process.exit(results.every(Boolean) ? 0 : 1)
