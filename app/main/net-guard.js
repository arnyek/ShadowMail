// SPDX-License-Identifier: GPL-3.0-or-later
// Second line of defence for the message view: every http(s)/ws(s)/ftp request of the
// app's session is cancelled, except images from the hosts the user allowed with "Képek betöltése"
// for the message that is open right now. The first line is the frame's CSP and the sanitizer; this
// one also catches what they might miss (CSS url(), <link>, srcset). Every decision is logged
// (host only: query strings of tracking links are not written to disk).
//
// The one exception that is no image of the open message: "Kép mentése…" on a loaded external image downloads it once
// more (external-image.js). The main process puts that exact URL in a one-shot list just before (createOnceAllow); the
// first request for exactly that URL within ONCE_TTL_MS passes ('allow-once') and uses the entry up. Nothing else
// creates an entry (no IPC, no page): a second request, another URL, a redirect target are blocked as before.
//
// IMAP/SMTP run in the main process over Node sockets and are not affected.

const NETWORK = /^(https?|wss?|ftp):$/
export const ONCE_TTL_MS = 30_000

/**
 * The one-shot list: add(url) right before the main process's own request, take(url) in the guard; an entry passes
 * exactly one request for exactly that URL (string equality: another query, scheme or host is another URL) within
 * ttlMs, and expired entries are dropped.
 */
export function createOnceAllow({ now = () => Date.now(), ttlMs = ONCE_TTL_MS } = {}) {
  const entries = new Map() // url -> expiry
  const sweep = () => {
    const t = now()
    for (const [url, until] of entries) if (until <= t) entries.delete(url)
  }
  return {
    add(url) {
      sweep()
      entries.set(String(url), now() + ttlMs)
    },
    take(url) {
      sweep()
      if (!entries.has(url)) return false
      entries.delete(url)
      return true
    },
    size() {
      sweep()
      return entries.size
    },
  }
}

/**
 * -> 'pass' (not a network request: file:, mail-view:, cid-img:, data:, devtools...),
 *    'allow' (an image from an allowed host), 'allow-once' (an http(s) URL in the one-shot list, used up), 'block'.
 */
export function netDecision({ url, resourceType }, allowedHosts, once = null) {
  let u
  try {
    u = new URL(url)
  } catch {
    return 'block'
  }
  if (!NETWORK.test(u.protocol)) return 'pass'
  const isHttp = u.protocol === 'http:' || u.protocol === 'https:'
  if (isHttp && resourceType === 'image' && allowedHosts && allowedHosts.has(u.host.toLowerCase())) return 'allow'
  if (isHttp && once && once.take(url)) return 'allow-once'
  return 'block'
}

export function guardLogLine(decision, { url, resourceType }) {
  let where = '?'
  try {
    const u = new URL(url)
    where = `${u.protocol}//${u.host}`
  } catch {
    // keep '?'
  }
  return `${new Date().toISOString()} ${decision} ${resourceType || '-'} ${where}`
}

/**
 * @param ses           Electron Session
 * @param allowedHosts  () => Set<string> of host[:port], lower case
 * @param once          createOnceAllow() of the main process, or null
 * @param write         (line) => void, the net-guard log
 */
export function installNetGuard({ ses, allowedHosts, once = null, write = () => {} }) {
  ses.webRequest.onBeforeRequest((details, callback) => {
    const decision = netDecision(details, allowedHosts(), once)
    if (decision !== 'pass') write(guardLogLine(decision, details))
    callback({ cancel: decision === 'block' })
  })
}
