import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import type { NowPlayingControlCommand, NowPlayingProviderState, NowPlayingSnapshot } from '../../types/nowPlaying'
import type { NativeWindowsMediaAPI } from '../../types/nativeWindowsMedia'
import type { NowPlayingProviderService } from './nowPlayingProvider'
import {
  MAC_MEDIA_STATUS_SCRIPT, LocalMediaArtwork, createLocalSnapshot, macSnapshot, parseMacMediaPayload,
  string, number, errorMessage, dataArtwork,
} from './localMedia'
import { isDedicatedMediaIdentity } from './localMediaIdentity'
import {
  buildLinuxCommandArgs, buildLinuxListNamesArgs, buildLinuxNameOwnerArgs, buildLinuxPropertiesArgs,
  extractGdbusBooleanVariant, extractGdbusInt64Variant, extractGdbusObjectPathVariant,
  extractGdbusStringArrayVariant, extractGdbusStringVariant, parseLinuxBusNames,
} from './localMediaMpris'

const execFileAsync = promisify(execFile)
const COMMANDS: NowPlayingControlCommand[] = ['play', 'pause', 'next', 'previous']
interface GenericMediaProviderOptions {
  platform?: NodeJS.Platform
  now?: () => number
  commandRunner?: (command: string, args: string[], signal: AbortSignal) => Promise<string>
  fetchImpl?: typeof fetch
  windowsMediaApi?: NativeWindowsMediaAPI | null
}
interface MediaSession {
  id: string
  bus?: string
  sourceApp: { id: string; name: string }
  controls: NowPlayingControlCommand[]
  snapshot: NowPlayingSnapshot
  artworkUrl?: string
}

function linuxControls(data: string): NowPlayingControlCommand[] {
  if (!extractGdbusBooleanVariant(data, 'CanControl')) return []
  const properties = { play: 'CanPlay', pause: 'CanPause', next: 'CanGoNext', previous: 'CanGoPrevious' }
  return COMMANDS.filter(command => extractGdbusBooleanVariant(data, properties[command]))
}

export class GenericMediaProvider implements NowPlayingProviderService<'generic'> {
  readonly providerId = 'generic'
  private readonly platform: NodeJS.Platform
  private readonly now: () => number
  private readonly run: NonNullable<GenericMediaProviderOptions['commandRunner']>
  private readonly artwork: LocalMediaArtwork
  private readonly listeners = new Set<() => void>()
  private readonly consumers = new Set<number>()
  private readonly lifetime = new AbortController()
  private poll: AbortController | null = null
  private chain: Promise<unknown> = Promise.resolve()
  private initialization: Promise<void> | null = null
  private selected: MediaSession | null = null
  private state: NowPlayingProviderState = {
    providerId: 'generic', connectionState: 'unavailable', available: false, isConfigured: false,
    supportsTransportControls: false, supportedControls: [], sourceApp: null,
    snapshot: null, lastError: null, lastControlError: null,
  }

  constructor(private readonly options: GenericMediaProviderOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.now = options.now ?? Date.now
    this.artwork = new LocalMediaArtwork(this.now, options.fetchImpl)
    this.run = options.commandRunner ?? (async (command, args, signal) => {
      const { stdout } = await execFileAsync(command, args, { signal, timeout: 5000, maxBuffer: 6 * 1024 * 1024 })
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
    this.clearSession()
    this.state = { ...this.state, snapshot: null, sourceApp: null, supportedControls: [], supportsTransportControls: false }
    this.listeners.clear()
    this.consumers.clear()
    await this.chain.catch(() => undefined)
  }
  async saveConfig(): Promise<void> { throw new Error('Other players does not require configuration.') }
  async setConsumerActive(consumerId: number, active: boolean): Promise<void> {
    if (this.lifetime.signal.aborted) return
    if (active) this.consumers.add(consumerId)
    else this.consumers.delete(consumerId)
    if (!this.consumers.size) {
      this.stopPolling()
      this.clearSession()
      this.publish({ snapshot: null, sourceApp: null, supportedControls: [], supportsTransportControls: false,
        lastControlError: null, connectionState: this.state.available ? 'disabled' : 'unavailable' })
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
    if (!this.state.available) throw new Error(this.state.lastError ?? 'System media information is unavailable.')
    await this.startPolling()
  }
  private clearSession(): void {
    this.selected = null
    this.artwork.clear()
  }
  private async probe(): Promise<void> {
    const signal = this.lifetime.signal
    signal.throwIfAborted()
    try {
      if (this.platform === 'darwin') {
        parseMacMediaPayload(await this.run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_MEDIA_STATUS_SCRIPT], signal))
      } else if (this.platform === 'linux') {
        await this.run('gdbus', buildLinuxListNamesArgs(), signal)
      } else if (this.platform === 'win32') {
        const api = this.options.windowsMediaApi
        if (!api?.getGenericPlaybackState || !api.sendGenericControl) {
          throw new Error('Other players Windows integration is missing. Rebuild or update Prism, then click Retry.')
        }
        const support = api.getSupport()
        if (!support.available) throw new Error(support.reason ?? 'Windows system media controls are unavailable.')
      } else throw new Error('Other players is supported on macOS, Windows, and Linux.')
      this.publish({ available: true, isConfigured: true, connectionState: 'disabled',
        snapshot: null, sourceApp: null, supportedControls: [], supportsTransportControls: false,
        lastError: null, lastControlError: null }, signal)
    } catch (error) {
      this.clearSession()
      this.publish({ available: false, isConfigured: false, connectionState: 'unavailable',
        snapshot: null, sourceApp: null, supportedControls: [], supportsTransportControls: false,
        lastError: this.describeError(error) }, signal)
    }
  }
  private describeError(error: unknown): string {
    const message = errorMessage(error)
    if (this.platform === 'darwin') return `System track information is unavailable. ${message} Check macOS compatibility, then click Retry.`
    if (this.platform === 'linux') return `Could not access system media information. ${message} Check gdbus and desktop session bus access, then click Retry.`
    return message
  }
  private stopPolling(): void { this.poll?.abort(); this.poll = null }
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
      const session = await this.readSession(signal)
      if (signal.aborted || this.lifetime.signal.aborted) return
      const changed = this.selected?.id !== session?.id
      this.selected = session
      if (!session) this.artwork.clear()
      const snapshot = session?.snapshot ?? null
      const key = `${snapshot?.currentTrack?.id}\n${session?.artworkUrl}`
      if (snapshot?.currentTrack && session?.artworkUrl) snapshot.currentTrack.artworkDataUrl = this.artwork.cached(key)
      this.publish({ snapshot, sourceApp: session?.sourceApp ?? null, supportedControls: session?.controls ?? [],
        supportsTransportControls: Boolean(session?.controls.length), connectionState: session ? 'connected' : 'disabled',
        lastError: null, ...(changed ? { lastControlError: null } : {}) }, signal)
      if (snapshot?.currentTrack && session?.artworkUrl) {
        const artwork = await this.artwork.read(key, session.artworkUrl, signal)
        if (artwork) this.publish({ snapshot: { ...snapshot, currentTrack: { ...snapshot.currentTrack, artworkDataUrl: artwork } } }, signal)
      }
    } catch (error) {
      if (signal.aborted || this.lifetime.signal.aborted) return
      this.clearSession()
      const unavailable = this.platform === 'darwin' && /LOCAL_MEDIA_UNAVAILABLE|selector|not a function/i.test(errorMessage(error))
      this.publish({ snapshot: null, sourceApp: null, supportedControls: [], supportsTransportControls: false,
        connectionState: unavailable ? 'unavailable' : 'error', lastError: this.describeError(error),
        ...(unavailable ? { available: false, isConfigured: false } : {}) }, signal)
    }
  }
  private async readSession(signal: AbortSignal): Promise<MediaSession | null> {
    if (this.platform === 'darwin') {
      const data = parseMacMediaPayload(await this.run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_MEDIA_STATUS_SCRIPT], signal))
      if (!data || [data.bundleIdentifier, data.parentApplicationBundleIdentifier].some(id => isDedicatedMediaIdentity(string(id)))) return null
      const id = string(data.parentApplicationBundleIdentifier) || string(data.bundleIdentifier)
      if (!id) return null
      const snapshot = macSnapshot(data, this.now(), `generic:${id}`)
      return snapshot ? { id, snapshot, sourceApp: { id, name: string(data.appName) || id }, controls: [] } : null
    }
    if (this.platform === 'win32') {
      const data = this.options.windowsMediaApi!.getGenericPlaybackState!()
      if (!data || !data.sessionId || isDedicatedMediaIdentity(data.sourceAppUserModelId)) return null
      const status = string(data.playbackStatus).toLowerCase()
      const snapshot = createLocalSnapshot({ ...data,
        playbackState: status === 'playing' ? 'playing' : status === 'paused' ? 'paused' : 'stopped',
        duration: number(data.durationMs) / 1000, currentTime: number(data.positionMs) / 1000,
        artworkDataUrl: dataArtwork(data.artworkDataUrl),
      }, this.now(), `generic:${data.sessionId}`)
      return snapshot ? { id: data.sessionId, snapshot,
        sourceApp: { id: data.sourceAppUserModelId, name: data.sourceAppName || data.sourceAppUserModelId },
        controls: COMMANDS.filter(command => data.supportedControls?.includes(command)) } : null
    }
    const names = parseLinuxBusNames(await this.run('gdbus', buildLinuxListNamesArgs(), signal))
      .filter(name => name.startsWith('org.mpris.MediaPlayer2.') && !isDedicatedMediaIdentity(name)).sort()
    const candidates: MediaSession[] = []
    for (const bus of names) {
      signal.throwIfAborted()
      try {
        const owner = await this.linuxOwner(bus, signal)
        const identity = await this.run('gdbus', buildLinuxPropertiesArgs(owner, 'org.mpris.MediaPlayer2'), signal)
        const name = extractGdbusStringVariant(identity, 'Identity')
        const desktop = extractGdbusStringVariant(identity, 'DesktopEntry')
        if ([name, desktop].some(isDedicatedMediaIdentity)) continue
        const data = await this.run('gdbus', buildLinuxPropertiesArgs(owner), signal)
        const status = extractGdbusStringVariant(data, 'PlaybackStatus')
        const title = extractGdbusStringVariant(data, 'xesam:title')
        const artist = extractGdbusStringArrayVariant(data, 'xesam:artist').join(', ')
        const album = extractGdbusStringVariant(data, 'xesam:album')
        const snapshot = createLocalSnapshot({ title, artist, album,
          id: `${extractGdbusObjectPathVariant(data, 'mpris:trackid')}\n${title}\n${artist}\n${album}`,
          playbackState: status === 'Playing' ? 'playing' : status === 'Paused' ? 'paused' : 'stopped',
          duration: extractGdbusInt64Variant(data, 'mpris:length') / 1_000_000,
          currentTime: extractGdbusInt64Variant(data, 'Position') / 1_000_000,
        }, this.now(), `generic:${bus}:${owner}`)
        if (snapshot) candidates.push({ id: `${bus}\n${owner}`, bus, snapshot,
          sourceApp: { id: desktop || bus, name: name || desktop || bus.slice('org.mpris.MediaPlayer2.'.length) },
          controls: linuxControls(data), artworkUrl: extractGdbusStringVariant(data, 'mpris:artUrl') })
      } catch (error) {
        if (signal.aborted) throw error
        // One broken or disappearing player must not prevent discovering the others.
      }
    }
    candidates.sort((a, b) => Number(b.snapshot.playbackState === 'playing') - Number(a.snapshot.playbackState === 'playing')
      || Number(b.id === this.selected?.id) - Number(a.id === this.selected?.id))
    return candidates[0] ?? null
  }
  private async linuxOwner(bus: string, signal: AbortSignal): Promise<string> {
    const owner = parseLinuxBusNames(await this.run('gdbus', buildLinuxNameOwnerArgs(bus), signal))[0]
    if (!owner?.startsWith(':')) throw new Error('Media session has disappeared.')
    return owner
  }
  async sendControl(command: NowPlayingControlCommand): Promise<void> {
    const target = this.selected
    const signal = this.poll?.signal ?? this.lifetime.signal
    return this.enqueue(async () => {
      signal.throwIfAborted()
      this.lifetime.signal.throwIfAborted()
      try {
        if (!target || target.id !== this.selected?.id || !this.consumers.size) throw new Error('The selected media session has changed. Try again.')
        if (!target.controls.includes(command)) throw new Error('This player does not support that playback command.')
        if (this.platform === 'linux') {
          const owner = await this.linuxOwner(target.bus!, signal)
          if (target.id !== `${target.bus}\n${owner}`) throw new Error('The selected media session has disappeared.')
          const identity = await this.run('gdbus', buildLinuxPropertiesArgs(owner, 'org.mpris.MediaPlayer2'), signal)
          if (['Identity', 'DesktopEntry'].some(key => isDedicatedMediaIdentity(extractGdbusStringVariant(identity, key)))) {
            throw new Error('The selected media session now belongs to a dedicated provider.')
          }
          const data = await this.run('gdbus', buildLinuxPropertiesArgs(owner), signal)
          if (!linuxControls(data).includes(command)) throw new Error('This player no longer supports that playback command.')
          await this.run('gdbus', buildLinuxCommandArgs(owner, command), signal)
        } else if (this.platform === 'win32') {
          if (!this.options.windowsMediaApi!.sendGenericControl!(target.id, command)) throw new Error('The player did not accept the playback command.')
        } else throw new Error('Playback controls are unavailable on this platform.')
        this.publish({ lastControlError: null }, signal)
      } catch (error) {
        this.publish({ lastControlError: errorMessage(error) }, signal)
        throw error
      }
    }).finally(async () => { if (!signal.aborted && this.poll) await this.enqueue(() => this.refresh(signal)) })
  }
}
