import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMessageHandler } from '../bot.js'

const video = { seconds: 12 }
function message(id, content, timestamp = 103) {
  return { key: { remoteJid: '123@g.us', id, fromMe: true }, message: content, messageTimestamp: timestamp }
}

function fixture(sendSticker) {
  const actions = []
  const reactionKeys = []
  const socket = {
    async waitForMessage(id) { return { tag: 'ack', attrs: { class: 'message', id } } },
    async sendMessage(_chat, payload) {
      if (payload.react) {
        actions.push(payload.react.text)
        reactionKeys.push(payload.react.key)
      }
      else actions.push(payload.text)
    },
  }
  const handle = createMessageHandler({
    startedAt: 100,
    download: async () => null,
    convert: async () => null,
    sendSticker: sendSticker ?? (async () => { actions.push('sticker'); return true }),
  })
  return { actions, reactionKeys, socket, handle }
}

test('recent append commands work once, with reactions on the same command', async () => {
  const { actions, reactionKeys, handle, socket } = fixture()
  const command = message('new', {
    deviceSentMessage: { message: {
      extendedTextMessage: {
        text: '.st',
        contextInfo: { quotedMessage: { ephemeralMessage: { message: { videoMessage: video } } } },
      },
    } },
  })
  await handle(socket, { type: 'append', messages: [message('old', { videoMessage: { ...video, caption: '/st' } }, 99), command] })
  await handle(socket, { type: 'notify', messages: [command] })
  assert.deepEqual(actions, ['⏳', 'sticker', '✅'])
  assert.deepEqual(reactionKeys, [command.key, command.key])
})

test('/menu lists the sticker command and ignores unrelated messages', async () => {
  const { actions, handle, socket } = fixture()
  await handle(socket, { type: 'notify', messages: [
    message('unrelated', { conversation: 'hola' }),
    message('menu', { conversation: '/menu' }),
  ] })
  assert.equal(actions.length, 1)
  assert.match(actions[0], /\/st.*video/)
  assert.match(actions[0], /10 segundos/)
})

test('a failed send replaces the waiting reaction with an error', async () => {
  const { actions, handle, socket } = fixture(async () => { throw new Error('No se pudo enviar') })
  await handle(socket, { type: 'notify', messages: [message('fail', { videoMessage: { ...video, caption: '/st' } })] })
  assert.deepEqual(actions, ['⏳', '❌', 'No se pudo enviar'])
})

test('a missing sticker acknowledgement does not show a success reaction', async () => {
  const { actions, handle, socket } = fixture(async () => false)
  await handle(socket, { type: 'notify', messages: [message('no-ack', { videoMessage: { ...video, caption: '/st' } })] })
  assert.deepEqual(actions, ['⏳', '⚠️'])
})
