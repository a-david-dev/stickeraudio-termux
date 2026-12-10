import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { getCommand } from '../sticker.js'
import { downloadSunoAudio, isSunoLink, parseSunoLink } from '../suno.js'
import { parseVideoLink, resolveVideoLink, secureUrl } from '../video-link.js'

// Pruebas adversariales: nada de lo que llega por un mensaje puede convertirse
// en una orden del sistema. La defensa real es estructural (execFile con arrays,
// sin shell) y estos tests fijan los filtros de entrada que la alimentan.

test('enlaces con forma de opción no llegan a yt-dlp ni a ffmpeg', async () => {
  for (const payload of [
    '-o/tmp/pwned.mp3', '--exec=rm -rf /', '--config=/sdcard/pwn.conf',
    '--plugin-dirs=/data/local/tmp', '--downloader-args=ffmpeg_i:-y /etc/passwd',
  ]) {
    // Un enlace que empieza con guion jamás sobrevive al parseo de URL.
    assert.equal(secureUrl(payload), undefined, payload)
    assert.equal(parseVideoLink(payload), undefined, payload)
  }
  // Con /audio, un payload con guion se interpreta como tramo y falla con error,
  // nunca como enlace.
  const injected = getCommand({ conversation: `/audio -o/tmp/x https://www.facebook.com/reel/1` })
  assert.equal(injected.error !== undefined, true)
  assert.equal(injected.link, undefined)
  // Con /stl queda como "enlace", pero los parsers lo rechazan.
  const stlInjected = getCommand({ conversation: '/stl --exec=rm' })
  await assert.rejects(resolveVideoLink(stlInjected.link), /enlace público/)
})

test('metacaracteres de shell y espacios no pasan los filtros de URL', () => {
  // Sin espacios, secureUrl acepta la URL (; y $ son caracteres de path válidos),
  // pero la ruta estricta de parseVideoLink la rechaza: nunca llega a yt-dlp.
  for (const payload of [
    'https://www.facebook.com/reel/1;$(id)', 'https://vm.tiktok.com/Z1/`id`',
    'https://www.instagram.com/p/abc&&curl evil.test',
  ]) {
    assert.equal(parseVideoLink(payload), undefined, payload)
    assert.equal(parseSunoLink(payload), undefined, payload)
    assert.equal(isSunoLink(payload), false, payload)
  }
  // Con espacios o saltos de línea, secureUrl mismo la rechaza.
  for (const payload of [
    'https://www.tiktok.com/@a/video/1 | nc evil.test 4444',
    'https://suno.com/song/d00d4c1f-3f19-4ffe-a0c5-5911cbb911ee\nGET /evil',
  ]) {
    assert.equal(secureUrl(payload), undefined, payload)
    assert.equal(parseVideoLink(payload), undefined, payload)
    assert.equal(isSunoLink(payload), false, payload)
  }
})

test('hosts parecidos, credenciales, puertos y esquemas no aprobados se rechazan', () => {
  // Hosts: el allowlist vive en los parsers (secureUrl no mira el hostname).
  for (const payload of [
    'https://facebook.com.evil.test/reel/1', 'https://evil.test/facebook.com/reel/1',
    'https://suno.com.evil.test/s/abc', 'https://suno.com/song/../../etc/passwd',
  ]) {
    assert.equal(parseVideoLink(payload), undefined, payload)
    assert.equal(parseSunoLink(payload), undefined, payload)
    assert.equal(isSunoLink(payload), false, payload)
  }
  // Esquema, credenciales y puerto: rechazados ya en secureUrl.
  for (const payload of [
    'https://user@www.facebook.com/reel/1', 'https://:pass@www.tiktok.com/@a/video/1',
    'https://www.facebook.com:8443/reel/1', 'http://www.facebook.com/reel/1',
    'file:///etc/passwd', 'javascript:alert(1)', 'ftp://www.instagram.com/p/abc',
    '//www.instagram.com/p/abc',
  ]) {
    assert.equal(secureUrl(payload), undefined, payload)
    assert.equal(parseVideoLink(payload), undefined, payload)
    assert.equal(parseSunoLink(payload), undefined, payload)
    assert.equal(isSunoLink(payload), false, payload)
  }
  // %2F no decodifica a traversal: el id de canción solo puede ser un UUID hex.
  assert.equal(parseSunoLink('https://suno.com/song/d00d4c1f%2F..%2F..'), undefined)
})

test('las redirecciones nunca escapan a otro host ni a otro esquema', async () => {
  const redirect = (location) => async () =>
    new Response(null, { status: 302, headers: { location } })
  for (const location of [
    'file:///etc/passwd', 'http://evil.test/steal', 'https://evil.test/steal',
    'https://facebook.com@evil.test/reel/1/', 'https://user:pass@www.facebook.com/reel/1/',
  ]) {
    // fb.watch es corto permitido: la redirección se re-parsea con la misma allowlist.
    await assert.rejects(resolveVideoLink('https://fb.watch/abc123', redirect(location)), /No pude descargar/)
  }
})

test('el bot ignora stickers entrantes y audios de una sola vista', () => {
  const sticker = { stickerMessage: { fileSha256: 'x', directPath: '/x', caption: '/stl' } }
  assert.equal(getCommand(sticker), undefined)
  assert.equal(getCommand({ stickerMessage: { ...sticker.stickerMessage, contextInfo: { stanzaId: 'q' } } }), undefined)
  const viewOnceAudio = { audioMessage: { viewOnce: true, contextInfo: { stanzaId: 'q' } } }
  assert.equal(getCommand(viewOnceAudio), undefined)
})

test('tramos y números absurdos se rechazan sin tocar el sistema', () => {
  for (const text of ['/audio 5-99999999999999999999', '/audio -1--2', '/stl 0', '/stl -4',
    '/audio 1:99-2:00']) {
    const request = getCommand({ conversation: text })
    assert.equal(request.error !== undefined, true, text)
    assert.equal(request.link, undefined, text)
  }
  // Lo que no es número se trata como enlace y muere en la validación de URL.
  const scientific = getCommand({ conversation: '/stl 1e5' })
  assert.equal(scientific.link, '1e5')
  assert.equal(secureUrl(scientific.link), undefined)
  assert.equal(parseVideoLink(scientific.link), undefined)
})

test('un caption gigante no rompe el parser', () => {
  const huge = `/stl 4 https://www.facebook.com/reel/1#${'a'.repeat(100_000)}`
  const request = getCommand({ videoMessage: { seconds: 12, caption: huge } })
  assert.equal(request.link.length, huge.length - '/stl 4 '.length)
  // El fragmento gigante se descarta al normalizar: solo queda la URL canónica.
  assert.deepEqual(parseVideoLink(request.link), { url: 'https://www.facebook.com/reel/1/' })
})

test('el audio de Suno solo se descarga de https y de la página de la canción', async () => {
  const pageWith = (mediaUrl) => async (url) => {
    if (url.startsWith('https://suno.com/song/')) {
      return new Response(`{"media_urls":[{"url":"${mediaUrl}"}]}`, { status: 200 })
    }
    throw new Error(`ruta inesperada: ${url}`)
  }
  await assert.rejects(
    downloadSunoAudio('https://suno.com/song/d00d4c1f-3f19-4ffe-a0c5-5911cbb911ee', undefined,
      { request: pageWith('http://cdn.evil.test/clip.m4a') }),
    /No pude descargar esa canción/)
  // Un id que no es UUID falla antes de cualquier petición.
  await assert.rejects(
    downloadSunoAudio('https://suno.com/song/no-es-un-uuid', undefined, { request: pageWith('https://x.test/a.m4a') }),
    /enlace público de una canción/)
})

// Guardián de código: si alguien (o un copy-paste) introduce un sink peligroso,
// este test falla antes de que llegue al teléfono. Los únicos procesos externos
// permitidos son execFile con arrays de argumentos — nunca shell.
const SOURCE_FILES = ['bot.js', 'sticker.js', 'suno.js', 'video-link.js', 'whatsapp.js', 'index.js',
  'auth-session.js', 'connection-version.js']
const FORBIDDEN = [
  /\beval\s*\(/,
  /new\s+Function\b/,
  /\bexecSync\s*\(/,
  /\bspawnSync\s*\(/,
  /\bspawn\s*\(/,
  /shell:\s*true/,
  /require\(\s*['"]node?:?child_process/,
  /import\(\s*['"]node?:?child_process/,
]

test('ningún módulo del bot usa eval, shell ni procesos síncronos', async () => {
  for (const file of [...SOURCE_FILES, ...(await readdir('test')).map((name) => `test/${name}`)]) {
    if (!file.endsWith('.js')) continue
    const source = await readFile(file, 'utf8')
    for (const pattern of FORBIDDEN) {
      assert.equal(pattern.test(source), false, `${file} contiene ${pattern}`)
    }
  }
})

test('child_process solo se importa como execFile', async () => {
  for (const file of SOURCE_FILES) {
    const lines = (await readFile(file, 'utf8')).split('\n')
    for (const [index, line] of lines.entries()) {
      if (!line.includes('node:child_process')) continue
      assert.equal(line.includes('execFile'), true, `${file}:${index + 1} importa child_process sin execFile: ${line.trim()}`)
    }
  }
})
