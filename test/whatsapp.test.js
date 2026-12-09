import assert from 'node:assert/strict'
import { test } from 'node:test'
import { proto } from '@whiskeysockets/baileys'
import { attachStickerAudio, enableSoundStickerEncoding } from '../whatsapp.js'

test('the message wraps the sticker and its audio in audioStickerMessage', () => {
  enableSoundStickerEncoding()
  const fileSha256 = Uint8Array.from([1, 2, 3])
  const fileEncSha256 = Uint8Array.from([4, 5, 6])
  const sticker = { width: 512, height: 512, isAnimated: true, fileSha256, fileEncSha256 }
  const audio = { mimetype: 'audio/ogg; codecs=opus', seconds: 10, ptt: false }
  const encodedAudio = Buffer.from(proto.Message.AudioMessage.encode(audio).finish())
  attachStickerAudio(fileEncSha256, encodedAudio)
  const nextUpload = { ...sticker, fileEncSha256: Uint8Array.from([7, 8, 9]) }
  const otherAudio = Buffer.from(proto.Message.AudioMessage.encode({ ...audio, seconds: 5 }).finish())
  attachStickerAudio(nextUpload.fileEncSha256, otherAudio)

  // audioStickerMessage (134) encabeza el mensaje y el audio cierra el sticker.
  const bytes = Buffer.from(proto.Message.encode({ stickerMessage: sticker }).finish())
  assert.deepEqual([...bytes.subarray(0, 2)], [0xb2, 0x08])
  assert.ok(bytes.subarray(-encodedAudio.length).equals(encodedAudio))
  const next = Buffer.from(proto.Message.encode({ stickerMessage: nextUpload }).finish())
  assert.ok(next.subarray(-otherAudio.length).equals(otherAudio))
  // Dentro del sticker viajan premium (24 = 0) y emojis (25 = 🔊) antes del audio.
  assert.ok(bytes.includes(Buffer.from([0xc0, 0x01, 0x00])))
  assert.ok(bytes.includes(Buffer.from('🔊')))

  // Un sticker sin audio registrado viaja como StickerMessage normal.
  const plain = Buffer.from(proto.Message.encode({
    stickerMessage: { width: 512, fileSha256: Uint8Array.from([9, 9]) },
  }).finish())
  assert.deepEqual([...plain.subarray(0, 2)], [0xd2, 0x01])
  assert.ok(!plain.includes(Buffer.from('🔊')))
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
