import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { AstraIntegrationService, normalizeAstraIntegrationConfig, normalizeAstraIntegrationConfigMutation } from '../src/main/services/astraIntegration'
import { DEFAULT_ASTRA_BASE_URL, type AstraIntegrationConfig } from '../src/types/astra'

class MemorySecretVault {
  readonly secrets = new Map<string, string>()
  setError: Error | null = null

  async getSecret(key: string): Promise<string | null> {
    return this.secrets.get(key) ?? null
  }

  async setSecret(key: string, value: string): Promise<void> {
    if (this.setError) {
      throw this.setError
    }

    this.secrets.set(key, value)
  }

  async deleteSecret(key: string): Promise<void> {
    this.secrets.delete(key)
  }
}

function createJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
    },
  })
}

function createPngResponse(payload = 'artwork'): Response {
  return new Response(Buffer.from(payload), {
    status: 200,
    headers: {
      'content-type': 'image/png',
    },
  })
}

function createHeaders(init?: RequestInit): Headers {
  return new Headers(init?.headers)
}

function createFakeTimers(): {
  clearTimeoutImpl: (handle: ReturnType<typeof setTimeout>) => void
  nextDelay: () => number | null
  pendingCount: () => number
  runNext: () => void
  setTimeoutImpl: typeof setTimeout
} {
  let nextHandle = 1
  const timers = new Map<number, { callback: () => void; delay: number }>()

  return {
    setTimeoutImpl(callback: TimerHandler, delay?: number): ReturnType<typeof setTimeout> {
      const handle = nextHandle
      nextHandle += 1
      timers.set(handle, {
        callback: typeof callback === 'function' ? callback as () => void : () => {},
        delay: typeof delay === 'number' ? delay : 0,
      })
      return handle as ReturnType<typeof setTimeout>
    },
    clearTimeoutImpl(handle: ReturnType<typeof setTimeout>): void {
      timers.delete(Number(handle))
    },
    nextDelay: () => {
      const next = timers.values().next().value as { delay: number } | undefined
      return next?.delay ?? null
    },
    pendingCount: () => timers.size,
    runNext: () => {
      const next = timers.entries().next().value as [number, { callback: () => void }] | undefined
      if (!next) return
      const [handle, timer] = next
      timers.delete(handle)
      timer.callback()
    },
  }
}

function createSseStream(): {
  close: () => void
  isCancelled: () => boolean
  pushRaw: (payload: string) => void
  pushEvent: (event: string, payload: unknown) => void
  response: Response
} {
  const encoder = new TextEncoder()
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null
  let cancelled = false

  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller
    },
    cancel() {
      cancelled = true
      controllerRef = null
    },
  }), {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
    },
  })

  return {
    response,
    isCancelled: () => cancelled,
    pushRaw(payload) {
      controllerRef?.enqueue(encoder.encode(payload))
    },
    pushEvent(event, payload) {
      controllerRef?.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`))
    },
    close() {
      controllerRef?.close()
      controllerRef = null
    },
  }
}

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    if (predicate()) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  assert.fail(message)
}

async function createConfigFile(config: AstraIntegrationConfig): Promise<{
  cleanup: () => Promise<void>
  configPath: string
}> {
  const rootDir = await mkdtemp(join(tmpdir(), 'prism-astra-tests-'))
  const configPath = join(rootDir, 'userData', 'astra-integration.json')
  await mkdir(dirname(configPath), { recursive: true })
  await writeFile(configPath, JSON.stringify(config, null, 2), 'utf8')
  return {
    configPath,
    cleanup: () => rm(rootDir, { recursive: true, force: true }),
  }
}

test('normalizeAstraIntegrationConfig applies defaults and trims input', () => {
  const config = normalizeAstraIntegrationConfig({
    baseUrl: ' http://127.0.0.1:38401/ ',
    token: ' secret ',
  })

  assert.deepEqual(config, {
    baseUrl: DEFAULT_ASTRA_BASE_URL,
    token: 'secret',
  })
})

for (const [input, expected] of [
  ['http://127.0.0.1:38401/v2/capabilities', DEFAULT_ASTRA_BASE_URL],
  [' http://127.0.0.1:38401/v2/capabilities/?test=1#endpoint ', DEFAULT_ASTRA_BASE_URL],
  ['http://127.0.0.1:38401/v2/capabilities/v1/now-playing', DEFAULT_ASTRA_BASE_URL],
  ['http://localhost:5000/v1', 'http://localhost:5000'],
  ['http://localhost:5000/v2/', 'http://localhost:5000'],
  ['https://example.test/astra/v1/now-playing', 'https://example.test/astra'],
  ['https://example.test/astra/v2/events?topics=playback', 'https://example.test/astra'],
  ['https://example.test/astra///?test=1#endpoint', 'https://example.test/astra'],
  ['', DEFAULT_ASTRA_BASE_URL],
]) {
  test(`normalizes saved and pasted API URL ${JSON.stringify(input)}`, () => {
    assert.equal(normalizeAstraIntegrationConfig({ baseUrl: input }).baseUrl, expected)
    assert.equal(normalizeAstraIntegrationConfigMutation({ baseUrl: input }).baseUrl, expected)
  })
}

const V2_CAPABILITIES = {
  apiVersion: '2.0',
  grantedScopes: ['observe', 'playback-control'],
  features: { playback: true, events: true },
}

// Match Astra's CompanionApiPlaybackSnapshot, including root-relative artwork and nullable refs.
const V2_PLAYBACK = {
  state: 'playing', positionSeconds: 12.5, durationSeconds: 180, queueCount: 3,
  volume: 0.75, muted: false, shuffle: false, repeat: 'none',
  outputDeviceLabel: 'Test Output', updatedAt: 1000,
  currentTrack: {
    ref: 'opaque-track-ref', title: 'V2 Track', artist: 'V2 Artist', artists: ['V2 Artist'], album: 'V2 Album',
    albumArtists: [], durationSeconds: 180, year: null, genres: [], format: 'flac',
    sampleRateHz: 96000, bitDepth: 24, channels: 2, favorite: true, artworkUrl: '/v2/artwork/opaque-track-ref',
  },
}

async function createV2Harness(t: TestContext, options: {
  baseUrl?: string
  capabilities?: unknown
  playback?: unknown
  request?: (url: URL, init?: RequestInit) => Response | null | Promise<Response | null>
} = {}) {
  const config = await createConfigFile({
    baseUrl: options.baseUrl ?? `${DEFAULT_ASTRA_BASE_URL}/v2/capabilities`, token: 'secret-token',
  })
  const timers = createFakeTimers()
  const calls: Array<{ url: URL; init?: RequestInit }> = []
  const streams: ReturnType<typeof createSseStream>[] = []
  const remote: { capabilities: unknown; playback: unknown } = {
    capabilities: options.capabilities ?? V2_CAPABILITIES,
    playback: options.playback ?? V2_PLAYBACK,
  }
  const service = new AstraIntegrationService({
    configPath: config.configPath,
    secretVault: new MemorySecretVault(),
    now: () => 1000,
    setTimeoutImpl: timers.setTimeoutImpl,
    clearTimeoutImpl: timers.clearTimeoutImpl,
    fetchImpl: async (input, init) => {
      const url = new URL(String(input))
      calls.push({ url, init })
      const overridden = await options.request?.(url, init)
      if (overridden) return overridden
      switch (url.pathname) {
        case '/v2/capabilities': return createJsonResponse(remote.capabilities)
        case '/v2/playback': return createJsonResponse(remote.playback)
        case '/v2/events': {
          const stream = createSseStream()
          streams.push(stream)
          return stream.response
        }
        case '/v2/playback/actions': return createJsonResponse({ accepted: true }, 202)
        case '/v2/artwork/opaque-track-ref': return createPngResponse('v2-cover')
        default: throw new Error(`Unexpected request: ${url}`)
      }
    },
  })
  t.after(async () => {
    await service.dispose()
    await config.cleanup()
  })
  await service.initialize()
  return { service, timers, calls, streams, remote, configPath: config.configPath }
}

test('loads the copied v2 endpoint and maps playback, authenticated artwork, SSE, and controls', async (t) => {
  const { service, calls, streams, configPath } = await createV2Harness(t)
  assert.equal(service.getPublicConfig().baseUrl, DEFAULT_ASTRA_BASE_URL)
  await service.setConsumerActive(1, true)
  await waitFor(() => service.getState().connectionState === 'connected', 'expected v2 connection')
  assert.deepEqual(service.getState().snapshot, {
    playbackState: 'playing', currentTime: 12.5, duration: 180, queueLength: 3,
    outputDeviceLabel: 'Test Output', visualizerLineColor: '#38bdf8', updatedAt: 1000,
    currentTrack: { id: 'opaque-track-ref', title: 'V2 Track', artist: 'V2 Artist', album: 'V2 Album',
      isFavorite: true, artworkDataUrl: `data:image/png;base64,${Buffer.from('v2-cover').toString('base64')}` },
  })
  assert.equal(service.getProviderState().supportsTransportControls, true)
  const eventCall = calls.find(({ url }) => url.pathname === '/v2/events')!
  assert.equal(eventCall.url.searchParams.get('topics'), 'playback')
  assert.equal(eventCall.url.searchParams.get('positionIntervalMs'), '1000')
  assert.equal(createHeaders(eventCall.init).get('accept'), 'text/event-stream')

  streams[0].pushEvent('playback', { ...V2_PLAYBACK, positionSeconds: 30, updatedAt: 2000 })
  await waitFor(() => service.getState().snapshot?.currentTime === 30, 'expected progress event')
  assert.equal(calls.filter(({ url }) => url.pathname.startsWith('/v2/artwork')).length, 1)
  assert.ok(service.getState().snapshot?.currentTrack?.artworkDataUrl)

  streams[0].pushEvent('playback', { ...V2_PLAYBACK, state: 'paused', updatedAt: 3000,
    currentTrack: { ...V2_PLAYBACK.currentTrack, ref: 'second-ref', title: 'Next Track', favorite: false, artworkUrl: null } })
  await waitFor(() => service.getState().snapshot?.currentTrack?.id === 'second-ref', 'expected track event')
  assert.equal(service.getState().snapshot?.playbackState, 'paused')
  assert.equal(service.getState().snapshot?.currentTrack?.isFavorite, false)
  assert.equal(service.getState().snapshot?.currentTrack?.artworkDataUrl, null)

  for (const command of ['play', 'pause', 'next', 'previous'] as const) await service.sendControl(command)
  const controls = calls.filter(({ url }) => url.pathname === '/v2/playback/actions')
  assert.deepEqual(controls.map(({ init }) => JSON.parse(String(init?.body))),
    ['play', 'pause', 'next', 'previous'].map(action => ({ action })))
  assert.ok(controls.every(({ init }) => init?.method === 'POST'))
  assert.ok(calls.every(({ init }) => createHeaders(init).get('authorization') === 'Bearer secret-token'))
  assert.ok(calls.every(({ url }) => !url.pathname.startsWith('/v1')))

  await service.saveConfig({ baseUrl: 'http://localhost:5000/v2/capabilities/?test=1#api' })
  await waitFor(() => service.getState().connectionState === 'connected', 'expected connection after save')
  assert.equal(service.getPublicConfig().baseUrl, 'http://localhost:5000')
  assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), { baseUrl: 'http://localhost:5000' })
  assert.ok(calls.some(({ url }) => url.toString() === 'http://localhost:5000/v2/playback'))
  assert.ok(calls.some(({ url }) => url.toString() === 'http://localhost:5000/v2/artwork/opaque-track-ref'))
})

test('v2 keeps null-reference tracks visible with a stable ID until their metadata changes', async (t) => {
  const playback = { ...V2_PLAYBACK, currentTrack: { ...V2_PLAYBACK.currentTrack, ref: null, artist: '', artworkUrl: null } }
  const { service, streams } = await createV2Harness(t, { playback })
  await service.setConsumerActive(1, true)
  await waitFor(() => streams.length === 1, 'expected stream')
  const id = service.getState().snapshot?.currentTrack?.id
  assert.ok(id?.startsWith('transient:'))
  assert.equal(service.getState().snapshot?.currentTrack?.title, 'V2 Track')
  streams[0].pushEvent('playback', { ...playback, positionSeconds: 50 })
  await waitFor(() => service.getState().snapshot?.currentTime === 50, 'expected position update')
  assert.equal(service.getState().snapshot?.currentTrack?.id, id)
  streams[0].pushEvent('playback', { ...playback, currentTrack: { ...playback.currentTrack, title: 'Another Track' } })
  await waitFor(() => service.getState().snapshot?.currentTrack?.title === 'Another Track', 'expected new transient track')
  assert.notEqual(service.getState().snapshot?.currentTrack?.id, id)
  streams[0].pushEvent('playback', { ...playback, state: 'stopped', currentTrack: null })
  await waitFor(() => service.getState().snapshot?.currentTrack === null, 'expected no current track')
})

test('v2 observes without controls and applies SSE capability changes', async (t) => {
  const { service, streams, calls } = await createV2Harness(t, {
    capabilities: { ...V2_CAPABILITIES, grantedScopes: ['observe'] },
  })
  await service.setConsumerActive(1, true)
  await waitFor(() => service.getState().connectionState === 'connected', 'expected observe-only connection')
  assert.ok(service.getState().snapshot?.currentTrack?.artworkDataUrl)
  assert.equal(service.getProviderState().supportsTransportControls, false)
  await assert.rejects(() => service.sendControl('play'), /Enable playback controls/)
  assert.equal(calls.some(({ url }) => url.pathname.endsWith('/actions')), false)
  streams[0].pushEvent('capabilities', V2_CAPABILITIES)
  await waitFor(() => service.getProviderState().supportsTransportControls, 'expected controls permission update')
  await service.sendControl('play')
  streams[0].pushEvent('capabilities', { ...V2_CAPABILITIES, grantedScopes: ['observe'] })
  await waitFor(() => !service.getProviderState().supportsTransportControls, 'expected controls revoked')
  streams[0].pushEvent('capabilities', { ...V2_CAPABILITIES, grantedScopes: [] })
  await waitFor(() => service.getState().connectionState === 'error', 'expected observation permission error')
  assert.match(service.getState().lastError!, /permission to observe/)
})

for (const failure of [
  { name: '401', response: () => createJsonResponse({ error: { code: 'unauthorized', message: 'Invalid token.' } }, 401), error: /Invalid token/ },
  { name: '403', response: () => createJsonResponse({ error: { code: 'insufficient_scope', message: 'Observation denied.' } }, 403), error: /Observation denied/ },
  { name: '500', response: () => createJsonResponse({ error: { code: 'internal_error', message: 'Astra failed.' } }, 500), error: /Astra failed/ },
  { name: 'network', response: () => { throw new Error('Connection refused.') }, error: /Connection refused/ },
  { name: 'invalid JSON', response: () => new Response('not json'), error: /invalid v2 capabilities/ },
  { name: 'invalid capabilities', response: () => createJsonResponse({ apiVersion: '2.0' }), error: /invalid v2 capabilities/ },
  { name: 'missing observe scope', response: () => createJsonResponse({ ...V2_CAPABILITIES, grantedScopes: [] }), error: /permission to observe/ },
]) {
  test(`v2 discovery ${failure.name} stays visible, backs off, and never downgrades`, async (t) => {
    const { service, calls, timers } = await createV2Harness(t, { request: () => failure.response() })
    await service.setConsumerActive(1, true)
    assert.equal(service.getState().connectionState, 'error')
    assert.match(service.getState().lastError!, failure.error)
    assert.equal(timers.nextDelay(), 1000)
    assert.deepEqual(calls.map(({ url }) => url.pathname), ['/v2/capabilities'])
    timers.runNext()
    await waitFor(() => timers.nextDelay() === 2000, 'expected increased reconnect delay')
    assert.ok(calls.every(({ url }) => url.pathname === '/v2/capabilities'))
    await service.setConsumerActive(1, false)
    assert.equal(timers.pendingCount(), 0)
  })
}

for (const body of [null, {}, { ...V2_PLAYBACK, state: 'invalid' }, { ...V2_PLAYBACK, positionSeconds: '12' }]) {
  test(`v2 rejects malformed initial playback ${JSON.stringify(body)}`, async (t) => {
    const { service, calls, timers } = await createV2Harness(t, {
      request: url => url.pathname === '/v2/playback' ? createJsonResponse(body) : null,
    })
    await service.setConsumerActive(1, true)
    assert.equal(service.getState().connectionState, 'error')
    assert.match(service.getState().lastError!, /invalid v2 playback/)
    assert.equal(timers.pendingCount(), 1)
    assert.deepEqual(calls.map(({ url }) => url.pathname), ['/v2/capabilities', '/v2/playback'])
  })
}

test('v2 playback 404 does not downgrade after successful discovery', async (t) => {
  const { service, calls } = await createV2Harness(t, {
    request: url => url.pathname === '/v2/playback'
      ? createJsonResponse({ error: { code: 'not_found', message: 'Playback unavailable.' } }, 404) : null,
  })
  await service.setConsumerActive(1, true)
  assert.equal(service.getState().lastError, 'Playback unavailable.')
  assert.ok(calls.every(({ url }) => !url.pathname.startsWith('/v1')))
})

test('v2 control failures retain structured messages and clear after a successful 202', async (t) => {
  let count = 0
  const { service } = await createV2Harness(t, {
    request: url => {
      if (url.pathname !== '/v2/playback/actions') return null
      count += 1
      return count === 1 ? createJsonResponse({ error: { code: 'insufficient_scope', message: 'Controls disabled.' } }, 403) : null
    },
  })
  await service.setConsumerActive(1, true)
  await assert.rejects(() => service.sendControl('pause'), /Controls disabled/)
  assert.equal(service.getState().lastControlError, 'Controls disabled.')
  await service.sendControl('pause')
  assert.equal(service.getState().lastControlError, null)
})

test('v2 shares one stream, re-detects on reconnect, and cancels the last consumer', async (t) => {
  const { service, streams, calls, timers } = await createV2Harness(t)
  await service.setConsumerActive(1, true)
  await waitFor(() => service.getState().connectionState === 'connected', 'expected connected')
  await service.setConsumerActive(2, true)
  assert.equal(streams.length, 1)
  streams[0].close()
  await waitFor(() => timers.pendingCount() === 1, 'expected reconnect')
  timers.runNext()
  await waitFor(() => streams.length === 2 && service.getState().connectionState === 'connected', 'expected reconnected')
  assert.equal(calls.filter(({ url }) => url.pathname === '/v2/capabilities').length, 2)
  await service.setConsumerActive(1, false)
  assert.equal(streams[1].isCancelled(), false)
  await service.setConsumerActive(2, false)
  assert.equal(streams[1].isCancelled(), true)
  assert.equal(timers.pendingCount(), 0)
  assert.equal(service.getState().snapshot, null)
})

test('v2 handles chunked SSE and reconnects on malformed playback events', async (t) => {
  const { service, streams, timers } = await createV2Harness(t)
  await service.setConsumerActive(1, true)
  await waitFor(() => streams.length === 1, 'expected stream')
  streams[0].pushRaw(': heartbeat\r\nevent: play')
  streams[0].pushRaw(`back\r\ndata: ${JSON.stringify({ ...V2_PLAYBACK, positionSeconds: 75 })}\r\n\r\n`)
  await waitFor(() => service.getState().snapshot?.currentTime === 75, 'expected chunked playback')
  streams[0].pushRaw('event: playback\ndata: broken json\n\n')
  await waitFor(() => timers.pendingCount() === 1, 'expected malformed event reconnect')
  assert.match(service.getState().lastError!, /invalid v2 event/)
  assert.equal(streams[0].isCancelled(), true)
})

test('v2 artwork failure is cached without interrupting playback and retried after reconnect', async (t) => {
  let artworkRequests = 0
  const { service, streams } = await createV2Harness(t, {
    request: url => {
      if (!url.pathname.startsWith('/v2/artwork')) return null
      artworkRequests += 1
      return artworkRequests === 1 ? createJsonResponse({ error: { message: 'Missing artwork.' } }, 404) : null
    },
  })
  await service.setConsumerActive(1, true)
  await waitFor(() => service.getState().connectionState === 'connected', 'expected connected without artwork')
  streams[0].pushEvent('playback', { ...V2_PLAYBACK, positionSeconds: 25 })
  await waitFor(() => service.getState().snapshot?.currentTime === 25, 'expected playback after failed artwork')
  assert.equal(artworkRequests, 1)
  await service.retry()
  assert.equal(artworkRequests, 2)
  assert.ok(service.getState().snapshot?.currentTrack?.artworkDataUrl)
})

for (const stage of ['capabilities', 'playback', 'artwork', 'events', 'controls'] as const) {
  test(`changing configuration discards a superseded v2 ${stage} response`, async (t) => {
    const paths = { capabilities: '/v2/capabilities', playback: '/v2/playback', artwork: '/v2/artwork/opaque-track-ref',
      events: '/v2/events', controls: '/v2/playback/actions' }
    let resolvePending!: (response: Response) => void
    const pending = new Promise<Response>(resolve => { resolvePending = resolve })
    let intercepted = false
    let oldSignal: AbortSignal | null | undefined
    const { service, calls, timers } = await createV2Harness(t, {
      request: (url, init) => {
        if (url.origin === DEFAULT_ASTRA_BASE_URL && url.pathname === paths[stage]) {
          intercepted = true
          oldSignal = init?.signal
          return pending // Deliberately ignore abort to exercise stale-response checks.
        }
        return null
      },
    })
    let oldRequest = service.setConsumerActive(1, true)
    if (stage === 'controls') {
      await oldRequest
      oldRequest = service.sendControl('pause').then(() => service.getState())
    }
    await waitFor(() => intercepted, 'expected pending old request')
    await service.saveConfig({ baseUrl: 'http://localhost:5000/v2/capabilities', token: 'new-token' })
    await waitFor(() => service.getState().connectionState === 'connected', 'expected replacement connection')
    assert.equal(oldSignal?.aborted, true)
    const expected = service.getState()
    const oldStream = createSseStream()
    const staleResponses = {
      capabilities: createJsonResponse({ ...V2_CAPABILITIES, grantedScopes: [] }),
      playback: createJsonResponse({ ...V2_PLAYBACK, state: 'paused', positionSeconds: 99 }),
      artwork: createPngResponse('stale-cover'),
      events: oldStream.response,
      controls: createJsonResponse({ error: { message: 'Old control failed.' } }, 403),
    }
    resolvePending(staleResponses[stage])
    await oldRequest
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(service.getState(), expected)
    assert.equal(timers.pendingCount(), 0)
    if (stage === 'events') assert.equal(oldStream.isCancelled(), true)
    assert.ok(calls.filter(({ url }) => url.port === '5000')
      .every(({ init }) => createHeaders(init).get('authorization') === 'Bearer new-token'))
    assert.equal(calls.filter(({ url }) => url.origin === DEFAULT_ASTRA_BASE_URL && url.pathname === '/v2/events').length,
      stage === 'events' || stage === 'controls' ? 1 : 0)
  })
}

test('service initializes from config, hydrates artwork, and applies SSE updates', async () => {
  const harness = await createConfigFile({
    baseUrl: DEFAULT_ASTRA_BASE_URL,
    token: 'secret-token',
  })
  const secretVault = new MemorySecretVault()
  const sse = createSseStream()
  const artworkUrl = `${DEFAULT_ASTRA_BASE_URL}/v1/artwork/current?trackId=track-1`
  const calls: Array<{ init?: RequestInit; url: string }> = []

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input)
    calls.push({ url, init })
    const pathname = new URL(url).pathname
    const headers = createHeaders(init)
    assert.equal(headers.get('authorization'), 'Bearer secret-token')

    if (pathname === '/v2/capabilities') return createJsonResponse({ error: 'Not found' }, 404)

    if (pathname === '/v1/now-playing') {
      return createJsonResponse({
        playbackState: 'playing',
        currentTime: 15,
        duration: 180,
        queueLength: 2,
        outputDeviceLabel: 'Built-in Output',
        visualizerLineColor: '#4ade80',
        updatedAt: 1000,
        currentTrack: {
          id: 'track-1',
          title: 'Song One',
          artist: 'Artist One',
          album: 'Album One',
          isFavorite: false,
          artworkUrl,
        },
      })
    }

    if (pathname === '/v1/artwork/current') {
      return createPngResponse('cover-one')
    }

    if (pathname === '/v1/events') {
      assert.equal(headers.get('accept'), 'text/event-stream')
      return sse.response
    }

    throw new Error(`Unexpected request: ${url}`)
  }

  const service = new AstraIntegrationService({
    configPath: harness.configPath,
    fetchImpl,
    now: () => 1000,
    secretVault,
  })

  try {
    await service.initialize()
    assert.equal(service.getState().connectionState, 'disabled')
    assert.deepEqual(service.getState().config, {
      baseUrl: DEFAULT_ASTRA_BASE_URL,
      hasToken: true,
    })
    assert.equal(secretVault.secrets.get('now-playing.astra.token'), 'secret-token')
    const rawConfig = await readFile(harness.configPath, 'utf8')
    assert.equal(rawConfig.includes('secret-token'), false)
    await service.setConsumerActive(1, true)
    await waitFor(() => service.getState().connectionState === 'connected', 'expected connected Astra state')

    const initialState = service.getState()
    assert.equal(initialState.snapshot?.currentTrack?.title, 'Song One')
    assert.match(initialState.snapshot?.currentTrack?.artworkDataUrl ?? '', /^data:image\/png;base64,/)
    assert.equal(calls.some((call) => call.url.endsWith('/v1/artwork/current?trackId=track-1')), true)

    sse.pushEvent('now-playing', {
      playbackState: 'paused',
      currentTime: 40,
      duration: 180,
      queueLength: 2,
      outputDeviceLabel: 'Built-in Output',
      visualizerLineColor: '#f97316',
      updatedAt: 2500,
      currentTrack: {
        id: 'track-2',
        title: 'Song Two',
        artist: 'Artist Two',
        album: 'Album Two',
        isFavorite: true,
        artworkUrl: null,
      },
    })

    await waitFor(() => service.getState().snapshot?.currentTrack?.id === 'track-2', 'expected SSE track update')
    const nextState = service.getState()
    assert.equal(nextState.snapshot?.playbackState, 'paused')
    assert.equal(nextState.snapshot?.currentTrack?.artworkDataUrl, null)

    await service.setConsumerActive(1, false)
    assert.equal(service.getState().connectionState, 'disabled')
    assert.equal(service.getState().snapshot, null)
  } finally {
    await service.dispose()
    await harness.cleanup()
  }
})

test('service emits a single state update when reusing cached artwork on SSE updates', async () => {
  const harness = await createConfigFile({
    baseUrl: DEFAULT_ASTRA_BASE_URL,
    token: 'secret-token',
  })
  const secretVault = new MemorySecretVault()
  const sse = createSseStream()
  const artworkUrl = `${DEFAULT_ASTRA_BASE_URL}/v1/artwork/current?trackId=track-1`
  let stateUpdateCount = 0

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input)
    const pathname = new URL(url).pathname
    const headers = createHeaders(init)
    assert.equal(headers.get('authorization'), 'Bearer secret-token')

    if (pathname === '/v2/capabilities') return createJsonResponse({ error: 'Not found' }, 404)

    if (pathname === '/v1/now-playing') {
      return createJsonResponse({
        playbackState: 'playing',
        currentTime: 15,
        duration: 180,
        queueLength: 2,
        outputDeviceLabel: 'Built-in Output',
        visualizerLineColor: '#4ade80',
        updatedAt: 1000,
        currentTrack: {
          id: 'track-1',
          title: 'Song One',
          artist: 'Artist One',
          album: 'Album One',
          isFavorite: false,
          artworkUrl,
        },
      })
    }

    if (pathname === '/v1/artwork/current') {
      return createPngResponse('cover-one')
    }

    if (pathname === '/v1/events') {
      return sse.response
    }

    throw new Error(`Unexpected request: ${url}`)
  }

  const service = new AstraIntegrationService({
    configPath: harness.configPath,
    fetchImpl,
    now: () => 1000,
    secretVault,
  })

  try {
    service.subscribe((state) => {
      void state
      stateUpdateCount += 1
    })

    await service.initialize()
    await service.setConsumerActive(1, true)
    await waitFor(() => service.getState().connectionState === 'connected', 'expected connected Astra state')

    const baseUpdateCount = stateUpdateCount

    sse.pushEvent('now-playing', {
      playbackState: 'playing',
      currentTime: 42,
      duration: 180,
      queueLength: 2,
      outputDeviceLabel: 'Built-in Output',
      visualizerLineColor: '#4ade80',
      updatedAt: 2000,
      currentTrack: {
        id: 'track-1',
        title: 'Song One',
        artist: 'Artist One',
        album: 'Album One',
        isFavorite: false,
        artworkUrl,
      },
    })

    await waitFor(() => service.getState().snapshot?.updatedAt === 2000, 'expected SSE update to apply')
    assert.equal(stateUpdateCount - baseUpdateCount, 1)
  } finally {
    await service.dispose()
    await harness.cleanup()
  }
})

test('service does not refetch identical artwork after a failed attempt', async () => {
  const harness = await createConfigFile({
    baseUrl: DEFAULT_ASTRA_BASE_URL,
    token: 'secret-token',
  })
  const secretVault = new MemorySecretVault()
  const sse = createSseStream()
  const artworkUrl = `${DEFAULT_ASTRA_BASE_URL}/v1/artwork/current?trackId=track-2`
  let artworkRequests = 0

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input)
    const pathname = new URL(url).pathname
    const headers = createHeaders(init)
    assert.equal(headers.get('authorization'), 'Bearer secret-token')

    if (pathname === '/v2/capabilities') return createJsonResponse({ error: 'Not found' }, 404)

    if (pathname === '/v1/now-playing') {
      return createJsonResponse({
        playbackState: 'paused',
        currentTime: 0,
        duration: 0,
        queueLength: 0,
        outputDeviceLabel: null,
        visualizerLineColor: '#38bdf8',
        updatedAt: 1000,
        currentTrack: null,
      })
    }

    if (pathname === '/v1/artwork/current') {
      artworkRequests += 1
      return createJsonResponse({ error: 'missing artwork' }, 404)
    }

    if (pathname === '/v1/events') {
      return sse.response
    }

    throw new Error(`Unexpected request: ${url}`)
  }

  const service = new AstraIntegrationService({
    configPath: harness.configPath,
    fetchImpl,
    secretVault,
  })

  try {
    await service.initialize()
    await service.setConsumerActive(1, true)
    await waitFor(() => service.getState().connectionState === 'connected', 'expected connected Astra state')

    sse.pushEvent('now-playing', {
      playbackState: 'playing',
      currentTime: 5,
      duration: 180,
      queueLength: 1,
      outputDeviceLabel: 'Built-in Output',
      visualizerLineColor: '#4ade80',
      updatedAt: 2000,
      currentTrack: {
        id: 'track-2',
        title: 'Song Two',
        artist: 'Artist Two',
        album: 'Album Two',
        isFavorite: false,
        artworkUrl,
      },
    })

    await waitFor(() => service.getState().snapshot?.currentTrack?.id === 'track-2', 'expected first artwork-bearing track update')
    await waitFor(() => artworkRequests === 1, 'expected first failed artwork request')

    sse.pushEvent('now-playing', {
      playbackState: 'playing',
      currentTime: 15,
      duration: 180,
      queueLength: 1,
      outputDeviceLabel: 'Built-in Output',
      visualizerLineColor: '#4ade80',
      updatedAt: 3000,
      currentTrack: {
        id: 'track-2',
        title: 'Song Two',
        artist: 'Artist Two',
        album: 'Album Two',
        isFavorite: false,
        artworkUrl,
      },
    })

    await waitFor(() => service.getState().snapshot?.updatedAt === 3000, 'expected second track update')
    assert.equal(artworkRequests, 1)
  } finally {
    await service.dispose()
    await harness.cleanup()
  }
})

test('service schedules reconnect when the SSE stream closes', async () => {
  const harness = await createConfigFile({
    baseUrl: DEFAULT_ASTRA_BASE_URL,
    token: 'secret-token',
  })
  const secretVault = new MemorySecretVault()
  const timers = createFakeTimers()
  const steadyStream = createSseStream()
  let eventStreamRequests = 0

  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input)
    const pathname = new URL(url).pathname

    if (pathname === '/v2/capabilities') return createJsonResponse({ error: 'Not found' }, 404)

    if (pathname === '/v1/now-playing') {
      return createJsonResponse({
        playbackState: 'stopped',
        currentTime: 0,
        duration: 0,
        queueLength: 0,
        outputDeviceLabel: null,
        visualizerLineColor: '#38bdf8',
        updatedAt: 0,
        currentTrack: null,
      })
    }

    if (pathname === '/v1/events') {
      eventStreamRequests += 1
      if (eventStreamRequests === 1) {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close()
          },
        }), {
          status: 200,
          headers: {
            'content-type': 'text/event-stream; charset=utf-8',
          },
        })
      }

      return steadyStream.response
    }

    throw new Error(`Unexpected request: ${url}`)
  }

  const service = new AstraIntegrationService({
    configPath: harness.configPath,
    fetchImpl,
    setTimeoutImpl: timers.setTimeoutImpl,
    clearTimeoutImpl: timers.clearTimeoutImpl,
    secretVault,
  })

  try {
    await service.initialize()
    await service.setConsumerActive(1, true)
    await waitFor(() => service.getState().connectionState === 'error', 'expected reconnect error state')
    assert.equal(timers.nextDelay(), 1000)
    assert.equal(timers.pendingCount(), 1)

    timers.runNext()

    await waitFor(() => eventStreamRequests === 2, 'expected second SSE connection attempt')
    await waitFor(() => service.getState().connectionState === 'connected', 'expected connected state after reconnect')

    await service.setConsumerActive(2, true)
    steadyStream.close()
    await waitFor(() => timers.pendingCount() === 1, 'expected another scheduled reconnect')
    await service.setConsumerActive(1, false)
    assert.equal(timers.pendingCount(), 1)
    await service.setConsumerActive(2, false)
    assert.equal(timers.pendingCount(), 0)
    assert.equal(service.getState().connectionState, 'disabled')
  } finally {
    await service.dispose()
    await harness.cleanup()
  }
})

for (const firstRemoved of [1, 2]) {
  test(`Astra keeps its shared stream until both consumers close (remove ${firstRemoved} first)`, async () => {
    const harness = await createConfigFile({ baseUrl: DEFAULT_ASTRA_BASE_URL, token: 'stored-token' })
    const sse = createSseStream()
    let streamSignal: AbortSignal | null | undefined
    const requests: string[] = []
    const service = new AstraIntegrationService({
      configPath: harness.configPath,
      secretVault: new MemorySecretVault(),
      fetchImpl: async (input, init) => {
        const pathname = new URL(String(input)).pathname
        requests.push(pathname)
        if (pathname === '/v2/capabilities') return createJsonResponse({ error: 'Not found' }, 404)
        if (pathname === '/v1/now-playing') return createJsonResponse({ playbackState: 'paused' })
        assert.equal(pathname, '/v1/events')
        streamSignal = init?.signal
        streamSignal?.addEventListener('abort', () => sse.close(), { once: true })
        return sse.response
      },
    })

    try {
      await service.initialize()
      assert.deepEqual(requests, [])
      await service.setConsumerActive(1, true)
      await waitFor(() => service.getState().connectionState === 'connected', 'expected active connection')
      await service.setConsumerActive(2, true)
      await service.setConsumerActive(firstRemoved, false)
      assert.equal(service.getState().connectionState, 'connected')
      assert.equal(streamSignal?.aborted, false)
      assert.deepEqual(requests, ['/v2/capabilities', '/v1/now-playing', '/v1/events'])

      await service.setConsumerActive(firstRemoved === 1 ? 2 : 1, false)
      assert.equal(service.getState().connectionState, 'disabled')
      assert.equal(service.getState().snapshot, null)
      assert.equal(streamSignal?.aborted, true)
    } finally {
      await service.dispose()
      await harness.cleanup()
    }
  })
}

test('service surfaces 401 and 403 control errors and clears them after success', async () => {
  const harness = await createConfigFile({
    baseUrl: DEFAULT_ASTRA_BASE_URL,
    token: 'secret-token',
  })
  const secretVault = new MemorySecretVault()
  const sse = createSseStream()
  let controlRequests = 0

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input)
    const pathname = new URL(url).pathname

    if (pathname === '/v2/capabilities') return createJsonResponse({ error: 'Not found' }, 404)

    if (pathname === '/v1/now-playing') {
      return createJsonResponse({
        playbackState: 'paused',
        currentTime: 20,
        duration: 180,
        queueLength: 1,
        outputDeviceLabel: 'Built-in Output',
        visualizerLineColor: '#38bdf8',
        updatedAt: 0,
        currentTrack: {
          id: 'track-1',
          title: 'Track',
          artist: 'Artist',
          album: 'Album',
          isFavorite: false,
          artworkUrl: null,
        },
      })
    }

    if (pathname === '/v1/events') {
      return sse.response
    }

    if (pathname === '/v1/control') {
      const headers = createHeaders(init)
      assert.equal(headers.get('authorization'), 'Bearer secret-token')
      controlRequests += 1
      if (controlRequests === 1) {
        return createJsonResponse({ error: 'Unauthorized' }, 401)
      }
      if (controlRequests === 2) {
        return createJsonResponse({ error: 'External playback controls are disabled.' }, 403)
      }
      return createJsonResponse({ ok: true }, 200)
    }

    throw new Error(`Unexpected request: ${url}`)
  }

  const service = new AstraIntegrationService({
    configPath: harness.configPath,
    fetchImpl,
    secretVault,
  })

  try {
    await service.initialize()
    await service.setConsumerActive(1, true)
    await waitFor(() => service.getState().connectionState === 'connected', 'expected connected state before controls')

    await assert.rejects(() => service.sendControl('next'), /Unauthorized/)
    assert.equal(service.getState().lastControlError, 'Unauthorized')

    await assert.rejects(() => service.sendControl('previous'), /External playback controls are disabled\./)
    assert.equal(service.getState().lastControlError, 'External playback controls are disabled.')

    await service.sendControl('play')
    assert.equal(service.getState().lastControlError, null)
  } finally {
    await service.dispose()
    await harness.cleanup()
  }
})

test('saveConfig preserves, replaces, and clears the stored Astra token explicitly', async () => {
  const harness = await createConfigFile({
    baseUrl: DEFAULT_ASTRA_BASE_URL,
    token: '',
  })
  const secretVault = new MemorySecretVault()
  secretVault.secrets.set('now-playing.astra.token', 'stored-token')
  const service = new AstraIntegrationService({
    configPath: harness.configPath,
    fetchImpl: async () => createJsonResponse({}),
    secretVault,
  })

  try {
    await service.initialize()
    assert.equal(service.getState().config.hasToken, true)

    await service.saveConfig({
      baseUrl: 'http://127.0.0.1:49000',
      token: '',
    })
    assert.equal(secretVault.secrets.get('now-playing.astra.token'), 'stored-token')
    assert.deepEqual(service.getState().config, {
      baseUrl: 'http://127.0.0.1:49000',
      hasToken: true,
    })

    await service.saveConfig({
      baseUrl: 'http://127.0.0.1:49000',
      token: 'replacement-token',
    })
    assert.equal(secretVault.secrets.get('now-playing.astra.token'), 'replacement-token')

    await service.saveConfig({
      baseUrl: 'http://127.0.0.1:49000',
      clearToken: true,
    })
    assert.equal(secretVault.secrets.has('now-playing.astra.token'), false)
    assert.equal(service.getState().config.hasToken, false)
  } finally {
    await service.dispose()
    await harness.cleanup()
  }
})

test('service strips plaintext tokens from legacy config even when secure storage migration fails', async () => {
  const harness = await createConfigFile({
    baseUrl: DEFAULT_ASTRA_BASE_URL,
    token: 'legacy-token',
  })
  const secretVault = new MemorySecretVault()
  secretVault.setError = new Error('Secure storage unavailable.')
  const service = new AstraIntegrationService({
    configPath: harness.configPath,
    fetchImpl: async () => createJsonResponse({}),
    secretVault,
  })

  try {
    await service.initialize()
    assert.equal(service.getState().config.hasToken, false)
    assert.match(service.getState().lastError ?? '', /Secure storage unavailable\./)

    const rawConfig = await readFile(harness.configPath, 'utf8')
    assert.equal(rawConfig.includes('legacy-token'), false)
  } finally {
    await service.dispose()
    await harness.cleanup()
  }
})
