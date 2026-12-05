import { setTimeout as sleep } from 'node:timers/promises'
import { downloadContentFromMessage } from '@whiskeysockets/baileys'
import { downloadLinkAudio as openLinkAudio, withMusicAudio as openMusicAudio, withVideoLink as openVideoLink } from './video-link.js'
import { convertVideo, extractVideoAudio, getCommand, MAX_SECONDS } from './sticker.js'
import { downloadWhatsAppVideo, sendAudio as sendWhatsAppAudio, sendSoundSticker, sendWithAck } from './whatsapp.js'

const HELP = 'Responde a un video con audio o a un enlace público de Facebook, Instagram o TikTok con /stl. También puedes poner /stl como pie del video o escribir /stl <enlace>. Usa /stl 4 para los primeros 4 segundos o /stl 7-14 para elegir un tramo.'
const AUDIO_HELP = 'Responde a un video o enlace con /audio. También puedes escribir /audio en el pie del video o usar /audio <enlace> con Facebook, Instagram o TikTok.'
const MUSIC_ENABLED = false
const MUSIC_HELP = 'Escribe /musica <enlace> o responde con /musica a un enlace público de YouTube, Facebook, Instagram o TikTok.'
const MAX_WAITING = 10
const STICKER_PAUSE_MS = 60_000
const MENU = [
  '🎬 *StickerAudio*\n',
  `*/stl* — Crea un sticker de hasta ${MAX_SECONDS} segundos de un video de WhatsApp o de un enlace público de Facebook, Instagram o TikTok.`,
  '*/stl 4* — Usa los primeros 4 segundos. Con un enlace directo, escribe */stl 4 <enlace>.*',
  '*/stl 7-14* — Usa desde el segundo 7 hasta el 14. También puedes escribir */stl 7-14 <enlace>.*',
  '*/audio* — Extrae el sonido de un video adjunto o de un enlace público de Facebook, Instagram o TikTok. Responde al video o enlace, o escribe */audio <enlace>.*',
  '*/audio 1:20-2:05* — Extrae solo ese tramo. Puedes agregar el enlace al final.',
  'Después de enviar un sticker, el bot espera 1 minuto antes de procesar el siguiente.',
  ...(MUSIC_ENABLED ? ['*/musica <enlace>* — Envía un MP3.'] : []),
  '\n⏳ En espera o convirtiendo · ✅ Aceptado por WhatsApp · ⚠️ Sin confirmación · ❌ Error',
].join('\n')

function logAck(command, confirmed) {
  console.log(`[WhatsApp] /${command}: ${confirmed ? 'servidor aceptó la respuesta.' : 'sin confirmación del servidor.'}`)
}

export function createMessageHandler({
  startedAt = Math.floor(Date.now() / 1000),
  download = downloadContentFromMessage,
  withVideoLink = openVideoLink,
  withMusicAudio = openMusicAudio,
  downloadLinkAudio = openLinkAudio,
  convert = convertVideo,
  extractAudio = extractVideoAudio,
  sendAudio = sendWhatsAppAudio,
  sendSticker = sendSoundSticker,
  waitAfterSticker = sleep,
} = {}) {
  const seen = new Set()
  let lastTurn = Promise.resolve()
  let pending = 0

  async function handleMessage(socket, message, type) {
    const chat = message.key?.remoteJid
    if (!chat || !/@(?:g\.us|lid|s\.whatsapp\.net)$/.test(chat)) return
    if (type === 'append' && !(Number(message.messageTimestamp) >= startedAt)) return
    const request = getCommand(message.message)
    if (!request) return

    const id = message.key.id
    const key = `${chat}:${id}`
    if (!id || seen.has(key)) return
    seen.add(key)
    if (seen.size > 512) seen.delete(seen.values().next().value)

    const where = chat.endsWith('@g.us') ? 'grupo' : 'chat'
    console.log(`[comando] /${request.command} · ${where} · ${type}`)
    const reply = (text) => socket.sendMessage(chat, { text }, { quoted: message })
    if (request.command === 'menu') {
      const confirmed = await sendWithAck(socket, (messageId) => socket.sendMessage(chat, { text: MENU }, { messageId }))
      logAck('menu', confirmed)
      return
    }
    const music = request.command === 'musica'
    const audioOnly = request.command === 'audio'
    if (music && !MUSIC_ENABLED) return reply('La descarga de música está pausada por ahora.')
    if (request.error) return reply(request.error)
    if (audioOnly && !request.video && !request.link) return reply(AUDIO_HELP)
    if (!request.link && !request.video) return reply(music ? MUSIC_HELP : HELP)
    if (pending >= MAX_WAITING + 1) return reply('La cola está llena. Intenta de nuevo en un momento.')

    const react = async (text) => {
      try {
        await socket.sendMessage(chat, { react: { text, key: message.key } })
      } catch (error) {
        console.error('[reacción]', error.message)
      }
    }

    const previousTurn = lastTurn
    const turn = Promise.withResolvers()
    lastTurn = turn.promise
    pending++
    try {
      const waitingReaction = react('⏳')
      await previousTurn
      await waitingReaction
      if (music) {
        console.log('[musica] Descargando y convirtiendo a MP3.')
        const confirmed = await withMusicAudio(request.link, (audio) => {
          console.log(`[musica] MP3 listo (${audio.length} bytes). Subiendo como audio de WhatsApp.`)
          return sendAudio(socket, chat, audio, message)
        })
        logAck(request.command, confirmed)
        await react(confirmed ? '✅' : '⚠️')
        return
      }
      if (audioOnly) {
        console.log('[audio] Descargando el video y extrayendo el audio.')
        const range = request.maxSeconds === undefined ? undefined : {
          startSeconds: request.startSeconds,
          maxSeconds: request.maxSeconds,
        }
        const audio = request.link
          ? await downloadLinkAudio(request.link, range)
          : await extractAudio(await downloadWhatsAppVideo(socket, request, message.key, download), range)
        const confirmed = await sendAudio(socket, chat, audio, message, 'audio/ogg; codecs=opus')
        logAck(request.command, confirmed)
        await react(confirmed ? '✅' : '⚠️')
        return
      }
      const maxSeconds = request.maxSeconds ?? MAX_SECONDS
      const startSeconds = request.startSeconds ?? 0
      console.log(`[stl] Descargando el video y convirtiendo hasta ${maxSeconds} segundos desde el segundo ${startSeconds}.`)
      async function convertAndSend(input, seconds, start = 0) {
        const media = await convert(input, maxSeconds, start)
        const remaining = Number(seconds) - start
        return sendSticker(socket, chat, media, Math.min(remaining > 0 ? remaining : maxSeconds, maxSeconds), message)
      }
      const confirmed = request.link
        ? await withVideoLink(request.link, convertAndSend, maxSeconds, startSeconds)
        : await convertAndSend(await downloadWhatsAppVideo(socket, request, message.key, download), request.video.seconds, startSeconds)
      logAck(request.command, confirmed)
      await Promise.all([react(confirmed ? '✅' : '⚠️'), waitAfterSticker(STICKER_PAUSE_MS)])
    } catch (error) {
      console.error(`[${request.command}] No se pudo crear o enviar el archivo:`, error.message)
      await react('❌')
      const help = error.code === 'ENOENT'
        ? 'Instala FFmpeg en Termux con pkg install ffmpeg.'
        : error.stderr ? 'No pude convertir el video. Prueba con otro MP4 con audio.' : error.message
      await reply(help)
    } finally {
      pending--
      turn.resolve()
    }
  }

  return async (socket, { type, messages }) => {
    if (type !== 'notify' && type !== 'append') return
    if (process.env.DEBUG === '1') console.log(`[WhatsApp] ${messages.length} mensaje(s) · ${type}`)
    await Promise.all(messages.map((message) => handleMessage(socket, message, type)
      .catch((error) => console.error('[WhatsApp] No se pudo responder:', error.message))))
  }
}
