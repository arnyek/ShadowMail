// Find in the open message, the pure part: case- and accent-free matching, a word across inline formatting is one
// match, a block ends it, the 1000 cap, the marked DOM's text byte for byte the old one, a hostile query only ever text,
// the plain body's runs, and linear time (a ratio: 4x the input, at most 8x the time).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { clearOwnMarks, findMatches, foldQuery, foldText, markDom, markRuns, FIND_LIMIT } from '../app/renderer/src/find-marks.js'

const dom = new JSDOM('<!doctype html><html><body></body></html>')
const body = html => {
  const doc = dom.window.document.implementation.createHTMLDocument('')
  doc.body.innerHTML = html
  return doc.body
}
// the marked DOM with every mark taken out again (its children in its place)
const unmarked = root => {
  const copy = root.cloneNode(true)
  for (const m of [...copy.querySelectorAll('mark.smf')]) m.replaceWith(...m.childNodes)
  copy.normalize()
  return copy.innerHTML
}

test('fold and match: case and accents do not count, the place is in the original text', () => {
  assert.deepEqual(findMatches('A Kazán meg a KAZAN', 'kazan').matches, [{ start: 2, end: 7 }, { start: 14, end: 19 }])
  assert.deepEqual(findMatches('árvíztűrő tükörfúrógép', 'TUKORFURO').matches, [{ start: 10, end: 19 }])
  assert.deepEqual(findMatches('Kazán', 'kazán').matches.length, 1, 'an accented query too')
  // a decomposed source (e + combining acute) folds to the same
  assert.deepEqual(findMatches('café bar', 'cafe').matches, [{ start: 0, end: 4 }])
  // characters outside the BMP keep their place
  assert.deepEqual(findMatches('😀 Kazán 😀', 'kazan').matches, [{ start: 3, end: 8 }])
  assert.deepEqual(findMatches('x 😀😀 y', '😀').matches, [{ start: 2, end: 4 }, { start: 4, end: 6 }])
  // empty or only-marks query: nothing
  assert.deepEqual(findMatches('abc', '').matches, [])
  assert.deepEqual(findMatches('abc', '́').matches, [])
  // not overlapping, left to right
  assert.deepEqual(findMatches('aaaa', 'aa').matches, [{ start: 0, end: 2 }, { start: 2, end: 4 }])
  assert.equal(foldText('ÁRVÍZ').text, 'arviz')
})

test('white space as seen: a run of spaces, a no-break space, a line break or a tab is one space; the query trimmed', () => {
  // a no-break space, two spaces, a line break inside a paragraph: "kazán ház" finds each, the place in the source
  assert.deepEqual(findMatches('Kazán\u00a0Ház', 'kazán ház').matches, [{ start: 0, end: 9 }])
  assert.deepEqual(findMatches('x Kazán  Ház', 'kazán ház').matches, [{ start: 2, end: 12 }])
  assert.deepEqual(findMatches('Kedves Péter,\r\nköszönöm', 'péter, köszönöm').matches, [{ start: 7, end: 23 }])
  for (const sp of ['\t', '\u2003', '\u3000', '\u202f', ' \r\n \u00a0 ']) assert.equal(findMatches(`kazán${sp}ház`, 'kazan ház').matches.length, 1, JSON.stringify(sp))
  // the query's own white space the same way, its two ends cut
  assert.equal(findMatches('Kazán Ház', 'kazán\u00a0 \tház').matches.length, 1)
  assert.deepEqual(findMatches('a Kazán b', '  kazán  ').matches, [{ start: 2, end: 7 }])
  assert.equal(foldQuery('  Kazán \u00a0 Ház \r\n'), 'kazan haz')
  // a query of white space only is no query
  for (const q of [' ', '   ', '\u00a0', '\r\n\t', '\u3000']) {
    assert.equal(foldQuery(q), '', JSON.stringify(q))
    assert.deepEqual(findMatches('a b  c', q).matches, [], JSON.stringify(q))
  }
  // a space folded with a combining mark between is still one run; a zero-width no-break space is not white space
  assert.equal(foldText('a \u0301 b').text, 'a b')
  assert.equal(findMatches('ka\ufeffzan', 'ka zan').matches.length, 0)
  // no white space in the query: words do not run together across a space
  assert.equal(findMatches('kazán ház', 'kazánház').matches.length, 0)
})

test('a regex-like or markup-like query is plain text', () => {
  assert.deepEqual(findMatches('a.b a*b (x)', '.').matches, [{ start: 1, end: 2 }])
  assert.deepEqual(findMatches('a.b a*b (x)', '(x)').matches, [{ start: 8, end: 11 }])
  assert.deepEqual(findMatches('abc', '.*').matches, [])
})

test('markDom: a word across inline formatting is one match, a block or a line break ends it', () => {
  let root = body('<p>Ko<b>vács</b> Anna, <i>ko</i>vacs</p>')
  let r = markDom(root, 'kovacs')
  assert.deepEqual(r, { count: 2, capped: false })
  const marks = [...root.querySelectorAll('mark.smf')]
  assert.deepEqual(marks.map(m => [m.textContent, m.id]), [['Ko', 'smf-0'], ['vács', ''], ['ko', 'smf-1'], ['vacs', '']])
  assert.equal(marks[1].parentNode.tagName, 'B', 'the piece stays in its own formatting')
  for (const html of ['<p>Ko</p><p>vács</p>', 'Ko<br>vács', '<div>Ko</div>vács', '<table><tr><td>Ko</td><td>vács</td></tr></table>', '<ul><li>Ko</li><li>vács</li></ul>']) {
    r = markDom(body(html), 'kovacs')
    assert.equal(r.count, 0, html)
  }
  // a link's text is found, the link stays
  root = body('<p>Lásd <a href="https://example.invalid/x">a Kazán oldalt</a>.</p>')
  assert.equal(markDom(root, 'kazan').count, 1)
  assert.equal(root.querySelector('a mark.smf').textContent, 'Kazán')
  assert.equal(root.querySelector('a').getAttribute('href'), 'https://example.invalid/x')
})

test('markDom: the text is byte for byte the old one once the marks are taken out; style text is never found', () => {
  const html = '<style>p { color: red } .kazan {}</style><p>Első <b>kazán</b> és <span style="x">KAZÁN</span>, kazán<i>kazán</i></p><p>&lt;b&gt;kazan&lt;/b&gt; &amp; ok</p>'
  const root = body(html)
  const before = root.innerHTML
  const r = markDom(root, 'kazan')
  assert.equal(r.count, 5)
  assert.equal(root.querySelector('style').textContent, 'p { color: red } .kazan {}', 'no mark in the style')
  assert.equal(unmarked(root), before)
  // the ids: each match once, in order
  assert.deepEqual([...root.querySelectorAll('mark[id]')].map(m => m.id), ['smf-0', 'smf-1', 'smf-2', 'smf-3', 'smf-4'])
})

test('markDom: white space as seen across nodes; a text node of white space only never gets a mark', () => {
  let root = body('<p>Kazán&nbsp;Ház Kft.</p><p>Kedves Péter,\r\nköszönöm a levelet.</p><p>Kazán  Ház dupla</p>')
  assert.equal(markDom(root, 'kazán ház').count, 2)
  assert.deepEqual([...root.querySelectorAll('mark.smf')].map(m => m.textContent), ['Kazán\u00a0Ház', 'Kazán  Ház'])
  root = body('<p>Kedves Péter,\r\nköszönöm a levelet.</p>')
  assert.equal(markDom(root, 'péter, köszönöm').count, 1)
  // a match through a node of spaces only: the two words marked, the spaces' node not
  root = body('<p>Kazán<b> \u00a0 </b>Ház</p>')
  assert.equal(markDom(root, 'kazan ház').count, 1)
  assert.deepEqual([...root.querySelectorAll('mark.smf')].map(m => [m.textContent, m.id]), [['Kazán', 'smf-0'], ['Ház', '']])
  assert.equal(root.querySelector('b').innerHTML, ' &nbsp; ')
  // the white space between table rows: a space query is no search, nothing marked; a word in a cell only in its cell
  const table = '<table>\r\n  <tbody>\r\n    <tr>\r\n      <td>Egy</td>\r\n      <td>Ketto</td>\r\n    </tr>\r\n  </tbody>\r\n</table>\r\n<p>Harom negy</p>'
  for (const q of [' ', '  ', '\u00a0']) {
    root = body(table)
    assert.deepEqual(markDom(root, q), { count: 0, capped: false }, JSON.stringify(q))
    assert.equal(root.querySelectorAll('mark').length, 0)
  }
  root = body(table)
  assert.equal(markDom(root, 'ketto').count, 1)
  assert.deepEqual([...root.querySelectorAll('mark.smf')].map(m => m.parentNode.tagName), ['TD'])
  for (const m of root.querySelectorAll('mark')) assert.ok(!['TABLE', 'TBODY', 'TR'].includes(m.parentNode.tagName))
})

test('markDom: the message\'s own smf- ids and smf / smf-off classes go first; the frame\'s #smf-<n> names the match', () => {
  const root = body('<p id="smf-0">a level sajat bekezdese</p><p id="smf-x" class="smf keep">b</p><mark class="smf-off">c</mark><p id="other-smf-1">celszo</p>')
  assert.equal(markDom(root, 'celszo').count, 1)
  const named = [...root.querySelectorAll('[id^="smf-"]')]
  assert.deepEqual(named.map(e => [e.tagName, e.id, e.textContent]), [['MARK', 'smf-0', 'celszo']], 'only the match has an smf- id')
  assert.deepEqual([...root.querySelectorAll('.smf, .smf-off')].map(e => e.textContent), ['celszo'], 'only the match has the class')
  assert.equal(root.querySelector('p.keep').className, 'keep', 'other classes stay')
  assert.ok(root.querySelector('#other-smf-1'), 'an id not starting "smf-" stays')
  // without a query (also a query of spaces) the names go all the same
  for (const q of ['', '  ']) {
    const r = body('<p id="smf-3">x</p><mark class="smf">y</mark>')
    assert.deepEqual(markDom(r, q), { count: 0, capped: false })
    assert.equal(r.innerHTML, '<p>x</p><mark class="">y</mark>')
  }
  const r = body('<span id="smf-0" class="smf-off smf">z</span>')
  clearOwnMarks(r)
  assert.equal(r.querySelectorAll('[id], .smf, .smf-off').length, 0)
})

test('markDom: a hostile query is only ever text, nothing is parsed from it', () => {
  const root = body('<p>a &lt;img src=x onerror=alert(1)&gt; b &lt;/mark&gt; c</p>')
  const imgs = root.querySelectorAll('img').length
  let r = markDom(root, '<img src=x onerror=alert(1)>')
  assert.equal(r.count, 1)
  assert.equal(root.querySelectorAll('img').length, imgs, 'no element made from the query')
  assert.equal(root.querySelector('mark.smf').textContent, '<img src=x onerror=alert(1)>')
  // marked again: the first query's mark counts as the message's own now (its class goes), the new one is marked
  r = markDom(root, '</mark>')
  assert.equal(r.count, 1)
  assert.equal(root.querySelectorAll('mark').length, 2)
  assert.equal(root.querySelector('mark.smf').textContent, '</mark>')
  // regex characters
  assert.equal(markDom(body('<p>a.b a*b</p>'), '.*').count, 0)
  assert.equal(markDom(body('<p>(x) [y]</p>'), '[y]').count, 1)
})

test('markDom: at most 1000 marks; more says capped, exactly 1000 does not', () => {
  let root = body(`<p>${'kazán '.repeat(1500)}</p>`)
  assert.deepEqual(markDom(root, 'kazan'), { count: FIND_LIMIT, capped: true })
  assert.equal(root.querySelectorAll('mark.smf').length, FIND_LIMIT)
  root = body(`<p>${'kazán '.repeat(1000)}</p>`)
  assert.deepEqual(markDom(root, 'kazan'), { count: 1000, capped: false })
  // the cap reached in one block, more in a later block
  root = body(`<p>${'kazán '.repeat(1000)}</p><p>kazán</p>`)
  assert.deepEqual(markDom(root, 'kazan'), { count: 1000, capped: true })
  root = body(`<p>${'kazán '.repeat(1000)}</p><p>semmi</p>`)
  assert.deepEqual(markDom(root, 'kazan'), { count: 1000, capped: false })
})

test('markDom: a deep tree does not overflow the stack', () => {
  const depth = 20_000
  const root = body(`${'<span>'.repeat(depth)}kazán${'</span>'.repeat(depth)}`)
  assert.equal(markDom(root, 'kazan').count, 1)
})

test('markRuns: the plain body\'s runs cut at the matches, across blocks and links', () => {
  const blocks = [[{ text: 'Szia Kaz' }], [{ text: 'án, lásd ' }, { text: 'www.kazan.example', href: 'https://www.kazan.example' }, { text: ' ok' }]]
  const text = blocks.flat().map(r => r.text).join('')
  const { matches } = findMatches(text, 'kazan')
  assert.equal(matches.length, 2)
  const out = markRuns(blocks, matches)
  assert.deepEqual(out, [
    [{ text: 'Szia ' }, { text: 'Kaz', mark: 0, first: true }],
    [{ text: 'án', mark: 0, first: false }, { text: ', lásd ' }, { text: 'www.', href: 'https://www.kazan.example' }, { text: 'kazan', href: 'https://www.kazan.example', mark: 1, first: true }, { text: '.example', href: 'https://www.kazan.example' }, { text: ' ok' }],
  ])
  // the text is the same
  assert.equal(out.flat().map(r => r.text).join(''), text)
  assert.equal(markRuns(blocks, []), blocks, 'no match: the same runs')
})

// best of 3 runs (the noise is the minimum's), in ms
const best = fn => {
  let min = Infinity
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now()
    fn()
    min = Math.min(min, performance.now() - t0)
  }
  return min
}

test('linear: 4x the text (1 MB, 2000 blocks) takes at most 8x the time', () => {
  const para = k => `<p>Első bekezdés ${k}: a <b>kazán</b> és a <i>KAZÁN</i> szöveg, árvíztűrő tükörfúrógép ${'lorem ipsum dolor sit amet '.repeat(16)}</p>`
  const html = n => Array.from({ length: n }, (_, k) => para(k)).join('')
  const big = html(2000)
  const small = html(500)
  assert.ok(big.length > 1_000_000, `${big.length} characters`)
  const run = h => () => markDom(body(h), 'kazan', Infinity)
  const tSmall = best(run(small))
  const tBig = best(run(big))
  if (tSmall >= 20) assert.ok(tBig / tSmall <= 8, `markDom 500 -> 2000 blocks: ${tSmall.toFixed(1)} -> ${tBig.toFixed(1)} ms`)
  // the matcher alone on a 1 MiB string, a query that almost matches everywhere
  const s = n => 'aaaaaaaaab'.repeat(n)
  const q = 'aaaaaaaaaa'
  const fSmall = best(() => findMatches(s(26_214), q))
  const fBig = best(() => findMatches(s(104_857), q))
  if (fSmall >= 20) assert.ok(fBig / fSmall <= 8, `findMatches 256 KiB -> 1 MiB: ${fSmall.toFixed(1)} -> ${fBig.toFixed(1)} ms`)
  // white space: a long run in one text node before many matches (each match's node checked for white space once)
  const ws = n => `<p>${' \u00a0\r\n'.repeat(n)}${'kazán '.repeat(n / 40)}</p>`
  const wSmall = best(() => markDom(body(ws(65_536)), 'kazan', Infinity))
  const wBig = best(() => markDom(body(ws(262_144)), 'kazan', Infinity))
  if (wSmall >= 20) assert.ok(wBig / wSmall <= 8, `markDom white space 256 KiB -> 1 MiB: ${wSmall.toFixed(1)} -> ${wBig.toFixed(1)} ms`)
})
