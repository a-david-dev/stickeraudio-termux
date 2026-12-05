import { setTimeout as sleep } from 'node:timers/promises'
import { downloadContentFromMessage, jidNormalizedUser } from '@whiskeysockets/baileys'
import { downloadSunoAudio as openSunoAudio, parseSunoLink } from './suno.js'
import { downloadLinkAudio as openLinkAudio, withMusicAudio as openMusicAudio, withVideoLink as openVideoLink } from './video-link.js'
import { convertVideo, extractVideoAudio, getCommand, MAX_SECONDS, withReplacedVideoAudio } from './sticker.js'
import { downloadWhatsAppVideo, sendAudio as sendWhatsAppAudio, sendSoundSticker, sendWithAck } from './whatsapp.js'

const HELP = 'Responde a un video con audio o a un enlace público de Facebook, Instagram o TikTok con /stl. También puedes poner /stl como pie del video o escribir /stl <enlace>. Usa /stl 4 para los primeros 4 segundos o /stl 7-14 para elegir un tramo.'
const AUDIO_HELP = 'Responde a un video o enlace con /audio. También puedes escribir /audio en el pie del video o usar /audio <enlace> con Facebook, Instagram, TikTok o una canción de Suno. El enlace de Suno también funciona solo. Agrega mp3 para recibirlo como archivo: /audio mp3 <enlace>.'
const REPLACE_HELP = 'Escribe /reemplazar en el pie de un video o como respuesta a ese video.'
const REPLACE_WINDOW_MS = 5 * 60_000
const MAX_VIDEO_SELECTIONS = 32
const MUSIC_ENABLED = false
const MUSIC_HELP = 'Escribe /musica <enlace> o responde con /musica a un enlace público de YouTube, Facebook, Instagram o TikTok.'
const MAX_WAITING = 10
const STICKER_PAUSE_MS = 60_000
const MENU = [
  '🎬 *StickerAudio*',
  '',
  '*Stickers con sonido*',
  `*/stl* · Hasta ${MAX_SECONDS} segundos`,
  '*/stl 4* · Primeros 4 segundos',
  '*/stl 7-14* · Del segundo 7 al 14',
  '',
  '*Extraer audio*',
  '*/audio* · Audio completo',
  '*/audio 1:20-2:05* · Solo ese tramo',
  '*/audio mp3 <enlace>* · Como archivo MP3',
  '*Suno* · Envía el enlace de la canción.',
  ...(MUSIC_ENABLED ? ['*/musica <enlace>* · Audio en MP3'] : []),
  '',
  '*Cambiar audio de un video*',
  '*/reemplazar* · Selecciona el video.',
  'Luego respóndele con el audio nuevo.',
  '',
  '*Cómo usarlo*',
  '• Responde a un video o a un enlace.',
  '• También puedes usar el pie del video.',
  '• Para pegar un enlace, ponlo al final.',
  '  */stl 4 <enlace>*',
  'Facebook · Instagram · TikTok',
  '',
  '⏳ En cola o convirtiendo',
  '✅ Aceptado · ⚠️ Sin confirmar · ❌ Error',
  'Pausa de 1 minuto entre stickers.',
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
  downloadSuno = openSunoAudio,
  convert = convertVideo,
  extractAudio = extractVideoAudio,
  replaceAudio = withReplacedVideoAudio,
  sendAudio = sendWhatsAppAudio,
  sendSticker = sendSoundSticker,
  waitAfterSticker = sleep,
} = {}) {
  const seen = new Set()
  const videoSelections = new Map()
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
    const replacing = request.command === 'reemplazar'
    const where = chat.endsWith('@g.us') ? 'grupo' : 'chat'
    let selectionKey, selection
    if (replacing) {
      const senderJid = where === 'grupo' ? message.key.participant || message.key.participantAlt : chat
      const sender = message.key.fromMe ? 'self' : jidNormalizedUser(senderJid)
      if (!sender) return
      selectionKey = `${chat}:${sender}`
      if (request.audio) {
        selection = videoSelections.get(selectionKey)
        if (!selection) return
        if (selection.expiresAt <= Date.now()) {
          videoSelections.delete(selectionKey)
          return
        }
        if (selection.videoId !== request.replyTo || Number(message.messageTimestamp) < selection.timestamp) return
      }
    }
    seen.add(key)
    if (seen.size > 512) seen.delete(seen.values().next().value)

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
    if (replacing && !selection) {
      const videoId = request.quotedKey ? request.quotedKey.id : id
      if (!request.video || !videoId) return reply(REPLACE_HELP)
      videoSelections.delete(selectionKey)
      if (videoSelections.size >= MAX_VIDEO_SELECTIONS) videoSelections.delete(videoSelections.keys().next().value)
      videoSelections.set(selectionKey, {
        request, key: message.key, videoId,
        timestamp: Number(message.messageTimestamp), expiresAt: Date.now() + REPLACE_WINDOW_MS,
      })
      return reply('Responde al video original con el audio nuevo en los próximos 5 minutos.')
    }
    if (audioOnly && !request.video && !request.link) return reply(AUDIO_HELP)
    if (!selection && !request.link && !request.video) return reply(music ? MUSIC_HELP : HELP)
    if (pending >= MAX_WAITING + 1) return reply('La cola está llena. Intenta de nuevo en un momento.')
    if (selection) videoSelections.delete(selectionKey)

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
      if (selection) {
        const source = await downloadWhatsAppVideo(socket, selection.request, selection.key, download)
        const downloadAudio = () => download(request.audio, 'audio', { options: { timeout: 30_000 } }).catch(() => {
          throw new Error('No pude descargar el audio. Usa /reemplazar y vuelve a responder con un audio recién enviado.')
        })
        const confirmed = await replaceAudio(source, downloadAudio, (path) => sendWithAck(socket,
          (messageId) => socket.sendMessage(chat, { video: { url: path }, mimetype: 'video/mp4' }, { quoted: message, messageId })))
        logAck(request.command, confirmed)
        await react(confirmed ? '✅' : '⚠️')
        return
      }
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
        const suno = Boolean(request.link && parseSunoLink(request.link))
        const mp3 = request.mp3 === true
        console.log(`[audio] Descargando ${suno ? 'la canción de Suno' : 'el video y extrayendo el audio'}${mp3 ? ' en MP3' : ''}.`)
        const range = request.maxSeconds === undefined ? undefined : {
          startSeconds: request.startSeconds,
          maxSeconds: request.maxSeconds,
        }
        const audio = request.link
          ? (suno
              ? await downloadSuno(request.link, range, { mp3 })
              : await downloadLinkAudio(request.link, range, { mp3 }))
          : await extractAudio(await downloadWhatsAppVideo(socket, request, message.key, download), range, { mp3 })
        const confirmed = await sendAudio(socket, chat, audio, message, mp3 ? 'audio/mpeg' : 'audio/ogg; codecs=opus')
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
        const duration = media?.durationSeconds || (remaining > 0 ? remaining : maxSeconds)
        return sendSticker(socket, chat, media, Math.min(duration, maxSeconds), message)
      }
      const confirmed = request.link
        ? await withVideoLink(request.link, convertAndSend, maxSeconds, startSeconds)
        : await convertAndSend(await downloadWhatsAppVideo(socket, request, message.key, download), request.video.seconds, startSeconds)
      logAck(request.command, confirmed)
      await Promise.all([react(confirmed ? '✅' : '⚠️'), waitAfterSticker(STICKER_PAUSE_MS)])
    } catch (error) {
      console.error(`[${request.command}] No se pudo crear o enviar el archivo:`, error.message)
      await react('❌')
      const conversionError = replacing ? 'No pude combinar los archivos. Prueba con otro MP4 y otro audio.'
        : 'No pude convertir el video. Prueba con otro MP4 con audio.'
      const help = error.code === 'ENOENT'
        ? 'Instala FFmpeg en Termux con pkg install ffmpeg.'
        : error.stderr ? conversionError : error.message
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
