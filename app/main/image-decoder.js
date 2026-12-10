// SPDX-License-Identifier: GPL-3.0-or-later
// "Kép másolása" for the image types Electron's nativeImage does not decode (GIF, WebP, BMP, ICO; measured: it gives an
// empty image for them). The decoding runs in a hidden window of its own, not in the app's page: no preload (no bridge),
// no Node, sandboxed, in a partition of its own that is not kept on disk and whose every request is cancelled except
// the data: URLs of its own document and image, so the image's bytes cannot reach anything. The image goes in as a
// data: URL baked into a fixed function as JSON (never concatenated into code), its first frame is drawn on a canvas,
// and a PNG data: URL comes back; the main process checks that PNG (prefix, it decodes, its size is the header's)
// before anything reaches the clipboard. One decoding at a time, a time limit, the window closed after a while idle,
// and at once on lock and quit. The Electron parts come in, so a test passes its own.

export const DECODE_TIMEOUT_MS = 5_000
export const DECODER_IDLE_MS = 30_000
export const DECODER_PARTITION = 'image-decode' // no "persist:": memory only

// the decoder's own document: nothing but images from data: may load in it; the decoding comes by executeJavaScript
export const DECODER_DOC = `data:text/html;charset=utf-8,${encodeURIComponent(
  '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:"><title>decode</title>',
)}`

const MIME = Object.freeze({ gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon', png: 'image/png', jpeg: 'image/jpeg' })

/** The fixed decoding function with the image's data: URL as a JSON literal: its first frame as a PNG data: URL. */
export function decodeScript(dataUrl) {
  return `(async (src) => {
  const img = new Image()
  img.src = src
  await img.decode()
  const canvas = document.createElement('canvas')
  canvas.width = img.naturalWidth
  canvas.height = img.naturalHeight
  canvas.getContext('2d').drawImage(img, 0, 0)
  return canvas.toDataURL('image/png')
})(${JSON.stringify(dataUrl)})`
}

/** Only data: passes in the decoder's partition (its document and the image); everything else is cancelled. */
export function decoderRequestAllowed(url) {
  return typeof url === 'string' && /^data:/i.test(url)
}

/**
 * deps: BrowserWindow, session (Electron's), nativeImage, log, timers, timeoutMs, idleMs.
 * -> { decode(bytes, kind, size) -> Promise<{ ok: true, png } | { ok: false, error }>, stop(), alive() }
 * error: 'busy' (one at a time), 'timeout', 'failed' (the page could not decode it), 'bad_result' (no PNG, empty, or
 * another size than the header's).
 */
export function createImageDecoder({ BrowserWindow, session, nativeImage, log = () => {}, timers = globalThis, timeoutMs = DECODE_TIMEOUT_MS, idleMs = DECODER_IDLE_MS }) {
  let win = null
  let ready = null
  let busy = false
  let idleTimer = null
  let hardened = false

  const harden = ses => {
    if (hardened) return
    hardened = true
    ses.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !decoderRequestAllowed(details.url) }))
    ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
    ses.setPermissionCheckHandler(() => false)
  }

  const close = () => {
    if (idleTimer) timers.clearTimeout(idleTimer)
    idleTimer = null
    const w = win
    win = null
    ready = null
    if (w && !w.isDestroyed()) w.destroy()
  }

  const open = () => {
    if (win && !win.isDestroyed()) return ready
    const ses = session.fromPartition(DECODER_PARTITION)
    harden(ses)
    win = new BrowserWindow({
      show: false,
      skipTaskbar: true,
      width: 64,
      height: 64,
      webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, spellcheck: false, javascript: true },
    })
    const wc = win.webContents
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    wc.on('will-navigate', event => event.preventDefault())
    wc.on('will-attach-webview', event => event.preventDefault())
    ready = wc.loadURL(DECODER_DOC)
    return ready
  }

  const idleLater = () => {
    if (idleTimer) timers.clearTimeout(idleTimer)
    idleTimer = timers.setTimeout(() => {
      idleTimer = null
      close()
    }, idleMs)
    if (idleTimer && idleTimer.unref) idleTimer.unref()
  }

  async function decode(bytes, kind, size) {
    if (busy) return { ok: false, error: 'busy' }
    busy = true
    if (idleTimer) timers.clearTimeout(idleTimer)
    let timer = null
    try {
      const work = (async () => {
        await open()
        const src = `data:${MIME[kind] || 'application/octet-stream'};base64,${bytes.toString('base64')}`
        return win.webContents.executeJavaScript(decodeScript(src), false)
      })()
      const limit = new Promise(resolve => {
        timer = timers.setTimeout(() => resolve({ timeout: true }), timeoutMs)
      })
      let out
      try {
        out = await Promise.race([work, limit])
      } catch {
        return { ok: false, error: 'failed' }
      }
      if (out && out.timeout) {
        work.catch(() => {})
        close() // a decoding that does not end takes its window with it; the next one gets a new one
        return { ok: false, error: 'timeout' }
      }
      const prefix = 'data:image/png;base64,'
      if (typeof out !== 'string' || !out.startsWith(prefix)) return { ok: false, error: 'bad_result' }
      const png = Buffer.from(out.slice(prefix.length), 'base64')
      const img = nativeImage.createFromBuffer(png)
      if (img.isEmpty()) return { ok: false, error: 'bad_result' }
      const got = img.getSize()
      if (size && (got.width !== size.width || got.height !== size.height)) return { ok: false, error: 'bad_result' }
      return { ok: true, png }
    } finally {
      if (timer) timers.clearTimeout(timer)
      busy = false
      if (win) idleLater()
    }
  }

  return {
    decode,
    stop: close,
    alive: () => Boolean(win && !win.isDestroyed()),
  }
}
