import { registerReferenceTracks, referenceTrackJobs } from './referenceTracks'
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, safeStorage, screen, session, shell, systemPreferences, Tray } from 'electron'
import type { BrowserWindowConstructorOptions, MenuItemConstructorOptions, OpenDialogOptions, WebContents } from 'electron'
import { execFileSync } from 'child_process'
import { existsSync, readFileSync } from 'fs'
import { extname, join, resolve } from 'path'
import type { AppBuildInfo } from '../types/appBuildInfo'
import { ROLLING_CAPTURE_DURATIONS } from '../types/audioClip'
import type { NowPlayingControlCommand, NowPlayingState } from '../types/nowPlaying'
import type {
  ScopePopoutAudioBatch,
  ScopePopoutSessionState,
  ScopePopoutSnapshot,
  ScopePopoutSyncStateMap,
  WindowBounds,
} from '../types/popout'
import type { ProfileMenuRequest } from '../types/profileMenu'
import type { LegacyProfileMigrationPayload, Profile } from '../types/profile'
import { SCOPE_KINDS, SCOPE_LABELS, type ScopeKind } from '../types/scope'
import {
  isLinkedAnalysisCompatibleScopeKind,
  normalizeLinkedAnalysisMessage,
  type LinkedAnalysisMessage,
  type LinkedAnalysisProbe,
} from '../types/analysis'
import type {
  LegacyThemeMigrationPayload,
  ThemeLibrarySnapshot,
} from '../types/theme'
import { RESIZE_DIRECTIONS, type ResizeDirection } from '../types/windowResize'
import type { DialogConfig, DialogLayout, DialogOptions, DialogResult } from '../types/dialog'
import { normalizeProfile } from '../shared/profileState'
import { getScopePopoutMinWidth } from '../shared/scopeSizing'
import { createDefaultTheme, resolveNativeThemeSource, resolveTheme } from '../shared/themeState'
import {
  resolveMacWindowBlurMaterial,
  resolveWindowCapabilities,
} from '../shared/windowCapabilities'
import {
  clampDraggedMainWindowBounds,
  clampRestoredWindowBounds,
  raiseWindowAboveNormalPopouts,
} from '../shared/windowGeometry'
import { MainWindowSettingsController } from './mainWindowSettings'
import { calculateResizedWindowBounds } from '../shared/windowResize'
import { FileBackedProfileLibrary } from './profileLibrary'
import { AudioClipLibrary } from './audioClipLibrary'
import { loadNativeWindowsMediaApi } from './nativeWindowsMedia'
import { loadNativeWindowChromeApi } from './nativeWindowChrome'
import { WindowDockingService } from './windowDocking'
import { DockingGeometryGuard } from './dockingGeometryGuard'
import { normalizeWindowDocking } from '../shared/windowDocking'
import { NowPlayingManager } from './services/nowPlayingManager'
import { bindNowPlayingWindowConsumer } from './services/nowPlayingWindowConsumer'
import { AstraIntegrationService } from './services/astraIntegration'
import { TidalProvider } from './services/tidalProvider'
import { GenericMediaProvider } from './services/genericMediaProvider'
import { MacSpotifyProvider } from './services/macSpotifyProvider'
import { SecretVault } from './services/secretVault'
import { checkForUpdates, resolveSafeReleaseUrl } from './services/updates'
import { MAX_THEME_LINK_LENGTH } from '../shared/themeLink'
import { reviewThemeLink } from './reviewThemeLink'
import { FileBackedThemeLibrary } from './themeLibrary'
import { normalizeWindowBackgroundState } from '../shared/windowState'
import { FileBackedWindowStateStore } from './windowStateStore'
import { showReadyScopePopout } from './scopePopoutReady'
import type { WindowBackgroundSnapshot, WindowBackgroundState } from '../types/windowState'
import type { NativeWindowsMediaAPI } from '../types/nativeWindowsMedia'
import type { NativeWindowChromeAPI } from '../types/nativeWindowChrome'
import {
  DEFAULT_DESKTOP_INTEGRATION_PREFERENCES,
  DEFAULT_TRAY_RENDERER_STATE,
  type DesktopIntegrationPreferences,
  type DesktopIntegrationSnapshot,
  type LoginLaunchMode,
  type TrayRendererCommand,
  type TrayRendererState,
} from '../types/desktopIntegration'
import {
  loadDesktopIntegrationPreferences,
  normalizeDesktopIntegrationPreferences,
  resolveMainWindowCloseDisposition,
  resolveStartHiddenAtLogin,
  saveDesktopIntegrationPreferences,
  type MainWindowCloseDisposition,
} from './services/desktopIntegrationPrefs'
import { LoginItemService } from './services/loginItem'
import {
  buildTrayMenuModel,
  createTrayMenuStateKey,
  normalizeTrayRendererState,
} from './services/trayMenu'
import { TrayRendererCommandQueue } from './services/trayRendererCommandQueue'
import { resolveTrayAssetPath } from './services/trayAssets'
import { DawBridgeService } from './services/dawBridgeService'
import type { DawBridgeAudioBatch, DawBridgeSnapshot } from '../types/dawBridge'

let mainWindow: BrowserWindow | null = null
let windowDocking: WindowDockingService | null = null
const dockingGeometryGuard = new DockingGeometryGuard()
let moveInterval: ReturnType<typeof setInterval> | null = null
let moveStartCursor: { x: number; y: number } | null = null
let moveStartBounds: WindowBounds | null = null
let resizeInterval: ReturnType<typeof setInterval> | null = null
let resizeWindow: BrowserWindow | null = null
let resizeStartCursor: { x: number; y: number } | null = null
let resizeStartBounds: WindowBounds | null = null
let resizeEdge: ResizeDirection | null = null
let mainWindowBoundsTimer: ReturnType<typeof setTimeout> | null = null
let mainRendererReady = false
let allowMainWindowClose = false
let mainWindowClosePending = false
let pendingMainWindowCloseDisposition: MainWindowCloseDisposition | null = null
let suppressMainWindowSyncUntil = 0
let mainWindowSettings: MainWindowSettingsController | null = null
let windowRecreationPending = false
let isAppQuitting = false
let dockingQuitFlushed = false
let appHiddenToTray = false
let appTray: Tray | null = null
let latestTrayMenuStateKey: string | null = null
let trayRendererReady = false
let latestTrayRendererState: TrayRendererState = { ...DEFAULT_TRAY_RENDERER_STATE }
const pendingTrayRendererCommands = new TrayRendererCommandQueue()
const customDialogWindows = new Map<BrowserWindow, { options: DialogOptions; ready: boolean }>()
let activeDialogTheme = resolveTheme(createDefaultTheme()).interface

const scopePopoutWindows = new Map<ScopeKind, BrowserWindow>()
const scopePopoutCloseAllowed = new Set<ScopeKind>()
const popoutBoundsTimers = new Map<ScopeKind, ReturnType<typeof setTimeout>>()
const suppressNextPopoutBoundsEvents = new Set<ScopeKind>()
const linkedAnalysisSources = new Map<number, LinkedAnalysisProbe>()
const linkedAnalysisCleanupRegistered = new Set<number>()
let nowPlayingConfigWindow: BrowserWindow | null = null
let nowPlayingConfigBoundsTimer: ReturnType<typeof setTimeout> | null = null
const windowSettingsHeights = new Map<number, number>()
const windowSettingsBottomAnchors = new Map<number, number>()
const pendingProfileOpenPaths: string[] = []
let pendingThemeLink: string | null = null
let reviewingThemeLink = false
let desktopInitialized = false

let profileLibrary: FileBackedProfileLibrary | null = null
let themeLibrary: FileBackedThemeLibrary | null = null
let nowPlayingManager: NowPlayingManager | null = null
let windowStateStore: FileBackedWindowStateStore | null = null
let secretVault: SecretVault | null = null
let nativeWindowsMediaApi: NativeWindowsMediaAPI | null | undefined
let nativeWindowChromeApi: NativeWindowChromeAPI | null | undefined
let loginItemService: LoginItemService | null = null
let audioClipLibrary: AudioClipLibrary | null = null
let dawBridgeService: DawBridgeService | null = null
let desktopIntegrationPreferences: DesktopIntegrationPreferences = {
  ...DEFAULT_DESKTOP_INTEGRATION_PREFERENCES,
}
let desktopIntegrationSnapshot: DesktopIntegrationSnapshot = {
  ...DEFAULT_DESKTOP_INTEGRATION_PREFERENCES,
  openAtLogin: false,
  loginItemStatus: 'unavailable',
  loginItemError: null,
}

const WINDOW_DEFAULTS = {
  width: 900,
  height: 180,
  minWidth: 400,
  minHeight: 100,
}

const POPOUT_DEFAULTS = {
  width: 360,
  height: 240,
  minHeight: 160,
}

const NOW_PLAYING_CONFIG_DEFAULTS = {
  width: 620,
  height: 640,
  minWidth: 520,
  minHeight: 520,
}

const STATIC_APP_ICON_FILENAME = 'icon.png'
const AUDIO_CLIP_DRAG_ICON_FILENAME = 'audio-clip.png'
const AUDIO_CLIP_DRAG_ICON_SIZE = 32
const DESKTOP_INTEGRATION_PREFS_FILENAME = 'desktop-integration.json'
const MAIN_WINDOW_SYNC_SUPPRESSION_MS = 180
const MAIN_WINDOW_VISIBLE_GRAB_MARGIN = 64
const RESTORED_WINDOW_VISIBLE_MARGIN = 64
const runtimeWindowCapabilities = resolveWindowCapabilities({
  platform: process.platform,
  argv: process.argv,
  env: process.env,
  osVersion: process.getSystemVersion(),
})

interface ResolvedBuildMetadata {
  commitHash: string | null
  isDirty: boolean
}

const DIRTY_ENV_TRUE_VALUES = new Set(['1', 'true', 'yes', 'dirty'])
const DIRTY_ENV_FALSE_VALUES = new Set(['0', 'false', 'no', 'clean'])
let cachedBuildMetadata: ResolvedBuildMetadata | null = null

function normalizeBuildCommitHash(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function parseDirtyEnvValue(value: unknown): boolean | null {
  if (typeof value !== 'string') return null

  const normalized = value.trim().toLowerCase()
  if (!normalized) return null
  if (DIRTY_ENV_TRUE_VALUES.has(normalized)) return true
  if (DIRTY_ENV_FALSE_VALUES.has(normalized)) return false
  return null
}

function tryReadBuildMetadataFile(filePath: string): ResolvedBuildMetadata | null {
  try {
    const payload = JSON.parse(readFileSync(filePath, 'utf8')) as { commitHash?: unknown; isDirty?: unknown }
    const commitHash = normalizeBuildCommitHash(payload.commitHash)
    const isDirty = payload.isDirty === true

    if (!commitHash) {
      return {
        commitHash: null,
        isDirty: false,
      }
    }

    return {
      commitHash,
      isDirty,
    }
  } catch {
    return null
  }
}

function tryResolveGitBuildMetadataFromDirectory(directory: string): ResolvedBuildMetadata | null {
  if (!existsSync(join(directory, '.git'))) {
    return null
  }

  try {
    const commitHash = normalizeBuildCommitHash(execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: directory,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }))

    if (!commitHash) {
      return null
    }

    const isDirty = execFileSync('git', ['status', '--porcelain'], {
      cwd: directory,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim().length > 0

    return {
      commitHash,
      isDirty,
    }
  } catch {
    return null
  }
}

function resolveBuildMetadata(): ResolvedBuildMetadata {
  if (cachedBuildMetadata) {
    return cachedBuildMetadata
  }

  const envCommitHash = normalizeBuildCommitHash(
    process.env.PRISM_GIT_COMMIT ?? process.env.PRISM_BUILD_COMMIT_HASH,
  )
  const envDirty = parseDirtyEnvValue(
    process.env.PRISM_GIT_DIRTY ?? process.env.PRISM_BUILD_DIRTY,
  )

  if (envCommitHash) {
    cachedBuildMetadata = {
      commitHash: envCommitHash,
      isDirty: envDirty ?? false,
    }
    return cachedBuildMetadata
  }

  const metadataFileCandidates = Array.from(new Set([
    join(__dirname, '..', 'build-metadata.json'),
    join(process.cwd(), 'out', 'build-metadata.json'),
    join(app.getAppPath(), 'out', 'build-metadata.json'),
  ]))

  for (const candidate of metadataFileCandidates) {
    const metadata = tryReadBuildMetadataFile(candidate)
    if (metadata) {
      cachedBuildMetadata = {
        commitHash: metadata.commitHash,
        isDirty: envDirty ?? metadata.isDirty,
      }
      return cachedBuildMetadata
    }
  }

  const gitDirectoryCandidates = Array.from(new Set([
    process.cwd(),
    app.getAppPath(),
    join(__dirname, '../..'),
  ]))

  for (const candidate of gitDirectoryCandidates) {
    const metadata = tryResolveGitBuildMetadataFromDirectory(candidate)
    if (metadata) {
      cachedBuildMetadata = {
        commitHash: metadata.commitHash,
        isDirty: envDirty ?? metadata.isDirty,
      }
      return cachedBuildMetadata
    }
  }

  cachedBuildMetadata = {
    commitHash: null,
    isDirty: false,
  }
  return cachedBuildMetadata
}

function getAppBuildInfo(): AppBuildInfo {
  const buildMetadata = resolveBuildMetadata()
  const commitHash = buildMetadata.commitHash

  return {
    version: app.getVersion(),
    commitHash,
    shortCommitHash: commitHash ? commitHash.slice(0, 7) : null,
    isDirty: commitHash ? buildMetadata.isDirty : false,
  }
}

function getProfileLibrary(): FileBackedProfileLibrary {
  if (!profileLibrary) {
    profileLibrary = new FileBackedProfileLibrary(
      join(app.getPath('documents'), 'Prism Profiles'),
      join(app.getPath('userData'), 'profile-state.json'),
    )
  }

  return profileLibrary
}

function getThemeLibrary(): FileBackedThemeLibrary {
  if (!themeLibrary) {
    themeLibrary = new FileBackedThemeLibrary(
      join(app.getPath('documents'), 'Prism Themes'),
      join(app.getPath('userData'), 'theme-state.json'),
    )
  }

  return themeLibrary
}

function getWindowStateStore(): FileBackedWindowStateStore {
  if (!windowStateStore) {
    windowStateStore = new FileBackedWindowStateStore(
      join(app.getPath('userData'), 'window-state.json'),
    )
  }

  return windowStateStore
}

function getAudioClipLibrary(): AudioClipLibrary {
  if (!audioClipLibrary) {
    audioClipLibrary = new AudioClipLibrary(
      join(app.getPath('documents'), 'Prism Captures'),
    )
  }

  return audioClipLibrary
}

function getStaticAppIconPath(): string | undefined {
  const candidates = app.isPackaged
    ? [join(process.resourcesPath, STATIC_APP_ICON_FILENAME)]
    : [
        join(process.cwd(), 'resources', STATIC_APP_ICON_FILENAME),
        join(__dirname, '../../resources', STATIC_APP_ICON_FILENAME),
      ]

  return candidates.find((candidate) => existsSync(candidate))
}

function getStaticWindowIconOptions(): Pick<BrowserWindowConstructorOptions, 'icon'> {
  if (process.platform === 'darwin') {
    return {}
  }

  const icon = getStaticAppIconPath()
  return icon ? { icon } : {}
}

function getAudioClipDragIconPath(): string | undefined {
  const candidates = app.isPackaged
    ? [join(process.resourcesPath, 'drag', AUDIO_CLIP_DRAG_ICON_FILENAME)]
    : [
        join(process.cwd(), 'resources', 'drag', AUDIO_CLIP_DRAG_ICON_FILENAME),
        join(__dirname, '../../resources/drag', AUDIO_CLIP_DRAG_ICON_FILENAME),
      ]

  return candidates.find((candidate) => existsSync(candidate))
}

function getAudioClipDragIcon() {
  const iconPath = getAudioClipDragIconPath()
  if (iconPath) {
    const icon = nativeImage.createFromPath(iconPath)
    if (!icon.isEmpty()) {
      const size = icon.getSize()
      if (size.width > AUDIO_CLIP_DRAG_ICON_SIZE || size.height > AUDIO_CLIP_DRAG_ICON_SIZE) {
        return icon.resize({
          width: AUDIO_CLIP_DRAG_ICON_SIZE,
          height: AUDIO_CLIP_DRAG_ICON_SIZE,
          quality: 'best',
        })
      }
      return icon
    }
  }

  const fallback = nativeImage.createFromDataURL(
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  )
  if (fallback.isEmpty()) {
    throw new Error('Prism could not create the audio clip drag icon.')
  }
  return fallback
}

function applyStaticDockIcon(): void {
  if (process.platform !== 'darwin' || app.isPackaged) {
    return
  }

  const iconPath = getStaticAppIconPath()
  if (!iconPath) return

  const icon = nativeImage.createFromPath(iconPath)
  if (icon.isEmpty()) return
  app.dock?.setIcon(icon)
}

function getDesktopIntegrationPreferencesPath(): string {
  return join(app.getPath('userData'), DESKTOP_INTEGRATION_PREFS_FILENAME)
}

function isTrayAvailable(): boolean {
  return Boolean(appTray && !appTray.isDestroyed())
}

function isMainWindowPresented(): boolean {
  return Boolean(
    mainWindow
    && !mainWindow.isDestroyed()
    && mainWindow.isVisible()
    && !mainWindow.isMinimized()
    && !appHiddenToTray,
  )
}

function broadcastDesktopIntegrationSnapshot(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed() || window.webContents.isDestroyed()) continue
    window.webContents.send('desktop-integration:changed', desktopIntegrationSnapshot)
  }
}

async function refreshDesktopIntegrationSnapshot(): Promise<DesktopIntegrationSnapshot> {
  desktopIntegrationSnapshot = loginItemService
    ? await loginItemService.getSnapshot(desktopIntegrationPreferences)
    : {
        ...desktopIntegrationPreferences,
        openAtLogin: false,
        loginItemStatus: 'unavailable',
        loginItemError: null,
      }
  broadcastDesktopIntegrationSnapshot()
  refreshTrayMenu()
  return { ...desktopIntegrationSnapshot }
}

async function updateDesktopIntegrationPreferences(
  patch: Partial<DesktopIntegrationPreferences>,
): Promise<DesktopIntegrationSnapshot> {
  desktopIntegrationPreferences = normalizeDesktopIntegrationPreferences({
    ...desktopIntegrationPreferences,
    ...patch,
  })
  desktopIntegrationPreferences = await saveDesktopIntegrationPreferences(
    getDesktopIntegrationPreferencesPath(),
    desktopIntegrationPreferences,
  )
  return refreshDesktopIntegrationSnapshot()
}

async function updateOpenAtLogin(enabled: boolean): Promise<DesktopIntegrationSnapshot> {
  desktopIntegrationSnapshot = loginItemService
    ? await loginItemService.setOpenAtLogin(enabled, desktopIntegrationPreferences)
    : await refreshDesktopIntegrationSnapshot()
  broadcastDesktopIntegrationSnapshot()
  refreshTrayMenu()
  return { ...desktopIntegrationSnapshot }
}

function hidePrismWindowsToTray(): void {
  if (!isTrayAvailable()) return
  appHiddenToTray = true
  stopWindowMoveController()
  stopWindowResizeController()
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && window.isVisible()) {
      window.hide()
    }
  }
  refreshTrayMenu()
}

function showPrismWindows(): void {
  appHiddenToTray = false
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (!isAppQuitting && app.isReady()) {
      createMainWindow()
    }
    return
  }

  if (mainWindow.isMinimized()) {
    mainWindow.restore()
  }
  mainWindow.show()

  for (const window of scopePopoutWindows.values()) {
    if (!window.isDestroyed()) window.show()
  }
  if (nowPlayingConfigWindow && !nowPlayingConfigWindow.isDestroyed()) {
    nowPlayingConfigWindow.show()
  }

  const visibleDialogs = Array.from(customDialogWindows.keys())
    .filter((window) => !window.isDestroyed() && customDialogWindows.get(window)?.ready)
  for (const window of visibleDialogs) {
    window.show()
  }

  if (visibleDialogs.length > 0) {
    visibleDialogs.at(-1)?.focus()
  } else {
    mainWindow.focus()
    raiseMainWindowAboveNormalPopouts()
  }
  refreshTrayMenu()
}

function togglePrismWindowsFromTray(): void {
  if (isMainWindowPresented()) {
    hidePrismWindowsToTray()
  } else {
    showPrismWindows()
  }
}

function executeMainWindowCloseDisposition(disposition: MainWindowCloseDisposition): void {
  if (disposition === 'hide-to-tray') {
    hidePrismWindowsToTray()
    return
  }

  if (!mainWindow || mainWindow.isDestroyed()) return
  allowMainWindowClose = true
  mainWindow.close()
}

function requestMainWindowDisposition(disposition: MainWindowCloseDisposition): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (!mainRendererReady || mainWindow.webContents.isDestroyed()) {
    executeMainWindowCloseDisposition(disposition)
    return
  }
  if (mainWindowClosePending) return

  mainWindowClosePending = true
  pendingMainWindowCloseDisposition = disposition
  mainWindow.webContents.send('window:close-requested')
}

function sendTrayRendererCommand(command: TrayRendererCommand, showMainWindow = false): void {
  if (showMainWindow) {
    showPrismWindows()
  }
  if (
    trayRendererReady
    && mainWindow
    && !mainWindow.isDestroyed()
    && !mainWindow.webContents.isDestroyed()
  ) {
    mainWindow.webContents.send('tray-controls:command', command)
    return
  }
  pendingTrayRendererCommands.enqueue(command)
}

function flushPendingTrayRendererCommands(): void {
  if (
    !trayRendererReady
    || !mainWindow
    || mainWindow.isDestroyed()
    || mainWindow.webContents.isDestroyed()
  ) return

  pendingTrayRendererCommands.flush((command) => {
    mainWindow?.webContents.send('tray-controls:command', command)
  })
}

function repositionWindowToEdge(targetWindow: BrowserWindow, position: 'top' | 'bottom'): void {
  if (!supportsProgrammaticReposition() || targetWindow.isDestroyed()) return
  if (position !== 'top' && position !== 'bottom') return
  if (isMainRendererWindow(targetWindow)) {
    windowDocking?.controller.setEdge(position)
    if (windowDocking?.controller.ownsGeometry) return
  }

  const display = screen.getDisplayMatching(targetWindow.getBounds())
  const workArea = display.workArea
  if (isMainRendererWindow(targetWindow)) {
    const logicalBounds = toLogicalBounds(targetWindow)
    applyLogicalBounds(targetWindow, {
      x: workArea.x,
      y: position === 'top' ? workArea.y : workArea.y + workArea.height - logicalBounds.height,
      width: workArea.width,
      height: logicalBounds.height,
    })
    flushRepositionedWindowBounds(targetWindow)
    return
  }

  const [, height] = targetWindow.getSize()
  targetWindow.setPosition(workArea.x, position === 'top' ? workArea.y : workArea.y + workArea.height - height)
  targetWindow.setSize(workArea.width, height)
  flushRepositionedWindowBounds(targetWindow)
}

function loginItemStatusLabel(snapshot: DesktopIntegrationSnapshot): string | null {
  if (snapshot.loginItemStatus === 'requires-approval') {
    return 'Approval required in System Settings'
  }
  if (snapshot.loginItemStatus === 'blocked') {
    return 'Disabled in system startup settings'
  }
  if (snapshot.loginItemStatus === 'unavailable') {
    return app.isPackaged ? 'Open at login is unavailable' : 'Open at login is unavailable in development'
  }
  if (snapshot.loginItemStatus === 'error') {
    return snapshot.loginItemError ?? 'Could not read login settings'
  }
  return null
}

function createNativeTrayMenu(model: ReturnType<typeof buildTrayMenuModel>): Electron.Menu {
  const profileItems: MenuItemConstructorOptions[] = model.rendererState.profiles.length > 0
    ? model.rendererState.profiles.map((profile) => ({
        label: profile.name,
        type: 'radio',
        checked: profile.id === model.rendererState.activeProfileId,
        enabled: model.rendererReady,
        click: () => sendTrayRendererCommand(
          { type: 'load-profile', profileId: profile.id },
          model.rendererState.hasUnsavedProfileChanges,
        ),
      }))
    : [{ label: 'Profiles unavailable', enabled: false }]

  const audioSourceItems: MenuItemConstructorOptions[] = [
    { label: 'Output Devices', enabled: false },
    ...model.rendererState.systemSources.map((source): MenuItemConstructorOptions => ({
      label: source.isDefault && !source.label.toLowerCase().includes('default')
        ? `${source.label} (Default)`
        : source.label,
      type: 'radio',
      checked: model.rendererState.captureMode === 'system'
        && source.id === model.rendererState.selectedSystemSourceId,
      enabled: model.rendererReady,
      click: () => sendTrayRendererCommand({ type: 'select-system-source', sourceId: source.id }),
    })),
    { type: 'separator' },
    { label: 'Input Devices', enabled: false },
    ...model.rendererState.inputSources.map((source): MenuItemConstructorOptions => ({
      label: source.label,
      type: 'radio',
      checked: model.rendererState.captureMode === 'device'
        && (source.id || null) === model.rendererState.selectedDeviceId,
      enabled: model.rendererReady,
      click: () => sendTrayRendererCommand({
        type: 'select-input-source',
        deviceId: source.id || null,
      }),
    })),
    { type: 'separator' },
    { label: 'DAW Bridges', enabled: false },
    ...model.rendererState.dawSources.map((source): MenuItemConstructorOptions => ({
      label: source.label,
      type: 'radio',
      checked: model.rendererState.captureMode === 'daw'
        && source.id === model.rendererState.selectedDawSourceId,
      enabled: model.rendererReady,
      click: () => sendTrayRendererCommand({
        type: 'select-daw-source',
        sourceId: source.id,
      }),
    })),
  ]
  if (model.rendererState.systemSources.length === 0) {
    audioSourceItems.splice(1, 0, { label: 'No outputs available', enabled: false })
  }
  if (model.rendererState.inputSources.length === 0) {
    audioSourceItems.push({ label: 'No inputs available', enabled: false })
  }
  if (model.rendererState.dawSources.length === 0) {
    audioSourceItems.push({ label: 'No DAW bridges connected', enabled: false })
  }

  const loginStatus = loginItemStatusLabel(model.desktopIntegration)
  const rollingCaptureItems: MenuItemConstructorOptions[] = [
    {
      label: 'Off',
      type: 'radio',
      checked: model.rendererState.rollingCaptureSeconds === null,
      enabled: model.rendererReady,
      click: () => sendTrayRendererCommand({
        type: 'set-rolling-capture',
        durationSeconds: null,
      }),
    },
    ...ROLLING_CAPTURE_DURATIONS.map((duration): MenuItemConstructorOptions => ({
      label: `${duration}s`,
      type: 'radio',
      checked: model.rendererState.rollingCaptureSeconds === duration,
      enabled: model.rendererReady,
      click: () => sendTrayRendererCommand({
        type: 'set-rolling-capture',
        durationSeconds: duration,
      }),
    })),
  ]
  const windowItems: MenuItemConstructorOptions[] = [
    {
      label: 'Always on Top',
      type: 'checkbox',
      checked: model.alwaysOnTop,
      enabled: !windowDocking?.controller.ownsGeometry,
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          setWindowAlwaysOnTop(mainWindow, !mainWindow.isAlwaysOnTop())
          refreshTrayMenu()
        }
      },
    },
    {
      label: 'Position',
      enabled: model.supportsReposition,
      submenu: [
        {
          label: 'Top',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) repositionWindowToEdge(mainWindow, 'top')
          },
        },
        {
          label: 'Bottom',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) repositionWindowToEdge(mainWindow, 'bottom')
          },
        },
        ...(windowDocking?.controller.snapshot.supported ? [
          { type: 'separator' as const },
          {
            label: 'Reserve screen space', type: 'checkbox' as const,
            checked: windowDocking.controller.ownsGeometry,
            click: () => {
              if (mainWindow && !mainWindow.isDestroyed()) {
                flushMainWindowBoundsChanged(mainWindow)
                windowDocking?.controller.setEnabled(!windowDocking.controller.ownsGeometry)
              }
            },
          },
        ] : []),
      ],
    },
    { type: 'separator' },
    {
      label: 'Close to Tray',
      type: 'checkbox',
      checked: model.desktopIntegration.closeToTray,
      click: () => {
        void updateDesktopIntegrationPreferences({
          closeToTray: !model.desktopIntegration.closeToTray,
        })
      },
    },
    {
      label: 'Open at Login',
      type: 'checkbox',
      checked: model.desktopIntegration.openAtLogin,
      enabled: model.desktopIntegration.loginItemStatus !== 'unavailable',
      click: () => {
        void updateOpenAtLogin(!model.desktopIntegration.openAtLogin)
      },
    },
    {
      label: 'When Opened at Login',
      enabled: model.desktopIntegration.openAtLogin,
      submenu: [
        {
          label: 'Show Prism',
          type: 'radio',
          checked: model.desktopIntegration.loginLaunchMode === 'show',
          click: () => void updateDesktopIntegrationPreferences({ loginLaunchMode: 'show' }),
        },
        {
          label: 'Start in Tray',
          type: 'radio',
          checked: model.desktopIntegration.loginLaunchMode === 'tray',
          click: () => void updateDesktopIntegrationPreferences({ loginLaunchMode: 'tray' }),
        },
      ],
    },
  ]
  if (loginStatus) {
    windowItems.push({ type: 'separator' }, { label: loginStatus, enabled: false })
  }

  return Menu.buildFromTemplate([
    { label: model.statusLabel, enabled: false },
    { label: model.mainWindowActionLabel, click: togglePrismWindowsFromTray },
    { type: 'separator' },
    { label: 'Profile', submenu: profileItems },
    { label: 'Audio Source', submenu: audioSourceItems },
    { label: 'Rolling Capture', submenu: rollingCaptureItems },
    {
      label: model.captureActionLabel,
      enabled: model.captureActionEnabled,
      click: () => sendTrayRendererCommand({
        type: 'set-capture-running',
        running: model.captureActionLabel === 'Start Capture',
      }),
    },
    { label: 'Window', submenu: windowItems },
    { type: 'separator' },
    {
      label: 'Settings…',
      click: () => sendTrayRendererCommand({ type: 'open-settings' }, true),
    },
    {
      label: 'Quit Prism',
      click: () => {
        isAppQuitting = true
        app.quit()
      },
    },
  ])
}

function refreshTrayMenu(): void {
  if (!isTrayAvailable()) return
  const model = buildTrayMenuModel({
    mainWindowVisible: isMainWindowPresented(),
    rendererReady: trayRendererReady,
    rendererState: latestTrayRendererState,
    desktopIntegration: desktopIntegrationSnapshot,
    alwaysOnTop: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isAlwaysOnTop()),
    supportsReposition: supportsProgrammaticReposition(),
  })
  const stateKey = createTrayMenuStateKey(model) + JSON.stringify(windowDocking?.controller.snapshot)
  appTray!.setToolTip(model.tooltip)
  if (stateKey !== latestTrayMenuStateKey) {
    appTray!.setContextMenu(createNativeTrayMenu(model))
    latestTrayMenuStateKey = stateKey
  }
}

function createAppTray(): void {
  if (isTrayAvailable()) {
    refreshTrayMenu()
    return
  }
  const image = nativeImage.createFromPath(resolveTrayAssetPath({
    platform: process.platform,
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
  }))
  if (image.isEmpty()) {
    console.warn('Prism tray icon asset is unavailable.')
    return
  }
  if (process.platform === 'darwin') image.setTemplateImage(true)
  appTray = new Tray(image)
  if (process.platform !== 'darwin') {
    appTray.on('click', togglePrismWindowsFromTray)
  }
  refreshTrayMenu()
}

function destroyAppTray(): void {
  if (appTray && !appTray.isDestroyed()) appTray.destroy()
  appTray = null
  latestTrayMenuStateKey = null
}

function broadcastNowPlayingState(state: NowPlayingState): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed() || window.webContents.isDestroyed()) continue
    window.webContents.send('now-playing:state-changed', state)
  }
}

function getSecretVault(): SecretVault {
  if (!secretVault) {
    secretVault = new SecretVault({
      path: join(app.getPath('userData'), 'secret-vault.json'),
      platform: process.platform,
      safeStorage,
    })
  }

  return secretVault
}

function getNativeWindowsMediaApi(): NativeWindowsMediaAPI | null {
  if (nativeWindowsMediaApi !== undefined) {
    return nativeWindowsMediaApi
  }

  nativeWindowsMediaApi = loadNativeWindowsMediaApi()
  return nativeWindowsMediaApi
}

function getNativeWindowChromeApi(): NativeWindowChromeAPI | null {
  if (nativeWindowChromeApi !== undefined) {
    return nativeWindowChromeApi
  }

  nativeWindowChromeApi = loadNativeWindowChromeApi()
  return nativeWindowChromeApi
}

// Strips the visible native frame/shadow from a frameless WS_THICKFRAME window so
// it looks flat again, while keeping native Aero Snap and edge resize. Windows-only;
// a no-op on macOS/Linux.
function applyFlatFramelessChrome(window: BrowserWindow): void {
  if (process.platform !== 'win32') {
    return
  }

  const api = getNativeWindowChromeApi()
  if (!api) {
    return
  }

  try {
    api.applyFlatFrame(window.getNativeWindowHandle())
  } catch {
    // Frame styling is purely cosmetic; never block window creation on it.
  }
}

// Accent-policy acrylic for blurred windows. The DWM system backdrop
// (backgroundMaterial: 'acrylic') is unusable here: it greys out whenever the
// window loses focus and fights the flat frameless chrome. The accent blur
// stays active unfocused and renders on borderless transparent windows.
function applyAcrylicBlurBehind(window: BrowserWindow): void {
  if (process.platform !== 'win32') {
    return
  }

  const api = getNativeWindowChromeApi()
  if (!api || typeof api.setAcrylicBlurBehind !== 'function') {
    return
  }

  try {
    api.setAcrylicBlurBehind(window.getNativeWindowHandle(), true)
  } catch {
    // Blur is purely cosmetic; the window still works as a clear window.
  }
}

function getNowPlayingManager(): NowPlayingManager {
  if (!nowPlayingManager) {
    nowPlayingManager = new NowPlayingManager({
      localStatePath: join(app.getPath('userData'), 'now-playing-state.json'),
      providerServices: [
        new AstraIntegrationService({
          configPath: join(app.getPath('userData'), 'astra-integration.json'),
          secretVault: getSecretVault(),
        }),
        new MacSpotifyProvider({
          windowsMediaApi: getNativeWindowsMediaApi(),
        }),
        new GenericMediaProvider({ windowsMediaApi: getNativeWindowsMediaApi() }),
        new TidalProvider({
          windowsMediaApi: getNativeWindowsMediaApi(),
        }),
      ],
    })
    nowPlayingManager.subscribe((state) => {
      broadcastNowPlayingState(state)
    })
  }

  return nowPlayingManager
}

function queueProfileOpenPath(filePath: string): void {
  if (extname(filePath).toLowerCase() !== '.prsm') return

  const resolvedPath = resolve(filePath)
  if (!pendingProfileOpenPaths.includes(resolvedPath)) {
    pendingProfileOpenPaths.push(resolvedPath)
  }
}

function queueProfileOpenPaths(paths: string[]): void {
  for (const filePath of paths) {
    queueProfileOpenPath(filePath)
  }
}

function extractProfilePathsFromArgv(argv: string[]): string[] {
  return argv
    .filter((value) => extname(value).toLowerCase() === '.prsm')
    .map((value) => resolve(value))
}

function receiveThemeLink(uri: string): void {
  if (pendingThemeLink !== null || reviewingThemeLink || isAppQuitting) return
  pendingThemeLink = uri.length <= MAX_THEME_LINK_LENGTH ? uri : ''
  if (desktopInitialized) {
    focusMainWindow()
    void processPendingThemeLink()
  }
}

function receiveLaunchArguments(argv: string[]): void {
  const uri = argv.find(arg => /^prism:/i.test(arg))
  if (uri !== undefined) receiveThemeLink(uri)
  else queueProfileOpenPaths(extractProfilePathsFromArgv(argv))
}

async function processPendingThemeLink(): Promise<void> {
  if (!mainRendererReady || reviewingThemeLink || pendingThemeLink === null) return
  const uri = pendingThemeLink
  pendingThemeLink = null
  reviewingThemeLink = true
  try {
    const snapshot = await reviewThemeLink(uri, getThemeLibrary(), showCustomDialog)
    if (snapshot) {
      applyNativeThemeSnapshot(snapshot)
      for (const win of [mainWindow, nowPlayingConfigWindow]) {
        if (win && !win.isDestroyed()) win.webContents.send('themes:external-activated', snapshot)
      }
    }
  } catch (error) {
    if (!isAppQuitting) await showCustomDialog({
      type: 'confirm', title: 'Theme import', buttons: ['Close'],
      message: error instanceof Error && !('code' in error) ? error.message : 'Prism could not save the theme. Check the Themes folder and try again.',
    })
  } finally {
    reviewingThemeLink = false
  }
}

function focusMainWindow(): void {
  showPrismWindows()
}

function normalizeExternalHttpUrl(raw: string): string | null {
  if (typeof raw !== 'string' || !raw.trim()) {
    return null
  }

  try {
    const parsed = new URL(raw.trim())
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString()
    }
  } catch {
    return null
  }

  return null
}

async function processPendingProfileOpenPaths(): Promise<void> {
  if (pendingProfileOpenPaths.length === 0) return
  if (!mainRendererReady || !mainWindow || mainWindow.isDestroyed()) return

  const paths = [...pendingProfileOpenPaths]
  pendingProfileOpenPaths.length = 0
  focusMainWindow()

  for (const filePath of paths) {
    mainWindow.webContents.send('profiles:open-requested', filePath)
  }
}

function applyNativeThemeSnapshot(snapshot: ThemeLibrarySnapshot): void {
  const activeTheme = snapshot.activeThemeId
    ? snapshot.themes[snapshot.activeThemeId] ?? null
    : null
  nativeTheme.themeSource = resolveNativeThemeSource(activeTheme)
  refreshMacBlurVibrancy()
  activeDialogTheme = resolveTheme(activeTheme ?? createDefaultTheme()).interface
  for (const window of customDialogWindows.keys()) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send('dialog:theme-changed', activeDialogTheme)
    }
  }
}

async function syncNativeThemeAppearance(): Promise<void> {
  applyNativeThemeSnapshot(await getThemeLibrary().getSnapshot())
}

function clearPendingMainWindowBoundsSave(): void {
  if (!mainWindowBoundsTimer) return

  clearTimeout(mainWindowBoundsTimer)
  mainWindowBoundsTimer = null
}

function sendMainWindowBoundsChanged(window: BrowserWindow): void {
  if (windowDocking?.controller.ownsGeometry) return
  if (!isMainRendererWindow(window) || !mainRendererReady || !supportsGeometryPersistence()) return
  if (window.isDestroyed() || window.webContents.isDestroyed()) return

  window.webContents.send('window:bounds-changed', toLogicalBounds(window))
}

function scheduleMainWindowBoundsSave(window: BrowserWindow): void {
  if (!isMainRendererWindow(window) || !mainRendererReady || !supportsGeometryPersistence()) return

  clearPendingMainWindowBoundsSave()

  mainWindowBoundsTimer = setTimeout(() => {
    mainWindowBoundsTimer = null
    if (isMainWindowSyncSuppressed()) {
      scheduleMainWindowBoundsSave(window)
      return
    }
    sendMainWindowBoundsChanged(window)
  }, 80)
}

function flushMainWindowBoundsChanged(window: BrowserWindow): void {
  clearPendingMainWindowBoundsSave()
  sendMainWindowBoundsChanged(window)
}

function normalizeIncomingProfile(raw: unknown, fallbackName = 'Profile'): Profile {
  return normalizeProfile(raw, fallbackName)
}

function isScopeKind(value: unknown): value is ScopeKind {
  return typeof value === 'string' && SCOPE_KINDS.includes(value as ScopeKind)
}

function getWindowFromSender(sender: WebContents): BrowserWindow | null {
  return BrowserWindow.fromWebContents(sender)
}

function isMainRendererWindow(window: BrowserWindow | null): boolean {
  return window !== null && window === mainWindow
}

function getScopeKindForWindow(window: BrowserWindow | null): ScopeKind | null {
  if (!window) return null

  for (const [kind, popoutWindow] of scopePopoutWindows) {
    if (popoutWindow === window) {
      return kind
    }
  }

  return null
}

function broadcastLinkedAnalysisMessage(message: LinkedAnalysisMessage): void {
  const targets = new Set<BrowserWindow>()
  if (mainWindow) targets.add(mainWindow)
  for (const popoutWindow of scopePopoutWindows.values()) targets.add(popoutWindow)

  for (const target of targets) {
    if (!target.isDestroyed() && !target.webContents.isDestroyed()) {
      target.webContents.send('linked-analysis:update', message)
    }
  }
}

function registerLinkedAnalysisSourceCleanup(sender: WebContents): void {
  if (linkedAnalysisCleanupRegistered.has(sender.id)) return
  const senderId = sender.id
  linkedAnalysisCleanupRegistered.add(senderId)
  sender.once('destroyed', () => {
    linkedAnalysisCleanupRegistered.delete(senderId)
    const activeProbe = linkedAnalysisSources.get(senderId)
    linkedAnalysisSources.delete(senderId)
    if (activeProbe) {
      broadcastLinkedAnalysisMessage({
        active: false,
        interactionId: activeProbe.interactionId,
        sourceKind: activeProbe.sourceKind,
      })
    }
  })
}

function describeWindow(window: BrowserWindow): string {
  if (isMainRendererWindow(window)) {
    return 'main window'
  }

  const kind = getScopeKindForWindow(window)
  return kind ? `${kind} popout` : `window ${window.id}`
}

function getBaseMinHeight(window: BrowserWindow): number {
  return isMainRendererWindow(window) ? WINDOW_DEFAULTS.minHeight : POPOUT_DEFAULTS.minHeight
}

function normalizeMainWindowBounds(bounds: WindowBounds): WindowBounds {
  return {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.max(WINDOW_DEFAULTS.minWidth, Math.round(bounds.width)),
    height: Math.max(WINDOW_DEFAULTS.minHeight, Math.round(bounds.height)),
  }
}

function getDisplayWorkAreas(): WindowBounds[] {
  if (windowDocking) return windowDocking.workAreas()
  return screen.getAllDisplays().map((display) => ({
    x: display.workArea.x,
    y: display.workArea.y,
    width: display.workArea.width,
    height: display.workArea.height,
  }))
}

function supportsProgrammaticReposition(): boolean {
  return runtimeWindowCapabilities.supportsProgrammaticReposition
}

function supportsGeometryPersistence(): boolean {
  return runtimeWindowCapabilities.supportsGeometryPersistence
}

function suppressMainWindowSync(durationMs = MAIN_WINDOW_SYNC_SUPPRESSION_MS): void {
  suppressMainWindowSyncUntil = Math.max(suppressMainWindowSyncUntil, Date.now() + durationMs)
}

function isMainWindowSyncSuppressed(): boolean {
  return suppressMainWindowSyncUntil > Date.now()
}

function getSettingsHeight(window: BrowserWindow | null): number {
  if (!window) return 0
  return windowSettingsHeights.get(window.id) ?? 0
}

function setSettingsHeightForWindow(window: BrowserWindow, height: number): void {
  const nextHeight = Math.max(0, Math.round(height))
  if (nextHeight === 0) {
    windowSettingsHeights.delete(window.id)
    windowSettingsBottomAnchors.delete(window.id)
    return
  }

  windowSettingsHeights.set(window.id, nextHeight)
}

function toLogicalBounds(window: BrowserWindow, bounds = window.getBounds()): WindowBounds {
  if (isMainRendererWindow(window) && mainWindowSettings) {
    return mainWindowSettings.logicalBounds
  }

  return {
    ...bounds,
    height: Math.max(getBaseMinHeight(window), bounds.height - getSettingsHeight(window)),
  }
}

function applyMainWindowLogicalBounds(window: BrowserWindow, bounds: WindowBounds): void {
  if (windowDocking?.controller.ownsGeometry || !isMainRendererWindow(window)) return
  suppressMainWindowSync()
  mainWindowSettings?.setLogicalBounds(normalizeMainWindowBounds(bounds))
}

function applyLogicalBounds(window: BrowserWindow, bounds: WindowBounds): void {
  if (isMainRendererWindow(window)) {
    applyMainWindowLogicalBounds(window, bounds)
    return
  }

  const nextHeight = bounds.height + getSettingsHeight(window)
  if (!supportsGeometryPersistence()) {
    window.setSize(bounds.width, nextHeight)
    return
  }

  const nextBounds = clampRestoredWindowBounds({
    ...bounds,
    height: nextHeight,
  }, getDisplayWorkAreas(), RESTORED_WINDOW_VISIBLE_MARGIN)

  window.setBounds(nextBounds)
}

function setWindowHeight(window: BrowserWindow, bounds: WindowBounds, height: number, y = bounds.y): void {
  if (!supportsGeometryPersistence()) {
    window.setSize(bounds.width, height)
    return
  }

  window.setBounds({
    x: bounds.x,
    y,
    width: bounds.width,
    height,
  })
}

function applySettingsHeight(window: BrowserWindow, rawNextHeight: number): void {
  // Floating main settings have their own measured, screen-bounded layout protocol.
  if (isMainRendererWindow(window) || !Number.isFinite(rawNextHeight)) return
  const currentSettingsHeight = getSettingsHeight(window)
  const nextSettingsHeight = Math.max(0, Math.round(rawNextHeight))
  const baseMinHeight = getBaseMinHeight(window)
  const [minW] = window.getMinimumSize()

  window.setMinimumSize(minW, baseMinHeight + nextSettingsHeight)

  if (currentSettingsHeight === nextSettingsHeight) {
    return
  }

  const delta = nextSettingsHeight - currentSettingsHeight
  if (delta !== 0) {
    const bounds = window.getBounds()
    const newHeight = Math.max(baseMinHeight + nextSettingsHeight, bounds.height + delta)
    const display = screen.getDisplayMatching(bounds)
    const workArea = display.workArea
    const workAreaBottom = workArea.y + workArea.height
    const bottomEdge = bounds.y + newHeight

    if (delta > 0 && bottomEdge > workAreaBottom) {
      if (!windowSettingsBottomAnchors.has(window.id)) {
        windowSettingsBottomAnchors.set(window.id, bounds.y + bounds.height)
      }
      const newY = Math.max(workArea.y, workAreaBottom - newHeight)
      setWindowHeight(window, bounds, newHeight, newY)
    } else if (delta < 0) {
      const anchoredBottom = windowSettingsBottomAnchors.get(window.id)
      if (anchoredBottom !== undefined) {
        const targetY = Math.max(workArea.y, Math.min(anchoredBottom - newHeight, workAreaBottom - newHeight))
        setWindowHeight(window, bounds, newHeight, targetY)
      } else {
        const baseHeight = newHeight - nextSettingsHeight
        const naturalBottom = bounds.y + baseHeight
        if (naturalBottom < workAreaBottom) {
          const maxY = workAreaBottom - newHeight
          if (bounds.y < maxY) {
            setWindowHeight(window, bounds, newHeight)
          } else {
            setWindowHeight(window, bounds, newHeight, maxY)
          }
        } else {
          setWindowHeight(window, bounds, newHeight)
        }
      }
    } else {
      setWindowHeight(window, bounds, newHeight)
    }
  }

  setSettingsHeightForWindow(window, nextSettingsHeight)
}

function raiseMainWindowAboveNormalPopouts(): void {
  if (!supportsProgrammaticReposition()) {
    return
  }

  raiseWindowAboveNormalPopouts(mainWindow, scopePopoutWindows.values())
}

function sendToRenderer(sender: WebContents, channel: string, ...args: unknown[]): void {
  if (!sender.isDestroyed()) {
    sender.send(channel, ...args)
  }
}

function isResizeDirection(value: unknown): value is ResizeDirection {
  return typeof value === 'string' && RESIZE_DIRECTIONS.includes(value as ResizeDirection)
}

function stopWindowMoveController(): void {
  if (moveInterval) {
    clearInterval(moveInterval)
    moveInterval = null
  }
  moveStartCursor = null
  moveStartBounds = null
}

function stopWindowResizeController(): void {
  if (resizeInterval) {
    clearInterval(resizeInterval)
    resizeInterval = null
  }
  resizeWindow = null
  resizeStartCursor = null
  resizeStartBounds = null
  resizeEdge = null
}

function isCursorInsideWindow(window: BrowserWindow): boolean {
  const cursor = screen.getCursorScreenPoint()
  const bounds = window.getBounds()

  return cursor.x > bounds.x
    && cursor.x < bounds.x + bounds.width
    && cursor.y > bounds.y
    && cursor.y < bounds.y + bounds.height
}

const SOLID_WINDOW_BACKGROUND: WindowBackgroundState = { mode: 'solid', transparency: 0 }

function getEffectiveWindowBackground(): WindowBackgroundState {
  const stored = getWindowStateStore().getWindowBackground()
  if (stored.mode === 'blurred' && !runtimeWindowCapabilities.supportsBlurredBackground) {
    return { ...stored, mode: 'solid' }
  }
  return stored
}

function getWindowBackgroundSnapshot(): WindowBackgroundSnapshot {
  return {
    stored: getWindowStateStore().getWindowBackground(),
    effective: getEffectiveWindowBackground(),
  }
}

// Solid windows keep WS_THICKFRAME, so native Aero Snap and edge resize stay
// intact. On Windows, blurred and clear windows must be created `transparent`
// (blurred composites accent-policy acrylic behind the alpha pixels), which is
// mutually exclusive with the thick frame — those windows fall back to the JS
// move/resize controllers. On macOS, blurred uses theme-aware native vibrancy
// (HUD for dark themes, Content for light themes) and keeps the native frame
// semantics.
function getFramelessWindowOptions(
  background: WindowBackgroundState = SOLID_WINDOW_BACKGROUND,
): BrowserWindowConstructorOptions {
  const transparentOnWindows = process.platform === 'win32' && background.mode !== 'solid'
  return {
    frame: false,
    transparent: background.mode === 'clear' || transparentOnWindows,
    backgroundColor: background.mode === 'solid' ? '#000000' : '#00000000',
    roundedCorners: false,
    hasShadow: false,
    ...(process.platform === 'win32'
      ? {
          thickFrame: background.mode === 'solid',
          backgroundMaterial: 'none' as const,
        }
      : {}),
    ...(process.platform === 'darwin' && background.mode === 'blurred'
      ? {
          vibrancy: resolveMacWindowBlurMaterial(nativeTheme.shouldUseDarkColors),
          visualEffectState: 'active' as const,
        }
      : {}),
    resizable: true,
    maximizable: true,
    fullscreenable: true,
    minimizable: true,
    skipTaskbar: false,
  }
}

function getBackgroundCapableWindows(): BrowserWindow[] {
  const windows: BrowserWindow[] = []
  if (mainWindow && !mainWindow.isDestroyed()) {
    windows.push(mainWindow)
  }
  for (const window of scopePopoutWindows.values()) {
    if (!window.isDestroyed()) {
      windows.push(window)
    }
  }
  return windows
}

function refreshMacBlurVibrancy(): void {
  if (process.platform !== 'darwin' || getEffectiveWindowBackground().mode !== 'blurred') {
    return
  }

  const material = resolveMacWindowBlurMaterial(nativeTheme.shouldUseDarkColors)
  for (const window of getBackgroundCapableWindows()) {
    try {
      window.setVibrancy(material)
    } catch {
      // A material refresh is cosmetic; keep the current backdrop if AppKit
      // rejects a live update during a window transition.
    }
  }
}

function broadcastWindowBackgroundChanged(snapshot: WindowBackgroundSnapshot): void {
  for (const window of getBackgroundCapableWindows()) {
    if (!window.webContents.isDestroyed()) {
      window.webContents.send('window:background-changed', snapshot)
    }
  }
}

function getWindowBackgroundQuery(background: WindowBackgroundState): Record<string, string> {
  return {
    bg: background.mode,
    bgt: String(background.transparency),
  }
}

// Every mode switch recreates the main window: `transparent` (clear) is a
// creation-time flag, and the flat-chrome DWM tweaks applied to solid windows
// (DWMWA_NCRENDERING_POLICY disabled) are sticky on the HWND and fight the
// acrylic backdrop — DWM flickers between composited states, worst at screen
// edges. A fresh window gets exactly the right chrome for its mode. Popouts
// are destroyed alongside it and re-opened by the fresh renderer from
// persisted profile state.
function recreateWindowsForBackgroundChange(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow()
    return
  }

  const restoreBounds = toLogicalBounds(mainWindow)
  const wasMaximized = mainWindow.isMaximized()

  windowRecreationPending = true
  allowMainWindowClose = true
  mainWindow.once('closed', () => {
    try {
      createMainWindow(restoreBounds)
      if (wasMaximized && !windowDocking?.controller.ownsGeometry) {
        mainWindow?.maximize()
      }
    } finally {
      windowRecreationPending = false
    }
  })
  mainWindow.close()
}

function normalizeProfileMenuRequest(raw: unknown): ProfileMenuRequest | null {
  if (typeof raw !== 'object' || raw === null) return null

  const candidate = raw as Partial<ProfileMenuRequest>
  if (
    typeof candidate.x !== 'number'
    || typeof candidate.y !== 'number'
    || !Array.isArray(candidate.profiles)
  ) {
    return null
  }

  const profiles = candidate.profiles
    .filter((profile): profile is ProfileMenuRequest['profiles'][number] => {
      return typeof profile?.id === 'string'
        && typeof profile?.name === 'string'
        && typeof profile?.isDefault === 'boolean'
    })
    .map((profile) => ({
      id: profile.id,
      name: profile.name,
      isDefault: profile.isDefault,
    }))

  return {
    x: Math.round(candidate.x),
    y: Math.round(candidate.y),
    profiles,
    activeProfileId: typeof candidate.activeProfileId === 'string' ? candidate.activeProfileId : null,
  }
}

function buildProfileMenuTemplate(
  request: ProfileMenuRequest,
  sender: WebContents,
): MenuItemConstructorOptions[] {
  const activeProfile = request.activeProfileId
    ? request.profiles.find((profile) => profile.id === request.activeProfileId) ?? null
    : null

  const template: MenuItemConstructorOptions[] = [
    { label: 'Profiles', enabled: false },
    ...request.profiles.map((profile) => ({
      type: 'checkbox' as const,
      checked: profile.id === request.activeProfileId,
      label: profile.name,
      click: () => sendToRenderer(sender, 'profile-menu:load', profile.id),
    })),
    { type: 'separator' },
    {
      label: 'Save as New Profile',
      click: () => sendToRenderer(sender, 'profile-menu:save-new'),
    },
  ]

  if (activeProfile) {
    template.push({
      label: `Save to "${activeProfile.name}"`,
      click: () => sendToRenderer(sender, 'profile-menu:save-overwrite'),
    })
  }

  template.push(
    { type: 'separator' },
    {
      label: 'Import .prsm...',
      click: () => sendToRenderer(sender, 'profile-menu:import'),
    },
    {
      label: 'Show Profiles Folder',
      click: () => sendToRenderer(sender, 'profile-menu:show-folder'),
    },
  )

  if (activeProfile && !activeProfile.isDefault) {
    template.push(
      { type: 'separator' },
      {
        label: `Rename "${activeProfile.name}"...`,
        click: () => sendToRenderer(sender, 'profile-menu:rename-active', activeProfile.id),
      },
      {
        label: `Delete "${activeProfile.name}"`,
        click: () => sendToRenderer(sender, 'profile-menu:delete-active', activeProfile.id),
      },
    )
  }

  return template
}

function normalizeBounds(kind: ScopeKind, raw: unknown, fallback: WindowBounds): WindowBounds {
  if (typeof raw !== 'object' || raw === null) return fallback

  const candidate = raw as Partial<WindowBounds>
  if (
    typeof candidate.x !== 'number'
    || typeof candidate.y !== 'number'
    || typeof candidate.width !== 'number'
    || typeof candidate.height !== 'number'
  ) {
    return fallback
  }

  return {
    x: Math.round(candidate.x),
    y: Math.round(candidate.y),
    width: Math.max(getScopePopoutMinWidth(kind), Math.round(candidate.width)),
    height: Math.max(POPOUT_DEFAULTS.minHeight, Math.round(candidate.height)),
  }
}

function emitAlwaysOnTopChanged(window: BrowserWindow, next: boolean): void {
  if (window.isDestroyed() || window.webContents.isDestroyed()) {
    return
  }

  window.webContents.send('window:always-on-top-changed', next)
}

async function persistAlwaysOnTopPreference(window: BrowserWindow, next: boolean): Promise<void> {
  if (isMainRendererWindow(window)) {
    await getWindowStateStore().setMainAlwaysOnTop(next)
    return
  }

  const kind = getScopeKindForWindow(window)
  if (kind) {
    await getWindowStateStore().setPopoutAlwaysOnTop(kind, next)
  }
}

function setWindowAlwaysOnTop(window: BrowserWindow, next: boolean): void {
  if (isMainRendererWindow(window) && windowDocking?.controller.ownsGeometry) return
  if (window.isDestroyed()) {
    return
  }

  window.setAlwaysOnTop(next)
  emitAlwaysOnTopChanged(window, next)
  void persistAlwaysOnTopPreference(window, next).catch((error) => {
    console.warn(`Could not persist always-on-top state for ${describeWindow(window)}:`, error)
  })
}

function loadRendererTarget(window: BrowserWindow, query: Record<string, string>): void {
  if (process.env.ELECTRON_RENDERER_URL) {
    const url = new URL(process.env.ELECTRON_RENDERER_URL)
    for (const [key, value] of Object.entries(query)) {
      url.searchParams.set(key, value)
    }
    void window.loadURL(url.toString())
    return
  }

  void window.loadFile(join(__dirname, '../renderer/index.html'), { query })
}

async function showCustomDialog(options: DialogOptions): Promise<DialogResult> {
  return new Promise((resolve) => {
    const win = new BrowserWindow({
      width: 380,
      height: 200,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      alwaysOnTop: true,
      hasShadow: false,
      skipTaskbar: true,
      show: false,
      ...getStaticWindowIconOptions(),
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: false,
      },
    })
    customDialogWindows.set(win, { options, ready: false })

    win.center()

    const onResult = (_event: Electron.IpcMainEvent, result: DialogResult) => {
      if (_event.sender !== win.webContents) return
      resolve(result)
      win.destroy()
    }

    ipcMain.on('dialog:result', onResult)

    win.once('closed', () => {
      customDialogWindows.delete(win)
      ipcMain.removeListener('dialog:result', onResult)
      resolve({ buttonIndex: options.cancelId ?? options.buttons.length - 1 })
    })

    loadRendererTarget(win, { mode: 'dialog' })
  })
}

function createMainWindow(restoreBounds?: WindowBounds): void {
  const background = getEffectiveWindowBackground()
  const initialBounds = restoreBounds
    ? clampRestoredWindowBounds(restoreBounds, getDisplayWorkAreas(), RESTORED_WINDOW_VISIBLE_MARGIN)
    : null

  mainWindow = new BrowserWindow({
    ...WINDOW_DEFAULTS,
    ...(initialBounds ?? {}),
    ...getFramelessWindowOptions(background),
    alwaysOnTop: getWindowStateStore().getMainAlwaysOnTop(),
    autoHideMenuBar: true,
    resizable: true,
    maximizable: true,
    fullscreenable: true,
    show: !appHiddenToTray,
    title: 'Prism',
    ...getStaticWindowIconOptions(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  })
  if (background.mode === 'solid') {
    applyFlatFramelessChrome(mainWindow)
  } else if (background.mode === 'blurred') {
    applyAcrylicBlurBehind(mainWindow)
  }
  const window = mainWindow
  mainWindowSettings = new MainWindowSettingsController({
    bounds: () => window.getBounds(),
    normalBounds: () => window.getNormalBounds(),
    workAreas: getDisplayWorkAreas,
    zoomFactor: () => window.webContents.getZoomFactor(),
    chromeHeight: () => Math.max(0, window.getBounds().height - window.getContentBounds().height),
    maximized: () => window.isMaximized(),
    fullScreen: () => window.isFullScreen(),
    setMinimumHeight: height => {
      const [width, previousHeight] = window.getMinimumSize()
      if (previousHeight !== height) window.setMinimumSize(width, height)
    },
    setBounds: bounds => {
      suppressMainWindowSync()
      if (supportsGeometryPersistence()) window.setBounds(bounds)
      else window.setSize(bounds.width, bounds.height)
    },
    publish: layout => window.webContents.send('window:settings-layout', layout),
  })
  if (restoreBounds) mainWindowSettings.setLogicalBounds(normalizeMainWindowBounds(restoreBounds))

  const refreshSettingsLayout = (): void => {
    if (!window.isDestroyed() && !windowDocking?.controller.ownsGeometry) mainWindowSettings?.refresh()
  }
  screen.on('display-added', refreshSettingsLayout)
  screen.on('display-removed', refreshSettingsLayout)
  screen.on('display-metrics-changed', refreshSettingsLayout)
  window.webContents.on('zoom-changed', () => setImmediate(refreshSettingsLayout))
  const windowModeChanged = (event: 'maximize' | 'unmaximize' | 'enter-full-screen' | 'leave-full-screen'): void => {
    if (!windowDocking?.controller.ownsGeometry) mainWindowSettings?.modeChanged(event)
  }
  window.on('maximize', () => windowModeChanged('maximize'))
  window.on('unmaximize', () => windowModeChanged('unmaximize'))
  window.on('enter-full-screen', () => windowModeChanged('enter-full-screen'))
  window.on('leave-full-screen', () => windowModeChanged('leave-full-screen'))

  mainWindow.on('close', (event) => {
    if (allowMainWindowClose || isAppQuitting || mainWindow?.webContents.isDestroyed()) {
      allowMainWindowClose = false
      mainWindowClosePending = false
      pendingMainWindowCloseDisposition = null
      return
    }

    event.preventDefault()
    requestMainWindowDisposition(resolveMainWindowCloseDisposition({
      closeToTray: desktopIntegrationPreferences.closeToTray,
      isAppQuitting,
      trayAvailable: isTrayAvailable(),
      windowRecreationPending,
    }))
  })

  mainWindow.on('closed', () => {
    if (resizeWindow === mainWindow) {
      stopWindowResizeController()
    }
    stopWindowMoveController()
    if (mainWindowBoundsTimer) {
      clearTimeout(mainWindowBoundsTimer)
      mainWindowBoundsTimer = null
    }
    if (mainWindow) {
      windowSettingsHeights.delete(mainWindow.id)
      windowSettingsBottomAnchors.delete(mainWindow.id)
    }
    screen.removeListener('display-added', refreshSettingsLayout)
    screen.removeListener('display-removed', refreshSettingsLayout)
    screen.removeListener('display-metrics-changed', refreshSettingsLayout)
    mainWindowSettings?.dispose()
    mainWindowSettings = null
    suppressMainWindowSyncUntil = 0
    mainRendererReady = false
    trayRendererReady = false
    latestTrayRendererState = { ...DEFAULT_TRAY_RENDERER_STATE }
    pendingTrayRendererCommands.clear()
    allowMainWindowClose = false
    mainWindowClosePending = false
    pendingMainWindowCloseDisposition = null
    mainWindow = null

    for (const kind of SCOPE_KINDS) {
      destroyScopePopoutWindow(kind)
    }
    if (nowPlayingConfigWindow && !nowPlayingConfigWindow.isDestroyed()) {
      nowPlayingConfigWindow.close()
    }
    refreshTrayMenu()
  })

  mainWindow.on('move', () => {
    if (!mainWindow) return
    if (!windowDocking?.controller.ownsGeometry) mainWindowSettings?.geometryChanged()
    scheduleMainWindowBoundsSave(mainWindow)
  })
  mainWindow.on('resize', () => {
    if (!mainWindow) return
    if (!windowDocking?.controller.ownsGeometry) mainWindowSettings?.geometryChanged()
    scheduleMainWindowBoundsSave(mainWindow)
  })
  mainWindow.on('focus', () => {
    raiseMainWindowAboveNormalPopouts()
  })
  mainWindow.on('show', refreshTrayMenu)
  mainWindow.on('hide', refreshTrayMenu)
  mainWindow.on('minimize', refreshTrayMenu)
  mainWindow.on('restore', refreshTrayMenu)
  mainWindow.webContents.on('did-start-loading', () => {
    trayRendererReady = false
    refreshTrayMenu()
  })

  windowDocking?.attach(mainWindow)
  loadRendererTarget(mainWindow, { window: 'main', ...getWindowBackgroundQuery(background) })
}

function sendScopePopoutBoundsChanged(kind: ScopeKind, window: BrowserWindow): void {
  if (!dockingGeometryGuard.shouldPersist(window.id, Boolean(windowDocking?.controller.ownsGeometry))) return
  if (
    !mainWindow
    || mainWindow.isDestroyed()
    || window.isDestroyed()
    || !mainRendererReady
    || !supportsGeometryPersistence()
  ) return

  mainWindow.webContents.send('scope-popout:bounds-changed', kind, toLogicalBounds(window))
}

function emitPopoutBoundsChanged(kind: ScopeKind, window: BrowserWindow): void {
  if (
    !mainWindow
    || mainWindow.isDestroyed()
    || window.isDestroyed()
    || !mainRendererReady
    || !supportsGeometryPersistence()
  ) return

  const existingTimer = popoutBoundsTimers.get(kind)
  if (existingTimer) {
    clearTimeout(existingTimer)
  }

  const timer = setTimeout(() => {
    popoutBoundsTimers.delete(kind)

    if (!mainWindow || mainWindow.isDestroyed() || window.isDestroyed()) return
    if (suppressNextPopoutBoundsEvents.has(kind)) {
      suppressNextPopoutBoundsEvents.delete(kind)
      return
    }
    sendScopePopoutBoundsChanged(kind, window)
  }, 80)

  popoutBoundsTimers.set(kind, timer)
}

function flushScopePopoutBoundsChanged(kind: ScopeKind, window: BrowserWindow): void {
  const existingTimer = popoutBoundsTimers.get(kind)
  if (existingTimer) {
    clearTimeout(existingTimer)
    popoutBoundsTimers.delete(kind)
  }

  suppressNextPopoutBoundsEvents.delete(kind)
  sendScopePopoutBoundsChanged(kind, window)
}

function flushRepositionedWindowBounds(window: BrowserWindow): void {
  dockingGeometryGuard.userChange(window.id)
  if (isMainRendererWindow(window)) {
    flushMainWindowBoundsChanged(window)
    return
  }

  const kind = getScopeKindForWindow(window)
  if (kind) {
    flushScopePopoutBoundsChanged(kind, window)
  }
}

function destroyScopePopoutWindow(kind: ScopeKind): void {
  const window = scopePopoutWindows.get(kind)
  if (!window) return

  const pendingTimer = popoutBoundsTimers.get(kind)
  if (pendingTimer) {
    clearTimeout(pendingTimer)
    popoutBoundsTimers.delete(kind)
  }

  suppressNextPopoutBoundsEvents.delete(kind)
  scopePopoutCloseAllowed.add(kind)
  scopePopoutWindows.delete(kind)

  if (!window.isDestroyed()) {
    window.close()
    return
  }

  scopePopoutCloseAllowed.delete(kind)
}

function createScopePopoutWindow(kind: ScopeKind, rawBounds?: WindowBounds): BrowserWindow | null {
  if (!mainWindow) return null

  const existing = scopePopoutWindows.get(kind)
  if (existing && !existing.isDestroyed()) {
    return existing
  }

  const shouldRestoreGeometry = supportsGeometryPersistence()
  const mainBounds = shouldRestoreGeometry ? mainWindow.getBounds() : null
  const fallbackBounds: WindowBounds = mainBounds
    ? {
        x: mainBounds.x + 40,
        y: mainBounds.y + 40,
        width: POPOUT_DEFAULTS.width,
        height: POPOUT_DEFAULTS.height,
      }
    : {
        x: Math.round(screen.getPrimaryDisplay().workArea.x + 48),
        y: Math.round(screen.getPrimaryDisplay().workArea.y + 48),
        width: POPOUT_DEFAULTS.width,
        height: POPOUT_DEFAULTS.height,
      }
  const normalizedBounds = shouldRestoreGeometry
    ? normalizeBounds(kind, rawBounds, fallbackBounds)
    : fallbackBounds
  const bounds = shouldRestoreGeometry
    ? clampRestoredWindowBounds(normalizedBounds, getDisplayWorkAreas(), RESTORED_WINDOW_VISIBLE_MARGIN)
    : normalizedBounds
  suppressNextPopoutBoundsEvents.add(kind)

  const background = getEffectiveWindowBackground()
  const options: BrowserWindowConstructorOptions = {
    width: bounds.width,
    height: bounds.height,
    minWidth: getScopePopoutMinWidth(kind),
    minHeight: POPOUT_DEFAULTS.minHeight,
    ...getFramelessWindowOptions(background),
    autoHideMenuBar: true,
    title: `Prism ${SCOPE_LABELS[kind]}`,
    alwaysOnTop: getWindowStateStore().getPopoutAlwaysOnTop(kind),
    ...(process.platform === 'darwin' ? { acceptFirstMouse: true } : {}),
    show: false,
    ...getStaticWindowIconOptions(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  }

  if (shouldRestoreGeometry) {
    options.x = bounds.x
    options.y = bounds.y
  }

  const popoutWindow = new BrowserWindow(options)
  if (background.mode === 'solid') {
    applyFlatFramelessChrome(popoutWindow)
  } else if (background.mode === 'blurred') {
    applyAcrylicBlurBehind(popoutWindow)
  }
  setSettingsHeightForWindow(popoutWindow, 0)
  scopePopoutWindows.set(kind, popoutWindow)

  popoutWindow.on('close', (event) => {
    if (scopePopoutCloseAllowed.has(kind) || !mainWindow || mainWindow.isDestroyed()) {
      return
    }

    event.preventDefault()
    mainWindow.webContents.send('scope-popout:close-requested', kind)
  })

  popoutWindow.on('closed', () => {
    dockingGeometryGuard.forget(popoutWindow.id)
    if (resizeWindow === popoutWindow) {
      stopWindowResizeController()
    }
    windowSettingsHeights.delete(popoutWindow.id)
    windowSettingsBottomAnchors.delete(popoutWindow.id)
    scopePopoutWindows.delete(kind)
    scopePopoutCloseAllowed.delete(kind)

    const pendingTimer = popoutBoundsTimers.get(kind)
    if (pendingTimer) {
      clearTimeout(pendingTimer)
      popoutBoundsTimers.delete(kind)
    }
  })

  popoutWindow.on('will-move', () => dockingGeometryGuard.userChange(popoutWindow.id))
  popoutWindow.on('will-resize', () => dockingGeometryGuard.userChange(popoutWindow.id))
  popoutWindow.on('move', () => emitPopoutBoundsChanged(kind, popoutWindow))
  popoutWindow.on('resize', () => emitPopoutBoundsChanged(kind, popoutWindow))

  loadRendererTarget(popoutWindow, { window: 'scope-popout', scope: kind, ...getWindowBackgroundQuery(background) })
  return popoutWindow
}

function syncScopePopouts(nextState: ScopePopoutSyncStateMap): void {
  for (const kind of SCOPE_KINDS) {
    const desired = nextState[kind]
    if (!desired?.shouldBeOpen) {
      destroyScopePopoutWindow(kind)
      continue
    }

    const popoutWindow = createScopePopoutWindow(kind, desired.bounds)
    if (!popoutWindow || popoutWindow.isDestroyed()) continue

    if (supportsGeometryPersistence() && desired.bounds) {
      const currentBounds = popoutWindow.getBounds()
      const nextBounds = clampRestoredWindowBounds(
        normalizeBounds(kind, desired.bounds, currentBounds),
        getDisplayWorkAreas(),
        RESTORED_WINDOW_VISIBLE_MARGIN,
      )
      const hasBoundsDelta =
        currentBounds.x !== nextBounds.x
        || currentBounds.y !== nextBounds.y
        || currentBounds.width !== nextBounds.width
        || currentBounds.height !== nextBounds.height

      if (hasBoundsDelta) {
        suppressNextPopoutBoundsEvents.add(kind)
        applyLogicalBounds(popoutWindow, nextBounds)
      }
    }
  }
}

function normalizeNowPlayingConfigBounds(raw: unknown, fallback: WindowBounds): WindowBounds {
  if (typeof raw !== 'object' || raw === null) {
    return fallback
  }

  const candidate = raw as Partial<WindowBounds>
  if (
    typeof candidate.x !== 'number'
    || typeof candidate.y !== 'number'
    || typeof candidate.width !== 'number'
    || typeof candidate.height !== 'number'
  ) {
    return fallback
  }

  return {
    x: Math.round(candidate.x),
    y: Math.round(candidate.y),
    width: Math.max(NOW_PLAYING_CONFIG_DEFAULTS.minWidth, Math.round(candidate.width)),
    height: Math.max(NOW_PLAYING_CONFIG_DEFAULTS.minHeight, Math.round(candidate.height)),
  }
}

function scheduleNowPlayingConfigBoundsSave(window: BrowserWindow): void {
  if (!supportsGeometryPersistence()) {
    return
  }

  if (nowPlayingConfigBoundsTimer) {
    clearTimeout(nowPlayingConfigBoundsTimer)
  }

  nowPlayingConfigBoundsTimer = setTimeout(() => {
    nowPlayingConfigBoundsTimer = null
    if (window.isDestroyed()) return
    void getWindowStateStore().setNowPlayingConfigWindowBounds(window.getBounds()).catch((error) => {
      console.warn('Could not persist now-playing config window bounds:', error)
    })
  }, 80)
}

function createNowPlayingConfigWindow(): BrowserWindow {
  if (nowPlayingConfigWindow && !nowPlayingConfigWindow.isDestroyed()) {
    return nowPlayingConfigWindow
  }

  const shouldRestoreGeometry = supportsGeometryPersistence()
  const anchorBounds = shouldRestoreGeometry ? mainWindow?.getBounds() ?? null : null
  const fallbackBounds: WindowBounds = anchorBounds
    ? {
        x: anchorBounds.x + 40,
        y: anchorBounds.y + 40,
        width: NOW_PLAYING_CONFIG_DEFAULTS.width,
        height: NOW_PLAYING_CONFIG_DEFAULTS.height,
      }
    : {
        x: Math.round(screen.getPrimaryDisplay().workArea.x + 48),
        y: Math.round(screen.getPrimaryDisplay().workArea.y + 48),
        width: NOW_PLAYING_CONFIG_DEFAULTS.width,
        height: NOW_PLAYING_CONFIG_DEFAULTS.height,
      }
  const bounds = shouldRestoreGeometry
    ? normalizeNowPlayingConfigBounds(
        getWindowStateStore().getNowPlayingConfigWindowBounds(),
        fallbackBounds,
      )
    : fallbackBounds

  const options: BrowserWindowConstructorOptions = {
    width: bounds.width,
    height: bounds.height,
    minWidth: NOW_PLAYING_CONFIG_DEFAULTS.minWidth,
    minHeight: NOW_PLAYING_CONFIG_DEFAULTS.minHeight,
    // The config window is a form UI; it always keeps a solid background.
    ...getFramelessWindowOptions(),
    autoHideMenuBar: true,
    title: 'Prism Now Playing',
    show: false,
    ...getStaticWindowIconOptions(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  }

  if (shouldRestoreGeometry) {
    options.x = bounds.x
    options.y = bounds.y
  }

  nowPlayingConfigWindow = new BrowserWindow(options)
  applyFlatFramelessChrome(nowPlayingConfigWindow)

  const configWindow = nowPlayingConfigWindow

  bindNowPlayingWindowConsumer(configWindow.webContents, getNowPlayingManager(), (error) => {
    console.warn('Could not update now-playing config window activity:', error)
  })

  configWindow.once('ready-to-show', () => {
    if (!configWindow.isDestroyed() && !appHiddenToTray) {
      configWindow.show()
      configWindow.focus()
    }
  })

  configWindow.on('move', () => {
    scheduleNowPlayingConfigBoundsSave(configWindow)
  })
  configWindow.on('resize', () => {
    scheduleNowPlayingConfigBoundsSave(configWindow)
  })
  configWindow.on('closed', () => {
    if (resizeWindow === configWindow) {
      stopWindowResizeController()
    }
    if (nowPlayingConfigBoundsTimer) {
      clearTimeout(nowPlayingConfigBoundsTimer)
      nowPlayingConfigBoundsTimer = null
    }
    windowSettingsHeights.delete(configWindow.id)
    windowSettingsBottomAnchors.delete(configWindow.id)
    nowPlayingConfigWindow = null
  })

  loadRendererTarget(configWindow, { window: 'now-playing-config' })
  return configWindow
}

function openNowPlayingConfigWindow(): void {
  const configWindow = createNowPlayingConfigWindow()
  if (configWindow.isMinimized()) {
    configWindow.restore()
  }
  configWindow.show()
  configWindow.focus()
}

function setupPermissions(): void {
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    if (permission === 'media') {
      callback(true)
    } else {
      callback(false)
    }
  })
}

function setupIPC(): void {
  ipcMain.handle('window:docking-get', () => windowDocking?.controller.snapshot
    ?? { ...normalizeWindowDocking(undefined), supported: false, active: false, error: null })
  ipcMain.handle('window:docking-set', (event, enabled: unknown) => {
    if (!isMainRendererWindow(getWindowFromSender(event.sender)) || typeof enabled !== 'boolean') return null
    if (mainWindow) flushMainWindowBoundsChanged(mainWindow)
    windowDocking?.controller.setEnabled(enabled)
    return windowDocking?.controller.snapshot ?? null
  })
  ipcMain.handle('window:docked-settings-show', (event, height: unknown) => {
    if (!isMainRendererWindow(getWindowFromSender(event.sender)) || typeof height !== 'number') return false
    return windowDocking?.showSettings(height) ?? false
  })
  ipcMain.on('window:docked-settings-close', event => {
    if (isMainRendererWindow(getWindowFromSender(event.sender))) windowDocking?.closeSettings()
  })
  ipcMain.on('window:minimize', (event) => {
    getWindowFromSender(event.sender)?.minimize()
  })

  ipcMain.on('window:start-move', (event) => {
    if (!supportsProgrammaticReposition()) {
      return
    }

    const targetWindow = getWindowFromSender(event.sender)
    if (!targetWindow) return

    stopWindowResizeController()
    stopWindowMoveController()
    const cursor = screen.getCursorScreenPoint()
    moveStartCursor = { x: cursor.x, y: cursor.y }
    moveStartBounds = targetWindow.getBounds()

    moveInterval = setInterval(() => {
      if (!targetWindow || targetWindow.isDestroyed() || !moveStartCursor || !moveStartBounds) return
      const current = screen.getCursorScreenPoint()
      const dx = current.x - moveStartCursor.x
      const dy = current.y - moveStartCursor.y
      dockingGeometryGuard.userChange(targetWindow.id)

      if (isMainRendererWindow(targetWindow) && windowDocking?.controller.ownsGeometry) {
        if (Math.abs(dx) < 4 && Math.abs(dy) < 4) return
        moveStartBounds = windowDocking.controller.undockForDrag(moveStartCursor) ?? targetWindow.getBounds()
      }

      if (isMainRendererWindow(targetWindow)) {
        const nextBounds = clampDraggedMainWindowBounds({
          x: moveStartBounds.x + dx,
          y: moveStartBounds.y + dy,
          width: moveStartBounds.width,
          height: moveStartBounds.height,
        }, getDisplayWorkAreas(), MAIN_WINDOW_VISIBLE_GRAB_MARGIN)
        targetWindow.setPosition(nextBounds.x, nextBounds.y)
        return
      }

      targetWindow.setPosition(moveStartBounds.x + dx, moveStartBounds.y + dy)
    }, 16)
  })

  ipcMain.on('window:stop-move', () => {
    stopWindowMoveController()
  })

  ipcMain.on('window:start-resize', (event, rawEdge: unknown) => {
    if (process.platform !== 'win32' || !isResizeDirection(rawEdge)) return

    const targetWindow = getWindowFromSender(event.sender)
    if (!targetWindow || targetWindow.isDestroyed()) return

    if (isMainRendererWindow(targetWindow) && windowDocking?.controller.ownsGeometry) {
      const inwardEdge = windowDocking.controller.snapshot.edge === 'top' ? 's' : 'n'
      if (rawEdge !== inwardEdge) return
    }

    stopWindowMoveController()
    stopWindowResizeController()

    resizeWindow = targetWindow
    resizeEdge = rawEdge
    resizeStartCursor = screen.getCursorScreenPoint()
    resizeStartBounds = targetWindow.getBounds()

    resizeInterval = setInterval(() => {
      if (
        !resizeWindow
        || resizeWindow.isDestroyed()
        || !resizeStartCursor
        || !resizeStartBounds
        || !resizeEdge
      ) {
        stopWindowResizeController()
        return
      }

      const currentCursor = screen.getCursorScreenPoint()
      dockingGeometryGuard.userChange(resizeWindow.id)
      // A non-resizable Electron window reports its current size as its minimum.
      const [minWidth, minHeight] = isMainRendererWindow(resizeWindow) && windowDocking?.controller.ownsGeometry
        ? [WINDOW_DEFAULTS.minWidth, WINDOW_DEFAULTS.minHeight] : resizeWindow.getMinimumSize()
      const nextBounds = calculateResizedWindowBounds({
        edge: resizeEdge,
        startBounds: resizeStartBounds,
        startCursor: resizeStartCursor,
        cursor: currentCursor,
        minWidth,
        minHeight,
      })

      if (isMainRendererWindow(resizeWindow) && windowDocking?.controller.ownsGeometry) {
        windowDocking.controller.resize(nextBounds.height)
      } else {
        resizeWindow.setBounds(nextBounds)
      }
    }, 16)
  })

  ipcMain.on('window:stop-resize', () => {
    stopWindowResizeController()
  })

  ipcMain.on('window:close', (event) => {
    getWindowFromSender(event.sender)?.close()
  })

  ipcMain.on('window:close-response', (event, shouldClose: boolean) => {
    const targetWindow = getWindowFromSender(event.sender)
    if (!targetWindow || !isMainRendererWindow(targetWindow)) return

    const disposition = pendingMainWindowCloseDisposition ?? 'close'
    mainWindowClosePending = false
    pendingMainWindowCloseDisposition = null
    if (!shouldClose) {
      return
    }
    executeMainWindowCloseDisposition(disposition)
  })

  ipcMain.on('window:toggle-always-on-top', (event) => {
    const targetWindow = getWindowFromSender(event.sender)
    if (!targetWindow) return

    setWindowAlwaysOnTop(targetWindow, !targetWindow.isAlwaysOnTop())
  })

  ipcMain.handle('window:is-always-on-top', (event) => {
    return getWindowFromSender(event.sender)?.isAlwaysOnTop() ?? false
  })

  ipcMain.handle('window:get-background', () => {
    return getWindowBackgroundSnapshot()
  })

  ipcMain.handle('window:set-background', async (_event, raw: unknown) => {
    const next = normalizeWindowBackgroundState(raw)
    const previousEffective = getEffectiveWindowBackground()
    await getWindowStateStore().setWindowBackground(next)
    const nextEffective = getEffectiveWindowBackground()

    if (previousEffective.mode !== nextEffective.mode) {
      recreateWindowsForBackgroundChange()
    } else {
      // Transparency-only changes are pure CSS in the renderers.
      broadcastWindowBackgroundChanged(getWindowBackgroundSnapshot())
    }

    return getWindowBackgroundSnapshot()
  })

  ipcMain.handle('window:is-cursor-inside', (event) => {
    const targetWindow = getWindowFromSender(event.sender)
    return targetWindow ? isCursorInsideWindow(targetWindow) : false
  })

  ipcMain.handle('app:get-build-info', () => {
    return getAppBuildInfo()
  })

  ipcMain.handle('audio:request-microphone-access', async () => {
    if (process.platform !== 'darwin') return true
    const status = systemPreferences.getMediaAccessStatus('microphone')
    if (status === 'granted') return true
    if (status === 'denied' || status === 'restricted') return false
    return systemPreferences.askForMediaAccess('microphone')
  })

  ipcMain.handle('daw-bridge:get-snapshot', () => {
    return dawBridgeService?.getSnapshot() ?? {
      available: false,
      reason: 'The DAW bridge listener is not initialized.',
      selectedSourceId: null,
      sources: [],
    } satisfies DawBridgeSnapshot
  })

  ipcMain.handle('daw-bridge:select-source', (_event, sourceId: unknown) => {
    return dawBridgeService?.selectSource(typeof sourceId === 'string' ? sourceId : null) ?? {
      available: false,
      reason: 'The DAW bridge listener is not initialized.',
      selectedSourceId: null,
      sources: [],
    } satisfies DawBridgeSnapshot
  })

  ipcMain.on('audio-clips:start-drag', (event, rawPayload: unknown) => {
    const targetWindow = getWindowFromSender(event.sender)
    if (!targetWindow || !isMainRendererWindow(targetWindow)) return

    try {
      const filePath = getAudioClipLibrary().writeClip(rawPayload)
      event.sender.startDrag({
        file: filePath,
        icon: getAudioClipDragIcon(),
      })
    } catch (error) {
      const detail = error instanceof Error && error.message
        ? error.message
        : 'Unknown audio clip error.'
      event.sender.send('audio-clips:drag-error', `Could not create the audio clip: ${detail}`)
    }
  })

  registerReferenceTracks()

  ipcMain.handle('audio-clips:reveal-folder', async (event) => {
    const targetWindow = getWindowFromSender(event.sender)
    if (!targetWindow || !isMainRendererWindow(targetWindow)) {
      throw new Error('The Prism Captures folder is unavailable from this window.')
    }

    const folderPath = getAudioClipLibrary().ensureDirectory()
    const openResult = await shell.openPath(folderPath)
    if (openResult) {
      throw new Error(openResult)
    }
  })

  ipcMain.handle('updates:check', async () => {
    return checkForUpdates(app.getVersion())
  })

  ipcMain.handle('updates:open-releases-page', async (_event, releaseUrl: unknown) => {
    await shell.openExternal(resolveSafeReleaseUrl(releaseUrl))
  })

  ipcMain.handle('now-playing:get-state', async () => {
    return getNowPlayingManager().getState()
  })

  ipcMain.handle('now-playing:set-active', async (event, active: boolean) => {
    return getNowPlayingManager().setConsumerActive(event.sender.id, Boolean(active))
  })

  ipcMain.handle('now-playing:save-provider-config', async (_event, providerId: string, rawConfig: unknown) => {
    if (providerId !== 'astra' && providerId !== 'spotify' && providerId !== 'tidal' && providerId !== 'generic') {
      throw new Error('Invalid now-playing provider.')
    }
    return getNowPlayingManager().saveProviderConfig(providerId, rawConfig)
  })

  ipcMain.handle('now-playing:set-provider-priority', async (_event, providerPriority: string[]) => {
    return getNowPlayingManager().setProviderPriority(providerPriority)
  })

  ipcMain.handle('now-playing:retry-provider', async (_event, providerId: string) => {
    if (providerId !== 'astra' && providerId !== 'spotify' && providerId !== 'tidal' && providerId !== 'generic') {
      throw new Error('Invalid now-playing provider.')
    }
    return getNowPlayingManager().retryProvider(providerId)
  })

  ipcMain.handle('now-playing:send-control', async (_event, command: NowPlayingControlCommand) => {
    return getNowPlayingManager().sendControl(command)
  })

  ipcMain.handle('now-playing:open-config-window', async () => {
    openNowPlayingConfigWindow()
  })

  ipcMain.handle('profiles:get-snapshot', async () => {
    return getProfileLibrary().getSnapshot()
  })

  ipcMain.handle('profiles:save-new', async (_event, name: string, rawProfile: unknown) => {
    return getProfileLibrary().saveNewProfile(name, normalizeIncomingProfile(rawProfile, name))
  })

  ipcMain.handle('profiles:overwrite', async (_event, id: string, rawProfile: unknown) => {
    return getProfileLibrary().overwriteProfile(id, normalizeIncomingProfile(rawProfile))
  })

  ipcMain.handle('profiles:load', async (_event, id: string) => {
    referenceTrackJobs.cancel()
    return getProfileLibrary().loadProfile(id)
  })

  ipcMain.handle('profiles:delete', async (_event, id: string) => {
    return getProfileLibrary().deleteProfile(id)
  })

  ipcMain.handle('profiles:rename', async (_event, id: string, name: string) => {
    return getProfileLibrary().renameProfile(id, name)
  })

  ipcMain.handle('profiles:import-dialog', async () => {
    const targetWindow = mainWindow ?? BrowserWindow.getFocusedWindow() ?? undefined
    const dialogOptions: OpenDialogOptions = {
      properties: ['openFile'],
      filters: [
        {
          name: 'Prism Profiles',
          extensions: ['prsm'],
        },
      ],
    }
    const result = targetWindow
      ? await dialog.showOpenDialog(targetWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions)

    if (result.canceled || result.filePaths.length === 0) {
      return null
    }

    return getProfileLibrary().importProfileFromPath(result.filePaths[0])
  })

  ipcMain.handle('profiles:import-path', async (_event, path: string) => {
    return getProfileLibrary().importProfileFromPath(path)
  })

  ipcMain.handle('profiles:prompt-unsaved', async (_event, profileName: string | null) => {
    const result = await showCustomDialog({
      type: 'confirm',
      title: 'Unsaved Profile Changes',
      message: profileName
        ? `Save changes to "${profileName}"?`
        : 'Save unsaved profile changes?',
      detail: 'Your profile changes will be lost if you continue without saving.',
      buttons: ['Save', 'Discard', 'Cancel'],
      defaultId: 0,
      cancelId: 2,
    })

    if (result.buttonIndex === 0) return 'save'
    if (result.buttonIndex === 1) return 'discard'
    return 'cancel'
  })

  ipcMain.handle('dialog:show', async (_event, options: DialogOptions) => {
    return showCustomDialog(options)
  })

  ipcMain.handle('dialog:get-config', (event): DialogConfig => {
    const win = getWindowFromSender(event.sender)
    const state = win && customDialogWindows.get(win)
    if (!state) throw new Error('Dialog configuration is only available to dialog windows.')
    return { options: state.options, theme: activeDialogTheme }
  })

  ipcMain.on('dialog:layout-ready', (event, layout: DialogLayout) => {
    const win = getWindowFromSender(event.sender)
    const state = win && customDialogWindows.get(win)
    if (!win || !state || !Number.isFinite(layout?.height) || layout.height <= 0) return

    const bounds = win.getBounds()
    const { workArea } = screen.getDisplayMatching(bounds)
    const maxHeight = Math.max(1, workArea.height - 32)
    const height = Math.min(maxHeight, Math.max(120, Math.ceil(layout.height)))
    const y = Math.round(Math.max(workArea.y + 16, Math.min(
      bounds.y + (bounds.height - height) / 2,
      workArea.y + workArea.height - height - 16,
    )))
    if (bounds.height !== height || bounds.y !== y) {
      win.setBounds({ ...bounds, height, y })
    }
    if (!state.ready) {
      state.ready = true
      if (!appHiddenToTray) win.show()
    }
  })

  ipcMain.handle('profiles:reveal-folder', async () => {
    const folderPath = getProfileLibrary().getProfilesDirectory()
    const openResult = await shell.openPath(folderPath)
    if (openResult) {
      throw new Error(openResult)
    }
  })

  ipcMain.handle('profiles:migrate-legacy', async (_event, payload: LegacyProfileMigrationPayload) => {
    return getProfileLibrary().migrateLegacyProfiles(payload)
  })

  ipcMain.handle('themes:get-snapshot', async () => {
    const snapshot = await getThemeLibrary().getSnapshot()
    applyNativeThemeSnapshot(snapshot)
    return snapshot
  })

  ipcMain.handle('themes:load', async (_event, id: string) => {
    const snapshot = await getThemeLibrary().loadTheme(id)
    applyNativeThemeSnapshot(snapshot)
    return snapshot
  })

  ipcMain.handle('themes:rename', async (_event, id: string, name: string) => {
    const snapshot = await getThemeLibrary().renameTheme(id, name)
    applyNativeThemeSnapshot(snapshot)
    return snapshot
  })

  ipcMain.handle('themes:delete', async (_event, id: string) => {
    const snapshot = await getThemeLibrary().deleteTheme(id)
    applyNativeThemeSnapshot(snapshot)
    return snapshot
  })

  ipcMain.handle('themes:reload', async () => {
    const snapshot = await getThemeLibrary().reloadThemes()
    applyNativeThemeSnapshot(snapshot)
    return snapshot
  })

  ipcMain.handle('themes:import-dialog', async () => {
    const targetWindow = mainWindow ?? BrowserWindow.getFocusedWindow() ?? undefined
    const dialogOptions: OpenDialogOptions = {
      properties: ['openFile'],
      filters: [
        {
          name: 'Prism Themes',
          extensions: ['iro'],
        },
      ],
    }
    const result = targetWindow
      ? await dialog.showOpenDialog(targetWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions)

    if (result.canceled || result.filePaths.length === 0) {
      return null
    }

    const snapshot = await getThemeLibrary().importThemeFromPath(result.filePaths[0])
    applyNativeThemeSnapshot(snapshot)
    return snapshot
  })

  ipcMain.handle('themes:reveal-folder', async () => {
    const folderPath = getThemeLibrary().getThemesDirectory()
    const openResult = await shell.openPath(folderPath)
    if (openResult) {
      throw new Error(openResult)
    }
  })

  ipcMain.handle('themes:migrate-legacy', async (_event, payload: LegacyThemeMigrationPayload) => {
    const migration = await getThemeLibrary().migrateLegacyTheme(payload)
    applyNativeThemeSnapshot(migration.snapshot)
    return migration
  })

  ipcMain.handle('shell:open-external', async (_event, rawUrl: string) => {
    const url = normalizeExternalHttpUrl(rawUrl)
    if (!url) {
      throw new Error('Invalid external URL.')
    }

    await shell.openExternal(url)
  })

  ipcMain.on('profile-menu:open', (event, rawRequest: unknown) => {
    const request = normalizeProfileMenuRequest(rawRequest)
    if (!request) return

    const targetWindow = getWindowFromSender(event.sender)
    const menu = Menu.buildFromTemplate(buildProfileMenuTemplate(request, event.sender))
    menu.popup({
      window: targetWindow ?? undefined,
      x: request.x,
      y: request.y,
      callback: () => sendToRenderer(event.sender, 'profile-menu:closed'),
    })
  })

  ipcMain.on('window:set-bounds', (event, bounds: WindowBounds) => {
    const targetWindow = getWindowFromSender(event.sender)
    if (!targetWindow) return

    applyLogicalBounds(targetWindow, bounds)
  })

  ipcMain.handle('window:get-bounds', (event) => {
    if (!supportsGeometryPersistence()) {
      return null
    }

    const targetWindow = getWindowFromSender(event.sender)
    if (!targetWindow) return null
    if (isMainRendererWindow(targetWindow) && windowDocking?.controller.ownsGeometry) return null

    return toLogicalBounds(targetWindow)
  })

  ipcMain.on('window:reposition', (event, position: 'top' | 'bottom') => {
    const targetWindow = getWindowFromSender(event.sender)
    if (!targetWindow) return
    repositionWindowToEdge(targetWindow, position)
  })

  ipcMain.on('window:expand-settings', (event, panelHeight: number) => {
    const targetWindow = getWindowFromSender(event.sender)
    if (!targetWindow) return

    applySettingsHeight(targetWindow, getSettingsHeight(targetWindow) + panelHeight)
  })

  ipcMain.on('window:collapse-settings', (event, panelHeight: number) => {
    const targetWindow = getWindowFromSender(event.sender)
    if (!targetWindow) return

    applySettingsHeight(targetWindow, getSettingsHeight(targetWindow) - panelHeight)
  })

  ipcMain.on('window:set-settings-height', (event, panelHeight: number) => {
    const targetWindow = getWindowFromSender(event.sender)
    if (!targetWindow) return

    applySettingsHeight(targetWindow, panelHeight)
  })

  ipcMain.on('window:set-main-settings-layout', (event, request: unknown) => {
    const targetWindow = getWindowFromSender(event.sender)
    if (!targetWindow || !isMainRendererWindow(targetWindow) || windowDocking?.controller.ownsGeometry) return
    const wasOpen = mainWindowSettings?.open
    if (mainWindowSettings?.setRequest(request) && !wasOpen && mainWindowSettings.open) {
      raiseMainWindowAboveNormalPopouts()
    }
  })

  ipcMain.handle('desktop-integration:get', async () => {
    return refreshDesktopIntegrationSnapshot()
  })

  ipcMain.handle('desktop-integration:set-close-to-tray', async (_event, enabled: unknown) => {
    return updateDesktopIntegrationPreferences({ closeToTray: enabled === true })
  })

  ipcMain.handle('desktop-integration:set-open-at-login', async (_event, enabled: unknown) => {
    return updateOpenAtLogin(enabled === true)
  })

  ipcMain.handle('desktop-integration:set-login-launch-mode', async (_event, mode: unknown) => {
    const loginLaunchMode: LoginLaunchMode = mode === 'tray' ? 'tray' : 'show'
    return updateDesktopIntegrationPreferences({ loginLaunchMode })
  })

  ipcMain.on('tray-controls:renderer-ready', (event) => {
    const targetWindow = getWindowFromSender(event.sender)
    if (!isMainRendererWindow(targetWindow)) return
    trayRendererReady = true
    flushPendingTrayRendererCommands()
    refreshTrayMenu()
  })

  ipcMain.on('tray-controls:renderer-not-ready', (event) => {
    const targetWindow = getWindowFromSender(event.sender)
    if (!isMainRendererWindow(targetWindow)) return
    trayRendererReady = false
    latestTrayRendererState = { ...DEFAULT_TRAY_RENDERER_STATE }
    refreshTrayMenu()
  })

  ipcMain.on('tray-controls:publish-state', (event, rawState: unknown) => {
    const targetWindow = getWindowFromSender(event.sender)
    if (!isMainRendererWindow(targetWindow)) return
    latestTrayRendererState = normalizeTrayRendererState(rawState)
    refreshTrayMenu()
  })

  ipcMain.on('renderer:ready', (event) => {
    const targetWindow = getWindowFromSender(event.sender)
    if (!isMainRendererWindow(targetWindow)) return

    mainRendererReady = true
    windowDocking?.ready()
    void processPendingProfileOpenPaths()
    void processPendingThemeLink()
  })

  ipcMain.on('scope-popout:sync', (event, state: ScopePopoutSyncStateMap) => {
    const targetWindow = getWindowFromSender(event.sender)
    if (!isMainRendererWindow(targetWindow)) return
    syncScopePopouts(state)
  })

  ipcMain.on('scope-popout:snapshot', (event, snapshot: ScopePopoutSnapshot) => {
    const targetWindow = getWindowFromSender(event.sender)
    if (!isMainRendererWindow(targetWindow) || !isScopeKind(snapshot?.kind)) return

    const popoutWindow = scopePopoutWindows.get(snapshot.kind)
    if (!popoutWindow || popoutWindow.isDestroyed()) return
    popoutWindow.webContents.send('scope-popout:snapshot', snapshot)
  })

  ipcMain.on('scope-popout:audio', (event, kind: ScopeKind, batch: ScopePopoutAudioBatch) => {
    const targetWindow = getWindowFromSender(event.sender)
    if (!isMainRendererWindow(targetWindow) || !isScopeKind(kind)) return

    const popoutWindow = scopePopoutWindows.get(kind)
    if (!popoutWindow || popoutWindow.isDestroyed()) return
    popoutWindow.webContents.send('scope-popout:audio', kind, batch)
  })

  ipcMain.on('scope-popout:session', (event, kind: ScopeKind, sessionState: ScopePopoutSessionState) => {
    const targetWindow = getWindowFromSender(event.sender)
    if (!isMainRendererWindow(targetWindow) || !isScopeKind(kind)) return

    const popoutWindow = scopePopoutWindows.get(kind)
    if (!popoutWindow || popoutWindow.isDestroyed()) return
    popoutWindow.webContents.send('scope-popout:session', kind, sessionState)
  })

  ipcMain.on('scope-popout:ready', (event, kind: ScopeKind) => {
    const targetWindow = getWindowFromSender(event.sender)
    if (!isScopeKind(kind) || !targetWindow || targetWindow !== scopePopoutWindows.get(kind)) return
    mainWindow?.webContents.send('scope-popout:ready', kind)
    if (showReadyScopePopout(targetWindow, appHiddenToTray)) {
      raiseMainWindowAboveNormalPopouts()
    }
  })

  ipcMain.on('scope-popout:request-pop-in', (event, kind: ScopeKind) => {
    const targetWindow = getWindowFromSender(event.sender)
    if (!targetWindow || isMainRendererWindow(targetWindow) || !isScopeKind(kind)) return
    mainWindow?.webContents.send('scope-popout:close-requested', kind)
  })

  ipcMain.on('scope-popout:settings-update', (event, kind: ScopeKind, partial: unknown) => {
    const targetWindow = getWindowFromSender(event.sender)
    if (!targetWindow || isMainRendererWindow(targetWindow) || !isScopeKind(kind)) return
    mainWindow?.webContents.send('scope-popout:settings-update', kind, partial)
  })

  ipcMain.on('linked-analysis:update', (event, rawMessage: unknown) => {
    const targetWindow = getWindowFromSender(event.sender)
    const message = normalizeLinkedAnalysisMessage(rawMessage)
    if (!targetWindow || !message) return

    const popoutKind = getScopeKindForWindow(targetWindow)
    if (!isMainRendererWindow(targetWindow)) {
      if (!popoutKind || !isLinkedAnalysisCompatibleScopeKind(popoutKind) || message.sourceKind !== popoutKind) {
        return
      }
    }

    const senderId = event.sender.id
    registerLinkedAnalysisSourceCleanup(event.sender)
    if (message.active) {
      linkedAnalysisSources.set(senderId, message)
      broadcastLinkedAnalysisMessage(message)
      return
    }

    const activeProbe = linkedAnalysisSources.get(senderId)
    if (!activeProbe || activeProbe.interactionId !== message.interactionId) return
    linkedAnalysisSources.delete(senderId)
    broadcastLinkedAnalysisMessage(message)
  })
}

app.commandLine.appendSwitch('enable-features', 'Metal')

const hasSingleInstanceLock = app.requestSingleInstanceLock()

if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('open-url', (event, uri) => {
    event.preventDefault()
    receiveThemeLink(uri)
  })
  receiveLaunchArguments(process.argv)

  app.whenReady().then(async () => {
    setupPermissions()
    void getNowPlayingManager().initialize()
    setupIPC()
    dawBridgeService = new DawBridgeService({
      onSnapshot: (snapshot: DawBridgeSnapshot) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('daw-bridge:snapshot', snapshot)
        }
      },
      onAudioBatch: (batch: DawBridgeAudioBatch) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('daw-bridge:audio-batch', batch)
        }
      },
    })
    await dawBridgeService.start()
    await getWindowStateStore().initialize()
    windowDocking = new WindowDockingService({
      store: getWindowStateStore(),
      geometryChanging: () => dockingGeometryGuard.systemChange(),
      logicalBounds: toLogicalBounds,
      prepare: window => {
        mainWindowSettings?.reset()
        setSettingsHeightForWindow(window, 0)
        window.setMinimumSize(WINDOW_DEFAULTS.minWidth, WINDOW_DEFAULTS.minHeight)
      },
      restore: (window, bounds) => {
        mainWindowSettings?.reset()
        setSettingsHeightForWindow(window, 0)
        window.setMinimumSize(WINDOW_DEFAULTS.minWidth, WINDOW_DEFAULTS.minHeight)
        applyMainWindowLogicalBounds(window, bounds)
      },
      changed: () => refreshTrayMenu(),
    })
    desktopIntegrationPreferences = await loadDesktopIntegrationPreferences(
      getDesktopIntegrationPreferencesPath(),
    )
    loginItemService = new LoginItemService({
      platform: process.platform,
      isPackaged: app.isPackaged,
      executablePath: process.execPath,
      appImagePath: process.env.APPIMAGE,
      configHome: process.env.XDG_CONFIG_HOME,
      homePath: app.getPath('home'),
      getNativeSettings: (options) => app.getLoginItemSettings(options),
      setNativeSettings: (settings) => app.setLoginItemSettings(settings),
    })
    desktopIntegrationSnapshot = await loginItemService.getSnapshot(desktopIntegrationPreferences)
    await syncNativeThemeAppearance()
    applyStaticDockIcon()
    createAppTray()
    appHiddenToTray = isTrayAvailable() && resolveStartHiddenAtLogin({
      isLoginLaunch: loginItemService.wasOpenedAtLogin(process.argv),
      loginLaunchMode: desktopIntegrationPreferences.loginLaunchMode,
      hasPendingFileOpen: pendingProfileOpenPaths.length > 0 || pendingThemeLink !== null,
    })
    createMainWindow()
    desktopInitialized = true
    void processPendingProfileOpenPaths()
  })

  app.on('open-file', (event, filePath) => {
    event.preventDefault()
    queueProfileOpenPath(filePath)
    if (app.isReady()) {
      void processPendingProfileOpenPaths()
    }
  })

  app.on('second-instance', (_event, argv) => {
    receiveLaunchArguments(argv)
    if (desktopInitialized) {
      focusMainWindow()
      void processPendingProfileOpenPaths()
    }
  })

  app.on('activate', () => {
    if (app.isReady()) showPrismWindows()
  })
}

app.on('window-all-closed', () => {
  if (windowRecreationPending) {
    return
  }

  void nowPlayingManager?.dispose()
  app.quit()
})

app.on('before-quit', (event) => {
  isAppQuitting = true
  if (windowDocking && !dockingQuitFlushed) {
    event.preventDefault()
    void windowDocking.shutdown().finally(() => {
      dockingQuitFlushed = true
      app.quit()
    })
  }
  dawBridgeService?.stop()
  dawBridgeService = null
  destroyAppTray()
  pendingTrayRendererCommands.clear()
})
