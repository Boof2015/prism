import assert from 'node:assert/strict'
import test from 'node:test'
import { WaterfallRowCache, WaterfallSnapshotCache, softenWaterfallSpectra } from '../../src/renderer/visualizers/waterfallPlot'
import type { WaterfallFrame } from '../../src/types/waterfall'

function snapshot(now: number, ticks: number[], columns = 128, seed = 0): WaterfallFrame {
  return {
    audioSeconds: now,
    columns,
    frequencies: new Float32Array(columns),
    ages: Float32Array.from(ticks, tick => now - tick / 60),
    levels: Float32Array.from({ length: columns * ticks.length }, (_, i) =>
      -60 + 18 * Math.cos(i % columns * 0.1 + ticks[Math.floor(i / columns)] + seed)),
  }
}

test('waterfall reuses identical capture rows through scrolling and dropped reads', () => {
  const cache = new WaterfallRowCache()
  const original = snapshot(3, [180, 170, 161, 151])
  const previous = cache.getRows(original)
  const next = snapshot(3.325, [199, 190, 180, 170])
  const rows = cache.getRows(next)
  assert.equal(rows[2], previous[0])
  assert.equal(rows[3], previous[1])
  const reference = softenWaterfallSpectra(next)
  rows.forEach((row, i) => assert.deepEqual(row, reference.subarray(i * next.columns, (i + 1) * next.columns)))
})

test('waterfall validates raw content when a timestamp or frame buffer is reused', () => {
  const cache = new WaterfallRowCache()
  const frame = snapshot(1, [60, 51])
  const first = cache.getRows(frame)
  frame.levels[0] += 15
  const changed = cache.getRows(frame)
  assert.notEqual(changed[0], first[0])
  assert.equal(changed[1], first[1])
  assert.deepEqual(changed[0], softenWaterfallSpectra(frame).subarray(0, frame.columns))

  const resized = snapshot(1, [60, 51], 2, 40)
  assert.deepEqual(cache.getRows(resized)[0], softenWaterfallSpectra(resized).subarray(0, 2))
  assert.deepEqual(cache.getRows(snapshot(0, [])), [])
  assert.notEqual(cache.getRows(frame)[1], first[1], 'only the previous selection should be retained')
})


test('waterfall reuses the held plugin snapshot and processes a replacement at the same time', () => {
  const cache = new WaterfallSnapshotCache()
  const frame = snapshot(2, [120, 111])
  const levels = cache.getLevels(frame)
  assert.equal(cache.getLevels(frame), levels)
  const replacement = snapshot(2, [120, 111], 128, 42)
  assert.deepEqual(cache.getLevels(replacement), softenWaterfallSpectra(replacement))
  assert.notDeepEqual(cache.getLevels(replacement), levels)
})
