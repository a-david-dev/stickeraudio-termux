import { areJidsSameUser, generateMessageIDV2, generateWAMessageFromContent, prepareWAMessageMedia, proto } from '@whiskeysockets/baileys'
import { STICKER_SIZE } from './sticker.js'

const refreshes = new WeakSet()
const statusOf = (error) => error.output?.statusCode ?? error.status

async function refreshVideo(socket, message) {
  if (refreshes.has(socket)) throw new Error('Ya hay una renovación de enlace pendiente.')
  refreshes.add(socket)
  let timer
  try {
    const refresh = Promise.resolve().then(() => socket.updateMediaMessage(message))
      .finally(() => refreshes.delete(socket))
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('El enlace no se renovó a tiempo.')), 15_000)
    })
    return await Promise.race([refresh, timeout])
  } finally {
    clearTimeout(timer)
  }
}

export async function downloadWhatsAppVideo(socket, request, key, download) {
  const fetchVideo = (video) => download(video, 'video', { options: { timeout: 30_000 } })
  try {
    return await fetchVideo(request.video)
  } catch (error) {
    const status = statusOf(error)
    console.error(`[${request.command}] Descarga de WhatsApp falló${status ? ` (HTTP ${status})` : ''}.`)
    const quoted = request.quotedKey
    const canRefresh = !quoted || (quoted.id && (!quoted.remoteJid || quoted.remoteJid === key.remoteJid))
    if ([403, 404, 410].includes(status) && canRefresh) {
      const sourceKey = quoted ? {
        id: quoted.id,
        remoteJid: key.remoteJid,
        participant: quoted.participant,
        fromMe: [socket.user?.id, socket.user?.lid].some((id) => id && quoted.participant && areJidsSameUser(id, quoted.participant)),
      } : key
      try {
        console.log(`[${request.command}] Solicitando un nuevo enlace del video a WhatsApp.`)
        const updated = await refreshVideo(socket, { key: sourceKey, message: { videoMessage: { ...request.video } } })
        return await fetchVideo(updated.message.videoMessage)
      } catch (retryError) {
        const retryStatus = statusOf(retryError)
        console.error(`[${request.command}] No se pudo recuperar el video${retryStatus ? ` (código ${retryStatus})` : ''}.`)
      }
    }
    throw new Error(`No pude descargar el video desde WhatsApp. Vuelve a enviarlo y responde con /${request.command}.`)
  }
}

export async function sendWithAck(socket, send) {
  const id = generateMessageIDV2(socket.user?.id)
  const [ack] = await Promise.all([
    socket.waitForMessage(id, 15_000),
    send(id),
  ])
  if (ack?.tag !== 'ack' || ack.attrs?.class !== 'message' || ack.attrs.id !== id) return false
  if (ack.attrs.error) throw new Error(`WhatsApp rechazó el mensaje (código ${ack.attrs.error}).`)
  return true
}

export async function sendAudio(socket, chat, audio, quoted, mimetype = 'audio/mpeg') {
  const content = await prepareWAMessageMedia(
    { audio, mimetype, ptt: false },
    { upload: socket.waUploadToServer }
  )
  return sendWithAck(socket, (messageId) => {
    const message = generateWAMessageFromContent(chat, content, {
      messageId, quoted, userJid: socket.user.id,
    })
    return socket.relayMessage(chat, message.message, { messageId })
  })
}

// Basado en el formato de sticker con sonido de NaufraBot Base.
function varint(value) {
  const bytes = []
  while (value > 127) {
    bytes.push((value & 127) | 128)
    value = Math.floor(value / 128)
  }
  return Buffer.from([...bytes, value])
}

function field(number, bytes) {
  return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes])
}

export function encodeSoundSticker(sticker, audio) {
  const animation = proto.Message.StickerMessage.encode(sticker).finish()
  const sound = proto.Message.AudioMessage.encode(audio).finish()
  // Dentro del StickerMessage el audio (26) viaja junto a premium (24 = 0) y
  // emojis (25 = 🔊): el cliente los usa para mostrar el botón de sonido.
  const premium = Buffer.concat([varint(24 << 3), varint(0)])
  const emojis = field(25, Buffer.from('🔊', 'utf8'))
  const withAudio = Buffer.concat([animation, premium, emojis, field(26, sound)])
  return field(134, field(1, field(26, withAudio)))
}

// Baileys rc14 todavía no expone audioStickerMessage en su esquema.
export function enableSoundStickerEncoding() {
  const encode = proto.Message.encode.bind(proto.Message)
  const writer = (bytes) => ({ finish: () => bytes })

  proto.Message.encode = function (message, output) {
    if (!output && message?.soundStickerBytes) return writer(message.soundStickerBytes)
    const device = message?.deviceSentMessage
    if (!output && device?.message?.soundStickerBytes) {
      const { deviceSentMessage, ...rest } = message
      const encoded = encode(rest).finish()
      const wrapper = [field(2, device.message.soundStickerBytes)]
      if (device.destinationJid) wrapper.unshift(field(1, Buffer.from(device.destinationJid)))
      if (device.phash) wrapper.push(field(3, Buffer.from(device.phash)))
      return writer(Buffer.concat([encoded, field(31, Buffer.concat(wrapper))]))
    }
    return encode(message, output)
  }
}

export async function sendSoundSticker(socket, chat, media, seconds, quoted) {
  const options = { upload: socket.waUploadToServer }
  const duration = Math.max(1, Math.min(10, Math.ceil(Number(seconds) || 10)))
  const { stickerMessage } = await prepareWAMessageMedia({ sticker: media.webp }, options)
  const { audioMessage } = await prepareWAMessageMedia({
    audio: media.ogg,
    mimetype: 'audio/ogg; codecs=opus',
    ptt: false,
    seconds: duration,
  }, options)
  stickerMessage.isAnimated = true
  stickerMessage.width = STICKER_SIZE
  stickerMessage.height = STICKER_SIZE
  stickerMessage.stickerSentTs = Date.now()
  stickerMessage.contextInfo = {
    stanzaId: quoted.key.id,
    participant: quoted.key.participant || quoted.key.remoteJid,
    quotedMessage: quoted.message,
  }
  audioMessage.seconds = duration

  const soundStickerBytes = encodeSoundSticker(stickerMessage, audioMessage)
  return sendWithAck(socket, (messageId) => socket.relayMessage(
    chat, { soundStickerBytes, audioStickerMessage: {} }, { messageId }
  ))
}
