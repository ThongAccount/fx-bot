// The bundle check that caught the dead window: a helper was deleted while
// its call stayed, the build passed, and the window died at run time with
// "useLandOnMainBot is not defined". These tests pin the checker itself:
// it must flag a called name that is defined nowhere, and must not flag
// names that are defined in the file or are known globals.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findUndefinedNames } from '../scripts/check-bundle-free-ids.mjs'

function withBundle(code, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'fx-bundle-'))
  try {
    mkdirSync(join(dir, 'assets'))
    writeFileSync(join(dir, 'assets', 'index.js'), code)
    return fn(findUndefinedNames(dir))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('bundle check flags a called name that is defined nowhere', () => {
  withBundle('export function A(r, a) { useLandOnMainBot(r, a) }', (problems) => {
    assert.equal(problems.length, 1)
    assert.match(problems[0], /useLandOnMainBot/)
  })
})

test('bundle check passes a name defined in the same file', () => {
  withBundle('function useLandOnMainBot(r) { return r } export function A(r) { useLandOnMainBot(r) }', (problems) => {
    assert.deepEqual(problems, [])
  })
})

test('bundle check passes known globals and member calls', () => {
  withBundle('export function A(x) { return setTimeout(() => x.trim(), 0) }', (problems) => {
    assert.deepEqual(problems, [])
  })
})

test('the shipped sidebar defines the landing hooks it calls', async () => {
  const { readFile } = await import('node:fs/promises')
  const src = await readFile(new URL('../web/ds-bot/src/client/sidebar.js', import.meta.url), 'utf8')
  assert.match(src, /function useLandOnMainBot\(/)
  assert.match(src, /function useReportReady\(/)
  assert.match(src, /export function landingPlan\(/)
})
