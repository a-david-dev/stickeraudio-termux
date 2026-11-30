import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseFacebookLink, resolveFacebookLink } from '../facebook.js'

test('direct Facebook links are normalized and non-video URLs are rejected', () => {
  assert.deepEqual(parseFacebookLink('https://m.facebook.com/watch/?v=123&ref=share'), { url: 'https://www.facebook.com/watch/?v=123' })
  assert.deepEqual(parseFacebookLink('https://www.facebook.com/reel/123/'), { url: 'https://www.facebook.com/reel/123/' })
  assert.deepEqual(parseFacebookLink('https://www.facebook.com/example/videos/title/123/'), { url: 'https://www.facebook.com/watch/?v=123' })
  for (const url of [
    'https://facebook.com.invalid/reel/123/', 'https://www.facebook.com@evil.test/reel/123/',
    'https://www.facebook.com:444/reel/123/', 'https://www.facebook.com/flx/warn/?u=https://evil.test/',
    'https://www.facebook.com/reel/123/ https://www.facebook.com/reel/456/',
  ]) assert.equal(parseFacebookLink(url), undefined, url)
})

test('short links follow only approved Facebook video redirects', async () => {
  const links = []
  const result = await resolveFacebookLink('https://fb.watch/short/', async (url, options) => {
    links.push(url)
    assert.equal(options.redirect, 'manual')
    return new Response(null, { status: 302, headers: { location: 'https://www.facebook.com/reel/123/' } })
  })
  assert.equal(result, 'https://www.facebook.com/reel/123/')
  assert.deepEqual(links, ['https://fb.watch/short/'])

  let requests = 0
  await assert.rejects(resolveFacebookLink('https://www.facebook.com/share/r/short/', async () => {
    requests++
    return new Response(null, { status: 302, headers: { location: 'https://evil.test/' } })
  }), /No pude descargar/)
  assert.equal(requests, 1)
})
