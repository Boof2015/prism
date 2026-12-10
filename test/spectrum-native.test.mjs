import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

const require = createRequire(import.meta.url)
const nativeAddon = require('../native/build/Release/visualizer_dsp.node')
const { spectrum } = nativeAddon

const SAMPLE_RATE = 48000
const SILENCE_DB = -120

function createTone(frequencyHz, length, amplitude = 1) {
  const samples = new Float32Array(length)
  for (let index = 0; index < length; index += 1) {
    samples[index] = Math.sin((2 * Math.PI * frequencyHz * index) / SAMPLE_RATE) * amplitude
  }
  return samples
}

function configure(fftSize) {
  spectrum.setFFTSize(fftSize)
  spectrum.setSampleRate(SAMPLE_RATE)
  spectrum.setSmoothing(0)
  spectrum.reset()
}

function assertAlmostEqual(actual, expected, tolerance, message) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${message}: expected ${expected} +/- ${tolerance}, got ${actual}`,
  )
}

function interpolatePeakDb(magnitudes) {
  let peakBin = 1
  for (let index = 2; index < magnitudes.length - 1; index += 1) {
    if (magnitudes[index] > magnitudes[peakBin]) peakBin = index
  }

  const y1 = magnitudes[peakBin - 1]
  const y2 = magnitudes[peakBin]
  const y3 = magnitudes[peakBin + 1]
  const denominator = y1 - (2 * y2) + y3
  if (Math.abs(denominator) <= 1e-9) return y2
  const offset = Math.max(-0.5, Math.min(0.5, 0.5 * (y1 - y3) / denominator))
  return y2 - (0.25 * (y1 - y3) * offset)
}

test('spectrum readiness tracks audio rather than allocated magnitude buffers', () => {
  assert.equal(spectrum.hasSpectrumData(), false, 'a fresh analyzer has only placeholders')
  spectrum.getMagnitudes()
  spectrum.pushSamples(new Float32Array(0))
  spectrum.pushStereoSamples(new Float32Array(0), new Float32Array(0))
  assert.equal(spectrum.hasSpectrumData(), false, 'reads and empty pushes do not supply audio')

  spectrum.pushSamples(new Float32Array([0]))
  assert.equal(spectrum.hasSpectrumData(), true, 'even a partial silent PCM block is real data')
  spectrum.getMagnitudes()
  spectrum.pushSamples(new Float32Array(0))
  assert.equal(spectrum.hasSpectrumData(), true, 'data remains ready between audio blocks')
  spectrum.setFFTSize(spectrum.getFFTSize())
  assert.equal(spectrum.hasSpectrumData(), true, 'unchanged FFT size preserves data')

  spectrum.reset()
  assert.equal(spectrum.hasSpectrumData(), false)
  spectrum.pushStereoSamples(new Float32Array([0.25]), new Float32Array([0.5]))
  assert.equal(spectrum.hasSpectrumData(), true)
  spectrum.setFFTSize(spectrum.getFFTSize() * 2)
  assert.equal(spectrum.hasSpectrumData(), false, 'FFT resizing replaces the audio history')
  spectrum.process(new Float32Array([0.25]))
  assert.equal(spectrum.hasSpectrumData(), true)
  spectrum.reset()
})

test('native capture exports preserve the renderer-facing API shape', () => {
  for (const exportName of ['macosCapture', 'windowsCapture', 'linuxCapture']) {
    const capture = nativeAddon[exportName]
    assert.ok(capture, `${exportName} should be exported`)
    for (const method of ['getSupport', 'listOutputDevices', 'start', 'stop', 'drain', 'nowMilliseconds']) {
      assert.equal(typeof capture[method], 'function', `${exportName}.${method} should be a function`)
    }
  }

  const deviceInputCapture = nativeAddon.deviceInputCapture
  assert.ok(deviceInputCapture, 'deviceInputCapture should be exported')
  for (const method of [
    'getSupport',
    'listInputDevices',
    'start',
    'setChannelRouting',
    'stop',
    'drain',
    'nowMilliseconds',
  ]) {
    assert.equal(typeof deviceInputCapture[method], 'function', `deviceInputCapture.${method} should be a function`)
  }
  const inputSupport = deviceInputCapture.getSupport()
  assert.equal(typeof inputSupport.available, 'boolean')
  assert.ok(inputSupport.reason === null || typeof inputSupport.reason === 'string')
  if (!inputSupport.available) assert.ok(inputSupport.reason, 'runtime failures include a reason')

  const activeExport = process.platform === 'darwin'
    ? 'macosCapture'
    : process.platform === 'win32'
      ? 'windowsCapture'
      : 'linuxCapture'
  assert.equal(typeof nativeAddon[activeExport].setChannelRouting, 'function')
  const support = nativeAddon[activeExport].getSupport()
  assert.equal(typeof support.available, 'boolean')
  assert.ok(support.reason === null || typeof support.reason === 'string')

  for (const exportName of ['macosCapture', 'windowsCapture', 'linuxCapture']) {
    if (exportName === activeExport) continue
    const capture = nativeAddon[exportName]
    assert.deepEqual(capture.listOutputDevices(), [])
    assert.equal(capture.getSupport().available, false)
    assert.deepEqual(capture.drain(), { chunks: [], overwriteCount: 0, queueDepth: 0 })
    assert.throws(() => capture.start(), /unavailable on the current platform/)
  }

  assert.ok(nativeAddon.windowsMedia)
  for (const method of ['getSupport', 'getSpotifyPlaybackState', 'sendSpotifyControl',
    'getTidalPlaybackState', 'sendTidalControl', 'getGenericPlaybackState', 'sendGenericControl']) {
    assert.equal(typeof nativeAddon.windowsMedia[method], 'function')
  }
  // An unknown token must never dispatch to whichever app currently owns media controls.
  assert.throws(() => nativeAddon.windowsMedia.sendGenericControl('unknown-session', 'pause'))
  if (process.platform !== 'win32') assert.equal(nativeAddon.windowsMedia.getGenericPlaybackState(), null)
})

test('spectrum channel-max dBFS is calibrated for bin-centered amplitudes', () => {
  const fftSize = 2048
  const bin = 42
  const frequencyHz = bin * SAMPLE_RATE / fftSize

  for (const amplitude of [1, 0.5, 0.1]) {
    configure(fftSize)
    spectrum.pushSamples(createTone(frequencyHz, fftSize, amplitude))
    const expectedDbfs = 20 * Math.log10(amplitude)
    const filledMagnitudes = new Float32Array(fftSize / 2)
    assert.equal(spectrum.fillChannelMaxMagnitudes(filledMagnitudes), fftSize / 2)
    assertAlmostEqual(
      filledMagnitudes[bin],
      expectedDbfs,
      0.05,
      `amplitude ${amplitude}`,
    )
  }
})

test('spectrum off-bin dBFS interpolation stays within 0.3 dB across FFT sizes', () => {
  for (const fftSize of [1024, 2048, 4096, 8192, 16384]) {
    configure(fftSize)
    spectrum.pushSamples(createTone(440, fftSize))
    assertAlmostEqual(
      interpolatePeakDb(spectrum.getChannelMaxMagnitudes()),
      0,
      0.3,
      `FFT size ${fftSize}`,
    )
  }
})

test('spectrum preserves Mid/Side curves while channel-max follows the louder L/R channel', () => {
  const fftSize = 2048
  const bin = 42
  const frequencyHz = bin * SAMPLE_RATE / fftSize
  const fullScale = createTone(frequencyHz, fftSize)
  const halfScale = createTone(frequencyHz, fftSize, 0.5)
  const silence = new Float32Array(fftSize)
  const inverted = Float32Array.from(fullScale, (sample) => -sample)

  configure(fftSize)
  spectrum.pushStereoSamples(fullScale, silence)
  assertAlmostEqual(spectrum.getMagnitudes()[bin], -6.0206, 0.05, 'left-only Mid level')
  assertAlmostEqual(spectrum.getSideMagnitudes()[bin], -6.0206, 0.05, 'left-only Side level')
  assertAlmostEqual(spectrum.getChannelMaxMagnitudes()[bin], 0, 0.05, 'left-only channel max')

  configure(fftSize)
  spectrum.pushStereoSamples(silence, fullScale)
  assertAlmostEqual(spectrum.getChannelMaxMagnitudes()[bin], 0, 0.05, 'right-only channel max')

  configure(fftSize)
  spectrum.pushStereoSamples(halfScale, fullScale)
  assertAlmostEqual(spectrum.getChannelMaxMagnitudes()[bin], 0, 0.05, 'unequal-channel max')

  configure(fftSize)
  spectrum.pushStereoSamples(fullScale, inverted)
  assert.equal(spectrum.getMagnitudes()[bin], SILENCE_DB)
  assertAlmostEqual(spectrum.getSideMagnitudes()[bin], 0, 0.05, 'anti-phase Side level')
  assertAlmostEqual(spectrum.getChannelMaxMagnitudes()[bin], 0, 0.05, 'anti-phase channel max')
})

test('selecting spectrum outputs preserves each requested curve across the audio history', (t) => {
  t.after(() => spectrum.setAnalysisOutputs(true, true))
  for (const size of [1024, 2048, 4096, 8192, 16384]) {
    configure(size)
    spectrum.setSmoothing(0.9)
    const left = createTone(501, size + 7)
    const right = createTone(2763, size + 7, 0.25)
    const silence = new Float32Array(size)
    const blocks = [
      [left.subarray(0, size / 4)], [left, right], [right, left],
      [silence.subarray(0, size / 8)], [left, left.map(value => -value)], [silence],
    ]
    function frames(sideLine, channelMax) {
      spectrum.setAnalysisOutputs(sideLine, channelMax)
      spectrum.reset()
      return blocks.map(([l, r]) => {
        if (r) spectrum.pushStereoSamples(l, r)
        else spectrum.pushSamples(l)
        return {
          raw: spectrum.getRawMagnitudes(), mid: spectrum.getMagnitudes(),
          side: spectrum.getSideMagnitudes(), max: spectrum.getChannelMaxMagnitudes(),
        }
      })
    }
    const full = frames(true, true)
    for (const [sideLine, channelMax] of [[false, false], [true, false], [false, true]]) {
      frames(sideLine, channelMax).forEach((frame, index) => {
        assert.deepEqual(frame.raw, full[index].raw)
        assert.deepEqual(frame.mid, full[index].mid)
        if (sideLine) assert.deepEqual(frame.side, full[index].side)
        else assert.ok(frame.side.every(db => db === -100))
        if (channelMax) assert.deepEqual(frame.max, full[index].max)
        else assert.ok(frame.max.every(db => db === -100))
      })
    }
  }
})

test('output changes clear old channel history and reference mode computes all curves', (t) => {
  t.after(() => {
    spectrum.setReferenceEnabled(false)
    spectrum.setAnalysisOutputs(true, true)
  })
  const size = 2048
  configure(size)
  const left = createTone(1500, size)
  const inverted = left.map(value => -value)
  spectrum.setAnalysisOutputs(false, false)
  spectrum.pushStereoSamples(left, inverted)
  spectrum.setAnalysisOutputs(false, false)
  assert.equal(spectrum.hasSpectrumData(), true)
  spectrum.setAnalysisOutputs(true, true)
  assert.equal(spectrum.hasSpectrumData(), false)
  spectrum.pushSamples(new Float32Array(size / 4))
  assert.ok(spectrum.getSideMagnitudes().every(db => db === SILENCE_DB))
  assert.ok(spectrum.getChannelMaxMagnitudes().every(db => db === SILENCE_DB))

  const right = new Float32Array(size)
  spectrum.setReferenceEnabled(true)
  spectrum.pushStereoSamples(left, right)
  const mid = spectrum.getMagnitudes(), side = spectrum.getSideMagnitudes()
  const max = spectrum.getChannelMaxMagnitudes(), level = spectrum.getReferenceLevel()
  assertAlmostEqual(max[64], 0, 0.05, 'full reference channel max')
  spectrum.setAnalysisOutputs(false, false)
  spectrum.pushStereoSamples(left, right)
  assert.deepEqual(spectrum.getMagnitudes(), mid)
  assert.deepEqual(spectrum.getSideMagnitudes(), side)
  assert.deepEqual(spectrum.getChannelMaxMagnitudes(), max)
  assert.deepEqual(spectrum.getReferenceLevel(), level)
  spectrum.setReferenceEnabled(false)
  spectrum.pushStereoSamples(left, right)
  assert.ok(spectrum.getChannelMaxMagnitudes().every(db => db === -100))
})
