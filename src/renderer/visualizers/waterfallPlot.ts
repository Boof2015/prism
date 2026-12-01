import { WATERFALL_RIDGES, type WaterfallDensity, type WaterfallFrame } from '../../types/waterfall'

// Keep the live spectrum's relief independent of history density. Reserve the
// remaining height for age, with enough headroom for the oldest spectrum's peaks.
const SPECTRUM_HEIGHT_RATIO = 0.32
const MIN_RIDGE_SPACING = 5

export function waterfallPlotLayout(height: number, density: WaterfallDensity, showGuides: boolean) {
  const bottom = height - (showGuides ? 22 : 10)
  const plotHeight = Math.max(1, bottom - 8)
  const amplitude = plotHeight * SPECTRUM_HEIGHT_RATIO
  const historyHeight = plotHeight - amplitude
  const ridgeCount = Math.max(2, Math.min(WATERFALL_RIDGES[density], Math.floor(historyHeight / MIN_RIDGE_SPACING) + 1))
  return {
    bottom,
    ridgeCount,
    spacing: historyHeight / (ridgeCount - 1),
    amplitude,
    historyHeight,
  }
}

export function waterfallRidgeHeight(db: number, amplitude: number): number {
  return Math.max(0, Math.min(1, (db + 90) / 80)) * amplitude
}

// One light three-point energy filter softens fine bin jitter. At full plot
// resolution the center retains 60% of its energy, limiting an isolated peak's
// attenuation to 2.22 dB. Coarser projections need less additional softening.
// Each spectrum is treated identically and independently: moving into history
// must never reshape it through averaging with other moments in time.
function filterPower(power: Float32Array, result: Float32Array, columns: number): void {
  const neighborWeight = 0.2 * Math.min(1, (columns - 1) / 512)
  const centerWeight = 1 - 2 * neighborWeight
  for (let row = 0; row < power.length; row += columns) {
    for (let x = 0; x < columns; ++x) {
      const energy = power[row + x] * centerWeight
        + power[row + Math.max(0, x - 1)] * neighborWeight
        + power[row + Math.min(columns - 1, x + 1)] * neighborWeight
      result[row + x] = 10 * Math.log10(Math.max(1e-20, energy))
    }
  }
}

export function softenWaterfallSpectra(frame: WaterfallFrame): Float32Array {
  if (frame.columns < 2 || frame.ages.length === 0) return new Float32Array(frame.levels)
  const power = Float32Array.from(frame.levels, db => 10 ** (db / 10))
  const result = new Float32Array(power.length)
  filterPower(power, result, frame.columns)
  return result
}

export class WaterfallSnapshotCache {
  private frame: WaterfallFrame | null = null
  private levels: Float32Array = new Float32Array(0)

  getLevels(frame: WaterfallFrame): Float32Array {
    if (frame !== this.frame) {
      this.levels = softenWaterfallSpectra(frame)
      this.frame = frame
    }
    return this.levels
  }
}

interface CachedRow {
  raw: Float32Array
  softened: Float32Array
}

function matchesRow(raw: Float32Array, frame: WaterfallFrame, offset: number): boolean {
  if (raw.length !== frame.columns) return false
  for (let x = 0; x < raw.length; ++x) {
    if (raw[x] !== frame.levels[offset + x]) return false
  }
  return true
}

export class WaterfallRowCache {
  private previous = new Map<number, CachedRow>()
  private power = new Float32Array(0)

  getRows(frame: WaterfallFrame): Float32Array[] {
    if (this.power.length !== frame.columns) this.power = new Float32Array(frame.columns)
    const next = new Map<number, CachedRow>()
    const rows: Float32Array[] = []
    for (let i = 0; i < frame.ages.length; ++i) {
      // The 60 Hz capture tick locates a candidate. A reset or a new projection
      // can reuse its timestamp, so verify the actual input to the filter.
      const tick = Math.round((frame.audioSeconds - frame.ages[i]) * 60)
      const offset = i * frame.columns
      let row = this.previous.get(tick)
      if (!row || !matchesRow(row.raw, frame, offset)) {
        // Own just this row. A view would keep an entire old frame alive.
        row = { raw: frame.levels.slice(offset, offset + frame.columns), softened: new Float32Array(frame.columns) }
        for (let x = 0; x < frame.columns; ++x) this.power[x] = 10 ** (row.raw[x] / 10)
        filterPower(this.power, row.softened, frame.columns)
      }
      next.set(tick, row)
      rows.push(row.softened)
    }
    this.previous = next
    return rows
  }
}
