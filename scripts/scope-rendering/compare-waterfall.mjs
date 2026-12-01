// Compare independently built addons and the renderer filters from both source trees.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const [baselineSource, baselineAddon] = process.argv.slice(2)
if (!baselineSource || !baselineAddon) throw new Error('Expected baseline source directory and addon filename')
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const require = createRequire(import.meta.url)
const analyzers = [resolve(baselineAddon), join(root, 'native/build/Release/visualizer_dsp.node')]
  .map(path => require(path).waterfall)
async function loadPlot(directory) {
  const { outputFiles } = await build({ entryPoints: [join(directory, 'src/renderer/visualizers/waterfallPlot.ts')],
    bundle: true, write: false, format: 'esm' })
  return import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
}
const baselinePlot = await loadPlot(resolve(baselineSource))
const { WaterfallRowCache } = await loadPlot(root)
const cache = new WaterfallRowCache()
const defaults = { sampleRate: 48000, fftSize: 2048, historySeconds: 5, smoothing: 0.9,
  tiltDbPerOctave: 2, minFrequency: 10, maxFrequency: 24000, scaleMode: 'log' }
const pcm = Float32Array.from({ length: 96000 }, (_, i) =>
  0.41 * Math.sin(i * 0.177 + 0.11 * Math.cos(i * 0.008)) + 0.19 * Math.sin(i * 0.53 * Math.sin(i * 0.004)))
const configChanges = new Map([[3, { scaleMode: 'mel' }], [7, { scaleMode: 'linear' }],
  [9, { maxFrequency: 9000 }], [13, { tiltDbPerOctave: 4 }], [17, { historySeconds: 2 }],
  [20, { scaleMode: 'log', historySeconds: 1, maxFrequency: 24000 }], [23, { smoothing: 0.8 }]])
const bytes = array => Buffer.from(array.buffer, array.byteOffset, array.byteLength)

let matchedFrames = 0
function compareFrame(ridges, columns) {
  const [before, after] = analyzers.map(analyzer => analyzer.getFrame(ridges, columns))
  assert.equal(before.audioSeconds, after.audioSeconds)
  assert.equal(before.columns, after.columns)
  for (const name of ['levels', 'ages', 'frequencies'])
    assert.ok(bytes(before[name]).equals(bytes(after[name])), `Frame ${matchedFrames}: ${name}`)
  const expected = baselinePlot.softenWaterfallSpectra(before)
  const rows = cache.getRows(after)
  assert.equal(rows.length, after.ages.length)
  rows.forEach((row, i) => assert.ok(bytes(row).equals(bytes(expected.subarray(i * columns, (i + 1) * columns))),
    `Frame ${matchedFrames}: softened row ${i}`))
  matchedFrames++
}
for (const fps of [30, 60, 120]) for (const sampleRate of [44101, 48000]) {
  let config = { ...defaults, sampleRate, historySeconds: 1 }
  for (const analyzer of analyzers) { analyzer.reset(); analyzer.configure(config) }
  for (let i = 0; i < fps * 5; i++) {
    const start = Math.round(i * sampleRate / fps)
    const count = Math.round((i + 1) * sampleRate / fps) - start
    const offset = start % (pcm.length - count)
    const chunk = pcm.subarray(offset, offset + count)
    const phase = i % fps
    const change = configChanges.get(phase)
    if (change) config = { ...config, ...change }
    for (const analyzer of analyzers) {
      analyzer.processStereo(chunk, chunk)
      if (change) analyzer.configure(config)
      if (i === fps * 3 || i === fps * 4) analyzer.reset()
    }
    const ridges = phase === 13 ? 16 : 64
    const columns = i < fps * 3 ? 128 : i < fps * 4 ? 2 : 512
    if (phase !== 12) compareFrame(ridges, columns)
    if (phase === 11) compareFrame(ridges, columns)
  }
}

const timings = []
for (const [ridges, columns, fftSize, historySeconds] of [[16, 320, 2048, 5], [32, 512, 2048, 5], [64, 512, 16384, 30]]) {
  for (let round = 0; round < 5; round++) for (const index of round % 2 ? [1, 0] : [0, 1]) {
    const analyzer = analyzers[index]
    analyzer.reset()
    analyzer.configure({ ...defaults, fftSize, historySeconds })
    const second = pcm.subarray(0, 48000)
    for (let s = 0; s <= historySeconds; s++) analyzer.processStereo(second, second)
    const times = []
    for (let i = -100; i < 360; i++) {
      const offset = ((i + 100) * 800) % pcm.length
      const chunk = pcm.subarray(offset, offset + 800)
      analyzer.processStereo(chunk, chunk)
      const start = performance.now()
      analyzer.getFrame(ridges, columns)
      const elapsed = performance.now() - start
      if (i >= 0) times.push(elapsed)
    }
    times.sort((a, b) => a - b)
    timings.push({ ridges, columns, round, variant: index ? 'current' : 'baseline', p50: times[180], p95: times[342] })
  }
}
console.log(JSON.stringify({ matchedFrames, timings }, null, 2))
