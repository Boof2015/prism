import type { PitchSettings } from '../../types/moduleInstance'

export interface DetectedPitch { hz: number; power: number }
type Listener = (peaks: Array<DetectedPitch | undefined>) => void
interface PendingRequest { owner: symbol; ownerId: number; samples: Float32Array; sampleRate: number; settings: PitchSettings; allowUpper: boolean }

// Share an approximately thirty-per-second budget across Pitch tiles. The worker stays single-flight
// and each tile replaces its stale pending buffer with the newest audio.
const MIN_ANALYSIS_INTERVAL_MS = 33
const worker = new Worker(new URL('../workers/pitchDetection.worker.ts', import.meta.url), { type: 'module' })
const listeners = new Map<symbol, Listener>()
const pending = new Map<symbol, PendingRequest>()
let active: { id: number; owner: symbol } | undefined
let nextId = 1
let nextOwnerId = 1
let nextAllowedAt = 0
let timer: number | undefined

function dispatchNext(): void {
  if (active || pending.size === 0) return
  const delay = Math.max(0, nextAllowedAt - performance.now())
  if (delay > 0) {
    if (timer === undefined) timer = window.setTimeout(() => { timer = undefined; dispatchNext() }, delay)
    return
  }
  const request = pending.values().next().value as PendingRequest | undefined
  if (!request) return
  pending.delete(request.owner)
  const id = nextId++
  active = { id, owner: request.owner }
  nextAllowedAt = performance.now() + MIN_ANALYSIS_INTERVAL_MS
  worker.postMessage({ id, ownerId: request.ownerId, samples: request.samples, sampleRate: request.sampleRate, settings: request.settings, allowUpper: request.allowUpper }, [request.samples.buffer])
}

worker.onmessage = (event: MessageEvent<{ id: number; peaks: Array<DetectedPitch | undefined> }>): void => {
  if (!active || active.id !== event.data.id) return
  const owner = active.owner
  active = undefined
  listeners.get(owner)?.(event.data.peaks)
  dispatchNext()
}

export function createPitchAnalysisClient(listener: Listener): {
  submit: (samples: Float32Array, sampleRate: number, settings: PitchSettings, allowUpper: boolean) => void
  dispose: () => void
} {
  const owner = Symbol('pitch-analysis')
  const ownerId = nextOwnerId++
  listeners.set(owner, listener)
  return {
    submit: (samples, sampleRate, settings, allowUpper) => {
      // Replace stale queued work from this tile. One shared worker and the global
      // interval cap keep duplicate Pitch modules from degrading other scopes.
      pending.set(owner, { owner, ownerId, samples, sampleRate, settings: { ...settings }, allowUpper })
      dispatchNext()
    },
    dispose: () => {
      listeners.delete(owner)
      pending.delete(owner)
      worker.postMessage({ resetOwnerId: ownerId })
    },
  }
}
