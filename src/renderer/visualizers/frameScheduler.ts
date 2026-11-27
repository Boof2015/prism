export type FrameSchedulerCallback = () => void

import type { VisualizerFrameTarget } from '../../types/performance'

const FPS_WINDOW_MS = 1000
const TARGET_EPSILON_MS = 0.5

interface FrameSchedulerOptions {
  frameTarget?: VisualizerFrameTarget
}

export class FrameScheduler {
  private callbacks = new Set<FrameSchedulerCallback>()
  private fpsListeners = new Set<(fps: number | null) => void>()
  private lastDispatchTimestamp: number | null = null
  private sampleStart: number | null = null
  private sampleIntervals = 0
  private frameId: number | null = null
  private actualFps: number | null = null
  private frameTarget: VisualizerFrameTarget

  constructor(options: FrameSchedulerOptions = {}) {
    this.frameTarget = options.frameTarget ?? 'display-sync'
  }

  subscribe(callback: FrameSchedulerCallback): () => void {
    this.callbacks.add(callback)
    this.start()

    return () => {
      this.callbacks.delete(callback)
      if (this.callbacks.size === 0) {
        this.stop()
      }
    }
  }

  setFrameTarget(target: VisualizerFrameTarget): void {
    if (this.frameTarget === target) return
    this.frameTarget = target
    this.lastDispatchTimestamp = null
    this.resetFpsSample()
  }

  getFrameTarget(): VisualizerFrameTarget {
    return this.frameTarget
  }

  getActualFps(): number | null {
    return this.actualFps
  }

  subscribeToActualFps(listener: (fps: number | null) => void): () => void {
    this.fpsListeners.add(listener)
    listener(this.actualFps)

    return () => {
      this.fpsListeners.delete(listener)
      if (this.fpsListeners.size === 0) this.resetFpsSample()
    }
  }

  private start(): void {
    if (this.frameId !== null || this.callbacks.size === 0) {
      return
    }

    this.frameId = window.requestAnimationFrame(this.tick)
  }

  private stop(): void {
    if (this.frameId !== null) {
      window.cancelAnimationFrame(this.frameId)
      this.frameId = null
    }

    this.lastDispatchTimestamp = null
    this.resetFpsSample()
  }

  private tick = (timestamp: number): void => {
    this.frameId = null
    if (this.callbacks.size === 0) {
      return
    }

    const now = Number.isFinite(timestamp)
      ? timestamp
      : typeof performance !== 'undefined'
        ? performance.now()
        : Date.now()

    if (this.shouldDispatchFrame(now)) {
      this.lastDispatchTimestamp = now
      if (this.fpsListeners.size > 0) this.sampleFps(now)
      for (const callback of [...this.callbacks]) {
        callback()
      }
    }

    this.start()
  }

  private shouldDispatchFrame(timestamp: number): boolean {
    if (this.frameTarget === 'display-sync') {
      return true
    }

    if (this.lastDispatchTimestamp === null) {
      return true
    }

    return timestamp - this.lastDispatchTimestamp >= (1000 / this.frameTarget) - TARGET_EPSILON_MS
  }

  private sampleFps(timestamp: number): void {
    if (this.sampleStart === null) {
      this.sampleStart = timestamp
      return
    }

    this.sampleIntervals += 1
    const elapsed = timestamp - this.sampleStart
    if (elapsed < FPS_WINDOW_MS) return

    const fps = Math.round(this.sampleIntervals * 1000 / elapsed)
    this.sampleStart = timestamp
    this.sampleIntervals = 0
    this.updateActualFps(fps)
  }

  private resetFpsSample(): void {
    this.sampleStart = null
    this.sampleIntervals = 0
    this.updateActualFps(null)
  }

  private updateActualFps(fps: number | null): void {
    if (this.actualFps === fps) return

    this.actualFps = fps
    for (const listener of this.fpsListeners) {
      listener(fps)
    }
  }
}
