import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractAudioFile } from './sticker.js'
import { secureUrl } from './video-link.js'

// Suno sirve el audio cifrado en reposo (AES-CTR) y solo lo descifra un service
// worker del navegador: pide una licencia anónima en /a/api/mango/rights, que
// devuelve { key, iv, glt }. SHA-256(glt) es la llave AES-GCM que desenvuelve
// key/iv (el identificador de la canción va como additionalData). Este módulo
// repite ese flujo con WebCrypto para descargar sin navegador ni sesión.

const sunoHosts = new Set(['suno.com', 'www.suno.com'])
const songPath = /^\/song\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
// Enlaces cortos compartidos desde la app: suno.com/s/<código>.
const shortPath = /^\/s\/([A-Za-z0-9_-]+)$/
const SONG_PAGE = 'https://suno.com/song/'
const RIGHTS_URL = 'https://suno.com/a/api/mango/rights'
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const MAX_MEDIA_BYTES = 32 * 1024 * 1024

export const SUNO_LINK_HELP = 'Escribe /audio seguido del enlace público de una canción de Suno (suno.com/song/... o el corto suno.com/s/...) o envía ese enlace directo.'
const SUNO_DOWNLOAD_ERROR = 'No pude descargar esa canción de Suno. Comprueba que el enlace abra la canción sin iniciar sesión.'
const SUNO_DECRYPT_ERROR = 'No pude descifrar el audio de Suno. Puede que hayan cambiado su protección; avisa para actualizar el bot.'
const SUNO_SIZE_ERROR = 'La canción de Suno supera el tamaño máximo de descarga.'

const encoder = new TextEncoder()

function base64Bytes(value) {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0))
}

export function parseSunoLink(link) {
  const url = secureUrl(link)
  if (!url || !sunoHosts.has(url.hostname)) return
  return url.pathname.replace(/\/$/, '').match(songPath)?.[1]?.toLowerCase()
}

/** Cualquier forma de enlace de canción de Suno: la canónica o la corta. */
export function isSunoLink(link) {
  const url = secureUrl(link)
  if (!url || !sunoHosts.has(url.hostname)) return false
  const path = url.pathname.replace(/\/$/, '')
  return songPath.test(path) || shortPath.test(path)
}

/** El enlace corto redirige (307) al /song/<id> canónico; lo seguimos a mano. */
async function resolveSunoSongUrl(link, request) {
  let current = secureUrl(link)
  if (!current) return link
  for (let hops = 0; shortPath.test(current.pathname.replace(/\/$/, '')) && hops < 3; hops++) {
    const response = await request(current.toString(), {
      redirect: 'manual',
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(20_000),
    })
    await response.body?.cancel()
    const location = response.headers.get('location')
    if (!location) throw new Error(SUNO_DOWNLOAD_ERROR)
    current = new URL(location, current)
    if (!sunoHosts.has(current.hostname)) throw new Error(SUNO_DOWNLOAD_ERROR)
  }
  return current.toString()
}

/** URL del audio cifrado desde el HTML de la página de la canción. */
function extractMediaUrl(html) {
  const at = html.indexOf('media_urls')
  if (at === -1) return undefined
  const raw = html.slice(at, at + 2000).match(/https:[^"\\\s]+/)?.[0]?.replaceAll('\\/', '/')
  if (!raw) return undefined
  try {
    return new URL(raw).protocol === 'https:' ? raw : undefined
  } catch {
    return undefined
  }
}

async function requestSunoPage(songId, request) {
  const response = await request(`${SONG_PAGE}${songId}`, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' },
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) throw new Error(SUNO_DOWNLOAD_ERROR)
  return response.text()
}

async function requestRights(songId, request) {
  const response = await request(RIGHTS_URL, {
    method: 'POST',
    headers: {
      'User-Agent': USER_AGENT,
      'Content-Type': 'application/json',
      Origin: 'https://suno.com',
      Referer: `${SONG_PAGE}${songId}`,
    },
    body: JSON.stringify({ content_params: { content_id: songId, content_type: 'clip' } }),
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) throw new Error(SUNO_DOWNLOAD_ERROR)
  const license = await response.json()
  if (typeof license.key !== 'string' || typeof license.iv !== 'string' || typeof license.glt !== 'string') {
    console.error(`[suno] Licencia inesperada para ${songId}: ${Object.keys(license).join(', ')}`)
    throw new Error(SUNO_DOWNLOAD_ERROR)
  }
  return license
}

async function requestMedia(url, request) {
  const response = await request(url, {
    headers: { 'User-Agent': USER_AGENT, Referer: 'https://suno.com/' },
    signal: AbortSignal.timeout(120_000),
  })
  if (!response.ok || !response.body) throw new Error(SUNO_DOWNLOAD_ERROR)
  const length = Number(response.headers.get('content-length'))
  if (Number.isFinite(length) && length > MAX_MEDIA_BYTES) throw new Error(SUNO_SIZE_ERROR)
  const chunks = []
  let bytes = 0
  for await (const chunk of response.body) {
    bytes += chunk.length
    if (bytes > MAX_MEDIA_BYTES) throw new Error(SUNO_SIZE_ERROR)
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

async function unwrapLicenseEntry(wrapped, songId, wrappingKey) {
  return new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: wrapped.slice(0, 12), additionalData: encoder.encode(songId) },
    wrappingKey,
    wrapped.slice(12),
  ))
}

/** Descifra el audio con la licencia: desenvuelve key/iv y aplica AES-CTR. */
export async function decryptSunoMedia(encrypted, license, songId) {
  try {
    const digest = await crypto.subtle.digest('SHA-256', encoder.encode(license.glt))
    const wrappingKey = await crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['decrypt'])
    const [contentKeyRaw, counter] = await Promise.all([
      unwrapLicenseEntry(base64Bytes(license.key), songId, wrappingKey),
      unwrapLicenseEntry(base64Bytes(license.iv), songId, wrappingKey),
    ])
    const contentKey = await crypto.subtle.importKey('raw', contentKeyRaw, { name: 'AES-CTR' }, false, ['decrypt'])
    const media = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-CTR', counter, length: 128 }, contentKey, encrypted))
    if (String.fromCharCode(...media.subarray(4, 8)) !== 'ftyp') throw new Error('el archivo no es un MP4')
    return media
  } catch (error) {
    console.error(`[suno] Fallo al descifrar ${songId}:`, error.message)
    throw new Error(SUNO_DECRYPT_ERROR)
  }
}

/** Descarga una canción pública de Suno; Ogg/Opus por defecto o MP3 con { mp3: true }. */
export async function downloadSunoAudio(link, range, { request = fetch, extractAudio = extractAudioFile, mp3 = false } = {}) {
  const resolved = await resolveSunoSongUrl(link, request)
  const songId = parseSunoLink(resolved)
  if (!songId) throw new Error(SUNO_LINK_HELP)
  console.log(`[suno] Leyendo la canción ${songId}.`)
  const mediaUrl = extractMediaUrl(await requestSunoPage(songId, request))
  if (!mediaUrl) throw new Error(SUNO_DOWNLOAD_ERROR)
  const [license, encrypted] = await Promise.all([requestRights(songId, request), requestMedia(mediaUrl, request)])
  console.log(`[suno] Audio cifrado de ${encrypted.length} bytes. Descifrando.`)
  const media = await decryptSunoMedia(encrypted, license, songId)
  const directory = await mkdtemp(join(tmpdir(), 'stickeraudio-suno-'))
  try {
    const input = join(directory, 'suno.m4a')
    await writeFile(input, media)
    return await extractAudio(input, directory, range, { mp3 })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
