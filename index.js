import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadContentFromMessage,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys'
import pino from 'pino'
import { convertVideo, getStickerRequest } from './sticker.js'
import { enableSoundStickerEncoding, sendSoundSticker } from './whatsapp.js'

const logger = pino({ level: 'silent' })
process.umask(0o077)
enableSoundStickerEncoding()

const { state, saveCreds } = await useMultiFileAuthState('./session')
let phoneNumber
if (!state.creds.registered) {
  const prompt = createInterface({ input: stdin, output: stdout })
  try {
    phoneNumber = (await prompt.question('Número de WhatsApp con código de país: ')).replace(/[ +()-]/g, '')
  } finally {
    prompt.close()
  }
  if (!/^[1-9]\d{7,14}$/.test(phoneNumber)) {
    console.error('Introduce el número completo con código de país.')
    process.exit(1)
  }
}

let processing = false

async function handleMessage(socket, message) {
  const chat = message.key.remoteJid
  if (!chat || !/@(?:g\.us|lid|s\.whatsapp\.net)$/.test(chat)) return
  const request = getStickerRequest(message.message)
  if (!request) return

  const reply = (text) => socket.sendMessage(chat, { text }, { quoted: message })
  if (!request.video) return reply('Responde a un video con audio con /st o pon /st como pie del video.')
  if (processing) return reply('Estoy convirtiendo otro video. Intenta de nuevo en un momento.')

  processing = true
  try {
    const input = await downloadContentFromMessage(request.video, 'video', {
      options: { timeout: 30_000 },
    })
    const media = await convertVideo(input)
    await sendSoundSticker(socket, chat, media, request.video.seconds, message)
  } catch (error) {
    console.error('No se pudo crear el sticker:', error.message)
    const help = error.code === 'ENOENT'
      ? 'Instala FFmpeg en Termux con pkg install ffmpeg.'
      : error.stderr ? 'No pude convertir el video. Prueba con otro MP4 con audio.' : error.message
    await reply(help)
  } finally {
    processing = false
  }
}

function connect() {
  const socket = makeWASocket({
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    browser: Browsers.macOS('Google Chrome'),
    logger,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    printQRInTerminal: false,
  })
  let requestedCode = false
  let stopping = false

  socket.ev.on('creds.update', () => saveCreds().catch((error) => {
    console.error('No se pudo guardar la sesión:', error.message)
  }))

  socket.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr && phoneNumber && !state.creds.registered && !requestedCode) {
      requestedCode = true
      try {
        const code = await socket.requestPairingCode(phoneNumber)
        console.log('Código de vinculación:', code)
        console.log('En WhatsApp, abre Dispositivos vinculados y elige vincular con número.')
      } catch (error) {
        stopping = true
        process.exitCode = 1
        console.error('No se pudo generar el código:', error.message)
        socket.end(undefined)
      }
    }

    if (connection === 'open') console.log('Conectado. Responde a un video con /st.')
    if (connection !== 'close' || stopping) return

    const code = lastDisconnect?.error?.output?.statusCode
    if (code === DisconnectReason.loggedOut || code === DisconnectReason.connectionReplaced) {
      console.error('Sesión cerrada o reemplazada. Revisa los dispositivos vinculados en WhatsApp.')
      process.exitCode = 1
      return
    }

    console.log('Reconectando a WhatsApp…')
    setTimeout(connect, 2_500)
  })

  socket.ev.on('messages.upsert', ({ type, messages }) => {
    if (type !== 'notify') return
    for (const message of messages) {
      handleMessage(socket, message).catch((error) => console.error('No se pudo responder:', error.message))
    }
  })
}

connect()
