import { open } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { NowPlayingSnapshot } from '../../types/nowPlaying'

const MAX_ARTWORK_BYTES = 4 * 1024 * 1024
const COMMAND_TIMEOUT_MS = 5000

// Executed by the system JXA host, without loading any bundled framework or helper.
// Keep reads optional: MediaRemote is private and fields vary by app and OS version.
export const MAC_MEDIA_STATUS_SCRIPT = `
ObjC.import('Foundation');
ObjC.import('AppKit');
function optional(read, fallback) {
  try { var value = read(); return value == null ? fallback : value; } catch (_) { return fallback; }
}
function run() {
  var framework = $.NSBundle.bundleWithPath('/System/Library/PrivateFrameworks/MediaRemote.framework');
  if (!framework.load) throw new Error('LOCAL_MEDIA_UNAVAILABLE: macOS media information cannot be loaded.');
  var request = $.NSClassFromString('MRNowPlayingRequest');
  if (!request || !request.respondsToSelector('localNowPlayingItem') ||
      !request.respondsToSelector('localNowPlayingPlayerPath') || !request.respondsToSelector('localIsPlaying')) {
    throw new Error('LOCAL_MEDIA_UNAVAILABLE: This macOS version does not expose local media information.');
  }
  var item = request.localNowPlayingItem;
  if (!item || !item.js) return 'null';
  var client = request.localNowPlayingPlayerPath.client;
  var bundleIdentifier = optional(function () { return ObjC.unwrap(client.bundleIdentifier); }, '');
  var parentApplicationBundleIdentifier = optional(function () { return ObjC.unwrap(client.parentApplicationBundleIdentifier); }, '');
  var info = item.nowPlayingInfo;
  function field(name) { return optional(function () { return ObjC.unwrap(info.objectForKey('kMRMediaRemoteNowPlayingInfo' + name)); }, null); }
  var timestampMs = optional(function () { return Number(info.objectForKey('kMRMediaRemoteNowPlayingInfoTimestamp').timeIntervalSince1970) * 1000; }, null);
  var artworkData = optional(function () {
    var data = info.objectForKey('kMRMediaRemoteNowPlayingInfoArtworkData');
    return data.length > 0 && data.length <= 4194304 ? ObjC.unwrap(data.base64EncodedStringWithOptions(0)) : null;
  }, null);
  return JSON.stringify({
    bundleIdentifier: bundleIdentifier, parentApplicationBundleIdentifier: parentApplicationBundleIdentifier,
    appName: optional(function () {
      var apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(parentApplicationBundleIdentifier || bundleIdentifier);
      return apps.count ? ObjC.unwrap(apps.objectAtIndex(0).localizedName) : '';
    }, ''),
    title: field('Title'), artist: field('Artist'), album: field('Album'),
    id: field('ContentItemIdentifier'), playing: !!request.localIsPlaying,
    duration: field('Duration'), elapsedTime: field('ElapsedTime'), timestampMs: timestampMs,
    artworkData: artworkData, artworkMimeType: field('ArtworkMIMEType')
  });
}
`

export function string(value: unknown): string { return typeof value === 'string' ? value.trim() : '' }
export function number(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0
}
export function errorMessage(error: unknown): string {
  if (error && typeof error === 'object') {
    const details = error as { killed?: boolean; stderr?: string }
    if (details.killed) return 'The local media query timed out.'
    if (details.stderr?.trim()) return details.stderr.trim()
  }
  return error instanceof Error ? error.message : String(error)
}
export function isMissingSession(error: unknown): boolean {
  return /ServiceUnknown|NameHasNoOwner|UnknownObject|was not provided by any .service/i.test(errorMessage(error))
}
export function dataArtwork(value: unknown): string | null {
  const data = string(value)
  return data.length <= MAX_ARTWORK_BYTES * 4 / 3 + 100
    && /^data:image\/(png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=]+$/i.test(data) ? data : null
}
export function createLocalSnapshot(fields: {
  title: unknown; artist?: unknown; album?: unknown; id?: unknown
  playbackState: NowPlayingSnapshot['playbackState']; currentTime: number; duration: number
  artworkDataUrl?: string | null
}, now: number, namespace: string): NowPlayingSnapshot | null {
  const title = string(fields.title)
  if (!title) return null
  const artist = string(fields.artist)
  const album = string(fields.album)
  return {
    playbackState: fields.playbackState,
    currentTime: fields.duration > 0 ? Math.min(fields.currentTime, fields.duration) : fields.currentTime,
    duration: fields.duration, updatedAt: now, queueLength: 0, outputDeviceLabel: null,
    visualizerLineColor: '#f4f6f8',
    currentTrack: {
      id: `${namespace}:${string(fields.id) || `${title}\n${artist}\n${album}`}`,
      title, artist, album, isFavorite: false, artworkDataUrl: fields.artworkDataUrl ?? null,
    },
  }
}

export function parseMacMediaPayload(output: string): Record<string, unknown> | null {
  const raw: unknown = JSON.parse(output)
  if (raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid macOS media response.')
  return raw as Record<string, unknown>
}

export function macSnapshot(data: Record<string, unknown>, now: number, namespace: string): NowPlayingSnapshot | null {
  const elapsed = number(data.elapsedTime)
  const timestamp = number(data.timestampMs)
  // Without a reported position there is nothing to extrapolate.
  const advance = data.playing === true && typeof data.elapsedTime === 'number' && timestamp > 0
    ? Math.max(0, now - timestamp) / 1000 : 0
  return createLocalSnapshot({
    ...data, title: data.title, playbackState: data.playing === true ? 'playing' : 'paused',
    currentTime: elapsed + advance, duration: number(data.duration),
    artworkDataUrl: dataArtwork(`data:${string(data.artworkMimeType)};base64,${string(data.artworkData)}`),
  }, now, namespace)
}
export class LocalMediaArtwork {
  private cache: { key: string; data: string | null; retryAt: number } | null = null
  constructor(private readonly now: () => number, private readonly fetchImpl: typeof fetch = fetch) {}
  clear(): void { this.cache = null }
  cached(key: string): string | null { return this.cache?.key === key ? this.cache.data : null }
  async read(key: string, url: string, signal: AbortSignal): Promise<string | null> {
    if (this.cache?.key === key && this.cache.retryAt > this.now()) return this.cache.data
    let data: string | null = null
    try {
      const parsed = new URL(url)
      const artworkSignal = AbortSignal.any([signal, AbortSignal.timeout(COMMAND_TIMEOUT_MS)])
      if (parsed.protocol === 'file:' && !parsed.host) {
        const handle = await open(fileURLToPath(parsed), 'r')
        try {
          artworkSignal.throwIfAborted()
          const info = await handle.stat()
          if (info.isFile() && info.size > 0 && info.size <= MAX_ARTWORK_BYTES) {
            const buffer = Buffer.alloc(info.size)
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
            const mime = /\.png$/i.test(parsed.pathname) ? 'image/png' : /\.webp$/i.test(parsed.pathname) ? 'image/webp' : 'image/jpeg'
            data = bytesRead ? `data:${mime};base64,${buffer.subarray(0, bytesRead).toString('base64')}` : null
          }
        } finally { await handle.close() }
      } else if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        const response = await this.fetchImpl(url, { signal: artworkSignal })
        const mime = response.headers.get('content-type')?.split(';')[0].trim() ?? ''
        if (response.ok && /^image\/(png|jpeg|jpg|webp|gif)$/i.test(mime) && response.body) {
          const reader = response.body.getReader()
          const chunks: Uint8Array[] = []
          let total = 0
          try {
            while (true) {
              const next = await reader.read()
              if (next.done) break
              total += next.value.length
              if (total > MAX_ARTWORK_BYTES) throw new Error('Artwork is too large.')
              chunks.push(next.value)
            }
            data = total ? `data:${mime};base64,${Buffer.concat(chunks).toString('base64')}` : null
          } finally { await reader.cancel().catch(() => undefined) }
        } else { await response.body?.cancel() }
      }
    } catch { /* Artwork is optional; never discard a valid track when loading it fails. */ }
    if (!signal.aborted) this.cache = { key, data, retryAt: data ? Infinity : this.now() + 30_000 }
    return data
  }
}
