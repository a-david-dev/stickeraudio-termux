import { generateMessageIDV2, prepareWAMessageMedia, proto } from '@whiskeysockets/baileys'
import { STICKER_SIZE } from './sticker.js'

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
  const withAudio = Buffer.concat([animation, field(26, sound)])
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
