import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { getCommand, convertVideo, extractVideoAudio } from '../sticker.js'

const exec = promisify(execFile)
const video = { url: 'https://example.test/clip', seconds: 12 }

test('only /stl selects a regular video', () => {
  const reply = { extendedTextMessage: { text: '/stl', contextInfo: { quotedMessage: { videoMessage: video } } } }
  assert.equal(getCommand(reply).video, video)
  assert.equal(getCommand({ videoMessage: { ...video, caption: '/stl' } }).video.seconds, 12)
  assert.equal(getCommand({ conversation: '/stl' }).video, undefined)
  assert.equal(getCommand({ conversation: '/otro' }), undefined)
  reply.extendedTextMessage.contextInfo.quotedMessage = { viewOnceMessageV2: { message: { videoMessage: video } } }
  assert.equal(getCommand(reply).video, undefined)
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
    const { webp, ogg, durationSeconds } = await convertVideo(createReadStream(input))
    assert.equal(webp.toString('ascii', 8, 12), 'WEBP')
    assert.ok(webp.length <= 500 * 1024)
    let durationMs = 0
    let canvas
    let credit
    for (let offset = 12; offset + 8 <= webp.length;) {
      const length = webp.readUInt32LE(offset + 4)
      const chunk = webp.toString('ascii', offset, offset + 4)
      if (chunk === 'VP8X') {
        canvas = [webp.readUIntLE(offset + 12, 3) + 1, webp.readUIntLE(offset + 15, 3) + 1]
      }
      if (chunk === 'ANMF') {
        durationMs += webp.readUIntLE(offset + 20, 3)
      }
      if (chunk === 'EXIF') {
        credit = JSON.parse(webp.toString('utf8', offset + 30, offset + 8 + length))
      }
      offset += 8 + length + (length % 2)
    }
    assert.deepEqual(canvas, [512, 512])
    assert.equal(credit?.['sticker-pack-name'], 'StickerAudio')
    assert.equal(credit?.['sticker-pack-publisher'], 'david-dev')
    assert.ok(durationMs >= 9900 && durationMs <= 10100, `WebP duration: ${durationMs} ms`)
    assert.equal(ogg.toString('ascii', 0, 4), 'OggS')
    assert.ok(ogg.includes(Buffer.from('OpusHead')))
    const granule = ogg.readBigUInt64LE(ogg.lastIndexOf('OggS') + 6)
    assert.ok(granule >= 480000n && granule < 481000n)
    assert.ok(Math.abs(durationSeconds - 10) < 0.03)
    const fullAudio = await extractVideoAudio(createReadStream(input))
    assert.ok(fullAudio.includes(Buffer.from('OpusHead')))
    const fullGranule = fullAudio.readBigUInt64LE(fullAudio.lastIndexOf('OggS') + 6)
    assert.ok(fullGranule >= 576000n && fullGranule < 578000n)
    const excerpt = await extractVideoAudio(createReadStream(input), { startSeconds: 7, maxSeconds: 2 })
    const excerptGranule = excerpt.readBigUInt64LE(excerpt.lastIndexOf('OggS') + 6)
    assert.ok(excerptGranule >= 96000n && excerptGranule < 97000n)
    await assert.rejects(extractVideoAudio(createReadStream(input), { startSeconds: 20, maxSeconds: 2 }), /tramo indicado/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('portrait and landscape videos fill the sticker canvas without black corners', async (t) => {
  try { await exec('ffmpeg', ['-version']) } catch (error) {
    if (error.code === 'ENOENT') return t.skip('FFmpeg is not installed')
    throw error
  }
  const directory = await mkdtemp(join(tmpdir(), 'stickeraudio-frame-'))
  try {
    const input = join(directory, 'video.mp4')
    const frame = join(directory, 'frame.webp')
    for (const dimensions of ['90x160', '160x90']) {
      await exec('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=red:size=${dimensions}:rate=15`,
        '-f', 'lavfi', '-i', 'sine=frequency=660', '-t', '1', '-c:v', 'mpeg4', '-c:a', 'aac', input])
      const { webp } = await convertVideo(createReadStream(input))
      const offset = webp.indexOf('ANMF', 12, 'ascii')
      if (offset < 0) {
        await writeFile(frame, webp)
      } else {
        const size = webp.readUInt32LE(offset + 4)
        const payload = webp.subarray(offset + 24, offset + 8 + size)
        const header = Buffer.from('RIFF0000WEBP')
        header.writeUInt32LE(payload.length + 4, 4)
        await writeFile(frame, Buffer.concat([header, payload]))
      }
      const { stdout: pixel } = await exec('ffmpeg', ['-v', 'error', '-i', frame,
        '-vf', 'format=rgb24,crop=1:1:4:4', '-frames:v', '1', '-f', 'rawvideo', '-'], { encoding: 'buffer' })
      assert.ok(pixel[0] > 180 && pixel[1] < 50 && pixel[2] < 50, `Corner of ${dimensions}: ${[...pixel]}`)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('/stl is the only sticker command and can take an explicit or quoted URL', () => {
  const link = 'https://www.tiktok.com/@creator/video/12345'
  for (const legacy of ['/st', '.st', '.stl']) {
    assert.equal(getCommand({ videoMessage: { ...video, caption: legacy } }), undefined)
  }

  assert.deepEqual(getCommand({ videoMessage: { ...video, caption: `/stl ${link}` } }), { command: 'stl', link })
  assert.deepEqual(getCommand({ extendedTextMessage: {
    text: '/stl', contextInfo: { quotedMessage: { conversation: link } },
  } }), { command: 'stl', link })
})

test('a short moving video keeps more than twelve frames per second when it fits', async (t) => {
  try { await exec('ffmpeg', ['-version']) } catch (error) {
    if (error.code === 'ENOENT') return t.skip('FFmpeg is not installed')
    throw error
  }
  const directory = await mkdtemp(join(tmpdir(), 'stickeraudio-fps-'))
  try {
    const input = join(directory, 'video.mp4')
    await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=512x512:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=660', '-t', '1', '-c:v', 'mpeg4', '-c:a', 'aac', input])
    const { webp } = await convertVideo(createReadStream(input))
    let frames = 0
    let durationMs = 0
    for (let offset = 12; offset + 8 <= webp.length;) {
      const length = webp.readUInt32LE(offset + 4)
      if (webp.toString('ascii', offset, offset + 4) === 'ANMF') {
        frames++
        durationMs += webp.readUIntLE(offset + 20, 3)
      }
      offset += 8 + length + (length % 2)
    }
    assert.ok(durationMs >= 950 && durationMs <= 1050)
    assert.ok(frames >= 14, `Only ${frames} frames fit`)
    assert.ok(webp.length <= 500 * 1024)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
