import assert from 'node:assert/strict'
import test from 'node:test'
import { Children, isValidElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { LocalNowPlayingProviderDetails } from '../src/renderer/components/LocalNowPlayingProviderDetails'
import AstraScopeModule from '../src/renderer/components/AstraScopeModule'
import NowPlayingConfigWindow from '../src/renderer/components/NowPlayingConfigWindow'
import { useNowPlayingStore } from '../src/renderer/stores/nowPlayingStore'
import { createDefaultProfile } from '../src/shared/profileState'
import { createDefaultTheme, resolveTheme } from '../src/shared/themeState'
import type { NowPlayingProviderState } from '../src/types/nowPlaying'

const provider: NowPlayingProviderState = {
  providerId: 'tidal', available: true, isConfigured: true, supportsTransportControls: false,
  connectionState: 'connected', lastError: null, lastControlError: null,
  snapshot: { playbackState: 'paused', currentTime: 10, duration: 0, updatedAt: 1000,
    queueLength: 0, outputDeviceLabel: null, visualizerLineColor: '#fff',
    currentTrack: { id: 'tidal:1', title: 'TIDAL Track', artist: 'Artist', album: '', isFavorite: false, artworkDataUrl: null } },
}

function findButton(node: ReactNode): { disabled?: boolean; onClick: () => void } | null {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<{ children?: ReactNode; disabled?: boolean; onClick: () => void }>(child)) continue
    if (child.type === 'button') return child.props
    const nested = findButton(child.props.children)
    if (nested) return nested
  }
  return null
}

function getTransportIcon(html: string, label: string): string {
  const button = html.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>(.*?)</button>`))
  assert.ok(button, `Expected a button labeled ${label}`)
  assert.match(button[1], /^<svg\b[^>]*aria-hidden="true"[^>]*>.*<\/svg>$/)
  return button[1]
}

test('TIDAL Retry is enabled when unavailable and calls TIDAL, never Spotify', async () => {
  const calls: string[] = []
  const errors: string[] = []
  const component = LocalNowPlayingProviderDetails({ providerId: 'tidal', provider: { ...provider, available: false }, platform: 'darwin',
    retryProvider: async id => { calls.push(id); throw new Error('TIDAL unavailable') }, onError: message => errors.push(message) })
  const button = findButton(component)!
  assert.ok(button)
  assert.notEqual(button.disabled, true)
  button.onClick()
  await Promise.resolve()
  assert.deepEqual(calls, ['tidal'])
  assert.deepEqual(errors, ['TIDAL unavailable'])
  const html = renderToStaticMarkup(component)
  assert.doesNotMatch(html, /Coming Soon|Spotify/)
  assert.match(html, /Use TIDAL for playback controls/)
})

test('Now Playing renders TIDAL track data and uses runtime control support', () => {
  const oldWindow = globalThis.window
  const previous = { ...useNowPlayingStore.getInitialState() }
  const initial = useNowPlayingStore.getInitialState()
  Object.assign(globalThis, { window: { electronAPI: { platform: 'darwin' } } })
  try {
    Object.assign(initial, { nowPlayingState: { ...previous.nowPlayingState,
      activeProviderId: 'tidal', hasConfiguredProvider: true, onboardingRequired: false,
      providers: { ...previous.nowPlayingState.providers, tidal: provider } } })
    const settings = createDefaultProfile().scopeSettings.nowPlaying
    const theme = resolveTheme(createDefaultTheme(), 'dark').nowPlaying
    const render = () => renderToStaticMarkup(<AstraScopeModule theme={theme} settings={{ ...settings, showControls: true }} />)
    assert.match(render(), /TIDAL Track/)
    assert.match(render(), /--:--/)
    assert.doesNotMatch(render(), /aria-label="(?:Next track|Previous track|Play)"/)
    Object.assign(initial, { nowPlayingState: { ...initial.nowPlayingState,
      providers: { ...previous.nowPlayingState.providers, tidal: { ...provider, supportsTransportControls: true } } } })
    assert.match(render(), /aria-label="Next track"/)
  } finally {
    Object.assign(initial, previous)
    Object.assign(globalThis, { window: oldWindow })
  }
})

test('Now Playing shows Astra metadata and artwork while v2 capabilities govern transport buttons', () => {
  const oldWindow = globalThis.window
  const initial = useNowPlayingStore.getInitialState()
  const previous = { ...initial }
  Object.assign(globalThis, { window: { electronAPI: { platform: 'darwin' } } })
  try {
    const astra: NowPlayingProviderState = {
      ...provider, providerId: 'astra', supportsTransportControls: false,
      snapshot: { ...provider.snapshot!, duration: 180,
        currentTrack: { ...provider.snapshot!.currentTrack!, id: 'opaque-astra-ref', title: 'Astra Track',
          artworkDataUrl: 'data:image/png;base64,Y292ZXI=' } },
    }
    Object.assign(initial, { nowPlayingState: { ...previous.nowPlayingState,
      activeProviderId: 'astra', hasConfiguredProvider: true, onboardingRequired: false,
      providers: { ...previous.nowPlayingState.providers, astra } } })
    const settings = createDefaultProfile().scopeSettings.nowPlaying
    const theme = resolveTheme(createDefaultTheme(), 'dark').nowPlaying
    const render = () => renderToStaticMarkup(<AstraScopeModule theme={theme}
      settings={{ ...settings, showControls: true, showCoverArt: true, showTitle: true }} />)
    assert.match(render(), /Astra Track/)
    assert.match(render(), /data:image\/png;base64,Y292ZXI=/)
    assert.doesNotMatch(render(), /aria-label="(?:Next track|Previous track|Play)"/)
    astra.supportsTransportControls = true
    assert.match(render(), /aria-label="Next track"/)
    assert.match(render(), /aria-label="Previous track"/)
    assert.match(render(), /aria-label="Play"/)
  } finally {
    Object.assign(initial, previous)
    Object.assign(globalThis, { window: oldWindow })
  }
})

test('Other players keeps its short description and Retry without extra explanatory paragraphs', async () => {
  const calls: string[] = []
  const component = LocalNowPlayingProviderDetails({ providerId: 'generic',
    provider: { ...provider, providerId: 'generic', available: false }, platform: 'darwin',
    retryProvider: async id => { calls.push(id) }, onError: assert.fail })
  findButton(component)!.onClick()
  await Promise.resolve()
  assert.deepEqual(calls, ['generic'])
  assert.match(renderToStaticMarkup(component), /Read playback from other apps and browser sessions through system media information\./)
  assert.doesNotMatch(renderToStaticMarkup(component), /No account setup|Use that app for playback controls/)
  assert.doesNotMatch(renderToStaticMarkup(component), /Install Spotify|Install TIDAL/)
})

test('Other players appears as a fourth draggable settings row with its selected app', () => {
  const oldWindow = globalThis.window
  const initial = useNowPlayingStore.getInitialState()
  const previous = { ...initial }
  Object.assign(globalThis, { window: { electronAPI: { platform: 'linux' } } })
  try {
    Object.assign(initial, { nowPlayingState: { ...previous.nowPlayingState,
      providers: { ...previous.nowPlayingState.providers, generic: { ...provider, providerId: 'generic',
        sourceApp: { id: 'vlc', name: 'VLC' } } } } })
    const html = renderToStaticMarkup(<NowPlayingConfigWindow />)
    assert.match(html, /Other players/)
    assert.match(html, /VLC · Ready/)
    assert.equal((html.match(/draggable="true"/g) ?? []).length, 4)
  } finally { Object.assign(initial, previous); Object.assign(globalThis, { window: oldWindow }) }
})

test('Other players shows metadata and individually disables unsupported controls', () => {
  const oldWindow = globalThis.window
  const initial = useNowPlayingStore.getInitialState()
  const previous = { ...initial }
  Object.assign(globalThis, { window: { electronAPI: { platform: 'linux' } } })
  try {
    const generic: NowPlayingProviderState = { ...provider, providerId: 'generic', supportsTransportControls: true,
      supportedControls: ['play', 'pause'], sourceApp: { id: 'vlc', name: 'VLC' },
      snapshot: { ...provider.snapshot!, currentTrack: { ...provider.snapshot!.currentTrack!, title: 'Other track' } } }
    Object.assign(initial, { nowPlayingState: { ...previous.nowPlayingState,
      activeProviderId: 'generic', hasConfiguredProvider: true, onboardingRequired: false,
      providers: { ...previous.nowPlayingState.providers, generic } } })
    const settings = createDefaultProfile().scopeSettings.nowPlaying
    const theme = resolveTheme(createDefaultTheme(), 'dark').nowPlaying
    const render = () => renderToStaticMarkup(<AstraScopeModule theme={theme}
      settings={{ ...settings, showControls: true, showTitle: true }} />)
    const html = render()
    assert.match(html, /Other track/)
    assert.match(html, /<button[^>]*disabled=""[^>]*aria-label="Next track"/)
    assert.match(html, /<button[^>]*disabled=""[^>]*aria-label="Previous track"/)
    assert.doesNotMatch(html, /<button[^>]*disabled=""[^>]*aria-label="Play"/)
    const previousIcon = getTransportIcon(html, 'Previous track')
    const nextIcon = getTransportIcon(html, 'Next track')
    assert.notEqual(previousIcon, nextIcon)
    const playIcon = getTransportIcon(html, 'Play')
    generic.snapshot!.playbackState = 'playing'
    assert.notEqual(getTransportIcon(render(), 'Pause'), playIcon)
    Object.assign(globalThis, { window: { electronAPI: { platform: 'darwin' } } })
    generic.supportsTransportControls = false
    generic.supportedControls = []
    assert.doesNotMatch(render(), /aria-label="(?:Next track|Previous track|Play)"/)
    generic.snapshot = null
    generic.connectionState = 'disabled'
    assert.match(render(), /Nothing playing/)
    assert.match(render(), /Start playback in another app/)
  } finally { Object.assign(initial, previous); Object.assign(globalThis, { window: oldWindow }) }
})
