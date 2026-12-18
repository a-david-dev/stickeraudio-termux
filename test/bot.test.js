import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMessageHandler } from '../bot.js'

const video = { seconds: 12 }
function message(id, content, timestamp = 103) {
  return { key: { remoteJid: '123@g.us', id, fromMe: true }, message: content, messageTimestamp: timestamp }
}

function fixture(sendSticker, download = async () => null, withVideoLink, waitAfterSticker = async () => {}, convert = async () => null) {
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
    convert,
    sendSticker: sendSticker ?? (async () => { actions.push('sticker'); return true }),
    waitAfterSticker,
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

test('/menu groups the commands in one message and ignores unrelated messages', async () => {
  const { actions, handle, socket } = fixture()
  await handle(socket, { type: 'notify', messages: [
    message('unrelated', { conversation: 'hola' }),
    message('menu', { conversation: '/menu' }),
  ] })
  assert.equal(actions.length, 1)
  assert.match(actions[0], /\*Stickers con sonido\*\n\*\/stl\* · Hasta 10 segundos/)
  assert.match(actions[0], /\*Extraer audio\*\n\*\/audio\* · Audio completo/)
  assert.match(actions[0], /\/stl 7-14/)
  assert.doesNotMatch(actions[0], /\/stl abajo|\/stl arriba|\/stl fondo/) // Encuadres ocultos: solo el dueño los conoce.

  assert.match(actions[0], /\/audio 1:20-2:05/)
  assert.match(actions[0], /\*Cómo usarlo\*/)
  assert.doesNotMatch(actions[0], /\/musica/)
})

test('a failed send replaces the waiting reaction with an error', async () => {
  const { actions, handle, socket } = fixture(async () => { throw new Error('No se pudo enviar') })
  await handle(socket, { type: 'notify', messages: [message('fail', { videoMessage: { ...video, caption: '/stl' } })] })
  assert.deepEqual(actions, ['⏳', '❌', 'No se pudo enviar'])
})

test('sticker requests wait in arrival order across chats and continue after a failure', async () => {
  const firstStarted = Promise.withResolvers()
  const releaseFirst = Promise.withResolvers()
  const uploads = []
  const { actions, handle, socket } = fixture(async (_socket, _chat, _media, _seconds, command) => {
    uploads.push(command.key.id)
    if (command.key.id === 'first') {
      firstStarted.resolve()
      await releaseFirst.promise
      throw new Error('Falló el primero')
    }
    return true
  })
  const sticker = (id) => message(id, { videoMessage: { ...video, caption: '/stl' } })
  const first = handle(socket, { type: 'notify', messages: [sticker('first')] })
  await firstStarted.promise
  const second = sticker('second')
  second.key.remoteJid = '456@g.us'
  const rest = handle(socket, { type: 'notify', messages: [second, second, sticker('third')] })
  try {
    assert.deepEqual(uploads, ['first'])
    assert.deepEqual(actions, ['⏳', '⏳', '⏳'])
  } finally {
    releaseFirst.resolve()
    await Promise.all([first, rest])
  }
  assert.deepEqual(uploads, ['first', 'second', 'third'])
  assert.deepEqual(actions.slice(3), ['❌', 'Falló el primero', '✅', '✅'])
})

test('the queue accepts ten waiting stickers and reports when it is full', async () => {
  const release = Promise.withResolvers()
  const { actions, handle, socket } = fixture(async () => { await release.promise; return true })
  const sticker = (id) => message(id, { videoMessage: { ...video, caption: '/stl' } })
  const requests = Array.from({ length: 12 }, (_, index) => sticker(`request-${index}`))
  const handled = handle(socket, { type: 'notify', messages: requests })
  try {
    assert.equal(actions.filter((action) => action === '⏳').length, 11)
    assert.match(actions.at(-1), /cola.*llena/i)
  } finally {
    release.resolve()
    await handled
  }
  assert.equal(actions.filter((action) => action === '✅').length, 11)
})

test('the queue waits a minute after each sent sticker and reacts immediately', async () => {
  const finishPause = Promise.withResolvers()
  const pauses = []
  let downloads = 0
  const { actions, handle, socket } = fixture(undefined, async () => { downloads++ }, undefined, (ms) => {
    pauses.push(ms)
    return finishPause.promise
  })
  const requests = ['first', 'second'].map((id) => message(id, { videoMessage: { ...video, caption: '/stl' } }))
  const handled = handle(socket, { type: 'notify', messages: requests })
  try {
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(pauses, [60_000])
    assert.equal(downloads, 1)
    assert.deepEqual(actions, ['⏳', '⏳', 'sticker', '✅'])
  } finally {
    finishPause.resolve()
    await handled
  }
  assert.equal(downloads, 2)
  assert.deepEqual(pauses, [60_000, 60_000])
  assert.deepEqual(actions.slice(-2), ['sticker', '✅'])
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

test('/stl sends the encoded audio duration when the site reports a shorter time', async () => {
  const sent = []
  const { handle, socket } = fixture(async (_socket, _chat, _media, seconds) => {
    sent.push(seconds)
    return true
  }, undefined, async (_url, consume) => consume(null, 3), undefined, async () => ({ durationSeconds: 3.922 }))
  await handle(socket, { type: 'notify', messages: [
    message('rounded-sticker', { conversation: '/stl https://www.tiktok.com/@user/video/123/' }),
  ] })
  assert.deepEqual(sent, [3.922])
})

test('/stl applies an optional duration to links, quoted links and video captions', async () => {
  const link = 'https://www.facebook.com/reel/12345/'
  const downloads = []
  const conversions = []
  const sent = []
  const { actions, handle, socket } = fixture(async (_socket, _chat, _media, seconds) => {
    sent.push(seconds)
    return true
  }, undefined, async (url, consume, maxSeconds) => {
    downloads.push([url, maxSeconds])
    return consume(null, 7)
  }, undefined, async (_input, maxSeconds) => { conversions.push(maxSeconds) })
  await handle(socket, { type: 'notify', messages: [
    message('plain', { conversation: `/stl ${link}` }),
    message('link', { conversation: `/stl 4 ${link}` }),
    message('quote', { extendedTextMessage: { text: '/stl 2', contextInfo: { quotedMessage: { conversation: link } } } }),
    message('video', { videoMessage: { seconds: 2, caption: '/stl 5' } }),
    message('invalid', { conversation: `/stl 11 ${link}` }),
  ] })
  assert.deepEqual(downloads, [[link, 10], [link, 4], [link, 2]])
  assert.deepEqual(conversions, [10, 4, 2, 5])
  assert.deepEqual(sent, [7, 4, 2, 2])
  assert.ok(actions.some((action) => /entre 1 y 10/.test(action)))
})

test('/musica is paused and leaves the downloader untouched', async () => {
  const replies = []
  let downloads = 0
  const socket = {
    async sendMessage(_chat, payload) { replies.push(payload) },
  }
  const handler = createMessageHandler({
    withMusicAudio: async () => { downloads++ },
  })
  await handler(socket, { type: 'notify', messages: [
    message('audio-1', { conversation: '/musica https://youtu.be/BaW_jenozKc' }),
    message('audio-2', { conversation: '/musica' }),
  ] })
  assert.equal(downloads, 0)
  assert.equal(replies.length, 2)
  for (const reply of replies) assert.match(reply.text, /pausada/)
})

test('/audio extracts attached videos, quoted videos and public video links', async () => {
  const actions = []
  const sound = Buffer.from('opus')
  const link = 'https://www.facebook.com/reel/123/'
  const socket = {
    async sendMessage(_chat, payload) { actions.push(payload.react?.text ?? payload.text) },
  }
  const handle = createMessageHandler({
    download: async (input) => input,
    extractAudio: async (input, range) => {
      actions.push(range ? `extract ${range.startSeconds}-${range.startSeconds + range.maxSeconds}` : `extract ${input.seconds}s`)
      return sound
    },
    downloadLinkAudio: async (url, range) => {
      assert.equal(url, link)
      actions.push(range ? `download ${range.startSeconds}-${range.startSeconds + range.maxSeconds}` : 'download link audio')
      return sound
    },
    sendAudio: async (_socket, _chat, audio, _quoted, mimetype) => {
      assert.equal(audio, sound)
      assert.equal(mimetype, 'audio/ogg; codecs=opus')
      actions.push('audio')
      return true
    },
  })
  await handle(socket, { type: 'notify', messages: [
    message('caption-audio', { videoMessage: { seconds: 17, caption: '/audio' } }),
    message('quoted-audio', { extendedTextMessage: { text: '/audio', contextInfo: { quotedMessage: { videoMessage: video } } } }),
  ] })
  assert.deepEqual(actions, ['⏳', '⏳', 'extract 17s', 'audio', '✅', 'extract 12s', 'audio', '✅'])
  await handle(socket, { type: 'notify', messages: [
    message('audio-link', { conversation: `/audio ${link}` }),
    message('quoted-audio-link', { extendedTextMessage: { text: '/audio', contextInfo: { quotedMessage: { conversation: link } } } }),
  ] })
  assert.deepEqual(actions.slice(8), ['⏳', '⏳', 'download link audio', 'audio', '✅', 'download link audio', 'audio', '✅'])
  await handle(socket, { type: 'notify', messages: [
    message('range-audio-link', { conversation: `/audio 1:20-2:05 ${link}` }),
    message('range-video', { videoMessage: { seconds: 17, caption: '/audio 7-14' } }),
    message('range-invalid', { conversation: `/audio 1:60-2:05 ${link}` }),
  ] })
  assert.deepEqual(actions.slice(16).filter((action) => /^(download|extract)/.test(action)), ['download 80-125', 'extract 7-14'])
  assert.ok(actions.slice(16).some((action) => /inicio.*fin/.test(action)))
})

test('/audio downloads Suno songs from the command and a range, but a bare link does nothing', async () => {
  const actions = []
  const sound = Buffer.from('opus')
  const song = 'https://suno.com/song/d00d4c1f-3f19-4ffe-a0c5-5911cbb911ee'
  const socket = {
    async sendMessage(_chat, payload) { actions.push(payload.react?.text ?? payload.text) },
  }
  const handle = createMessageHandler({
    downloadSuno: async (url, range) => {
      assert.ok([song, 'https://suno.com/s/Vsw7nlByN8sFWlEi'].includes(url.split('?')[0]), url)
      actions.push(`suno ${range ? `${range.startSeconds}-${range.startSeconds + range.maxSeconds}` : 'completo'}`)
      return sound
    },
    downloadLinkAudio: async () => assert.fail('los enlaces de Suno no pasan por yt-dlp'),
    sendAudio: async (_socket, _chat, audio, _quoted, mimetype) => {
      assert.equal(audio, sound)
      assert.equal(mimetype, 'audio/ogg; codecs=opus')
      actions.push('audio')
      return true
    },
  })
  await handle(socket, { type: 'notify', messages: [
    message('suno-command', { conversation: `/audio ${song}` }),
    message('suno-bare', { conversation: `${song}?sh=abc123` }),
    message('suno-short', { conversation: `/audio https://suno.com/s/Vsw7nlByN8sFWlEi` }),
    message('suno-range', { conversation: `/audio 1:20-2:05 ${song}` }),
  ] })
  // El enlace suelto (largo o corto) ya no dispara nada: solo /audio.
  assert.deepEqual(actions.filter((action) => action.startsWith('suno')), ['suno completo', 'suno completo', 'suno 80-125'])
  assert.equal(actions.filter((action) => action === 'audio').length, 3)
  assert.equal(actions.filter((action) => action === '✅').length, 3)
})

test('/audio mp3 converts with the mp3 option and sends the file as audio/mpeg', async () => {
  const actions = []
  const sound = Buffer.from('mp3')
  const song = 'https://suno.com/song/d00d4c1f-3f19-4ffe-a0c5-5911cbb911ee'
  const link = 'https://www.facebook.com/reel/123/'
  const socket = {
    async sendMessage(_chat, payload) { actions.push(payload.react?.text ?? payload.text) },
  }
  const handle = createMessageHandler({
    download: async (input) => input,
    extractAudio: async (_input, range, options) => {
      assert.deepEqual(options, { mp3: true })
      actions.push(`extract ${range ? `${range.startSeconds}-${range.startSeconds + range.maxSeconds} mp3` : 'mp3'}`)
      return sound
    },
    downloadSuno: async (url, range, options) => {
      assert.equal(url, song)
      assert.deepEqual(options, { mp3: true })
      actions.push(`suno ${range ? `${range.startSeconds}-${range.startSeconds + range.maxSeconds} mp3` : 'mp3'}`)
      return sound
    },
    downloadLinkAudio: async (url, range, options) => {
      assert.equal(url, link)
      assert.deepEqual(options, { mp3: true })
      actions.push(`link ${range ? `${range.startSeconds}-${range.startSeconds + range.maxSeconds} mp3` : 'mp3'}`)
      return sound
    },
    sendAudio: async (_socket, _chat, audio, _quoted, mimetype) => {
      assert.equal(audio, sound)
      assert.equal(mimetype, 'audio/mpeg')
      actions.push('send')
      return true
    },
  })
  await handle(socket, { type: 'notify', messages: [
    message('suno-mp3', { conversation: `/audio mp3 ${song}` }),
    message('suno-mp3-range', { conversation: `/audio 1:20-2:05 mp3 ${song}` }),
    message('link-mp3', { conversation: `/audio mp3 ${link}` }),
    message('video-mp3', { videoMessage: { seconds: 17, caption: '/audio mp3' } }),
  ] })
  assert.deepEqual(actions.filter((action) => /^(suno|link|extract)/.test(action)),
    ['suno mp3', 'suno 80-125 mp3', 'link mp3', 'extract mp3'])
  assert.equal(actions.filter((action) => action === 'send').length, 4)
  assert.equal(actions.filter((action) => action === '✅').length, 4)
})

test('/stl framing keywords pass the crop option to the converter', async () => {
  const link = 'https://x.com/user/status/123'
  const conversions = []
  const { actions, handle, socket } = fixture(undefined, undefined,
    async (_url, consume) => consume(null, 6), undefined,
    async (_input, seconds, start, options) => conversions.push([seconds, start ?? 0, options]))
  await handle(socket, { type: 'notify', messages: [
    message('abajo', { conversation: `/stl abajo 4 ${link}` }),
  ] })
  await handle(socket, { type: 'notify', messages: [
    message('arriba', { conversation: `/stl arriba ${link}` }),
  ] })
  await handle(socket, { type: 'notify', messages: [
    message('fondo', { conversation: `/stl fondo ${link}` }),
  ] })
  assert.deepEqual(conversions, [[4, 0, { crop: 'bottom' }], [10, 0, { crop: 'top' }], [10, 0, { crop: 'blur' }]])
  assert.deepEqual(actions, ['⏳', 'sticker', '✅', '⏳', 'sticker', '✅', '⏳', 'sticker', '✅'])
})

test('/stl selects the requested range once for both linked and attached videos', async () => {
  const link = 'https://www.facebook.com/reel/12345/'
  const downloads = []
  const conversions = []
  const sent = []
  const { actions, handle, socket } = fixture(async (_socket, _chat, _media, seconds) => {
    sent.push(seconds)
    return true
  }, undefined, async (url, consume, seconds, start) => {
    downloads.push([url, seconds, start])
    return consume(null, 8)
  }, undefined, async (_input, seconds, start) => { conversions.push([seconds, start ?? 0]) })
  await handle(socket, { type: 'notify', messages: [
    message('range-link', { conversation: `/stl 7-15 ${link}` }),
    message('range-caption', { videoMessage: { seconds: 12, caption: '/stl 7-14' } }),
    message('range-long', { conversation: `/stl 7-18 ${link}` }),
    message('range-reversed', { conversation: `/stl 14-7 ${link}` }),
  ] })
  assert.deepEqual(downloads, [[link, 8, 7]])
  assert.deepEqual(conversions, [[8, 0], [7, 7]])
  assert.deepEqual(sent, [8, 5])
  assert.equal(actions.filter((action) => /tramo/.test(action)).length, 2)
})

test('/reemplazar pairs an audio reply with the selected video and the same sender', async () => {
  const actions = []
  const socket = {
    async waitForMessage(id) { return { tag: 'ack', attrs: { class: 'message', id } } },
    async sendMessage(_chat, payload) { actions.push(payload.react?.text ?? payload.text ?? payload.video.url) },
  }
  const select = message('replace-command', { extendedTextMessage: {
    text: '/reemplazar', contextInfo: { stanzaId: 'source-video', quotedMessage: { videoMessage: video } },
  } })
  const makeAudio = (id, stanzaId, fromMe = true) => {
    const incoming = message(id, { audioMessage: { mimetype: 'audio/ogg', contextInfo: { stanzaId } } })
    incoming.key.fromMe = fromMe
    if (!fromMe) incoming.key.participant = '15551234567@s.whatsapp.net'
    return incoming
  }
  const handle = createMessageHandler({
    download: async (_media, type) => type,
    replaceAudio: async (input, downloadAudio, send) => {
      assert.equal(input, 'video')
      assert.equal(await downloadAudio(), 'audio')
      return send('/tmp/replaced.mp4')
    },
  })
  const emit = (messages) => handle(socket, { type: 'notify', messages })
  await emit([select])
  assert.match(actions[0], /Responde al video/)
  await emit([makeAudio('different-sender', 'source-video', false), makeAudio('different-video', 'other-video')])
  assert.equal(actions.length, 1)
  await emit([makeAudio('replacement-audio', 'source-video'), makeAudio('second-audio', 'source-video')])
  assert.deepEqual(actions.slice(1), ['⏳', '/tmp/replaced.mp4', '✅'])
})
