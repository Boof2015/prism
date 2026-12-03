import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { buildSync } from 'esbuild'

const source = buildSync({ entryPoints: ['src/renderer/workers/pitchDetection.worker.ts'], bundle: true, write: false, format: 'iife' }).outputFiles[0].text
const dialSource = buildSync({ entryPoints: ['src/renderer/components/pitchDialScale.ts'], bundle: true, write: false, format: 'esm' }).outputFiles[0].text
const { pitchDialBand, pitchDialPosition, pitchDialScale } = await import(`data:text/javascript,${encodeURIComponent(dialSource)}`)
const worker = { postMessage: (result) => { worker.result = result } }
runInNewContext(source, { self: worker, Float32Array, Float64Array, Math })

function detect(tones, mode = 'auto', target = 80, allowUpper = true, fullMode = false) {
  const sampleRate = 48000
  const samples = Float32Array.from({ length: 8192 }, (_, i) => tones.reduce((sum, [hz, gain]) => sum + gain * Math.sin(2 * Math.PI * hz * i / sampleRate), 0))
  worker.onmessage({ data: { id: 1, samples, sampleRate, settings: { mode, primaryTargetHz: 1000, secondaryTargetHz: target, smoothing: 50, fullMode }, allowUpper } })
  return fullMode ? worker.result.peaks : worker.result.peaks[0]
}

test('one needle tracks bass notes through the low range', () => {
  for (const hz of [25, 40, 55, 73.42, 110, 125]) {
    const pitch = detect([[hz, 0.25]])
    assert.ok(Math.abs(pitch.hz - hz) < 4, `${hz} Hz detected as ${pitch?.hz}`)
  }
})

test('guitar fundamentals can lead when bass is absent', () => {
  for (const hz of [164.81, 220, 329.63, 440]) {
    const pitch = detect([[hz, 0.2]])
    assert.ok(Math.abs(pitch.hz - hz) < 6, `${hz} Hz detected as ${pitch?.hz}`)
  }
})

test('bass is preferred over an equally strong higher instrument', () => {
  const pitch = detect([[55, 0.2], [329.63, 0.2]])
  assert.ok(Math.abs(pitch.hz - 55) < 4, `bass detected as ${pitch?.hz}`)
})

test('sub-100 Hz bass leads over a similar-strength 400 Hz line', () => {
  const pitch = detect([[73.42, 0.2], [400, 0.2]])
  assert.ok(Math.abs(pitch.hz - 73.42) < 4, `bass detected as ${pitch?.hz}`)
})

test('above-350 Hz line leads over a similar-strength middle note without bass', () => {
  const pitch = detect([[220, 0.2], [400, 0.2]])
  assert.ok(Math.abs(pitch.hz - 400) < 6, `upper line detected as ${pitch?.hz}`)
})

test('upper notes are excluded while the three-second bass grace period is active', () => {
  const pitch = detect([[220, 0.2], [400, 0.4]], 'auto', 80, false)
  assert.ok(Math.abs(pitch.hz - 220) < 6, `grace-period note detected as ${pitch?.hz}`)
  assert.equal(detect([[400, 0.4]], 'auto', 80, false), undefined)
})

test('lower fundamental wins over a louder overtone', () => {
  const pitch = detect([[40, 0.01], [120, 0.25]])
  assert.ok(Math.abs(pitch.hz - 40) < 4, `bass detected as ${pitch?.hz}`)
})

test('genuine 120 Hz note remains available without a lower fundamental', () => {
  const pitch = detect([[120, 0.25]])
  assert.ok(Math.abs(pitch.hz - 120) < 4, `note detected as ${pitch?.hz}`)
})

test('target mode follows the requested part of the low range', () => {
  const pitch = detect([[55, 0.2], [220, 0.2]], 'semi-auto', 220)
  assert.ok(Math.abs(pitch.hz - 220) < 6, `target detected as ${pitch?.hz}`)
})

test('upper frequencies do not take the single needle', () => {
  assert.equal(detect([[1000, 0.2]]), undefined)
})

test('moving spectral ridge keeps a near-strength rival from stealing a slide', () => {
  const sampleRate = 48000
  const frame = (tones) => Float32Array.from({ length: 8192 }, (_, i) => tones.reduce((sum, [hz, gain]) => sum + gain * Math.sin(2 * Math.PI * hz * i / sampleRate), 0))
  const analyse = (tones) => {
    worker.onmessage({ data: { id: 2, ownerId: 41, samples: frame(tones), sampleRate, settings: { mode: 'auto', secondaryTargetHz: 80 } } })
    return worker.result.peaks[0]
  }
  analyse([[55, 0.22]])
  analyse([[58, 0.22]])
  const sliding = analyse([[61, 0.22], [90, 0.23]])
  assert.ok(Math.abs(sliding.hz - 61) < 4, `moving ridge detected as ${sliding?.hz}`)
  worker.onmessage({ data: { resetOwnerId: 41 } })
})

test('the full dial is reused for bass and upper notes with matching labels', () => {
  assert.equal(pitchDialBand(55), 'bass')
  assert.equal(pitchDialBand(400), 'upper')
  assert.equal(pitchDialPosition(20, 'bass'), 0)
  assert.equal(pitchDialPosition(100, 'bass'), 1)
  assert.equal(pitchDialPosition(300, 'upper'), 0)
  assert.equal(pitchDialPosition(500, 'upper'), 1)
  assert.match(pitchDialScale('bass').label, /20–100/)
  assert.match(pitchDialScale('upper').label, /300–500/)
})

test('full mode restores independent bass, middle, and high needles', () => {
  const [bass, middle, high] = detect([[55, 0.25], [440, 0.2], [1500, 0.2]], 'auto', 80, false, true)
  assert.ok(Math.abs(bass.hz - 55) < 4, `bass detected as ${bass?.hz}`)
  assert.ok(Math.abs(middle.hz - 440) < 6, `middle detected as ${middle?.hz}`)
  assert.ok(Math.abs(high.hz - 1500) < 10, `high detected as ${high?.hz}`)
})

test('full-mode bass keeps lower-fundamental detection under a loud overtone', () => {
  const [bass] = detect([[40, 0.01], [120, 0.25]], 'auto', 80, false, true)
  assert.ok(Math.abs(bass.hz - 40) < 4, `bass detected as ${bass?.hz}`)
})
