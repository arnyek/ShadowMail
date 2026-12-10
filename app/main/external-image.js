// SPDX-License-Identifier: GPL-3.0-or-later
// "Kép mentése…" on a loaded external image: its bytes are nowhere here (the HTTP cache is off), so the main process
// downloads that one URL once more, which the user chose knowingly (the sender's server sees a second request). The
// request is as bare as it can be: no cookies, no Referer, no cache, no redirect followed (a redirect target is another
// URL the net guard has no entry for), a time limit, and a size limit checked before and while the body is read. The
// type comes from the bytes, never from Content-Type. No Electron import: the fetch comes in (main.js: net.fetch, after
// the net guard's one-shot entry for exactly this URL).
import path from 'node:path'
import { IMAGE_MAX_BYTES, imageKindOf } from './message-image.js'

export const DOWNLOAD_TIMEOUT_MS = 30_000

/** The codes a download ends with when it brings no image. */
export const DOWNLOAD_ERRORS = Object.freeze(['redirect', 'http_status', 'too_large', 'timeout', 'not_image', 'network'])

/** The base name offered for an external image: the last segment of the URL's path, %-decoded; '' without one. */
export function externalImageName(url) {
  let last = ''
  try {
    last = new URL(url).pathname.split('/').pop() || ''
  } catch {
    return ''
  }
  try {
    last = decodeURIComponent(last)
  } catch {
    // a broken %-sequence: as written
  }
  return path.basename(last.replace(/\\/g, '/'))
}

/**
 * -> { ok: true, bytes, kind } | { ok: false, error } (one of DOWNLOAD_ERRORS). fetch(url, init) is a WHATWG fetch;
 * the body is read as a stream and cut at maxBytes.
 */
export async function downloadImage(url, { fetch, maxBytes = IMAGE_MAX_BYTES, timeoutMs = DOWNLOAD_TIMEOUT_MS, timers = globalThis } = {}) {
  const ctrl = new AbortController()
  let timedOut = false
  const timer = timers.setTimeout(() => {
    timedOut = true
    ctrl.abort()
  }, timeoutMs)
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: ctrl.signal,
    })
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) return { ok: false, error: 'redirect' }
    if (res.status < 200 || res.status > 299) return { ok: false, error: 'http_status' }
    const length = Number(res.headers && res.headers.get ? res.headers.get('content-length') : NaN)
    if (Number.isFinite(length) && length > maxBytes) {
      ctrl.abort()
      return { ok: false, error: 'too_large' }
    }
    const chunks = []
    let size = 0
    if (res.body && res.body.getReader) {
      const reader = res.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > maxBytes) {
          ctrl.abort()
          reader.cancel().catch(() => {})
          return { ok: false, error: 'too_large' }
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
      }
    } else {
      const all = Buffer.from(await res.arrayBuffer())
      if (all.length > maxBytes) return { ok: false, error: 'too_large' }
      chunks.push(all)
      size = all.length
    }
    const bytes = Buffer.concat(chunks, size)
    const kind = imageKindOf(bytes)
    if (!kind) return { ok: false, error: 'not_image' }
    return { ok: true, bytes, kind }
  } catch (err) {
    if (timedOut) return { ok: false, error: 'timeout' }
    // measured (Electron 45 net.fetch): a redirect with redirect 'manual' is not answered with a 3xx response but thrown
    // as "Redirect was cancelled" (the target is not requested); the WHATWG fetch answers 'opaqueredirect' (above)
    return { ok: false, error: /redirect/i.test(String(err && err.message)) ? 'redirect' : 'network' }
  } finally {
    timers.clearTimeout(timer)
  }
}
