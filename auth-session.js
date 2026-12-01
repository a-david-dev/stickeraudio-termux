import { rename } from 'node:fs/promises'
import { useMultiFileAuthState } from '@whiskeysockets/baileys'

// NaufraBot Web mode uses "Chrome", the exact name Baileys recognizes.
export const LINK_BROWSER = ['Ubuntu', 'Chrome', '120.0.0']

export function hasLinkedDevice(creds) {
  // Baileys writes me.id before validating the phone pairing code.
  // The signed account appears only after WhatsApp completes pairing.
  return Boolean(creds.me?.id && creds.account)
}

export async function loadSession(directory) {
  const session = await useMultiFileAuthState(directory)
  if (hasLinkedDevice(session.state.creds) || !session.state.creds.me?.id) return session

  const backup = `${directory}-respaldo-${new Date().toISOString().replaceAll(':', '-')}`
  await rename(directory, backup)
  console.log('Guardé un intento de vinculación incompleto como respaldo. Iniciando una sesión nueva.')
  return useMultiFileAuthState(directory)
}
