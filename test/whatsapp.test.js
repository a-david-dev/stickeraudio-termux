import assert from 'node:assert/strict'
import { test } from 'node:test'
import { proto } from '@whiskeysockets/baileys'
import { encodeSoundSticker, enableSoundStickerEncoding } from '../whatsapp.js'

test('the encoded sticker includes its audio for both the chat and the linked devices', () => {
  const sticker = { width: 512, height: 512, isAnimated: true }
  const audio = { mimetype: 'audio/ogg; codecs=opus', seconds: 10 }
  const bytes = encodeSoundSticker(sticker, audio)
  const encodedAudio = proto.Message.AudioMessage.encode(audio).finish()
  assert.deepEqual([...bytes.subarray(0, 2)], [0xb2, 0x08])
  assert.deepEqual(bytes.subarray(-encodedAudio.length), Buffer.from(encodedAudio))
  // El audio viaja con premium (24) = 0 y emojis (25) = 🔊 dentro del sticker.
  assert.ok(bytes.includes(Buffer.from('🔊')))
  assert.ok(bytes.includes(Buffer.from([0xc0, 0x01, 0x00])))

  enableSoundStickerEncoding()
  assert.deepEqual(proto.Message.encode({ soundStickerBytes: bytes }).finish(), bytes)
  const destinationJid = '123@s.whatsapp.net'
  const wrapped = proto.Message.encode({
    deviceSentMessage: { destinationJid, message: { soundStickerBytes: bytes } },
  }).finish()
  assert.ok(wrapped.includes(Buffer.from(destinationJid)))
  assert.ok(wrapped.includes(bytes))
  assert.equal(proto.Message.decode(proto.Message.encode({ conversation: 'hola' }).finish()).conversation, 'hola')
})

test('a send waits for the server acknowledgement and rejects the server error code', async () => {
  const { sendWithAck } = await import('../whatsapp.js')
  let waitedFor
  const socket = {
    async waitForMessage(id) {
      waitedFor = id
      return { tag: 'ack', attrs: { class: 'message', id } }
    },
  }
  assert.equal(await sendWithAck(socket, (id) => assert.equal(id, waitedFor)), true)

  socket.waitForMessage = async (id) => ({ tag: 'ack', attrs: { class: 'message', id, error: '479' } })
  await assert.rejects(sendWithAck(socket, () => {}), /rechazó.*479/)
  socket.waitForMessage = async () => undefined
  assert.equal(await sendWithAck(socket, () => {}), false)
})
