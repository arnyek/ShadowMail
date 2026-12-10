// \Seen of an opened message in the background: the open does not wait for the server, the list goes on the account's
// interactive connection, waits through a lost connection, drops a changed UIDVALIDITY or a gone message, is dropped by
// a lock, and while it waits the sync's flag check (read worker and main thread, with CONDSTORE and without) does not
// take the local \Seen back.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import crypto from 'node:crypto'
import { openMailDatabase } from '../core/db/index.js'
import { MailIndex } from '../core/db/mail-index.js'
import { startSyncReader } from '../core/db/sync-read.js'
import { addAccount, addMessage, memoryIndex, DAY, sealedStore } from './helpers/fixtures.js'
import { FakeImapServer } from './helpers/fake-imap.js'
import { onCleanup, tempDir } from './helpers/tmp.js'
import { SyncManager } from '../app/main/sync-manager.js'
import { MessageReader } from '../app/main/reader.js'
import { SeenQueue, SEEN_DONE_KEEP_MS } from '../app/main/seen-queue.js'
import { Syncer } from '../core/imap/sync.js'
import { classifyError } from '../core/accounts/probe.js'

const NOW = Date.UTC(2026, 11, 8, 12, 0, 0)
const sleep = ms => new Promise(r => setTimeout(r, ms))
// 30 s: the whole suite runs in parallel and a loaded machine slows the fake server's runs (a working wait ends at once)
const until = async (fn, ms = 30_000, what = 'condition') => {
  const t0 = performance.now()
  while (!(await fn())) {
    if (performance.now() - t0 > ms) throw new Error(`timed out waiting: ${what}`)
    await sleep(5)
  }
}
const plain = n => ({ from: `k${n}@example.invalid`, to: 'en@example.invalid', subject: `Levél ${n}`, messageId: `<bg${n}@x>`, date: NOW - DAY, body: `Szöveg ${n}` })
const has = (flags, f) => (flags || '').split(' ').includes(f)

/**
 * One account on the fake server. net.offline: the interactive connection's SELECT fails as a lost connection (the
 * sync, which only EXAMINEs, still works); net.connectError: () => Error, every new connection fails with it (a login
 * phase error: TLS, a busy mailbox); net.selectDelay / net.storeDelay: a slow read-write SELECT / STORE.
 * worker: the read worker (the sync's flag reads off the main thread); file: an encrypted file database (worker implies
 * it), so reopen() can start a new session on it as after a kill. modseq: a CONDSTORE server that applies changedSince.
 */
async function setup(t, { worker = false, modseq = null, file = worker } = {}) {
  const dir = tempDir(t)
  const dbFile = path.join(dir, 'mail.sqlite')
  const key = crypto.randomBytes(32)
  const openDb = () => {
    const { db } = file ? openMailDatabase(dbFile, { key }) : openMailDatabase(':memory:')
    onCleanup(t, () => db.open && db.close())
    return db
  }
  const logs = []
  const log = l => logs.push(l)
  const server = new FakeImapServer().addMailbox('INBOX')
  server.modseq = modseq
  server.changedSince = modseq != null
  const net = { offline: false, connectError: null, selectDelay: 0, storeDelay: 0, stores: 0, storesStarted: 0 }
  const connect = async () => {
    if (net.connectError) throw net.connectError()
    const c = await server.connect()
    const lock = c.getMailboxLock.bind(c)
    c.getMailboxLock = async (p, opts = {}) => {
      if (!opts.readOnly) {
        if (net.offline) throw Object.assign(new Error('Connection not available'), { code: 'NoConnection' })
        if (net.selectDelay) await sleep(net.selectDelay)
      }
      return lock(p, opts)
    }
    const add = c.messageFlagsAdd.bind(c)
    c.messageFlagsAdd = async (...args) => {
      net.storesStarted++
      if (net.storeDelay) await sleep(net.storeDelay)
      net.stores++
      return add(...args)
    }
    return c
  }
  const s = { server, net, logs }
  // a session on a database handle: the index, the sync (with the read worker when asked) and the reader
  const session = db => {
    const index = new MailIndex(db)
    let syncReader = null
    if (worker) {
      syncReader = startSyncReader({ file: dbFile, key, log })
      onCleanup(t, () => syncReader.stop())
    }
    const store = { list: () => db.prepare('SELECT * FROM accounts ORDER BY id').all(), getRow: id => db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) }
    const manager = new SyncManager({
      store,
      index,
      connect,
      log,
      now: () => NOW,
      throttleMs: 5,
      syncerOptions: { retryDelaysMs: [30, 30], ...(syncReader ? { syncReader } : {}) },
      idleOptions: { retryDelaysMs: [30], debounceMs: 10 },
    })
    onCleanup(t, () => manager.stopAll())
    const reader = new MessageReader({
      index,
      sealed: sealedStore(path.join(dir, 'store')),
      withConnection: (id, fn) => manager.withConnection(id, fn),
      onChange: c => manager.notifyChange(c),
      markSeenLater: (...args) => manager.markSeenLater(...args),
      log,
    })
    Object.assign(s, { db, index, manager, reader })
  }
  const db = openDb()
  s.row = addAccount(db)
  session(db)
  // a new session on the same file, the old one left as it is (as after a kill): only what is in the file carries over
  s.reopen = () => session(openDb())
  s.byUid = uid => s.index.getByUid(s.row.id, 'INBOX', uid)
  s.onServer = uid => server.mailboxes.get('INBOX').messages.get(uid).flags.has('\\Seen')
  const st = () => s.manager.status().find(x => x.accountId === s.row.id)
  s.start = async () => {
    s.manager.startAll()
    await until(() => s.manager.entries.get(s.row.id).idle.connected && !st().busy, 30_000, 'the start')
  }
  // a FULL run asked now has ended: its own log line (an IDLE-started targeted run ending meanwhile does not count)
  const fullRuns = () => logs.filter(l => l.startsWith('sync ') && l.includes(' kind=full ')).length
  s.fullSync = async () => {
    const before = fullRuns()
    // request(), not syncNow(): syncNow's 0 ms timer is cleared when a run ending at that moment schedules the next interval
    // (Syncer.start -> _schedule), and then no run comes (seen under load: a targeted run ending meanwhile)
    s.manager.entries.get(s.row.id).syncer.request().catch(() => {})
    try {
      await until(() => fullRuns() > before && !st().busy, 30_000, 'a full run')
    } catch (err) {
      const { phase, running, busy, folder, errorCode, runsEnded } = st()
      err.message += ` (status ${JSON.stringify({ phase, running, busy, folder, errorCode, runsEnded })}; log tail: ${logs.slice(-6).join(' | ')})`
      throw err
    }
  }
  // a message opened once (stored, read on both sides), then unread again on both sides
  s.storedUnread = async uid => {
    await s.reader.open(s.byUid(uid).id)
    await until(() => s.onServer(uid))
    server.setFlags('INBOX', uid, [])
    s.index.setFlagsById(s.byUid(uid).id, '')
  }
  s.openLines = () => logs.filter(l => l.startsWith('open '))
  s.modseq = () => s.db.prepare('SELECT highest_modseq FROM folders WHERE account_id = ? AND path = ?').get(s.row.id, 'INBOX').highest_modseq
  // the next interactive use connects anew (and meets net.connectError)
  s.dropInteractive = () => s.manager.entries.get(s.row.id).interactive.close()
  return s
}

test('background \\Seen: a stored unread message opens without waiting for a 500 ms SELECT and STORE; \\Seen arrives later', async t => {
  const s = await setup(t)
  const a = s.server.addMessage('INBOX', plain(1))
  const b = s.server.addMessage('INBOX', plain(2))
  await s.start()
  await s.storedUnread(a)
  s.net.selectDelay = 500
  s.net.storeDelay = 500
  const t0 = performance.now()
  const m = await s.reader.open(s.byUid(a).id)
  const ms = performance.now() - t0
  assert.ok(ms < 50, `open took ${ms.toFixed(1)} ms`)
  assert.equal(m.seenError, null)
  assert.ok(has(s.byUid(a).flags, '\\Seen'), 'read here at once')
  assert.ok(has(m.flags, '\\Seen'))
  assert.equal(s.onServer(a), false, 'not yet on the server')
  assert.match(s.openLines().at(-1), /^open account=\d+ cached=yes seen=bg .* connect_ms=0 lock_ms=0 fetch_ms=0 store_ms=0 /)
  await until(() => s.onServer(a), 30_000, 'the STORE on the server')

  // not stored: the download waits for its SELECT, the STORE is not waited for
  const t1 = performance.now()
  await s.reader.open(s.byUid(b).id)
  const ms2 = performance.now() - t1
  assert.ok(ms2 >= 450 && ms2 < 950, `a download with a 500 ms SELECT, no STORE: ${ms2.toFixed(0)} ms`)
  assert.match(s.openLines().at(-1), /cached=no seen=bg .* store_ms=0 /)
  assert.ok(has(s.byUid(b).flags, '\\Seen'))
  await until(() => s.onServer(b), 30_000, 'the STORE on the server')
})

test('background \\Seen: two quick opens in one folder: both reach the server, in at most two STOREs', async t => {
  const s = await setup(t)
  const a = s.server.addMessage('INBOX', plain(3))
  const b = s.server.addMessage('INBOX', plain(4))
  await s.start()
  await s.storedUnread(a)
  await s.storedUnread(b)
  const before = s.net.stores
  s.net.storeDelay = 200
  await s.reader.open(s.byUid(a).id)
  await s.reader.open(s.byUid(b).id)
  await until(() => s.onServer(a) && s.onServer(b), 30_000, 'both STOREs on the server')
  assert.ok(s.net.stores - before <= 2, `${s.net.stores - before} STOREs`)
  assert.deepEqual(s.manager.seen.pending(s.row.id), [])
})

for (const worker of [false, true]) {
  for (const modseq of [null, 7]) {
    test(`background \\Seen offline: opens read, a full sync keeps it read (${worker ? 'read worker' : 'main thread'}, ${modseq ? 'CONDSTORE' : 'no CONDSTORE'}), the STORE goes when the connection is back`, async t => {
      const s = await setup(t, { worker, modseq })
      const a = s.server.addMessage('INBOX', plain(5))
      const other = s.server.addMessage('INBOX', plain(6))
      await s.start()
      await s.storedUnread(a)
      await s.storedUnread(other)

      s.net.offline = true
      const m = await s.reader.open(s.byUid(a).id)
      assert.equal(m.seenError, null)
      assert.ok(has(s.byUid(a).flags, '\\Seen'))
      await until(() => s.logs.includes('seen push: 1 pending (connection_lost)'))
      assert.deepEqual(s.manager.seen.pending(s.row.id).map(i => i.uid), [a])

      // meanwhile another client stars it, and a message read elsewhere comes back read: both go in, \Seen stays
      s.server.setFlags('INBOX', a, ['\\Flagged'])
      s.server.setFlags('INBOX', other, ['\\Seen'])
      await s.fullSync()
      const row = s.byUid(a)
      assert.ok(has(row.flags, '\\Seen'), `kept read: "${row.flags}"`)
      assert.ok(has(row.flags, '\\Flagged'), `the other change went in: "${row.flags}"`)
      assert.ok(has(s.byUid(other).flags, '\\Seen'), 'the sync still writes the other rows')
      await s.fullSync()
      assert.ok(has(s.byUid(a).flags, '\\Seen'), 'a second full sync too')
      assert.equal(s.onServer(a), false)
      assert.equal(s.logs.filter(l => l.startsWith('seen push:')).length, 1, 'tried at each run start, logged once per code')
      const reader = worker ? 'worker' : 'main'
      assert.ok(s.logs.filter(l => l.startsWith('sync ')).every(l => l.endsWith(`reader=${reader}`)), s.logs.filter(l => l.startsWith('sync ')).join('\n'))

      // back online: the next run's start sends it
      s.net.offline = false
      await s.fullSync()
      await until(() => s.onServer(a), 30_000, 'the STORE on the server')
      assert.deepEqual(s.manager.seen.pending(s.row.id), [])
      assert.ok(has(s.byUid(a).flags, '\\Seen') && has(s.byUid(a).flags, '\\Flagged'))
      await s.fullSync()
      assert.ok(has(s.byUid(a).flags, '\\Seen'), 'read on both sides now')
    })
  }
}

for (const worker of [false, true]) {
  test(`background \\Seen on a CONDSTORE server (changedSince applied, ${worker ? 'read worker' : 'main thread'}): a \\Seen not sent before a lock goes after the unlock`, async t => {
    const s = await setup(t, { worker, modseq: 7 })
    const a = s.server.addMessage('INBOX', plain(20))
    await s.start()
    await s.storedUnread(a)
    await s.fullSync()
    s.net.offline = true
    await s.reader.open(s.byUid(a).id)
    await until(() => s.logs.some(l => l.startsWith('seen push: 1 pending')))
    await s.manager.stopAll()
    s.net.offline = false
    await s.start()
    await s.fullSync()
    await s.fullSync()
    await until(() => s.onServer(a), 30_000, 'the STORE on the server')
    assert.ok(has(s.byUid(a).flags, '\\Seen'), 'read on both sides')
    assert.deepEqual(s.manager.seen.pending(s.row.id), [])
  })
}

test('background \\Seen on a CONDSTORE server: after a kill (a new session on the same file) the waiting \\Seen goes', async t => {
  const s = await setup(t, { file: true, modseq: 7 })
  const a = s.server.addMessage('INBOX', plain(21))
  await s.start()
  await s.storedUnread(a)
  await s.fullSync()
  s.net.offline = true
  await s.reader.open(s.byUid(a).id)
  await until(() => s.logs.some(l => l.startsWith('seen push: 1 pending')))
  await s.manager.stopAll() // the old session's timers end; nothing it holds in memory reaches the new one
  s.net.offline = false
  s.reopen()
  await s.start()
  await s.fullSync()
  await until(() => s.onServer(a), 30_000, 'the STORE on the server')
  assert.ok(has(s.byUid(a).flags, '\\Seen'))
  assert.deepEqual(s.manager.seen.pending(s.row.id), [])
})

test('background \\Seen on a CONDSTORE server: a refused STORE drops the item, and the next full sync brings the server\'s state back', async t => {
  const s = await setup(t, { modseq: 7 })
  const a = s.server.addMessage('INBOX', plain(22))
  await s.start()
  await s.storedUnread(a)
  await s.fullSync()
  s.net.offline = true
  await s.reader.open(s.byUid(a).id)
  await until(() => s.logs.some(l => l.startsWith('seen push: 1 pending')))
  s.server.refuseOps.add('flags+')
  s.net.offline = false
  await s.manager.seen.push(s.row.id)
  assert.deepEqual(s.manager.seen.pending(s.row.id), [])
  assert.ok(s.logs.includes('seen push: 1 dropped (server_refused)'), s.logs.join('\n'))
  await s.fullSync()
  assert.equal(s.onServer(a), false)
  assert.equal(has(s.byUid(a).flags, '\\Seen'), false, 'unread again here, as on the server')
})

// errors of the connecting and login phase (core/accounts/probe.js classifyError): the server never answered the STORE
const LOGIN_ERRORS = {
  tls_certificate: () => Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }),
  tls_mismatch: () => Object.assign(new Error('wrong version number'), { code: 'EPROTO' }),
  starttls_unsupported: () => Object.assign(new Error('the server does not support STARTTLS'), { code: 'STARTTLS_UNSUPPORTED' }),
  auth_not_offered: () => Object.assign(new Error('authentication not enabled'), { code: 'EAUTH', responseCode: 502 }),
  mailbox_in_use: () => Object.assign(new Error('[IN-USE] the mailbox is busy'), { code: 'POP3_IN_USE' }),
}
const loginCases = [
  ...Object.keys(LOGIN_ERRORS).map(code => ({ code, modseq: 7 })),
  { code: 'tls_certificate', modseq: null },
  { code: 'mailbox_in_use', modseq: null },
]
for (const { code, modseq } of loginCases) {
  test(`background \\Seen: a ${code} login error keeps the item and the local \\Seen; the STORE goes when the connection is good (${modseq ? 'CONDSTORE, changedSince' : 'no CONDSTORE'})`, async t => {
    assert.equal(classifyError(LOGIN_ERRORS[code]()), code, 'the error is classified as named')
    const s = await setup(t, { modseq })
    const a = s.server.addMessage('INBOX', plain(30))
    await s.start()
    await s.storedUnread(a)
    await s.fullSync()
    const modseqBefore = s.modseq()

    s.net.connectError = LOGIN_ERRORS[code]
    await s.dropInteractive()
    await s.reader.open(s.byUid(a).id)
    await until(() => s.logs.includes(`seen push: 1 pending (${code})`), 30_000, 'the pending line')
    assert.deepEqual(s.manager.seen.pending(s.row.id).map(i => i.uid), [a], 'the item waits')
    assert.ok(has(s.byUid(a).flags, '\\Seen'), 'read here')
    assert.equal(s.modseq(), modseqBefore, 'the folder keeps its HIGHESTMODSEQ')
    // a second trigger (the next open, a run start): still waiting, the line once per code
    await s.manager.seen.push(s.row.id)
    assert.equal(s.manager.seen.pending(s.row.id).length, 1)
    assert.equal(s.logs.filter(l => l.startsWith('seen push:')).length, 1, s.logs.filter(l => l.startsWith('seen push:')).join('\n'))
    assert.equal(s.logs.some(l => l.includes('dropped')), false)

    // the connection good again: the next run's start sends it; read on both sides, also after the next full run
    s.net.connectError = null
    await s.fullSync()
    await until(() => s.onServer(a), 30_000, 'the STORE on the server')
    assert.deepEqual(s.manager.seen.pending(s.row.id), [])
    await s.fullSync()
    assert.ok(has(s.byUid(a).flags, '\\Seen'), 'still read here')
  })
}

test('background \\Seen: an unknown error drops the item and forgets the HIGHESTMODSEQ; the next full sync brings the server\'s state (unread) back', async t => {
  const s = await setup(t, { modseq: 7 })
  const a = s.server.addMessage('INBOX', plain(31))
  await s.start()
  await s.storedUnread(a)
  await s.fullSync()
  assert.notEqual(s.modseq(), null)
  const odd = () => Object.assign(new Error('something odd'), { code: 'EODD' })
  assert.equal(classifyError(odd()), 'unknown')
  s.net.connectError = odd
  await s.dropInteractive()
  await s.reader.open(s.byUid(a).id)
  await until(() => s.logs.includes('seen push: 1 dropped (unknown)'), 30_000, 'the dropped line')
  assert.deepEqual(s.manager.seen.pending(s.row.id), [])
  assert.equal(s.modseq(), null, 'the folder forgot its HIGHESTMODSEQ')
  s.net.connectError = null
  await s.fullSync()
  assert.equal(s.onServer(a), false, 'no STORE went')
  assert.equal(has(s.byUid(a).flags, '\\Seen'), false, 'unread again here, as on the server')
})

test('background \\Seen: a waiting item goes with its message (deleted on the server) and with a changed UIDVALIDITY', async t => {
  const s = await setup(t, { modseq: 7 })
  const a = s.server.addMessage('INBOX', plain(23))
  const b = s.server.addMessage('INBOX', plain(24))
  await s.start()
  await s.storedUnread(a)
  await s.storedUnread(b)
  s.net.offline = true
  await s.reader.open(s.byUid(a).id)
  await s.reader.open(s.byUid(b).id)
  await until(() => s.manager.seen.pending(s.row.id).length === 2)
  s.server.deleteMessage('INBOX', a)
  await s.fullSync()
  assert.deepEqual(s.manager.seen.pending(s.row.id).map(i => i.uid), [b], 'the deleted one is gone')
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM pending_seen').get().n, 1, 'its row too, not only hidden by the join')
  s.server.mailboxes.get('INBOX').uidValidity = 99
  await s.fullSync()
  assert.deepEqual(s.manager.seen.pending(s.row.id), [], 'the folder rebuilt under a new UIDVALIDITY')
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM pending_seen').get().n, 0)
  s.net.offline = false
  const stores = s.net.storesStarted
  await s.manager.seen.push(s.row.id)
  assert.equal(s.net.storesStarted, stores, 'nothing sent')
})

test('background \\Seen: marked unread while its \\Seen waits: the sync does not put it back, the STORE does not go', async t => {
  const s = await setup(t)
  const a = s.server.addMessage('INBOX', plain(15))
  await s.start()
  await s.storedUnread(a)
  s.net.offline = true
  await s.reader.open(s.byUid(a).id)
  await until(() => s.manager.seen.pending(s.row.id).length === 1)
  // the user's "mark unread" (here only the local write; the server has it unread anyway), then the connection is back
  s.index.setFlagsById(s.byUid(a).id, '')
  s.net.offline = false
  const stores = s.net.storesStarted
  await s.manager.seen.push(s.row.id)
  assert.deepEqual(s.manager.seen.pending(s.row.id), [])
  assert.equal(s.net.storesStarted, stores, 'no STORE for a message marked unread')
  // another client stars it: the sync writes that, and nothing puts \Seen back
  s.server.setFlags('INBOX', a, ['\\Flagged'])
  await s.fullSync()
  assert.equal(s.byUid(a).flags, '\\Flagged')
  assert.equal(s.onServer(a), false)

  // the guard on its own (the queue above dropped the item already): a row unread here is not given \Seen back
  const id = s.byUid(a).id
  s.index.setFlagsById(id, '')
  const keep = new Set([a])
  assert.deepEqual(Syncer.prototype._keepSeen.call({ index: s.index }, s.row.id, 'INBOX', [{ uid: a, flags: '\\Flagged' }], keep), [{ uid: a, flags: '\\Flagged' }])
  s.index.setFlagsById(id, '\\Seen')
  assert.deepEqual(Syncer.prototype._keepSeen.call({ index: s.index }, s.row.id, 'INBOX', [{ uid: a, flags: '\\Flagged' }], keep), [{ uid: a, flags: '\\Flagged \\Seen' }])
  assert.deepEqual(Syncer.prototype._keepSeen.call({ index: s.index }, s.row.id, 'INBOX', [{ uid: a, flags: '' }], keep), [], 'nothing left to change')
})

test('background \\Seen: the next open tries the waiting ones again', async t => {
  const s = await setup(t)
  const a = s.server.addMessage('INBOX', plain(7))
  const b = s.server.addMessage('INBOX', plain(8))
  await s.start()
  await s.storedUnread(a)
  await s.storedUnread(b)
  s.net.offline = true
  await s.reader.open(s.byUid(a).id)
  await until(() => s.logs.some(l => l.startsWith('seen push: 1 pending')))
  s.net.offline = false
  await s.reader.open(s.byUid(b).id)
  await until(() => s.onServer(a) && s.onServer(b), 30_000, 'both STOREs on the server')
  assert.equal(s.logs.filter(l => l.startsWith('seen push:')).length, 1, 'the pending line once')
})

test('background \\Seen: a changed UIDVALIDITY and a gone message drop their items, without retrying for ever', async t => {
  const s = await setup(t)
  const a = s.server.addMessage('INBOX', plain(9))
  const b = s.server.addMessage('INBOX', plain(10))
  const c = s.server.addMessage('INBOX', plain(11))
  await s.start()
  for (const u of [a, b, c]) await s.storedUnread(u)

  // a gone message: the STORE changes nothing (the fake answers false, a real server OK), the item goes
  s.net.offline = true
  await s.reader.open(s.byUid(c).id)
  await until(() => s.manager.seen.pending(s.row.id).length === 1)
  s.server.mailboxes.get('INBOX').messages.delete(c)
  s.net.offline = false
  await s.manager.seen.push(s.row.id)
  assert.deepEqual(s.manager.seen.pending(s.row.id), [])
  assert.ok(s.logs.includes('seen push: 1 dropped (server_refused)'), s.logs.join('\n'))

  s.net.offline = true
  await s.reader.open(s.byUid(a).id)
  await s.reader.open(s.byUid(b).id)
  await until(() => s.manager.seen.pending(s.row.id).length === 2)
  s.server.mailboxes.get('INBOX').uidValidity = 99
  s.net.offline = false
  const stores = s.net.storesStarted
  await s.manager.seen.push(s.row.id)
  assert.deepEqual(s.manager.seen.pending(s.row.id), [])
  assert.ok(s.logs.includes('seen push: 2 dropped (stale)'), s.logs.join('\n'))
  assert.equal(s.net.storesStarted, stores, 'no STORE under another UIDVALIDITY')
  await s.manager.seen.push(s.row.id)
  await sleep(50)
  assert.equal(s.net.storesStarted, stores, 'nothing tried again')
  assert.equal(s.onServer(a) || s.onServer(b), false)
})

test('background \\Seen: a lock with a waiting item and with a STORE on its way: no write after it, no hang', async t => {
  const s = await setup(t)
  const a = s.server.addMessage('INBOX', plain(12))
  const b = s.server.addMessage('INBOX', plain(13))
  await s.start()
  await s.storedUnread(a)
  await s.storedUnread(b)

  // a STORE on its way, an item waiting behind it
  s.net.storeDelay = 400
  await s.reader.open(s.byUid(b).id)
  await until(() => s.net.storesStarted > s.net.stores)
  s.net.offline = true
  await s.reader.open(s.byUid(a).id)
  const changes = s.db.prepare('SELECT total_changes() AS n').get().n
  const t0 = performance.now()
  await s.manager.stopAll()
  const ms = performance.now() - t0
  assert.ok(ms < 2000, `the lock took ${ms.toFixed(0)} ms`)
  assert.ok(s.manager.seen.pending(s.row.id).some(r => r.uid === a), 'the waiting row stays for the next unlock')
  assert.equal(s.manager.seen.accounts.size, 0)
  const logins = s.server.loginAttempts
  s.net.offline = false
  await sleep(600)
  assert.equal(s.db.prepare('SELECT total_changes() AS n').get().n, changes, 'no write after the lock')
  assert.equal(s.server.loginAttempts, logins, 'no login after the lock')
  assert.equal(s.onServer(a), false, 'the waiting item did not go')
  assert.equal(s.manager.markSeenLater(s.row.id, s.byUid(b).id, '\\Seen'), false, 'nothing queued while locked')
})

test('background \\Seen: without the queue (tests, tools) the reader sets \\Seen before the view, as before', async t => {
  const s = await setup(t)
  const a = s.server.addMessage('INBOX', plain(14))
  await s.start()
  const plainReader = new MessageReader({ index: s.index, sealed: sealedStore(path.join(tempDir(t), 'store2')), withConnection: (id, fn) => s.manager.withConnection(id, fn), log: l => s.logs.push(l) })
  await plainReader.open(s.byUid(a).id)
  assert.equal(s.onServer(a), true)
  assert.match(s.openLines().at(-1), /seen=sync /)
})

test('SeenQueue.guard: the waiting rows, and the stored ones only for a read that began before the STORE', async t => {
  let now = 1000
  const { db, index } = memoryIndex(t)
  const acc = addAccount(db)
  const id = addMessage(index, acc.id, { uid: 3, flags: '' })
  index.upsertFolder({ account_id: acc.id, path: 'INBOX', uidvalidity: '5' })
  const q = new SeenQueue({
    index,
    clock: () => now,
    withConnection: async (accountId, fn) => fn({ mailbox: { uidValidity: 5n }, getMailboxLock: async () => ({ release() {} }), messageFlagsAdd: async () => true }),
  })
  assert.equal(q.guard(acc.id, 'INBOX', 0), null)
  index.markReadPending(id, '\\Seen', 1)
  assert.deepEqual([...q.guard(acc.id, 'INBOX', 0)], [3], 'waiting (the table)')
  assert.equal(q.guard(acc.id, 'Other', 0), null)
  await q.push(acc.id)
  assert.deepEqual(q.pending(acc.id), [])
  // stored at 1000: a read from 999 may be older than the STORE, one from 1001 is not
  assert.deepEqual([...q.guard(acc.id, 'INBOX', 999)], [3])
  assert.equal(q.guard(acc.id, 'INBOX', 1001), null)
  now += SEEN_DONE_KEEP_MS + 1
  assert.equal(q.guard(acc.id, 'INBOX', 0), null, 'forgotten after the keep time')
  // a dropped account (lock) keeps its rows: they are in the table, not in the queue
  index.markReadPending(id, '\\Seen', 2)
  q.drop(acc.id)
  assert.deepEqual(q.pending(acc.id).map(r => r.uid), [3])
  assert.deepEqual([...q.guard(acc.id, 'INBOX', 0)], [3])
})
