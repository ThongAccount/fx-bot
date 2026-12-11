import test from 'node:test'
import assert from 'node:assert/strict'

import { fetchPublic, htmlToText, isBlockedHost, readCapped } from '../src/web.js'

test('isBlockedHost refuses localhost and private, loopback and link-local IPs', () => {
  for (const host of [
    'localhost',
    'api.localhost',
    '127.0.0.1',
    '127.9.9.9',
    '10.0.0.1',
    '192.168.1.1',
    '172.16.0.1',
    '172.31.255.255',
    '169.254.1.1',
    '0.0.0.0',
    '::1',
    '[::1]',
    '::',
    'fe80::1',
    'febf::2',
    '::ffff:127.0.0.1',
    '',
  ]) {
    assert.equal(isBlockedHost(host), true, `${host} must be blocked`)
  }
  for (const host of ['example.com', '8.8.8.8', '1.1.1.1', '172.32.0.1', '172.15.0.1', '192.169.1.1', '2606:4700::1111']) {
    assert.equal(isBlockedHost(host), false, `${host} must be allowed`)
  }
})

test('htmlToText drops scripts and tags and keeps the text', () => {
  const html = `<html><head><style>p{color:red}</style><script>alert(1)</script></head>
    <body><h1>Title</h1><p>One &amp; two</p><p>Fish &lt; chips</p></body></html>`
  const text = htmlToText(html)
  assert.match(text, /^Title/m)
  assert.match(text, /One & two/)
  assert.match(text, /Fish < chips/)
  assert.doesNotMatch(text, /alert|color:red|<p>/)
})

test('fetchPublic refuses a non-http scheme and a local address', async () => {
  const fake = async () => new Response('ok')
  await assert.rejects(fetchPublic('file:///etc/passwd', { fetchImpl: fake }), /http or https/)
  await assert.rejects(fetchPublic('not a url', { fetchImpl: fake }), /absolute http or https/)
  await assert.rejects(fetchPublic('http://localhost:8080/', { fetchImpl: fake }), /local or private/)
  await assert.rejects(fetchPublic('http://127.0.0.1/', { fetchImpl: fake }), /local or private/)
})

test('fetchPublic checks every redirect hop', async () => {
  const toPrivate = async () => new Response(null, { status: 302, headers: { location: 'http://10.0.0.5/admin' } })
  await assert.rejects(fetchPublic('http://example.com/', { fetchImpl: toPrivate }), /local or private/)

  const calls = []
  const publicHop = async (url) => {
    calls.push(url.href)
    if (url.href === 'http://example.com/') {
      return new Response(null, { status: 301, headers: { location: '/final' } })
    }
    return new Response('done', { status: 200, headers: { 'content-type': 'text/plain' } })
  }
  const { response, url } = await fetchPublic('http://example.com/', { fetchImpl: publicHop })
  assert.equal(response.status, 200)
  assert.equal(url.href, 'http://example.com/final')
  assert.deepEqual(calls, ['http://example.com/', 'http://example.com/final'])

  const loop = async () => new Response(null, { status: 302, headers: { location: 'http://example.com/again' } })
  await assert.rejects(
    fetchPublic('http://example.com/', { fetchImpl: loop, maxRedirects: 2 }),
    /more than 2 redirects/,
  )
})

test('readCapped stops at the byte limit and marks the cut', async () => {
  const big = 'x'.repeat(70 * 1024)
  const response = new Response(big, { status: 200 })
  const { buffer, truncated } = await readCapped(response, 64 * 1024)
  assert.equal(buffer.length, 64 * 1024)
  assert.equal(truncated, true)

  const small = await readCapped(new Response('hello'), 64 * 1024)
  assert.equal(small.buffer.toString('utf8'), 'hello')
  assert.equal(small.truncated, false)
})
