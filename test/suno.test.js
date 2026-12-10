import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { decryptSunoMedia, downloadSunoAudio, isSunoLink, parseSunoLink } from '../suno.js'
import { getCommand } from '../sticker.js'

const songId = 'd00d4c1f-3f19-4ffe-a0c5-5911cbb911ee'
const song = `https://suno.com/song/${songId}`
const encoder = new TextEncoder()

function fakeMp4() {
  const media = new Uint8Array(64)
  media.set([0, 0, 0, 24], 0)
  media.set(encoder.encode('ftyp'), 4)
  return media
}

/** Empaqueta una licencia sintética con el mismo esquema que el service worker de Suno. */
async function buildLicense(id, media) {
  const token = 'guest-token'
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(token))
  const wrapping = await crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
  const wrap = async (plain) => {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const cipher = new Uint8Array(await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: encoder.encode(id) }, wrapping, plain))
    return Buffer.concat([Buffer.from(iv), Buffer.from(cipher)]).toString('base64')
  }
  const contentKeyRaw = crypto.getRandomValues(new Uint8Array(16))
  const counter = crypto.getRandomValues(new Uint8Array(16))
  const contentKey = await crypto.subtle.importKey('raw', contentKeyRaw, { name: 'AES-CTR' }, false, ['encrypt', 'decrypt'])
  const encrypted = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-CTR', counter, length: 128 }, contentKey, media))
  return { license: { key: await wrap(contentKeyRaw), iv: await wrap(counter), glt: token }, encrypted }
}

test('parseSunoLink accepts song links with share codes and rejects everything else', () => {
  assert.equal(parseSunoLink(`${song}?sh=abc123`), songId)
  assert.equal(parseSunoLink(`https://www.suno.com/song/${songId}/`), songId)
  for (const url of [
    `${song} extra`, 'http://suno.com/song/x', 'https://suno.com/playlist/abc',
    'https://suno.com.evil.test/song/abc', `https://suno.com/song/${songId}/extra`,
    `https://user@suno.com/song/${songId}`, `https://suno.com:444/song/${songId}`,
  ]) assert.equal(parseSunoLink(url), undefined, url)
})

test('isSunoLink accepts canonical and short links and rejects everything else', () => {
  assert.equal(isSunoLink(`${song}?sh=abc123`), true)
  assert.equal(isSunoLink('https://suno.com/s/Vsw7nlByN8sFWlEi'), true)
  assert.equal(isSunoLink('https://www.suno.com/s/abc_DEF-123/'), true)
  for (const url of [
    'http://suno.com/song/x', 'https://vimeo.com/s/abc', 'https://suno.com/playlist/abc',
    'https://suno.com.evil.test/s/abc', `https://user@suno.com/s/abc`, 'https://suno.com/s/',
  ]) assert.equal(isSunoLink(url), false, url)
})

test('a Suno song link alone in a message triggers /audio', () => {
  const shared = `${song}?sh=abc123`
  assert.deepEqual(getCommand({ conversation: shared }), { command: 'audio', link: shared })
  assert.equal(getCommand({ conversation: `mira ${song}` }), undefined)
  assert.equal(getCommand({ conversation: `https://suno.com.evil.test/song/${songId}` }), undefined)
})

test('a short Suno link alone in a message also triggers /audio', () => {
  const short = 'https://suno.com/s/Vsw7nlByN8sFWlEi'
  assert.deepEqual(getCommand({ conversation: short }), { command: 'audio', link: short })
  assert.equal(getCommand({ conversation: `mira https://suno.com/s/Vsw7nlByN8sFWlEi` }), undefined)
  assert.equal(getCommand({ conversation: 'https://suno.com/s/' }), undefined)
})

test('decryptSunoMedia unwraps the license and decrypts the song only with its id', async () => {
  const media = fakeMp4()
  const { license, encrypted } = await buildLicense(songId, media)
  assert.deepEqual(await decryptSunoMedia(encrypted, license, songId), media)
  await assert.rejects(decryptSunoMedia(encrypted, license, '00000000-0000-0000-0000-000000000000'), /descifrar/)
})

test('downloadSunoAudio reads the page, requests the license and converts the decrypted media', async () => {
  const media = fakeMp4()
  const { license, encrypted } = await buildLicense(songId, media)
  const mediaUrl = `https://cdn.test/1/clip/${songId}.m4a`
  const html = `<!DOCTYPE html><script>self.__next_f.push([1,"x:\\"audio_url\\":\\"x\\",\\"media_urls\\":[{\\"url\\":\\"${mediaUrl}\\",\\"content_type\\":\\"m4a-opus\\""])</script>`
  const calls = []
  const request = async (url, options = {}) => {
    calls.push([url, options.method ?? 'GET'])
    if (url === song) return new Response(html, { headers: { 'content-type': 'text/html' } })
    if (url === 'https://suno.com/a/api/mango/rights') {
      assert.equal(options.body, JSON.stringify({ content_params: { content_id: songId, content_type: 'clip' } }))
      return new Response(JSON.stringify(license))
    }
    assert.equal(url, mediaUrl)
    return new Response(encrypted, { headers: { 'content-length': String(encrypted.length) } })
  }
  const ranges = []
  const audio = await downloadSunoAudio(`${song}?sh=x`, { startSeconds: 3, maxSeconds: 5 }, {
    request,
    extractAudio: async (input, directory, range) => {
      ranges.push(range)
      assert.equal(directory.split('/').at(-1).startsWith('stickeraudio-suno-'), true)
      assert.match(input, /suno\.m4a$/)
      assert.equal((await readFile(input)).length, media.length)
      return Buffer.from('ogg')
    },
  })
  assert.equal(audio.toString(), 'ogg')
  assert.deepEqual(ranges, [{ startSeconds: 3, maxSeconds: 5 }])
  assert.deepEqual(calls.map(([url, method]) => [method, url === song || url === mediaUrl || url.endsWith('/rights') ? 'ok' : url]), [
    ['GET', 'ok'], ['POST', 'ok'], ['GET', 'ok'],
  ])
})

test('downloadSunoAudio forwards the mp3 option to the extractor', async () => {
  const media = fakeMp4()
  const { license, encrypted } = await buildLicense(songId, media)
  const request = async (url) => url === song
    ? new Response(`\\"media_urls\\":[{\\"url\\":\\"https://cdn.test/1/clip/${songId}.m4a\\"`)
    : url === 'https://suno.com/a/api/mango/rights'
      ? new Response(JSON.stringify(license))
      : new Response(encrypted)
  const passed = []
  await downloadSunoAudio(song, undefined, {
    request,
    mp3: true,
    extractAudio: async (input, directory, range, options) => {
      passed.push([range, options])
      return Buffer.from('mp3')
    },
  })
  assert.deepEqual(passed, [[undefined, { mp3: true }]])
})

test('downloadSunoAudio follows the short link redirect to the canonical song', async () => {
  const media = fakeMp4()
  const { license, encrypted } = await buildLicense(songId, media)
  const short = 'https://suno.com/s/Vsw7nlByN8sFWlEi'
  const mediaUrl = `https://cdn.test/1/clip/${songId}.m4a`
  const html = `\\"media_urls\\":[{\\"url\\":\\"${mediaUrl}\\"`
  const redirects = []
  const request = async (url, options = {}) => {
    if (url === short) {
      assert.equal(options.redirect, 'manual')
      redirects.push(url)
      return Response.redirect(song, 307)
    }
    if (url === song) return new Response(html)
    if (url === 'https://suno.com/a/api/mango/rights') return new Response(JSON.stringify(license))
    assert.equal(url, mediaUrl)
    return new Response(encrypted)
  }
  const audio = await downloadSunoAudio(short, undefined, {
    request,
    extractAudio: async (input) => {
      assert.match(input, /suno\.m4a$/)
      return Buffer.from('ogg')
    },
  })
  assert.equal(audio.toString(), 'ogg')
  assert.deepEqual(redirects, [short])
})

test('downloadSunoAudio rejects oversized songs before reading them', async () => {
  const request = async () => new Response('x', { headers: { 'content-length': String(33 * 1024 * 1024) } })
  await assert.rejects(
    downloadSunoAudio(song, undefined, {
      request: async (url) => (url === song
        ? new Response('\\"media_urls\\":[{\\"url\\":\\"https://cdn.test/clip/x.m4a\\"')
        : request()),
    }),
    /tamaño máximo/,
  )
})

test('downloadSunoAudio explains when the link is not a Suno song', async () => {
  await assert.rejects(downloadSunoAudio('https://example.test/x', undefined, { request: async () => assert.fail() }), /Suno/)
})
