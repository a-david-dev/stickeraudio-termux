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

// Stickers con sonido: viajan como audioStickerMessage (campo 134, un
// FutureProofMessage) cuyo mensaje interno lleva el StickerMessage en su campo
// 26, y dentro del sticker viajan premium (24 = 0), emojis (25 = 🔊) y el
// AudioMessage completo (26). Sin el wrapper el cliente ni siquiera muestra el
// botón de sonido. El audio se registra por el fileSha256 del sticker y el
// parche de Message.encode lo envuelve en cada codificación — incluidas las
// re-cifradas que WhatsApp pide cuando a algún receptor le falla el descifrado
// (sin esto, el reenvío llega mudo).
const AUDIO_ATTACHMENT_TTL_MS = 60 * 60 * 1000
const MAX_AUDIO_ATTACHMENTS = 200
const audioAttachments = new Map()
const SOUND_PATCH = Symbol.for('stickeraudio.sticker-encode')

const attachmentKey = (fileSha256) => Buffer.from(fileSha256).toString('base64')

export function attachStickerAudio(fileSha256, audioBytes) {
  const key = attachmentKey(fileSha256)
  audioAttachments.delete(key)
  audioAttachments.set(key, { bytes: Buffer.from(audioBytes), at: Date.now() })
  while (audioAttachments.size > MAX_AUDIO_ATTACHMENTS) {
    audioAttachments.delete(audioAttachments.keys().next().value)
  }
}

function registeredAudioFor(fileSha256) {
  const key = attachmentKey(fileSha256)
  const entry = audioAttachments.get(key)
  if (!entry) return undefined
  if (Date.now() - entry.at > AUDIO_ATTACHMENT_TTL_MS) {
    audioAttachments.delete(key)
    return undefined
  }
  return entry.bytes
}

// Parchea Message.encode para que el sticker con audio registrado viaje como
// audioStickerMessage. Seguro llamarlo más de una vez.
export function enableSoundStickerEncoding() {
  const Message = proto.Message
  if (Message.encode[SOUND_PATCH]) return
  const original = Message.encode.bind(Message)
  const patched = function (message, writer) {
    const audioBytes = message?.stickerMessage?.fileSha256
      ? registeredAudioFor(message.stickerMessage.fileSha256) : undefined
    if (message && typeof message === 'object' && audioBytes) {
      const { stickerMessage, ...rest } = message
      const result = original.call(this, rest, writer)
      try {
        result.uint32((134 << 3) | 2).fork()   // audioStickerMessage
        result.uint32((1 << 3) | 2).fork()     // FutureProofMessage.message
        result.uint32((26 << 3) | 2).fork()    // stickerMessage
        proto.Message.StickerMessage.encode(stickerMessage, result)
        result.uint32((24 << 3) | 0).uint32(0)          // premium = 0
        result.uint32((25 << 3) | 2).string('🔊')       // emojis
        result.uint32((26 << 3) | 2).bytes(audioBytes)  // audioMessage
        result.ldelim()
        result.ldelim()
        result.ldelim()
      } catch (error) {
        console.error('[sonido] No pude envolver el sticker con audio:', error.message)
      }
      return result
    }
    return original.call(this, message, writer)
  }
  patched[SOUND_PATCH] = true
  Message.encode = patched
}

export async function sendSoundSticker(socket, chat, media, seconds, quoted) {
  const options = { upload: socket.waUploadToServer }
  const duration = Math.max(1, Math.min(10, Math.ceil(Number(seconds) || 10)))
  const uploadedAudio = await prepareWAMessageMedia({
    audio: media.ogg,
    mimetype: 'audio/ogg; codecs=opus',
    ptt: false,
    seconds: duration,
  }, options)
  const uploadedSticker = await prepareWAMessageMedia({ sticker: media.webp }, options)
  // El AudioMessage del sticker se arma explícito: ptt y la forma de onda son
  // los campos con los que el cliente reproduce y dibuja el sonido.
  const audio = uploadedAudio.audioMessage
  const audioMessageBytes = proto.Message.AudioMessage.encode(proto.Message.AudioMessage.create({
    url: audio.url,
    mimetype: 'audio/ogg; codecs=opus',
    fileSha256: audio.fileSha256,
    fileLength: audio.fileLength,
    seconds: duration,
    ptt: true,
    mediaKey: audio.mediaKey,
    fileEncSha256: audio.fileEncSha256,
    directPath: audio.directPath,
    mediaKeyTimestamp: audio.mediaKeyTimestamp ?? Math.floor(Date.now() / 1000),
    ...(media.waveform ? { waveform: media.waveform } : {}),
  })).finish()

  const stickerMessage = uploadedSticker.stickerMessage
  stickerMessage.isAnimated = true
  stickerMessage.width = STICKER_SIZE
  stickerMessage.height = STICKER_SIZE
  attachStickerAudio(stickerMessage.fileSha256, audioMessageBytes)

  const message = generateWAMessageFromContent(chat, { stickerMessage }, {
    quoted, userJid: socket.user.id,
  })
  return sendWithAck(socket, (messageId) => socket.relayMessage(chat, message.message, { messageId }))
}
