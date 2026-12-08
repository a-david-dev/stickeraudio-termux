import assert from 'node:assert/strict'
import { test } from 'node:test'
import { proto } from '@whiskeysockets/baileys'
import { attachStickerAudio, enableSoundStickerEncoding } from '../whatsapp.js'

test('the sticker message carries the registered audio in its field 26', () => {
  enableSoundStickerEncoding()
  const fileSha256 = Uint8Array.from([1, 2, 3])
  const sticker = { width: 512, height: 512, isAnimated: true, fileSha256 }
  const audio = { mimetype: 'audio/ogg; codecs=opus', seconds: 10, ptt: true }
  const encodedAudio = Buffer.from(proto.Message.AudioMessage.encode(audio).finish())
  attachStickerAudio(fileSha256, encodedAudio)

  // Un StickerMessage normal: el audio queda al final, dentro del campo 26.
  const stickerBytes = Buffer.from(proto.Message.StickerMessage.encode(sticker).finish())
  assert.ok(stickerBytes.length > encodedAudio.length)
  assert.deepEqual(stickerBytes.subarray(-encodedAudio.length), encodedAudio)

  // En el Message completo el sticker viaja en el campo 26 con su audio dentro.
  const bytes = Buffer.from(proto.Message.encode({ stickerMessage: sticker }).finish())
  assert.deepEqual([...bytes.subarray(0, 2)], [0xd2, 0x01])
  assert.ok(bytes.subarray(-encodedAudio.length).equals(encodedAudio))

  // Un sticker sin audio registrado codifica limpio, sin el campo extra.
  const plain = { width: 512, height: 512, fileSha256: Uint8Array.from([9, 9]) }
  const plainBytes = Buffer.from(proto.Message.StickerMessage.encode(plain).finish())
  assert.ok(!plainBytes.subarray(-encodedAudio.length).equals(encodedAudio))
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
