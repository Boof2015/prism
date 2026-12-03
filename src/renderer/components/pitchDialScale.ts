export type PitchDialBand = 'bass' | 'middle' | 'upper'

const bands = {
  bass: { min: 20, max: 100, label: 'BASS · 20–100 Hz', ticks: [20, 30, 40, 55, 70, 85, 100] },
  middle: { min: 100, max: 300, label: 'MIDDLE · 100–300 Hz', ticks: [100, 125, 150, 200, 250, 300] },
  upper: { min: 300, max: 500, label: 'UPPER · 300–500 Hz', ticks: [300, 350, 400, 450, 500] },
} as const

export function pitchDialBand(hz: number): PitchDialBand {
  return hz >= 300 ? 'upper' : hz >= 100 ? 'middle' : 'bass'
}

export function pitchDialScale(band: PitchDialBand): { min: number; max: number; label: string; ticks: readonly number[] } {
  return bands[band]
}

export function pitchDialPosition(hz: number, band: PitchDialBand): number {
  const { min, max } = bands[band]
  return Math.max(0, Math.min(1, Math.log(Math.max(min, Math.min(max, hz)) / min) / Math.log(max / min)))
}
