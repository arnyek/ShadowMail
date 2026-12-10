// SPDX-License-Identifier: GPL-3.0-or-later
// "Kép mentése…" and "Kép másolása" of the message's right-click menu, done in the main process on an image that
// message-image.js resolved (the page sends only the menu token and the item). Electron's parts come in, so a test
// passes its own. The clipboard is written only with a PNG that decoded: a failed copy leaves the user's clipboard as
// it was. A loaded external image is downloaded once more before its save dialog (download: main.js, the net guard's
// one-shot entry + external-image.js), one at a time. The log has the type and the size or an error code: never a file
// name, a URL, a cid or a host.
import { noRecent } from './dialog-options.js'
import { saveMarked as defaultSaveMarked } from './motw.js'
import { copyable, decodedHere, imageFileName, imageSizeOf } from './message-image.js'
import { externalImageName } from './external-image.js'
import { errCode } from '../../core/log-safe.js'

/**
 * deps: dialog, clipboard (Electron 45: write / has are asynchronous), ClipboardItem, nativeImage, getWindow() (the
 * main window or null), fileFallback() (the base name without a part name, t.imageFileFallback), log,
 * saveMarked (motw.js), download(url) -> { ok, bytes, kind } | { ok: false, error } (an external image, once),
 * decoder (image-decoder.js: GIF / WebP / BMP / ICO to PNG in its own window).
 */
export function createImageActions({ dialog, clipboard, ClipboardItem, nativeImage, getWindow, fileFallback, log = () => {}, saveMarked = defaultSaveMarked, download = async () => ({ ok: false, error: 'network' }), decoder = null }) {
  let downloading = false

  /** The save dialog of the main process, then the bytes as they are, marked as from the internet. */
  async function saveBytes({ name, kind, bytes }, what) {
    try {
      const win = getWindow()
      const opts = { defaultPath: imageFileName(name, kind, fileFallback()) }
      const res = win ? await dialog.showSaveDialog(win, noRecent(opts)) : await dialog.showSaveDialog(noRecent(opts))
      if (res.canceled || !res.filePath) return 'canceled'
      saveMarked({ filePath: res.filePath, content: bytes, log })
      log(`image saved (${what}${kind}, ${bytes.length} bytes)`)
      return 'saved'
    } catch (err) {
      log(`image save failed (${what}${errCode(err)})`)
      return 'failed'
    }
  }

  /**
   * An image of the message: its own bytes. A loaded external one: downloaded first, then the dialog; a cancel drops
   * the bytes. One external save at a time: a second one before the first's dialog closed is 'busy' and sends nothing.
   * -> 'saved' | 'canceled' | 'failed' | 'busy' | a download error code
   */
  async function saveImage(img) {
    if (img.source !== 'web') return saveBytes(img, '')
    if (downloading) {
      log('image save failed (external, busy)')
      return 'busy'
    }
    downloading = true // until the dialog is done too
    try {
      let got
      try {
        got = await download(img.url)
      } catch (err) {
        got = { ok: false, error: 'network' }
        log(`image download failed (${errCode(err)})`)
      }
      if (!got.ok) {
        log(`image save failed (external, ${got.error})`)
        return got.error
      }
      return await saveBytes({ name: externalImageName(img.url), kind: got.kind, bytes: got.bytes }, 'external, ')
    } finally {
      downloading = false
    }
  }

  /** The decoded PNG on the clipboard, or nothing: the clipboard is never emptied first. */
  async function writePng(png, what) {
    try {
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })])
      if (!(await clipboard.has('image/png'))) {
        log('image copy failed (empty)')
        return 'failed'
      }
      log(`image copied (${what})`)
      return 'copied'
    } catch (err) {
      log(`image copy failed (${errCode(err)})`)
      return 'failed'
    }
  }

  /**
   * Bytes of a known type, of at most COPY_MAX_PIXELS by the header: a PNG / JPEG decoded here, the others by the
   * decoder window; its PNG on the clipboard. -> 'copied' | 'failed'
   */
  async function copyBytes(img, prefix) {
    if (!copyable(img)) {
      log(`image copy failed (${prefix}not_copyable)`)
      return 'failed'
    }
    if (decodedHere(img.kind)) {
      let decoded
      try {
        decoded = nativeImage.createFromBuffer(img.bytes)
      } catch (err) {
        log(`image copy failed (${prefix}${errCode(err)})`)
        return 'failed'
      }
      if (decoded.isEmpty()) {
        log(`image copy failed (${prefix}not_decodable)`)
        return 'failed'
      }
      return writePng(decoded.toPNG(), `${prefix}${img.kind}`)
    }
    if (!decoder) {
      log(`image copy failed (${prefix}decode_unavailable)`)
      return 'failed'
    }
    const out = await decoder.decode(img.bytes, img.kind, imageSizeOf(img.bytes, img.kind))
    if (!out.ok) {
      log(`image copy failed (${prefix}decode_${out.error})`)
      return 'failed'
    }
    return writePng(out.png, `${prefix}${img.kind}, decoded`)
  }

  /**
   * "Kép másolása": the message's own bytes, or a loaded external image downloaded first (the same one-at-a-time rule
   * as its save). -> 'copied' | 'failed' | 'busy' | a download error code
   */
  async function copyImage(img) {
    if (img.source !== 'web') return copyBytes(img, '')
    if (downloading) {
      log('image copy failed (external, busy)')
      return 'busy'
    }
    downloading = true
    try {
      let got
      try {
        got = await download(img.url)
      } catch (err) {
        got = { ok: false, error: 'network' }
        log(`image download failed (${errCode(err)})`)
      }
      if (!got.ok) {
        log(`image copy failed (external, ${got.error})`)
        return got.error
      }
      return await copyBytes({ source: 'downloaded', kind: got.kind, bytes: got.bytes }, 'external, ')
    } finally {
      downloading = false
    }
  }

  return { saveImage, copyImage }
}
