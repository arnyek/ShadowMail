#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Find in the open message, in the real app (headless Electron + Playwright). Not part of `npm test`.
//
//   E2E_LANG=hu|en [E2E_THEME=<id>] node test/e2e/find-e2e.mjs [--shots <dir>]
//
// A POP3 account (fake POP3 server): an HTML message (80 paragraphs, a word across a bold part and across two
// paragraphs, markup-looking text), a plain one (a match inside a link, one far down), another plain one, and a 4 MB
// table message. Measured: the More menu's item and Ctrl+F (on the page and, through the main process, in the message's
// frame) open the bar with the field focused; "N / M" for HTML and plain; Enter / Shift+Enter step and wrap; the frame's
// URL names the current match and the frame scrolls to it; a word across inline formatting is one match, across two
// paragraphs none; a query that looks like markup stays text (no new element); Esc closes: nothing highlighted, an
// HTML frame stays at the match, the focus goes back; another message and the source view close the bar; the frame's sandbox and CSP are the same as without a
// search and it has no script; the narrowest reader (360 px) has no overflow with the bar open, and with no match it shows
// "0 / 0" (the words in the title); the 4 MB table's marking time (performance measure 'smf-mark') and the longest
// main-thread task; white space as seen (a no-break space, two spaces, a line break), a query of spaces only is no
// search, the message's own smf- id and class never take the frame's #smf-<n>.
// Playwright: PW=<path of the playwright package> (default: the repo's playwright-core devDependency).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { FakePop3Server } from '../helpers/fake-pop3.js'
import { createVaultedDatabase } from '../../core/vault/vaulted-db.js'
import { AccountStore } from '../../core/accounts/model.js'
import { newAccountDefaults } from '../../core/accounts/defaults.js'
import { t, seedLanguage } from './lang.mjs'
import { useTheme, e2eTheme } from './theme-env.mjs'

const require = createRequire(import.meta.url)
const { _electron } = require(process.env.PW || 'playwright-core')
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const electronBin = path.join(repo, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
const MASTER = 'Teszt-mesterjelszo-kereses'
const sleep = ms => new Promise(r => setTimeout(r, ms))
const shotsAt = process.argv.indexOf('--shots')
const shots = shotsAt > 0 ? path.resolve(process.argv[shotsAt + 1]) : null
if (shots) fs.mkdirSync(shots, { recursive: true })

const server = await new FakePop3Server().listen()
const head = (subject, day, type) =>
  `From: f@example.invalid\r\nSubject: ${subject}\r\nDate: ${new Date(2025, 3, day, 12).toUTCString()}\r\nMIME-Version: 1.0\r\nContent-Type: ${type}; charset=utf-8\r\n\r\n`
// HTML: Kazán three times (accents and case differ), "Ko<b>vács</b>" one word, "Ko</p><p>vács" two paragraphs,
// "a<b>c" as text, a unique word in paragraph 60 (far down: the frame must scroll)
const paras = Array.from({ length: 80 }, (_, i) => `<p>sor ${i}${i === 60 ? ' celszo60' : ''}</p>`).join('')
const html =
  '<p>Kazán első</p><p>a kazan második</p><p>Ko<b>vács</b> Ede</p><p>Ko</p><p>vács</p><p>KAZÁN harmadik</p>' +
  '<p>jel: a&lt;b&gt;c</p>' + paras
server.add(Buffer.from(head('Keres HTML', 5, 'text/html') + html + '\r\n'))
// plain: Kazán in a link, three in text, one 400 lines down
const lines = Array.from({ length: 400 }, (_, i) => `sima sor ${i}`)
lines.splice(5, 0, 'Kazán a szövegben, kazan kisbetűvel', 'link: https://kazan.example/ut', 'KAZÁN nagybetűvel')
lines.push('lent: messzeszo')
server.add(Buffer.from(head('Keres sima', 4, 'text/plain') + lines.join('\r\n') + '\r\n'))
server.add(Buffer.from(head('Masik level', 3, 'text/plain') + 'semmi kazan nincs itt? de van: kazan\r\n'))
// 4 MB: 4000 table cells of ~1000 characters, a word in each (1000+ matches) and one rare word in the last
const cell = i => `<tr><td>${`szo ${i} kazan `.padEnd(990, 'x')}${i === 3999 ? ' ritkaszo' : ''}</td></tr>`
// white space as seen (a no-break space, two spaces, a line break in a paragraph), the message's own smf- id and smf
// class, a table with white space between its rows, a unique word in paragraph 70
const wsParas = Array.from({ length: 80 }, (_, i) => `<p>sor ${i}${i === 70 ? ' celszo70' : ''}</p>`).join('')
const wsHtml =
  '<p id="smf-0">a level sajat bekezdese</p><p class="smf">sajat jelolt</p><p>Kazán&nbsp;Ház Kft.</p>' +
  '<p>Kedves Péter,\r\nköszönöm a levelet.</p><p>Kazán  Ház dupla</p>' +
  '<table>\r\n  <tbody>\r\n    <tr>\r\n      <td>Egy</td>\r\n      <td>Ketto</td>\r\n    </tr>\r\n  </tbody>\r\n</table>\r\n' + wsParas
server.add(Buffer.from(head('Szokoz HTML', 1, 'text/html') + wsHtml + '\r\n'))
server.add(Buffer.from(head('Tabla4M', 2, 'text/html') + `<table>${Array.from({ length: 4000 }, (_, i) => cell(i)).join('')}</table>\r\n`))

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'shadowmail-find-e2e-'))
const dataDir = path.join(work, 'data')
fs.mkdirSync(dataDir)
seedLanguage(dataDir)
let pop
{
  const { db, vault } = await createVaultedDatabase(dataDir, MASTER)
  const store = new AccountStore(db, vault, { storeDir: path.join(dataDir, 'store') })
  const base = { smtp_host: '127.0.0.1', smtp_port: 1, smtp_security: 'none', in_security: 'none', in_host: '127.0.0.1' }
  pop = store.save({ ...newAccountDefaults('pop3'), ...base, name: 'Első fiók', email: 'p@example.invalid', in_port: server.port, in_user: server.user, in_password: server.pass }).account.id
  db.close()
}

const results = []
const check = (name, ok, detail = '') => {
  results.push(Boolean(ok))
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`)
}
const problems = []
const quits = () => server.log.filter(l => l === 'QUIT').length
const folderSel = p => `.folder-tree section[data-account="${pop}"] .folder[data-path="${p}"]`
const until = async (fn, what, ms = 8000) => {
  const t0 = performance.now()
  while (!(await fn())) {
    if (performance.now() - t0 > ms) throw new Error(`timed out: ${what}`)
    await sleep(50)
  }
}
const soon = async (fn, ms = 5000) => {
  try {
    await until(fn, '', ms)
    return true
  } catch {
    return false
  }
}

let app
try {
  app = await _electron.launch({ executablePath: electronBin, args: [repo, '--ozone-platform=headless', '--disable-gpu'], cwd: repo, env: { ...process.env, SHADOWMAIL_DATA: dataDir } })
  const page = await app.firstWindow()
  await useTheme(app, page)
  page.on('console', m => m.type() === 'error' && !/ERR_CONNECTION_REFUSED|connect ECONNREFUSED/.test(m.text()) && problems.push(m.text()))
  page.on('console', m => m.type() === 'warning' && problems.push(`warning: ${m.text()}`))
  page.on('pageerror', e => problems.push(e.message))
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.locator('#vault-unlock').fill(MASTER)
  await page.getByRole('button', { name: t.vaultUnlockButton, exact: true }).click()
  await page.locator(folderSel('INBOX')).waitFor({ timeout: 20_000 })
  await until(() => quits() > 0, 'the first POP3 fetch', 20_000)
  if (e2eTheme) console.log(`THEME ${await page.evaluate(() => document.documentElement.dataset.theme)}`)
  // the reader on the right: the list stays
  await page.getByRole('button', { name: t.viewSettings, exact: true }).click()
  await page.getByRole('button', { name: t.settingsNav.appearance, exact: true }).click()
  await page.getByRole('button', { name: t.readerPaneLabel, exact: true }).click()
  await page.getByRole('menuitemradio', { name: t.readerPaneOptions.right, exact: true }).click()
  await page.getByRole('button', { name: t.backToMail, exact: true }).click()
  await page.locator(folderSel('INBOX')).click()
  await page.locator('.msg-row', { hasText: 'Keres HTML' }).waitFor({ timeout: 20_000 })

  const bar = page.locator('section.reader .reader-find')
  const field = bar.getByRole('searchbox', { name: t.find.label, exact: true })
  const count = () => bar.locator('.reader-find-count').innerText().catch(() => null)
  const countIs = async text => soon(async () => (await count()) === text)
  const frameSrc = () => page.locator('iframe.mail-frame').getAttribute('src').catch(() => '')
  const mailFrame = () => page.frames().find(f => f.url().startsWith('mail-view://'))
  const frameNow = async () => {
    await until(() => Boolean(mailFrame()), 'the message frame')
    const f = mailFrame()
    await f.waitForLoadState('load').catch(() => {})
    return f
  }
  const frameInfo = async () => {
    const f = await frameNow()
    return f.evaluate(() => ({
      marks: document.querySelectorAll('mark.smf').length,
      off: document.querySelectorAll('mark.smf-off').length,
      // the drawn look of every mark left after the bar closed: no background, the text's own color
      offLook: [...document.querySelectorAll('mark.smf-off')].map(m => {
        const st = getComputedStyle(m)
        return `${st.backgroundColor}|${st.outlineStyle}|${st.color === getComputedStyle(m.parentElement).color}`
      }),
      ids: document.querySelectorAll('mark.smf[id]').length,
      b: document.querySelectorAll('b').length,
      scripts: document.querySelectorAll('script').length,
      csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') || null,
      scrollY: Math.round(window.scrollY),
      hash: location.hash,
      // the message's own find names (an smf- id or the class on anything but our marks)
      own: [...document.querySelectorAll('[id^="smf-"], .smf, .smf-off')].filter(e => e.tagName !== 'MARK' || !/^smf(-off)?$/.test(e.className)).length,
      target: document.querySelector(':target')?.tagName || null,
      // where the current match is drawn: in the frame's visible part
      targetIn: (() => {
        const el = document.querySelector(':target')
        if (!el) return null
        const r = el.getBoundingClientRect()
        return r.top >= 0 && r.bottom <= window.innerHeight
      })(),
      // the marks put outside their cell (white space between table rows is never marked)
      outOfCell: [...document.querySelectorAll('mark')].filter(m => ['BODY', 'TABLE', 'TBODY', 'TR'].includes(m.parentElement.tagName)).length,
    }))
  }
  const typeQuery = async q => {
    await field.fill(q)
    await sleep(400) // the 250 ms pause and the frame's new document
  }
  const openMessage = async subject => {
    await page.locator('.msg-row', { hasText: subject }).click()
    await until(async () => (await page.locator('section.reader[data-message-id]').getAttribute('aria-label').catch(() => null)) === subject, `${subject} open`)
  }

  // 1. HTML: the More menu opens the bar, the field focused; the frame before any search
  await openMessage('Keres HTML')
  await page.locator('iframe.mail-frame').waitFor()
  const before = { sandbox: await page.locator('iframe.mail-frame').getAttribute('sandbox'), ...(await frameInfo()) }
  // the entry is in More (a 360 px reader has no room for one more toolbar icon: measured 21 px over)
  const more = page.locator('section.reader .reader-tools').getByRole('button', { name: t.readerMore, exact: true })
  const openFromMenu = async () => {
    await more.click()
    await page.getByRole('menuitem', { name: t.find.open, exact: true }).click()
    await sleep(150)
  }
  await more.click()
  const items = await page.locator('[role="menu"] [role="menuitem"]').allInnerTexts()
  check('More: find in the message is its first item', items[0] === t.find.open, JSON.stringify(items))
  await page.keyboard.press('Escape')
  await openFromMenu()
  check('the menu item opens the bar, the field focused', (await bar.count()) === 1 && (await field.evaluate(el => el === document.activeElement)))

  // 2. N / M, Enter / Shift+Enter, wrap, the frame's #smf-N
  await typeQuery('kazan')
  check('HTML: "kazan" finds Kazán, kazan, KAZÁN: 1 / 3', await countIs(t.find.count(1, 3, false)), await count())
  let info = await frameInfo()
  check('HTML: three marks in the frame, the frame on #smf-0', info.marks === 3 && info.ids === 3 && (await frameSrc()).endsWith('#smf-0') && info.hash === '#smf-0', JSON.stringify(info))
  await field.press('Enter')
  check('Enter: 2 / 3, #smf-1', (await countIs(t.find.count(2, 3, false))) && (await frameSrc()).endsWith('#smf-1'), `${await count()} ${await frameSrc()}`)
  await field.press('Enter')
  await field.press('Enter')
  check('Enter at the last: back to 1 / 3', (await countIs(t.find.count(1, 3, false))) && (await frameSrc()).endsWith('#smf-0'), await count())
  await field.press('Shift+Enter')
  check('Shift+Enter at the first: 3 / 3', (await countIs(t.find.count(3, 3, false))) && (await frameSrc()).endsWith('#smf-2'), await count())
  await bar.getByRole('button', { name: t.find.prev, exact: true }).click()
  check('the Previous button: 2 / 3', await countIs(t.find.count(2, 3, false)), await count())
  await bar.getByRole('button', { name: t.find.next, exact: true }).click()
  check('the Next button: 3 / 3', await countIs(t.find.count(3, 3, false)), await count())
  check('the frame\'s sandbox is the same while searching', (await page.locator('iframe.mail-frame').getAttribute('sandbox')) === before.sandbox, before.sandbox)
  info = await frameInfo()
  check('the frame\'s CSP is the same and it has no script', info.csp === before.csp && info.scripts === 0, info.csp)

  // 3. inline formatting is one match, two paragraphs none; markup-looking text stays text
  await typeQuery('kovacs')
  check('"kovacs": Ko<b>vács</b> is one match, Ko</p><p>vács none: 1 / 1', await countIs(t.find.count(1, 1, false)), await count())
  info = await frameInfo()
  check('the match across the bold part: two marked pieces, one id', info.marks === 2 && info.ids === 1, JSON.stringify(info))
  await typeQuery('a<b>c')
  check('"a<b>c" as text: 1 / 1', await countIs(t.find.count(1, 1, false)), await count())
  info = await frameInfo()
  check('the query made no element (the same <b> count)', info.b === before.b && info.marks === 1, `${before.b} -> ${info.b}`)
  await typeQuery('nincsilyen')
  check('no match: the bar says so, Enter does nothing', (await countIs(t.find.none)) && (await bar.getByRole('button', { name: t.find.next, exact: true }).isDisabled()), await count())

  // 4. the frame scrolls to a match far down
  await typeQuery('celszo60')
  await countIs(t.find.count(1, 1, false))
  await sleep(300)
  info = await frameInfo()
  check('a match in paragraph 60: the frame scrolled to it', info.scrollY > 200 && info.hash === '#smf-0', JSON.stringify(info))
  if (shots) await page.screenshot({ path: path.join(shots, `find-html-${t.find.open === 'Find in message (Ctrl+F)' ? 'en' : 'hu'}.png`) })

  // 5. Esc: closed, nothing highlighted, the frame at the same match (the marks kept without a style, the URL keeps
  // its #smf-N); the focus back on More (where the menu was)
  await field.press('Escape')
  await sleep(600)
  info = await frameInfo()
  check('Esc: the bar closed, no highlighted mark', (await bar.count()) === 0 && info.marks === 0 && info.off === 1 && info.offLook.every(x => x === 'rgba(0, 0, 0, 0)|none|true'), JSON.stringify(info))
  check('Esc: the frame stays at the match (#smf-0, scrolled)', (await frameSrc()).endsWith('#smf-0') && info.hash === '#smf-0' && info.scrollY > 200, `${await frameSrc()} ${JSON.stringify(info)}`)
  check('Esc: the focus back on More (where the menu was)', await more.evaluate(el => el === document.activeElement))
  check('Esc in the bar did not leave the message', (await page.locator('section.reader[data-message-id]').getAttribute('aria-label')) === 'Keres HTML')
  // a closed search with no match leaves nothing (no # in the URL)
  await openFromMenu()
  await typeQuery('nincsilyen')
  await countIs(t.find.none)
  await field.press('Escape')
  await sleep(600)
  info = await frameInfo()
  check('Esc after no match: no marks at all, no #smf', info.marks === 0 && info.off === 0 && !(await frameSrc()).includes('#'), JSON.stringify(info))
  // another message and back: the message opens as it is (no marks left from the closed search)
  await openFromMenu()
  await typeQuery('celszo60')
  await countIs(t.find.count(1, 1, false))
  await field.press('Escape')
  await openMessage('Masik level')
  await openMessage('Keres HTML')
  await sleep(600)
  info = await frameInfo()
  check('another message and back: no marks, the top, no #smf', info.marks === 0 && info.off === 0 && info.scrollY === 0 && !(await frameSrc()).includes('#'), JSON.stringify(info))

  // 6. Ctrl+F on the page (the list focused): open; again in the field: the query selected
  await page.locator('.msg-row', { hasText: 'Keres HTML' }).focus().catch(() => {})
  await page.locator('.msg-viewport').focus()
  await page.keyboard.press('Control+f')
  check('Ctrl+F on the list: the bar opens, the field focused', (await bar.count()) === 1 && (await field.evaluate(el => el === document.activeElement)))
  await field.fill('kazan')
  await page.keyboard.press('Control+f')
  check('Ctrl+F in the field: the query selected', await field.evaluate(el => el.selectionStart === 0 && el.selectionEnd === el.value.length && el.value === 'kazan'))
  await field.press('Escape')
  check('Esc: back to the list', await page.evaluate(() => Boolean(document.activeElement && document.activeElement.closest('.msg-viewport'))))

  // 7. Ctrl+F in the message's frame (no script there): the main process passes it on
  await page.evaluate(() => document.querySelector('iframe.mail-frame').focus())
  const frameKey = (key, mods = {}) =>
    app.evaluate(({ BrowserWindow }, { key, mods }) => {
      const wc = BrowserWindow.getAllWindows()[0].webContents
      let prevented = false
      const input = { type: 'keyDown', key, code: `Key${key.toUpperCase()}`, control: false, alt: false, meta: false, shift: false, isAutoRepeat: false, ...mods }
      wc.emit('before-input-event', { preventDefault: () => { prevented = true } }, input)
      return { prevented, frame: wc.focusedFrame ? wc.focusedFrame.url.split('/')[0] : null }
    }, { key, mods })
  const plainF = await frameKey('f')
  await sleep(200)
  check('frame: a plain f is the frame\'s own (not taken)', !plainF.prevented && (await bar.count()) === 0, JSON.stringify(plainF))
  const ctrlF = await frameKey('f', { control: true })
  await sleep(300)
  check('frame: Ctrl+F taken in the main process, the bar opens, the field focused', ctrlF.prevented && ctrlF.frame === 'mail-view:' && (await bar.count()) === 1 && (await field.evaluate(el => el === document.activeElement)), JSON.stringify(ctrlF))
  check('the frame\'s Ctrl+F deleted nothing, the message stays', (await page.locator('section.reader[data-message-id]').getAttribute('aria-label')) === 'Keres HTML')
  await field.press('Escape')
  check('Esc: the focus back on the frame', await page.evaluate(() => document.activeElement && document.activeElement.tagName === 'IFRAME'))

  // 8. plain: marks in the drawn text, a match inside a link, the far one scrolled to
  await openMessage('Keres sima')
  await openFromMenu()
  await typeQuery('kazan')
  check('plain: "kazan" 1 / 4 (one in a link)', await countIs(t.find.count(1, 4, false)), await count())
  const plainInfo = () =>
    page.evaluate(() => {
      const pre = document.querySelector('pre.mail-text')
      const box = document.querySelector('.reader-body-text')
      return {
        marks: pre.querySelectorAll('mark.smf').length,
        current: pre.querySelectorAll('mark.smf-current').length,
        inLink: pre.querySelectorAll('a mark.smf').length,
        currentText: pre.querySelector('mark.smf-current')?.textContent || null,
        scrollTop: Math.round(box.scrollTop),
        text: pre.textContent.length,
      }
    })
  let p = await plainInfo()
  check('plain: four marks, one current, one inside the link', p.marks === 4 && p.current === 1 && p.inLink === 1 && p.currentText === 'Kazán', JSON.stringify(p))
  await field.press('Enter')
  await field.press('Enter')
  p = await plainInfo()
  check('plain: Enter twice: 3 / 4, the link\'s match current', (await countIs(t.find.count(3, 4, false))) && p.currentText === 'kazan', JSON.stringify(p))
  await field.press('Enter')
  await field.press('Enter')
  check('plain: Enter at the last wraps: 1 / 4', await countIs(t.find.count(1, 4, false)), await count())
  const textBefore = p.text
  await typeQuery('messzeszo')
  await countIs(t.find.count(1, 1, false))
  await sleep(200)
  p = await plainInfo()
  check('plain: a match 400 lines down scrolled into view', p.scrollTop > 1000 && p.current === 1, JSON.stringify(p))
  check('plain: the drawn text is the same with the marks', p.text === textBefore, `${textBefore} -> ${p.text}`)
  if (shots) await page.screenshot({ path: path.join(shots, 'find-plain.png') })
  await field.press('Escape')
  p = await plainInfo()
  check('plain: Esc removes the marks', p.marks === 0 && (await bar.count()) === 0, JSON.stringify(p))

  // 9. another message and the source view close the bar
  await openFromMenu()
  await typeQuery('kazan')
  await openMessage('Masik level')
  check('another message: the bar closed', (await bar.count()) === 0)
  await openFromMenu()
  await typeQuery('kazan')
  check('Masik level: 1 / 2', await countIs(t.find.count(1, 2, false)), await count())
  await page.locator('section.reader .reader-tools').getByRole('button', { name: t.readerMore, exact: true }).click()
  await page.getByRole('menuitem', { name: t.source.menuHeaders, exact: true }).click()
  await sleep(300)
  check('the source view: the bar closed', (await bar.count()) === 0)
  await page.keyboard.press('Escape')
  await sleep(300)

  // 10. the narrowest reader (360 px: the list at its widest beside it in an 860 px window) with the bar open
  await page.setViewportSize({ width: 860, height: 900 })
  const listSplit = page.locator('.splitter[data-split="list"]')
  await listSplit.focus()
  for (let i = 0; i < 40; i++) await listSplit.press('ArrowRight')
  await sleep(300)
  await openFromMenu()
  await typeQuery('kazan')
  const fitOf = () => page.evaluate(() => {
    const reader = document.querySelector('section.reader')
    const r = reader.getBoundingClientRect()
    const over = sel => [...document.querySelectorAll(sel)].map(e => e.scrollWidth - e.clientWidth).find(d => d > 1) ?? 0
    const inside = sel => [...document.querySelectorAll(sel)].every(b => {
      const x = b.getBoundingClientRect()
      return x.left >= r.left - 0.5 && x.right <= r.right + 0.5
    })
    const buttons = [...document.querySelectorAll('.reader-tools button')].map(b => b.getBoundingClientRect().width)
    return {
      reader: Math.round(r.width),
      toolbar: over('.reader-toolbar, .reader-tools'),
      bar: over('.reader-find'),
      readerOver: reader.scrollWidth - reader.clientWidth,
      page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      toolsInside: inside('.reader-tools button'),
      barInside: inside('.reader-find button, .reader-find input, .reader-find-count'),
      minButton: Math.round(Math.min(...buttons) * 10) / 10,
      field: Math.round(document.querySelector('.reader-find input').getBoundingClientRect().width),
      barWidth: Math.round(document.querySelector('.reader-find').getBoundingClientRect().width),
      // no match: which form of the count shows ("0 / 0" or the words), the words' title
      zero: document.querySelector('.reader-find-zero')?.getBoundingClientRect().width || 0,
      words: document.querySelector('.reader-find-none')?.getBoundingClientRect().width || 0,
      title: document.querySelector('.reader-find-count')?.getAttribute('title') || null,
      live: document.querySelector('.reader-find-count')?.getAttribute('role') || null,
    }
  })
  const fit = await fitOf()
  check('360 px reader: no overflow, the toolbar and the bar inside, buttons >= 32 px', fit.reader <= 370 && fit.toolbar === 0 && fit.bar === 0 && fit.readerOver <= 1 && fit.page === 0 && fit.toolsInside && fit.barInside && fit.minButton >= 32 && fit.field >= 80, JSON.stringify(fit))
  console.log(`MEASURED the narrowest reader: ${JSON.stringify(fit)}`)
  if (shots) await page.screenshot({ path: path.join(shots, 'find-360.png') })
  // no match on the narrow bar: "0 / 0" shows, the field keeps its width, the words in the title and for the screen reader
  await typeQuery('nincsilyenszo')
  await soon(async () => (await fitOf()).zero > 0)
  const none = await fitOf()
  check('360 px, no match: "0 / 0" instead of the words, the field >= 80 px, no overflow, the words in the title', none.zero > 0 && none.words <= 1 && none.field >= 80 && none.bar === 0 && none.barInside && none.title === t.find.none && none.live === 'status' && (await bar.locator('.reader-find-zero').innerText()) === t.find.count(0, 0, false) && (await bar.locator('.reader-find-none').textContent()) === t.find.none, JSON.stringify(none))
  console.log(`MEASURED the narrowest reader, no match: ${JSON.stringify(none)}`)
  if (shots) await page.screenshot({ path: path.join(shots, 'find-360-none.png') })
  await field.press('Escape')
  await listSplit.dblclick()
  await page.setViewportSize({ width: 1400, height: 900 })
  await sleep(300)

  // 11. the 4 MB table: the marking time and the longest task on the page's main thread
  await openMessage('Tabla4M')
  await page.locator('iframe.mail-frame').waitFor({ timeout: 20_000 })
  await sleep(500)
  await page.evaluate(() => {
    window.__long = []
    window.__obs = new PerformanceObserver(list => window.__long.push(...list.getEntries().map(e => e.duration)))
    window.__obs.observe({ type: 'longtask' })
  })
  await openFromMenu()
  await field.fill('kazan')
  const lastMark = () => page.evaluate(() => performance.getEntriesByName('smf-mark').map(e => Math.round(e.duration)))
  check('4 MB: "kazan" in every cell: 1 / 1000+', await countIs(t.find.count(1, 1000, true), 20_000), await count())
  const first = await lastMark()
  await field.fill('ritkaszo')
  check('4 MB: the rare word in the last cell: 1 / 1', await countIs(t.find.count(1, 1, false), 20_000), await count())
  await sleep(1000)
  const second = await lastMark()
  check('only the last marking time is kept (one measure)', first.length === 1 && second.length === 1, `${JSON.stringify(first)} ${JSON.stringify(second)}`)
  const perf = await page.evaluate(() => ({ long: window.__long.map(Math.round) }))
  perf.mark = [...first, ...second]
  const worst = Math.max(...perf.mark)
  console.log(`MEASURED 4 MB table: smf-mark ${JSON.stringify(perf.mark)} ms, long tasks ${JSON.stringify(perf.long)} ms`)
  check('4 MB: marking took <= 200 ms each (TIPP limit; measured on this machine)', perf.mark.length === 2 && worst <= 200, JSON.stringify(perf.mark))
  info = await frameInfo()
  check('4 MB: the frame on the rare word, scrolled', info.marks === 1 && info.scrollY > 1000, JSON.stringify(info))
  await field.press('Escape')

  // 12. white space as seen, a query of spaces only, the message's own smf- id and class
  await openMessage('Szokoz HTML')
  await page.locator('iframe.mail-frame').waitFor()
  await sleep(400)
  info = await frameInfo()
  check('the message\'s own smf- id and smf class are gone (no search yet)', info.own === 0 && info.marks === 0, JSON.stringify(info))
  await openFromMenu()
  await typeQuery('kazán ház')
  check('"kazán ház": the no-break space and the two spaces match: 1 / 2', await countIs(t.find.count(1, 2, false)), await count())
  await typeQuery('péter, köszönöm')
  check('"péter, köszönöm": the line break in the paragraph matches: 1 / 1', await countIs(t.find.count(1, 1, false)), await count())
  await typeQuery('  Kazán\u00a0  Ház ')
  check('the query\'s own spaces the same way, its ends cut: 1 / 2', await countIs(t.find.count(1, 2, false)), await count())
  await typeQuery('celszo70')
  await countIs(t.find.count(1, 1, false))
  await sleep(300)
  info = await frameInfo()
  check('the message\'s own id="smf-0" does not take the frame: the match is the target, in view, scrolled', info.own === 0 && info.hash === '#smf-0' && info.target === 'MARK' && info.targetIn === true && info.scrollY > 200, JSON.stringify(info))
  for (const q of [' ', '   ']) {
    await typeQuery(q)
    await sleep(200)
    info = await frameInfo()
    check(`a query of spaces only (${q.length}) is no search: no count, no mark, Next off`, (await count()) === '' && info.marks === 0 && info.outOfCell === 0 && (await bar.getByRole('button', { name: t.find.next, exact: true }).isDisabled()), `${JSON.stringify(await count())} ${JSON.stringify(info)}`)
  }
  await typeQuery('ketto')
  await countIs(t.find.count(1, 1, false))
  info = await frameInfo()
  check('a word in a table cell: one mark, inside its cell', info.marks === 1 && info.outOfCell === 0, JSON.stringify(info))
  await field.press('Escape')

  check('no console error or warning on the page', problems.length === 0, problems.slice(0, 5).join(' | '))
} catch (err) {
  console.log(`FAIL ${err.stack || err}`)
  results.push(false)
} finally {
  if (app) await app.close().catch(() => {})
  await server.close()
  fs.rmSync(work, { recursive: true, force: true })
}
const failed = results.filter(x => !x).length
console.log(`${failed ? 'FAILED' : 'PASSED'}: ${results.length - failed}/${results.length}`)
process.exit(failed ? 1 : 0)
