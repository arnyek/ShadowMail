// SPDX-License-Identifier: GPL-3.0-or-later
// Find in the open message: where a query matches, case and accents not counting ("kazan" finds "Kazán"), and any run
// of white space (a no-break space, a line break in the source, two spaces) one space, as the eye sees it. Pure: the
// text matching (foldText, findMatches) and the marking of a sanitized DOM (markDom: text nodes cut, <mark> elements
// put in with DOM calls; the query is never markup anywhere) or of a plain body's drawn runs (markRuns). Linear: one pass
// over the text, native indexOf for the query.

export const FIND_LIMIT = 1000 // at most this many matches are marked; more shows as "1000+"
export const FIND_DELAY_MS = 250 // the query runs this long after the last key

// the folded form of one character: decomposed, the combining marks off, lower case (ASCII on a fast path)
const foldCache = new Map()
function foldChar(ch) {
  const c = ch.charCodeAt(0)
  if (ch.length === 1 && c < 0x80) return c >= 65 && c <= 90 ? String.fromCharCode(c + 32) : ch
  let f = foldCache.get(ch)
  if (f === undefined) {
    f = ch.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    if (foldCache.size < 10_000) foldCache.set(ch, f)
  }
  return f
}

// white space as a page shows it: ASCII space, tab, CR, LF, VT, FF, the no-break space and the other Unicode spaces
function isSpace(c) {
  if (c < 0x80) return c === 32 || (c >= 9 && c <= 13)
  return c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000
}

/**
 * -> { text: the folded text, map: for each folded character the index of its source character }. A run of white space
 * is one ' ' (mapped to the run's first character).
 */
export function foldText(text) {
  const s = String(text ?? '')
  const parts = []
  const map = []
  let space = false // the last folded character is a space
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i)
    if (isSpace(cp)) {
      if (!space) {
        parts.push(' ')
        map.push(i)
        space = true
      }
      i++
      continue
    }
    const len = cp > 0xffff ? 2 : 1
    const f = foldChar(len === 1 ? s[i] : s.slice(i, i + 2))
    for (let k = 0; k < f.length; k++) map.push(i)
    if (f.length) space = false
    parts.push(f)
    i += len
  }
  return { text: parts.join(''), map }
}

/** the query as it is matched: folded, its white space at the two ends cut; an empty (only space or marks) query
 * matches nothing */
export function foldQuery(query) {
  const q = foldText(query).text
  let a = 0
  let b = q.length
  while (a < b && q[a] === ' ') a++
  while (b > a && q[b - 1] === ' ') b--
  return q.slice(a, b)
}

/** a text node of white space only (never marked: between table rows such a mark would be moved out of the table) */
function blank(s) {
  for (let i = 0; i < s.length; i++) if (!isSpace(s.charCodeAt(i))) return false
  return true
}

/**
 * Takes the message's own find names off (a sanitized copy; changed in place): an id starting "smf-" (the frame's
 * #smf-<n> would go to it, not to the match) and the classes smf / smf-off (they would look like a match).
 */
export function clearOwnMarks(root) {
  for (const el of root.querySelectorAll('[id^="smf-"]')) el.removeAttribute('id')
  for (const el of root.querySelectorAll('.smf, .smf-off')) el.classList.remove('smf', 'smf-off')
}

/**
 * The matches of `query` in `text`, left to right, not overlapping: [{ start, end }] (indexes into text), at most
 * `limit`; capped: there were more.
 */
export function findMatches(text, query, limit = FIND_LIMIT) {
  const q = foldQuery(query)
  if (!q) return { matches: [], capped: false }
  const s = String(text ?? '')
  const { text: hay, map } = foldText(s)
  const matches = []
  let pos = 0
  for (;;) {
    const p = hay.indexOf(q, pos)
    if (p === -1) break
    if (matches.length === limit) return { matches, capped: true }
    const first = map[p]
    const last = map[p + q.length - 1]
    matches.push({ start: first, end: last + (s.codePointAt(last) > 0xffff ? 2 : 1) })
    pos = p + q.length
  }
  return { matches, capped: false }
}

// elements a word runs through ("Ko<b>vács</b>" is one match); any other element ends a text run (a block, a cell,
// a line break), so a match never crosses a paragraph
const INLINE = new Set(['A', 'ABBR', 'ACRONYM', 'B', 'BDI', 'BDO', 'BIG', 'CITE', 'CODE', 'DATA', 'DEL', 'DFN', 'EM', 'FONT', 'I', 'IMG', 'INS', 'KBD', 'LABEL', 'MARK', 'NOBR', 'Q', 'RP', 'RT', 'RUBY', 'S', 'SAMP', 'SMALL', 'SPAN', 'STRIKE', 'STRONG', 'SUB', 'SUP', 'TIME', 'TT', 'U', 'VAR', 'WBR'])
// never shown text
const SKIP = new Set(['STYLE', 'SCRIPT', 'TEMPLATE', 'NOSCRIPT', 'TITLE', 'HEAD'])

/** the text runs of `root`: [[{ node, at }]] (at: where the node's text starts in its run), in document order */
function textRuns(root) {
  const runs = []
  let run = []
  let at = 0
  const flush = () => {
    if (run.length) runs.push(run)
    run = []
    at = 0
  }
  // an explicit stack (a deep mail must not overflow the call stack): [node, leaving]
  const stack = [[root, false]]
  while (stack.length) {
    const [node, leaving] = stack.pop()
    if (node.nodeType === 3) {
      if (node.data.length) {
        run.push({ node, at })
        at += node.data.length
      }
      continue
    }
    if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) continue
    const tag = node.nodeType === 1 ? node.tagName.toUpperCase() : ''
    if (SKIP.has(tag)) continue
    const block = node.nodeType === 1 && node !== root && !INLINE.has(tag)
    if (leaving) {
      if (block) flush()
      continue
    }
    if (block) flush()
    stack.push([node, true])
    for (let c = node.lastChild; c; c = c.previousSibling) stack.push([c, false])
  }
  flush()
  return runs
}

/**
 * Marks the matches of `query` in the DOM under `root` (a sanitized copy; changed in place): the message's own find
 * names off first (clearOwnMarks), then each match's text in <mark class="smf">, the first piece with id "smf-<n>"
 * (n from 0); a text node of white space only gets no mark. -> { count, capped }.
 */
export function markDom(root, query, limit = FIND_LIMIT) {
  clearOwnMarks(root)
  if (!foldQuery(query)) return { count: 0, capped: false }
  const doc = root.ownerDocument || root
  const cuts = new Map() // text node -> [{ from, to, n, first }]
  const blanks = new Map() // text node -> white space only
  let count = 0
  let capped = false
  for (const run of textRuns(root)) {
    if (count === limit) {
      capped = capped || findMatches(run.map(r => r.node.data).join(''), query, 1).matches.length > 0
      if (capped) break
      continue
    }
    const text = run.map(r => r.node.data).join('')
    const found = findMatches(text, query, limit - count)
    if (found.capped) capped = true
    let i = 0
    for (const m of found.matches) {
      const n = count++
      let first = true
      while (i < run.length && run[i].at + run[i].node.data.length <= m.start) i++
      for (let j = i; j < run.length && run[j].at < m.end; j++) {
        const { node, at } = run[j]
        const from = Math.max(m.start, at) - at
        const to = Math.min(m.end, at + node.data.length) - at
        if (to <= from) continue
        if (!blanks.has(node)) blanks.set(node, blank(node.data))
        if (blanks.get(node)) continue
        if (!cuts.has(node)) cuts.set(node, [])
        cuts.get(node).push({ from, to, n, first })
        first = false
      }
    }
    if (capped) break
  }
  for (const [node, list] of cuts) {
    // right to left: a cut keeps the offsets of the pieces before it
    let rest = node
    for (let k = list.length - 1; k >= 0; k--) {
      const { from, to, n, first } = list[k]
      if (to < rest.data.length) rest.splitText(to)
      const piece = from > 0 ? rest.splitText(from) : rest
      const mark = doc.createElement('mark')
      mark.className = 'smf'
      if (first) mark.id = `smf-${n}`
      piece.parentNode.insertBefore(mark, piece)
      mark.appendChild(piece)
    }
  }
  return { count, capped }
}

/**
 * A plain body's drawn runs ([[{ text, href? }]] per block, linkRuns' output) with the matches of the whole text cut out:
 * a run piece in a match gets `mark` (its number) and, on its first piece, `first`. The blocks are slices of the text in
 * order, so a match may span two blocks.
 */
export function markRuns(blocks, matches) {
  if (!matches.length) return blocks
  const out = []
  let offset = 0
  let k = 0
  for (const runs of blocks) {
    const marked = []
    for (const r of runs) {
      const end = offset + r.text.length
      let at = offset
      while (k < matches.length && matches[k].end <= at) k++
      let j = k
      while (at < end) {
        const m = matches[j]
        if (!m || m.start >= end) {
          marked.push({ ...r, text: r.text.slice(at - offset) })
          at = end
          break
        }
        if (m.start > at) {
          marked.push({ ...r, text: r.text.slice(at - offset, m.start - offset) })
          at = m.start
        }
        const to = Math.min(m.end, end)
        marked.push({ ...r, text: r.text.slice(at - offset, to - offset), mark: j, first: at === m.start })
        at = to
        if (m.end <= end) j++
      }
      k = j
      offset = end
    }
    out.push(marked)
  }
  return out
}
