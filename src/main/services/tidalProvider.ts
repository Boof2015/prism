import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import type { NowPlayingControlCommand, NowPlayingProviderState, NowPlayingSnapshot } from '../../types/nowPlaying'
import type { NativeWindowsMediaAPI } from '../../types/nativeWindowsMedia'
import type { NowPlayingProviderService } from './nowPlayingProvider'
import {
  buildLinuxCommandArgs, buildLinuxListNamesArgs, buildLinuxPropertiesArgs,
  extractGdbusInt64Variant, extractGdbusObjectPathVariant, extractGdbusStringArrayVariant,
  extractGdbusStringVariant, parseLinuxBusNames,
} from './localMediaMpris'

export { MAC_MEDIA_STATUS_SCRIPT as TIDAL_MAC_STATUS_SCRIPT } from './localMedia'
import {
  MAC_MEDIA_STATUS_SCRIPT as TIDAL_MAC_STATUS_SCRIPT, LocalMediaArtwork,
  string, number, errorMessage, isMissingSession, dataArtwork, createLocalSnapshot,
  parseMacMediaPayload, macSnapshot,
} from './localMedia'

const execFileAsync = promisify(execFile)
const COMMAND_TIMEOUT_MS = 5000
const TIDAL_BUNDLE_ID = 'com.tidal.desktop'
type CommandRunner = (command: string, args: string[], signal: AbortSignal) => Promise<string>

interface TidalProviderOptions {
  platform?: NodeJS.Platform
  now?: () => number
  commandRunner?: CommandRunner
  accessImpl?: typeof access
  appPathCandidates?: string[]
  fetchImpl?: typeof fetch
  windowsMediaApi?: NativeWindowsMediaAPI | null
}

function isTidalIdentity(value: string): boolean {
  return /^(tidal|tidal[- ]hi[- ]?fi|com\.mastermindzh\.tidal-hifi)(?:\.desktop)?$/i.test(value)
}
export function isTidalWindowsSession(sourceId: string): boolean {
  return /^(com\.squirrel\.tidal\.tidal|tidal(?:\.exe)?|com\.tidal\.desktop)$/i.test(sourceId)
    || /^TIDALMusicAS\.TIDAL_[a-z0-9]+!TIDAL$/i.test(sourceId)
}
const snapshot = (fields: Parameters<typeof createLocalSnapshot>[0], now: number) => createLocalSnapshot(fields, now, 'tidal')

export function parseTidalMacStatus(output: string, now: number): NowPlayingSnapshot | null {
  const data = parseMacMediaPayload(output)
  if (!data || (data.bundleIdentifier !== TIDAL_BUNDLE_ID && data.parentApplicationBundleIdentifier !== TIDAL_BUNDLE_ID)) return null
  return macSnapshot(data, now, 'tidal')
}

export class TidalProvider implements NowPlayingProviderService<'tidal'> {
  readonly providerId = 'tidal'
  private readonly platform: NodeJS.Platform
  private readonly now: () => number
  private readonly run: CommandRunner
  private readonly options: TidalProviderOptions
  private readonly listeners = new Set<() => void>()
  private readonly consumers = new Set<number>()
  private readonly lifetime = new AbortController()
  private poll: AbortController | null = null
  private chain: Promise<unknown> = Promise.resolve()
  private initialization: Promise<void> | null = null
  private selectedBus: string | null = null
  private readonly artwork: LocalMediaArtwork
  private state: NowPlayingProviderState = {
    providerId: 'tidal', connectionState: 'unavailable', available: false, isConfigured: false,
    supportsTransportControls: false, snapshot: null, lastError: null, lastControlError: null,
  }

  constructor(options: TidalProviderOptions = {}) {
    this.options = options
    this.platform = options.platform ?? process.platform
    this.now = options.now ?? Date.now
    this.artwork = new LocalMediaArtwork(this.now, options.fetchImpl)
    this.run = options.commandRunner ?? (async (command, args, signal) => {
      const { stdout } = await execFileAsync(command, args, {
        signal, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 6 * 1024 * 1024,
      })
      return stdout.trim()
    })
  }

  getPublicConfig(): Record<string, never> { return {} }
  getProviderState(): NowPlayingProviderState { return structuredClone(this.state) }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  private publish(update: Partial<NowPlayingProviderState>, signal = this.lifetime.signal): void {
    if (signal.aborted || this.lifetime.signal.aborted) return
    this.state = { ...this.state, ...update }
    for (const listener of this.listeners) listener()
  }
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.catch(() => undefined).then(work)
    this.chain = next
    return next
  }
  initialize(): Promise<void> {
    this.initialization ??= this.enqueue(() => this.probe()).then(() => { this.startPolling() })
    return this.initialization
  }
  async dispose(): Promise<void> {
    this.lifetime.abort()
    this.stopPolling()
    this.listeners.clear()
    this.consumers.clear()
    await this.chain.catch(() => undefined)
  }
  async saveConfig(): Promise<void> { throw new Error('TIDAL does not require configuration.') }
  async setConsumerActive(consumerId: number, active: boolean): Promise<void> {
    if (this.lifetime.signal.aborted) return
    if (active) this.consumers.add(consumerId)
    else this.consumers.delete(consumerId)
    if (!this.consumers.size) {
      this.stopPolling()
      this.selectedBus = null
      this.artwork.clear()
      this.publish({ snapshot: null, connectionState: this.state.available ? 'disabled' : 'unavailable' })
    } else if (this.initialization) {
      await this.initialization
      this.startPolling()
    }
  }
  async retry(): Promise<void> {
    if (this.lifetime.signal.aborted) return
    await this.initialize()
    this.stopPolling()
    await this.enqueue(() => this.probe())
    if (!this.state.available) throw new Error(this.state.lastError ?? 'TIDAL integration is unavailable.')
    this.artwork.clear()
    const refresh = this.startPolling()
    await refresh
  }
  private async probe(): Promise<void> {
    const signal = this.lifetime.signal
    signal.throwIfAborted()
    try {
      if (this.platform === 'darwin') {
        const candidates = this.options.appPathCandidates ?? ['/Applications/TIDAL.app', join(homedir(), 'Applications/TIDAL.app')]
        const installed = await Promise.all(candidates.map(path => (this.options.accessImpl ?? access)(path).then(() => true, () => false)))
        if (!installed.some(Boolean)) throw new Error('Install TIDAL.app, then click Retry to enable local track information.')
        parseTidalMacStatus(await this.run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', TIDAL_MAC_STATUS_SCRIPT], signal), this.now())
      } else if (this.platform === 'linux') {
        await this.run('gdbus', buildLinuxListNamesArgs(), signal)
      } else if (this.platform === 'win32') {
        const api = this.options.windowsMediaApi
        if (!api?.getTidalPlaybackState || !api.sendTidalControl) throw new Error('TIDAL Windows media integration is missing. Rebuild or update Prism, then click Retry.')
        const support = api.getSupport()
        if (!support.available) throw new Error(support.reason ?? 'Windows system media controls are unavailable. Click Retry after restoring access.')
      } else {
        throw new Error('Local TIDAL integration is supported on macOS, Windows, and Linux.')
      }
      this.publish({ available: true, isConfigured: true, supportsTransportControls: this.platform !== 'darwin',
        connectionState: 'disabled', snapshot: null, lastError: null, lastControlError: null }, signal)
    } catch (error) {
      this.publish({ available: false, isConfigured: false, supportsTransportControls: false,
        connectionState: 'unavailable', snapshot: null, lastError: this.describeError(error) }, signal)
    }
  }
  private describeError(error: unknown): string {
    const message = errorMessage(error)
    if (this.platform === 'darwin') return `TIDAL track information is unavailable. ${message} Retry after checking TIDAL and macOS compatibility.`
    if (this.platform === 'linux') return `Could not access TIDAL through the Linux session media bus. ${message} Check gdbus and your client's MPRIS support, then click Retry.`
    return message
  }
  private stopPolling(): void {
    this.poll?.abort()
    this.poll = null
  }
  private startPolling(): Promise<void> | undefined {
    if (this.poll || !this.consumers.size || !this.state.available || this.lifetime.signal.aborted) return
    const controller = new AbortController()
    this.poll = controller
    this.publish({ connectionState: 'connecting' }, controller.signal)
    const first = this.enqueue(() => this.refresh(controller.signal))
    void (async () => {
      await first
      while (!controller.signal.aborted && this.state.available) {
        await delay(this.state.snapshot?.playbackState === 'playing' ? 1500 : 5000, undefined, { signal: controller.signal })
        await this.enqueue(() => this.refresh(controller.signal))
      }
    })().catch(() => undefined).finally(() => { if (this.poll === controller) this.poll = null })
    return first
  }
  private async refresh(signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.lifetime.signal.aborted) return
    try {
      const { state, artworkUrl } = await this.readSnapshot(signal)
      if (!state) this.artwork.clear()
      if (state?.currentTrack && artworkUrl) {
        state.currentTrack.artworkDataUrl = this.artwork.cached(`${state.currentTrack.id}\n${artworkUrl}`)
      }
      this.publish({ snapshot: state, connectionState: state ? 'connected' : 'disabled', lastError: null }, signal)
      if (state?.currentTrack && artworkUrl && !signal.aborted) {
        const artwork = await this.artwork.read(`${state.currentTrack.id}\n${artworkUrl}`, artworkUrl, signal)
        if (artwork) this.publish({ snapshot: { ...state, currentTrack: { ...state.currentTrack, artworkDataUrl: artwork } } }, signal)
      }
    } catch (error) {
      if (signal.aborted || this.lifetime.signal.aborted) return
      this.selectedBus = null
      this.artwork.clear()
      const unavailable = this.platform === 'darwin' && /(?:TIDAL|LOCAL)_MEDIA_UNAVAILABLE|selector|not a function/i.test(errorMessage(error))
      this.publish({ snapshot: null, connectionState: unavailable ? 'unavailable' : 'error', lastError: this.describeError(error),
        ...(unavailable ? { available: false, isConfigured: false, supportsTransportControls: false } : {}) }, signal)
    }
  }
  private async readSnapshot(signal: AbortSignal): Promise<{ state: NowPlayingSnapshot | null; artworkUrl?: string }> {
    if (this.platform === 'darwin') {
      return { state: parseTidalMacStatus(await this.run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', TIDAL_MAC_STATUS_SCRIPT], signal), this.now()) }
    }
    if (this.platform === 'win32') {
      const data = this.options.windowsMediaApi!.getTidalPlaybackState!()
      if (!data || !isTidalWindowsSession(data.sourceAppUserModelId)) return { state: null }
      const status = string(data.playbackStatus).toLowerCase()
      return { state: snapshot({ ...data, id: `${data.sourceAppUserModelId}\n${data.title}\n${data.artist}\n${data.album}`,
        playbackState: status === 'playing' ? 'playing' : status === 'paused' ? 'paused' : 'stopped',
        duration: number(data.durationMs) / 1000, currentTime: number(data.positionMs) / 1000,
        artworkDataUrl: dataArtwork(data.artworkDataUrl) }, this.now()) }
    }
    const names = parseLinuxBusNames(await this.run('gdbus', buildLinuxListNamesArgs(), signal))
      .filter(name => name.startsWith('org.mpris.MediaPlayer2.')).sort()
    const candidates: { bus: string; state: NowPlayingSnapshot | null; artworkUrl: string }[] = []
    for (const bus of names) {
      signal.throwIfAborted()
      let identified = false
      try {
        const identity = await this.run('gdbus', buildLinuxPropertiesArgs(bus, 'org.mpris.MediaPlayer2'), signal)
        if (!this.matchesLinuxIdentity(identity)) continue
        identified = true
        const data = await this.run('gdbus', buildLinuxPropertiesArgs(bus), signal)
        const status = extractGdbusStringVariant(data, 'PlaybackStatus')
        candidates.push({ bus, artworkUrl: extractGdbusStringVariant(data, 'mpris:artUrl'), state: snapshot({
          title: extractGdbusStringVariant(data, 'xesam:title'), artist: extractGdbusStringArrayVariant(data, 'xesam:artist').join(', '),
          album: extractGdbusStringVariant(data, 'xesam:album'),
          id: `${bus}\n${extractGdbusObjectPathVariant(data, 'mpris:trackid')}\n${extractGdbusStringVariant(data, 'xesam:title')}\n${extractGdbusStringArrayVariant(data, 'xesam:artist').join(', ')}\n${extractGdbusStringVariant(data, 'xesam:album')}`,
          playbackState: status === 'Playing' ? 'playing' : status === 'Paused' ? 'paused' : 'stopped',
          duration: extractGdbusInt64Variant(data, 'mpris:length') / 1_000_000,
          currentTime: extractGdbusInt64Variant(data, 'Position') / 1_000_000,
        }, this.now()) })
      } catch (error) {
        if (signal.aborted) throw error
        if ((identified || bus === this.selectedBus) && !isMissingSession(error)) throw error
        // Unrelated or disappearing media clients must not break TIDAL discovery.
      }
    }
    candidates.sort((a, b) => Number(b.state?.playbackState === 'playing') - Number(a.state?.playbackState === 'playing')
      || Number(b.bus === this.selectedBus) - Number(a.bus === this.selectedBus))
    const selected = candidates.find(candidate => candidate.state) ?? candidates[0]
    if (!signal.aborted) this.selectedBus = selected?.bus ?? null
    return selected ?? { state: null }
  }
  private matchesLinuxIdentity(output: string): boolean {
    return isTidalIdentity(extractGdbusStringVariant(output, 'Identity'))
      || isTidalIdentity(extractGdbusStringVariant(output, 'DesktopEntry'))
  }
  async sendControl(command: NowPlayingControlCommand): Promise<void> {
    return this.enqueue(async () => {
      const signal = this.lifetime.signal
      signal.throwIfAborted()
      try {
        if (!['play', 'pause', 'next', 'previous'].includes(command)) throw new Error('Unsupported TIDAL control command.')
        if (!this.state.supportsTransportControls) throw new Error('TIDAL transport controls are unavailable on this platform. Use the TIDAL app.')
        if (this.platform === 'linux') {
          const bus = this.selectedBus
          if (!bus) throw new Error('No active TIDAL media session. Start playback in TIDAL, then click Retry.')
          const identity = await this.run('gdbus', buildLinuxPropertiesArgs(bus, 'org.mpris.MediaPlayer2'), signal)
          if (!this.matchesLinuxIdentity(identity)) throw new Error('The selected media session no longer belongs to TIDAL.')
          await this.run('gdbus', buildLinuxCommandArgs(bus, command), signal)
        } else {
          if (!this.options.windowsMediaApi!.sendTidalControl!(command)) throw new Error('TIDAL did not accept the playback command.')
        }
        this.publish({ lastControlError: null }, signal)
      } catch (error) {
        this.publish({ lastControlError: errorMessage(error) }, signal)
        throw error
      }
    }).then(async () => { if (this.poll) await this.enqueue(() => this.refresh(this.poll?.signal ?? this.lifetime.signal)) })
  }
}
