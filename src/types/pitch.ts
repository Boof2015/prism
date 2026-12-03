export interface PitchSettings {
  mode: 'auto' | 'semi-auto'
  primaryTargetHz: number
  secondaryTargetHz: number
  smoothing: number
  fullMode: boolean
}

export const DEFAULT_PITCH_SETTINGS: PitchSettings = {
  mode: 'auto',
  primaryTargetHz: 1000,
  secondaryTargetHz: 80,
  smoothing: 50,
  fullMode: false,
}
