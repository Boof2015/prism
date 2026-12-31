import { useId, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { useNowPlayingStore } from '../stores/nowPlayingStore'
import { useAudioStore } from '../stores/audioStore'
import { usePerformanceStore } from '../stores/performanceStore'
import type { FrameScheduler } from '../visualizers/frameScheduler'
import { useSettingsStore } from '../stores/settingsStore'
import { useThemeStore } from '../stores/themeStore'
import { useUiStore } from '../stores/uiStore'
import { useWindowBackgroundStore } from '../stores/windowBackgroundStore'
import { useDesktopIntegrationStore } from '../stores/desktopIntegrationStore'
import { getRendererWindowCapabilities } from '../windowCapabilities'
import { SCOPE_KINDS, SCOPE_SETTINGS_LABELS } from '../../types/scope'
import { VISUALIZER_FRAME_TARGETS, type VisualizerFrameTarget } from '../../types/performance'
import {
  AUDIO_CLIP_FORMAT_LABELS,
  ROLLING_CAPTURE_DURATIONS,
  type AudioClipFormat,
  type RollingCaptureDurationSeconds,
} from '../../types/audioClip'
import {
  getCaptureRoutingStorageKey,
  normalizeCaptureChannelRouting,
  type CaptureSourceDescriptor,
} from '../../types/capture'
import type { WindowBackgroundMode, WindowBackgroundState } from '../../types/windowState'
import { createDefaultWindowBackgroundState } from '../../shared/windowState'
import ChannelRoutingMatrix from './ChannelRoutingMatrix'
import {
  ChipRow,
  SegmentedField,
  SelectField,
  SettingsAction,
  StatusIndicator,
  SwitchField,
  TabStrip,
  ToggleChip,
  ValueStrip,
  formatPercent,
  formatSignedDb,
  tabId,
  tabPanelId,
  type SegmentOption,
  type StatusTone,
} from './settingsControls'

interface BottomBarProps {
  frameScheduler: FrameScheduler
  visible: boolean
  onClose: () => void
  onHeightChange?: (height: number) => void
}

const FRAME_TARGET_LABELS: Record<VisualizerFrameTarget, string> = {
  10: '10',
  30: '30',
  60: '60',
  120: '120',
  144: '144',
  'display-sync': 'Sync',
}

const FRAME_TARGET_OPTIONS: SegmentOption<VisualizerFrameTarget>[] = VISUALIZER_FRAME_TARGETS.map((target) => ({
  value: target,
  label: FRAME_TARGET_LABELS[target],
  title: target === 'display-sync' ? 'Match the display refresh rate' : `Cap visualizers at ${target} FPS`,
}))

type BottomBarTab = 'modules' | 'audio' | 'clip' | 'appearance' | 'nowPlaying' | 'system'

const BOTTOM_BAR_TABS: ReadonlyArray<{ value: BottomBarTab; label: string }> = [
  { value: 'modules', label: 'Modules' },
  { value: 'audio', label: 'Audio' },
  { value: 'clip', label: 'Clip capture' },
  { value: 'appearance', label: 'Appearance' },
  { value: 'nowPlaying', label: 'Now playing' },
  { value: 'system', label: 'System' },
]

// Survives the bar unmounting (docked settings close their window).
let lastBottomBarTab: BottomBarTab = 'modules'

const ROLLING_CAPTURE_OPTIONS: SegmentOption<RollingCaptureDurationSeconds | null>[] = [
  { value: null, label: 'Off', title: 'Rolling capture uses no recorder memory while off' },
  ...ROLLING_CAPTURE_DURATIONS.map((duration) => ({ value: duration, label: `${duration}s` })),
]

const CLIP_FORMAT_OPTIONS: SegmentOption<AudioClipFormat>[] = (['pcm16', 'float32'] as const).map((format) => ({
  value: format,
  label: AUDIO_CLIP_FORMAT_LABELS[format],
}))

const DEFAULT_WINDOW_TRANSPARENCY = createDefaultWindowBackgroundState().transparency
const formatTrim = formatSignedDb(1)

function CloseIcon(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4 4 12 12M12 4 4 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  )
}

const DEFAULT_INPUT_DEVICE_ID = '__default_input__'
const DEFAULT_SYSTEM_SOURCE_ID = '__default_system_output__'

function resolveRoutingSource(
  captureMode: 'system' | 'device' | 'daw',
  sources: CaptureSourceDescriptor[],
  selectedId: string | null,
): CaptureSourceDescriptor | null {
  if (captureMode === 'daw') return null
  const defaultSentinel = captureMode === 'system' ? DEFAULT_SYSTEM_SOURCE_ID : null
  if (selectedId && selectedId !== defaultSentinel) {
    return sources.find((source) => source.id === selectedId) ?? null
  }
  return sources.find((source) => source.id !== defaultSentinel && source.isDefault)
    ?? sources.find((source) => source.id !== defaultSentinel)
    ?? null
}

const WINDOW_BACKGROUND_MODES: readonly WindowBackgroundMode[] = ['solid', 'blurred', 'clear']

const WINDOW_BACKGROUND_MODE_LABELS: Record<WindowBackgroundMode, string> = {
  solid: 'Solid',
  blurred: 'Blurred',
  clear: 'Clear',
}

const WINDOW_BACKGROUND_MODE_TITLES: Record<WindowBackgroundMode, string> = {
  solid: 'Opaque themed background',
  blurred: 'Desktop shows through, blurred',
  clear: 'Desktop shows through, crisp',
}

const WINDOW_BACKGROUND_SET_THROTTLE_MS = 60

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message
    ? error.message
    : fallback
}

type ThemeCreditSource = {
  credit?: string
  website?: string
  description?: string
} | null | undefined

type ThemeOptionLabelSource = {
  name: string
  credit?: string
}

export function resolveThemeOptionLabel(theme: ThemeOptionLabelSource): string {
  const credit = typeof theme.credit === 'string' && theme.credit.trim()
    ? theme.credit.trim()
    : null

  return credit ? `${theme.name} - ${credit}` : theme.name
}

export function resolveThemeCreditDetails(theme: ThemeCreditSource): {
  credit: string | null
  url: string | null
  description: string | null
} {
  const credit = typeof theme?.credit === 'string' && theme.credit.trim()
    ? theme.credit.trim()
    : null

  if (!credit) {
    return { credit: null, url: null, description: null }
  }

  const website = typeof theme?.website === 'string' && theme.website.trim()
    ? theme.website.trim()
    : null
  const description = typeof theme?.description === 'string' && theme.description.trim()
    ? theme.description.trim()
    : null

  if (!website) {
    return { credit, url: null, description }
  }

  try {
    const parsed = new URL(website)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return { credit, url: parsed.toString(), description }
    }
  } catch {
    // Invalid URLs fall back to plain credit text.
  }

  return { credit, url: null, description }
}

function DockedFpsReadout({ frameScheduler, active }: { frameScheduler: FrameScheduler, active: boolean }): JSX.Element {
  const ref = useRef<HTMLSpanElement>(null)
  const [fps, setFps] = useState<number | null>(null)

  useLayoutEffect(() => {
    const doc = ref.current?.ownerDocument
    if (!active || !doc) {
      setFps(null)
      return
    }

    let unsubscribe: (() => void) | undefined
    const syncVisibility = (): void => {
      if (doc.hidden) {
        unsubscribe?.()
        unsubscribe = undefined
        setFps(null)
      } else if (!unsubscribe) {
        unsubscribe = frameScheduler.subscribeToActualFps(setFps)
      }
    }
    syncVisibility()
    doc.addEventListener('visibilitychange', syncVisibility)
    return () => {
      doc.removeEventListener('visibilitychange', syncVisibility)
      unsubscribe?.()
    }
  }, [active, frameScheduler])

  return <span ref={ref} className="bottom-bar__readout" title="Docked visualizer render rate">{fps ?? '-'} fps</span>
}

export default function BottomBar({ frameScheduler, visible, onClose, onHeightChange }: BottomBarProps): JSX.Element {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const idPrefix = useId()
  const [activeTab, setActiveTab] = useState<BottomBarTab>(lastBottomBarTab)
  const selectTab = (tab: BottomBarTab): void => {
    lastBottomBarTab = tab
    setActiveTab(tab)
  }
  const [isRefreshingThemes, setIsRefreshingThemes] = useState(false)
  const windowBackground = useWindowBackgroundStore((s) => s.stored)
  const previewWindowBackground = useWindowBackgroundStore((s) => s.previewBackground)
  const setWindowBackground = useWindowBackgroundStore((s) => s.setBackground)
  const supportsBlurredBackground = getRendererWindowCapabilities().supportsBlurredBackground
  const pendingWindowBackgroundRef = useRef<WindowBackgroundState | null>(null)
  const windowBackgroundFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const queueWindowBackgroundSave = (next: WindowBackgroundState): void => {
    previewWindowBackground(next)
    pendingWindowBackgroundRef.current = next
    if (windowBackgroundFlushTimerRef.current) return

    windowBackgroundFlushTimerRef.current = setTimeout(() => {
      windowBackgroundFlushTimerRef.current = null
      const pending = pendingWindowBackgroundRef.current
      pendingWindowBackgroundRef.current = null
      if (pending) {
        void setWindowBackground(pending)
      }
    }, WINDOW_BACKGROUND_SET_THROTTLE_MS)
  }

  const handleWindowBackgroundMode = (mode: WindowBackgroundMode): void => {
    if (mode === windowBackground.mode) return
    void setWindowBackground({ ...windowBackground, mode })
  }

  const hiddenScopes = useSettingsStore((s) => s.hiddenScopes)
  const scopeOrder = useSettingsStore((s) => s.scopeOrder)
  const toggleScope = useSettingsStore((s) => s.toggleScope)
  const linkedAnalysis = useSettingsStore((s) => s.analysisSettings.linkedAnalysis)
  const updateAnalysisSettings = useSettingsStore((s) => s.updateAnalysisSettings)
  const frameTarget = usePerformanceStore((s) => s.frameTarget)
  const setFrameTarget = usePerformanceStore((s) => s.setFrameTarget)
  const {
    themes,
    activeTheme,
    activeThemeId,
    loadTheme,
    reloadThemes,
    showThemesFolder,
  } = useThemeStore()
  const nowPlayingState = useNowPlayingStore((s) => s.nowPlayingState)
  const retryNowPlayingProvider = useNowPlayingStore((s) => s.retryProvider)
  const openNowPlayingConfigWindow = useNowPlayingStore((s) => s.openConfigWindow)

  const {
    systemSources,
    devices,
    dawSources,
    selectedSystemSourceId,
    selectedDeviceId,
    selectedDawSourceId,
    captureMode,
    isCapturing,
    captureStatus,
    activeSourceId,
    captureError,
    captureNotice,
    inputGainDb,
    rollingCaptureSeconds,
    rollingCaptureFormat,
    rollingCaptureStatus,
    channelRoutingBySource,
    equalizer,
    undoEqualizer,
    clearCaptureNotice,
    selectSystemSource,
    selectDevice,
    selectDawSource,
    startCapture,
    setInputGain,
    setChannelRouting,
    setUndoEqualizer,
    setRollingCaptureSeconds,
    setRollingCaptureFormat,
    revealRollingCaptureFolder,
  } = useAudioStore()
  const showBanner = useUiStore((s) => s.showBanner)
  const settingsOpen = useUiStore((s) => s.settingsOpen)
  const desktopIntegration = useDesktopIntegrationStore((s) => s.snapshot)
  const desktopIntegrationBusy = useDesktopIntegrationStore((s) => s.busy)
  const desktopIntegrationError = useDesktopIntegrationStore((s) => s.error)
  const setCloseToTray = useDesktopIntegrationStore((s) => s.setCloseToTray)
  const setOpenAtLogin = useDesktopIntegrationStore((s) => s.setOpenAtLogin)
  const setLoginLaunchMode = useDesktopIntegrationStore((s) => s.setLoginLaunchMode)

  useLayoutEffect(() => {
    if (!onHeightChange || !rootRef.current) return

    const rootElement = rootRef.current
    let frameId = 0

    const reportHeight = (): void => {
      cancelAnimationFrame(frameId)
      frameId = requestAnimationFrame(() => {
        onHeightChange(Math.ceil(rootElement.getBoundingClientRect().height))
      })
    }

    reportHeight()

    const resizeObserver = new ResizeObserver(() => {
      reportHeight()
    })

    resizeObserver.observe(rootElement)

    return () => {
      cancelAnimationFrame(frameId)
      resizeObserver.disconnect()
    }
  }, [onHeightChange])

  const handleSourceChange = async (value: string): Promise<void> => {
    if (value.startsWith('system:')) {
      const sourceId = value.slice('system:'.length)
      await selectSystemSource(sourceId)
      await startCapture()
      return
    }

    if (value.startsWith('device:')) {
      const deviceId = value.slice('device:'.length)
      await selectDevice(deviceId === DEFAULT_INPUT_DEVICE_ID ? null : deviceId)
      await startCapture()
      return
    }

    if (value.startsWith('daw:')) {
      const sourceId = value.slice('daw:'.length)
      await selectDawSource(sourceId)
      await startCapture()
    }
  }

  const visibleSystemSources: CaptureSourceDescriptor[] = systemSources.length
    ? systemSources
    : [{ id: DEFAULT_SYSTEM_SOURCE_ID, label: 'Default Output', kind: 'system', isDefault: true }]
  const defaultSystemSourceId = visibleSystemSources[0]?.id ?? DEFAULT_SYSTEM_SOURCE_ID
  const matchingDawSources = dawSources.filter((source) => (
    source.id === selectedDawSourceId || source.persistentId === selectedDawSourceId
  ))
  const selectedDawLiveSourceId = captureMode === 'daw'
    && activeSourceId
    && dawSources.some((source) => source.id === activeSourceId)
    ? activeSourceId
    : matchingDawSources.length === 1
      ? matchingDawSources[0]!.id
      : null

  const selectedSourceValue = captureMode === 'system'
    ? `system:${selectedSystemSourceId ?? defaultSystemSourceId}`
    : captureMode === 'device'
      ? `device:${selectedDeviceId ?? DEFAULT_INPUT_DEVICE_ID}`
      : `daw:${selectedDawLiveSourceId ?? selectedDawSourceId ?? ''}`

  const routingSource = captureMode === 'system'
    ? resolveRoutingSource(captureMode, visibleSystemSources, selectedSystemSourceId)
    : resolveRoutingSource(captureMode, devices, selectedDeviceId)
  const routingChannels = routingSource?.channelRoutingAvailable
    ? routingSource.channels ?? Array.from(
      { length: Math.max(1, routingSource.channelCount ?? 1) },
      (_, index) => ({ index, label: `Channel ${index + 1}` }),
    )
    : []
  const routingKey = routingSource
    ? getCaptureRoutingStorageKey(
      routingSource.kind === 'system' ? 'system' : 'device',
      routingSource.id,
    )
    : null
  const selectedChannelRouting = normalizeCaptureChannelRouting(
    routingKey ? channelRoutingBySource[routingKey] : undefined,
    routingChannels.length,
  )

  const indicatorLabel = captureStatus === 'waiting'
    ? 'Waiting'
    : captureStatus === 'connecting'
      ? 'Connecting'
      : captureStatus === 'error'
        ? 'Capture failed'
        : isCapturing
          ? 'Capturing'
          : 'Idle'

  const themeEntries = Object.entries(themes)
  const themeCredit = resolveThemeCreditDetails(activeTheme)

  const handleThemeChange = async (value: string): Promise<void> => {
    await loadTheme(value)
  }

  const handleRetryCapture = async (): Promise<void> => {
    clearCaptureNotice()
    await startCapture()
  }

  const handleUseDefaultSource = async (): Promise<void> => {
    clearCaptureNotice()
    if (captureMode === 'system') {
      await selectSystemSource(defaultSystemSourceId)
    } else {
      await selectDevice(null)
    }
    await startCapture()
  }

  const handleRetryNowPlaying = async (): Promise<void> => {
    const providerId = nowPlayingState.activeProviderId
      ?? nowPlayingState.providerPriority.find((candidate) => {
        const provider = nowPlayingState.providers[candidate]
        return provider.available && provider.isConfigured
      })

    if (!providerId) {
      await openNowPlayingConfigWindow()
      return
    }

    try {
      await retryNowPlayingProvider(providerId)
    } catch (error) {
      showBanner({
        tone: 'error',
        message: getErrorMessage(error, 'Could not reconnect the provider.'),
        actions: [],
      })
    }
  }

  const handleShowThemesFolder = async (): Promise<void> => {
    try {
      await showThemesFolder()
    } catch (error) {
      showBanner({
        tone: 'error',
        message: getErrorMessage(error, 'Could not open the themes folder.'),
        actions: [],
      })
    }
  }

  const handleRevealRollingCaptureFolder = async (): Promise<void> => {
    try {
      await revealRollingCaptureFolder()
    } catch (error) {
      showBanner({
        tone: 'error',
        message: getErrorMessage(error, 'Could not open the Prism Captures folder.'),
        actions: [],
      })
    }
  }

  const handleReloadThemes = async (): Promise<void> => {
    if (isRefreshingThemes) {
      return
    }

    setIsRefreshingThemes(true)
    try {
      await reloadThemes()
    } catch (error) {
      showBanner({
        tone: 'error',
        message: getErrorMessage(error, 'Could not refresh themes.'),
        actions: [],
      })
    } finally {
      setIsRefreshingThemes(false)
    }
  }

  const handleOpenThemeWebsite = async (url: string): Promise<void> => {
    try {
      await window.electronAPI.openExternalUrl(url)
    } catch (error) {
      showBanner({
        tone: 'error',
        message: getErrorMessage(error, 'Could not open the theme website.'),
        actions: [],
      })
    }
  }

  const currentNowPlayingProviderId = nowPlayingState.activeProviderId
    ?? nowPlayingState.providerPriority.find((providerId) => {
      const provider = nowPlayingState.providers[providerId]
      return provider.available && provider.isConfigured
    })
    ?? null
  const currentNowPlayingProvider = currentNowPlayingProviderId
    ? nowPlayingState.providers[currentNowPlayingProviderId]
    : null
  const nowPlayingStatusLabel = nowPlayingState.onboardingRequired
    ? 'Not set up'
    : currentNowPlayingProvider?.connectionState === 'connected'
      ? 'Connected'
      : currentNowPlayingProvider?.connectionState === 'connecting'
        ? 'Connecting'
        : currentNowPlayingProvider?.connectionState === 'error'
          ? 'Error'
          : 'Idle'
  const nowPlayingSummary = nowPlayingState.onboardingRequired
    ? 'Connect Astra or use local playback through Spotify, TIDAL, or Other players.'
    : `Priority: ${nowPlayingState.providerPriority
      .map((providerId) => nowPlayingState.definitions[providerId].label)
      .join(' → ')}`
  const captureMessage = captureError ?? captureNotice
  const rollingCaptureStatusLabel = rollingCaptureSeconds === null
    ? 'Off'
    : rollingCaptureStatus.ready
      ? 'Ready'
      : rollingCaptureStatus.hasAudio
        ? 'Filling'
        : 'Waiting'
  const nowPlayingErrorMessage = currentNowPlayingProvider?.lastError ?? currentNowPlayingProvider?.lastControlError ?? null
  const nowPlayingDetail = nowPlayingErrorMessage
    ? `${currentNowPlayingProviderId ? `${nowPlayingState.definitions[currentNowPlayingProviderId].label} · ` : ''}${nowPlayingErrorMessage}`
    : currentNowPlayingProviderId
      ? `${nowPlayingState.definitions[currentNowPlayingProviderId].label} · ${nowPlayingSummary}`
      : nowPlayingSummary
  const canUseDefaultSource = captureMode === 'system'
    ? selectedSystemSourceId !== defaultSystemSourceId
    : captureMode === 'device' && selectedDeviceId !== null
  const loginItemStatusMessage = desktopIntegration.loginItemStatus === 'requires-approval'
    ? 'Approval required in system login settings'
    : desktopIntegration.loginItemStatus === 'blocked'
      ? 'Disabled in system startup settings'
      : desktopIntegration.loginItemStatus === 'unavailable'
        ? 'Open at login is available in packaged builds'
        : desktopIntegrationError

  const selectedSourceLabel = captureMode === 'system'
    ? visibleSystemSources.find((source) => source.id === (selectedSystemSourceId ?? defaultSystemSourceId))?.label
      ?? 'Default Output'
    : captureMode === 'device'
      ? selectedDeviceId
        ? devices.find((device) => device.id === selectedDeviceId)?.label || `Input ${selectedDeviceId.slice(0, 8)}`
        : 'Default Input'
      : dawSources.find((source) => source.id === selectedDawLiveSourceId)?.label ?? 'DAW bridge'
  const captureTone: StatusTone | null = captureStatus === 'idle' ? null : captureStatus
  const rollingCaptureTone: StatusTone | null = rollingCaptureSeconds === null
    ? null
    : rollingCaptureStatus.ready ? 'capturing' : 'waiting'
  const nowPlayingConnection = currentNowPlayingProvider?.connectionState
  const nowPlayingTone: StatusTone | null = nowPlayingConnection === 'connected'
    || nowPlayingConnection === 'connecting'
    || nowPlayingConnection === 'error'
    ? nowPlayingConnection
    : null

  const panelProps = (tab: BottomBarTab): {
    role: 'tabpanel'
    id: string
    'aria-labelledby': string
    className: string
    inert: boolean
  } => ({
    role: 'tabpanel',
    id: tabPanelId(idPrefix, tab),
    'aria-labelledby': tabId(idPrefix, tab),
    className: `bottom-bar__panel ${activeTab === tab ? 'is-active' : ''}`.trim(),
    // Every panel stays laid out so the bar keeps the height of its tallest
    // panel and switching tabs never resizes the window.
    inert: activeTab !== tab,
  })

  return (
    <div className="bottom-bar" ref={rootRef}>
      <div className="bottom-bar__head">
        <TabStrip
          className="bottom-bar__tabs"
          label="Global settings"
          idPrefix={idPrefix}
          value={activeTab}
          tabs={BOTTOM_BAR_TABS}
          onChange={selectTab}
        />
        <div className="bottom-bar__status">
          <StatusIndicator tone={captureTone} label={indicatorLabel} />
          <span className="bottom-bar__meta" title={selectedSourceLabel}>{selectedSourceLabel}</span>
        </div>
        <button
          type="button"
          className="bottom-bar__close"
          onClick={onClose}
          title="Close settings"
          aria-label="Close settings"
        >
          <CloseIcon />
        </button>
      </div>

      <div className="bottom-bar__panels">
        <section {...panelProps('modules')}>
          <ChipRow label="Modules">
            {SCOPE_KINDS.map((kind) => (
              <ToggleChip
                key={kind}
                label={SCOPE_SETTINGS_LABELS[kind]}
                active={scopeOrder.includes(kind) && !hiddenScopes.has(kind)}
                onClick={() => toggleScope(kind)}
              />
            ))}
          </ChipRow>
          <span className="bottom-bar__divider" aria-hidden="true" />
          <SwitchField
            label="Linked analysis"
            checked={linkedAnalysis}
            onChange={(checked) => updateAnalysisSettings({ linkedAnalysis: checked })}
            title="Link compatible frequency, history, and amplitude guides across scopes"
          />
        </section>

        <section {...panelProps('audio')}>
          <SelectField
            label="Source"
            fieldClassName="bottom-bar__field bottom-bar__field--source"
            aria-label="Audio source"
            value={selectedSourceValue}
            onChange={(event) => {
              void handleSourceChange(event.target.value)
            }}
          >
            <optgroup label="Output Devices">
              {visibleSystemSources.map((source) => (
                <option key={source.id} value={`system:${source.id}`}>
                  {source.isDefault && !source.label.toLowerCase().includes('default')
                    ? `${source.label} (Default)`
                    : source.label}
                </option>
              ))}
            </optgroup>
            <optgroup label="Input Devices">
              <option value={`device:${DEFAULT_INPUT_DEVICE_ID}`}>Default Input</option>
              {devices.filter((device) => device.id !== 'default').map((device) => (
                <option key={device.id} value={`device:${device.id}`}>
                  {device.label || `Input ${device.id.slice(0, 8)}`}
                </option>
              ))}
            </optgroup>
            <optgroup label="DAW Bridges">
              {captureMode === 'daw'
                && selectedDawSourceId
                && !selectedDawLiveSourceId ? (
                  <option value={`daw:${selectedDawSourceId}`}>
                    Waiting for selected bridge…
                  </option>
                ) : null}
              {dawSources.length === 0 && captureMode !== 'daw' ? (
                <option value="daw:" disabled>No bridges connected</option>
              ) : null}
              {dawSources.map((source) => (
                <option key={source.id} value={`daw:${source.id}`}>
                  {source.label}
                </option>
              ))}
            </optgroup>
          </SelectField>

          {routingChannels.length > 0 ? (
            <div className="bottom-bar__routing" role="group" aria-label="Channel routing">
              <span className="bottom-bar__routing-label" aria-hidden="true">Routing</span>
              <ChannelRoutingMatrix
                activityEnabled={settingsOpen && activeTab === 'audio'}
                sourceKey={routingKey}
                channels={routingChannels}
                routing={selectedChannelRouting}
                onChange={setChannelRouting}
              />
            </div>
          ) : null}

          <ValueStrip
            className="bottom-bar__strip"
            label="Trim"
            value={inputGainDb}
            min={-12}
            max={12}
            step={0.5}
            format={formatTrim}
            defaultValue={0}
            onChange={setInputGain}
          />

          {equalizer?.active ? (
            <>
              <SwitchField
                label="Undo EQ"
                checked={undoEqualizer}
                onChange={setUndoEqualizer}
                title="Equalizer APO applies your EQ before the audio reaches Prism. With Undo EQ on, Prism takes that EQ back out, so scopes and saved clips use the original audio. What you hear stays the same."
              />
              {undoEqualizer && equalizer.problems.length > 0 ? (
                <StatusIndicator
                  tone="waiting"
                  label={equalizer.undone ? 'EQ partly undone' : 'EQ not undone'}
                  title={equalizer.problems.join('\n')}
                />
              ) : null}
            </>
          ) : null}

          {captureMessage ? (
            <div className="bottom-bar__message">
              <span className={captureError ? 'settings-error-text' : 'settings-info-text'} title={captureMessage}>
                {captureMessage}
              </span>
              <SettingsAction
                onClick={() => {
                  void handleRetryCapture()
                }}
              >
                Retry
              </SettingsAction>
              {canUseDefaultSource ? (
                <SettingsAction
                  quiet
                  onClick={() => {
                    void handleUseDefaultSource()
                  }}
                >
                  Use default
                </SettingsAction>
              ) : null}
              {!captureError && captureNotice ? (
                <SettingsAction quiet onClick={clearCaptureNotice}>Dismiss</SettingsAction>
              ) : null}
            </div>
          ) : null}
        </section>

        <section {...panelProps('clip')}>
          <SegmentedField
            label="Length"
            value={rollingCaptureSeconds}
            options={ROLLING_CAPTURE_OPTIONS}
            onChange={(seconds) => setRollingCaptureSeconds(seconds)}
          />
          <StatusIndicator
            tone={rollingCaptureTone}
            label={rollingCaptureStatusLabel}
            title={rollingCaptureSeconds === null
              ? 'Rolling capture uses no recorder memory while off'
              : `Keeps up to ${rollingCaptureSeconds} seconds in memory`}
          />
          <SegmentedField
            label="WAV"
            value={rollingCaptureFormat}
            options={CLIP_FORMAT_OPTIONS}
            onChange={setRollingCaptureFormat}
          />
          <SettingsAction
            quiet
            title="Open the Prism Captures folder"
            onClick={() => {
              void handleRevealRollingCaptureFolder()
            }}
          >
            Open folder
          </SettingsAction>
        </section>

        <section {...panelProps('appearance')}>
          <SelectField
            label="Theme"
            fieldClassName="bottom-bar__field bottom-bar__field--theme"
            aria-label="Theme"
            value={activeThemeId ?? ''}
            onChange={(event) => {
              void handleThemeChange(event.target.value)
            }}
          >
            {themeEntries.map(([id, theme]) => (
              <option key={id} value={id}>
                {resolveThemeOptionLabel(theme)}
              </option>
            ))}
          </SelectField>
          {themeCredit.credit ? (
            <span
              className="bottom-bar__theme-metadata"
              title={[themeCredit.credit, themeCredit.description].filter(Boolean).join(' · ')}
            >
              {themeCredit.url ? (
                <a
                  className="bottom-bar__theme-credit bottom-bar__theme-credit--link"
                  href={themeCredit.url}
                  onClick={(event) => {
                    event.preventDefault()
                    void handleOpenThemeWebsite(themeCredit.url!)
                  }}
                >
                  By {themeCredit.credit}
                </a>
              ) : (
                <span className="bottom-bar__theme-credit">By {themeCredit.credit}</span>
              )}
              {themeCredit.description ? (
                <span className="bottom-bar__theme-description">
                  <span className="bottom-bar__theme-separator" aria-hidden="true">·</span>
                  <span>{themeCredit.description}</span>
                </span>
              ) : null}
            </span>
          ) : null}
          <SettingsAction
            quiet
            onClick={() => {
              void handleReloadThemes()
            }}
            disabled={isRefreshingThemes}
          >
            {isRefreshingThemes ? 'Refreshing…' : 'Refresh'}
          </SettingsAction>
          <SettingsAction
            quiet
            title="Open the Prism Themes folder"
            onClick={() => {
              void handleShowThemesFolder()
            }}
          >
            Open folder
          </SettingsAction>

          <span className="bottom-bar__divider" aria-hidden="true" />

          <SegmentedField
            label="Background"
            value={windowBackground.mode}
            options={WINDOW_BACKGROUND_MODES.map((mode) => {
              const unsupported = mode === 'blurred' && !supportsBlurredBackground
              return {
                value: mode,
                label: WINDOW_BACKGROUND_MODE_LABELS[mode],
                title: unsupported ? 'Blurred background requires Windows 11' : WINDOW_BACKGROUND_MODE_TITLES[mode],
                disabled: unsupported,
              }
            })}
            onChange={handleWindowBackgroundMode}
          />
          <ValueStrip
            className="bottom-bar__strip"
            label="Transparency"
            value={windowBackground.transparency}
            min={0}
            max={100}
            step={1}
            format={formatPercent}
            defaultValue={DEFAULT_WINDOW_TRANSPARENCY}
            disabled={windowBackground.mode === 'solid'}
            title="How much of the desktop shows through. Double-click to reset."
            onChange={(transparency) => {
              queueWindowBackgroundSave({ ...windowBackground, transparency })
            }}
          />
          {windowBackground.mode !== 'solid' ? (
            <span className="bottom-bar__meta" title="Window snapping is disabled in this mode">
              Window snapping is disabled in this mode
            </span>
          ) : null}
        </section>

        <section {...panelProps('nowPlaying')}>
          <StatusIndicator tone={nowPlayingTone} label={nowPlayingStatusLabel} />
          <span
            className={`bottom-bar__meta bottom-bar__now-playing-summary ${nowPlayingErrorMessage ? 'is-error' : ''}`.trim()}
            title={nowPlayingDetail}
          >
            {nowPlayingDetail}
          </span>
          {nowPlayingErrorMessage ? (
            <SettingsAction
              onClick={() => {
                void handleRetryNowPlaying()
              }}
            >
              Retry
            </SettingsAction>
          ) : null}
          <SettingsAction
            onClick={() => {
              void openNowPlayingConfigWindow()
            }}
          >
            Configure…
          </SettingsAction>
        </section>

        <section {...panelProps('system')}>
          <SwitchField
            label="Open at login"
            checked={desktopIntegration.openAtLogin}
            disabled={desktopIntegrationBusy || desktopIntegration.loginItemStatus === 'unavailable'}
            onChange={(checked) => void setOpenAtLogin(checked)}
          />
          <SelectField
            label="At login"
            fieldClassName="bottom-bar__field bottom-bar__field--narrow"
            aria-label="Login behavior"
            value={desktopIntegration.loginLaunchMode}
            disabled={desktopIntegrationBusy || !desktopIntegration.openAtLogin}
            onChange={(event) => {
              void setLoginLaunchMode(event.target.value === 'tray' ? 'tray' : 'show')
            }}
            title="What Prism should show when opened automatically at login"
          >
            <option value="show">Show Prism</option>
            <option value="tray">Start in tray</option>
          </SelectField>
          <SwitchField
            label="Close to tray"
            checked={desktopIntegration.closeToTray}
            disabled={desktopIntegrationBusy}
            onChange={(checked) => void setCloseToTray(checked)}
            title="Closing Prism hides every Prism window; use the tray menu to quit"
          />
          {loginItemStatusMessage ? (
            <span
              className={`${desktopIntegrationError ? 'settings-error-text' : 'settings-info-text'} bottom-bar__desktop-status`.trim()}
              role="status"
              title={loginItemStatusMessage}
            >
              {loginItemStatusMessage}
            </span>
          ) : null}

          <span className="bottom-bar__divider" aria-hidden="true" />

          <SegmentedField
            label="Frame rate"
            value={frameTarget}
            options={FRAME_TARGET_OPTIONS}
            onChange={setFrameTarget}
          />
          <DockedFpsReadout frameScheduler={frameScheduler} active={visible && activeTab === 'system'} />
        </section>
      </div>
    </div>
  )
}
