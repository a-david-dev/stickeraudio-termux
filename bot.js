import { downloadContentFromMessage } from '@whiskeysockets/baileys'
import { convertVideo, getCommand } from './sticker.js'
import { downloadStickerVideo, sendSoundSticker, sendWithAck } from './whatsapp.js'

const HELP = 'Responde a un video con audio con /st o pon /st como pie del video.'
const MENU = '🎬 *StickerAudio*\n\n*/st* — Responde a un video con audio o escribe /st como pie del video. Uso los primeros 10 segundos.\n\n⏳ Convirtiendo · ✅ Aceptado por WhatsApp · ⚠️ Sin confirmación · ❌ Error'

function logAck(command, confirmed) {
  console.log(`[WhatsApp] /${command}: ${confirmed ? 'servidor aceptó la respuesta.' : 'sin confirmación del servidor.'}`)
}

export function createMessageHandler({
  startedAt = Math.floor(Date.now() / 1000),
  download = downloadContentFromMessage,
  convert = convertVideo,
  sendSticker = sendSoundSticker,
} = {}) {
  const seen = new Set()
  let processing = false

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
    if (!request.video) return reply(HELP)
    if (processing) return reply('Estoy convirtiendo otro video. Intenta de nuevo en un momento.')

    const react = (text) => socket.sendMessage(chat, { react: { text, key: message.key } })
      .catch((error) => console.error('[reacción]', error.message))

    processing = true
    try {
      await react('⏳')
      console.log('[st] Descargando el video y convirtiendo hasta 10 segundos.')
      const input = await downloadStickerVideo(socket, request, message.key, download)
      const media = await convert(input)
      const confirmed = await sendSticker(socket, chat, media, request.video.seconds, message)
      logAck('st', confirmed)
      await react(confirmed ? '✅' : '⚠️')
    } catch (error) {
      console.error('[st] No se pudo crear o enviar el sticker:', error.message)
      await react('❌')
      const help = error.code === 'ENOENT'
        ? 'Instala FFmpeg en Termux con pkg install ffmpeg.'
        : error.stderr ? 'No pude convertir el video. Prueba con otro MP4 con audio.' : error.message
      await reply(help)
    } finally {
      processing = false
    }
  }

  return async (socket, { type, messages }) => {
    if (type !== 'notify' && type !== 'append') return
    if (process.env.DEBUG === '1') console.log(`[WhatsApp] ${messages.length} mensaje(s) · ${type}`)
    await Promise.all(messages.map((message) => handleMessage(socket, message, type)
      .catch((error) => console.error('[WhatsApp] No se pudo responder:', error.message))))
  }
}
