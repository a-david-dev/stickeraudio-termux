import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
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

test('/audio accepts an mp3 flag before or after the range without touching the link', () => {
  const link = 'https://suno.com/song/d00d4c1f-3f19-4ffe-a0c5-5911cbb911ee'
  assert.deepEqual(getCommand({ conversation: `/audio mp3 ${link}` }), { command: 'audio', mp3: true, link })
  assert.deepEqual(getCommand({ conversation: `/audio MP3 ${link}` }), { command: 'audio', mp3: true, link })
  assert.deepEqual(getCommand({ conversation: `/audio mp3 1:20-2:05 ${link}` }), {
    command: 'audio', mp3: true, startSeconds: 80, maxSeconds: 45, link,
  })
  assert.deepEqual(getCommand({ conversation: `/audio 1:20-2:05 mp3 ${link}` }), {
    command: 'audio', mp3: true, startSeconds: 80, maxSeconds: 45, link,
  })
  assert.deepEqual(getCommand({ conversation: `/audio ${link}` }), { command: 'audio', link })
  assert.equal(getCommand({ conversation: `/audio https://mp3.example.test/song` }).link, 'https://mp3.example.test/song')
  const reply = { extendedTextMessage: { text: '/audio mp3', contextInfo: { quotedMessage: { videoMessage: video } } } }
  assert.deepEqual(getCommand(reply).mp3, true)
})

test('/stl framing keywords select the crop and combine with durations and links', () => {
  const link = 'https://x.com/user/status/123'
  assert.deepEqual(getCommand({ conversation: `/stl abajo ${link}` }), { command: 'stl', crop: 'bottom', link })
  assert.deepEqual(getCommand({ conversation: `/stl arriba ${link}` }), { command: 'stl', crop: 'top', link })
  assert.deepEqual(getCommand({ conversation: `/stl fondo 4 ${link}` }), { command: 'stl', crop: 'blur', maxSeconds: 4, link })
  const caption = getCommand({ videoMessage: { ...video, caption: '/stl abajo' } })
  assert.equal(caption.crop, 'bottom')
  assert.equal(caption.video.seconds, 12)
  const alone = getCommand({ conversation: '/stl fondo' })
  assert.equal(alone.crop, 'blur')
  assert.equal(alone.link, undefined)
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
    const { webp, ogg, waveform, durationSeconds } = await convertVideo(createReadStream(input))
    assert.equal(waveform?.length, 64)
    assert.ok(Math.max(...waveform) === 100)
    assert.ok([...waveform].every((level) => level >= 0 && level <= 100))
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
        const data = webp.subarray(offset + 8, offset + 8 + length)
        credit = JSON.parse(data.subarray(data.indexOf(0x7b)).toString('utf8'))
      }
      offset += 8 + length + (length % 2)
    }
    assert.deepEqual(canvas, [512, 512])
    assert.equal(credit?.['sticker-pack-name'], 'StickerAudio')
    assert.equal(credit?.['sticker-pack-publisher'], 'david-dev')
    assert.deepEqual(credit?.emojis, ['🔊'])
    assert.equal(credit?.['sound-sha256'], undefined)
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

test('extractVideoAudio can return an MP3 file instead of Ogg Opus', async (t) => {
  try { await exec('ffmpeg', ['-version']) } catch (error) {
    if (error.code === 'ENOENT') return t.skip('FFmpeg is not installed')
    throw error
  }
  const dir = await mkdtemp(join(tmpdir(), 'stickeraudio-fixture-'))
  try {
    const input = join(dir, 'video.mp4')
    await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=15',
      '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000', '-t', '12', '-c:v', 'mpeg4', '-c:a', 'aac', input])
    const excerpt = await extractVideoAudio(createReadStream(input), { startSeconds: 7, maxSeconds: 2 }, { mp3: true })

    const output = join(dir, 'excerpt.mp3')
    await writeFile(output, excerpt)
    // Decodificar a null valida el archivo completo y deja la información del flujo en stderr.
    const { stderr } = await exec('ffmpeg', ['-hide_banner', '-i', output, '-f', 'null', '-'])
    assert.match(stderr, /Stream #0:0.*Audio: mp3(?: \([a-z0-9]+\))?, 48000 Hz, stereo, [a-z0-9]+, 192 kb\/s/)
    const sync = excerpt.indexOf(0xff)
    assert.ok(sync !== -1 && (excerpt[sync + 1] & 0xe0) === 0xe0, 'el MP3 debe empezar con una trama MPEG válida')

    // Al decodificar de vuelta a WAV el tramo de 2 s debe pesar ~384 000 bytes (48 kHz estéreo 16 bits).
    const wav = join(dir, 'check.wav')
    await exec('ffmpeg', ['-v', 'error', '-i', output, '-c:a', 'pcm_s16le', wav])
    const wavBytes = (await stat(wav)).size
    assert.ok(Math.abs(wavBytes - 44 - 2 * 192_000) < 19_200, `Duración inesperada: ${wavBytes} bytes de WAV`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('grainy social videos keep a higher profile after denoising', async (t) => {
  try { await exec('ffmpeg', ['-version']) } catch (error) {
    if (error.code === 'ENOENT') return t.skip('FFmpeg is not installed')
    throw error
  }
  const dir = await mkdtemp(join(tmpdir(), 'stickeraudio-fixture-'))
  try {
    // Video tipo red social: 10 s verticales, con grano y recompresión agresiva.
    const input = join(dir, 'video.mp4')
    await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=720x1280:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000', '-t', '10',
      '-vf', 'noise=alls=14:allf=t', '-c:v', 'libx264', '-crf', '28', '-c:a', 'aac', input])
    const { webp } = await convertVideo(createReadStream(input))
    assert.ok(webp.length <= 500 * 1024, `el WebP mide ${webp.length} bytes`)
    let frames = 0
    for (let offset = 12; offset + 8 <= webp.length;) {
      const length = webp.readUInt32LE(offset + 4)
      if (webp.toString('ascii', offset, offset + 4) === 'ANMF') frames++
      offset += 8 + length + (length % 2)
    }
    // Sin denoise la escalera caía a 8 fps (80 cuadros); con él gana 10 fps.
    assert.ok(frames >= 90, `cuadros: ${frames}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a difficult ten-second clip still fits under the sticker size limit', async (t) => {
  try { await exec('ffmpeg', ['-version']) } catch (error) {
    if (error.code === 'ENOENT') return t.skip('FFmpeg is not installed')
    throw error
  }
  const dir = await mkdtemp(join(tmpdir(), 'stickeraudio-size-'))
  try {
    const input = join(dir, 'video.mp4')
    await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=176x176:rate=15',
      '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000', '-t', '10',
      '-vf', 'noise=alls=85:allf=t+u', '-c:v', 'mpeg4', '-q:v', '2', '-c:a', 'aac', input])
    const { webp, durationSeconds } = await convertVideo(createReadStream(input))
    assert.ok(webp.length <= 500 * 1024, `WebP size: ${webp.length} bytes`)
    let animationMs = 0
    for (let offset = 12; offset + 8 <= webp.length;) {
      const length = webp.readUInt32LE(offset + 4)
      if (webp.toString('ascii', offset, offset + 4) === 'ANMF') animationMs += webp.readUIntLE(offset + 20, 3)
      offset += 8 + length + (length % 2)
    }
    assert.ok(Math.abs(animationMs - 10_000) <= 40, `WebP duration: ${animationMs} ms`)
    assert.ok(Math.abs(durationSeconds - 10) < 0.03)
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

test('the bottom crop shows the bottom half and the blur framing fills the canvas', async (t) => {
  try { await exec('ffmpeg', ['-version']) } catch (error) {
    if (error.code === 'ENOENT') return t.skip('FFmpeg is not installed')
    throw error
  }
  const directory = await mkdtemp(join(tmpdir(), 'stickeraudio-crop-'))
  try {
    const input = join(directory, 'video.mp4')
    // Franja superior roja (25 %), resto verde: el recorte "abajo" debe mostrar verde.
    await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:size=90x40:rate=10',
      '-f', 'lavfi', '-i', 'color=green:size=90x120:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=660',
      '-filter_complex', '[0:v][1:v]vstack[v]', '-map', '[v]', '-map', '2:a', '-t', '1',
      '-c:v', 'mpeg4', '-c:a', 'aac', input])
    const cornerPixel = async (webp) => {
      const frame = join(directory, 'frame.webp')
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
      const { stdout } = await exec('ffmpeg', ['-v', 'error', '-i', frame,
        '-vf', 'format=rgb24,crop=1:1:4:4', '-frames:v', '1', '-f', 'rawvideo', '-'], { encoding: 'buffer' })
      return stdout
    }
    const { webp: bottom } = await convertVideo(createReadStream(input), 1, 0, { crop: 'bottom' })
    const bottomPixel = await cornerPixel(bottom)
    assert.ok(bottomPixel[1] > 100 && bottomPixel[0] < 80, `Esquina del recorte abajo: ${[...bottomPixel]}`)
    const { webp: top } = await convertVideo(createReadStream(input), 1, 0, { crop: 'top' })
    const topPixel = await cornerPixel(top)
    assert.ok(topPixel[0] > 180 && topPixel[1] < 80, `Esquina del recorte arriba: ${[...topPixel]}`)
    const { webp: blur } = await convertVideo(createReadStream(input), 1, 0, { crop: 'blur' })
    const blurPixel = await cornerPixel(blur)
    assert.ok(blurPixel[0] + blurPixel[1] + blurPixel[2] > 40, `Esquina del fondo difuminado: ${[...blurPixel]}`)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a video without an audio track becomes a silent sticker with the pack credits', async (t) => {
  try { await exec('ffmpeg', ['-version']) } catch (error) {
    if (error.code === 'ENOENT') return t.skip('FFmpeg is not installed')
    throw error
  }
  const dir = await mkdtemp(join(tmpdir(), 'stickeraudio-silent-'))
  try {
    const input = join(dir, 'video.mp4')
    await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=15',
      '-t', '2', '-c:v', 'mpeg4', '-an', input])
    const media = await convertVideo(createReadStream(input))
    assert.equal(media.ogg, undefined)
    assert.equal(media.waveform, undefined)
    assert.equal(media.durationSeconds, undefined)
    assert.equal(media.webp.toString('ascii', 8, 12), 'WEBP')
    assert.ok(media.webp.length <= 500 * 1024)
    let credit
    for (let offset = 12; offset + 8 <= media.webp.length;) {
      const length = media.webp.readUInt32LE(offset + 4)
      if (media.webp.toString('ascii', offset, offset + 4) === 'EXIF') {
        const data = media.webp.subarray(offset + 8, offset + 8 + length)
        credit = JSON.parse(data.subarray(data.indexOf(0x7b)).toString('utf8'))
      }
      offset += 8 + length + (length % 2)
    }
    assert.equal(credit?.['sticker-pack-name'], 'StickerAudio')
  } finally {
    await rm(dir, { recursive: true, force: true })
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
