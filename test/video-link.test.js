import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseVideoLink, resolveVideoLink } from '../video-link.js'

test('direct Facebook links are normalized and non-video URLs are rejected', () => {
  assert.deepEqual(parseVideoLink('https://m.facebook.com/watch/?v=123&ref=share'), { url: 'https://www.facebook.com/watch/?v=123' })
  assert.deepEqual(parseVideoLink('https://www.facebook.com/reel/123/'), { url: 'https://www.facebook.com/reel/123/' })
  assert.deepEqual(parseVideoLink('https://www.facebook.com/example/videos/title/123/'), { url: 'https://www.facebook.com/watch/?v=123' })
  for (const url of [
    'https://facebook.com.invalid/reel/123/', 'https://www.facebook.com@evil.test/reel/123/',
    'https://www.facebook.com:444/reel/123/', 'https://www.facebook.com/flx/warn/?u=https://evil.test/',
    'https://www.facebook.com/reel/123/ https://www.facebook.com/reel/456/',
  ]) assert.equal(parseVideoLink(url), undefined, url)
})

test('short links follow only approved Facebook video redirects', async () => {
  const links = []
  const result = await resolveVideoLink('https://fb.watch/short/', async (url, options) => {
    links.push(url)
    assert.equal(options.redirect, 'manual')
    return new Response(null, { status: 302, headers: { location: 'https://www.facebook.com/reel/123/' } })
  })
  assert.equal(result, 'https://www.facebook.com/reel/123/')
  assert.deepEqual(links, ['https://fb.watch/short/'])

  let requests = 0
  await assert.rejects(resolveVideoLink('https://www.facebook.com/share/r/short/', async () => {
    requests++
    return new Response(null, { status: 302, headers: { location: 'https://evil.test/' } })
  }), /No pude descargar/)
  assert.equal(requests, 1)
})

test('Instagram links accept public-media URL shapes and reject profiles, stories and audio pages', () => {
  assert.deepEqual(parseVideoLink('https://www.instagram.com/reel/Ch123-ab_/?igsh=test'),
    { url: 'https://www.instagram.com/reel/Ch123-ab_/' })
  assert.deepEqual(parseVideoLink('https://instagram.com/a.user/reels/Ch123-ab_/'),
    { url: 'https://www.instagram.com/reel/Ch123-ab_/' })
  assert.deepEqual(parseVideoLink('https://www.instagram.com/p/Ch123-ab_/'),
    { url: 'https://www.instagram.com/p/Ch123-ab_/' })
  for (const url of [
    'https://instagram.com/a.user/', 'https://instagram.com/stories/a.user/123/',
    'https://instagram.com/reels/audio/123/', 'https://instagram.com/reel/123/embed/',
    'https://www.instagram.com.evil.test/reel/Ch123-ab_/'
  ]) assert.equal(parseVideoLink(url), undefined, url)
})
