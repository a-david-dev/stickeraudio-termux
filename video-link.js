import { execFile } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { extractAudioFile } from './sticker.js'

const exec = promisify(execFile)
const facebookHosts = new Set(['facebook.com', 'www.facebook.com', 'm.facebook.com', 'web.facebook.com'])
const facebookRedirectHosts = new Set([...facebookHosts, 'fb.watch'])
const tiktokHosts = new Set(['tiktok.com', 'www.tiktok.com', 'm.tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com'])
const twitterHosts = new Set(['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'm.twitter.com', 'mobile.twitter.com'])
const extractors = {
  'www.facebook.com': 'facebook,facebook:reel',
  'www.instagram.com': 'instagram',
  'www.tiktok.com': 'tiktok',
  'x.com': 'twitter',
}
const LINK_HELP = 'Envía un enlace público a un video de Facebook, Instagram, TikTok o X con /stl.'
const DOWNLOAD_ERROR = 'No pude descargar ese video público. Prueba con el enlace directo al video o al reel.'
const MUSIC_HELP = 'Escribe /musica y un enlace público de YouTube, Facebook, Instagram o TikTok.'
const AUDIO_LINK_HELP = 'Escribe /audio seguido de un enlace público a un video de Facebook, Instagram, TikTok o X.'
const AUDIO_DOWNLOAD_ERROR = 'No pude descargar el audio desde ese enlace. Prueba con un video público que tenga sonido.'
const MAX_AUDIO_BYTES = 15 * 1024 * 1024
const FACEBOOK_UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)'
const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'

export function secureUrl(link) {
  if (!link || /\s/.test(link)) return
  let url
  try { url = new URL(link) } catch { return }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return
  return url
}

export function parseYouTubeLink(link) {
  const url = secureUrl(link)
  if (!url) return
  const path = url.pathname.replace(/\/$/, '')
  let id
  if (url.hostname === 'youtu.be') {
    id = path.slice(1)
  } else if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(url.hostname)) {
    id = path === '/watch' ? url.searchParams.get('v') : path.match(/^\/(?:shorts|live)\/([\w-]+)$/)?.[1]
  }
  if (/^[\w-]{11}$/.test(id ?? '')) return `https://www.youtube.com/watch?v=${id}`
}

export function parseVideoLink(link) {
  const url = secureUrl(link)
  if (!url) return
  const path = url.pathname.replace(/\/$/, '')
  if (tiktokHosts.has(url.hostname)) {
    const shortHost = url.hostname === 'vm.tiktok.com' || url.hostname === 'vt.tiktok.com'
    if ((shortHost ? /^\/[\w-]+$/ : /^\/t\/[\w-]+$/).test(path)) {
      return { short: `${url.origin}${path}/` }
    }
    if (!shortHost && /^\/@[\w.-]+\/video\/\d+$/.test(path)) {
      return { url: `https://www.tiktok.com${path}` }
    }
    return
  }
  if (url.hostname === 'instagram.com' || url.hostname === 'www.instagram.com') {
    const post = path.match(/^(?:\/[\w.]+)?\/(p|reels?|tv)\/([\w-]+)$/)
    if (post && post[2] !== 'audio') {
      const type = post[1] === 'reels' ? 'reel' : post[1]
      return { url: `https://www.instagram.com/${type}/${post[2]}/` }
    }
    return
  }
  if (twitterHosts.has(url.hostname)) {
    if (/^\/[\w]+\/status\/\d+(?:\/video\/\d+)?$/.test(path)) {
      return { url: `https://x.com${path.replace(/\/video\/\d+$/, '')}` }
    }
    return
  }
  if ((url.hostname === 'fb.watch' && /^\/[\w-]+$/.test(path))
      || (facebookHosts.has(url.hostname) && /^\/share\/[rv]\/[\w-]+$/.test(path))) {
    return { short: `${url.origin}${path}/` }
  }
  if (!facebookHosts.has(url.hostname)) return

  const reel = path.match(/^\/reel\/(\d+)$/)?.[1]
  if (reel) return { url: `https://www.facebook.com/reel/${reel}/` }

  const id = ['/watch', '/video.php', '/video/video.php'].includes(path)
    ? url.searchParams.get('v')
    : path.match(/^(?:\/[\w.-]+)?\/videos\/(?:[\w.-]+\/)?(\d+)$/)?.[1]
  if (/^\d+$/.test(id ?? '')) return { url: `https://www.facebook.com/watch/?v=${id}` }
}

export async function resolveVideoLink(link, request = fetch) {
  let parsed = parseVideoLink(link)
  if (!parsed) throw new Error(LINK_HELP)
  const redirectHosts = parsed.short && tiktokHosts.has(new URL(parsed.short).hostname)
    ? tiktokHosts : facebookRedirectHosts

  for (let redirects = 0; parsed.short && redirects < 4; redirects++) {
    // Facebook sirve el destino a su UA de crawler y sin él manda a /login.
    const userAgent = tiktokHosts.has(new URL(parsed.short).hostname) ? MOBILE_UA : FACEBOOK_UA
    const response = await request(parsed.short, {
      redirect: 'manual', signal: AbortSignal.timeout(10_000), headers: { 'User-Agent': userAgent },
    })
    await response.body?.cancel()
    const location = response.headers.get('location')
    if (response.status < 300 || response.status >= 400 || !location) break
    const redirect = new URL(location, parsed.short)
    if (!redirectHosts.has(redirect.hostname)) break
    parsed = parseVideoLink(redirect.href)
    if (!parsed) break
  }
  if (!parsed?.url) throw new Error(DOWNLOAD_ERROR)
  return parsed.url
}

const IMPERSONATION_TARGETS = ['chrome', 'safari', 'edge', 'firefox']
const RETRY_PAUSE_MS = 8_000
let impersonationTargets
// --version termina antes de comprobar si el navegador está disponible.
export function availableTargets(listing) {
  const clients = new Set()
  for (const row of listing.split(/\r?\n/)) {
    const match = row.trim().match(/^([a-z]+)-[0-9]/i)
    if (match && !/unavailable/i.test(row)) clients.add(match[1].toLowerCase())
  }
  const targets = IMPERSONATION_TARGETS.filter(client => clients.has(client))
  return targets.length ? targets : [undefined]
}

function impersonateTargets() {
  impersonationTargets ??= exec('yt-dlp', ['--ignore-config', '--no-plugin-dirs', '--list-impersonate-targets'],
    { timeout: 15_000 }).then(({ stdout }) => availableTargets(stdout)).catch(() => [undefined])
  return impersonationTargets
}

async function runDownloader(url, extractor, args, downloadError) {
  const targets = await impersonateTargets()
  let failure
  for (let index = 0; index < targets.length; index++) {
    const target = targets[index]
    try {
      return await exec('yt-dlp', [
        '--ignore-config', '--no-plugin-dirs', '--no-playlist', '--playlist-items', '1',
        '--use-extractors', extractor,
        ...(target ? ['--impersonate', target] : []),
        '--socket-timeout', '15', '--retries', '1',
        ...args, '--', url,
      ], { timeout: 90_000 })
    } catch (error) {
      failure = error
      if (error.code === 'ENOENT') throw new Error('Instala yt-dlp en Termux con pkg install python-yt-dlp.')
      // Solo los bloqueos HTTP 4xx merecen otra huella; el resto falla directo.
      if (!/HTTP Error 4\d\d/.test(error.stderr ?? '') || index === targets.length - 1) break
      // El antibot se calma en segundos; dejamos pasar la ráfaga antes de la otra huella.
      await sleep(RETRY_PAUSE_MS)
    }
  }
  const error = failure
  if (extractor === 'twitter' && /No video could be found/i.test(error?.stderr ?? '')) {
    throw new Error('No encontré un video público en esa publicación de X.')
  }
  if (extractor.startsWith('facebook') && /No video found/i.test(error?.stderr ?? '')) {
    throw new Error('No encontré un video público en ese enlace de Facebook.')
  }
  if (extractor === 'youtube' && /HTTP Error 429|Sign in to confirm/i.test(error?.stderr ?? '')) {
    throw new Error('YouTube limitó la descarga o pidió iniciar sesión. Prueba más tarde o con otro enlace público.')
  }
  throw new Error(downloadError)
}

export async function withVideoLink(link, consume, maxSeconds = 10, startSeconds = 0) {
  let url
  try {
    url = await resolveVideoLink(link)
  } catch (error) {
    throw new Error(error.message === LINK_HELP ? LINK_HELP : DOWNLOAD_ERROR)
  }

  const directory = await mkdtemp(join(tmpdir(), 'stickeraudio-link-'))
  try {
    const output = join(directory, 'video.mp4')
    const { stdout } = await runDownloader(url, extractors[new URL(url).hostname], [
      '--max-filesize', '64M', '--download-sections', `*${startSeconds}-${startSeconds + maxSeconds}`,
      // yt-dlp may cap its input duration to rounded site metadata before EOF.
      '--downloader-args', `ffmpeg_i:-t ${maxSeconds}`,
      ...(startSeconds ? ['--force-keyframes-at-cuts'] : []),
      '--format-sort', 'res:720,fps',
      '--format', 'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]',
      '--merge-output-format', 'mp4',
      '--output', join(directory, 'video.%(ext)s'),
      '--print', 'after_move:%(duration)s',
    ], DOWNLOAD_ERROR)
    if ((await stat(output).catch(() => null))?.isFile() !== true) throw new Error(DOWNLOAD_ERROR)
    return await consume(createReadStream(output), Number(stdout.trim()) - startSeconds)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function withDownloadedAudio(url, consume, youtube = false) {
  const directory = await mkdtemp(join(tmpdir(), 'stickeraudio-audio-'))
  try {
    const extractor = youtube ? 'youtube' : extractors[new URL(url).hostname]
    const runtimeOptions = youtube ? ['--js-runtimes', `node:${process.execPath}`] : []
    const { stdout } = await runDownloader(url, extractor, [
      ...runtimeOptions,
      '--fixup', 'never', '--max-filesize', '32M', '--match-filters', '!is_live',
      '--format', 'bestaudio[ext=m4a]/bestaudio[ext=webm]/best[ext=mp4]',
      '--output', join(directory, 'source.%(ext)s'),
      '--print', 'after_move:%(filepath)s',
    ], AUDIO_DOWNLOAD_ERROR)
    const input = stdout.trim()
    if (dirname(input) !== directory || !/^source\.(m4a|webm|mp4)$/.test(basename(input))) throw new Error(AUDIO_DOWNLOAD_ERROR)
    const source = await stat(input).catch(() => null)
    if (!source?.isFile()) throw new Error(AUDIO_DOWNLOAD_ERROR)
    if (source.size > 32 * 1024 * 1024) throw new Error('El audio de origen excede el tamaño máximo de descarga.')
    return await consume(input, directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export async function downloadLinkAudio(link, range, { mp3 = false } = {}) {
  let url
  try {
    url = await resolveVideoLink(link)
  } catch (error) {
    throw new Error(error.message === LINK_HELP ? AUDIO_LINK_HELP : AUDIO_DOWNLOAD_ERROR)
  }
  return withDownloadedAudio(url, (input, directory) => extractAudioFile(input, directory, range, { mp3 }))
}

export async function withMusicAudio(link, consume) {
  const youtube = parseYouTubeLink(link)
  if (!youtube && !parseVideoLink(link)) throw new Error(MUSIC_HELP)
  const url = youtube ?? await resolveVideoLink(link)
  return withDownloadedAudio(url, async (input, directory) => {
    const output = join(directory, 'musica.mp3')
    try {
      await exec('ffmpeg', ['-nostdin', '-v', 'error', '-i', input, '-map', '0:a:0',
        '-vn', '-c:a', 'libmp3lame', '-b:a', '128k', '-fs', String(MAX_AUDIO_BYTES), output], { timeout: 90_000 })
    } catch (error) {
      if (error.code === 'ENOENT') throw error
      throw new Error('No pude convertir el archivo a MP3. Prueba con un video que tenga sonido.')
    }
    if ((await stat(output)).size >= MAX_AUDIO_BYTES) throw new Error('El MP3 supera 15 MB. Prueba con un video más corto.')
    return await consume(await readFile(output))
  }, Boolean(youtube))
}
