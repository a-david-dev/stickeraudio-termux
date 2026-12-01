import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import makeWASocket, {
  Browsers,
  DEFAULT_CONNECTION_CONFIG,
  DisconnectReason,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys'
import pino from 'pino'
import { createMessageHandler } from './bot.js'
import { findReplacementVersion } from './connection-version.js'
import { enableSoundStickerEncoding } from './whatsapp.js'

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

const handleMessages = createMessageHandler()
let version = DEFAULT_CONNECTION_CONFIG.version

function connect() {
  const socket = makeWASocket({
    version,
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

    if (connection === 'open') console.log('Conectado. Envía /menu o responde a un video con /st.')
    if (connection !== 'close' || stopping) return

    const code = lastDisconnect?.error?.output?.statusCode
    if (code === DisconnectReason.loggedOut || code === DisconnectReason.connectionReplaced) {
      console.error('Sesión cerrada o reemplazada. Revisa los dispositivos vinculados en WhatsApp.')
      process.exitCode = 1
      return
    }

    let retryDelay = 2_500
    if (code === 405) {
      console.log('WhatsApp devolvió 405. Consultando la versión de WhatsApp Web…')
      const replacement = await findReplacementVersion(version)
      if (replacement) {
        version = replacement
        console.log(`Probando la conexión con WhatsApp Web ${version.join('.')}.`)
      } else {
        retryDelay = 60_000
        console.log('No hay otra versión disponible. Próximo intento en 60 segundos.')
      }
    }
    console.log(`Reconectando a WhatsApp… (código: ${code ?? 'desconocido'})`)
    setTimeout(connect, retryDelay)
  })

  socket.ev.on('messages.upsert', (update) => void handleMessages(socket, update))
}

connect()
