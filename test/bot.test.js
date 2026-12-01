import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMessageHandler } from '../bot.js'

const video = { seconds: 12 }
function message(id, content, timestamp = 103) {
  return { key: { remoteJid: '123@g.us', id, fromMe: true }, message: content, messageTimestamp: timestamp }
}

function fixture(sendSticker, download = async () => null, withVideoLink) {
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
    download,
    withVideoLink,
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
        text: '/stl',
        contextInfo: { quotedMessage: { ephemeralMessage: { message: { videoMessage: video } } } },
      },
    } },
  })
  await handle(socket, { type: 'append', messages: [message('old', { videoMessage: { ...video, caption: '/stl' } }, 99), command] })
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
  assert.match(actions[0], /\/stl.*video/)
  assert.match(actions[0], /10 segundos/)
})

test('a failed send replaces the waiting reaction with an error', async () => {
  const { actions, handle, socket } = fixture(async () => { throw new Error('No se pudo enviar') })
  await handle(socket, { type: 'notify', messages: [message('fail', { videoMessage: { ...video, caption: '/stl' } })] })
  assert.deepEqual(actions, ['⏳', '❌', 'No se pudo enviar'])
})

test('a missing sticker acknowledgement does not show a success reaction', async () => {
  const { actions, handle, socket } = fixture(async () => false)
  await handle(socket, { type: 'notify', messages: [message('no-ack', { videoMessage: { ...video, caption: '/stl' } })] })
  assert.deepEqual(actions, ['⏳', '⚠️'])
})

test('a rejected download refreshes the quoted video once and uses the new link', async () => {
  const downloads = []
  const original = { ...video, url: 'https://example.test/old' }
  const refreshed = { ...video, url: 'https://example.test/new' }
  const { actions, handle, socket } = fixture(undefined, async (media) => {
    downloads.push(media.url)
    if (media.url === original.url) {
      throw Object.assign(new Error('Failed to fetch stream from https://example.test/old'), { output: { statusCode: 404 } })
    }
    return null
  })
  socket.user = { id: '999:4@s.whatsapp.net', lid: '777:4@lid' }
  socket.updateMediaMessage = async ({ key, message: body }) => {
    assert.deepEqual(key, { id: 'original', remoteJid: '123@g.us', participant: '777@lid', fromMe: true })
    assert.deepEqual(body.videoMessage, original)
    return { key, message: { videoMessage: refreshed } }
  }
  await handle(socket, { type: 'notify', messages: [message('refresh', {
    extendedTextMessage: { text: '/stl', contextInfo: {
      stanzaId: 'original', participant: '777@lid', quotedMessage: { videoMessage: original },
    } },
  })] })
  assert.deepEqual(downloads, [original.url, refreshed.url])
  assert.deepEqual(actions, ['⏳', 'sticker', '✅'])
})

test('a video that remains unavailable asks for a resend without exposing the download link', async () => {
  let downloads = 0
  const { actions, handle, socket } = fixture(undefined, async () => {
    downloads++
    throw Object.assign(new Error('Failed to fetch stream from https://example.test/private'), { output: { statusCode: 403 } })
  })
  socket.updateMediaMessage = async (msg) => msg
  await handle(socket, { type: 'notify', messages: [message('still-unavailable', { videoMessage: { ...video, caption: '/stl' } })] })
  assert.equal(downloads, 2)
  assert.deepEqual(actions, ['⏳', '❌', 'No pude descargar el video desde WhatsApp. Vuelve a enviarlo y responde con /stl.'])
})

test('/stl converts a Facebook or Instagram link from the command or its quoted message', async () => {
  const link = 'https://www.facebook.com/reel/12345/'
  const instagram = 'https://www.instagram.com/reel/Ch123-ab_/'
  const sources = []
  const { actions, handle, socket } = fixture(undefined, async () => {
    assert.fail('should not download a WhatsApp attachment')
  }, async (url, consume) => {
    sources.push(url)
    return consume(null, 7)
  })
  await handle(socket, { type: 'notify', messages: [
    message('facebook-1', { conversation: `/stl ${link}` }),
  ] })
  await handle(socket, { type: 'notify', messages: [
    message('facebook-2', { extendedTextMessage: {
      text: '/stl',
      contextInfo: { quotedMessage: { conversation: instagram } },
    } }),
  ] })
  assert.deepEqual(sources, [link, instagram])
  assert.deepEqual(actions, ['⏳', 'sticker', '✅', '⏳', 'sticker', '✅'])
})

test('/stl without a link shows usage', async () => {
  const { actions, handle, socket } = fixture()
  await handle(socket, { type: 'notify', messages: [message('missing-link', { conversation: '/stl' })] })
  assert.equal(actions.length, 1)
  assert.match(actions[0], /Facebook/)
})

test('/musica uploads MP3 as WhatsApp audio before waiting for acknowledgement', async () => {
  const uploads = []
  const audioLinks = []
  const steps = []
  const link = 'https://youtu.be/BaW_jenozKc'
  const socket = {
    user: { id: '123@s.whatsapp.net' },
    async waitForMessage(id) {
      steps.push('esperando confirmación')
      return { tag: 'ack', attrs: { class: 'message', id } }
    },
    async waUploadToServer(_path, options) {
      steps.push(options.mediaType)
      return { mediaUrl: 'https://mmg.whatsapp.net/sample', directPath: '/sample' }
    },
    async relayMessage(chat, payload) {
      assert.equal(chat, '123@g.us')
      uploads.push(payload.audioMessage)
    },
    async sendMessage(_chat, payload) {
      steps.push(payload.react?.text ?? payload.text ?? 'documento')
    },
  }
  const handler = createMessageHandler({
    withMusicAudio: async (url, consume) => {
      audioLinks.push(url)
      return consume(Buffer.from('mp3'))
    },
    withVideoLink: async () => assert.fail('music should not use the sticker clip'),
  })
  await handler(socket, { type: 'notify', messages: [message('audio-1', { conversation: `/musica ${link}` })] })
  await handler(socket, { type: 'notify', messages: [message('audio-2', {
    extendedTextMessage: { text: '/musica', contextInfo: { quotedMessage: { conversation: link } } },
  })] })
  assert.deepEqual(audioLinks, [link, link])
  assert.deepEqual(steps, ['⏳', 'audio', 'esperando confirmación', '✅', '⏳', 'audio', 'esperando confirmación', '✅'])
  assert.deepEqual(uploads.map(({ mimetype, ptt, contextInfo }) => [mimetype, ptt, contextInfo.stanzaId]), [
    ['audio/mpeg', false, 'audio-1'],
    ['audio/mpeg', false, 'audio-2'],
  ])
})
