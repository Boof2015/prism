import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { WindowDockingSnapshot } from '../types/windowDocking'
import type { MainWindowSettingsLayout, MainWindowSettingsRequest } from '../types/mainWindowSettings'
import type { SpectrumReferenceImportState } from '../types/spectrumReference'
import type { AppBuildInfo } from '../types/appBuildInfo'
import type { AudioClipDragPayload } from '../types/audioClip'
import type { CaptureBackendSupport } from '../types/capture'
import type { NativeCaptureAPI } from '../types/nativeCapture'
import type {
  NowPlayingControlCommand,
  NowPlayingProviderConfigMutationMap,
  NowPlayingProviderId,
  NowPlayingState,
} from '../types/nowPlaying'
import type {
  ScopePopoutAudioBatch,
  ScopePopoutSessionState,
  ScopePopoutSnapshot,
  ScopePopoutSyncStateMap,
  WindowBounds,
} from '../types/popout'
import type { ProfileMenuRequest } from '../types/profileMenu'
import type {
  LegacyProfileMigrationPayload,
  LegacyProfileMigrationResult,
  Profile,
  ProfileLibrarySnapshot,
} from '../types/profile'
import type { ScopeKind } from '../types/scope'
import type { LinkedAnalysisMessage } from '../types/analysis'
import type {
  LegacyThemeMigrationPayload,
  LegacyThemeMigrationResult,
  ResolvedInterfaceTheme,
  ThemeLibrarySnapshot,
} from '../types/theme'
import type { DialogConfig, DialogLayout, DialogOptions, DialogResult } from '../types/dialog'
import type { UpdateCheckResult } from '../types/updates'
import type { WindowCapabilities } from '../types/windowCapabilities'
import type { ResizeDirection } from '../types/windowResize'
import type { WindowBackgroundSnapshot, WindowBackgroundState } from '../types/windowState'
import type {
  DesktopIntegrationSnapshot,
  LoginLaunchMode,
  TrayRendererCommand,
  TrayRendererState,
} from '../types/desktopIntegration'
import type { VisualizerDSP } from '../renderer/audio/native/visualizer-dsp'
import { resolveWindowCapabilities } from '../shared/windowCapabilities'
import { getCaptureBackendSupport } from './captureSupport'
import type {
  DawBridgeAudioBatch,
  DawBridgeSnapshot,
} from '../types/dawBridge'

type NativeAddonModule = VisualizerDSP & NativeCaptureAPI
const windowCapabilities: WindowCapabilities = resolveWindowCapabilities({
  platform: process.platform,
  argv: process.argv,
  env: process.env,
  osVersion: process.getSystemVersion(),
})

// Expose Electron API to renderer
contextBridge.exposeInMainWorld('electronAPI', {
  docking: {
    get: (): Promise<WindowDockingSnapshot> => ipcRenderer.invoke('window:docking-get'),
    setEnabled: (enabled: boolean): Promise<WindowDockingSnapshot | null> => ipcRenderer.invoke('window:docking-set', enabled),
    onChanged: (callback: (snapshot: WindowDockingSnapshot) => void) => {
      const listener = (_event: unknown, snapshot: WindowDockingSnapshot): void => callback(snapshot)
      ipcRenderer.on('window:docking-changed', listener)
      return () => ipcRenderer.removeListener('window:docking-changed', listener)
    },
    showSettings: (height: number): Promise<boolean> => ipcRenderer.invoke('window:docked-settings-show', height),
    closeSettings: (): void => ipcRenderer.send('window:docked-settings-close'),
    onSettingsClosed: (callback: () => void) => {
      ipcRenderer.on('window:docked-settings-closed', callback)
      return () => ipcRenderer.removeListener('window:docked-settings-closed', callback)
    },
  },
  referenceTracks: {
    getState: () => ipcRenderer.invoke('reference-tracks:get-state') as Promise<SpectrumReferenceImportState>,
    choose: () => ipcRenderer.invoke('reference-tracks:choose') as Promise<void>,
    importFile: (file: File) => ipcRenderer.invoke('reference-tracks:import', webUtils.getPathForFile(file)) as Promise<void>,
    cancel: () => ipcRenderer.invoke('reference-tracks:cancel') as Promise<void>,
    subscribe: (callback: (state: SpectrumReferenceImportState) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, state: SpectrumReferenceImportState): void => callback(state)
      ipcRenderer.on('reference-tracks:state', handler)
      return () => ipcRenderer.removeListener('reference-tracks:state', handler)
    },
  },
  platform: process.platform,
  windowCapabilities,
  getAppBuildInfo: () => ipcRenderer.invoke('app:get-build-info') as Promise<AppBuildInfo>,
  requestMicrophoneAccess: () => ipcRenderer.invoke('audio:request-microphone-access') as Promise<boolean>,
  minimize: () => ipcRenderer.send('window:minimize'),
  close: () => ipcRenderer.send('window:close'),
  desktopIntegration: {
    get: () => ipcRenderer.invoke('desktop-integration:get') as Promise<DesktopIntegrationSnapshot>,
    setCloseToTray: (enabled: boolean) => ipcRenderer.invoke(
      'desktop-integration:set-close-to-tray',
      enabled,
    ) as Promise<DesktopIntegrationSnapshot>,
    setOpenAtLogin: (enabled: boolean) => ipcRenderer.invoke(
      'desktop-integration:set-open-at-login',
      enabled,
    ) as Promise<DesktopIntegrationSnapshot>,
    setLoginLaunchMode: (mode: LoginLaunchMode) => ipcRenderer.invoke(
      'desktop-integration:set-login-launch-mode',
      mode,
    ) as Promise<DesktopIntegrationSnapshot>,
    onChanged: (callback: (snapshot: DesktopIntegrationSnapshot) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, snapshot: DesktopIntegrationSnapshot): void => {
        callback(snapshot)
      }
      ipcRenderer.on('desktop-integration:changed', handler)
      return () => ipcRenderer.removeListener('desktop-integration:changed', handler)
    },
  },
  trayControls: {
    markReady: () => ipcRenderer.send('tray-controls:renderer-ready'),
    markNotReady: () => ipcRenderer.send('tray-controls:renderer-not-ready'),
    publishState: (state: TrayRendererState) => ipcRenderer.send('tray-controls:publish-state', state),
    onCommand: (callback: (command: TrayRendererCommand) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, command: TrayRendererCommand): void => callback(command)
      ipcRenderer.on('tray-controls:command', handler)
      return () => ipcRenderer.removeListener('tray-controls:command', handler)
    },
  },
  startWindowMove: () => ipcRenderer.send('window:start-move'),
  stopWindowMove: () => ipcRenderer.send('window:stop-move'),
  startWindowResize: (edge: ResizeDirection) => ipcRenderer.send('window:start-resize', edge),
  stopWindowResize: () => ipcRenderer.send('window:stop-resize'),
  setWindowBounds: (bounds: WindowBounds) => ipcRenderer.send('window:set-bounds', bounds),
  getWindowBounds: () => ipcRenderer.invoke('window:get-bounds') as Promise<WindowBounds | null>,
  repositionWindow: (position: 'top' | 'bottom') => ipcRenderer.send('window:reposition', position),
  toggleAlwaysOnTop: () => ipcRenderer.send('window:toggle-always-on-top'),
  isAlwaysOnTop: () => ipcRenderer.invoke('window:is-always-on-top'),
  getWindowBackground: () => ipcRenderer.invoke('window:get-background') as Promise<WindowBackgroundSnapshot>,
  setWindowBackground: (state: WindowBackgroundState) => ipcRenderer.invoke('window:set-background', state) as Promise<WindowBackgroundSnapshot>,
  isCursorInsideWindow: () => ipcRenderer.invoke('window:is-cursor-inside') as Promise<boolean>,
  getCaptureBackendSupport: async () => {
    const nativeSupport = getCaptureBackendSupport(process.platform, nativeCaptureAPI)
    const bridgeSnapshot = await ipcRenderer.invoke('daw-bridge:get-snapshot') as DawBridgeSnapshot
    return {
      ...nativeSupport,
      dawBridge: {
        kind: 'daw-bridge',
        available: bridgeSnapshot.available,
        reason: bridgeSnapshot.reason,
      },
    } as CaptureBackendSupport
  },
  dawBridge: {
    getSnapshot: () => ipcRenderer.invoke('daw-bridge:get-snapshot') as Promise<DawBridgeSnapshot>,
    selectSource: (sourceId: string | null) => ipcRenderer.invoke(
      'daw-bridge:select-source',
      sourceId,
    ) as Promise<DawBridgeSnapshot>,
    onSnapshot: (callback: (snapshot: DawBridgeSnapshot) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, snapshot: DawBridgeSnapshot): void => callback(snapshot)
      ipcRenderer.on('daw-bridge:snapshot', handler)
      return () => ipcRenderer.removeListener('daw-bridge:snapshot', handler)
    },
    onAudioBatch: (callback: (batch: DawBridgeAudioBatch) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, batch: DawBridgeAudioBatch): void => callback(batch)
      ipcRenderer.on('daw-bridge:audio-batch', handler)
      return () => ipcRenderer.removeListener('daw-bridge:audio-batch', handler)
    },
  },
  audioClips: {
    startDrag: (payload: AudioClipDragPayload) => ipcRenderer.send('audio-clips:start-drag', payload),
    revealFolder: () => ipcRenderer.invoke('audio-clips:reveal-folder') as Promise<void>,
    onDragError: (callback: (message: string) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, message: string): void => callback(message)
      ipcRenderer.on('audio-clips:drag-error', handler)
      return () => ipcRenderer.removeListener('audio-clips:drag-error', handler)
    },
  },
  getNowPlayingState: () => ipcRenderer.invoke('now-playing:get-state') as Promise<NowPlayingState>,
  setNowPlayingConsumerActive: (active: boolean) => ipcRenderer.invoke('now-playing:set-active', active) as Promise<NowPlayingState>,
  saveNowPlayingProviderConfig: <K extends NowPlayingProviderId>(providerId: K, config: NowPlayingProviderConfigMutationMap[K]) => {
    return ipcRenderer.invoke('now-playing:save-provider-config', providerId, config) as Promise<NowPlayingState>
  },
  setNowPlayingProviderPriority: (providerPriority: NowPlayingProviderId[]) => {
    return ipcRenderer.invoke('now-playing:set-provider-priority', providerPriority) as Promise<NowPlayingState>
  },
  retryNowPlayingProvider: (providerId: NowPlayingProviderId) => {
    return ipcRenderer.invoke('now-playing:retry-provider', providerId) as Promise<NowPlayingState>
  },
  sendNowPlayingControl: (command: NowPlayingControlCommand) => {
    return ipcRenderer.invoke('now-playing:send-control', command) as Promise<NowPlayingState>
  },
  openNowPlayingConfigWindow: () => ipcRenderer.invoke('now-playing:open-config-window') as Promise<void>,
  getProfileSnapshot: () => ipcRenderer.invoke('profiles:get-snapshot') as Promise<ProfileLibrarySnapshot>,
  saveNewProfile: (name: string, profile: Profile) => ipcRenderer.invoke('profiles:save-new', name, profile) as Promise<ProfileLibrarySnapshot>,
  overwriteProfile: (id: string, profile: Profile) => ipcRenderer.invoke('profiles:overwrite', id, profile) as Promise<ProfileLibrarySnapshot>,
  loadProfile: (id: string) => ipcRenderer.invoke('profiles:load', id) as Promise<ProfileLibrarySnapshot>,
  deleteProfile: (id: string) => ipcRenderer.invoke('profiles:delete', id) as Promise<ProfileLibrarySnapshot>,
  renameProfile: (id: string, name: string) => ipcRenderer.invoke('profiles:rename', id, name) as Promise<ProfileLibrarySnapshot>,
  importProfileDialog: () => ipcRenderer.invoke('profiles:import-dialog') as Promise<ProfileLibrarySnapshot | null>,
  importProfileFromPath: (path: string) => ipcRenderer.invoke('profiles:import-path', path) as Promise<ProfileLibrarySnapshot>,
  promptUnsavedProfileChanges: (profileName: string | null) => {
    return ipcRenderer.invoke('profiles:prompt-unsaved', profileName) as Promise<'save' | 'discard' | 'cancel'>
  },
  revealProfilesFolder: () => ipcRenderer.invoke('profiles:reveal-folder') as Promise<void>,
  migrateLegacyProfiles: (payload: LegacyProfileMigrationPayload) => ipcRenderer.invoke('profiles:migrate-legacy', payload) as Promise<LegacyProfileMigrationResult>,
  getThemeSnapshot: () => ipcRenderer.invoke('themes:get-snapshot') as Promise<ThemeLibrarySnapshot>,
  onExternalThemeActivated: (callback: (snapshot: ThemeLibrarySnapshot) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: ThemeLibrarySnapshot) => callback(snapshot)
    ipcRenderer.on('themes:external-activated', handler)
    return () => ipcRenderer.removeListener('themes:external-activated', handler)
  },
  loadTheme: (id: string) => ipcRenderer.invoke('themes:load', id) as Promise<ThemeLibrarySnapshot>,
  renameTheme: (id: string, name: string) => ipcRenderer.invoke('themes:rename', id, name) as Promise<ThemeLibrarySnapshot>,
  deleteTheme: (id: string) => ipcRenderer.invoke('themes:delete', id) as Promise<ThemeLibrarySnapshot>,
  reloadThemes: () => ipcRenderer.invoke('themes:reload') as Promise<ThemeLibrarySnapshot>,
  importThemeDialog: () => ipcRenderer.invoke('themes:import-dialog') as Promise<ThemeLibrarySnapshot | null>,
  revealThemesFolder: () => ipcRenderer.invoke('themes:reveal-folder') as Promise<void>,
  migrateLegacyTheme: (payload: LegacyThemeMigrationPayload) => ipcRenderer.invoke('themes:migrate-legacy', payload) as Promise<LegacyThemeMigrationResult>,
  openExternalUrl: (url: string) => ipcRenderer.invoke('shell:open-external', url) as Promise<void>,
  updates: {
    checkForUpdates: () => ipcRenderer.invoke('updates:check') as Promise<UpdateCheckResult>,
    openReleasesPage: (releaseUrl?: string) => ipcRenderer.invoke('updates:open-releases-page', releaseUrl) as Promise<void>,
  },
  expandSettings: (panelHeight: number) => ipcRenderer.send('window:expand-settings', panelHeight),
  collapseSettings: (panelHeight: number) => ipcRenderer.send('window:collapse-settings', panelHeight),
  setSettingsHeight: (panelHeight: number) => ipcRenderer.send('window:set-settings-height', panelHeight),
  setMainSettingsLayout: (request: MainWindowSettingsRequest): void => ipcRenderer.send('window:set-main-settings-layout', request),
  onMainSettingsLayout: (callback: (layout: MainWindowSettingsLayout) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, layout: MainWindowSettingsLayout): void => callback(layout)
    ipcRenderer.on('window:settings-layout', handler)
    return () => ipcRenderer.removeListener('window:settings-layout', handler)
  },
  notifyRendererReady: () => ipcRenderer.send('renderer:ready'),
  respondToCloseRequest: (shouldClose: boolean) => ipcRenderer.send('window:close-response', shouldClose),
  openProfileMenu: (request: ProfileMenuRequest) => ipcRenderer.send('profile-menu:open', request),
  syncScopePopouts: (state: ScopePopoutSyncStateMap) => ipcRenderer.send('scope-popout:sync', state),
  sendScopePopoutSnapshot: (snapshot: ScopePopoutSnapshot) => ipcRenderer.send('scope-popout:snapshot', snapshot),
  sendScopePopoutAudio: (kind: ScopeKind, batch: ScopePopoutAudioBatch) => ipcRenderer.send('scope-popout:audio', kind, batch),
  sendScopePopoutSession: (kind: ScopeKind, session: ScopePopoutSessionState) => ipcRenderer.send('scope-popout:session', kind, session),
  notifyScopePopoutReady: (kind: ScopeKind) => ipcRenderer.send('scope-popout:ready', kind),
  requestScopePopIn: (kind: ScopeKind) => ipcRenderer.send('scope-popout:request-pop-in', kind),
  sendScopePopoutSettingsUpdate: (kind: ScopeKind, partial: unknown) => ipcRenderer.send('scope-popout:settings-update', kind, partial),
  sendLinkedAnalysisMessage: (message: LinkedAnalysisMessage) => ipcRenderer.send('linked-analysis:update', message),
  onLinkedAnalysisMessage: (callback: (message: LinkedAnalysisMessage) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, message: LinkedAnalysisMessage): void => callback(message)
    ipcRenderer.on('linked-analysis:update', handler)
    return () => ipcRenderer.removeListener('linked-analysis:update', handler)
  },
  onAlwaysOnTopChanged: (callback: (isOnTop: boolean) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, isOnTop: boolean): void => callback(isOnTop)
    ipcRenderer.on('window:always-on-top-changed', handler)
    return () => ipcRenderer.removeListener('window:always-on-top-changed', handler)
  },
  onWindowBackgroundChanged: (callback: (snapshot: WindowBackgroundSnapshot) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: WindowBackgroundSnapshot): void => callback(snapshot)
    ipcRenderer.on('window:background-changed', handler)
    return () => ipcRenderer.removeListener('window:background-changed', handler)
  },
  onMainWindowBoundsChanged: (callback: (bounds: WindowBounds) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, bounds: WindowBounds): void => callback(bounds)
    ipcRenderer.on('window:bounds-changed', handler)
    return () => ipcRenderer.removeListener('window:bounds-changed', handler)
  },
  onNowPlayingStateChanged: (callback: (state: NowPlayingState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: NowPlayingState): void => callback(state)
    ipcRenderer.on('now-playing:state-changed', handler)
    return () => ipcRenderer.removeListener('now-playing:state-changed', handler)
  },
  onMainCloseRequested: (callback: () => void) => {
    const handler = (): void => callback()
    ipcRenderer.on('window:close-requested', handler)
    return () => ipcRenderer.removeListener('window:close-requested', handler)
  },
  onProfileMenuClosed: (callback: () => void) => {
    const handler = (): void => callback()
    ipcRenderer.on('profile-menu:closed', handler)
    return () => ipcRenderer.removeListener('profile-menu:closed', handler)
  },
  onProfileMenuLoad: (callback: (id: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, id: string): void => callback(id)
    ipcRenderer.on('profile-menu:load', handler)
    return () => ipcRenderer.removeListener('profile-menu:load', handler)
  },
  onProfileMenuSaveNew: (callback: () => void) => {
    const handler = (): void => callback()
    ipcRenderer.on('profile-menu:save-new', handler)
    return () => ipcRenderer.removeListener('profile-menu:save-new', handler)
  },
  onProfileMenuSaveOverwrite: (callback: () => void) => {
    const handler = (): void => callback()
    ipcRenderer.on('profile-menu:save-overwrite', handler)
    return () => ipcRenderer.removeListener('profile-menu:save-overwrite', handler)
  },
  onProfileMenuRenameActive: (callback: (id: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, id: string): void => callback(id)
    ipcRenderer.on('profile-menu:rename-active', handler)
    return () => ipcRenderer.removeListener('profile-menu:rename-active', handler)
  },
  onProfileMenuDeleteActive: (callback: (id: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, id: string): void => callback(id)
    ipcRenderer.on('profile-menu:delete-active', handler)
    return () => ipcRenderer.removeListener('profile-menu:delete-active', handler)
  },
  onProfileMenuImport: (callback: () => void) => {
    const handler = (): void => callback()
    ipcRenderer.on('profile-menu:import', handler)
    return () => ipcRenderer.removeListener('profile-menu:import', handler)
  },
  onProfileMenuShowFolder: (callback: () => void) => {
    const handler = (): void => callback()
    ipcRenderer.on('profile-menu:show-folder', handler)
    return () => ipcRenderer.removeListener('profile-menu:show-folder', handler)
  },
  onExternalProfileOpenRequested: (callback: (path: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, path: string): void => callback(path)
    ipcRenderer.on('profiles:open-requested', handler)
    return () => ipcRenderer.removeListener('profiles:open-requested', handler)
  },
  onExternalProfileActivated: (callback: (snapshot: ProfileLibrarySnapshot) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: ProfileLibrarySnapshot): void => callback(snapshot)
    ipcRenderer.on('profiles:external-activated', handler)
    return () => ipcRenderer.removeListener('profiles:external-activated', handler)
  },
  onScopePopoutReady: (callback: (kind: ScopeKind) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, kind: ScopeKind): void => callback(kind)
    ipcRenderer.on('scope-popout:ready', handler)
    return () => ipcRenderer.removeListener('scope-popout:ready', handler)
  },
  onScopePopoutCloseRequested: (callback: (kind: ScopeKind) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, kind: ScopeKind): void => callback(kind)
    ipcRenderer.on('scope-popout:close-requested', handler)
    return () => ipcRenderer.removeListener('scope-popout:close-requested', handler)
  },
  onScopePopoutBoundsChanged: (callback: (kind: ScopeKind, bounds: WindowBounds) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, kind: ScopeKind, bounds: WindowBounds): void => callback(kind, bounds)
    ipcRenderer.on('scope-popout:bounds-changed', handler)
    return () => ipcRenderer.removeListener('scope-popout:bounds-changed', handler)
  },
  onScopePopoutSettingsUpdate: (callback: (kind: ScopeKind, partial: unknown) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, kind: ScopeKind, partial: unknown): void => callback(kind, partial)
    ipcRenderer.on('scope-popout:settings-update', handler)
    return () => ipcRenderer.removeListener('scope-popout:settings-update', handler)
  },
  onScopePopoutSnapshot: (callback: (snapshot: ScopePopoutSnapshot) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: ScopePopoutSnapshot): void => callback(snapshot)
    ipcRenderer.on('scope-popout:snapshot', handler)
    return () => ipcRenderer.removeListener('scope-popout:snapshot', handler)
  },
  onScopePopoutAudio: (callback: (kind: ScopeKind, batch: ScopePopoutAudioBatch) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, kind: ScopeKind, batch: ScopePopoutAudioBatch): void => callback(kind, batch)
    ipcRenderer.on('scope-popout:audio', handler)
    return () => ipcRenderer.removeListener('scope-popout:audio', handler)
  },
  onScopePopoutSession: (callback: (kind: ScopeKind, session: ScopePopoutSessionState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, kind: ScopeKind, session: ScopePopoutSessionState): void => callback(kind, session)
    ipcRenderer.on('scope-popout:session', handler)
    return () => ipcRenderer.removeListener('scope-popout:session', handler)
  },
  showDialog: (options: DialogOptions) => ipcRenderer.invoke('dialog:show', options) as Promise<DialogResult>,
  getDialogConfig: () => ipcRenderer.invoke('dialog:get-config') as Promise<DialogConfig>,
  onDialogThemeChanged: (callback: (theme: ResolvedInterfaceTheme) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, theme: ResolvedInterfaceTheme): void => callback(theme)
    ipcRenderer.on('dialog:theme-changed', handler)
    return () => ipcRenderer.removeListener('dialog:theme-changed', handler)
  },
  reportDialogLayout: (layout: DialogLayout) => ipcRenderer.send('dialog:layout-ready', layout),
  sendDialogResult: (result: DialogResult) => ipcRenderer.send('dialog:result', result),
})

// Native DSP module — load if available, gracefully degrade if not
let nativeAddonModule: NativeAddonModule | null = null
try {
  const isDev = process.env.NODE_ENV === 'development'
  const modulePath = isDev
    ? require('path').join(__dirname, '../../native/build/Release/visualizer_dsp.node')
    : require('path').join(process.resourcesPath!, 'native/visualizer_dsp.node')
  nativeAddonModule = require(modulePath) as NativeAddonModule
} catch {
  console.warn('Native DSP module not available — using JS fallback')
}

const visualizerAPI = nativeAddonModule
  ? {
      oscilloscope: nativeAddonModule.oscilloscope,
      waterfall: nativeAddonModule.waterfall,
      spectrum: nativeAddonModule.spectrum,
      spectrogram: nativeAddonModule.spectrogram,
      vectorscope: nativeAddonModule.vectorscope,
      waveform: nativeAddonModule.waveform,
      vumeter: nativeAddonModule.vumeter,
      lufsmeter: nativeAddonModule.lufsmeter,
    }
  : null

const nativeCaptureAPI = nativeAddonModule
  ? {
      macosCapture: nativeAddonModule.macosCapture,
      windowsCapture: nativeAddonModule.windowsCapture,
      linuxCapture: nativeAddonModule.linuxCapture,
      deviceInputCapture: nativeAddonModule.deviceInputCapture,
    }
  : null

contextBridge.exposeInMainWorld('visualizerAPI', visualizerAPI)
contextBridge.exposeInMainWorld('nativeCaptureAPI', nativeCaptureAPI)
