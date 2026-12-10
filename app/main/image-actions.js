// SPDX-License-Identifier: GPL-3.0-or-later
// "Kép mentése…" and "Kép másolása" of the message's right-click menu, done in the main process on an image that
// message-image.js resolved (the page sends only the menu token and the item). Electron's parts come in, so a test
// passes its own. The clipboard is written only with a PNG that decoded: a failed copy leaves the user's clipboard as
// it was. A loaded external image is downloaded once more before its save dialog (download: main.js, the net guard's
// one-shot entry + external-image.js), one at a time. The log has the type and the size or an error code: never a file
// name, a URL, a cid or a host.
import { noRecent } from './dialog-options.js'
import { saveMarked as defaultSaveMarked } from './motw.js'
import { copyable, imageFileName } from './message-image.js'
import { externalImageName } from './external-image.js'
import { errCode } from '../../core/log-safe.js'

/**
 * deps: dialog, clipboard (Electron 45: write / has are asynchronous), ClipboardItem, nativeImage, getWindow() (the
 * main window or null), fileFallback() (the base name without a part name, t.imageFileFallback), log,
 * saveMarked (motw.js), download(url) -> { ok, bytes, kind } | { ok: false, error } (an external image, once).
 */
export function createImageActions({ dialog, clipboard, ClipboardItem, nativeImage, getWindow, fileFallback, log = () => {}, saveMarked = defaultSaveMarked, download = async () => ({ ok: false, error: 'network' }) }) {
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

  /** A PNG / JPEG of at most COPY_MAX_PIXELS (the size from its header first) decoded here, a PNG on the clipboard. */
  async function copyImage(img) {
    if (!copyable(img)) {
      log('image copy failed (not_copyable)')
      return 'failed'
    }
    try {
      const decoded = nativeImage.createFromBuffer(img.bytes)
      if (decoded.isEmpty()) {
        log('image copy failed (not_decodable)')
        return 'failed'
      }
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([decoded.toPNG()], { type: 'image/png' }) })])
      if (!(await clipboard.has('image/png'))) {
        log('image copy failed (empty)')
        return 'failed'
      }
      log(`image copied (${img.kind})`)
      return 'copied'
    } catch (err) {
      log(`image copy failed (${errCode(err)})`)
      return 'failed'
    }
  }

  return { saveImage, copyImage }
}
