import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import WebP from 'node-webpmux'

const exec = promisify(execFile)
export const MAX_SECONDS = 10
const MAX_VIDEO_BYTES = 64 * 1024 * 1024
const MAX_WEBP_BYTES = 500 * 1024
export const STICKER_SIZE = 512

async function creditSticker(webp) {
  const name = (process.env.STICKER_PACK_NAME?.trim() || 'StickerAudio').slice(0, 128)
  const author = (process.env.STICKER_AUTHOR?.trim() || 'david-dev').slice(0, 128)
  const id = createHash('sha256').update(JSON.stringify([name, author])).digest('hex').slice(0, 16)
  const fields = Buffer.from(JSON.stringify({
    'sticker-pack-id': `stickeraudio-${id}`,
    'sticker-pack-name': name,
    'sticker-pack-publisher': author,
  }), 'utf8')
  const header = Buffer.from('49492a00080000000100415707000000000016000000', 'hex')
  header.writeUInt32LE(fields.length, 14)
  const sticker = new WebP.Image()
  await sticker.load(webp)
  sticker.exif = Buffer.concat([header, fields])
  return sticker.save(null)
}

function unwrapMessage(content) {
  while (content?.ephemeralMessage?.message || content?.deviceSentMessage?.message) {
    content = content.ephemeralMessage?.message ?? content.deviceSentMessage.message
  }
  return content
}

export function getCommand(content) {
  const message = unwrapMessage(content)
  const text = message?.conversation ?? message?.extendedTextMessage?.text ?? message?.videoMessage?.caption
  const commandText = text?.trim()
  if (/^[/.]menu$/i.test(commandText ?? '')) return { command: 'menu' }
  const match = commandText?.match(/^\/(stl|musica)(?:\s+([\s\S]+))?$/i)
  if (!match) return
  const command = match[1].toLowerCase()
  const request = { command }
  let link = match[2]
  const duration = command === 'stl' && link?.match(/^([+-]?\d+(?:[.,]\d+)?)(?:\s*-\s*([+-]?\d+(?:[.,]\d+)?))?(?:\s+([\s\S]+))?$/)
  if (duration) {
    const seconds = Number(duration[1])
    if (duration[2] !== undefined) {
      const end = Number(duration[2])
      if (!/^\d+$/.test(duration[1]) || !/^\d+$/.test(duration[2]) || !Number.isSafeInteger(end)
        || end <= seconds || end - seconds > MAX_SECONDS) {
        return { command, error: `Elige un tramo de hasta ${MAX_SECONDS} segundos con inicio y fin enteros. Ejemplo: /stl 7-14 <enlace>.` }
      }
      request.startSeconds = seconds
      request.maxSeconds = end - seconds
    } else if (!/^\d+$/.test(duration[1]) || seconds < 1 || seconds > MAX_SECONDS) {
      return { command, error: `Escribe un número entero entre 1 y ${MAX_SECONDS}. Ejemplo: /stl 4 <enlace>.` }
    } else {
      request.maxSeconds = seconds
    }
    link = duration[3]
  }
  if (link) return { ...request, link }

  const context = message?.extendedTextMessage?.contextInfo
  const quoted = unwrapMessage(context?.quotedMessage)
  const video = message.videoMessage ?? quoted?.videoMessage
  if (command === 'musica' || !video) {
    return { ...request, link: quoted?.conversation?.trim() || quoted?.extendedTextMessage?.text?.trim() }
  }
  if (video.viewOnce || video.gifPlayback) return request
  return { ...request, video, quotedKey: message.videoMessage ? undefined : {
    id: context.stanzaId,
    participant: context.participant,
    remoteJid: context.remoteJid,
  } }
}

async function* limitVideo(source) {
  let bytes = 0
  for await (const chunk of source) {
    bytes += chunk.length
    if (bytes > MAX_VIDEO_BYTES) throw new Error('Envía un video de hasta 64 MB.')
    yield chunk
  }
}

export async function convertVideo(source, maxSeconds = MAX_SECONDS, startSeconds = 0) {
  const directory = await mkdtemp(join(tmpdir(), 'stickeraudio-'))
  try {
    const input = join(directory, 'input.mp4')
    const audio = join(directory, 'audio.ogg')
    const sticker = join(directory, 'sticker.webp')
    await pipeline(source, limitVideo, createWriteStream(input), { signal: AbortSignal.timeout(60_000) })

    const seek = startSeconds ? ['-ss', String(startSeconds)] : []
    const common = ['-nostdin', '-v', 'error', '-y', ...seek, '-t', String(maxSeconds), '-f', 'mov', '-i', input]
    const options = { timeout: 60_000 }
    try {
      await exec('ffmpeg', [...common, '-map', '0:a:0', '-vn', '-c:a', 'libopus',
        '-b:a', '32k', '-ac', '1', '-ar', '48000', '-application', 'voip', audio], options)
    } catch (error) {
      if (error.stderr?.includes('matches no streams')) throw new Error('El video debe tener una pista de audio.')
      throw error
    }

    const profiles = [
      [15, 72, STICKER_SIZE],
      [12, 68, STICKER_SIZE],
      [12, 56, 416],
      [10, 42, 256],
      [8, 32, 160],
      [8, 22, 128],
      [5, 25, 128],
    ]
    let colorFilter = ''
    for (const [fps, quality, resolution] of profiles) {
      const filter = [
        `fps=${fps}`,
        `scale=${resolution}:${resolution}:force_original_aspect_ratio=increase`,
        `crop=${resolution}:${resolution}`,
        `scale=${STICKER_SIZE}:${STICKER_SIZE}`,
        'setsar=1',
      ].join(',')
      const encode = () => exec('ffmpeg', [...common, '-map', '0:v:0', '-an', '-vf', colorFilter + filter,
        '-c:v', 'libwebp_anim', '-quality', String(quality), '-loop', '0', sticker], options)
      try {
        await encode()
      } catch (error) {
        const inputColor = error.stderr?.match(/Unsupported input[^\n]*? prim:(\S+) trc:(\S+) ->/)
        if (colorFilter || !inputColor) throw error
        const [, primaries, transfer] = inputColor
        const reset = []
        if (primaries === 'reserved') reset.push('color_primaries=unknown')
        if (transfer === 'reserved') reset.push('color_trc=unknown')
        if (reset.length === 0) throw error
        colorFilter = `setparams=${reset.join(':')},`
        await encode()
      }
      if ((await stat(sticker)).size > MAX_WEBP_BYTES) continue
      const webp = await creditSticker(await readFile(sticker))
      if (webp.length <= MAX_WEBP_BYTES) return { webp, ogg: await readFile(audio) }
    }
    throw new Error('El sticker supera 500 KB. Prueba con un video más corto.')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
