// The sync stores a new message's whole source: when the body fetch brought all of it (its length = the server's
// RFC822.SIZE, at most BODY_FETCH_BYTES) and it arrived within SYNC_CACHE_DAYS, it goes sealed into data/store, and the
// open needs no download. A cut source, a size the server reports otherwise, an old message: never stored.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { memoryIndex, addAccount, DAY, sealedStore } from './helpers/fixtures.js'
import { FakeImapServer, rawMessage } from './helpers/fake-imap.js'
import { onCleanup, tempDir } from './helpers/tmp.js'
import { SyncManager } from '../app/main/sync-manager.js'
import { MessageReader } from '../app/main/reader.js'
import { Syncer, SYNC_CACHE_DAYS, BODY_FETCH_BYTES } from '../core/imap/sync.js'

const NOW = Date.UTC(2026, 11, 8, 12, 0, 0)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const until = async (fn, ms = 5000) => {
  const t0 = performance.now()
  while (!(await fn())) {
    if (performance.now() - t0 > ms) throw new Error('timed out waiting')
    await sleep(5)
  }
}

/** a message whose source is exactly `bytes` long (the body padded), with a marker at the body's start and end */
function message(n, { bytes = 10 * 1024, date = NOW - DAY } = {}) {
  const fields = { from: `k${n}@example.invalid`, to: 'en@example.invalid', subject: `Levél ${n}`, messageId: `<sc${n}@x>`, date }
  const head = rawMessage({ ...fields, body: '' }).length
  const fill = Math.max(0, bytes - head - `ELEJE${n} `.length - ` VEGE${n}`.length)
  const body = `ELEJE${n} ${'x'.repeat(fill)} VEGE${n}`
  const source = rawMessage({ ...fields, body })
  return { ...fields, body, source }
}

function setup(t, { syncerOptions = {}, sealed = null, searchText = null } = {}) {
  const { db, index } = memoryIndex(t)
  const row = addAccount(db)
  const server = new FakeImapServer().addMailbox('INBOX')
  const storeDir = path.join(tempDir(t), 'store')
  const store = sealed || sealedStore(storeDir)
  const logs = []
  const manager = new SyncManager({
    store: { list: () => db.prepare('SELECT * FROM accounts ORDER BY id').all(), getRow: id => db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) },
    index,
    connect: () => server.connect(),
    sealed: store,
    searchText,
    log: l => logs.push(l),
    now: () => NOW,
    throttleMs: 5,
    syncerOptions: { retryDelaysMs: [30, 30], ...syncerOptions },
    idleOptions: { retryDelaysMs: [30], debounceMs: 10 },
  })
  onCleanup(t, () => manager.stopAll())
  const reader = new MessageReader({ index, sealed: store, withConnection: (id, fn) => manager.withConnection(id, fn), markSeenLater: (...args) => manager.markSeenLater(...args), log: l => logs.push(l) })
  const st = () => manager.status().find(s => s.accountId === row.id)
  const sync = async () => {
    if (!manager.active) manager.startAll()
    else manager.syncNow(row.id)
    const before = st() ? st().runsEnded : 0
    await until(() => st() && st().runsEnded > before && !st().busy && index.pendingCount(row.id) === 0)
  }
  const byUid = uid => index.getByUid(row.id, 'INBOX', uid)
  const fulls = () => server.fetchLog.filter(f => f.kind === 'full').length
  return { db, index, row, server, manager, reader, storeDir, store, logs, sync, byUid, fulls }
}

test('sync cache: a 10 KB new message is stored by the sync, sealed; the open needs no download', async t => {
  const s = setup(t)
  const m = message(1)
  const uid = s.server.addMessage('INBOX', m)
  await s.sync()
  const row = s.byUid(uid)
  assert.equal(row.store_path, `${s.row.id}/${row.id}.eml`)
  assert.deepEqual(s.store.read(row.store_path), m.source, 'the whole source, byte for byte')
  const raw = fs.readFileSync(path.join(s.storeDir, row.store_path))
  assert.equal(raw.includes(Buffer.from('ELEJE1')) || raw.includes(Buffer.from('VEGE1')) || raw.includes(Buffer.from('Levél 1')), false, 'sealed: no plain text in the file')

  const before = s.fulls()
  const view = await s.reader.open(row.id)
  assert.equal(s.fulls(), before, 'no fetchOne')
  assert.match(view.text, /VEGE1/)
  assert.match(s.logs.filter(l => l.startsWith('open ')).at(-1), /cached=yes seen=bg /)
})

test('sync cache: a 300 KB message (cut by the body fetch) is not stored; the open downloads the whole of it', async t => {
  const s = setup(t)
  const m = message(2, { bytes: 300 * 1024 })
  assert.ok(m.source.length > BODY_FETCH_BYTES)
  const uid = s.server.addMessage('INBOX', m)
  await s.sync()
  assert.equal(s.byUid(uid).store_path, null)
  assert.equal(s.byUid(uid).body_state, 1, 'its text is indexed from the cut source, as before')
  const before = s.fulls()
  const view = await s.reader.open(s.byUid(uid).id)
  assert.equal(s.fulls(), before + 1, 'downloaded on open')
  assert.match(view.text, /VEGE2/, 'the whole message')
  assert.deepEqual(s.store.read(s.byUid(uid).store_path), m.source, 'the open stored the whole one')
})

test('sync cache: a size the server reports otherwise, and a message older than the cache days, are not stored', async t => {
  const s = setup(t)
  const odd = s.server.addMessage('INBOX', message(3))
  s.server.mailboxes.get('INBOX').messages.get(odd).size += 1 // RFC822.SIZE says one byte more than came
  const short = s.server.addMessage('INBOX', message(4))
  s.server.mailboxes.get('INBOX').messages.get(short).size -= 1
  const old = s.server.addMessage('INBOX', message(5, { date: NOW - (SYNC_CACHE_DAYS + 1) * DAY }))
  const young = s.server.addMessage('INBOX', message(6, { date: NOW - (SYNC_CACHE_DAYS - 1) * DAY }))
  await s.sync()
  assert.equal(s.byUid(odd).store_path, null, 'size + 1')
  assert.equal(s.byUid(short).store_path, null, 'size - 1')
  assert.equal(s.byUid(old).store_path, null, `${SYNC_CACHE_DAYS + 1} days old`)
  assert.ok(s.byUid(young).store_path, `${SYNC_CACHE_DAYS - 1} days old`)
  for (const uid of [odd, short, old, young]) assert.equal(s.byUid(uid).body_state, 1)
})

test('sync cache: exactly the fetch limit is stored, one byte over is not', async t => {
  const limit = 4096
  const s = setup(t, { syncerOptions: { bodyFetchBytes: limit } })
  const at = s.server.addMessage('INBOX', message(7, { bytes: limit }))
  const over = s.server.addMessage('INBOX', message(8, { bytes: limit + 1 }))
  assert.equal(s.server.mailboxes.get('INBOX').messages.get(at).source.length, limit)
  await s.sync()
  assert.ok(s.byUid(at).store_path)
  assert.equal(s.byUid(over).store_path, null)
})

test('sync cache: a message deleted on the server loses its file with the next sync', async t => {
  const s = setup(t)
  const uid = s.server.addMessage('INBOX', message(9))
  await s.sync()
  const file = path.join(s.storeDir, s.byUid(uid).store_path)
  assert.ok(fs.existsSync(file))
  s.server.deleteMessage('INBOX', uid)
  await s.sync()
  await until(() => !s.byUid(uid))
  assert.equal(fs.existsSync(file), false)
})

test('sync cache: a failed store write leaves the row without a file, the sync goes on, one log line per code', async t => {
  const dir = tempDir(t)
  const real = sealedStore(dir)
  const failing = Object.create(real)
  failing.writeCacheAsync = async () => {
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
  }
  const s = setup(t, { sealed: failing })
  const a = s.server.addMessage('INBOX', message(10))
  const b = s.server.addMessage('INBOX', message(11))
  await s.sync()
  assert.equal(s.byUid(a).store_path, null)
  assert.equal(s.byUid(b).store_path, null)
  assert.equal(s.byUid(a).body_state, 1, 'indexed all the same')
  assert.equal(s.manager.status()[0].errorCode, null)
  assert.deepEqual(s.logs.filter(l => l.includes('not stored')), [`account ${s.row.id}: a synced message not stored (ENOSPC)`])
})

test('sync cache: the refiner gets the stored file by its path (local), the cut source by its bytes', async t => {
  const items = []
  const searchText = { refineMany: async list => void items.push(...list), refine: async () => {} }
  const s = setup(t, { searchText })
  const small = s.server.addMessage('INBOX', message(12))
  const big = s.server.addMessage('INBOX', message(13, { bytes: 300 * 1024 }))
  await s.sync()
  const bySmall = items.find(i => i.id === s.byUid(small).id)
  const byBig = items.find(i => i.id === s.byUid(big).id)
  assert.deepEqual(bySmall, { id: s.byUid(small).id, accountId: s.row.id, local: true, storePath: s.byUid(small).store_path })
  assert.equal(byBig.local, false)
  assert.ok(Buffer.isBuffer(byBig.source) && byBig.source.length === BODY_FETCH_BYTES)
})

test('sync cache: the sync writes with writeCacheAsync (no fsync), never with the fsyncing write()', async t => {
  const dir = tempDir(t)
  const real = sealedStore(dir)
  const calls = { write: 0, cache: 0 }
  const spy = Object.create(real)
  spy.write = (...args) => (calls.write++, real.write(...args))
  spy.writeCacheAsync = (...args) => (calls.cache++, real.writeCacheAsync(...args))
  const s = setup(t, { sealed: spy })
  const a = s.server.addMessage('INBOX', message(14))
  const b = s.server.addMessage('INBOX', message(15))
  await s.sync()
  assert.deepEqual(calls, { write: 0, cache: 2 })
  for (const uid of [a, b]) assert.deepEqual(real.read(s.byUid(uid).store_path), s.server.mailboxes.get('INBOX').messages.get(uid).source)
  // the file is whole and atomic: no temporary file is left next to it
  const left = fs.readdirSync(path.join(dir, String(s.row.id)))
  assert.deepEqual(left.filter(f => f.endsWith('.tmp')), [])
})

test('sync cache: a file written for a row stored meanwhile (opened) keeps that path; for a row gone it goes', async () => {
  const calls = []
  const rows = new Map([[1, { id: 1, store_path: '7/1.eml' }], [2, { id: 2, store_path: null }]])
  const ctx = {
    index: { get: id => rows.get(id), setStorePath: (id, rel) => calls.push(['path', id, rel]) },
    sealed: { remove: rel => calls.push(['remove', rel]) },
  }
  const slice = [{ id: 1, storeRel: '7/1.eml' }, { id: 2, storeRel: '7/2.eml' }, { id: 3, storeRel: '7/3.eml' }, { id: 4 }]
  Syncer.prototype._storeSources.call(ctx, slice)
  assert.deepEqual(calls, [['path', 2, '7/2.eml'], ['remove', '7/3.eml']])
  assert.equal(slice[1].storePath, '7/2.eml')
  assert.equal(slice[0].storePath, undefined, 'the reader\'s path stays, nothing more for the refiner')
  assert.ok(slice.every(r => !r.storeRel))
  // the write side: a row stored meanwhile or gone gets no file
  const written = []
  const wctx = {
    index: { get: id => rows.get(id) },
    sealed: { writeCacheAsync: async rel => written.push(rel) },
    cacheErrors: new Set(),
    log: () => {},
    _checkStopped: () => {},
  }
  const results = [{ id: 1, cache: Buffer.from('a') }, { id: 2, cache: Buffer.from('b') }, { id: 3, cache: Buffer.from('c') }]
  await Syncer.prototype._writeSources.call(wctx, results, 7)
  assert.deepEqual(written, ['7/2.eml'])
  assert.deepEqual(results.map(r => r.storeRel), [undefined, '7/2.eml', undefined])
  assert.ok(results.every(r => r.cache === null), 'the bytes are let go')
})
