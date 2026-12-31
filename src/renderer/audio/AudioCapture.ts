/**
 * AudioCapture — backend manager for Prism's live capture pipeline.
 * System output capture flows through native platform backends while
 * input-device capture uses native multichannel capture where available and
 * falls back to browser media devices elsewhere.
 */

import { audioRouter } from './AudioRouter'
import { nativeVisualizerTransport } from './NativeVisualizerTransport'
import { RollingAudioBuffer } from './RollingAudioBuffer'
import { ChannelActivity, type ChannelActivitySnapshot } from './ChannelActivity'
import { applyInputGainToStereoSamples, inputGainDbToLinear } from './inputGain'
import type {
  RollingAudioSnapshot,
  RollingCaptureDurationSeconds,
  RollingCaptureStatus,
} from '../../types/audioClip'
import type {
  CaptureBackendKind,
  CaptureBackendSupport,
  CaptureBackendSupportEntry,
  CaptureChannelRouting,
  CaptureEqualizerStatus,
  CaptureMode,
  CaptureSourceDescriptor,
} from '../../types/capture'
import {
  createDefaultCaptureChannelRouting,
  getCaptureRoutingStorageKey,
  normalizeCaptureChannelRouting,
  resolveNativeBackendKind,
} from '../../types/capture'
import type {
  NativeCaptureDrainResult,
  NativeCaptureSource,
  NativeCaptureStartResult,
  NativeDeviceInputCaptureAPI,
  NativeSystemCaptureAPI,
} from '../../types/nativeCapture'
import type {
  DawBridgeAudioBatch,
  DawBridgeSnapshot,
  DawTransportSnapshot,
} from '../../types/dawBridge'

export type { CaptureMode } from '../../types/capture'

interface CaptureChunk {
  left: Float32Array
  right: Float32Array
  channelCount: number
  capturedAt: number
  sequence: number
  sourceChannelPeaks?: Float32Array
  transport?: DawTransportSnapshot
}

interface CaptureBackendStatus {
  kind: CaptureBackendKind
  active: boolean
  available: boolean
  reason: string | null
  sampleRate: number
  channelCount: number
  sourceChannelCount: number
  channelRoutingAvailable: boolean
  channelRouting: CaptureChannelRouting
  activeSourceId: string | null
  activeSourceLabel: string | null
  waiting?: boolean
  equalizer?: CaptureEqualizerStatus | null
}

interface CaptureBackendStartRequest {
  deviceId?: string
  persistentSourceId?: string
  forceRestart?: boolean
  channelRouting?: CaptureChannelRouting
  undoEqualizer?: boolean
}

interface CaptureBackend {
  readonly kind: CaptureBackendKind
  start(request?: CaptureBackendStartRequest): Promise<void>
  stop(): Promise<void>
  listSources(): Promise<CaptureSourceDescriptor[]>
  subscribe(listener: (chunk: CaptureChunk) => void): () => void
  getStatus(): CaptureBackendStatus
  setChannelRouting(routing: CaptureChannelRouting): CaptureChannelRouting
  setUndoEqualizer?(enabled: boolean): void
  /** Reports status changes that happen while capturing. */
  subscribeStatus?(listener: () => void): () => void
}

const NATIVE_BACKLOG_CATCH_UP_CHUNK_THRESHOLD = 4
const NATIVE_BACKLOG_LIVE_WINDOW_MS = 50

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true
}

function resolveNativeCapturePollDelay(chunkCount: number, queueDepth = 0): number {
  if (isDocumentHidden()) {
    return 16
  }
  return chunkCount > 0 || queueDepth > 0 ? 0 : 2
}

function trimNativeChunksToLiveWindow(chunks: NativeCaptureDrainResult['chunks']): NativeCaptureDrainResult['chunks'] {
  if (chunks.length <= 1) {
    return chunks
  }

  const latestChunk = chunks[chunks.length - 1]
  const latestCapturedAt = latestChunk?.capturedAtMilliseconds ?? NaN
  if (!Number.isFinite(latestCapturedAt)) {
    return latestChunk ? [latestChunk] : []
  }

  const firstLiveChunkIndex = chunks.findIndex((chunk) => (
    Number.isFinite(chunk.capturedAtMilliseconds)
      ? latestCapturedAt - chunk.capturedAtMilliseconds <= NATIVE_BACKLOG_LIVE_WINDOW_MS
      : false
  ))

  if (firstLiveChunkIndex === -1) {
    return latestChunk ? [latestChunk] : []
  }

  return chunks.slice(firstLiveChunkIndex)
}

function selectNativeChunksForDelivery(
  result: NativeCaptureDrainResult,
  trimBacklog: boolean,
): NativeCaptureDrainResult['chunks'] {
  if (!trimBacklog) {
    return result.chunks
  }

  const shouldCatchUp = result.queueDepth > 0 || result.chunks.length > NATIVE_BACKLOG_CATCH_UP_CHUNK_THRESHOLD
  if (!shouldCatchUp) {
    return result.chunks
  }

  return trimNativeChunksToLiveWindow(result.chunks)
}

function resolvePlatform(): string {
  if (typeof window !== 'undefined' && typeof window.electronAPI !== 'undefined') {
    return window.electronAPI.platform
  }

  if (typeof process !== 'undefined' && typeof process.platform === 'string') {
    return process.platform
  }

  return 'linux'
}

export function createDefaultBackendSupport(platform = resolvePlatform()): CaptureBackendSupport {
  return {
    nativeBackend: {
      kind: resolveNativeBackendKind(platform),
      available: false,
      reason: 'Native system audio capture is not available in this build.',
      channelRoutingAvailable: false,
    },
    deviceInput: {
      kind: 'device-input',
      available: true,
      reason: null,
      channelRoutingAvailable: false,
    },
    dawBridge: {
      kind: 'daw-bridge',
      available: false,
      reason: 'The DAW bridge listener is still starting.',
    },
  }
}

export interface CaptureManagerStatus {
  captureMode: CaptureMode
  activeBackendKind: CaptureBackendKind | null
  backendSupport: CaptureBackendSupport | null
  sampleRate: number
  channelCount: number
  sourceChannelCount: number
  channelRoutingAvailable: boolean
  channelRouting: CaptureChannelRouting
  isCapturing: boolean
  activeSourceId: string | null
  activeSourceLabel: string | null
  waiting: boolean
  equalizer: CaptureEqualizerStatus | null
}

type StatusListener = (status: CaptureManagerStatus) => void
type RollingCaptureStatusListener = (status: RollingCaptureStatus) => void

const DEFAULT_SYSTEM_SOURCE_ID = '__default_system_output__'

function toDeviceSourceDescriptor(device: MediaDeviceInfo): CaptureSourceDescriptor {
  return {
    id: device.deviceId,
    label: device.label || `Input ${device.deviceId.slice(0, 8)}`,
    kind: 'device',
    isDefault: device.deviceId === 'default',
    channelRoutingAvailable: false,
  }
}

function getDefaultSystemSourceDescriptor(): CaptureSourceDescriptor {
  return {
    id: DEFAULT_SYSTEM_SOURCE_ID,
    label: 'Default Output',
    kind: 'system',
    isDefault: true,
  }
}

class DeviceInputCaptureRuntime {
  private audioContext: AudioContext | null = null
  private stream: MediaStream | null = null
  private sourceNode: MediaStreamAudioSourceNode | null = null
  private gainNode: GainNode | null = null
  private workletNode: AudioWorkletNode | null = null
  private workletLoaded = false
  private chunkListeners = new Set<(chunk: CaptureChunk) => void>()
  private active = false
  private currentDeviceId: string | null = null
  private sequence = 0
  private sampleRate = 48000
  private channelCount = 2
  private inputGainLinear = 1
  private activeSourceId: string | null = null
  private activeSourceLabel: string | null = null

  setInputGain(db: number): void {
    this.inputGainLinear = inputGainDbToLinear(db)
    this.syncGainNode()
  }

  subscribe(listener: (chunk: CaptureChunk) => void): () => void {
    this.chunkListeners.add(listener)
    return () => {
      this.chunkListeners.delete(listener)
    }
  }

  async startDevice(deviceId?: string, forceRestart = false): Promise<void> {
    await this.ensureContext()

    const requestedDeviceId = deviceId ?? null
    if (forceRestart || this.currentDeviceId !== requestedDeviceId || !this.stream || !this.sourceNode) {
      this.releaseStream()
      const nextStream = await this.requestDeviceStream(deviceId)
      this.attachStream(nextStream, requestedDeviceId)
    }

    this.sequence = 0
    this.active = true
    if (this.audioContext && this.audioContext.state !== 'running') {
      await this.audioContext.resume()
    }
  }

  async stop(): Promise<void> {
    this.active = false
    if (this.audioContext && this.audioContext.state === 'running') {
      await this.audioContext.suspend()
    }
  }

  async listDeviceSources(): Promise<CaptureSourceDescriptor[]> {
    const devices = await navigator.mediaDevices.enumerateDevices()
    return devices
      .filter((device) => device.kind === 'audioinput')
      .map((device) => toDeviceSourceDescriptor(device))
  }

  getStatus(kind: CaptureBackendKind): CaptureBackendStatus {
    const routing = createDefaultCaptureChannelRouting(this.channelCount)
    return {
      kind,
      active: this.active,
      available: true,
      reason: null,
      sampleRate: this.sampleRate,
      channelCount: this.channelCount,
      sourceChannelCount: this.channelCount,
      channelRoutingAvailable: false,
      channelRouting: routing,
      activeSourceId: this.active ? this.activeSourceId : null,
      activeSourceLabel: this.active ? this.activeSourceLabel : null,
    }
  }

  private async ensureContext(): Promise<void> {
    if (!this.audioContext) {
      this.audioContext = new AudioContext({ latencyHint: 'interactive' })
      this.sampleRate = Math.max(1, Math.floor(this.audioContext.sampleRate))
    }

    if (!this.workletLoaded) {
      await this.audioContext.audioWorklet.addModule('./capture-worklet.js')
      this.workletLoaded = true
    }

    if (!this.gainNode) {
      this.gainNode = this.audioContext.createGain()
    }
    this.syncGainNode()

    if (!this.workletNode) {
      this.workletNode = new AudioWorkletNode(this.audioContext, 'capture-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 0,
        channelCount: 2,
      })

      this.workletNode.port.onmessage = (event: MessageEvent<{
        left: Float32Array
        right: Float32Array
        channelCount?: number
      }>) => {
        if (!this.active) return

        const chunk: CaptureChunk = {
          left: event.data.left,
          right: event.data.right,
          channelCount: Math.max(1, Math.floor(event.data.channelCount ?? this.channelCount) || 1),
          capturedAt: performance.now(),
          sequence: ++this.sequence,
        }

        for (const listener of this.chunkListeners) {
          listener(chunk)
        }
      }
    }
  }

  private attachStream(stream: MediaStream, deviceId: string | null): void {
    if (!this.audioContext || !this.workletNode) return

    if (this.sourceNode) {
      this.sourceNode.disconnect()
      this.sourceNode = null
    }

    if (this.stream && this.stream !== stream) {
      this.stream.getTracks().forEach((track) => track.stop())
    }

    this.stream = stream
    this.currentDeviceId = deviceId
    this.sourceNode = this.audioContext.createMediaStreamSource(stream)
    if (this.gainNode) {
      this.sourceNode.connect(this.gainNode)
      this.gainNode.connect(this.workletNode)
    } else {
      this.sourceNode.connect(this.workletNode)
    }

    const audioTrack = stream.getAudioTracks()[0] ?? null
    const trackSettings = audioTrack?.getSettings()
    const resolvedDeviceId = typeof trackSettings?.deviceId === 'string' && trackSettings.deviceId
      ? trackSettings.deviceId
      : deviceId

    this.channelCount = Math.max(
      1,
      Math.floor(trackSettings?.channelCount ?? this.sourceNode.channelCount ?? 2),
    )
    this.sampleRate = Math.max(1, Math.floor(this.audioContext.sampleRate))
    this.activeSourceId = resolvedDeviceId ?? null
    this.activeSourceLabel = audioTrack?.label || null
  }

  private releaseStream(): void {
    if (this.sourceNode) {
      this.sourceNode.disconnect()
      this.sourceNode = null
    }

    if (this.stream) {
      this.stream.getTracks().forEach((track) => track.stop())
      this.stream = null
    }

    this.currentDeviceId = null
    this.activeSourceId = null
    this.activeSourceLabel = null
  }

  private syncGainNode(): void {
    if (this.gainNode) {
      this.gainNode.gain.value = this.inputGainLinear
    }
  }

  private async requestDeviceStream(deviceId?: string): Promise<MediaStream> {
    const constraints: MediaStreamConstraints = {
      audio: {
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 2,
      } as MediaTrackConstraints,
    }

    return navigator.mediaDevices.getUserMedia(constraints)
  }
}

class DeviceInputCaptureBackend implements CaptureBackend {
  readonly kind = 'device-input' as const

  constructor(private readonly runtime: DeviceInputCaptureRuntime) {}

  async start(request?: CaptureBackendStartRequest): Promise<void> {
    await this.runtime.startDevice(request?.deviceId, request?.forceRestart === true)
  }

  async stop(): Promise<void> {
    await this.runtime.stop()
  }

  async listSources(): Promise<CaptureSourceDescriptor[]> {
    return this.runtime.listDeviceSources()
  }

  subscribe(listener: (chunk: CaptureChunk) => void): () => void {
    return this.runtime.subscribe(listener)
  }

  getStatus(): CaptureBackendStatus {
    return this.runtime.getStatus(this.kind)
  }

  setChannelRouting(): CaptureChannelRouting {
    return createDefaultCaptureChannelRouting(this.runtime.getStatus(this.kind).channelCount)
  }
}

interface NativePolledCaptureModule {
  getSupport: () => { available: boolean; reason: string | null }
  start: (deviceId?: string, routing?: CaptureChannelRouting) => NativeCaptureStartResult
  setChannelRouting?: (left: number, right: number) => CaptureChannelRouting
  setEqualizerUndo?: (enabled: boolean) => void
  getEqualizerStatus?: () => CaptureEqualizerStatus
  stop: () => void
  drain: (maxChunks?: number) => NativeCaptureDrainResult
  nowMilliseconds: () => number
}

export abstract class NativePolledCaptureBackend implements CaptureBackend {
  abstract readonly kind: CaptureBackendKind

  private readonly chunkListeners = new Set<(chunk: CaptureChunk) => void>()
  private readonly statusListeners = new Set<() => void>()
  private equalizer: CaptureEqualizerStatus | null = null
  private equalizerRevision: number | undefined
  private pollTimer: number | null = null
  private active = false
  private sampleRate = 48000
  private channelCount = 2
  private sourceChannelCount = 2
  private channelRouting: CaptureChannelRouting = createDefaultCaptureChannelRouting(2)
  private supportReason: string | null
  private performanceOffsetMilliseconds = 0
  private activeSourceId: string | null = null
  private activeSourceLabel: string | null = null

  constructor(private readonly supportEntry: CaptureBackendSupportEntry) {
    this.supportReason = supportEntry.reason
  }

  async start(request?: CaptureBackendStartRequest): Promise<void> {
    const nativeCapture = this.getNativeCaptureModule()
    if (!nativeCapture) {
      throw new Error(`${this.getBackendLabel()} capture module is not available in this build.`)
    }

    const support = nativeCapture.getSupport()
    if (!support.available) {
      throw new Error(support.reason ?? `${this.getBackendLabel()} capture is unavailable.`)
    }

    if (request?.undoEqualizer !== undefined) nativeCapture.setEqualizerUndo?.(request.undoEqualizer)

    const nativeNow = nativeCapture.nowMilliseconds()
    this.performanceOffsetMilliseconds = performance.now() - nativeNow

    const startResult = nativeCapture.start(
      request?.deviceId && request.deviceId !== DEFAULT_SYSTEM_SOURCE_ID
        ? request.deviceId
        : undefined,
      request?.channelRouting,
    ) as NativeCaptureStartResult

    this.sampleRate = Math.max(1, Math.floor(startResult.sampleRate) || 48000)
    this.channelCount = Math.max(1, Math.min(2, Math.floor(startResult.channelCount) || 2))
    this.sourceChannelCount = Math.max(
      1,
      Math.floor(startResult.sourceChannelCount ?? startResult.channelCount) || 1,
    )
    this.channelRouting = normalizeCaptureChannelRouting(
      request?.channelRouting,
      this.sourceChannelCount,
    )
    if (nativeCapture.setChannelRouting) {
      this.channelRouting = nativeCapture.setChannelRouting(
        this.channelRouting.left,
        this.channelRouting.right,
      )
    }
    this.activeSourceId = startResult.deviceId || null
    this.activeSourceLabel = startResult.deviceLabel || null
    this.supportReason = null
    this.active = true
    this.startPolling()
  }

  async stop(): Promise<void> {
    this.stopPolling()
    this.getNativeCaptureModule()?.stop()
    this.active = false
    this.activeSourceId = null
    this.activeSourceLabel = null
    this.equalizer = null
    this.equalizerRevision = undefined
  }

  async listSources(): Promise<CaptureSourceDescriptor[]> {
    const nativeCapture = this.getNativeCaptureModule()
    if (!nativeCapture) {
      return []
    }

    const support = nativeCapture.getSupport()
    if (!support.available) {
      return []
    }

    return this.listNativeSources(nativeCapture).map((source) => ({
      id: source.id,
      label: source.label,
      kind: source.kind,
      isDefault: source.isDefault,
      sampleRate: source.sampleRate,
      channelCount: source.channelCount,
      channels: source.channels,
      channelRoutingAvailable: source.channelRoutingAvailable
        && typeof nativeCapture.setChannelRouting === 'function',
    }))
  }

  subscribe(listener: (chunk: CaptureChunk) => void): () => void {
    this.chunkListeners.add(listener)
    return () => {
      this.chunkListeners.delete(listener)
    }
  }

  subscribeStatus(listener: () => void): () => void {
    this.statusListeners.add(listener)
    return () => {
      this.statusListeners.delete(listener)
    }
  }

  setUndoEqualizer(enabled: boolean): void {
    this.getNativeCaptureModule()?.setEqualizerUndo?.(enabled)
  }

  getStatus(): CaptureBackendStatus {
    return {
      kind: this.kind,
      active: this.active,
      available: this.supportEntry.available,
      reason: this.supportReason,
      equalizer: this.equalizer,
      sampleRate: this.sampleRate,
      channelCount: this.channelCount,
      sourceChannelCount: this.sourceChannelCount,
      channelRoutingAvailable: typeof this.getNativeCaptureModule()?.setChannelRouting === 'function',
      channelRouting: this.channelRouting,
      activeSourceId: this.active ? this.activeSourceId : null,
      activeSourceLabel: this.active ? this.activeSourceLabel : null,
    }
  }

  setChannelRouting(routing: CaptureChannelRouting): CaptureChannelRouting {
    const normalized = normalizeCaptureChannelRouting(routing, this.sourceChannelCount)
    const nativeCapture = this.getNativeCaptureModule()
    this.channelRouting = nativeCapture?.setChannelRouting
      ? nativeCapture.setChannelRouting(normalized.left, normalized.right)
      : normalized
    return this.channelRouting
  }

  protected shouldTrimBacklogForLiveCapture(): boolean {
    return false
  }

  private startPolling(): void {
    this.stopPolling()

    const poll = (): void => {
      if (!this.active) return

      let chunkCount = 0
      let queueDepth = 0
      try {
        const result = this.getNativeCaptureModule()?.drain(32) as NativeCaptureDrainResult | undefined
        chunkCount = result?.chunks.length ?? 0
        queueDepth = result?.queueDepth ?? 0
        if (result) {
          this.refreshEqualizer(result.equalizerRevision)
          const deliveredChunks = selectNativeChunksForDelivery(
            result,
            this.shouldTrimBacklogForLiveCapture(),
          )
          for (const chunk of deliveredChunks) {
            const routedChunk: CaptureChunk = {
              left: chunk.left,
              right: chunk.right,
              channelCount: Math.max(1, Math.floor(chunk.channelCount) || 1),
              capturedAt: chunk.capturedAtMilliseconds + this.performanceOffsetMilliseconds,
              sequence: Math.max(1, Math.floor(chunk.sequence) || 1),
              sourceChannelPeaks: chunk.sourceChannelPeaks,
            }

            for (const listener of this.chunkListeners) {
              listener(routedChunk)
            }
          }
        }
      } catch (error) {
        console.error(`${this.getBackendLabel()} capture poll failed:`, error)
        this.active = false
        this.stopPolling()
        return
      }

      this.pollTimer = window.setTimeout(poll, resolveNativeCapturePollDelay(chunkCount, queueDepth))
    }

    this.pollTimer = window.setTimeout(poll, 0)
  }

  private refreshEqualizer(revision: number | undefined): void {
    if (revision === this.equalizerRevision) return
    this.equalizerRevision = revision
    this.equalizer = this.getNativeCaptureModule()?.getEqualizerStatus?.() ?? null
    for (const listener of this.statusListeners) listener()
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
  }

  protected abstract getNativeCaptureModule(): NativePolledCaptureModule | null
  protected abstract listNativeSources(module: NativePolledCaptureModule): NativeCaptureSource[]
  protected abstract getBackendLabel(): string
}

class NativeMacOSCaptureBackend extends NativePolledCaptureBackend {
  readonly kind = 'native-macos' as const

  protected getNativeCaptureModule(): NativeSystemCaptureAPI | null {
    return typeof window !== 'undefined' ? window.nativeCaptureAPI?.macosCapture ?? null : null
  }

  protected listNativeSources(module: NativePolledCaptureModule): NativeCaptureSource[] {
    return (module as NativeSystemCaptureAPI).listOutputDevices()
  }

  protected getBackendLabel(): string {
    return 'Native macOS'
  }
}

class NativeWindowsCaptureBackend extends NativePolledCaptureBackend {
  readonly kind = 'native-windows' as const

  protected getNativeCaptureModule(): NativeSystemCaptureAPI | null {
    return typeof window !== 'undefined' ? window.nativeCaptureAPI?.windowsCapture ?? null : null
  }

  protected listNativeSources(module: NativePolledCaptureModule): NativeCaptureSource[] {
    return (module as NativeSystemCaptureAPI).listOutputDevices()
  }

  protected getBackendLabel(): string {
    return 'Native Windows'
  }
}

class NativeLinuxCaptureBackend extends NativePolledCaptureBackend {
  readonly kind = 'native-linux' as const

  protected getNativeCaptureModule(): NativeSystemCaptureAPI | null {
    return typeof window !== 'undefined' ? window.nativeCaptureAPI?.linuxCapture ?? null : null
  }

  protected listNativeSources(module: NativePolledCaptureModule): NativeCaptureSource[] {
    return (module as NativeSystemCaptureAPI).listOutputDevices()
  }

  protected getBackendLabel(): string {
    return 'Native Linux'
  }

  protected shouldTrimBacklogForLiveCapture(): boolean {
    return true
  }
}

export class NativeDeviceInputCaptureBackend extends NativePolledCaptureBackend {
  readonly kind = 'device-input' as const

  async start(request?: CaptureBackendStartRequest): Promise<void> {
    if (typeof window !== 'undefined' && window.electronAPI?.requestMicrophoneAccess) {
      const granted = await window.electronAPI.requestMicrophoneAccess()
      if (!granted) {
        throw new Error(
          'Microphone access is required for input-device capture. Enable Prism in System Settings → Privacy & Security → Microphone, then restart Prism.',
        )
      }
    }
    await super.start(request)
  }

  protected getNativeCaptureModule(): NativeDeviceInputCaptureAPI | null {
    return typeof window !== 'undefined'
      ? window.nativeCaptureAPI?.deviceInputCapture ?? null
      : null
  }

  protected listNativeSources(module: NativePolledCaptureModule): NativeCaptureSource[] {
    return (module as NativeDeviceInputCaptureAPI).listInputDevices()
  }

  protected getBackendLabel(): string {
    return 'Native device input'
  }
}

class NativeUnavailableCaptureBackend implements CaptureBackend {
  readonly kind: CaptureBackendKind
  private readonly reason: string | null

  constructor(private readonly supportEntry: CaptureBackendSupportEntry) {
    this.kind = supportEntry.kind
    this.reason = supportEntry.reason
  }

  async start(): Promise<void> {
    throw new Error(this.reason ?? 'Native system audio capture is unavailable.')
  }

  async stop(): Promise<void> {
    // No-op when a platform capture backend is unavailable.
  }

  async listSources(): Promise<CaptureSourceDescriptor[]> {
    return []
  }

  subscribe(): () => void {
    return () => {}
  }

  setChannelRouting(): CaptureChannelRouting {
    return createDefaultCaptureChannelRouting(2)
  }

  getStatus(): CaptureBackendStatus {
    return {
      kind: this.kind,
      active: false,
      available: this.supportEntry.available,
      reason: this.reason,
      sampleRate: 48000,
      channelCount: 2,
      sourceChannelCount: 2,
      channelRoutingAvailable: false,
      channelRouting: createDefaultCaptureChannelRouting(2),
      activeSourceId: null,
      activeSourceLabel: null,
    }
  }
}

class DawBridgeCaptureBackend implements CaptureBackend {
  readonly kind = 'daw-bridge' as const

  private snapshot: DawBridgeSnapshot = {
    available: false,
    reason: 'The DAW bridge listener is not initialized.',
    selectedSourceId: null,
    sources: [],
  }
  private active = false
  private selectedSourceId: string | null = null
  private preferredPersistentId: string | null = null
  private readonly chunkListeners = new Set<(chunk: CaptureChunk) => void>()
  private readonly statusListeners = new Set<() => void>()
  private readonly sourceListeners = new Set<() => void>()

  constructor() {
    if (typeof window === 'undefined' || !window.electronAPI?.dawBridge) return
    window.electronAPI.dawBridge.onSnapshot((snapshot) => {
      this.snapshot = snapshot
      void this.reconcileSelection()
      for (const listener of this.sourceListeners) listener()
    })
    window.electronAPI.dawBridge.onAudioBatch((batch) => this.handleAudioBatch(batch))
    void window.electronAPI.dawBridge.getSnapshot().then((snapshot) => {
      this.snapshot = snapshot
      this.emitStatus()
      for (const listener of this.sourceListeners) listener()
    })
  }

  async start(request?: CaptureBackendStartRequest): Promise<void> {
    this.active = true
    this.preferredPersistentId = request?.persistentSourceId ?? request?.deviceId ?? this.preferredPersistentId
    this.selectedSourceId = this.resolveRequestedSource(request?.deviceId ?? this.selectedSourceId)
    if (typeof window === 'undefined' || !window.electronAPI?.dawBridge) {
      throw new Error('The DAW bridge API is unavailable in this build.')
    }
    this.snapshot = await window.electronAPI.dawBridge.selectSource(this.selectedSourceId)
    if (!this.snapshot.available) {
      this.active = false
      throw new Error(this.snapshot.reason ?? 'The DAW bridge listener is unavailable.')
    }
    this.emitStatus()
  }

  async stop(): Promise<void> {
    this.active = false
    if (typeof window !== 'undefined' && window.electronAPI?.dawBridge) {
      this.snapshot = await window.electronAPI.dawBridge.selectSource(null)
    }
    this.emitStatus()
  }

  async listSources(): Promise<CaptureSourceDescriptor[]> {
    if (typeof window !== 'undefined' && window.electronAPI?.dawBridge) {
      this.snapshot = await window.electronAPI.dawBridge.getSnapshot()
    }
    return this.snapshot.sources.map((source) => ({
      id: source.id,
      persistentId: source.persistentId,
      label: source.label,
      kind: 'daw',
      sampleRate: source.sampleRate,
      channelCount: source.channelCount,
    }))
  }

  subscribe(listener: (chunk: CaptureChunk) => void): () => void {
    this.chunkListeners.add(listener)
    return () => this.chunkListeners.delete(listener)
  }

  subscribeStatus(listener: () => void): () => void {
    this.statusListeners.add(listener)
    return () => this.statusListeners.delete(listener)
  }

  subscribeSources(listener: () => void): () => void {
    this.sourceListeners.add(listener)
    return () => this.sourceListeners.delete(listener)
  }

  setSelectedSourceId(persistentSourceId: string | null, liveSourceId: string | null = null): void {
    this.preferredPersistentId = persistentSourceId
    this.selectedSourceId = liveSourceId ?? this.resolveRequestedSource(persistentSourceId)
  }

  getSelectedSourceId(): string | null {
    return this.selectedSourceId
  }

  getStatus(): CaptureBackendStatus {
    const source = this.snapshot.sources.find((candidate) => candidate.id === this.selectedSourceId) ?? null
    return {
      kind: this.kind,
      active: this.active,
      available: this.snapshot.available,
      reason: this.snapshot.reason,
      sampleRate: source?.sampleRate ?? 48000,
      channelCount: source?.channelCount ?? 2,
      sourceChannelCount: source?.channelCount ?? 2,
      channelRoutingAvailable: false,
      channelRouting: createDefaultCaptureChannelRouting(source?.channelCount ?? 2),
      activeSourceId: this.active ? this.selectedSourceId : null,
      activeSourceLabel: this.active ? source?.label ?? null : null,
      waiting: this.active && !source,
    }
  }

  setChannelRouting(): CaptureChannelRouting {
    return createDefaultCaptureChannelRouting(this.getStatus().channelCount)
  }

  private handleAudioBatch(batch: DawBridgeAudioBatch): void {
    if (!this.active || batch.sourceId !== this.selectedSourceId) return
    for (const packet of batch.packets) {
      const chunk: CaptureChunk = {
        left: packet.left,
        right: packet.right,
        channelCount: packet.channelCount,
        capturedAt: performance.now(),
        sequence: packet.sequence,
        transport: packet.transport,
      }
      for (const listener of this.chunkListeners) listener(chunk)
    }
  }

  private emitStatus(): void {
    for (const listener of this.statusListeners) listener()
  }

  private resolveRequestedSource(sourceId: string | null | undefined): string | null {
    if (!sourceId) return null
    const exact = this.snapshot.sources.find((source) => source.id === sourceId)
    if (exact) return exact.id
    const stableMatches = this.snapshot.sources.filter((source) => source.persistentId === sourceId)
    return stableMatches.length === 1 ? stableMatches[0]!.id : null
  }

  private async reconcileSelection(): Promise<void> {
    if (!this.active) {
      this.emitStatus()
      return
    }
    if (this.selectedSourceId && this.snapshot.sources.some((source) => source.id === this.selectedSourceId)) {
      this.emitStatus()
      return
    }

    this.selectedSourceId = this.resolveRequestedSource(this.preferredPersistentId)
    if (typeof window !== 'undefined' && window.electronAPI?.dawBridge) {
      this.snapshot = await window.electronAPI.dawBridge.selectSource(this.selectedSourceId)
    }
    this.emitStatus()
  }
}

interface CaptureStartOptions {
  forceDeviceRestart?: boolean
  channelRouting?: CaptureChannelRouting
}

class AudioCapture {
  private readonly deviceInputRuntime = new DeviceInputCaptureRuntime()
  private readonly deviceInputBackend: CaptureBackend
  private readonly dawBridgeBackend = new DawBridgeCaptureBackend()

  private backendSupport: CaptureBackendSupport | null = null
  private backendSupportPromise: Promise<CaptureBackendSupport> | null = null
  private nativeBackend: CaptureBackend
  private nativeBackendUnsubscribe: (() => void) | null = null
  private activeBackend: CaptureBackend | null = null

  private selectedDeviceId: string | null = null
  private selectedSystemSourceId: string | null = DEFAULT_SYSTEM_SOURCE_ID
  private selectedDawSourceId: string | null = null
  private selectedDawConnectionId: string | null = null
  private captureMode: CaptureMode = 'system'
  private selectedChannelRouting: CaptureChannelRouting = createDefaultCaptureChannelRouting(2)
  private undoEqualizer = true
  private sessionId: number | null = null
  private readonly channelActivity = new ChannelActivity()
  private inputGainDb = 0
  private inputGainLinear = 1
  private statusListeners = new Set<StatusListener>()
  private rollingCaptureSeconds: RollingCaptureDurationSeconds | null = null
  private rollingAudioBuffer: RollingAudioBuffer | null = null
  private rollingCaptureStatusListeners = new Set<RollingCaptureStatusListener>()

  constructor() {
    const nativeInputModule = typeof window !== 'undefined'
      ? window.nativeCaptureAPI?.deviceInputCapture ?? null
      : null
    const nativeInputSupport = nativeInputModule?.getSupport()
    this.deviceInputBackend = nativeInputSupport?.available
      ? new NativeDeviceInputCaptureBackend({
          kind: 'device-input',
          available: true,
          reason: null,
          channelRoutingAvailable: true,
        })
      : new DeviceInputCaptureBackend(this.deviceInputRuntime)
    this.deviceInputBackend.subscribe((chunk) => this.handleChunk(this.deviceInputBackend.kind, chunk))
    this.dawBridgeBackend.subscribe((chunk) => this.handleChunk(this.dawBridgeBackend.kind, chunk))
    this.dawBridgeBackend.subscribeStatus(() => this.handleDawBridgeStatus())

    this.nativeBackend = this.createNativeBackend(createDefaultBackendSupport().nativeBackend)
    this.bindNativeBackend(this.nativeBackend)

    audioRouter.subscribeToDemandChanges((demand) => {
      nativeVisualizerTransport.setDemand(demand)
    })
    nativeVisualizerTransport.reset(audioRouter.getSessionState())
  }

  subscribeStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener)
    listener(this.getStatus())
    return () => {
      this.statusListeners.delete(listener)
    }
  }

  subscribeRollingCaptureStatus(listener: RollingCaptureStatusListener): () => void {
    this.rollingCaptureStatusListeners.add(listener)
    listener(this.getRollingCaptureStatus())
    return () => {
      this.rollingCaptureStatusListeners.delete(listener)
    }
  }

  async refreshBackendSupport(): Promise<CaptureBackendSupport> {
    this.backendSupport = null
    this.backendSupportPromise = null
    return this.ensureBackendSupport()
  }

  async startSystemAudio(sourceId?: string, options: CaptureStartOptions = {}): Promise<void> {
    this.captureMode = 'system'
    if (sourceId) {
      this.selectedSystemSourceId = sourceId
    }
    await this.start(undefined, options)
  }

  async startDevice(deviceId?: string, options: CaptureStartOptions = {}): Promise<void> {
    this.captureMode = 'device'
    this.selectedDeviceId = deviceId ?? null
    await this.start(undefined, options)
  }

  async startDawBridge(): Promise<void> {
    this.captureMode = 'daw'
    await this.start()
  }

  async start(deviceId?: string, options: CaptureStartOptions = {}): Promise<void> {
    if (deviceId) {
      this.selectedDeviceId = deviceId
      this.captureMode = 'device'
    }

    await this.ensureBackendSupport()
    await this.stopActiveCapture()

    const requestedBackend = this.captureMode === 'device'
      ? this.deviceInputBackend
      : this.captureMode === 'daw'
        ? this.dawBridgeBackend
        : this.nativeBackend
    const requestedDeviceId = this.captureMode === 'device'
      ? this.selectedDeviceId ?? undefined
      : this.captureMode === 'daw'
        ? this.selectedDawConnectionId ?? this.selectedDawSourceId ?? undefined
        : this.selectedSystemSourceId ?? DEFAULT_SYSTEM_SOURCE_ID

    await requestedBackend.start({
      deviceId: requestedDeviceId,
      persistentSourceId: this.captureMode === 'daw' ? this.selectedDawSourceId ?? undefined : undefined,
      forceRestart: this.captureMode === 'device' && options.forceDeviceRestart === true,
      channelRouting: options.channelRouting ?? this.selectedChannelRouting,
      undoEqualizer: this.undoEqualizer,
    })
    this.activeBackend = requestedBackend

    const backendStatus = requestedBackend.getStatus()
    this.selectedChannelRouting = backendStatus.channelRouting
    this.sessionId = audioRouter.beginSession(
      backendStatus.sampleRate,
      backendStatus.channelCount,
      backendStatus.kind,
    )
    if (backendStatus.channelRoutingAvailable && backendStatus.activeSourceId) {
      this.channelActivity.beginSession(
        this.sessionId,
        getCaptureRoutingStorageKey(
          backendStatus.kind === 'device-input' ? 'device' : 'system',
          backendStatus.activeSourceId,
        ),
        backendStatus.sourceChannelCount,
      )
    }
    this.beginRollingCaptureSession(
      backendStatus.sampleRate,
      backendStatus.channelCount,
    )
    nativeVisualizerTransport.reset(audioRouter.getSessionState())
    if (requestedBackend.kind === 'daw-bridge') {
      this.handleDawBridgeStatus()
    }
    this.emitStatus()
  }

  stop(): void {
    void this.stopActiveCapture()
    this.emitStatus()
  }

  async listSources(mode: CaptureMode = this.captureMode): Promise<CaptureSourceDescriptor[]> {
    await this.ensureBackendSupport()
    if (mode === 'device') {
      return this.deviceInputBackend.listSources()
    }
    if (mode === 'daw') {
      return this.dawBridgeBackend.listSources()
    }

    const sources = await this.nativeBackend.listSources()
    if (!sources.length) {
      return [getDefaultSystemSourceDescriptor()]
    }

    const dedupedSources = sources.filter((source) => source.id !== DEFAULT_SYSTEM_SOURCE_ID)
    return [getDefaultSystemSourceDescriptor(), ...dedupedSources]
  }

  async listDevices(): Promise<CaptureSourceDescriptor[]> {
    return this.listSources('device')
  }

  getSelectedDeviceId(): string | null {
    return this.selectedDeviceId
  }

  setSelectedDeviceId(id: string | null): void {
    this.selectedDeviceId = id
    this.emitStatus()
  }

  getSelectedSystemSourceId(): string | null {
    return this.selectedSystemSourceId
  }

  setSelectedSystemSourceId(id: string | null): void {
    this.selectedSystemSourceId = id ?? DEFAULT_SYSTEM_SOURCE_ID
    this.emitStatus()
  }

  getSelectedDawSourceId(): string | null {
    return this.selectedDawSourceId
  }

  setSelectedDawSourceId(id: string | null, liveConnectionId: string | null = null): void {
    this.selectedDawSourceId = id
    this.selectedDawConnectionId = liveConnectionId
    this.dawBridgeBackend.setSelectedSourceId(id, liveConnectionId)
    this.emitStatus()
  }

  subscribeDawSources(listener: () => void): () => void {
    return this.dawBridgeBackend.subscribeSources(listener)
  }

  getCaptureMode(): CaptureMode {
    return this.captureMode
  }

  setCaptureMode(mode: CaptureMode): void {
    this.captureMode = mode
    this.emitStatus()
  }

  setChannelRouting(routing: CaptureChannelRouting): CaptureChannelRouting {
    const sourceChannelCount = this.activeBackend?.getStatus().sourceChannelCount ?? 2
    this.selectedChannelRouting = normalizeCaptureChannelRouting(routing, sourceChannelCount)
    if (
      this.activeBackend
      && this.activeBackend.kind !== 'daw-bridge'
      && this.activeBackend.getStatus().channelRoutingAvailable
    ) {
      this.selectedChannelRouting = this.activeBackend.setChannelRouting(
        this.selectedChannelRouting,
      )
    }
    this.emitStatus()
    return this.selectedChannelRouting
  }

  /** Whether scopes show system audio from before a system-wide equalizer such as Equalizer APO. */
  setUndoEqualizer(enabled: boolean): void {
    this.undoEqualizer = enabled
    this.activeBackend?.setUndoEqualizer?.(enabled)
  }

  getSampleRate(): number {
    return this.activeBackend?.getStatus().sampleRate ?? 48000
  }

  getChannelActivity(now = performance.now()): ChannelActivitySnapshot | null {
    if (!this.activeBackend?.getStatus().active) return null
    return this.channelActivity.getSnapshot(now)
  }

  getStatus(): CaptureManagerStatus {
    const backendStatus = this.activeBackend?.getStatus()
    const isCapturing = Boolean(backendStatus?.active && this.sessionId !== null)
    return {
      captureMode: this.captureMode,
      activeBackendKind: this.activeBackend?.kind ?? null,
      backendSupport: this.backendSupport,
      sampleRate: backendStatus?.sampleRate ?? 48000,
      channelCount: backendStatus?.channelCount ?? 2,
      sourceChannelCount: backendStatus?.sourceChannelCount ?? 2,
      channelRoutingAvailable: backendStatus?.channelRoutingAvailable ?? false,
      channelRouting: backendStatus?.channelRouting ?? this.selectedChannelRouting,
      isCapturing,
      activeSourceId: isCapturing ? backendStatus?.activeSourceId ?? null : null,
      activeSourceLabel: isCapturing ? backendStatus?.activeSourceLabel ?? null : null,
      waiting: Boolean(backendStatus?.waiting),
      equalizer: isCapturing ? backendStatus?.equalizer ?? null : null,
    }
  }

  getRollingCaptureStatus(): RollingCaptureStatus {
    const buffer = this.rollingAudioBuffer
    return {
      durationSeconds: this.rollingCaptureSeconds,
      hasAudio: Boolean(buffer && buffer.frameCount > 0),
      ready: Boolean(buffer?.isReady),
      allocatedBytes: buffer?.allocatedBytes ?? 0,
    }
  }

  setRollingCaptureSeconds(durationSeconds: RollingCaptureDurationSeconds | null): void {
    if (durationSeconds === this.rollingCaptureSeconds) return

    this.rollingCaptureSeconds = durationSeconds
    if (durationSeconds === null) {
      this.rollingAudioBuffer = null
      this.emitRollingCaptureStatus()
      return
    }

    if (this.rollingAudioBuffer) {
      this.rollingAudioBuffer.resize(durationSeconds)
    } else if (this.sessionId !== null && this.activeBackend) {
      const status = this.activeBackend.getStatus()
      this.rollingAudioBuffer = new RollingAudioBuffer(
        durationSeconds,
        status.sampleRate,
        status.channelCount,
      )
    }
    this.emitRollingCaptureStatus()
  }

  takeRollingCaptureSnapshot(): RollingAudioSnapshot | null {
    return this.rollingAudioBuffer?.snapshot() ?? null
  }

  private async ensureBackendSupport(): Promise<CaptureBackendSupport> {
    if (this.backendSupport) {
      return this.backendSupport
    }

    if (!this.backendSupportPromise) {
      const fallbackSupport = createDefaultBackendSupport()
      this.backendSupportPromise = (
        typeof window !== 'undefined' && typeof window.electronAPI !== 'undefined'
          ? window.electronAPI.getCaptureBackendSupport()
          : Promise.resolve(fallbackSupport)
      )
        .catch(() => fallbackSupport)
        .then((support) => {
          this.backendSupport = support
          this.bindNativeBackend(this.createNativeBackend(support.nativeBackend))
          this.emitStatus()
          return support
        })
    }

    return this.backendSupportPromise
  }

  private createNativeBackend(supportEntry: CaptureBackendSupportEntry): CaptureBackend {
    switch (supportEntry.kind) {
      case 'native-macos':
        return supportEntry.available
          ? new NativeMacOSCaptureBackend(supportEntry)
          : new NativeUnavailableCaptureBackend(supportEntry)
      case 'native-windows':
        return supportEntry.available
          ? new NativeWindowsCaptureBackend(supportEntry)
          : new NativeUnavailableCaptureBackend(supportEntry)
      case 'native-linux':
        return supportEntry.available
          ? new NativeLinuxCaptureBackend(supportEntry)
          : new NativeUnavailableCaptureBackend(supportEntry)
      default:
        return new NativeUnavailableCaptureBackend(supportEntry)
    }
  }

  private bindNativeBackend(backend: CaptureBackend): void {
    this.nativeBackendUnsubscribe?.()
    this.nativeBackend = backend
    const unsubscribeChunks = backend.subscribe((chunk) => this.handleChunk(backend.kind, chunk))
    const unsubscribeStatus = backend.subscribeStatus?.(() => this.emitStatus())
    this.nativeBackendUnsubscribe = () => {
      unsubscribeChunks()
      unsubscribeStatus?.()
    }
  }

  private async stopActiveCapture(): Promise<void> {
    this.channelActivity.reset()
    if (this.rollingAudioBuffer) {
      this.rollingAudioBuffer = null
      this.emitRollingCaptureStatus()
    }

    if (this.sessionId !== null) {
      audioRouter.endSession()
      nativeVisualizerTransport.reset(audioRouter.getSessionState())
      this.sessionId = null
    }

    if (this.activeBackend) {
      const backend = this.activeBackend
      this.activeBackend = null
      await backend.stop()
    }
  }

  private handleChunk(originKind: CaptureBackendKind, chunk: CaptureChunk): void {
    if (!this.activeBackend || this.activeBackend.kind !== originKind || this.sessionId === null) {
      return
    }

    this.channelActivity.ingest(chunk.sourceChannelPeaks, chunk.capturedAt)

    const nativeDeviceInput = originKind === 'device-input'
      && this.activeBackend instanceof NativeDeviceInputCaptureBackend
    if (
      (originKind.startsWith('native-') || originKind === 'daw-bridge' || nativeDeviceInput)
      && this.inputGainLinear !== 1
    ) {
      applyInputGainToStereoSamples(chunk.left, chunk.right, this.inputGainLinear)
    }

    if (
      originKind === 'daw-bridge'
      && this.activeBackend
      && (
        this.activeBackend.getStatus().sampleRate !== audioRouter.getSampleRate()
        || chunk.channelCount !== audioRouter.getChannelCount()
      )
    ) {
      const status = this.activeBackend.getStatus()
      this.sessionId = audioRouter.beginSession(status.sampleRate, chunk.channelCount, originKind)
      this.beginRollingCaptureSession(status.sampleRate, chunk.channelCount)
      nativeVisualizerTransport.reset(audioRouter.getSessionState())
    }

    audioRouter.ingestChunk(chunk.left, chunk.right, {
      sessionId: this.sessionId,
      channelCount: chunk.channelCount,
      capturedAt: chunk.capturedAt,
      sequence: chunk.sequence,
      transport: chunk.transport,
    })

    let rollingAudioBuffer = this.rollingAudioBuffer
    if (rollingAudioBuffer) {
      const normalizedChannelCount = chunk.channelCount > 1 ? 2 : 1
      if (rollingAudioBuffer.channelCount !== normalizedChannelCount) {
        const sampleRate = this.activeBackend.getStatus().sampleRate
        rollingAudioBuffer = new RollingAudioBuffer(
          this.rollingCaptureSeconds!,
          sampleRate,
          normalizedChannelCount,
        )
        this.rollingAudioBuffer = rollingAudioBuffer
        this.emitRollingCaptureStatus()
      }

      const hadAudio = rollingAudioBuffer.frameCount > 0
      const wasReady = rollingAudioBuffer.isReady
      rollingAudioBuffer.append(chunk.left, chunk.right, chunk.channelCount)
      if (
        hadAudio !== (rollingAudioBuffer.frameCount > 0)
        || wasReady !== rollingAudioBuffer.isReady
      ) {
        this.emitRollingCaptureStatus()
      }
    }
  }

  private handleDawBridgeStatus(): void {
    if (this.activeBackend?.kind !== 'daw-bridge' || this.sessionId === null) {
      this.emitStatus()
      return
    }

    const status = this.activeBackend.getStatus()
    if (status.waiting) {
      audioRouter.suspendSession()
    } else if (
      status.sampleRate !== audioRouter.getSampleRate()
      || status.channelCount !== audioRouter.getChannelCount()
    ) {
      this.sessionId = audioRouter.beginSession(
        status.sampleRate,
        status.channelCount,
        'daw-bridge',
      )
      this.beginRollingCaptureSession(status.sampleRate, status.channelCount)
      nativeVisualizerTransport.reset(audioRouter.getSessionState())
    } else {
      audioRouter.resumeSession()
    }
    this.emitStatus()
  }

  setInputGain(db: number): void {
    this.inputGainDb = db
    this.inputGainLinear = inputGainDbToLinear(this.inputGainDb)
    this.deviceInputRuntime.setInputGain(this.inputGainDb)
  }

  private emitStatus(): void {
    const status = this.getStatus()
    for (const listener of this.statusListeners) {
      listener(status)
    }
  }

  private beginRollingCaptureSession(sampleRate: number, channelCount: number): void {
    this.rollingAudioBuffer = this.rollingCaptureSeconds === null
      ? null
      : new RollingAudioBuffer(this.rollingCaptureSeconds, sampleRate, channelCount)
    this.emitRollingCaptureStatus()
  }

  private emitRollingCaptureStatus(): void {
    const status = this.getRollingCaptureStatus()
    for (const listener of this.rollingCaptureStatusListeners) {
      listener(status)
    }
  }
}

export const audioCapture = new AudioCapture()
