import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

const require = createRequire(import.meta.url)
const { equalizerApo } = require('../native/build/Release/visualizer_dsp.node')

const DEVICE = 'Speakers Acme DAC {11111111-2222-3333-4444-555555555555}'
const LENGTH = 65536

// `files` is the text of config.txt, or an object of file names and contents.
async function withConfig(files, run) {
  const directory = await mkdtemp(join(tmpdir(), 'prism-equalizer-'))
  try {
    for (const [name, content] of Object.entries(typeof files === 'string' ? { 'config.txt': files } : files)) {
      await mkdir(dirname(join(directory, name)), { recursive: true })
      await writeFile(join(directory, name), content)
    }
    return run((channels, options = {}) => equalizerApo.undo(
      { configDirectory: directory, device: DEVICE, sampleRate: 48000, ...options }, channels), directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const impulse = (at = 0, value = 1) => {
  const samples = new Float32Array(LENGTH)
  samples[at] = value
  return samples
}
const db = (gain) => 20 * Math.log10(Math.abs(gain))
const energy = (samples) => samples.reduce((sum, value) => sum + value * value, 0)

// For configurations of plain gains: what the undo does to each channel, in dB.
const undoneGains = (files, options) => withConfig(files, (undo) => {
  const { active, channels, problems } = undo([impulse(), impulse()], options)
  assert.deepEqual(problems, [])
  return active ? channels.map((samples) => Number(db(samples[0]).toFixed(3))) : 'inactive'
})

const fixture = JSON.parse(readFileSync(new URL('./fixtures/equalizer-apo.json', import.meta.url), 'utf8'))
const decode = (text) => {
  const samples = new Float32Array(LENGTH)
  const bytes = Buffer.from(text, 'base64')
  for (let i = 0; i < bytes.length / 4; ++i) samples[i] = bytes.readFloatLE(i * 4)
  return samples
}

for (const { name, sampleRate, config, responses } of fixture.cases) {
  test(`restores what Equalizer APO made of an impulse: ${name}`, () => withConfig(config, (undo) => {
    for (const [input, outputs] of responses.entries()) {
      const result = undo(outputs.map(decode), { sampleRate })
      assert.equal(result.undone, true)
      assert.deepEqual(result.problems, [])
      for (const [c, samples] of result.channels.entries()) {
        const expected = c === input ? 1 : 0
        assert.ok(Math.abs(samples[0] - expected) < 1e-3, `channel ${c} starts with ${samples[0]}`)
        samples[0] -= expected
        assert.ok(energy(samples) < 1e-6, `channel ${c} keeps ${(10 * Math.log10(energy(samples))).toFixed(1)} dB of the equalizer`)
      }
    }
  }))
}

test('applies the lines Equalizer APO applies to this device, stage and channel', async () => {
  assert.deepEqual(await undoneGains('Preamp: -6 dB'), [6, 6])
  assert.deepEqual(await undoneGains('  Preamp: -6,5 dB\r\n'), [6.5, 6.5])
  assert.equal(await undoneGains('# Preamp: -6 dB\npreamp: -6 dB\nPreamp: 0 dB\nNotes: Preamp'), 'inactive')
  assert.equal(await undoneGains('Filter: ON PK Fc 800 Hz Gain 0 dB Q 1\nFilter: ON LS Fc 80 Hz Gain 0 dB'), 'inactive')
  assert.equal(await undoneGains('LoudnessCorrection: State   0 ReferenceLevel 80 ReferenceOffset 0'), 'inactive')
  assert.equal(await undoneGains('Filter: ON IIR Order 999999999999999999999 Coefficients 1 0 1 0'), 'inactive')
  assert.deepEqual(await undoneGains('Eval: x = 1\nPreamp: -6 dB'), [6, 6])
  assert.equal(await undoneGains({ 'other.txt': 'Preamp: -6 dB' }), 'inactive')

  assert.deepEqual(await undoneGains('Device: speakers\nPreamp: -6 dB\nDevice: Headset\nPreamp: -20 dB\nDevice: all\nPreamp: -1 dB'), [7, 7])
  assert.deepEqual(await undoneGains('Device: Headset; dac ACME\nPreamp: -6 dB'), [6, 6])
  assert.equal(await undoneGains('Device: Acme Headset\nPreamp: -6 dB'), 'inactive')
  // The endpoint id only counts when it is spelled out in braces.
  assert.equal(await undoneGains('Device: 11111111\nPreamp: -6 dB'), 'inactive')
  assert.deepEqual(await undoneGains('Device: {11111111-2222-3333-4444-555555555555}\nPreamp: -6 dB'), [6, 6])

  assert.deepEqual(await undoneGains('Channel: R\nPreamp: -6 dB\nChannel: 1\nPreamp: 2 dB\nChannel: all\nPreamp: -1 dB'), [-1, 7])
  assert.equal(await undoneGains('Channel: C\nPreamp: -6 dB'), 'inactive')
  assert.deepEqual(await undoneGains('Copy: V=L\nChannel: V\nPreamp: -6 dB\nCopy: L=V R=-3dB*R'), [6, 3])

  const stages = 'Preamp: -1 dB\nStage: pre-mix\nPreamp: -2 dB\nStage: post-mix\nPreamp: -4 dB\nStage: capture\nPreamp: -8 dB'
  assert.deepEqual(await undoneGains(stages), [7, 7])
  assert.deepEqual(await undoneGains(stages, { preMix: false }), [5, 5])
  assert.deepEqual(await undoneGains(stages, { postMix: false }), [3, 3])
})

test('Copy resolves all inputs before adding outputs and preserves non-silent constants', async () => {
  for (const config of ['Copy: V=L L=V', 'Copy: V=0.1\nCopy: L=V+0.5*L']) {
    await withConfig(config, (undo) => {
      const { channels, problems } = undo([impulse(), impulse()])
      assert.deepEqual(problems, ['L: Copy mixes or drops channels, which cannot be undone.'])
      assert.equal(channels[0][0], 1)
    })
  }
})

test('Copy gains that round to the same six decimals keep distinct inverses', () => withConfig(
  'Copy: L=0.0000011*L R=0.0000014*R', (undo) => {
    const { channels } = undo([impulse(0, 0.0000011), impulse(0, 0.0000014)])
    for (const samples of channels) assert.ok(Math.abs(samples[0] - 1) < 1e-6)
  },
))

test('selections made in an included file end with it', async () => {
  assert.deepEqual(await undoneGains({
    'config.txt': 'Channel: L\nInclude: inner.txt\nPreamp: -1 dB',
    'inner.txt': 'Channel: R\nPreamp: -2 dB\nStage: capture\nPreamp: -20 dB\nDevice: Headset\nPreamp: -20 dB',
  }), [1, 2])
  assert.deepEqual(await undoneGains({ 'config.txt': 'Include: config.txt\nPreamp: -0.01 dB' }), [1.01, 1.01])
})

test('channels delayed by different amounts line up again', () => withConfig(
  'Channel: R\nDelay: 1 ms\nDelay: 10 samples\nChannel: all\nDelay: 5 samples',
  (undo) => {
    const { channels, problems } = undo([impulse(5), impulse(63)])
    assert.deepEqual(problems, [])
    for (const samples of channels) assert.ok(Math.abs(samples[63] - 1) < 1e-6 && Math.abs(energy(samples) - 1) < 1e-6)
  },
))

test('a silent packet after a long pause still receives earlier samples from the same block', () => withConfig(
  'Channel: R\nDelay: 1 ms # alignment', (undo) => {
    const { channels } = undo([impulse(), impulse(48)], { packetFrames: 16 })
    for (const samples of channels) assert.equal(samples[48], 1)
  },
))

test('silent and unstable filters cannot introduce extreme or non-finite gains', async () => {
  for (const config of ['Filter: ON IIR Order 1 Coefficients 0 0 1 0', 'Filter: ON PK Fc 25000 Hz Gain -6 dB Q 1']) {
    await withConfig(config, (undo) => {
      const result = undo([impulse(), impulse()])
      assert.equal(result.undone, false)
      assert.deepEqual(result.problems, ['A silent or invalid filter cannot be undone.'])
      assert.deepEqual(result.channels[0], impulse())
    })
  }
})

test('names what cannot be undone and still restores the rest', async () => {
  const check = (config, expected, options, input = [impulse(), impulse()]) => withConfig(config, (undo) => {
    const result = undo(input, options)
    assert.equal(result.active, true)
    assert.deepEqual(result.problems, expected.problems)
    assert.equal(result.undone, expected.undone)
    return result
  })
  await check('VSTPlugin: Library reverb.dll', { problems: ['VST plugin cannot be undone.'], undone: false })
  await check('LoudnessCorrection: State 1 ReferenceLevel 80 ReferenceOffset 0', {
    problems: ['Loudness correction cannot be undone.'], undone: false })
  const plugin = await check('Preamp: -6 dB\nVSTPlugin: Library reverb.dll', { problems: ['VST plugin cannot be undone.'], undone: true })
  assert.ok(Math.abs(db(plugin.channels[0][0]) - 6) < 1e-3)

  // Without knowing which branch applies, any correction would be a guess.
  const conditional = await check('Preamp: -6 dB\nIf: sampleRate == 48000\nPreamp: -3 dB\nEndIf:', {
    problems: ['Uses If conditions, which Prism does not evaluate.'], undone: false })
  assert.equal(conditional.channels[0][0], 1)
  await check('Preamp: -6 dB\nStage: `"post-mix"`\nPreamp: -4 dB', { problems: ['Uses inline expressions, which Prism does not evaluate.'], undone: false })
  await check('Preamp: `-3 * 2` dB', { problems: ['Uses inline expressions, which Prism does not evaluate.'], undone: false })
  await check('Copy: L=0.5*L+0.5*R R=0.5*L+0.5*R', { problems: ['Copy mixes or drops channels, which cannot be undone.'], undone: false })
  await check('Filter: ON AP Fc 900 Hz Q 0.7', { problems: ['Phase shifts remain; levels are restored.'], undone: true })
  await check('Channel: SUB\nFilter: ON LP Fc 80 Hz\nFilter: ON LP Fc 80 Hz', {
    problems: ['LFE: Some frequencies are cut too deeply to restore.'], undone: true }, {}, Array.from({ length: 6 }, () => impulse()))
})

test('narrow and subsonic filters are undone accurately down to 20 Hz', async () => {
  // [configuration, biquad coefficients as in the Audio EQ Cookbook, allowed error in dB]
  const biquad = (type, hz, gain, q) => {
    const w = 2 * Math.PI * hz / 48000, a = 10 ** (gain / 40), alpha = Math.sin(w) / (2 * q), cos = Math.cos(w)
    const b = type === 'PK' ? [1 + alpha * a, -2 * cos, 1 - alpha * a] : [(1 + cos) / 2, -(1 + cos), (1 + cos) / 2]
    const d = type === 'PK' ? [1 + alpha / a, -2 * cos, 1 - alpha / a] : [1 + alpha, -2 * cos, 1 - alpha]
    return [...b, ...d].map((value) => value / d[0])
  }
  const response = ([b0, b1, b2, , a1, a2]) => {
    const samples = new Float32Array(1 << 18)
    for (let i = 0, x1 = 0, x2 = 0, y1 = 0, y2 = 0; i < samples.length; ++i) {
      const x = i === 0 ? 1 : 0, y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
      samples[i] = y; x2 = x1; x1 = x; y2 = y1; y1 = y
    }
    return samples
  }
  const levelAt = (samples, hz) => {
    let re = 0, im = 0
    samples.forEach((value, i) => { re += value * Math.cos(2 * Math.PI * hz * i / 48000); im += value * Math.sin(2 * Math.PI * hz * i / 48000) })
    return 10 * Math.log10(re * re + im * im)
  }
  for (const [type, hz, gain, q] of [['HP', 20, 0, Math.SQRT1_2], ['PK', 20, -12, 20], ['PK', 20, -24, 20], ['PK', 35, 10, 12]]) {
    const config = type === 'HP' ? `Filter: ON HP Fc ${hz} Hz` : `Filter: ON PK Fc ${hz} Hz Gain ${gain} dB Q ${q}`
    await withConfig(config, (undo) => {
      const recorded = response(biquad(type, hz, gain, q))
      const { channels, problems } = undo([recorded, recorded])
      assert.deepEqual(problems, [], config)
      for (const frequency of [20, 21, 25, 35, 50, 100, 1000]) {
        const level = levelAt(channels[0], frequency)
        assert.ok(Math.abs(level) < 0.5, `${config}: ${level.toFixed(2)} dB left at ${frequency} Hz`)
      }
    })
  }
})

test('does not depend on how the audio is split into packets', () => withConfig(
  'Preamp: -5 dB\nFilter: ON PK Fc 60 Hz Gain -9 dB Q 6\nGraphicEQ: 30 4; 300 0; 3000 -5; 15000 3',
  (undo) => {
    let seed = 1
    const noise = Float32Array.from({ length: LENGTH }, () => ((seed = (seed * 48271) % 2147483647) / 2147483647 - 0.5))
    const reference = undo([noise, noise], { packetFrames: 480 }).channels[0]
    for (const packetFrames of [1, 511, 513, 20000]) {
      const { channels } = undo([noise, noise], { packetFrames })
      for (const samples of channels) {
        assert.ok(samples.every((value, i) => Math.abs(value - reference[i]) < 1e-5), `${packetFrames} frames per packet`)
      }
    }
  },
))

test('an edit during playback takes over from the audio already received', () => withConfig(
  { 'config.txt': 'Preamp: -6 dB', 'next/config.txt': 'Preamp: -5 dB\nFilter: ON PK Fc 60 Hz Gain -9 dB Q 6\nChannel: R\nDelay: 100 ms' },
  (undo, directory) => {
    const noise = Float32Array.from({ length: LENGTH }, (_, i) => Math.sin(i * i * 0.00037) * 0.5)
    const nextConfigDirectory = join(directory, 'next')
    const expected = undo([noise, noise], { configDirectory: nextConfigDirectory })
    const edited = undo([noise, noise], { switchFrame: 48000, nextConfigDirectory })
    edited.channels.forEach((samples, c) => {
      assert.ok(Math.abs(samples[40000] - noise[40000] * 10 ** (6 / 20)) < 1e-5, 'the first configuration applies before the edit')
      const settled = 48000 + 2 * 512
      const error = Math.max(...samples.subarray(settled).map((value, i) => Math.abs(value - expected.channels[c][settled + i])))
      assert.ok(error < 1e-5, `channel ${c} differs by ${error} right after the crossfade`)
    })
  },
))

test('undoes a convolution with a WAV file and skips one for another sample rate', async () => {
  const wav = (sampleRate, channels) => {
    const frames = channels[0].length, data = Buffer.alloc(frames * channels.length * 4), header = Buffer.alloc(44)
    channels.forEach((samples, c) => samples.forEach((value, i) => data.writeFloatLE(value, (i * channels.length + c) * 4)))
    header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVEfmt ', 8); header.writeUInt32LE(16, 16)
    header.writeUInt16LE(3, 20); header.writeUInt16LE(channels.length, 22); header.writeUInt32LE(sampleRate, 24)
    header.writeUInt32LE(sampleRate * channels.length * 4, 28); header.writeUInt16LE(channels.length * 4, 32); header.writeUInt16LE(32, 34)
    header.write('data', 36); header.writeUInt32LE(data.length, 40)
    return Buffer.concat([header, data])
  }
  const responses = [[0.8, 0.4, -0.1], [0.5, 0, 0.2]]
  const recorded = responses.map((taps) => { const samples = new Float32Array(LENGTH); samples.set(taps); return samples })
  await withConfig({ 'config.txt': 'Convolution: room.wav', 'room.wav': wav(48000, responses) }, (undo) => {
    const { channels, problems } = undo(recorded)
    assert.deepEqual(problems, [])
    for (const samples of channels) {
      samples[0] -= 1
      assert.ok(energy(samples) < 1e-8)
    }
  })
  await withConfig({ 'config.txt': 'Convolution: room.wav', 'room.wav': wav(44100, responses) }, (undo) => {
    assert.equal(undo(recorded).active, false)
  })
})
