import assert from 'node:assert/strict'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openData } from '../src/data.js'
import { createCompat } from '../src/dscompat.js'
import { HistoryRow } from '../web/ds-bot/src/client/memory-panel.js'

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fx-memhist-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const data = openData({ file: join(dir, 'bot.db') })
  data.createBot({ name: 'chief', instructions: 'You are chief.' })
  const compat = createCompat({ data, run: async function* () {}, workspaceDir: dir })
  t.after(() => data.close())
  return compat
}

test('history rows render with the epoch-millisecond time the backend sends', async (t) => {
  const compat = setup(t)
  await compat.rpc('memory-ask', { botId: 'chief', text: 'Remember that the deploy window is Friday' })
  await compat.rpc('memory-forget', { botId: 'chief', scope: 'own', topic: null, text: 'that the deploy window is Friday' })
  const { rows } = await compat.rpc('memory-history', { botId: 'chief' })
  assert.ok(rows.length >= 2)
  for (const row of rows) {
    // The server sends `time` as epoch milliseconds. Running it through Date.parse made
    // NaN, and Intl.RelativeTimeFormat then threw, which crashed the whole memory dialog.
    const html = renderToStaticMarkup(h(HistoryRow, { row, undo: async () => true, now: row.time + 3 * 3600 * 1000 }))
    assert.match(html, /Undo/)
    assert.match(html, /hours ago/)
  }
  const removed = rows.find((row) => row.op === 'remove')
  const html = renderToStaticMarkup(h(HistoryRow, { row: removed, undo: async () => true, now: Date.now() }))
  assert.match(html, /Removed: that the deploy window is Friday/)
})