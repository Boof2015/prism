import { ReferenceImportStatus, useReferenceDrop, useSpectrumReference } from './SpectrumReference'
import { Waterfall, type WaterfallDataSource } from '../visualizers/Waterfall'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type JSX } from 'react'
import { isTransformableScopeKind, type ScopeKind } from '../../types/scope'
import {
  isLinkedAnalysisCompatibleScopeKind,
  type LinkedAnalysisMessage,
  type LinkedAnalysisProbe,
  type LinkedAnalysisProjection,
} from '../../types/analysis'
import type { ScopeSettings } from '../../types/settings'
import { nominalFrequencyBoundsForRange } from '../../types/frequencyScale'
import type { ScopeDisplayRotation } from '../../types/scopeTransform'
import type {
  PrismResolvedTheme,
  ResolvedAstraTheme,
  ResolvedLUFSMeterTheme,
  ResolvedOscilloscopeTheme,
  ResolvedSpectrogramTheme,
  ResolvedSpectrumTheme,
  ResolvedVectorscopeTheme,
  ResolvedVUMeterTheme,
  ResolvedWaterfallTheme,
  ResolvedWaveformTheme,
} from '../../types/theme'
import type { SpectrumPeakInfo } from '../../types/spectrum'
import { useSettingsStore } from '../stores/settingsStore'
import { useThemeStore } from '../stores/themeStore'
import { useWindowBackgroundAlpha } from '../stores/windowBackgroundStore'
import AstraScopeModule from './AstraScopeModule'
import { SpectrumAnalyzer, type SpectrumAnalyzerDataSource } from '../visualizers/SpectrumAnalyzer'
import { Oscilloscope, type OscilloscopeDataSource } from '../visualizers/Oscilloscope'
import { Vectorscope, type VectorscopeDataSource } from '../visualizers/Vectorscope'
import { Spectrogram, type SpectrogramDataSource } from '../visualizers/Spectrogram'
import { VUMeter, type VUMeterDataSource } from '../visualizers/VUMeter'
import { LUFSMeter, type LUFSMeterDataSource } from '../visualizers/LUFSMeter'
import { Waveform, type WaveformDataSource } from '../visualizers/Waveform'
import type { FrameScheduler } from '../visualizers/frameScheduler'
import {
  ScopeLinkedAnalysisOverlay,
  ScopeMeasurementOverlay,
  useScopeMeasurement,
} from './ScopeMeasurementOverlay'
import type { ActiveScopeMeasurement, ScopeMeasurementSource } from '../scopeMeasurement'
import {
  getScopeCanvasTransformStyle,
  isSameScopeCanvasLayout,
  measureScopeCanvasLayout,
  transformNormalizedScopePoint,
  type ScopeCanvasLayout,
} from '../scopeCanvasTransform'

type ScopeModuleTheme =
  | ResolvedSpectrumTheme
  | ResolvedOscilloscopeTheme
  | ResolvedVectorscopeTheme
  | ResolvedSpectrogramTheme
  | ResolvedVUMeterTheme
  | ResolvedLUFSMeterTheme
  | ResolvedWaterfallTheme
  | ResolvedWaveformTheme
  | ResolvedAstraTheme

interface ScopeModuleProps {
  scopeKind: ScopeKind
  theme?: ScopeModuleTheme
  settings?: ScopeSettings[ScopeKind]
  frameScheduler?: FrameScheduler
  onMeasurementActiveChange?: (active: boolean) => void
  linkedAnalysisEnabled?: boolean
  linkedAnalysisProbe?: LinkedAnalysisProbe | null
  onLinkedAnalysisMessage?: (message: LinkedAnalysisMessage) => void
  dataSource?:
    | WaterfallDataSource
    | SpectrumAnalyzerDataSource
    | OscilloscopeDataSource
    | VectorscopeDataSource
    | SpectrogramDataSource
    | VUMeterDataSource
    | LUFSMeterDataSource
    | WaveformDataSource
}

interface Visualizer {
  start(): void
  stop(): void
  dispose(): void
  resize(): void
  setOptions(options: Record<string, unknown>): void
  getMeasurementAt?: ScopeMeasurementSource['getMeasurementAt']
  setMeasurementActive?: ScopeMeasurementSource['setMeasurementActive']
  getLinkedAnalysisProjection?: (probe: LinkedAnalysisProbe) => LinkedAnalysisProjection | null
}

const SPECTRUM_PEAK_OVERLAY_MARGIN_PX = 10
const SPECTRUM_PEAK_OVERLAY_FALLBACK_WIDTH_PX = 248
const SPECTRUM_PEAK_OVERLAY_FALLBACK_HEIGHT_PX = 42

interface SizeMeasurement {
  width: number
  height: number
}

function getScopeTheme(theme: PrismResolvedTheme, kind: ScopeKind): ScopeModuleTheme {
  if (kind === 'pitch') return theme.vumeter
  return theme[kind] as ScopeModuleTheme
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function formatSpectrumPeakDbfs(value: number): string {
  if (!Number.isFinite(value)) {
    return '--'
  }

  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}dBFS`
}

function formatSpectrumPeakFrequency(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return '--'
  }

  if (value >= 1000) {
    return `${(value / 1000).toFixed(2)}kHz`
  }

  return `${value.toFixed(2)}Hz`
}

function resolveFollowingPeakOverlayStyle(
  peakInfo: SpectrumPeakInfo,
  resizeState: ScopeCanvasLayout | null,
  overlaySize: SizeMeasurement | null,
  rotation: ScopeDisplayRotation,
  mirrorHorizontal: boolean,
): CSSProperties {
  if (!resizeState) {
    return {
      left: `${SPECTRUM_PEAK_OVERLAY_MARGIN_PX}px`,
      top: `${SPECTRUM_PEAK_OVERLAY_MARGIN_PX}px`,
    }
  }

  const width = resizeState.viewportCssWidth
  const height = resizeState.viewportCssHeight
  const overlayWidth = overlaySize?.width ?? SPECTRUM_PEAK_OVERLAY_FALLBACK_WIDTH_PX
  const overlayHeight = overlaySize?.height ?? SPECTRUM_PEAK_OVERLAY_FALLBACK_HEIGHT_PX
  const transformedPeak = transformNormalizedScopePoint(
    { x: peakInfo.normalizedX, y: peakInfo.normalizedY },
    rotation,
    mirrorHorizontal,
  )
  const peakX = transformedPeak.x * width
  const peakY = transformedPeak.y * height
  const maxLeft = Math.max(
    SPECTRUM_PEAK_OVERLAY_MARGIN_PX,
    width - overlayWidth - SPECTRUM_PEAK_OVERLAY_MARGIN_PX,
  )
  const maxTop = Math.max(
    SPECTRUM_PEAK_OVERLAY_MARGIN_PX,
    height - overlayHeight - SPECTRUM_PEAK_OVERLAY_MARGIN_PX,
  )

  const canPlaceAbove = peakY - overlayHeight >= SPECTRUM_PEAK_OVERLAY_MARGIN_PX
  const canPlaceBelow = peakY + overlayHeight <= height - SPECTRUM_PEAK_OVERLAY_MARGIN_PX

  const left = peakX
  const top = canPlaceAbove || !canPlaceBelow
    ? peakY - overlayHeight
    : peakY

  return {
    left: `${clampNumber(left, SPECTRUM_PEAK_OVERLAY_MARGIN_PX, maxLeft)}px`,
    top: `${clampNumber(top, SPECTRUM_PEAK_OVERLAY_MARGIN_PX, maxTop)}px`,
  }
}

export function scopeSettingsToOptions(
  kind: ScopeKind,
  settings: ScopeSettings[ScopeKind],
  theme: ScopeModuleTheme,
): Record<string, unknown> {
  switch (kind) {
    case 'waterfall': {
      const s = settings as ScopeSettings['waterfall']
      const t = theme as ResolvedWaterfallTheme
      return { ...s, lineColor: t.line, heatColors: t.heatColors, backgroundColor: t.background, gridColor: t.guides, labelColor: t.labels }
    }
    case 'spectrum': {
      const s = settings as ScopeSettings['spectrum']
      const t = theme as ResolvedSpectrumTheme
      const range = nominalFrequencyBoundsForRange(s.frequencyRangeMode)
      return {
        reference: s.reference ?? null,
        lineColor: t.line,
        secondaryLineColor: t.sideLine,
        referenceLineColor: t.referenceLine,
        gradientColors: t.fillGradient,
        heatColors: t.heatColors,
        heatBaseColor: t.heatBase,
        backgroundColor: t.background,
        gridColor: t.guides,
        labelColor: t.labels,
        scaleType: s.scaleMode,
        minFrequency: range.minFrequency,
        maxFrequency: range.maxFrequency,
        fftSize: s.fftSize,
        tiltDbPerOctave: s.tiltDbPerOctave,
        heatmapFill: s.heatmap,
        heatmapTiltDbPerOctave: s.heatmapTiltDbPerOctave,
        heatmapSmoothing: s.heatmapSmoothing,
        showGrid: s.showGrid,
        fillGradient: s.fillGradient,
        smoothing: s.smoothing,
        showSideLine: s.showSideLine,
      }
    }
    case 'oscilloscope': {
      const s = settings as ScopeSettings['oscilloscope']
      const t = theme as ResolvedOscilloscopeTheme
      return {
        lineColor: t.line,
        backgroundColor: t.background,
        gridMajorColor: t.guides,
        gridMinorColor: t.guidesSecondary,
        underfillColor: t.fill,
        pitchLock: s.pitchLock,
        underfillEnabled: s.underfillEnabled,
        showGrid: s.showGrid,
        lineWidth: s.lineWidth,
      }
    }
    case 'vectorscope': {
      const s = settings as ScopeSettings['vectorscope']
      const t = theme as ResolvedVectorscopeTheme
      return {
        lineColor: t.trace,
        backgroundColor: t.background,
        gridMajorColor: t.guides,
        gridMinorColor: t.guidesSecondary,
        labelColor: t.labels,
        phaseRiskColor: t.phaseRisk,
        bandColors: {
          low: t.bandLow,
          mid: t.bandMid,
          high: t.bandHigh,
        },
        mode: s.mode,
        zoomDb: s.zoomDb,
        multiband: s.multiband,
        showGrid: s.showGrid,
        persistence: s.persistence,
        lineWidth: s.lineWidth,
      }
    }
    case 'spectrogram': {
      const s = settings as ScopeSettings['spectrogram']
      const t = theme as ResolvedSpectrogramTheme
      const range = nominalFrequencyBoundsForRange(s.frequencyRangeMode)
      return {
        lineColor: t.mono,
        heatColors: t.heatColors,
        backgroundColor: t.background,
        gridColor: t.guides,
        labelColor: t.labels,
        minFrequency: range.minFrequency,
        maxFrequency: range.maxFrequency,
        fftSize: s.fftSize,
        tiltDbPerOctave: s.tiltDbPerOctave,
        scrollSpeed: s.scrollSpeed,
        contrast: s.contrast,
        clarityMode: s.clarityMode,
        scaleMode: s.scaleMode,
        showGrid: s.showGrid,
        orientation: 'horizontal',
        colorScheme: s.colorScheme,
        timelineUnit: s.timelineUnit,
      }
    }
    case 'vumeter': {
      const s = settings as ScopeSettings['vumeter']
      const t = theme as ResolvedVUMeterTheme
      return {
        backgroundColor: t.background,
        lineColor: t.level,
        trackColor: t.track,
        peakColor: t.peak,
        clipColor: t.clip,
        scaleColor: t.scale,
        labelColor: t.labels,
        needleLeftColor: t.needleLeft,
        needleRightColor: t.needleRight,
        needleCombinedColor: t.needleCombined,
        mode: s.mode,
        orientation: s.orientation,
        needleChannels: s.needleChannels,
        referenceDb: s.referenceDb,
        gainDb: s.gainDb,
        noiseThresholdDb: s.noiseThresholdDb,
        lowCutHz: s.lowCutHz,
        highCutHz: s.highCutHz,
        attackMs: s.attackMs,
        releaseMs: s.releaseMs,
        showCorrelation: s.showCorrelation !== false,
      }
    }
    case 'lufsmeter': {
      const s = settings as ScopeSettings['lufsmeter']
      const t = theme as ResolvedLUFSMeterTheme
      return {
        backgroundColor: t.background,
        lineColor: t.level,
        trackColor: t.track,
        targetColor: t.target,
        scaleColor: t.scale,
        labelColor: t.labels,
        mode: s.mode,
        readout: s.readout,
      }
    }
    case 'waveform': {
      const s = settings as ScopeSettings['waveform']
      const t = theme as ResolvedWaveformTheme
      return {
        backgroundColor: t.background,
        lineColor: t.line,
        gridMajorColor: t.guides,
        gridMinorColor: t.guidesSecondary,
        labelColor: t.line,
        bandColors: {
          low: t.bandLow,
          mid: t.bandMid,
          high: t.bandHigh,
        },
        mode: s.mode,
        scrollSpeed: s.scrollSpeed,
        multiband: s.multiband,
        timelineUnit: s.timelineUnit,
      }
    }
    case 'nowPlaying':
      return {}
    default:
      return {}
  }
}

// In blurred/clear window modes the see-through tint lives in CSS (a stable
// compositor layer on .scope-strip); the canvas paints no background at all so
// per-frame redraws never race the OS backdrop. Traces stay fully opaque.
export function applyWindowBackgroundAlphaToOptions(
  options: Record<string, unknown>,
  windowBgAlpha: number,
): Record<string, unknown> {
  if (
    windowBgAlpha >= 1
    || typeof options.backgroundColor !== 'string'
    || options.backgroundColor === 'transparent'
  ) {
    return options
  }

  return {
    ...options,
    backgroundColor: 'transparent',
  }
}

function createVisualizer(
  scopeKind: ScopeKind,
  canvas: HTMLCanvasElement,
  mySettings: ScopeSettings[ScopeKind],
  theme: ScopeModuleTheme,
  frameScheduler?: FrameScheduler,
  dataSource?: ScopeModuleProps['dataSource'],
  onSpectrumPeakInfo?: (peakInfo: SpectrumPeakInfo | null) => void,
  captureSpectrumPeakInfo = false,
  windowBgAlpha = 1,
): Visualizer | null {
  const opts = {
    ...applyWindowBackgroundAlphaToOptions(
      scopeSettingsToOptions(scopeKind, mySettings, theme),
      windowBgAlpha,
    ),
    frameScheduler,
  }
  switch (scopeKind) {
    case 'waterfall':
      return new Waterfall(canvas, { ...opts, ...(dataSource ? { dataSource: dataSource as WaterfallDataSource } : {}) })
    case 'spectrum':
      return new SpectrumAnalyzer(canvas, {
        ...opts,
        capturePeakInfo: captureSpectrumPeakInfo,
        onPeakInfo: onSpectrumPeakInfo,
        ...(dataSource ? { dataSource: dataSource as SpectrumAnalyzerDataSource } : {}),
      })
    case 'oscilloscope':
      return new Oscilloscope(canvas, {
        ...opts,
        ...(dataSource ? { dataSource: dataSource as OscilloscopeDataSource } : {}),
      })
    case 'vectorscope':
      return new Vectorscope(canvas, {
        ...opts,
        ...(dataSource ? { dataSource: dataSource as VectorscopeDataSource } : {}),
      })
    case 'spectrogram':
      return new Spectrogram(canvas, {
        ...opts,
        ...(dataSource ? { dataSource: dataSource as SpectrogramDataSource } : {}),
      })
    case 'vumeter':
      return new VUMeter(canvas, {
        ...opts,
        ...(dataSource || (mySettings as ScopeSettings['vumeter']).lowCutHz > 20 || (mySettings as ScopeSettings['vumeter']).highCutHz < 20000 || (mySettings as ScopeSettings['vumeter']).attackMs !== 5 || (mySettings as ScopeSettings['vumeter']).releaseMs !== 180 ? { nativeAnalyzer: null } : {}),
        ...(dataSource ? { dataSource: dataSource as VUMeterDataSource } : {}),
      })
    case 'lufsmeter':
      return new LUFSMeter(canvas, {
        ...opts,
        ...(dataSource ? { dataSource: dataSource as LUFSMeterDataSource } : {}),
      })
    case 'waveform':
      return new Waveform(canvas, {
        ...opts,
        ...(dataSource ? { dataSource: dataSource as WaveformDataSource } : {}),
      })
    case 'nowPlaying':
      return null
    default:
      return null
  }
}

export default function ScopeModule({
  scopeKind,
  theme,
  settings,
  frameScheduler,
  onMeasurementActiveChange,
  linkedAnalysisEnabled = false,
  linkedAnalysisProbe = null,
  onLinkedAnalysisMessage,
  dataSource,
}: ScopeModuleProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null)
  const referenceController = useSpectrumReference()
  const referenceDrop = useReferenceDrop(scopeKind === 'spectrum')
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const visualizerRef = useRef<Visualizer | null>(null)
  const initializedRef = useRef(false)
  const pendingResizeRef = useRef<ScopeCanvasLayout | null>(null)
  const appliedResizeRef = useRef<ScopeCanvasLayout | null>(null)
  const resizeFrameRef = useRef<number | null>(null)
  const snapshotCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const peakOverlayRef = useRef<HTMLDivElement | null>(null)
  const [spectrumPeakInfo, setSpectrumPeakInfo] = useState<SpectrumPeakInfo | null>(null)
  const [peakOverlaySize, setPeakOverlaySize] = useState<SizeMeasurement | null>(null)
  const [linkedProjection, setLinkedProjection] = useState<LinkedAnalysisProjection | null>(null)
  const linkedAnalysisProbeRef = useRef(linkedAnalysisProbe)
  const refreshLinkedProjectionRef = useRef<() => void>(() => {})
  const onMeasurementActiveChangeRef = useRef(onMeasurementActiveChange)
  linkedAnalysisProbeRef.current = linkedAnalysisProbe
  onMeasurementActiveChangeRef.current = onMeasurementActiveChange

  const storeSettings = useSettingsStore((s) => s.scopeSettings[scopeKind])
  const activeTheme = useThemeStore((s) => s.activeTheme)
  const windowBgAlpha = useWindowBackgroundAlpha()
  const mySettings = settings ?? storeSettings
  const myTheme = theme ?? getScopeTheme(activeTheme, scopeKind)
  const rotation: ScopeDisplayRotation = isTransformableScopeKind(scopeKind)
    ? (mySettings as ScopeSettings[typeof scopeKind]).rotation
    : 0
  const mirrorHorizontal = isTransformableScopeKind(scopeKind)
    ? (mySettings as ScopeSettings[typeof scopeKind]).mirrorHorizontal
    : false
  const spectrumPeakMode = scopeKind === 'spectrum'
    ? (mySettings as ScopeSettings['spectrum']).peakInfoMode
    : 'off'
  const captureSpectrumPeakInfo = scopeKind === 'spectrum' && spectrumPeakMode !== 'off'
  const handleSpectrumPeakInfo = useCallback((nextPeakInfo: SpectrumPeakInfo | null): void => {
    setSpectrumPeakInfo(nextPeakInfo)
  }, [])
  const measurementEnabled = scopeKind === 'spectrum'
    || scopeKind === 'spectrogram'
    || scopeKind === 'oscilloscope'
    || scopeKind === 'waveform'
  const handleMeasurementChange = useCallback((change: {
    interactionId: string
    measurement: ActiveScopeMeasurement | null
  }): void => {
    if (!linkedAnalysisEnabled || !isLinkedAnalysisCompatibleScopeKind(scopeKind)) return
    if (change.measurement) {
      onLinkedAnalysisMessage?.({
        active: true,
        interactionId: change.interactionId,
        sourceKind: scopeKind,
        dimensions: change.measurement.measurement.dimensions,
      })
      return
    }
    onLinkedAnalysisMessage?.({
      active: false,
      interactionId: change.interactionId,
      sourceKind: scopeKind,
    })
  }, [linkedAnalysisEnabled, onLinkedAnalysisMessage, scopeKind])
  const measurementController = useScopeMeasurement({
    containerRef,
    enabled: measurementEnabled,
    rotation,
    mirrorHorizontal,
    getSource: () => {
      const visualizer = visualizerRef.current
      return visualizer?.getMeasurementAt
        ? visualizer as ScopeMeasurementSource
        : null
    },
    onMeasurementChange: handleMeasurementChange,
  })
  const refreshLinkedProjection = useCallback((): void => {
    const probe = linkedAnalysisProbeRef.current
    const visualizer = visualizerRef.current
    const nextProjection = linkedAnalysisEnabled
      && probe
      && probe.sourceKind !== scopeKind
      && visualizer?.getLinkedAnalysisProjection
      ? visualizer.getLinkedAnalysisProjection(probe)
      : null
    setLinkedProjection(nextProjection)
  }, [linkedAnalysisEnabled, scopeKind])
  refreshLinkedProjectionRef.current = refreshLinkedProjection
  const analysisActive = measurementController.active || linkedProjection !== null

  useEffect(() => {
    onMeasurementActiveChangeRef.current?.(analysisActive)
    return () => {
      if (analysisActive) onMeasurementActiveChangeRef.current?.(false)
    }
  }, [analysisActive])

  useEffect(() => {
    if (!captureSpectrumPeakInfo) {
      setSpectrumPeakInfo(null)
    }
  }, [captureSpectrumPeakInfo])

  useLayoutEffect(() => {
    const peakOverlay = peakOverlayRef.current
    if (
      scopeKind !== 'spectrum'
      || spectrumPeakMode !== 'following'
      || !spectrumPeakInfo
      || !peakOverlay
    ) {
      setPeakOverlaySize(null)
      return
    }

    const updatePeakOverlaySize = (): void => {
      const nextWidth = peakOverlay.offsetWidth
      const nextHeight = peakOverlay.offsetHeight
      setPeakOverlaySize((previousSize) => {
        if (previousSize?.width === nextWidth && previousSize?.height === nextHeight) {
          return previousSize
        }
        return { width: nextWidth, height: nextHeight }
      })
    }

    updatePeakOverlaySize()

    if (typeof ResizeObserver === 'undefined') {
      return
    }

    const resizeObserver = new ResizeObserver(() => {
      updatePeakOverlaySize()
    })
    resizeObserver.observe(peakOverlay)
    return () => {
      resizeObserver.disconnect()
    }
  }, [scopeKind, spectrumPeakMode, spectrumPeakInfo])

  if (scopeKind === 'nowPlaying') {
    return (
      <AstraScopeModule
        theme={myTheme as ResolvedAstraTheme}
        settings={mySettings as ScopeSettings['nowPlaying']}
      />
    )
  }

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return

    initializedRef.current = false
    const viz = createVisualizer(
      scopeKind,
      canvas,
      mySettings,
      myTheme,
      frameScheduler,
      dataSource,
      handleSpectrumPeakInfo,
      captureSpectrumPeakInfo,
      windowBgAlpha,
    )
    if (!viz) return

    visualizerRef.current = viz
    viz.start()
    refreshLinkedProjectionRef.current()

    requestAnimationFrame(() => {
      initializedRef.current = true
    })

    return () => {
      viz.dispose()
      visualizerRef.current = null
      initializedRef.current = false
      setSpectrumPeakInfo(null)
    }
    // Settings and theme changes are applied live by the setOptions effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataSource, frameScheduler, handleSpectrumPeakInfo, scopeKind])

  useEffect(() => {
    if (!visualizerRef.current) return
    const opts = {
      ...applyWindowBackgroundAlphaToOptions(
        scopeSettingsToOptions(scopeKind, mySettings, myTheme),
        windowBgAlpha,
      ),
      frameScheduler,
      ...(scopeKind === 'spectrum'
        ? {
            capturePeakInfo: captureSpectrumPeakInfo,
            onPeakInfo: handleSpectrumPeakInfo,
          }
        : {}),
      ...(dataSource ? { dataSource } : {}),
    }
    visualizerRef.current.setOptions(opts)
  }, [captureSpectrumPeakInfo, dataSource, frameScheduler, handleSpectrumPeakInfo, mySettings, myTheme, scopeKind, windowBgAlpha])

  useEffect(() => {
    refreshLinkedProjection()
  }, [linkedAnalysisProbe, mySettings, refreshLinkedProjection])

  useLayoutEffect(() => {
    const container = containerRef.current
    const canvas = canvasRef.current
    if (!container || !canvas) return

    const getSnapshotCanvas = (): HTMLCanvasElement => {
      if (!snapshotCanvasRef.current) {
        snapshotCanvasRef.current = document.createElement('canvas')
      }
      return snapshotCanvasRef.current
    }

    const applyResize = (): void => {
      resizeFrameRef.current = null
      const nextResize = pendingResizeRef.current
      if (!nextResize || isSameScopeCanvasLayout(appliedResizeRef.current, nextResize)) {
        return
      }

      canvas.style.width = `${nextResize.cssWidth}px`
      canvas.style.height = `${nextResize.cssHeight}px`
      const previousWidth = canvas.width
      const previousHeight = canvas.height

      if (previousWidth > 0 && previousHeight > 0) {
        const snapshotCanvas = getSnapshotCanvas()
        snapshotCanvas.width = previousWidth
        snapshotCanvas.height = previousHeight
        const snapshotContext = snapshotCanvas.getContext('2d')
        snapshotContext?.clearRect(0, 0, previousWidth, previousHeight)
        snapshotContext?.drawImage(canvas, 0, 0)
      }
      canvas.width = nextResize.pixelWidth
      canvas.height = nextResize.pixelHeight

      if (previousWidth > 0 && previousHeight > 0) {
        const context = canvas.getContext('2d')
        const snapshotCanvas = getSnapshotCanvas()
        context?.drawImage(
          snapshotCanvas,
          0,
          0,
          previousWidth,
          previousHeight,
          0,
          0,
          nextResize.pixelWidth,
          nextResize.pixelHeight,
        )
      }

      appliedResizeRef.current = nextResize
      visualizerRef.current?.resize()
      refreshLinkedProjectionRef.current()
    }

    const scheduleResize = (): void => {
      pendingResizeRef.current = measureScopeCanvasLayout(container, rotation)
      if (resizeFrameRef.current !== null) {
        return
      }

      resizeFrameRef.current = window.requestAnimationFrame(() => {
        applyResize()
      })
    }

    pendingResizeRef.current = measureScopeCanvasLayout(container, rotation)
    applyResize()

    const observer = new ResizeObserver(() => {
      scheduleResize()
    })
    observer.observe(container)

    return () => {
      observer.disconnect()
      if (resizeFrameRef.current !== null) {
        window.cancelAnimationFrame(resizeFrameRef.current)
        resizeFrameRef.current = null
      }
      pendingResizeRef.current = null
      appliedResizeRef.current = null
      snapshotCanvasRef.current = null
    }
  }, [rotation])

  useEffect(() => {
    if (scopeKind !== 'spectrum') return
    const analyzer = visualizerRef.current as SpectrumAnalyzer | null
    analyzer?.setOptions({ referencePreview: referenceController?.state.preview ?? null,
      referenceImporting: referenceController?.busy ?? false,
      onReferenceLevel: referenceController?.reportLevel ?? (() => {}) })
  }, [scopeKind, referenceController?.state.preview, referenceController?.busy, referenceController?.reportLevel])

  const spectrumPeakOverlayStyle = scopeKind === 'spectrum'
    && spectrumPeakMode === 'following'
    && spectrumPeakInfo
    ? resolveFollowingPeakOverlayStyle(
        spectrumPeakInfo,
        appliedResizeRef.current,
        peakOverlaySize,
        rotation,
        mirrorHorizontal,
      )
    : undefined

  return (
    <div
      className={[
        'scope-module',
        referenceDrop.dragging ? 'is-reference-drop' : '',
        measurementEnabled ? 'scope-measurement-surface' : '',
        analysisActive ? 'is-measuring' : '',
      ].filter(Boolean).join(' ')}
      ref={containerRef}
      {...measurementController.pointerBindings}
      {...referenceDrop.bindings}
      style={{
        minWidth: 0,
        height: '100%',
        position: 'relative',
        overflow: 'hidden',
      }}
    >
      <canvas
        ref={canvasRef}
        style={{
          ...getScopeCanvasTransformStyle(rotation, mirrorHorizontal),
        }}
      />
      {scopeKind === 'spectrum' && <ReferenceImportStatus />}
      {referenceDrop.dragging && <div className="reference-drop-label">Drop audio to use as reference</div>}
      <ScopeMeasurementOverlay
        containerRef={containerRef}
        measurement={measurementController.measurement}
      />
      {!measurementController.active && (
        <ScopeLinkedAnalysisOverlay
          containerRef={containerRef}
          projection={linkedProjection}
          rotation={rotation}
          mirrorHorizontal={mirrorHorizontal}
        />
      )}
      {!analysisActive && scopeKind === 'spectrum' && spectrumPeakMode !== 'off' && spectrumPeakInfo && (
        <div
          ref={spectrumPeakMode === 'following' ? peakOverlayRef : null}
          className={[
            'scope-module__peak-info',
            spectrumPeakMode === 'following' ? 'is-following' : 'is-corner',
          ].join(' ')}
          style={spectrumPeakOverlayStyle}
        >
          <span className="scope-module__peak-info-value">{spectrumPeakInfo.deltaDb !== undefined ? `${spectrumPeakInfo.deltaDb >= 0 ? '+' : ''}${spectrumPeakInfo.deltaDb.toFixed(1)} dB relative` : formatSpectrumPeakDbfs(spectrumPeakInfo.dbfs)}</span>
          <span className="scope-module__peak-info-separator">/</span>
          <span className="scope-module__peak-info-value">{formatSpectrumPeakFrequency(spectrumPeakInfo.frequencyHz)}</span>
          <span className="scope-module__peak-info-separator">/</span>
          <span className="scope-module__peak-info-value">{spectrumPeakInfo.key}</span>
        </div>
      )}
    </div>
  )
}
