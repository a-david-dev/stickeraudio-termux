import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { getStickerRequest, convertVideo } from '../sticker.js'

const exec = promisify(execFile)
const video = { url: 'https://example.test/clip', seconds: 12 }

test('only /st selects a regular video', () => {
  const reply = { extendedTextMessage: { text: '/st', contextInfo: { quotedMessage: { videoMessage: video } } } }
  assert.equal(getStickerRequest(reply).video, video)
  assert.equal(getStickerRequest({ videoMessage: { ...video, caption: '/st' } }).video.seconds, 12)
  assert.equal(getStickerRequest({ conversation: '/st' }).video, undefined)
  assert.equal(getStickerRequest({ conversation: '/menu' }), undefined)
  reply.extendedTextMessage.contextInfo.quotedMessage = { viewOnceMessageV2: { message: { videoMessage: video } } }
  assert.equal(getStickerRequest(reply).video, undefined)
})

test('FFmpeg creates an animated WebP and Ogg Opus from a longer video', async (t) => {
  try { await exec('ffmpeg', ['-version']) } catch (error) {
    if (error.code === 'ENOENT') return t.skip('FFmpeg is not installed')
    throw error
  }
  const dir = await mkdtemp(join(tmpdir(), 'stickeraudio-fixture-'))
  try {
    const input = join(dir, 'video.mp4')
    await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000', '-t', '12', '-c:v', 'mpeg4', '-c:a', 'aac', input])
    const { webp, ogg } = await convertVideo(createReadStream(input))
    assert.equal(webp.toString('ascii', 8, 12), 'WEBP')
    assert.ok(webp.length <= 500 * 1024)
    let durationMs = 0
    for (let offset = 12; offset + 8 <= webp.length;) {
      const length = webp.readUInt32LE(offset + 4)
      if (webp.toString('ascii', offset, offset + 4) === 'ANMF') {
        durationMs += webp.readUIntLE(offset + 20, 3)
      }
      offset += 8 + length + (length % 2)
    }
    assert.ok(durationMs >= 9900 && durationMs <= 10100, `WebP duration: ${durationMs} ms`)
    assert.equal(ogg.toString('ascii', 0, 4), 'OggS')
    assert.ok(ogg.includes(Buffer.from('OpusHead')))
    const granule = ogg.readBigUInt64LE(ogg.lastIndexOf('OggS') + 6)
    assert.ok(granule >= 480000n && granule < 481000n)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
