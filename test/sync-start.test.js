// A run asked with start() (the Refresh button, SyncManager.syncNow) while another run is going on must come right after
// that run, even when that run ends before start()'s 0 ms timer fires: the ending run's rescheduling cleared the timer,
// and the asked run waited for the interval (or, after a targeted run, a full refresh was lost). A rejected login still
// stops everything: the asked run does not log in again.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { memoryIndex, addAccount, DAY } from './helpers/fixtures.js'
import { FakeImapServer } from './helpers/fake-imap.js'
import { onCleanup } from './helpers/tmp.js'
import { Syncer } from '../core/imap/sync.js'

const NOW = Date.UTC(2026, 11, 8, 12, 0, 0)

// setTimeout is mocked (each test): the 0 ms timer of start() fires only on tick(), so a run ends before it for sure
function setup(t) {
  const { db, index } = memoryIndex(t)
  const account = addAccount(db)
  const server = new FakeImapServer().addMailbox('INBOX').addMailbox('Archive')
  server.addMessage('INBOX', { from: 'k@example.invalid', to: 'en@example.invalid', subject: 'a', messageId: '<a@x>', date: NOW - DAY, body: 'a' })
  const kinds = []
  const syncer = new Syncer({ account, index, connect: () => server.connect(), now: () => NOW, retryDelaysMs: [30], onRunEnd: s => kinds.push(s.kind) })
  onCleanup(t, () => syncer.stop())
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // the first run: start() and its timer, as the SyncManager does
  const begin = async () => {
    syncer.start()
    t.mock.timers.tick(0)
    await syncer.current
  }
  const settle = async () => {
    while (syncer.current) await syncer.current.catch(() => {})
  }
  return { server, syncer, kinds, begin, settle }
}

test('start() during a targeted run that ends before the 0 ms timer: the asked full run comes right after it', async t => {
  const s = setup(t)
  await s.begin()
  assert.deepEqual(s.kinds, ['full'])
  const targeted = s.syncer.request({ folders: ['INBOX'] }) // an IDLE change
  s.syncer.start() // the user's Refresh, while it runs
  await targeted // it ends before any timer fires (setTimeout is mocked)
  t.mock.timers.tick(0)
  await s.settle()
  assert.deepEqual(s.kinds, ['full', 'targeted', 'full'], 'the asked full run, at once (not at the interval)')
  // and then the account's interval as before: one more run only after it
  t.mock.timers.tick(5 * 60_000 - 1)
  await s.settle()
  assert.equal(s.kinds.length, 3)
  t.mock.timers.tick(1)
  await s.settle()
  assert.equal(s.kinds.length, 4)
})

test('start() during a full run that ends before the timer: one more full run right after it', async t => {
  const s = setup(t)
  await s.begin()
  const full = s.syncer.request()
  s.syncer.start()
  await full
  t.mock.timers.tick(0)
  await s.settle()
  assert.deepEqual(s.kinds, ['full', 'full', 'full'])
})

test('start() during a run that fails (network): the asked run still comes at once, not at the retry delay', async t => {
  const s = setup(t)
  await s.begin()
  s.server.down = true
  s.server.dropConnections()
  const failing = s.syncer.request().catch(err => err)
  s.syncer.start()
  await failing
  s.server.down = false
  t.mock.timers.tick(0)
  await s.settle()
  assert.equal(s.syncer.state.errorCode, null, 'the asked run went through')
  assert.equal(s.kinds.at(-1), 'full')
})

test('start() during a run that ends with a rejected login: the asked run does not log in again', async t => {
  const s = setup(t)
  await s.begin()
  s.server.dropConnections()
  s.server.rejectLogin = true
  const failing = s.syncer.request().catch(err => err)
  s.syncer.start()
  await failing
  const attempts = s.server.loginAttempts
  t.mock.timers.tick(10 * 60_000)
  await s.settle()
  assert.equal(s.server.loginAttempts, attempts, 'no login after the rejected one')
  // the user fixes the password and asks again: the run goes, and after it the account's interval as before
  s.server.rejectLogin = false
  await s.syncer.request()
  const runs = s.kinds.length
  t.mock.timers.tick(5 * 60_000)
  await s.settle()
  assert.equal(s.kinds.length, runs + 1, 'the interval is back (the cancelled asked run does not linger)')
})
