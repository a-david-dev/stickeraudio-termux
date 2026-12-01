import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { useMultiFileAuthState } from '@whiskeysockets/baileys'
import { hasLinkedDevice, loadSession } from '../auth-session.js'

test('a generated pairing code alone is not a linked session', () => {
  assert.equal(hasLinkedDevice({ pairingCode: 'example', me: { id: '1@s.whatsapp.net' } }), false)
  assert.equal(hasLinkedDevice({ registered: false, me: { id: '1:2@s.whatsapp.net' }, account: {} }), true)
})

test('the bot backs up unconfirmed credentials and retains a completed session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stickeraudio-auth-test-'))
  const folder = join(root, 'session')
  try {
    const partial = await useMultiFileAuthState(folder)
    partial.state.creds.me = { id: '123@s.whatsapp.net' }
    partial.state.creds.pairingCode = 'example'
    await partial.saveCreds()

    const fresh = await loadSession(folder)
    assert.equal(fresh.state.creds.me, undefined)
    assert.equal(fresh.state.creds.pairingCode, undefined)
    const backup = (await readdir(root)).find((name) => name.startsWith('session-respaldo-'))
    assert.ok(backup)
    const saved = await useMultiFileAuthState(join(root, backup))
    assert.equal(saved.state.creds.pairingCode, 'example')

    fresh.state.creds.me = { id: '123:2@s.whatsapp.net' }
    fresh.state.creds.account = {}
    await fresh.saveCreds()
    const linked = await loadSession(folder)
    assert.equal(hasLinkedDevice(linked.state.creds), true)
    assert.deepEqual((await readdir(root)).sort(), ['session', backup].sort())
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('pairing advertises the same Chrome companion profile as NaufraBot Web mode', async () => {
  const { LINK_BROWSER } = await import('../auth-session.js')
  const { getCompanionPlatformId } = await import('@whiskeysockets/baileys')
  assert.deepEqual(LINK_BROWSER, ['Ubuntu', 'Chrome', '120.0.0'])
  assert.equal(getCompanionPlatformId(LINK_BROWSER), '1')
})
