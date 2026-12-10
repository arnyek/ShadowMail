// The open's log line (main.log): one line per open, fixed keys, numbers and codes only, with the time of each step
// (connection, SELECT, download, \Seen, parse), on the fake IMAP server and a POP3 message.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { memoryIndex, addAccount, DAY, sealedStore } from './helpers/fixtures.js'
import { FakeImapServer } from './helpers/fake-imap.js'
import { onCleanup, tempDir } from './helpers/tmp.js'
import { SyncManager } from '../app/main/sync-manager.js'
import { MessageReader, openLogLine } from '../app/main/reader.js'

const NOW = Date.UTC(2026, 11, 8, 12, 0, 0)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const until = async (fn, ms = 3000) => {
  const t0 = performance.now()
  while (!(await fn())) {
    if (performance.now() - t0 > ms) throw new Error('timed out waiting')
    await sleep(5)
  }
}
const plain = (n, extra = {}) => ({
  from: `Titkos Felado <kuldo${n}@felado-domain.example.invalid>`, to: 'cimzett@example.invalid', subject: `Bizalmas Targy ${n}`, messageId: `<titkos-${n}@felado-domain.example.invalid>`, date: NOW - DAY, body: `Szöveg ${n}`, ...extra,
})

const LINE = /^open account=(\d+) cached=(yes|no) seen=(sync|local|-|failed) ms=(\d+) connect_ms=(\d+) lock_ms=(\d+) fetch_ms=(\d+) store_ms=(\d+) parse_ms=(\d+) result=(ok|[a-z_]+)$/
const KEYS = ['account', 'cached', 'seen', 'ms', 'connect_ms', 'lock_ms', 'fetch_ms', 'store_ms', 'parse_ms', 'result']
const parse = line => {
  const m = LINE.exec(line)
  assert.ok(m, `the line's form: ${line}`)
  const l = Object.fromEntries(KEYS.map((k, i) => [k, ['cached', 'seen', 'result'].includes(k) ? m[i + 1] : Number(m[i + 1])]))
  assert.ok(l.connect_ms + l.lock_ms + l.fetch_ms + l.store_ms + l.parse_ms <= l.ms, `the phases fit in ms: ${line}`)
  return l
}
const pick = (l, keys) => Object.fromEntries(keys.map(k => [k, l[k]]))

function setup(t) {
  const { db, index } = memoryIndex(t)
  const row = addAccount(db, { name: 'Titkos Fiok', in_host: 'imap.titkos-szerver.example.invalid', in_user: 'titkos-felhasznalo' })
  const server = new FakeImapServer().addMailbox('INBOX').addMailbox('Projekt Titok')
  // delays of the interactive connection only (the sync EXAMINEs read-only, the reader SELECTs read-write)
  const delay = { select: 0, connect: 0, refused: 0 }
  const connect = async (account, { idle } = {}) => {
    if (delay.refused && !idle) await sleep(delay.refused) // a refused connection that takes its time
    const c = await server.connect()
    const lock = c.getMailboxLock.bind(c)
    c.getMailboxLock = async (p, opts = {}) => {
      if (!opts.readOnly && delay.select) await sleep(delay.select)
      return lock(p, opts)
    }
    if (delay.connect && !idle) await sleep(delay.connect)
    return c
  }
  const store = {
    list: () => db.prepare('SELECT * FROM accounts ORDER BY id').all(),
    getRow: id => db.prepare('SELECT * FROM accounts WHERE id = ?').get(id),
  }
  const manager = new SyncManager({
    store,
    index,
    connect,
    now: () => NOW,
    throttleMs: 5,
    syncerOptions: { retryDelaysMs: [30, 30] },
    idleOptions: { retryDelaysMs: [30], debounceMs: 10 },
  })
  onCleanup(t, () => manager.stopAll())
  const storeDir = path.join(tempDir(t), 'store')
  const logs = []
  const reader = new MessageReader({
    index,
    sealed: sealedStore(storeDir),
    withConnection: (id, fn) => manager.withConnection(id, fn),
    onChange: c => manager.notifyChange(c),
    log: l => logs.push(l),
  })
  const sync = async () => {
    manager.startAll()
    await until(() => manager.entries.get(row.id).idle.connected)
  }
  const byUid = (uid, folder = 'INBOX') => index.getByUid(row.id, folder, uid)
  const lines = () => logs.filter(l => l.startsWith('open '))
  const last = () => parse(lines().at(-1))
  return { db, index, row, server, manager, reader, storeDir, sync, byUid, logs, lines, last, delay }
}

test('open log: not stored + unread, stored + unread, stored + read: one line each, with the steps that ran', async t => {
  const s = setup(t)
  const uid = s.server.addMessage('Projekt Titok', plain(1))
  await s.sync()
  const id = s.byUid(uid, 'Projekt Titok').id

  await s.reader.open(id)
  assert.equal(s.lines().length, 1)
  let l = s.last()
  assert.deepEqual(pick(l, ['account', 'cached', 'seen', 'result']), { account: s.row.id, cached: 'no', seen: 'sync', result: 'ok' })

  // unread again (another client): from the store, only \Seen on the server
  s.index.setFlagsById(id, '')
  await s.reader.open(id)
  l = s.last()
  assert.deepEqual(pick(l, ['cached', 'seen', 'fetch_ms', 'result']), { cached: 'yes', seen: 'sync', fetch_ms: 0, result: 'ok' })

  // read and stored: no server step at all
  await s.reader.open(id)
  l = s.last()
  assert.deepEqual(pick(l, ['cached', 'seen', 'connect_ms', 'lock_ms', 'fetch_ms', 'store_ms', 'result']), { cached: 'yes', seen: '-', connect_ms: 0, lock_ms: 0, fetch_ms: 0, store_ms: 0, result: 'ok' })
  assert.equal(s.lines().length, 3, 'every open is logged, the quick stored one too')
})

test('open log: a 200 ms SELECT shows in lock_ms, a slow connection in connect_ms, the download in fetch_ms', async t => {
  const s = setup(t)
  const a = s.server.addMessage('INBOX', plain(2))
  const b = s.server.addMessage('INBOX', plain(3))
  await s.sync()
  s.delay.connect = 150
  s.delay.select = 200
  await s.reader.open(s.byUid(a).id)
  let l = s.last()
  assert.ok(l.connect_ms >= 140, `connect_ms ${l.connect_ms}`)
  assert.ok(l.lock_ms >= 190, `lock_ms ${l.lock_ms}`)
  assert.ok(l.ms >= 340, `ms ${l.ms}`)
  // the connection is alive now: no wait for it
  s.delay.connect = 0
  await s.reader.open(s.byUid(b).id)
  l = s.last()
  assert.ok(l.connect_ms < 50, `connect_ms on a live connection ${l.connect_ms}`)
  assert.ok(l.lock_ms >= 190, `lock_ms ${l.lock_ms}`)

  // a slow download (fetchOne) and a slow STORE are counted where they belong
  const c = await s.manager.entries.get(s.row.id).interactive.get()
  const fetchOne = c.fetchOne.bind(c)
  const flagsAdd = c.messageFlagsAdd.bind(c)
  c.fetchOne = async (...args) => (await sleep(120), fetchOne(...args))
  c.messageFlagsAdd = async (...args) => (await sleep(80), flagsAdd(...args))
  s.delay.select = 0
  const d = s.server.addMessage('INBOX', plain(4))
  await s.manager.requestSync(s.row.id, ['INBOX'])
  await until(() => s.byUid(d))
  await s.reader.open(s.byUid(d).id)
  l = s.last()
  assert.ok(l.fetch_ms >= 110, `fetch_ms ${l.fetch_ms}`)
  assert.ok(l.store_ms >= 70, `store_ms ${l.store_ms}`)
  assert.ok(l.lock_ms < 50, `lock_ms ${l.lock_ms}`)

  // the parse: a 3 MB HTML message takes more than a millisecond on any machine
  const html = `<p>${'szo es meg egy szo '.repeat(150_000)}</p>`
  const big = s.server.addMessage('INBOX', plain(10, { source: `Subject: nagy\r\nMessage-ID: <nagy@x>\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${html}\r\n` }))
  await s.manager.requestSync(s.row.id, ['INBOX'])
  await until(() => s.byUid(big))
  await s.reader.open(s.byUid(big).id)
  l = s.last()
  assert.ok(l.parse_ms >= 1, `parse_ms ${l.parse_ms}`)
})

test('open log: a POP3 message: seen=local, no server step', async t => {
  const { db, index } = memoryIndex(t)
  const row = addAccount(db, { type: 'pop3', in_port: 995 })
  const storeDir = path.join(tempDir(t), 'store')
  const sealed = sealedStore(storeDir)
  index.insertMany([{
    account_id: row.id, folder: 'INBOX', uid: null, pop3_uidl: 'u-1', message_id: '<p@x>', in_reply_to: null, refs: null,
    from_addr: 'kuldo@example.invalid', from_name: null, to_addrs: 'cimzett@example.invalid', cc_addrs: '', subject: 'POP', date: NOW,
    idate: NOW, flags: '', size: 100, has_attachments: 0, attachments: null, body_state: 0, sender_text: 'kuldo@example.invalid', recipients_text: 'cimzett@example.invalid',
  }])
  const id = db.prepare('SELECT id FROM messages WHERE account_id = ?').get(row.id).id
  sealed.write(`${row.id}/${id}.eml`, Buffer.from('Subject: POP\r\nFrom: kuldo@example.invalid\r\n\r\nszöveg\r\n'))
  index.setStorePath(id, `${row.id}/${id}.eml`)
  const logs = []
  const reader = new MessageReader({ index, sealed, withConnection: () => assert.fail('no server for POP3'), log: l => logs.push(l) })

  await reader.open(id)
  assert.deepEqual(pick(parse(logs.at(-1)), ['account', 'cached', 'seen', 'connect_ms', 'lock_ms', 'fetch_ms', 'store_ms', 'result']), { account: row.id, cached: 'yes', seen: 'local', connect_ms: 0, lock_ms: 0, fetch_ms: 0, store_ms: 0, result: 'ok' })
  await reader.open(id)
  assert.equal(parse(logs.at(-1)).seen, '-', 'read now')

  // a POP3 row without its file: not_downloaded
  index.setStorePath(id, null)
  await assert.rejects(reader.open(id), { code: 'not_downloaded' })
  assert.deepEqual(pick(parse(logs.at(-1)), ['cached', 'seen', 'result']), { cached: 'no', seen: '-', result: 'not_downloaded' })
})

test('open log: errors: gone, stale, a lost connection (stored and not stored), unknown id, a locked vault', async t => {
  const s = setup(t)
  const gone = s.server.addMessage('INBOX', plain(5))
  const kept = s.server.addMessage('INBOX', plain(6))
  const later = s.server.addMessage('INBOX', plain(7))
  await s.sync()

  s.server.mailboxes.get('INBOX').messages.delete(gone)
  await assert.rejects(s.reader.open(s.byUid(gone).id), { code: 'gone' })
  assert.deepEqual(pick(s.last(), ['account', 'cached', 'seen', 'store_ms', 'parse_ms', 'result']), { account: s.row.id, cached: 'no', seen: 'failed', store_ms: 0, parse_ms: 0, result: 'gone' })

  // stored, then unread again and the network gone: shown, \Seen not set
  await s.reader.open(s.byUid(kept).id)
  s.index.setFlagsById(s.byUid(kept).id, '')
  await s.manager.entries.get(s.row.id).interactive.close()
  s.server.down = true
  s.server.dropConnections()
  const m = await s.reader.open(s.byUid(kept).id)
  assert.equal(m.seenError, 'connection_refused')
  assert.deepEqual(pick(s.last(), ['cached', 'seen', 'result']), { cached: 'yes', seen: 'failed', result: 'ok' })
  // not stored, no network: not shown; the failed connection's time is connect_ms
  s.delay.refused = 120
  await assert.rejects(s.reader.open(s.byUid(later).id), { code: 'connection_refused' })
  assert.deepEqual(pick(s.last(), ['cached', 'seen', 'fetch_ms', 'result']), { cached: 'no', seen: 'failed', fetch_ms: 0, result: 'connection_refused' })
  assert.ok(s.last().connect_ms >= 110, `connect_ms of a refused connection ${s.last().connect_ms}`)

  s.delay.refused = 0
  s.server.down = false
  s.server.mailboxes.get('INBOX').uidValidity = 99
  await assert.rejects(s.reader.open(s.byUid(later).id), { code: 'stale' })
  assert.deepEqual(pick(s.last(), ['cached', 'seen', 'fetch_ms', 'result']), { cached: 'no', seen: 'failed', fetch_ms: 0, result: 'stale' })

  await assert.rejects(s.reader.open(999_999), { code: 'not_found' })
  assert.deepEqual(pick(s.last(), ['account', 'cached', 'seen', 'result']), { account: 0, cached: 'no', seen: '-', result: 'not_found' })

  await s.manager.stopAll()
  await assert.rejects(s.reader.open(s.byUid(later).id), { code: 'locked' })
  assert.equal(s.last().result, 'locked')
  assert.equal(s.lines().length, 7)
})

test('open log: the whole log carries no folder name, address, subject, message id, server or user', async t => {
  const s = setup(t)
  const a = s.server.addMessage('Projekt Titok', plain(8))
  const b = s.server.addMessage('INBOX', plain(9))
  await s.sync()
  await s.reader.open(s.byUid(a, 'Projekt Titok').id)
  await s.reader.open(s.byUid(b).id)
  s.server.mailboxes.get('INBOX').messages.delete(b)
  s.index.setStorePath(s.byUid(b).id, null)
  await assert.rejects(s.reader.open(s.byUid(b).id), { code: 'gone' })
  const all = s.logs.join('\n')
  for (const secret of ['Projekt', 'Titok', 'INBOX', 'titkos', 'Titkos', 'example.invalid', 'felado-domain', 'kuldo', 'Felado', 'Targy', 'Bizalmas', 'imap.', 'Fiok', 'felhasznalo', 'Szöveg', '@']) {
    assert.ok(!all.includes(secret), `"${secret}" in the log:\n${all}`)
  }
  for (const l of s.lines()) parse(l)
  assert.equal(s.lines().length, 3)
})

test('openLogLine: fixed order, floored phases, only [a-z_] codes', () => {
  assert.equal(
    openLogLine({ accountId: 3, cached: true, seen: 'sync', ms: 12.9, connectMs: 0.4, lockMs: 3.7, fetchMs: 0, storeMs: 4.2, parseMs: 4.6, result: 'ok' }),
    'open account=3 cached=yes seen=sync ms=12 connect_ms=0 lock_ms=3 fetch_ms=0 store_ms=4 parse_ms=4 result=ok',
  )
  assert.equal(
    openLogLine({ accountId: 1, cached: false, seen: 'whatever', result: 'ECONNRESET' }),
    'open account=1 cached=no seen=- ms=0 connect_ms=0 lock_ms=0 fetch_ms=0 store_ms=0 parse_ms=0 result=error',
  )
  assert.match(openLogLine({ result: 'Subject: x' }), /result=error$/)
  assert.match(openLogLine({ result: 'connection_lost' }), /result=connection_lost$/)
  assert.match(openLogLine({ ms: -5, lockMs: NaN }), / ms=0 connect_ms=0 lock_ms=0 /)
})
