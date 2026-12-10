import assert from 'node:assert/strict'
import { syncBuiltinESMExports } from 'node:module'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { GenericMediaProvider } from '../src/main/services/genericMediaProvider'
import { isDedicatedMediaIdentity } from '../src/main/services/localMediaIdentity'
import { MAC_MEDIA_STATUS_SCRIPT, macSnapshot, parseMacMediaPayload } from '../src/main/services/localMedia'
import type { NativeWindowsGenericPlaybackState, NativeWindowsMediaAPI } from '../src/types/nativeWindowsMedia'

const now = 100_000
const mac = { bundleIdentifier: 'com.apple.Music', appName: 'Music', title: 'Track — 音楽', artist: 'Artist',
  playing: true, elapsedTime: 10, duration: 90, timestampMs: now - 2000 }
async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 300; i++) { if (condition()) return; await setImmediate() }
  assert.ok(condition(), 'provider did not reach expected state')
}
async function activate(provider: GenericMediaProvider): Promise<void> {
  await provider.initialize()
  await provider.setConsumerActive(1, true)
  await until(() => provider.getProviderState().connectionState !== 'connecting')
}
function macProvider(read = () => JSON.stringify(mac)) {
  return new GenericMediaProvider({ platform: 'darwin', now: () => now, commandRunner: async (command, args) => {
    assert.equal(command, '/usr/bin/osascript')
    assert.equal(args.at(-1), MAC_MEDIA_STATUS_SCRIPT)
    return read()
  } })
}

test('dedicated identities exclude supported apps and helpers without matching browser titles or substrings', () => {
  for (const id of ['Astra', 'astra.exe', 'com.astra.musicplayer', 'com.astra.musicplayer.helper.renderer',
    'com.squirrel.Astra.Astra', 'C:\\Users\\user\\Astra.exe', 'Spotify', 'com.spotify.client.helper',
    'SpotifyAB.SpotifyMusic_abc123!Spotify', 'org.mpris.MediaPlayer2.spotify.instance42',
    'TIDAL Hi-Fi', 'com.mastermindzh.tidal-hifi.desktop', 'TIDALMusicAS.TIDAL_abc123!TIDAL',
    'com.tidal.desktop', 'com.squirrel.TIDAL.TIDAL', 'org.mpris.MediaPlayer2.astra.instance1']) {
    assert.equal(isDedicatedMediaIdentity(id), true, id)
  }
  for (const id of ['Chromium', 'com.google.Chrome', 'com.apple.Music', 'vlc', 'something-tidal',
    'astral', 'spotify-other', 'org.mpris.MediaPlayer2.chromium.instance42']) {
    assert.equal(isDedicatedMediaIdentity(id), false, id)
  }
})

test('macOS reads metadata, artwork, and progress without configuration or transport controls', async () => {
  const provider = macProvider(() => JSON.stringify({ ...mac, artworkData: 'Y292ZXI=', artworkMimeType: 'image/png' }))
  try {
    await activate(provider)
    const state = provider.getProviderState()
    assert.equal(state.isConfigured, true)
    assert.equal(state.snapshot?.currentTime, 12)
    assert.equal(state.snapshot?.currentTrack?.title, mac.title)
    assert.equal(state.snapshot?.currentTrack?.artworkDataUrl, 'data:image/png;base64,Y292ZXI=')
    assert.deepEqual(state.sourceApp, { id: 'com.apple.Music', name: 'Music' })
    assert.equal(state.supportsTransportControls, false)
    assert.deepEqual(state.supportedControls, [])
    await assert.rejects(provider.sendControl('pause'), /does not support/)
  } finally { await provider.dispose() }
})

test('macOS dedicated current/parent apps are idle; browser sessions and recovery remain eligible', async () => {
  let data: Record<string, unknown> | null = mac
  const provider = macProvider(() => JSON.stringify(data))
  try {
    await activate(provider)
    for (const id of ['com.astra.musicplayer', 'com.spotify.client', 'com.tidal.desktop']) {
      for (const key of ['bundleIdentifier', 'parentApplicationBundleIdentifier']) {
        data = { ...mac, [key]: id }
        await provider.retry()
        assert.equal(provider.getProviderState().snapshot, null)
        assert.equal(provider.getProviderState().connectionState, 'disabled')
        assert.equal(provider.getProviderState().sourceApp, null)
      }
    }
    data = { ...mac, bundleIdentifier: 'com.google.Chrome', appName: 'Chrome', title: 'Spotify in a browser' }
    await provider.retry()
    assert.equal(provider.getProviderState().snapshot?.currentTrack?.title, 'Spotify in a browser')
    data = null
    await provider.retry()
    assert.equal(provider.getProviderState().snapshot, null)
  } finally { await provider.dispose() }
})

test('macOS handles optional metadata and invalid payloads without inventing progress', () => {
  assert.equal(parseMacMediaPayload('null'), null)
  assert.throws(() => parseMacMediaPayload('[]'))
  assert.throws(() => parseMacMediaPayload('invalid'))
  const state = macSnapshot({ ...mac, duration: null, artist: null, elapsedTime: undefined,
    artworkMimeType: 'text/html', artworkData: 'Y292ZXI=' }, now, 'generic:test')!
  assert.equal(state.currentTime, 0)
  assert.equal(state.duration, 0)
  assert.equal(state.currentTrack?.artist, '')
  assert.equal(state.currentTrack?.artworkDataUrl, null)
  assert.equal(macSnapshot({ ...mac, playing: false }, now, 'test')?.currentTime, 10)
  assert.equal(macSnapshot({ ...mac, elapsedTime: 89 }, now, 'test')?.currentTime, 90)
})

test('unsupported macOS system access recovers through Retry', async () => {
  let broken = true
  const provider = macProvider(() => { if (broken) throw new Error('LOCAL_MEDIA_UNAVAILABLE: no selector'); return JSON.stringify(mac) })
  try {
    await provider.initialize()
    assert.equal(provider.getProviderState().available, false)
    await provider.setConsumerActive(1, true)
    await assert.rejects(provider.retry(), /macOS compatibility/)
    broken = false
    await provider.retry()
    assert.equal(provider.getProviderState().connectionState, 'connected')
  } finally { await provider.dispose() }
})

const prefix = 'org.mpris.MediaPlayer2.'
function metadata(title: string, status = 'Playing', capabilities = true, artwork = ''): string {
  return `({'PlaybackStatus': <'${status}'>, 'Position': <int64 2000000>,
    'CanControl': <true>, 'CanPlay': <true>, 'CanPause': <true>, 'CanGoNext': <${capabilities}>, 'CanGoPrevious': <false>,
    'Metadata': <{'xesam:title': <'${title}'>, 'xesam:artist': <['Artist']>, 'mpris:trackid': <objectpath '/track/1'>,
    'mpris:artUrl': <'${artwork}'>, 'mpris:length': <int64 0>}>},)`
}
function linuxHarness(fetchImpl?: typeof fetch) {
  let busError = false
  const sessions = new Map([
    ['a', { owner: ':1.1', identity: 'VLC', desktop: 'vlc', data: metadata('Paused', 'Paused'), broken: false }],
    ['b', { owner: ':1.2', identity: 'Chromium', desktop: 'chromium', data: metadata('Playing'), broken: false }],
    ['c', { owner: ':1.3', identity: 'Spotify', desktop: 'spotify', data: metadata('Dedicated'), broken: false }],
  ])
  const commands: { owner: string; method: string }[] = []
  const provider = new GenericMediaProvider({ platform: 'linux', now: () => now, fetchImpl,
    commandRunner: async (_command, args) => {
      if (busError) throw new Error('Cannot connect to session bus')
      const method = args[args.indexOf('--method') + 1]
      if (method.endsWith('.ListNames')) return `([${[...sessions.keys()].map(key => `'${prefix}${key}'`).join(', ')}],)`
      if (method.endsWith('.GetNameOwner')) {
        const session = sessions.get(args.at(-1)!.slice(prefix.length))
        if (!session) throw new Error('NameHasNoOwner')
        return `('${session.owner}',)`
      }
      const owner = args[args.indexOf('--dest') + 1]
      const session = [...sessions.values()].find(value => value.owner === owner)
      if (!session) throw new Error('NameHasNoOwner')
      if (session.broken) throw new Error('Broken player')
      if (method.endsWith('.GetAll')) return args.at(-1) === 'org.mpris.MediaPlayer2'
        ? `({'Identity': <'${session.identity}'>, 'DesktopEntry': <'${session.desktop}'>},)` : session.data
      commands.push({ owner, method })
      return '()'
    } })
  return { provider, sessions, commands, setBusError: (value: boolean) => { busError = value } }
}

test('Linux selects playing sessions, keeps ties stable, and routes supported controls to the unique owner', async () => {
  const { provider, sessions, commands } = linuxHarness()
  try {
    await activate(provider)
    assert.equal(provider.getProviderState().sourceApp?.name, 'Chromium')
    assert.equal(provider.getProviderState().snapshot?.duration, 0)
    assert.equal(provider.getProviderState().snapshot?.currentTime, 2)
    assert.deepEqual(provider.getProviderState().supportedControls, ['play', 'pause', 'next'])
    sessions.get('a')!.data = metadata('Another playing app')
    await provider.sendControl('pause')
    assert.equal(provider.getProviderState().sourceApp?.name, 'Chromium')
    assert.deepEqual(commands, [{ owner: ':1.2', method: 'org.mpris.MediaPlayer2.Player.Pause' }])
    await assert.rejects(provider.sendControl('previous'), /does not support/)
    assert.equal(commands.length, 1)
    sessions.get('b')!.data = metadata('Now paused', 'Paused')
    await provider.retry()
    assert.equal(provider.getProviderState().sourceApp?.name, 'VLC')
  } finally { await provider.dispose() }
})

test('Linux rechecks capabilities and ownership before controls; it never sends to a replacement', async () => {
  const { provider, sessions, commands } = linuxHarness()
  try {
    await activate(provider)
    sessions.get('b')!.data = metadata('Playing', 'Playing', false)
    await assert.rejects(provider.sendControl('next'), /no longer supports/)
    assert.deepEqual(provider.getProviderState().supportedControls, ['play', 'pause'])
    sessions.get('b')!.owner = ':1.99'
    await assert.rejects(provider.sendControl('pause'), /disappeared/)
    assert.equal(commands.length, 0)
    await provider.sendControl('pause')
    assert.equal(commands[0].owner, ':1.99')
    sessions.delete('b')
    await assert.rejects(provider.sendControl('play'), /NameHasNoOwner/)
    assert.equal(provider.getProviderState().sourceApp?.name, 'VLC')
    assert.equal(commands.length, 1)
  } finally { await provider.dispose() }
})

test('Linux rechecks dedicated identity and isolates broken, excluded, or empty sessions', async () => {
  const { provider, sessions, commands } = linuxHarness()
  try {
    await activate(provider)
    sessions.get('b')!.desktop = 'com.mastermindzh.tidal-hifi'
    await assert.rejects(provider.sendControl('pause'), /dedicated provider/)
    assert.equal(commands.length, 0)
    assert.equal(provider.getProviderState().sourceApp?.name, 'VLC')
    sessions.get('b')!.broken = true
    await provider.retry()
    assert.equal(provider.getProviderState().sourceApp?.name, 'VLC')
    sessions.get('a')!.data = metadata('')
    await provider.retry()
    assert.equal(provider.getProviderState().connectionState, 'disabled')
    assert.equal(provider.getProviderState().snapshot, null)
    assert.equal(provider.getProviderState().sourceApp, null)
    assert.deepEqual(provider.getProviderState().supportedControls, [])
  } finally { await provider.dispose() }
})

test('Linux uses deterministic initial order and can recover from a missing desktop bus', async () => {
  const { provider, sessions, setBusError } = linuxHarness()
  sessions.get('a')!.data = metadata('First')
  setBusError(true)
  try {
    await provider.initialize()
    assert.equal(provider.getProviderState().available, false)
    assert.match(provider.getProviderState().lastError!, /gdbus/)
    await provider.setConsumerActive(1, true)
    setBusError(false)
    await provider.retry()
    assert.equal(provider.getProviderState().sourceApp?.name, 'VLC')
    setBusError(true)
    await assert.rejects(provider.retry(), /session bus/)
    assert.equal(provider.getProviderState().snapshot, null)
  } finally { await provider.dispose() }
})

test('Linux keeps valid metadata when artwork fails, caches artwork, and clears old covers', async () => {
  let calls = 0
  const { provider, sessions } = linuxHarness(async () => {
    calls++
    return new Response('cover', { headers: { 'content-type': 'image/png' } })
  })
  sessions.get('b')!.data = metadata('Cover', 'Playing', true, 'https://example.invalid/cover.png')
  try {
    await activate(provider)
    await until(() => Boolean(provider.getProviderState().snapshot?.currentTrack?.artworkDataUrl))
    await provider.sendControl('pause')
    assert.equal(calls, 1)
    sessions.get('b')!.data = metadata('New track', 'Playing', true, 'invalid-url')
    await provider.sendControl('pause')
    assert.equal(provider.getProviderState().snapshot?.currentTrack?.title, 'New track')
    assert.equal(provider.getProviderState().snapshot?.currentTrack?.artworkDataUrl, null)
  } finally { await provider.dispose() }
})

const windows: NativeWindowsGenericPlaybackState = { sessionId: 'opaque-1', sourceAppUserModelId: 'VLC.exe',
  sourceAppName: 'VLC', title: 'Track', artist: '', album: '', playbackStatus: 'Playing', durationMs: 0,
  positionMs: 2500, artworkDataUrl: null, supportedControls: ['play', 'pause'] }
function windowsHarness() {
  let data: NativeWindowsGenericPlaybackState | null = windows
  let accepted = true
  const calls: [string, string][] = []
  const api: NativeWindowsMediaAPI = {
    getSupport: () => ({ available: true, reason: null }),
    getSpotifyPlaybackState: () => { throw new Error('Wrong provider') },
    sendSpotifyControl: () => { throw new Error('Wrong provider') },
    getGenericPlaybackState: () => data,
    sendGenericControl: (id, command) => { calls.push([id, command]); return accepted },
  }
  const provider = new GenericMediaProvider({ platform: 'win32', windowsMediaApi: api })
  return { provider, api, calls, setData: (value: typeof data) => { data = value }, setAccepted: (value: boolean) => { accepted = value } }
}

test('Windows uses the native session token and capabilities, preserves unknown duration, and reports rejected controls', async () => {
  const { provider, calls, setData, setAccepted } = windowsHarness()
  try {
    await activate(provider)
    assert.equal(provider.getProviderState().snapshot?.duration, 0)
    assert.equal(provider.getProviderState().snapshot?.currentTime, 2.5)
    await assert.rejects(provider.sendControl('next'), /does not support/)
    assert.equal(calls.length, 0)
    setAccepted(false)
    await assert.rejects(provider.sendControl('pause'), /did not accept/)
    assert.match(provider.getProviderState().lastControlError!, /did not accept/)
    assert.deepEqual(calls, [['opaque-1', 'pause']])
    setAccepted(true)
    await provider.sendControl('play')
    assert.equal(provider.getProviderState().lastControlError, null)
    setData({ ...windows, sourceAppUserModelId: 'Spotify.exe' })
    await provider.retry()
    assert.equal(provider.getProviderState().snapshot, null)
    setData(null)
    await provider.retry()
    assert.equal(provider.getProviderState().connectionState, 'disabled')
  } finally { await provider.dispose() }
})

test('Windows never retries a rejected command against a new session', async () => {
  const { provider, calls, setData, setAccepted } = windowsHarness()
  try {
    await activate(provider)
    setData({ ...windows, sessionId: 'opaque-2', sourceAppUserModelId: 'Chrome.exe' })
    setAccepted(false)
    await assert.rejects(provider.sendControl('pause'))
    assert.deepEqual(calls, [['opaque-1', 'pause']])
    assert.equal(provider.getProviderState().sourceApp?.id, 'Chrome.exe')
  } finally { await provider.dispose() }
})

test('older native addons only make Other players unavailable', async () => {
  const { api } = windowsHarness()
  delete api.getGenericPlaybackState
  const provider = new GenericMediaProvider({ platform: 'win32', windowsMediaApi: api })
  try {
    await provider.initialize()
    assert.equal(provider.getProviderState().available, false)
    assert.match(provider.getProviderState().lastError!, /Rebuild or update Prism/)
  } finally { await provider.dispose() }
})

for (const firstRemoved of [1, 2]) {
  test(`polling continues until both consumers close (remove ${firstRemoved} first)`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    syncBuiltinESMExports()
    let reads = 0
    const provider = macProvider(() => { reads++; return JSON.stringify(mac) })
    try {
      await provider.setConsumerActive(1, true)
      await provider.setConsumerActive(2, true)
      await provider.initialize()
      await until(() => provider.getProviderState().connectionState === 'connected')
      await setImmediate()
      const initial = reads
      await provider.setConsumerActive(firstRemoved, false)
      t.mock.timers.tick(1500)
      await until(() => reads > initial)
      await provider.setConsumerActive(firstRemoved === 1 ? 2 : 1, false)
      const stopped = reads
      t.mock.timers.tick(10_000)
      await setImmediate()
      assert.equal(reads, stopped)
      assert.equal(provider.getProviderState().snapshot, null)
      assert.equal(provider.getProviderState().sourceApp, null)
      assert.deepEqual(provider.getProviderState().supportedControls, [])
      await provider.setConsumerActive(3, true)
      await until(() => provider.getProviderState().connectionState === 'connected')
    } finally { await provider.dispose(); t.mock.timers.reset(); syncBuiltinESMExports() }
  })
}

for (const action of ['dispose', 'deactivate'] as const) {
  test(`${action} aborts in-flight queries and suppresses late session data`, async () => {
    let release!: (value: string) => void
    let activeSignal: AbortSignal | undefined
    let reads = 0
    let emissions = 0
    const provider = new GenericMediaProvider({ platform: 'darwin', commandRunner: async (_command, _args, signal) => {
      if (++reads === 1) return 'null'
      activeSignal = signal
      return new Promise(resolve => { release = resolve })
    } })
    provider.subscribe(() => { emissions++ })
    await provider.initialize()
    await provider.setConsumerActive(1, true)
    await until(() => Boolean(release))
    const stopping = action === 'dispose' ? provider.dispose() : provider.setConsumerActive(1, false)
    assert.equal(activeSignal?.aborted, true)
    const stopped = emissions
    release(JSON.stringify(mac))
    await stopping
    await setImmediate()
    assert.equal(emissions, stopped)
    assert.equal(provider.getProviderState().snapshot, null)
    await provider.dispose()
  })
}

test('idle/paused polling waits five seconds and an empty session does not require setup', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  syncBuiltinESMExports()
  let reads = 0
  let data: typeof mac | null = { ...mac, playing: false }
  const provider = macProvider(() => { reads++; return JSON.stringify(data) })
  try {
    await activate(provider)
    await setImmediate()
    const initial = reads
    t.mock.timers.tick(4999)
    await setImmediate()
    assert.equal(reads, initial)
    data = null
    t.mock.timers.tick(1)
    await until(() => provider.getProviderState().snapshot === null)
    assert.equal(reads, initial + 1)
    assert.equal(provider.getProviderState().isConfigured, true)
    assert.equal(provider.getProviderState().connectionState, 'disabled')
  } finally { await provider.dispose(); t.mock.timers.reset(); syncBuiltinESMExports() }
})

test('closing the final consumer during artwork loading aborts it and does not restore stale metadata', async () => {
  let started = false
  let signal: AbortSignal | null | undefined
  const { provider, sessions } = linuxHarness(async (_url, options) => {
    started = true
    signal = options?.signal
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
  })
  sessions.get('b')!.data = metadata('Cover', 'Playing', true, 'https://example.invalid/cover.png')
  try {
    await activate(provider)
    await until(() => started)
    await provider.setConsumerActive(1, false)
    assert.equal(signal?.aborted, true)
    await setImmediate()
    assert.equal(provider.getProviderState().snapshot, null)
    assert.equal(provider.getProviderState().sourceApp, null)
  } finally { await provider.dispose() }
})
