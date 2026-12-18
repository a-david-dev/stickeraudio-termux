import assert from 'node:assert/strict'
import { test } from 'node:test'
import { availableTargets, parseVideoLink, parseYouTubeLink, resolveVideoLink, withMusicAudio } from '../video-link.js'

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
    assert.match(options.headers['User-Agent'], /^facebookexternalhit/)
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

test('TikTok direct and shared links resolve to the approved video page', async () => {
  const video = 'https://www.tiktok.com/@creator/video/123456789'
  assert.deepEqual(parseVideoLink('https://m.tiktok.com/@creator/video/123456789/?is_from_webapp=1'), { url: video })
  for (const shared of ['https://vm.tiktok.com/Z123/', 'https://vt.tiktok.com/Z123/', 'https://www.tiktok.com/t/Z123/']) {
    let calls = 0
    assert.equal(await resolveVideoLink(shared, async (url, options) => {
      calls++
      assert.equal(url, shared)
      assert.match(options.headers['User-Agent'], /iPhone/)
      return new Response(null, { status: 302, headers: { location: `${video}?tracking=1` } })
    }), video)
    assert.equal(calls, 1)
  }
  for (const rejected of [
    'https://www.tiktok.com/@creator', 'https://www.tiktok.com/@creator/photo/123456789',
    'https://www.tiktok.com.evil.test/@creator/video/123456789', 'https://vm.tiktok.com:444/Z123/',
  ]) assert.equal(parseVideoLink(rejected), undefined)

  await assert.rejects(resolveVideoLink('https://vm.tiktok.com/Z123/', async () =>
    new Response(null, { status: 302, headers: { location: 'https://www.instagram.com/reel/ABC/' } })), /No pude descargar/)
})

test('X/Twitter status links resolve to the canonical x.com page', () => {
  assert.deepEqual(parseVideoLink('https://x.com/user/status/1234567890'),
    { url: 'https://x.com/user/status/1234567890' })
  assert.deepEqual(parseVideoLink('https://twitter.com/user/status/1234567890/?s=20'),
    { url: 'https://x.com/user/status/1234567890' })
  assert.deepEqual(parseVideoLink('https://mobile.twitter.com/user_name/status/1234567890'),
    { url: 'https://x.com/user_name/status/1234567890' })
  assert.deepEqual(parseVideoLink('https://x.com/user/status/1234567890/video/1?a=abc&s=19'),
    { url: 'https://x.com/user/status/1234567890' })
  for (const url of [
    'https://x.com/user', 'https://x.com/user/status/abc',
    'https://x.com/user/status/123/video/abc', 'https://x.com.evil.test/user/status/123',
  ]) assert.equal(parseVideoLink(url), undefined, url)
})

test('music accepts only a single canonical YouTube video, while stickers still reject YouTube', async () => {
  const id = 'BaW_jenozKc'
  const canonical = `https://www.youtube.com/watch?v=${id}`
  for (const url of [
    `https://youtu.be/${id}?si=test`, `https://music.youtube.com/watch?v=${id}&list=RDtest`,
    `https://www.youtube.com/shorts/${id}`, `https://www.youtube.com/live/${id}`,
  ]) {
    assert.equal(parseYouTubeLink(url), canonical)
    assert.equal(parseVideoLink(url), undefined)
  }
  for (const url of [
    'https://www.youtube.com/playlist?list=test', `https://www.youtube.com.evil.test/watch?v=${id}`,
    `https://user@www.youtube.com/watch?v=${id}`, `http://www.youtube.com/watch?v=${id}`,
  ]) assert.equal(parseYouTubeLink(url), undefined)
  await assert.rejects(withMusicAudio('https://example.test/music', () => {}), /\/musica.*YouTube/)
})

test('yt-dlp uses normal downloads when browser support is missing', () => {
  assert.deepEqual(availableTargets('Chrome    -    curl_cffi (unavailable)\nSafari    -    curl_cffi (unavailable)'), [undefined])
  assert.deepEqual(availableTargets(''), [undefined])
})

test('yt-dlp only tries installed clients once in preference order', () => {
  assert.deepEqual(availableTargets([
    'Client          OS           Source',
    'Safari-18.0     Ios-18.0     curl_cffi',
    'Chrome-133      Macos-15     curl_cffi',
    'Chrome-136      Macos-15     curl_cffi',
    'Firefox         -            curl_cffi (unavailable)',
  ].join('\n')), ['chrome', 'safari'])
})
