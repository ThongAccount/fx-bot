import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import {
  cleanWebHost,
  hostFromArgv,
  isWildcardHost,
  primaryLanAddress,
  resolveWebHost,
  startupLines,
  WebHostError,
} from '../src/webhost.js'

const webEntry = fileURLToPath(new URL('../src/web.js', import.meta.url))

test('resolveWebHost takes the host from --host', () => {
  assert.deepEqual(resolveWebHost({ argv: ['--host', '0.0.0.0'], env: {} }), { host: '0.0.0.0', source: '--host' })
  assert.deepEqual(resolveWebHost({ argv: ['--host=192.168.1.5'], env: {} }), { host: '192.168.1.5', source: '--host' })
  assert.deepEqual(resolveWebHost({ argv: ['--host', '::1'], env: {} }), { host: '::1', source: '--host' })
  assert.deepEqual(resolveWebHost({ argv: ['--host', '[::1]'], env: {} }), { host: '::1', source: '--host' })
  assert.deepEqual(resolveWebHost({ argv: ['--host', 'localhost'], env: {} }), { host: '127.0.0.1', source: '--host' })
})

test('the flag wins over FX_WEB_HOST, and the default is loopback', () => {
  assert.deepEqual(
    resolveWebHost({ argv: ['--host', '0.0.0.0'], env: { FX_WEB_HOST: '127.0.0.1' } }),
    { host: '0.0.0.0', source: '--host' },
  )
  assert.deepEqual(
    resolveWebHost({ argv: [], env: { FX_WEB_HOST: '192.168.1.5' } }),
    { host: '192.168.1.5', source: 'FX_WEB_HOST' },
  )
  assert.deepEqual(resolveWebHost({ argv: [], env: {} }), { host: '127.0.0.1', source: 'default' })
  assert.deepEqual(resolveWebHost({ argv: [], env: { FX_WEB_HOST: '   ' } }), { host: '127.0.0.1', source: 'default' })
})

test('hostFromArgv reads both forms and the last flag wins', () => {
  assert.equal(hostFromArgv([]), null)
  assert.equal(hostFromArgv(['--other', 'x']), null)
  assert.equal(hostFromArgv(['--host', '0.0.0.0']), '0.0.0.0')
  assert.equal(hostFromArgv(['--host=::1']), '::1')
  assert.equal(hostFromArgv(['--host', '127.0.0.1', '--host', '0.0.0.0']), '0.0.0.0')
})

test('cleanWebHost accepts IPv4, IPv6, brackets and localhost', () => {
  assert.equal(cleanWebHost('192.168.1.5', '--host'), '192.168.1.5')
  assert.equal(cleanWebHost('::', '--host'), '::')
  assert.equal(cleanWebHost('[::1]', '--host'), '::1')
  assert.equal(cleanWebHost(' localhost ', '--host'), '127.0.0.1')
  assert.equal(cleanWebHost('LOCALHOST', 'FX_WEB_HOST'), '127.0.0.1')
})

test('a bad host is refused with a clear line, from the flag and from the env var', () => {
  for (const bad of ['not a host', '256.1.1.1', 'example.com', '1.2.3', '', '   ']) {
    assert.throws(
      () => cleanWebHost(bad, '--host'),
      (error) => error instanceof WebHostError && /invalid web host/.test(error.message) && /IPv4 or IPv6/.test(error.message),
      `${JSON.stringify(bad)} must be refused`,
    )
  }
  assert.throws(() => resolveWebHost({ argv: ['--host', 'bad host'], env: {} }), /invalid web host "bad host" from --host/)
  assert.throws(() => resolveWebHost({ argv: [], env: { FX_WEB_HOST: 'bad host' } }), /invalid web host "bad host" from FX_WEB_HOST/)
  assert.throws(() => resolveWebHost({ argv: ['--host'], env: {} }), /give a value, for example --host 0\.0\.0\.0/)
  assert.throws(() => resolveWebHost({ argv: ['--host', '--port'], env: {} }), /give a value/)
  assert.throws(() => resolveWebHost({ argv: ['--host='], env: {} }), /invalid web host from --host/)
})

test('isWildcardHost is true only for 0.0.0.0 and ::', () => {
  assert.equal(isWildcardHost('0.0.0.0'), true)
  assert.equal(isWildcardHost('::'), true)
  assert.equal(isWildcardHost('127.0.0.1'), false)
  assert.equal(isWildcardHost('::1'), false)
  assert.equal(isWildcardHost('192.168.1.5'), false)
})

test('primaryLanAddress gives the first non-loopback IPv4 address', () => {
  const interfaces = {
    lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
    eth0: [
      { family: 'IPv6', address: 'fe80::1', internal: false },
      { family: 'IPv4', address: '192.168.1.5', internal: false },
    ],
  }
  assert.equal(primaryLanAddress(interfaces), '192.168.1.5')
  assert.equal(primaryLanAddress({ lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }] }), null)
})

test('startupLines prints the bound address, and the LAN URL for a wildcard host', () => {
  assert.deepEqual(
    startupLines({ address: '0.0.0.0', host: '0.0.0.0', port: 3000, lanAddress: '192.168.1.5' }),
    ['fx-bot web on http://0.0.0.0:3000', 'fx-bot web on your network: http://192.168.1.5:3000'],
  )
  assert.deepEqual(
    startupLines({ address: '::', host: '::', port: 3100, lanAddress: '192.168.1.5' }),
    ['fx-bot web on http://[::]:3100', 'fx-bot web on your network: http://192.168.1.5:3100'],
  )
  assert.deepEqual(
    startupLines({ address: '127.0.0.1', host: '127.0.0.1', port: 3000, lanAddress: '192.168.1.5' }),
    ['fx-bot web on http://127.0.0.1:3000'],
  )
  assert.deepEqual(
    startupLines({ address: '::1', host: '::1', port: 3000, lanAddress: null }),
    ['fx-bot web on http://[::1]:3000'],
  )
  // No bound address yet: the asked host is the fallback.
  assert.deepEqual(
    startupLines({ host: '192.168.1.5', port: 3000, lanAddress: '192.168.1.5' }),
    ['fx-bot web on http://192.168.1.5:3000'],
  )
})

test('the web server exits with one clear line on a bad --host, no stack trace', () => {
  const result = spawnSync(process.execPath, [webEntry, '--host', 'not a host'], {
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, FX_WEB_SKIP_BUILD: '1' },
  })
  const out = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  assert.equal(result.status, 1)
  assert.match(out, /Fatal: invalid web host "not a host" from --host/)
  assert.doesNotMatch(out, /at .*\(.*:\d+:\d+\)/)
  assert.doesNotMatch(out, /building the interface/)
})

test('the web server exits with one clear line on a bad FX_WEB_HOST', () => {
  const result = spawnSync(process.execPath, [webEntry], {
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, FX_WEB_SKIP_BUILD: '1', FX_WEB_HOST: 'bad host' },
  })
  const out = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  assert.equal(result.status, 1)
  assert.match(out, /Fatal: invalid web host "bad host" from FX_WEB_HOST/)
  assert.doesNotMatch(out, /at .*\(.*:\d+:\d+\)/)
})
