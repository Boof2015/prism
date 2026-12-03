import { useEffect, useRef, type JSX } from 'react'
import type { PitchSettings } from '../../types/moduleInstance'
import type { ScopeInstanceDataSource } from '../audio/scopeInstanceDataSource'
import type { FrameScheduler } from '../visualizers/frameScheduler'
import { createPitchAnalysisClient } from '../audio/pitchAnalysisService'
import { pitchDialBand, pitchDialPosition, pitchDialScale } from './pitchDialScale'

interface Peak { hz: number; power: number }
function formatPitch(hz: number): string {
  if (!Number.isFinite(hz) || hz <= 0) return '—'
  const midi = Math.round(69 + 12 * Math.log2(hz / 440))
  const names = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B']
  return `${names[((midi % 12) + 12) % 12]}${Math.floor(midi / 12) - 1}  ${hz.toFixed(1)} Hz`
}

export default function PitchMeter({ settings, dataSource, frameScheduler }: { settings: PitchSettings; dataSource: ScopeInstanceDataSource; frameScheduler: FrameScheduler }): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const peaksRef = useRef<Array<Peak | undefined>>([])
  const displayedPeaksRef = useRef<Array<Peak | undefined>>([])
  const lastDrawRef = useRef(0)
  const settingsRef = useRef(settings)
  const lastDetectionRef = useRef(0)
  const lastAudioRef = useRef(0)
  const audioBufferRef = useRef<number[]>([])
  const pendingNotesRef = useRef<Array<{ hz: number; count: number } | undefined>>([])
  const missingCountsRef = useRef<number[]>([])
  const recentNotesRef = useRef<number[]>([])
  const motionRef = useRef({ semitonesPerMs: 0, acceptedAt: 0 })
  const onsetRef = useRef({ baseline: 0, armedUntil: 0, transientUntil: 0, ready: true })
  const lastStableAtRef = useRef(-Infinity)
  const lastBassAtRef = useRef(performance.now())
  const kickRef = useRef<{ peak: Peak; until: number } | undefined>(undefined)
  const fullModeRef = useRef(settings.fullMode)
  settingsRef.current = settings

  useEffect(() => {
    let disposed = false
    let unsubscribe: (() => void) | undefined
    const analysisClient = createPitchAnalysisClient((detected) => {
      if (disposed) return
      const now = performance.now()
      const heard = detected[0]
      if (heard && heard.hz < 125 && !peaksRef.current[0] && now - lastStableAtRef.current > 1200 && now < onsetRef.current.armedUntil) {
        kickRef.current = { peak: heard, until: now + 110 }
        onsetRef.current.armedUntil = 0
      }
      if (heard) recentNotesRef.current = [...recentNotesRef.current.slice(-3), heard.hz]
      peaksRef.current = detected.map((peak, index) => {
        if (!peak) {
          pendingNotesRef.current[index] = undefined
          missingCountsRef.current[index] = (missingCountsRef.current[index] ?? 0) + 1
          return missingCountsRef.current[index]! < 3 ? peaksRef.current[index] : undefined
        }
        missingCountsRef.current[index] = 0
        const current = peaksRef.current[index]
        const noteTolerance = 1.25
        if (index > 0) {
          if (!current) {
            const pending = pendingNotesRef.current[index]
            const count = pending && Math.abs(12 * Math.log2(peak.hz / pending.hz)) < noteTolerance ? pending.count + 1 : 1
            pendingNotesRef.current[index] = { hz: peak.hz, count }
            if (count < 2) return undefined
            pendingNotesRef.current[index] = undefined
            return peak
          }
          if (Math.abs(12 * Math.log2(peak.hz / current.hz)) < noteTolerance) {
            pendingNotesRef.current[index] = undefined
            return { hz: current.hz * 2 ** (Math.log2(peak.hz / current.hz) * 0.5), power: peak.power }
          }
          const pending = pendingNotesRef.current[index]
          const count = pending && Math.abs(12 * Math.log2(peak.hz / pending.hz)) < noteTolerance ? pending.count + 1 : 1
          pendingNotesRef.current[index] = { hz: peak.hz, count }
          if (count < 2 + Math.round((settingsRef.current.smoothing ?? 50) / 100)) return current
          pendingNotesRef.current[index] = undefined
          return peak
        }
        const transient = peak.hz < 125 && now < onsetRef.current.transientUntil
        if (!current) {
          if (transient) {
            pendingNotesRef.current[index] = undefined
            return undefined
          }
          const pending = pendingNotesRef.current[index]
          const count = pending && Math.abs(12 * Math.log2(peak.hz / pending.hz)) < noteTolerance ? pending.count + 1 : 1
          pendingNotesRef.current[index] = { hz: peak.hz, count }
          if (count < (peak.hz < 125 ? 3 : 2)) return undefined
          pendingNotesRef.current[index] = undefined
          kickRef.current = undefined
          lastStableAtRef.current = now
          if (peak.hz < 100 && !transient) lastBassAtRef.current = now
          return peak
        }
        if (Math.abs(12 * Math.log2(peak.hz / current.hz)) < noteTolerance) {
          pendingNotesRef.current[index] = undefined
          lastStableAtRef.current = now
          if (peak.hz < 100 && !transient) lastBassAtRef.current = now
          return { hz: current.hz * 2 ** (Math.log2(peak.hz / current.hz) * 0.4), power: peak.power }
        }
        if (transient) {
          pendingNotesRef.current[index] = undefined
          return now - lastStableAtRef.current < 450 ? current : undefined
        }
        const pending = pendingNotesRef.current[index]
        const count = pending && Math.abs(12 * Math.log2(peak.hz / pending.hz)) < noteTolerance ? pending.count + 1 : 1
        pendingNotesRef.current[index] = { hz: peak.hz, count }
        const smoothing = Math.max(0, Math.min(100, settingsRef.current.smoothing ?? 50))
        const notes = recentNotesRef.current
        const steps = notes.slice(-3).map((hz, i, values) => i ? 12 * Math.log2(hz / values[i - 1]!) : 0).slice(1)
        const sliding = steps.length === 2 && steps.every((step) => Math.abs(step) >= 0.35 && Math.abs(step) <= 3) && Math.sign(steps[0]!) === Math.sign(steps[1]!)
        // A kick's short low-frequency thump must persist before it can replace a note.
        const needed = sliding ? 2 : peak.hz < 125 ? 4 + Math.round(smoothing / 50) : 3 + Math.round(smoothing / 70)
        if (count >= needed) {
          const interval = now - motionRef.current.acceptedAt
          const step = 12 * Math.log2(peak.hz / current.hz)
          motionRef.current = {
            semitonesPerMs: sliding && interval > 0 && interval < 250 && Math.abs(step) <= 4 ? step / interval : 0,
            acceptedAt: now,
          }
          pendingNotesRef.current[index] = undefined
          lastStableAtRef.current = now
          if (peak.hz < 100 && !transient) lastBassAtRef.current = now
          return peak
        }
        return now - lastStableAtRef.current < 450 ? current : undefined
      })
    })
    const draw = (): void => {
      if (disposed) return
      const chunks = dataSource.getPendingPitchSamples()
      const now = performance.now()
      const elapsed = lastDrawRef.current > 0 ? Math.min(0.1, (now - lastDrawRef.current) / 1000) : 0
      lastDrawRef.current = now
      if (fullModeRef.current !== settingsRef.current.fullMode) {
        fullModeRef.current = settingsRef.current.fullMode
        peaksRef.current = []
        displayedPeaksRef.current = []
        pendingNotesRef.current = []
        missingCountsRef.current = []
        recentNotesRef.current = []
        kickRef.current = undefined
      }
      for (const chunk of chunks) {
        let leftEnergy = 0, rightEnergy = 0
        for (let i = 0; i < Math.min(chunk.left.length, chunk.right.length); i += 1) {
          leftEnergy += chunk.left[i]! * chunk.left[i]!
          rightEnergy += chunk.right[i]! * chunk.right[i]!
        }
        const channel = leftEnergy >= rightEnergy ? chunk.left : chunk.right
        const rms = Math.sqrt(Math.max(leftEnergy, rightEnergy) / Math.max(1, channel.length))
        const onset = onsetRef.current
        if (onset.ready && rms > 0.01 && (onset.baseline < 0.001 || rms > onset.baseline * 2.5)) {
          onset.armedUntil = now + 100
          onset.transientUntil = now + 220
          onset.ready = false
        }
        if (rms < onset.baseline * 1.4) onset.ready = true
        onset.baseline = onset.baseline ? onset.baseline * 0.95 + rms * 0.05 : rms
        for (const sample of channel) audioBufferRef.current.push(sample)
      }
      if (chunks.length) lastAudioRef.current = now
      if (now - lastAudioRef.current > 200) {
        audioBufferRef.current.length = 0
        peaksRef.current = []
        pendingNotesRef.current = []
        missingCountsRef.current = []
        recentNotesRef.current = []
        motionRef.current.semitonesPerMs = 0
        kickRef.current = undefined
        lastBassAtRef.current = now
      }
      if (audioBufferRef.current.length > 8192) audioBufferRef.current.splice(0, audioBufferRef.current.length - 8192)
      if (chunks.length && audioBufferRef.current.length >= 4096 && now - lastDetectionRef.current >= 33) {
        lastDetectionRef.current = now
        const analysis = Float32Array.from(audioBufferRef.current.slice(-8192))
        analysisClient.submit(analysis, dataSource.getSampleRate(), settingsRef.current, now - lastBassAtRef.current >= 3000)
      }
      const canvas = canvasRef.current
      if (!canvas) return
      const rect = canvas.getBoundingClientRect(); const dpr = window.devicePixelRatio || 1
      const pixelWidth = Math.max(1, Math.round(rect.width * dpr))
      const pixelHeight = Math.max(1, Math.round(rect.height * dpr))
      // Changing either canvas dimension clears and reallocates its backing store.
      // Only resize when layout or DPI actually changed; doing this every frame can
      // saturate the renderer/GPU for large or multiple pitch tiles.
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth
        canvas.height = pixelHeight
      }
      const ctx = canvas.getContext('2d'); if (!ctx) return
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      const w = rect.width, h = rect.height, cx = w / 2, cy = h * 0.72, rx = w * 0.43, ry = Math.min(h * 0.52, w * 0.43)
      const smoothing = Math.max(0, Math.min(100, settingsRef.current.smoothing ?? 50))
      const interpolation = 1 - Math.exp(-elapsed / (0.07 + smoothing * 0.0005))
      const fullMode = settingsRef.current.fullMode === true
      for (let index = 0; index < (fullMode ? 3 : 1); index += 1) {
        const accepted = peaksRef.current[index] ?? (index === 0 && kickRef.current && now < kickRef.current.until ? kickRef.current.peak : undefined)
        const predictionMs = Math.min(35, Math.max(0, now - motionRef.current.acceptedAt))
        const predictedStep = Math.max(-1, Math.min(1, motionRef.current.semitonesPerMs * predictionMs))
        const target = accepted && { ...accepted, hz: index === 0 ? accepted.hz * 2 ** (predictedStep / 12) : accepted.hz }
        const displayed = displayedPeaksRef.current[index]
        if (!target) {
          displayedPeaksRef.current[index] = undefined
        } else if (!displayed || interpolation <= 0 || (!fullMode && pitchDialBand(displayed.hz) !== pitchDialBand(target.hz))) {
          displayedPeaksRef.current[index] = target
        } else {
          displayedPeaksRef.current[index] = {
            hz: displayed.hz * 2 ** (Math.log2(target.hz / displayed.hz) * interpolation),
            power: displayed.power + (target.power - displayed.power) * interpolation,
          }
        }
      }
      ctx.clearRect(0, 0, w, h); ctx.fillStyle = '#050709'; ctx.fillRect(0, 0, w, h)
      ctx.strokeStyle = '#283039'; ctx.lineWidth = 10; ctx.beginPath(); ctx.ellipse(cx, cy, rx, ry, 0, Math.PI * 1.12, Math.PI * 1.88); ctx.stroke()
      const activeBand = pitchDialBand(displayedPeaksRef.current[0]?.hz ?? 20)
      const scale = pitchDialScale(activeBand)
      const angleFor = (hz: number): number => Math.PI * (1.12 + 0.76 * (fullMode
        ? Math.max(0, Math.min(1, Math.log(hz / 20) / Math.log(3000 / 20)))
        : pitchDialPosition(hz, activeBand)))
      ctx.font = '600 12px ui-monospace, monospace'; ctx.textAlign = 'center'; ctx.fillStyle = '#b9c2cc'
      for (const hz of fullMode ? [55, 110, 220, 440, 880, 1760, 3000] : scale.ticks) { const a = angleFor(hz); const x = cx + Math.cos(a) * rx * 0.88, y = cy + Math.sin(a) * ry * 0.88; ctx.fillText(formatPitch(hz).split(' ')[0]!, x, y) }
      const drawNeedle = (peak: Peak | undefined, color: string, width: number, radius: number): void => {
        if (!peak || peak.power <= 1e-7) return
        const a = angleFor(peak.hz); ctx.strokeStyle = color; ctx.lineWidth = width; ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(a) * rx * radius, cy + Math.sin(a) * ry * radius); ctx.stroke()
      }
      if (fullMode) {
        drawNeedle(displayedPeaksRef.current[0], 'rgba(91,183,255,.85)', 2.5, .84)
        drawNeedle(displayedPeaksRef.current[1], '#ffbf69', 2.5, .91)
        drawNeedle(displayedPeaksRef.current[2], '#ff477e', 3, .98)
        ctx.font = '600 12px ui-monospace, monospace'
        ctx.fillStyle = '#ff477e'; ctx.fillText(`High  ${formatPitch(displayedPeaksRef.current[2]?.hz ?? 0)}`, cx, Math.min(h - 55, cy + 16))
        ctx.fillStyle = '#ffbf69'; ctx.fillText(`Mid   ${formatPitch(displayedPeaksRef.current[1]?.hz ?? 0)}`, cx, Math.min(h - 35, cy + 35))
        ctx.fillStyle = 'rgba(91,183,255,.9)'; ctx.fillText(`Bass  ${formatPitch(displayedPeaksRef.current[0]?.hz ?? 0)}`, cx, Math.min(h - 15, cy + 54))
      } else {
        drawNeedle(displayedPeaksRef.current[0], '#ff477e', 3, .98)
        ctx.fillStyle = '#8793a1'; ctx.font = '600 11px ui-monospace, monospace'; ctx.fillText(scale.label, cx, Math.min(h - 38, cy + 5))
        ctx.fillStyle = '#ff477e'; ctx.font = '700 14px ui-monospace, monospace'; ctx.fillText(formatPitch(displayedPeaksRef.current[0]?.hz ?? 0), cx, Math.min(h - 18, cy + 25))
      }
    }
    unsubscribe = frameScheduler.subscribe(draw)
    return () => { disposed = true; analysisClient.dispose(); unsubscribe?.() }
  }, [dataSource, frameScheduler])
  return <canvas
    ref={canvasRef}
    className="scope-canvas"
    aria-label={settings.fullMode ? 'Three-needle pitch meter' : 'Low-range pitch meter'}
    style={{ display: 'block', width: '100%', height: '100%' }}
  />
}
