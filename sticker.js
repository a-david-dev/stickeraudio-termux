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
const MAX_AUDIO_BYTES = 15 * 1024 * 1024
const ffmpegOptions = { timeout: 60_000 }
export const STICKER_SIZE = 512

async function creditSticker(webp) {
  const name = (process.env.STICKER_PACK_NAME?.trim() || 'StickerAudio').slice(0, 128)
  const author = (process.env.STICKER_AUTHOR?.trim() || 'david-dev').slice(0, 128)
  const id = createHash('sha256').update(JSON.stringify([name, author])).digest('hex').slice(0, 16)
  // El audio se adjunta al mensaje de WhatsApp. El EXIF del WebP solo lleva el paquete.
  const meta = {
    'sticker-pack-id': `stickeraudio-${id}`,
    'sticker-pack-name': name,
    'sticker-pack-publisher': author,
    emojis: ['🔊'],
  }
  const fields = Buffer.from(JSON.stringify(meta), 'utf8')
  // TIFF big-endian con una entrada IFD0 (tag 0x5741, tipo UNDEFINED) y el JSON
  // en el offset 26: el layout exacto con el que WhatsApp escribe sus stickers.
  const header = Buffer.alloc(26)
  header[0] = 0x4d
  header[1] = 0x4d
  header[2] = 0x00
  header[3] = 0x2a
  header.writeUInt32BE(8, 4)
  header.writeUInt16BE(1, 8)
  header.writeUInt16BE(0x5741, 10)
  header.writeUInt16BE(7, 12)
  header.writeUInt32BE(fields.length, 14)
  header.writeUInt32BE(26, 18)
  header.writeUInt32BE(0, 22)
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

function timestampSeconds(text) {
  return text.split(':').reduce((seconds, part) => seconds * 60 + Number(part), 0)
}

// "/audio mp3 …" pide el audio como archivo MP3 en lugar de nota de voz Ogg.
// El token puede ir antes o después del tramo y solo se quita si va suelto,
// así nunca altera un enlace. Devuelve [hubo_bandera, texto_restante].
function takeMp3Flag(text) {
  if (!text) return [false, text]
  const stripped = text.replace(/(?:^|\s)mp3(?=\s|$)/i, '').replace(/^\s+/, '')
  return [stripped !== text, stripped]
}

export function getCommand(content) {
  const message = unwrapMessage(content)
  const audio = message?.audioMessage
  if (audio?.contextInfo?.stanzaId && !audio.viewOnce) {
    return { command: 'reemplazar', audio, replyTo: audio.contextInfo.stanzaId }
  }
  const text = message?.conversation ?? message?.extendedTextMessage?.text ?? message?.videoMessage?.caption
  const commandText = text?.trim()
  if (/^[/.]menu$/i.test(commandText ?? '')) return { command: 'menu' }
  const match = commandText?.match(/^\/(stl|musica|audio|reemplazar)(?:\s+([\s\S]+))?$/i)
  if (!match) return
  const command = match[1].toLowerCase()
  const request = { command }
  let link = match[2]
  let wantsMp3 = false
  // Encuadre opcional de /stl: "abajo" recorta viendo lo de abajo del video,
  // "arriba" viendo lo de arriba y "fondo" muestra el video completo sobre su fondo difuminado.
  const framing = command === 'stl' ? link?.match(/^(abajo|arriba|fondo)(?=\s|$)/) : undefined
  if (framing) {
    request.crop = { abajo: 'bottom', arriba: 'top', fondo: 'blur' }[framing[1]]
    link = link.slice(framing[1].length).replace(/^\s+/, '') || undefined
  }
  if (command === 'audio') [wantsMp3, link] = takeMp3Flag(link)
  if (command === 'audio' && /^[+\-\d]/.test(link ?? '')) {
    const range = link.match(/^(\d+(?::[0-5]\d)?)\s*-\s*(\d+(?::[0-5]\d)?)(?:\s+([\s\S]+))?$/)
    const start = range ? timestampSeconds(range[1]) : NaN
    const end = range ? timestampSeconds(range[2]) : NaN
    if (!Number.isSafeInteger(end) || !(start < end)) {
      return { command, error: 'Indica el inicio y el fin del audio, en segundos o minutos:segundos. Ejemplo: /audio 1:20-2:05 <enlace>.' }
    }
    request.startSeconds = start
    request.maxSeconds = end - start
    link = range[3]
    const [rangeMp3, rest] = takeMp3Flag(link)
    wantsMp3 ||= rangeMp3
    link = rest
  }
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
  if (wantsMp3) request.mp3 = true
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

async function* limitMedia(source, maxBytes, error) {
  let bytes = 0
  for await (const chunk of source) {
    bytes += chunk.length
    if (bytes > maxBytes) throw new Error(error)
    yield chunk
  }
}

async function withVideoFile(source, convert) {
  const directory = await mkdtemp(join(tmpdir(), 'stickeraudio-'))
  try {
    const input = join(directory, 'input.mp4')
    await pipeline(source, (stream) => limitMedia(stream, MAX_VIDEO_BYTES, 'Envía un video de hasta 64 MB.'),
      createWriteStream(input), { signal: AbortSignal.timeout(60_000) })
    return await convert(input, directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function writeAudio(inputArgs, audio, encoderArgs) {
  try {
    return await exec('ffmpeg', [...inputArgs, '-map', '0:a:0', '-vn', ...encoderArgs, audio], ffmpegOptions)
  } catch (error) {
    if (error.stderr?.includes('matches no streams')) throw new Error('El video debe tener una pista de audio.')
    if (/Output file is empty|Empty output/.test(error.stderr ?? '')) throw new Error('El tramo indicado no contiene audio. Revisa el inicio y el fin.')
    throw error
  }
}

function writeOpus(inputArgs, audio, audioArgs) {
  return writeAudio(inputArgs, audio, ['-c:a', 'libopus', '-ar', '48000', ...audioArgs])
}

// El mismo encoder que /musica (libmp3lame), a 192k para música completa.
const MP3_ENCODER_ARGS = ['-c:a', 'libmp3lame', '-b:a', '192k', '-ac', '2']

export async function extractAudioFile(input, directory, range, { mp3 = false } = {}) {
  const audio = join(directory, mp3 ? 'audio.mp3' : 'audio.ogg')
  const format = input.endsWith('.webm') ? 'matroska' : 'mov'
  const trim = range ? ['-abort_on', 'empty_output', '-ss', String(range.startSeconds), '-t', String(range.maxSeconds)] : []
  const encoder = mp3 ? MP3_ENCODER_ARGS
    : ['-c:a', 'libopus', '-ar', '48000', '-b:a', '64k', '-ac', '2', '-application', 'audio']
  await writeAudio(['-nostdin', '-v', 'error', '-y', ...trim, '-f', format, '-i', input], audio,
    [...encoder, '-fs', String(MAX_AUDIO_BYTES)])
  if ((await stat(audio)).size >= MAX_AUDIO_BYTES) throw new Error('El audio supera 15 MB. Prueba con un video más corto.')
  return readFile(audio)
}

export function extractVideoAudio(source, range, options) {
  return withVideoFile(source, (input, directory) => extractAudioFile(input, directory, range, options))
}

export function withReplacedVideoAudio(source, downloadAudio, consume) {
  return withVideoFile(source, async (input, directory) => {
    const audio = join(directory, 'audio-input')
    const output = join(directory, 'video.mp4')
    await pipeline(await downloadAudio(), (stream) => limitMedia(stream, MAX_AUDIO_BYTES, 'Envía un audio de hasta 15 MB.'),
      createWriteStream(audio), { signal: AbortSignal.timeout(60_000) })
    await exec('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-abort_on', 'empty_output',
      '-protocol_whitelist', 'file', '-f', 'mov', '-i', input,
      '-protocol_whitelist', 'file', '-format_whitelist', 'ogg,mov,mp3,aac,wav,matroska,webm,amr', '-i', audio,
      '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k',
      '-af', 'apad', '-shortest', '-fs', String(MAX_VIDEO_BYTES), '-movflags', '+faststart', output], ffmpegOptions)
    if ((await stat(output)).size >= MAX_VIDEO_BYTES) throw new Error('El video resultante supera 64 MB.')
    return await consume(output)
  })
}

// Los perfiles van de mejor a peor y la resolución es el lado del recorte
// cuadrado antes de re-escalar a 512 (requisito de WhatsApp). En el chat los
// stickers se ven a ~200 px: arriba se prioriza el fps (fluidez) y en el fondo
// la calidad de imagen — bajar a 5 fps con q40/224px se ve mucho más limpio
// que 6 fps con q30/192px al mismo presupuesto de bytes.
// El denoise suave quita el grano típico de los videos de redes sociales,
// que se comía el presupuesto de los 500 KB del WebP.
const DENOISE_FILTER = 'hqdn3d=1.5:1.2:4:4'

/** Forma de onda de 64 barras (0-100, pico = 100) que WhatsApp dibuja en el audio del sticker. */
export async function computeAudioWaveform(oggFile, bars = 64) {
  try {
    const { stdout } = await exec('ffmpeg', ['-nostdin', '-v', 'error', '-i', oggFile,
      '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '48000', '-f', 's16le', 'pipe:1'],
      { timeout: 30_000, maxBuffer: 16 * 1024 * 1024, encoding: 'buffer' })
    const samples = Math.floor(stdout.length / 2)
    if (!samples) return undefined
    const levels = new Array(bars).fill(0)
    const perBar = Math.max(1, Math.floor(samples / bars))
    for (let bar = 0; bar < bars; bar++) {
      const from = bar * perBar
      const to = Math.min(samples, from + perBar)
      let sum = 0
      for (let i = from; i < to; i++) sum += Math.abs(stdout.readInt16LE(i * 2))
      levels[bar] = to > from ? sum / (to - from) : 0
    }
    const peak = Math.max(...levels) || 1
    return Uint8Array.from(levels.map((level) => Math.round((level / peak) * 100)))
  } catch (error) {
    console.error('[sticker] No pude calcular la forma de onda:', error.message)
    return undefined
  }
}

export function convertVideo(source, maxSeconds = MAX_SECONDS, startSeconds = 0, { crop } = {}) {
  return withVideoFile(source, async (input, directory) => {
    const audio = join(directory, 'audio.ogg')
    const sticker = join(directory, 'sticker.webp')
    const seek = startSeconds ? ['-ss', String(startSeconds)] : []
    const common = ['-nostdin', '-v', 'error', '-y', ...seek, '-t', String(maxSeconds), '-f', 'mov', '-i', input]
    // La higiene de timestamps (first_pts=0 + make_zero) y el retirar metadatos
    // son requisito del reproductor de WhatsApp: sin ella el audio del sticker
    // puede llegar sin poder reproducirse.
    let stdout = ''
    let durationSeconds
    try {
      ({ stdout } = await writeOpus([...common, '-progress', 'pipe:1'], audio,
        ['-af', 'aresample=48000:first_pts=0', '-map_metadata', '-1', '-avoid_negative_ts', 'make_zero',
          '-b:a', '32k', '-ac', '1', '-application', 'audio']))
    } catch (error) {
      if (error.message !== 'El video debe tener una pista de audio.') throw error
      // Video sin pista de audio: el sticker se crea mudo, solo con el WebP.
    }
    if (stdout) {
      const lastTime = [...stdout.matchAll(/^out_time_us=(\d+)\r?$/gm)].at(-1)
      durationSeconds = lastTime ? Number(lastTime[1]) / 1_000_000 : undefined
    }

    const profiles = [
      [15, 72, STICKER_SIZE],
      [12, 68, STICKER_SIZE],
      [12, 56, 416],
      [12, 46, 320],
      [10, 42, 256],
      [8, 38, 224],
      [6, 36, 224],
      [5, 40, 224],
      [5, 34, 208],
      [5, 30, 176],
      [5, 26, 160],
      [4, 22, 128],
      [4, 18, 96],
      [3, 16, 80],
    ]
    let colorFilter = ''
    for (const [fps, quality, resolution] of profiles) {
      const filter = [
        DENOISE_FILTER,
        `fps=${fps}`,
        crop === 'blur'
          ? `split[a][b];[a]scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=increase,crop=${STICKER_SIZE}:${STICKER_SIZE},gblur=sigma=25[bg];[b]scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1`
          : [
            `scale=${resolution}:${resolution}:force_original_aspect_ratio=increase`,
            crop === 'bottom'
              ? `crop=${resolution}:${resolution}:(in_w-${resolution})/2:in_h-${resolution}`
              : crop === 'top'
                ? `crop=${resolution}:${resolution}:(in_w-${resolution})/2:0`
                : `crop=${resolution}:${resolution}`,
            `scale=${STICKER_SIZE}:${STICKER_SIZE}`,
            'setsar=1',
          ].join(','),
      ].join(',')
      const encode = () => exec('ffmpeg', [...common, '-map', '0:v:0', '-an', '-vf', colorFilter + filter,
        '-c:v', 'libwebp_anim', '-quality', String(quality), '-loop', '0', sticker], ffmpegOptions)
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
      if (webp.length <= MAX_WEBP_BYTES) {
        const ogg = stdout ? await readFile(audio) : undefined
        const waveform = stdout ? await computeAudioWaveform(audio) : undefined
        return { webp, ogg, waveform, durationSeconds }
      }
    }
    throw new Error('El sticker supera 500 KB. Prueba con un video más corto.')
  })
}
