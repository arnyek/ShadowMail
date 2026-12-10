// SPDX-License-Identifier: GPL-3.0-or-later
// \Seen of an opened message, set on the server in the background. No Electron import: the tests drive it with a fake
// IMAP client.
//
// Opening an unread IMAP message marks it read here at once and writes its row into pending_seen in the same
// transaction (MailIndex.markReadPending, migration 19): the table is the one list of what waits, and it outlives a
// lock, a quit and a crash. This sends it on the account's interactive connection: one STORE +FLAGS (\Seen) per folder,
// the folder, UID and UIDVALIDITY read from the rows at the time of the STORE (a renamed or moved message goes to its
// place now). A connection problem keeps the rows for the next open, the connection coming back or the account's next
// sync run (also after the next unlock). A changed UIDVALIDITY or a refused or void STORE drops them and makes the folder
// forget its HIGHESTMODSEQ, so the next full run compares every flag and the server's state comes back. A message marked
// unread here meanwhile is not sent. guard() names what the sync's flag check must not take back: the waiting rows, and
// for a sync whose flag answers came before the STORE, the ones stored since.

// kept: the rows wait for the connection (or the user, after a rejected login): every code of the connecting and login
// phase (core/accounts/probe.js classifyError), a TLS one too (a hotel network's TLS interception is no answer of the
// server). An unknown error drops the rows: its cause is not known, the server's state wins.
export const SEEN_RETRY_CODES = Object.freeze([
  'connection_lost',
  'connection_refused',
  'timeout',
  'host_not_found',
  'sync_stopped',
  'no_password',
  'auth_failed',
  'tls_certificate',
  'tls_mismatch',
  'starttls_unsupported',
  'auth_not_offered',
  'mailbox_in_use',
])
// a stored row is still guarded this long, for a sync whose flag answers were read before the STORE
export const SEEN_DONE_KEEP_MS = 10 * 60_000

const keyOf = (folder, uid) => `${folder}\n${uid}`
const isRead = flags => (flags || '').split(' ').includes('\\Seen')
const safeCode = code => (/^[a-z_]+$/.test(code) ? code : 'error')

export class SeenQueue {
  /**
   * @param index           MailIndex: pendingSeen, pendingSeenUids, clearPendingSeen, failPendingSeen
   * @param withConnection  (accountId, client => Promise) => Promise; SyncManager#withConnection (ActionError codes)
   * @param log             (line) => void: counts and codes only
   * @param clock           monotonic ms; the Syncer's guard calls pass a time of the same clock (performance.now())
   */
  constructor({ index, withConnection, log = () => {}, clock = () => performance.now() }) {
    this.index = index
    this.withConnection = withConnection
    this.log = log
    this.clock = clock
    this.accounts = new Map() // accountId -> { running, again, dropped, done: Map key -> time stored }
    this.logged = new Set() // the 'pending' codes logged already: each once
  }

  #state(accountId) {
    let s = this.accounts.get(accountId)
    if (!s) this.accounts.set(accountId, (s = { accountId, running: null, again: false, dropped: false, done: new Map() }))
    return s
  }

  /** Sends what waits in pending_seen (an open, the connection back, a sync run starting). Resolves when it stopped. */
  push(accountId) {
    const s = this.#state(accountId)
    if (s.running) {
      s.again = true
      return s.running
    }
    s.running = this.#drain(s).finally(() => {
      s.running = null
      if (s.again && !s.dropped) {
        s.again = false
        this.push(accountId)
      }
    })
    return s.running
  }

  async #drain(s) {
    while (!s.dropped) {
      const rows = this.index.pendingSeen(s.accountId)
      // marked unread here since the open (or no UID any more): the user's later choice wins, nothing to send
      const gone = rows.filter(r => !isRead(r.flags) || r.uid === null || r.uid === undefined).map(r => r.id)
      if (gone.length) this.index.clearPendingSeen(gone)
      const left = rows.filter(r => isRead(r.flags) && r.uid !== null && r.uid !== undefined)
      if (!left.length) return
      const first = left[0]
      const batch = left.filter(r => r.folder === first.folder)
      const validity = first.uidvalidity == null ? null : String(first.uidvalidity)
      let outcome
      try {
        outcome = await this.withConnection(s.accountId, async client => {
          const lock = await client.getMailboxLock(first.folder) // SELECT: read-write
          try {
            const server = client.mailbox && client.mailbox.uidValidity != null ? String(client.mailbox.uidValidity) : null
            // a new UIDVALIDITY: the UIDs may name other messages now
            if (validity && server && server !== validity) return 'stale'
            // +FLAGS: adds \Seen, no other flag is touched
            const ok = await client.messageFlagsAdd(batch.map(r => r.uid).join(','), ['\\Seen'], { uid: true })
            return ok === false ? 'server_refused' : 'ok'
          } finally {
            lock.release()
          }
        })
      } catch (err) {
        const code = (err && err.code) || 'unknown'
        if (SEEN_RETRY_CODES.includes(code)) {
          if (!this.logged.has(code)) {
            this.logged.add(code)
            this.log(`seen push: ${left.length} pending (${safeCode(code)})`)
          }
          return // the rows stay for a later trigger
        }
        outcome = code
      }
      if (s.dropped) return // locked meanwhile: nothing is written; a sent row goes again after the unlock (+FLAGS)
      const ids = batch.map(r => r.id)
      if (outcome === 'ok') {
        this.index.clearPendingSeen(ids)
        const at = this.clock()
        for (const r of batch) s.done.set(keyOf(r.folder, r.uid), at)
      } else {
        this.index.failPendingSeen(ids, s.accountId, first.folder)
        this.log(`seen push: ${batch.length} dropped (${safeCode(outcome)})`)
      }
    }
  }

  /**
   * The UIDs of `folder` whose local \Seen the sync must not take back: the waiting rows (pending_seen), and the ones
   * stored at or after `since` (the time the sync started reading the folder's flags; its answers may be older).
   */
  guard(accountId, folder, since) {
    const out = new Set(this.index.pendingSeenUids(accountId, folder))
    const s = this.accounts.get(accountId)
    if (s) {
      const now = this.clock()
      for (const [key, at] of s.done) {
        if (now - at > SEEN_DONE_KEEP_MS) {
          s.done.delete(key)
          continue
        }
        const cut = key.lastIndexOf('\n')
        if (at >= since && key.slice(0, cut) === folder) out.add(Number(key.slice(cut + 1)))
      }
    }
    return out.size ? out : null
  }

  /** the rows waiting for an account (tests, status) */
  pending(accountId) {
    return this.index.pendingSeen(accountId).map(({ id, folder, uid, uidvalidity }) => ({ id, folder, uid, uidvalidity }))
  }

  /** The account stopped (lock, re-save, removal): its sending stops and writes nothing more; the rows stay. */
  drop(accountId) {
    const s = this.accounts.get(accountId)
    if (!s) return
    s.dropped = true
    this.accounts.delete(accountId)
  }
}
