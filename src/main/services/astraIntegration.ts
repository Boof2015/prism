import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { NowPlayingProviderState } from '../../types/nowPlaying'
import {
  DEFAULT_ASTRA_BASE_URL,
  type AstraControlCommand,
  type AstraIntegrationConfig,
  type AstraIntegrationConfigMutation,
  type AstraIntegrationPublicConfig,
  type AstraIntegrationState,
  type AstraNowPlayingSnapshot,
  type AstraPlaybackState,
  type AstraTrackSnapshot,
} from '../../types/astra'

const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10000]
const DEFAULT_ASTRA_SECRET_KEY = 'now-playing.astra.token'

type FetchLike = typeof fetch
type TimerHandle = ReturnType<typeof setTimeout>

interface SecretVaultLike {
  deleteSecret(key: string): Promise<void>
  getSecret(key: string): Promise<string | null>
  setSecret(key: string, value: string): Promise<void>
}

interface RemoteTrackSnapshot {
  id: string
  title: string
  artist: string
  album: string
  isFavorite: boolean
  artworkUrl: string | null
}

interface RemoteNowPlayingSnapshot {
  playbackState: AstraPlaybackState
  currentTime: number
  duration: number
  queueLength: number
  outputDeviceLabel: string | null
  visualizerLineColor: string
  currentTrack: RemoteTrackSnapshot | null
  updatedAt: number
}

interface AstraIntegrationServiceOptions {
  configPath: string
  secretKey?: string
  secretVault: SecretVaultLike
  fetchImpl?: FetchLike
  now?: () => number
  setTimeoutImpl?: typeof setTimeout
  clearTimeoutImpl?: typeof clearTimeout
}

interface PersistedAstraConfig {
  baseUrl: string
  token: string
}

interface AstraConnection {
  config: PersistedAstraConfig
  controller: AbortController
  version: 'v1' | 'v2' | null
  supportsTransportControls: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cloneTrackSnapshot(track: AstraTrackSnapshot | null): AstraTrackSnapshot | null {
  if (!track) return null
  return { ...track }
}

function cloneSnapshot(snapshot: AstraNowPlayingSnapshot | null): AstraNowPlayingSnapshot | null {
  if (!snapshot) return null
  return {
    ...snapshot,
    currentTrack: cloneTrackSnapshot(snapshot.currentTrack),
  }
}

function cloneState(state: AstraIntegrationState): AstraIntegrationState {
  return {
    config: { ...state.config },
    connectionState: state.connectionState,
    lastError: state.lastError,
    lastControlError: state.lastControlError,
    snapshot: cloneSnapshot(state.snapshot),
  }
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message
    ? error.message
    : fallback
}

function isPlaybackState(value: unknown): value is AstraPlaybackState {
  return value === 'stopped' || value === 'playing' || value === 'paused' || value === 'loading'
}

function toSafeNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.max(0, value)
}

function toSafeString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function toOptionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  return normalized.length > 0 ? normalized : null
}

function bufferToDataUrl(bytes: Buffer, mimeType: string): string {
  return `data:${mimeType};base64,${bytes.toString('base64')}`
}

function getArtworkKey(trackId: string | null, artworkUrl: string | null): string | null {
  if (!trackId || !artworkUrl) return null
  return `${trackId}\n${artworkUrl}`
}

function normalizeBaseUrl(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_ASTRA_BASE_URL
  const trimmed = value.trim()
  if (!trimmed) return DEFAULT_ASTRA_BASE_URL
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return trimmed
    url.pathname = url.pathname.replace(/\/v[12](?:\/.*)?$/, '').replace(/\/+$/, '')
    url.search = ''
    url.hash = ''
    return url.toString().replace(/\/+$/, '')
  } catch {
    // Keep invalid input visible so connecting can report it instead of using another server.
    return trimmed
  }
}

export function normalizeAstraIntegrationConfig(raw: unknown): AstraIntegrationConfig {
  const parsed = typeof raw === 'object' && raw !== null
    ? raw as Partial<AstraIntegrationConfig>
    : {}

  return {
    baseUrl: normalizeBaseUrl(parsed.baseUrl),
    token: typeof parsed.token === 'string' ? parsed.token.trim() : '',
  }
}

export function normalizeAstraIntegrationConfigMutation(raw: unknown): AstraIntegrationConfigMutation {
  const parsed = typeof raw === 'object' && raw !== null
    ? raw as Partial<AstraIntegrationConfigMutation>
    : {}
  const normalizedToken = typeof parsed.token === 'string'
    ? parsed.token.trim()
    : ''

  return {
    baseUrl: normalizeBaseUrl(parsed.baseUrl),
    token: normalizedToken.length > 0 ? normalizedToken : undefined,
    clearToken: parsed.clearToken === true,
  }
}

function toPublicConfig(config: PersistedAstraConfig): AstraIntegrationPublicConfig {
  return {
    baseUrl: config.baseUrl,
    hasToken: config.token.trim().length > 0,
  }
}

function createDefaultRuntimeConfig(): PersistedAstraConfig {
  return {
    baseUrl: DEFAULT_ASTRA_BASE_URL,
    token: '',
  }
}

function createDefaultState(): AstraIntegrationState {
  return {
    config: toPublicConfig(createDefaultRuntimeConfig()),
    connectionState: 'disabled',
    lastError: null,
    lastControlError: null,
    snapshot: null,
  }
}

function normalizeRemoteTrack(raw: unknown): RemoteTrackSnapshot | null {
  if (typeof raw !== 'object' || raw === null) return null

  const parsed = raw as Partial<RemoteTrackSnapshot>
  const id = toOptionalString(parsed.id)
  const title = toSafeString(parsed.title).trim()
  const artist = toSafeString(parsed.artist).trim()

  if (!id || !title || !artist) {
    return null
  }

  return {
    id,
    title,
    artist,
    album: toSafeString(parsed.album).trim(),
    isFavorite: Boolean(parsed.isFavorite),
    artworkUrl: toOptionalString(parsed.artworkUrl),
  }
}

function normalizeRemoteSnapshot(raw: unknown, now: () => number): RemoteNowPlayingSnapshot {
  if (typeof raw !== 'object' || raw === null) {
    return {
      playbackState: 'stopped',
      currentTime: 0,
      duration: 0,
      queueLength: 0,
      outputDeviceLabel: null,
      visualizerLineColor: '#38bdf8',
      currentTrack: null,
      updatedAt: now(),
    }
  }

  const parsed = raw as Partial<RemoteNowPlayingSnapshot>
  return {
    playbackState: isPlaybackState(parsed.playbackState) ? parsed.playbackState : 'stopped',
    currentTime: toSafeNumber(parsed.currentTime),
    duration: toSafeNumber(parsed.duration),
    queueLength: Math.max(0, Math.floor(toSafeNumber(parsed.queueLength))),
    outputDeviceLabel: toOptionalString(parsed.outputDeviceLabel),
    visualizerLineColor: toOptionalString(parsed.visualizerLineColor) ?? '#38bdf8',
    currentTrack: normalizeRemoteTrack(parsed.currentTrack),
    updatedAt: typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
      ? parsed.updatedAt
      : now(),
  }
}

function normalizeV2Snapshot(raw: unknown, now: () => number): RemoteNowPlayingSnapshot {
  if (!isRecord(raw) || !isPlaybackState(raw.state)
    || typeof raw.positionSeconds !== 'number' || !Number.isFinite(raw.positionSeconds)
    || typeof raw.durationSeconds !== 'number' || !Number.isFinite(raw.durationSeconds)
    || typeof raw.queueCount !== 'number' || !Number.isFinite(raw.queueCount)
    || (raw.currentTrack !== null && !isRecord(raw.currentTrack))) {
    throw new Error('Astra returned an invalid v2 playback response.')
  }

  const track = raw.currentTrack
  let currentTrack: RemoteTrackSnapshot | null = null
  if (isRecord(track)) {
    const title = toSafeString(track.title).trim()
    const artist = toSafeString(track.artist).trim()
    const album = toSafeString(track.album).trim()
    currentTrack = {
      id: toOptionalString(track.ref)
        ?? `transient:${JSON.stringify([title, artist, album, toSafeNumber(track.durationSeconds)])}`,
      title,
      artist,
      album,
      isFavorite: Boolean(track.favorite),
      artworkUrl: toOptionalString(track.artworkUrl),
    }
  }

  return {
    playbackState: raw.state,
    currentTime: toSafeNumber(raw.positionSeconds),
    duration: toSafeNumber(raw.durationSeconds),
    queueLength: Math.floor(toSafeNumber(raw.queueCount)),
    outputDeviceLabel: toOptionalString(raw.outputDeviceLabel),
    visualizerLineColor: '#38bdf8',
    currentTrack,
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : now(),
  }
}

function readV2ControlSupport(raw: unknown): boolean {
  if (!isRecord(raw) || typeof raw.apiVersion !== 'string' || !/^2(?:\.|$)/.test(raw.apiVersion)
    || !Array.isArray(raw.grantedScopes) || !raw.grantedScopes.every((scope) => typeof scope === 'string')) {
    throw new Error('Astra returned an invalid v2 capabilities response.')
  }
  if (!raw.grantedScopes.includes('observe')) {
    throw new Error('The Astra API token does not have permission to observe playback.')
  }
  return raw.grantedScopes.includes('playback-control')
}

function toRendererSnapshot(
  snapshot: RemoteNowPlayingSnapshot,
  artworkDataUrl: string | null,
): AstraNowPlayingSnapshot {
  const currentTrack = snapshot.currentTrack
  return {
    playbackState: snapshot.playbackState,
    currentTime: snapshot.currentTime,
    duration: snapshot.duration,
    queueLength: snapshot.queueLength,
    outputDeviceLabel: snapshot.outputDeviceLabel,
    visualizerLineColor: snapshot.visualizerLineColor,
    currentTrack: currentTrack
      ? {
          id: currentTrack.id,
          title: currentTrack.title,
          artist: currentTrack.artist,
          album: currentTrack.album,
          isFavorite: currentTrack.isFavorite,
          artworkDataUrl,
        } satisfies AstraTrackSnapshot
      : null,
    updatedAt: snapshot.updatedAt,
  }
}

async function readResponseError(response: Response): Promise<string> {
  try {
    const contentType = response.headers.get('content-type') ?? ''
    if (contentType.includes('application/json')) {
      const parsed: unknown = await response.json()
      const error = isRecord(parsed) ? parsed.error : null
      const errorMessage = toOptionalString(isRecord(error) ? error.message : error)
      if (errorMessage) return errorMessage
    } else {
      const text = (await response.text()).trim()
      if (text) return text
    }
  } catch {
    // Ignore parse failures.
  }

  return `Request failed with status ${response.status}.`
}

function appendBasePath(baseUrl: string, path: string): string {
  const normalizedBase = baseUrl.endsWith('/') ? `${baseUrl}` : `${baseUrl}/`
  return new URL(path.replace(/^\//, ''), normalizedBase).toString()
}

export class AstraIntegrationService {
  readonly providerId = 'astra'

  private readonly configPath: string
  private readonly secretKey: string
  private readonly secretVault: SecretVaultLike
  private readonly fetchImpl: FetchLike
  private readonly now: () => number
  private readonly setTimeoutImpl: typeof setTimeout
  private readonly clearTimeoutImpl: typeof clearTimeout
  private readonly listeners = new Set<(state: AstraIntegrationState) => void>()
  private readonly activeConsumers = new Set<number>()

  private config = createDefaultRuntimeConfig()
  private state = createDefaultState()
  private remoteSnapshot: RemoteNowPlayingSnapshot | null = null
  private currentArtworkKey: string | null = null
  private currentArtworkDataUrl: string | null = null
  private failedArtworkKey: string | null = null
  private connection: AstraConnection | null = null
  private reconnectTimer: TimerHandle | null = null
  private reconnectAttempt = 0
  private initialized = false
  private disposed = false

  constructor(options: AstraIntegrationServiceOptions) {
    this.configPath = options.configPath
    this.secretKey = options.secretKey ?? DEFAULT_ASTRA_SECRET_KEY
    this.secretVault = options.secretVault
    this.fetchImpl = options.fetchImpl ?? fetch
    this.now = options.now ?? (() => Date.now())
    this.setTimeoutImpl = options.setTimeoutImpl ?? setTimeout
    this.clearTimeoutImpl = options.clearTimeoutImpl ?? clearTimeout
  }

  async initialize(): Promise<void> {
    const { config, migrationError } = await this.loadConfigFile()
    this.initialized = true
    this.config = config
    this.state = {
      ...this.state,
      config: toPublicConfig(config),
      connectionState: 'disabled',
      lastError: migrationError,
      lastControlError: null,
      snapshot: null,
    }
    this.emitState()
    if (this.isScopeActive()) {
      await this.restartConnection()
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.cancelReconnect()
    this.abortConnection()
  }

  subscribe(listener: (state: AstraIntegrationState) => void): () => void {
    this.listeners.add(listener)
    listener(this.getState())
    return () => {
      this.listeners.delete(listener)
    }
  }

  getState(): AstraIntegrationState {
    return cloneState(this.state)
  }

  getPublicConfig(): AstraIntegrationPublicConfig {
    return { ...this.state.config }
  }

  getProviderState(): NowPlayingProviderState {
    return {
      providerId: 'astra',
      connectionState: this.state.connectionState,
      lastError: this.state.lastError,
      lastControlError: this.state.lastControlError,
      snapshot: cloneSnapshot(this.state.snapshot),
      isConfigured: this.state.config.hasToken,
      available: true,
      supportsTransportControls: this.connection?.supportsTransportControls ?? false,
    }
  }

  async setConsumerActive(consumerId: number, active: boolean): Promise<AstraIntegrationState> {
    const wasActive = this.isScopeActive()
    if (active) {
      this.activeConsumers.add(consumerId)
    } else {
      this.activeConsumers.delete(consumerId)
    }

    if (!this.initialized) {
      return this.getState()
    }

    if (wasActive !== this.isScopeActive()) {
      await this.restartConnection()
    }

    return this.getState()
  }

  async saveConfig(rawConfig: unknown): Promise<AstraIntegrationPublicConfig> {
    const configMutation = normalizeAstraIntegrationConfigMutation(rawConfig)
    let secretError: Error | null = null

    this.cancelReconnect()
    this.abortConnection()
    this.remoteSnapshot = null
    this.currentArtworkKey = null
    this.currentArtworkDataUrl = null
    this.failedArtworkKey = null
    this.config = {
      ...this.config,
      baseUrl: configMutation.baseUrl,
    }
    await this.persistConfigFile(this.config)

    try {
      if (configMutation.clearToken) {
        await this.secretVault.deleteSecret(this.secretKey)
        this.config = {
          ...this.config,
          token: '',
        }
      } else if (configMutation.token) {
        await this.secretVault.setSecret(this.secretKey, configMutation.token)
        this.config = {
          ...this.config,
          token: configMutation.token,
        }
      }
    } catch (error) {
      secretError = new Error(getErrorMessage(error, 'Prism could not save the Astra token securely.'))
    }

    this.state = {
      ...this.state,
      config: toPublicConfig(this.config),
      connectionState: this.isScopeActive() ? 'connecting' : 'disabled',
      lastError: null,
      lastControlError: null,
      snapshot: null,
    }
    this.emitState()
    await this.restartConnection()

    if (secretError) {
      throw secretError
    }

    return this.getPublicConfig()
  }

  async retry(): Promise<void> {
    await this.restartConnection()
  }

  async sendControl(command: AstraControlCommand): Promise<void> {
    if (!this.isScopeActive()) {
      const errorMessage = 'The Astra scope is not open.'
      this.state = {
        ...this.state,
        lastControlError: errorMessage,
      }
      this.emitState()
      throw new Error(errorMessage)
    }

    if (!this.config.token) {
      const errorMessage = 'An Astra API token is required before sending controls.'
      this.state = {
        ...this.state,
        lastControlError: errorMessage,
      }
      this.emitState()
      throw new Error(errorMessage)
    }

    const connection = this.connection
    try {
      if (!connection?.version || !this.isCurrentConnection(connection)) {
        throw new Error('Prism is not connected to Astra yet.')
      }
      if (!connection.supportsTransportControls) {
        throw new Error('Enable playback controls in Astra’s Local API settings to use transport controls.')
      }
      const v2 = connection.version === 'v2'
      const response = await this.fetchImpl(this.buildEndpoint(connection, v2 ? '/v2/playback/actions' : '/v1/control'), {
        method: 'POST',
        headers: this.buildAuthHeaders(connection, {
          'Content-Type': 'application/json; charset=utf-8',
        }),
        body: JSON.stringify(v2 ? { action: command } : { command }),
        signal: connection.controller.signal,
      })
      if (!response.ok) throw new Error(await readResponseError(response))
      if (!this.isCurrentConnection(connection)) return
      this.state = { ...this.state, lastControlError: null }
      this.emitState()
    } catch (error) {
      if (connection && !this.isCurrentConnection(connection)) return
      const message = getErrorMessage(error, 'Prism could not reach Astra.')
      this.state = { ...this.state, lastControlError: message }
      this.emitState()
      throw new Error(message)
    }
  }

  private emitState(): void {
    const snapshot = this.getState()
    for (const listener of this.listeners) {
      listener(snapshot)
    }
  }

  private async restartConnection(): Promise<void> {
    this.cancelReconnect()
    this.abortConnection()

    if (!this.isScopeActive() || this.disposed) {
      this.remoteSnapshot = null
      this.currentArtworkKey = null
      this.currentArtworkDataUrl = null
      this.failedArtworkKey = null
      this.state = {
        ...this.state,
        connectionState: 'disabled',
        lastError: null,
        lastControlError: null,
        snapshot: null,
      }
      this.emitState()
      return
    }

    if (!this.config.token) {
      this.state = {
        ...this.state,
        connectionState: 'error',
        lastError: 'An Astra API token is required.',
      }
      this.emitState()
      return
    }

    this.state = {
      ...this.state,
      connectionState: 'connecting',
      lastError: null,
      lastControlError: null,
      snapshot: null,
    }
    this.remoteSnapshot = null
    this.failedArtworkKey = null
    this.emitState()

    const connection: AstraConnection = {
      config: { ...this.config },
      controller: new AbortController(),
      version: null,
      supportsTransportControls: false,
    }
    this.connection = connection
    try {
      await this.detectProtocol(connection)
      if (!this.isCurrentConnection(connection)) return
      await this.fetchNowPlaying(connection)
      if (!this.isCurrentConnection(connection)) return
      void this.openEventStream(connection)
    } catch (error) {
      if (!this.isCurrentConnection(connection)) return
      this.scheduleReconnect(getErrorMessage(error, 'Prism could not read Astra now-playing state.'))
    }
  }

  private scheduleReconnect(message: string): void {
    if (!this.isScopeActive() || this.disposed) {
      return
    }

    this.abortConnection()
    this.state = {
      ...this.state,
      connectionState: 'error',
      lastError: message,
    }
    this.emitState()

    const delay = RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)] ?? 10000
    this.reconnectAttempt += 1
    this.cancelReconnect()
    this.reconnectTimer = this.setTimeoutImpl(() => {
      this.reconnectTimer = null
      void this.restartConnection()
    }, delay)
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer === null) return
    this.clearTimeoutImpl(this.reconnectTimer)
    this.reconnectTimer = null
  }

  private abortConnection(): void {
    const connection = this.connection
    this.connection = null
    connection?.controller.abort()
  }

  private isCurrentConnection(connection: AstraConnection): boolean {
    return this.connection === connection && !connection.controller.signal.aborted
      && this.isScopeActive() && !this.disposed
  }

  private async detectProtocol(connection: AstraConnection): Promise<void> {
    let url: URL
    try {
      url = new URL(connection.config.baseUrl)
    } catch {
      throw new Error('Enter a valid Astra HTTP or HTTPS API URL.')
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('Enter a valid Astra HTTP or HTTPS API URL.')
    }
    const response = await this.fetchImpl(this.buildEndpoint(connection, '/v2/capabilities'), {
      headers: this.buildAuthHeaders(connection),
      signal: connection.controller.signal,
    })
    if (!this.isCurrentConnection(connection)) return
    if (response.status === 404) {
      connection.version = 'v1'
      connection.supportsTransportControls = true
      await response.body?.cancel()
      return
    }
    if (!response.ok) throw new Error(await readResponseError(response))
    const payload: unknown = await response.json().catch(() => null)
    if (!this.isCurrentConnection(connection)) return
    connection.supportsTransportControls = readV2ControlSupport(payload)
    connection.version = 'v2'
  }

  private async fetchNowPlaying(connection: AstraConnection): Promise<void> {
    const response = await this.fetchImpl(this.buildEndpoint(connection, connection.version === 'v2' ? '/v2/playback' : '/v1/now-playing'), {
      headers: this.buildAuthHeaders(connection),
      signal: connection.controller.signal,
    }).catch((error: unknown) => {
      throw new Error(getErrorMessage(error, 'Prism could not reach Astra.'))
    })

    if (!response.ok) {
      throw new Error(await readResponseError(response))
    }

    const payload = await response.json().catch(() => null)
    if (!this.isCurrentConnection(connection)) return
    const snapshot = connection.version === 'v2'
      ? normalizeV2Snapshot(payload, this.now)
      : normalizeRemoteSnapshot(payload, this.now)
    this.applyRemoteSnapshot(snapshot)
    await this.refreshArtwork(connection, snapshot.currentTrack?.id ?? null, snapshot.currentTrack?.artworkUrl ?? null)
  }

  private async openEventStream(connection: AstraConnection): Promise<void> {
    try {
      const path = connection.version === 'v2' ? '/v2/events?topics=playback&positionIntervalMs=1000' : '/v1/events'
      const response = await this.fetchImpl(this.buildEndpoint(connection, path), {
        headers: this.buildAuthHeaders(connection, {
          Accept: 'text/event-stream',
        }),
        signal: connection.controller.signal,
      })
      if (!this.isCurrentConnection(connection)) {
        await response.body?.cancel()
        return
      }

      if (!response.ok) {
        throw new Error(await readResponseError(response))
      }

      if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
        throw new Error('Astra did not return an event stream.')
      }

      this.reconnectAttempt = 0
      this.state = {
        ...this.state,
        connectionState: 'connected',
        lastError: null,
      }
      this.emitState()

      await this.readEventStream(response.body, connection)

      if (this.isCurrentConnection(connection)) {
        this.scheduleReconnect('The Astra event stream closed unexpectedly.')
      }
    } catch (error) {
      if (!this.isCurrentConnection(connection)) {
        return
      }

      this.scheduleReconnect(getErrorMessage(error, 'Prism could not connect to the Astra event stream.'))
    }
  }

  private async readEventStream(
    stream: ReadableStream<Uint8Array>,
    connection: AstraConnection,
  ): Promise<void> {
    const reader = stream.getReader()
    const signal = connection.controller.signal
    const cancelReader = (): void => { void reader.cancel().catch(() => undefined) }
    signal.addEventListener('abort', cancelReader, { once: true })
    const decoder = new TextDecoder()
    let buffer = ''
    let eventName = 'message'
    let dataLines: string[] = []

    const flushEvent = async (): Promise<void> => {
      if (!this.isCurrentConnection(connection) || dataLines.length === 0) {
        eventName = 'message'
        return
      }

      const payload = dataLines.join('\n')
      const nextEvent = eventName
      eventName = 'message'
      dataLines = []

      const playbackEvent = connection.version === 'v2' ? 'playback' : 'now-playing'
      if (nextEvent === playbackEvent || (connection.version === 'v2' && nextEvent === 'capabilities')) {
        let parsed: unknown = null
        try {
          parsed = JSON.parse(payload)
        } catch {
          if (connection.version === 'v2') throw new Error('Astra returned an invalid v2 event.')
          return
        }

        if (nextEvent === 'capabilities') {
          connection.supportsTransportControls = readV2ControlSupport(parsed)
          this.emitState()
          return
        }
        const snapshot = connection.version === 'v2'
          ? normalizeV2Snapshot(parsed, this.now)
          : normalizeRemoteSnapshot(parsed, this.now)
        this.applyRemoteSnapshot(snapshot)
        await this.refreshArtwork(connection, snapshot.currentTrack?.id ?? null, snapshot.currentTrack?.artworkUrl ?? null)
      }
    }

    try {
      while (!signal.aborted) {
        const { value, done } = await reader.read()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        let newlineIndex = buffer.indexOf('\n')
        while (newlineIndex !== -1) {
          const line = buffer.slice(0, newlineIndex).replace(/\r$/, '')
          buffer = buffer.slice(newlineIndex + 1)

          if (line === '') {
            await flushEvent()
          } else if (line.startsWith(':')) {
            // Ignore SSE comments.
          } else if (line.startsWith('event:')) {
            eventName = line.slice(6).trim() || 'message'
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart())
          }

          newlineIndex = buffer.indexOf('\n')
        }
      }

      if (buffer.trim().length > 0) {
        const line = buffer.replace(/\r$/, '')
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart())
        }
      }

      await flushEvent()
    } finally {
      signal.removeEventListener('abort', cancelReader)
      await reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
  }

  private applyRemoteSnapshot(snapshot: RemoteNowPlayingSnapshot): void {
    this.remoteSnapshot = snapshot
    const artworkDataUrl = getArtworkKey(
      snapshot.currentTrack?.id ?? null,
      snapshot.currentTrack?.artworkUrl ?? null,
    ) === this.currentArtworkKey
      ? this.currentArtworkDataUrl
      : null

    this.state = {
      ...this.state,
      snapshot: toRendererSnapshot(snapshot, artworkDataUrl),
    }
    this.emitState()
  }

  private async refreshArtwork(connection: AstraConnection, trackId: string | null, artworkUrl: string | null): Promise<void> {
    if (!this.isCurrentConnection(connection)) return
    const artworkKey = getArtworkKey(trackId, artworkUrl)
    const remoteArtworkKey = getArtworkKey(
      this.remoteSnapshot?.currentTrack?.id ?? null,
      this.remoteSnapshot?.currentTrack?.artworkUrl ?? null,
    )

    if (!artworkKey || remoteArtworkKey !== artworkKey) {
      this.currentArtworkKey = null
      this.currentArtworkDataUrl = null
      this.failedArtworkKey = null
      return
    }

    if (this.currentArtworkKey === artworkKey && this.currentArtworkDataUrl) {
      return
    }

    if (this.failedArtworkKey === artworkKey) {
      return
    }

    this.currentArtworkKey = null
    this.currentArtworkDataUrl = null

    if (artworkUrl === null) {
      return
    }

    let response: Response | null = null
    let bytes: Buffer | null = null
    try {
      const resolvedArtworkUrl = new URL(artworkUrl, `${connection.config.baseUrl}/`).toString()
      response = await this.fetchImpl(resolvedArtworkUrl, {
        headers: this.buildAuthHeaders(connection),
        signal: connection.controller.signal,
      })
      if (response.ok) bytes = Buffer.from(await response.arrayBuffer())
    } catch {
      // Artwork failures should not interrupt playback observation.
    }
    if (!this.isCurrentConnection(connection)) return

    if (!response?.ok || !bytes) {
      this.failedArtworkKey = artworkKey
      return
    }

    const mimeType = response.headers.get('content-type') ?? 'image/png'
    const artworkDataUrl = bufferToDataUrl(bytes, mimeType)

    const remoteSnapshot = this.remoteSnapshot
    if (!remoteSnapshot || getArtworkKey(
      remoteSnapshot.currentTrack?.id ?? null,
      remoteSnapshot.currentTrack?.artworkUrl ?? null,
    ) !== artworkKey) {
      return
    }

    this.currentArtworkKey = artworkKey
    this.currentArtworkDataUrl = artworkDataUrl
    this.failedArtworkKey = null
    this.state = {
      ...this.state,
      snapshot: toRendererSnapshot(remoteSnapshot, artworkDataUrl),
    }
    this.emitState()
  }

  private buildAuthHeaders(connection: AstraConnection, extraHeaders?: Record<string, string>): HeadersInit {
    return {
      Authorization: `Bearer ${connection.config.token}`,
      ...extraHeaders,
    }
  }

  private isScopeActive(): boolean {
    return this.activeConsumers.size > 0
  }

  private buildEndpoint(connection: AstraConnection, path: string): string {
    return appendBasePath(connection.config.baseUrl, path)
  }

  private async loadConfigFile(): Promise<{
    config: PersistedAstraConfig
    migrationError: string | null
  }> {
    let persistedConfig = createDefaultRuntimeConfig()

    try {
      const raw = await readFile(this.configPath, 'utf8')
      persistedConfig = normalizeAstraIntegrationConfig(JSON.parse(raw))
    } catch {
      persistedConfig = createDefaultRuntimeConfig()
    }

    let token = ''
    let migrationError: string | null = null

    if (persistedConfig.token) {
      try {
        await this.secretVault.setSecret(this.secretKey, persistedConfig.token)
        token = persistedConfig.token
      } catch (error) {
        migrationError = getErrorMessage(error, 'Prism could not migrate the Astra token into secure storage.')
      }

      persistedConfig = {
        ...persistedConfig,
        token: '',
      }
      await this.persistConfigFile(persistedConfig)
    } else {
      try {
        token = await this.secretVault.getSecret(this.secretKey) ?? ''
      } catch (error) {
        migrationError = getErrorMessage(error, 'Prism could not read the stored Astra token.')
      }
    }

    return {
      config: {
        baseUrl: persistedConfig.baseUrl,
        token,
      },
      migrationError,
    }
  }

  private async persistConfigFile(config: PersistedAstraConfig): Promise<void> {
    await mkdir(dirname(this.configPath), { recursive: true })
    await writeFile(this.configPath, `${JSON.stringify({ baseUrl: config.baseUrl }, null, 2)}\n`, 'utf8')
  }
}
