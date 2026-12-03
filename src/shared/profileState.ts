import { normalizeSpectrumReference } from '../types/spectrumReference'
import { normalizeWaterfallSettings } from '../types/waterfall'
import type { ScopePopoutStateMap, WindowBounds } from '../types/popout'
import {
  DEFAULT_PROFILE_NAME,
  PROFILE_FILE_FORMAT,
  PROFILE_FILE_VERSION,
  PROFILE_LOCAL_STATE_FORMAT,
  PROFILE_LOCAL_STATE_VERSION,
  type Profile,
  type ProfileLocalMetadata,
  type PrismProfileFile,
  type PrismProfileFileScopePopoutMap,
  type PrismProfileFileV8,
  type PrismProfileLocalStateV1,
} from '../types/profile'
import { AUDIO_SCOPE_KINDS, SCOPE_KINDS, normalizeScopeKind, type ScopeKind } from '../types/scope'
import { DEFAULT_SCOPE_SETTINGS, type ScopeSettings } from '../types/settings'
import { isLUFSMeterReadout } from '../types/lufsmeter'
import { normalizeSpectrumPeakInfoMode } from '../types/spectrum'
import {
  normalizeFrequencyRangeMode,
  normalizeFrequencyScaleMode,
} from '../types/frequencyScale'
import {
  clampSpectrogramScrollSpeed,
  clampSpectrogramTiltDbPerOctave,
  DEFAULT_SPECTROGRAM_CLARITY_MODE,
  isSpectrogramClarityMode,
} from '../types/spectrogram'
import { isVUMeterNeedleChannels, sanitizeVUReferenceDbfs, sanitizeVUMeterGainDb, sanitizeVUNoiseThresholdDb } from '../types/vumeter'
import { clampWaveformScrollSpeed } from '../types/waveform'
import {
  normalizeScopeDisplayRotation,
  normalizeScopeMirrorHorizontal,
  type ScopeDisplayRotation,
} from '../types/scopeTransform'
import { normalizeVectorscopeZoomDb } from '../types/vectorscope'
import {
  DEFAULT_ANALYSIS_SETTINGS,
  normalizeAnalysisSettings,
} from '../types/analysis'
import { DEFAULT_TIMELINE_UNIT, isTimelineUnit } from '../types/dawBridge'
import { DEFAULT_PITCH_SETTINGS, MODULE_INSTANCE_KINDS, type ModuleInstance, type ModuleInstanceKind } from '../types/moduleInstance'

export const DEFAULT_VISIBLE: ScopeKind[] = ['spectrum', 'oscilloscope', 'vectorscope', 'vumeter']
export const DEFAULT_SCOPE_ORDER: ScopeKind[] = [...AUDIO_SCOPE_KINDS]

export const DEFAULT_SCOPE_WIDTH_WEIGHTS: Record<ScopeKind, number> = {
  waterfall: 1,
  spectrum: 1,
  oscilloscope: 1,
  vectorscope: 1,
  spectrogram: 1,
  vumeter: 0.5,
  pitch: 0.75,
  lufsmeter: 0.5,
  waveform: 1,
  nowPlaying: 1,
}

export function isScopeKind(value: unknown): value is ScopeKind {
  return normalizeScopeKind(value) !== null
}

export function cloneScopeSettings(settings: ScopeSettings): ScopeSettings {
  return JSON.parse(JSON.stringify(settings)) as ScopeSettings
}

export function normalizeModuleInstances(raw: unknown): ModuleInstance[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((entry): ModuleInstance[] => {
    if (!entry || typeof entry !== 'object') return []
    const item = entry as Partial<ModuleInstance>
    if (typeof item.id !== 'string' || (item.kind !== 'bassvumeter' && !MODULE_INSTANCE_KINDS.includes(item.kind as ModuleInstanceKind))) return []
    const kind = item.kind === 'bassvumeter' ? 'vumeter' : item.kind as ModuleInstanceKind
    const settings = kind === 'pitch'
      ? { ...DEFAULT_PITCH_SETTINGS, ...(item.settings as object ?? {}) }
      : kind === 'bassvumeter'
        ? { ...DEFAULT_SCOPE_SETTINGS.vumeter, ...(item.settings as object ?? {}), cutoffHz: Math.min(350, Math.max(20, Number((item.settings as { cutoffHz?: unknown } | undefined)?.cutoffHz) || 120)) }
      : { ...DEFAULT_SCOPE_SETTINGS[kind], ...(item.settings as object ?? {}) }
    const left = item.channelPairLeft
    return [{ id: item.id, kind, settings: { ...settings, ...((item.kind === 'bassvumeter' || (item.settings as { bassMode?: boolean } | undefined)?.bassMode) ? { highCutHz: (item.settings as { highCutHz?: number; cutoffHz?: number } | undefined)?.highCutHz ?? (item.settings as { cutoffHz?: number } | undefined)?.cutoffHz ?? 120 } : {}) } as ModuleInstance['settings'], linkSettings: item.linkSettings === true,
      ...(typeof left === 'number' && left >= 0 && left < 8 && left % 2 === 0 ? { channelPairLeft: left } : {}) }]
  })
}

export function normalizeWorkspaceOrder(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return [...new Set(raw.filter((value): value is string => typeof value === 'string' && /^(scope|instance):/.test(value)))]
}

export function normalizeWorkspaceSpans(raw: unknown): Record<string, { columns: number; rows: number }> {
  if (!raw || typeof raw !== 'object') return {}
  return Object.entries(raw).reduce((result, [key, value]) => {
    if (!/^(scope|instance):/.test(key) || !value || typeof value !== 'object') return result
    const span = value as { columns?: unknown; rows?: unknown }
    result[key] = {
      columns: Math.min(3, Math.max(1, Math.round(Number(span.columns) || 1))),
      rows: Math.min(3, Math.max(1, Math.round(Number(span.rows) || 1))),
    }
    return result
  }, {} as Record<string, { columns: number; rows: number }>)
}

function isLegacyProfileFileVersion(version: unknown): boolean {
  return version === 1 || version === 2
}

function normalizeWaveformScrollSpeed(value: unknown, legacyProfileFileScale: boolean): number {
  if (legacyProfileFileScale && value !== undefined && value !== null) {
    const numeric = Number(value)
    return clampWaveformScrollSpeed(Number.isFinite(numeric) ? numeric / 2 : value)
  }

  return clampWaveformScrollSpeed(value ?? DEFAULT_SCOPE_SETTINGS.waveform.scrollSpeed)
}

function normalizeDisplayTransform(
  raw: { rotation?: unknown; mirrorHorizontal?: unknown },
  legacyRotation?: ScopeDisplayRotation,
): { rotation: ScopeDisplayRotation; mirrorHorizontal: boolean } {
  return {
    rotation: raw.rotation === undefined
      ? (legacyRotation ?? 0)
      : normalizeScopeDisplayRotation(raw.rotation),
    mirrorHorizontal: normalizeScopeMirrorHorizontal(raw.mirrorHorizontal),
  }
}

export function createDefaultScopePopouts(): ScopePopoutStateMap {
  return SCOPE_KINDS.reduce((acc, kind) => {
    acc[kind] = { poppedOut: false }
    return acc
  }, {} as ScopePopoutStateMap)
}

export function normalizeWindowBounds(
  raw: unknown,
  minWidth = 120,
  minHeight = 80,
): WindowBounds | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined

  const candidate = raw as Partial<WindowBounds>
  if (
    typeof candidate.x !== 'number'
    || typeof candidate.y !== 'number'
    || typeof candidate.width !== 'number'
    || typeof candidate.height !== 'number'
  ) {
    return undefined
  }

  return {
    x: Math.round(candidate.x),
    y: Math.round(candidate.y),
    width: Math.max(minWidth, Math.round(candidate.width)),
    height: Math.max(minHeight, Math.round(candidate.height)),
  }
}

export function normalizeScopeOrder(raw: unknown): ScopeKind[] {
  if (!Array.isArray(raw)) return [...DEFAULT_SCOPE_ORDER]

  const seen = new Set<ScopeKind>()
  const normalized: ScopeKind[] = []

  for (const rawKind of raw) {
    const kind = normalizeScopeKind(rawKind)
    if (!kind) continue
    if (seen.has(kind)) continue
    seen.add(kind)
    normalized.push(kind)
  }

  for (const kind of DEFAULT_SCOPE_ORDER) {
    if (!seen.has(kind)) {
      normalized.push(kind)
    }
  }

  return normalized
}

export function normalizeHiddenScopes(raw: unknown, originalOrder?: unknown): ScopeKind[] {
  if (!Array.isArray(raw)) {
    return SCOPE_KINDS.filter((kind) => !DEFAULT_VISIBLE.includes(kind))
  }

  const seen = new Set<ScopeKind>()
  const normalized: ScopeKind[] = []
  for (const rawKind of raw) {
    const kind = normalizeScopeKind(rawKind)
    if (!kind || seen.has(kind)) continue
    seen.add(kind)
    normalized.push(kind)
  }
  if (Array.isArray(originalOrder) && !originalOrder.includes('waterfall') && !seen.has('waterfall')) normalized.push('waterfall')
  return normalized
}

export function normalizeWidthWeights(raw: unknown): Record<ScopeKind, number> {
  const parsed = typeof raw === 'object' && raw !== null
    ? raw as Partial<Record<ScopeKind, unknown>>
    : {}
  const legacyParsed = parsed as Partial<Record<ScopeKind | 'astra', unknown>>

  return SCOPE_KINDS.reduce((acc, kind) => {
    const value = legacyParsed[kind] ?? (kind === 'nowPlaying' ? legacyParsed.astra : undefined)
    acc[kind] = typeof value === 'number' && Number.isFinite(value)
      ? Math.max(0.1, value)
      : DEFAULT_SCOPE_WIDTH_WEIGHTS[kind]
    return acc
  }, {} as Record<ScopeKind, number>)
}

export function mergeScopeSettings(
  raw: unknown,
  options: { legacyProfileFileScale?: boolean } = {},
): ScopeSettings {
  const parsed = typeof raw === 'object' && raw !== null
    ? raw as Partial<ScopeSettings>
    : {}
  const legacyParsed = parsed as Partial<ScopeSettings> & {
    astra?: Partial<ScopeSettings['nowPlaying']>
  }
  const rawSpectrum: Partial<ScopeSettings['spectrum']> = typeof parsed.spectrum === 'object' && parsed.spectrum !== null
    ? parsed.spectrum
    : {}
  const rawSpectrogram: Partial<ScopeSettings['spectrogram']> = typeof parsed.spectrogram === 'object' && parsed.spectrogram !== null
    ? parsed.spectrogram
    : {}
  const rawSpectrogramWithLegacy = rawSpectrogram as Partial<ScopeSettings['spectrogram']> & { orientation?: unknown }
  const { orientation: legacySpectrogramOrientation, ...rawSpectrogramSettings } = rawSpectrogramWithLegacy
  const legacySpectrogramRotation: ScopeDisplayRotation = legacySpectrogramOrientation === 'vertical' ? 90 : 0
  const rawOscilloscope: Partial<ScopeSettings['oscilloscope']> = typeof parsed.oscilloscope === 'object' && parsed.oscilloscope !== null
    ? parsed.oscilloscope
    : {}
  const rawVectorscope: Partial<ScopeSettings['vectorscope']> = typeof parsed.vectorscope === 'object' && parsed.vectorscope !== null
    ? parsed.vectorscope
    : {}
  const rawWaveform: Partial<ScopeSettings['waveform']> = typeof parsed.waveform === 'object' && parsed.waveform !== null
    ? parsed.waveform
    : {}
  const rawLUFSMeter: Partial<ScopeSettings['lufsmeter']> = typeof parsed.lufsmeter === 'object' && parsed.lufsmeter !== null
    ? parsed.lufsmeter
    : {}
  const rawVUMeter: Partial<ScopeSettings['vumeter']> = typeof parsed.vumeter === 'object' && parsed.vumeter !== null
    ? parsed.vumeter
    : {}
  const rawPitch: Partial<ScopeSettings['pitch']> = typeof parsed.pitch === 'object' && parsed.pitch !== null ? parsed.pitch : {}
  const rawNowPlaying: Partial<ScopeSettings['nowPlaying']> = typeof legacyParsed.nowPlaying === 'object' && legacyParsed.nowPlaying !== null
    ? legacyParsed.nowPlaying
    : (typeof legacyParsed.astra === 'object' && legacyParsed.astra !== null ? legacyParsed.astra : {})

  return {
    waterfall: normalizeWaterfallSettings(parsed.waterfall),
    spectrum: {
      ...DEFAULT_SCOPE_SETTINGS.spectrum,
      ...rawSpectrum,
      ...normalizeDisplayTransform(rawSpectrum),
      scaleMode: normalizeFrequencyScaleMode(rawSpectrum.scaleMode),
      frequencyRangeMode: normalizeFrequencyRangeMode(rawSpectrum.frequencyRangeMode),
      peakInfoMode: normalizeSpectrumPeakInfoMode(rawSpectrum.peakInfoMode),
      reference: normalizeSpectrumReference(rawSpectrum.reference),
    },
    oscilloscope: {
      ...DEFAULT_SCOPE_SETTINGS.oscilloscope,
      ...rawOscilloscope,
      ...normalizeDisplayTransform(rawOscilloscope),
    },
    vectorscope: {
      ...DEFAULT_SCOPE_SETTINGS.vectorscope,
      ...rawVectorscope,
      zoomDb: normalizeVectorscopeZoomDb(rawVectorscope.zoomDb),
    },
    spectrogram: {
      ...DEFAULT_SCOPE_SETTINGS.spectrogram,
      ...rawSpectrogramSettings,
      ...normalizeDisplayTransform(rawSpectrogram, legacySpectrogramRotation),
      clarityMode: isSpectrogramClarityMode(rawSpectrogram.clarityMode)
        ? rawSpectrogram.clarityMode
        : DEFAULT_SPECTROGRAM_CLARITY_MODE,
      scaleMode: normalizeFrequencyScaleMode(rawSpectrogram.scaleMode),
      frequencyRangeMode: normalizeFrequencyRangeMode(rawSpectrogram.frequencyRangeMode),
      showGrid: typeof rawSpectrogram.showGrid === 'boolean' ? rawSpectrogram.showGrid : false,
      scrollSpeed: clampSpectrogramScrollSpeed(
        rawSpectrogram.scrollSpeed ?? DEFAULT_SCOPE_SETTINGS.spectrogram.scrollSpeed
      ),
      tiltDbPerOctave: clampSpectrogramTiltDbPerOctave(
        rawSpectrogram.tiltDbPerOctave ?? DEFAULT_SCOPE_SETTINGS.spectrogram.tiltDbPerOctave
      ),
      timelineUnit: isTimelineUnit(rawSpectrogram.timelineUnit)
        ? rawSpectrogram.timelineUnit
        : DEFAULT_TIMELINE_UNIT,
    },
    vumeter: {
      ...DEFAULT_SCOPE_SETTINGS.vumeter,
      ...rawVUMeter,
      needleChannels: isVUMeterNeedleChannels(rawVUMeter.needleChannels)
        ? rawVUMeter.needleChannels
        : DEFAULT_SCOPE_SETTINGS.vumeter.needleChannels,
      referenceDb: sanitizeVUReferenceDbfs(rawVUMeter.referenceDb),
      gainDb: sanitizeVUMeterGainDb(rawVUMeter.gainDb),
      noiseThresholdDb: sanitizeVUNoiseThresholdDb(rawVUMeter.noiseThresholdDb),
      lowCutHz: Math.min(19900, Math.max(20, Number(rawVUMeter.lowCutHz) || 20)),
      highCutHz: Math.min(20000, Math.max(20, Number(rawVUMeter.highCutHz) || ((rawVUMeter as { bassMode?: boolean; cutoffHz?: number }).bassMode ? Number((rawVUMeter as { cutoffHz?: number }).cutoffHz) || 120 : 20000))),
      attackMs: Math.min(200, Math.max(1, Number(rawVUMeter.attackMs) || 5)),
      releaseMs: Math.min(2000, Math.max(1, Number(rawVUMeter.releaseMs) || 180)),
      showCorrelation: rawVUMeter.showCorrelation !== false,
    },
    pitch: {
      ...DEFAULT_SCOPE_SETTINGS.pitch,
      ...rawPitch,
      mode: rawPitch.mode === 'semi-auto' ? 'semi-auto' : 'auto',
      primaryTargetHz: Math.min(3000, Math.max(750, Number(rawPitch.primaryTargetHz) || 1000)),
      secondaryTargetHz: Math.min(500, Math.max(20, Number(rawPitch.secondaryTargetHz) || DEFAULT_SCOPE_SETTINGS.pitch.secondaryTargetHz)),
      smoothing: Math.min(100, Math.max(0, Number.isFinite(Number(rawPitch.smoothing)) ? Number(rawPitch.smoothing) : DEFAULT_SCOPE_SETTINGS.pitch.smoothing)),
      fullMode: rawPitch.fullMode === true,
    },
    lufsmeter: {
      ...DEFAULT_SCOPE_SETTINGS.lufsmeter,
      ...rawLUFSMeter,
      readout: isLUFSMeterReadout(rawLUFSMeter.readout)
        ? rawLUFSMeter.readout
        : DEFAULT_SCOPE_SETTINGS.lufsmeter.readout,
    },
    waveform: {
      ...DEFAULT_SCOPE_SETTINGS.waveform,
      ...normalizeDisplayTransform(rawWaveform),
      mode: rawWaveform.mode === 'stereo' || rawWaveform.mode === 'mono'
        ? rawWaveform.mode
        : DEFAULT_SCOPE_SETTINGS.waveform.mode,
      scrollSpeed: normalizeWaveformScrollSpeed(rawWaveform.scrollSpeed, Boolean(options.legacyProfileFileScale)),
      multiband: typeof rawWaveform.multiband === 'boolean'
        ? rawWaveform.multiband
        : DEFAULT_SCOPE_SETTINGS.waveform.multiband,
      timelineUnit: isTimelineUnit(rawWaveform.timelineUnit)
        ? rawWaveform.timelineUnit
        : DEFAULT_TIMELINE_UNIT,
    },
    nowPlaying: { ...DEFAULT_SCOPE_SETTINGS.nowPlaying, ...rawNowPlaying },
  }
}

export function normalizeScopePopouts(raw: unknown): ScopePopoutStateMap {
  const defaults = createDefaultScopePopouts()
  const parsed = typeof raw === 'object' && raw !== null
    ? raw as Partial<Record<ScopeKind, Partial<ScopePopoutStateMap[ScopeKind]>>>
    : {}
  const legacyParsed = parsed as Partial<Record<ScopeKind | 'astra', Partial<ScopePopoutStateMap[ScopeKind]>>>

  for (const kind of SCOPE_KINDS) {
    const value = legacyParsed[kind] ?? (kind === 'nowPlaying' ? legacyParsed.astra : undefined)
    defaults[kind] = {
      poppedOut: Boolean(value?.poppedOut),
      windowBounds: normalizeWindowBounds(value?.windowBounds),
    }
  }

  return defaults
}

export function normalizeProfileName(value: unknown, fallback = DEFAULT_PROFILE_NAME): string {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  return trimmed || fallback
}

export function createDefaultProfile(name = DEFAULT_PROFILE_NAME): Profile {
  return {
    name,
    scopeOrder: [...DEFAULT_SCOPE_ORDER],
    hiddenScopes: SCOPE_KINDS.filter((kind) => !DEFAULT_VISIBLE.includes(kind)),
    widthWeights: { ...DEFAULT_SCOPE_WIDTH_WEIGHTS },
    scopeSettings: cloneScopeSettings(DEFAULT_SCOPE_SETTINGS),
    analysisSettings: { ...DEFAULT_ANALYSIS_SETTINGS },
    scopePopouts: createDefaultScopePopouts(),
    moduleInstances: [],
    workspaceOrder: [],
    workspaceSpans: {},
  }
}

export function normalizeProfile(raw: unknown, fallbackName = DEFAULT_PROFILE_NAME): Profile {
  const parsed = typeof raw === 'object' && raw !== null
    ? raw as Partial<Profile>
    : {}

  return {
    name: normalizeProfileName(parsed.name, fallbackName),
    scopeOrder: normalizeScopeOrder(parsed.scopeOrder),
    hiddenScopes: normalizeHiddenScopes(parsed.hiddenScopes, parsed.scopeOrder ?? []),
    widthWeights: normalizeWidthWeights(parsed.widthWeights),
    scopeSettings: mergeScopeSettings(parsed.scopeSettings),
    analysisSettings: normalizeAnalysisSettings(parsed.analysisSettings),
    scopePopouts: normalizeScopePopouts(parsed.scopePopouts),
    moduleInstances: normalizeModuleInstances(parsed.moduleInstances),
    workspaceOrder: normalizeWorkspaceOrder(parsed.workspaceOrder),
    workspaceSpans: normalizeWorkspaceSpans(parsed.workspaceSpans),
    windowBounds: normalizeWindowBounds(parsed.windowBounds),
  }
}

export function normalizeProfileFileScopePopouts(raw: unknown): PrismProfileFileScopePopoutMap {
  const parsed = typeof raw === 'object' && raw !== null
    ? raw as Partial<Record<ScopeKind, { poppedOut?: unknown }>>
    : {}
  const legacyParsed = parsed as Partial<Record<ScopeKind | 'astra', { poppedOut?: unknown }>>

  return SCOPE_KINDS.reduce((acc, kind) => {
    const value = legacyParsed[kind] ?? (kind === 'nowPlaying' ? legacyParsed.astra : undefined)
    acc[kind] = { poppedOut: Boolean(value?.poppedOut) }
    return acc
  }, {} as PrismProfileFileScopePopoutMap)
}

export function normalizeProfileFile(
  raw: unknown,
  fallbackId: string,
  fallbackName = DEFAULT_PROFILE_NAME,
) : PrismProfileFileV8 {
  const parsed = typeof raw === 'object' && raw !== null
    ? raw as Omit<Partial<PrismProfileFileV8>, 'version'> & { version?: unknown }
    : {}

  const id = typeof parsed.id === 'string' && parsed.id.trim()
    ? parsed.id.trim()
    : fallbackId

  const name = normalizeProfileName(parsed.name, fallbackName)

  return {
    format: PROFILE_FILE_FORMAT,
    version: PROFILE_FILE_VERSION,
    id,
    name,
    scopeOrder: normalizeScopeOrder(parsed.scopeOrder),
    hiddenScopes: normalizeHiddenScopes(parsed.hiddenScopes, parsed.scopeOrder ?? []),
    widthWeights: normalizeWidthWeights(parsed.widthWeights),
    scopeSettings: mergeScopeSettings(parsed.scopeSettings, {
      legacyProfileFileScale: isLegacyProfileFileVersion(parsed.version),
    }),
    analysisSettings: normalizeAnalysisSettings(parsed.analysisSettings),
    scopePopouts: normalizeProfileFileScopePopouts(parsed.scopePopouts),
    moduleInstances: normalizeModuleInstances(parsed.moduleInstances),
    workspaceOrder: normalizeWorkspaceOrder(parsed.workspaceOrder),
    workspaceSpans: normalizeWorkspaceSpans(parsed.workspaceSpans),
  }
}

export function profileToFileData(id: string, profile: Profile): PrismProfileFileV8 {
  const normalized = normalizeProfile(profile, profile.name)

  return {
    format: PROFILE_FILE_FORMAT,
    version: PROFILE_FILE_VERSION,
    id,
    name: normalized.name,
    scopeOrder: [...normalized.scopeOrder],
    hiddenScopes: [...normalized.hiddenScopes],
    widthWeights: { ...normalized.widthWeights },
    scopeSettings: cloneScopeSettings(normalized.scopeSettings),
    analysisSettings: { ...normalized.analysisSettings },
    scopePopouts: SCOPE_KINDS.reduce((acc, kind) => {
      acc[kind] = { poppedOut: normalized.scopePopouts[kind]?.poppedOut === true }
      return acc
    }, {} as PrismProfileFileScopePopoutMap),
    moduleInstances: structuredClone(normalized.moduleInstances),
    workspaceOrder: [...normalized.workspaceOrder],
    workspaceSpans: structuredClone(normalized.workspaceSpans),
  }
}

export function normalizeProfileLocalMetadata(raw: unknown): ProfileLocalMetadata {
  const parsed = typeof raw === 'object' && raw !== null
    ? raw as Partial<ProfileLocalMetadata>
    : {}

  const scopePopoutBounds = typeof parsed.scopePopoutBounds === 'object' && parsed.scopePopoutBounds !== null
    ? SCOPE_KINDS.reduce((acc, kind) => {
        const legacyBounds = parsed.scopePopoutBounds as Partial<Record<ScopeKind | 'astra', unknown>> | undefined
        const bounds = normalizeWindowBounds(
          legacyBounds?.[kind] ?? (kind === 'nowPlaying' ? legacyBounds?.astra : undefined),
        )
        if (bounds) {
          acc[kind] = bounds
        }
        return acc
      }, {} as Partial<Record<ScopeKind, WindowBounds>>)
    : undefined

  return {
    windowBounds: normalizeWindowBounds(parsed.windowBounds),
    scopePopoutBounds: scopePopoutBounds && Object.keys(scopePopoutBounds).length > 0
      ? scopePopoutBounds
      : undefined,
  }
}

export function createEmptyProfileLocalState(): PrismProfileLocalStateV1 {
  return {
    format: PROFILE_LOCAL_STATE_FORMAT,
    version: PROFILE_LOCAL_STATE_VERSION,
    migrationVersion: 0,
    activeProfileId: null,
    profiles: {},
  }
}

export function normalizeProfileLocalState(raw: unknown): PrismProfileLocalStateV1 {
  const parsed = typeof raw === 'object' && raw !== null
    ? raw as Partial<PrismProfileLocalStateV1>
    : {}

  const profiles = typeof parsed.profiles === 'object' && parsed.profiles !== null
    ? Object.entries(parsed.profiles).reduce((acc, [id, metadata]) => {
        if (!id.trim()) return acc
        acc[id] = normalizeProfileLocalMetadata(metadata)
        return acc
      }, {} as Record<string, ProfileLocalMetadata>)
    : {}

  return {
    format: PROFILE_LOCAL_STATE_FORMAT,
    version: PROFILE_LOCAL_STATE_VERSION,
    migrationVersion: typeof parsed.migrationVersion === 'number' && Number.isFinite(parsed.migrationVersion)
      ? Math.max(0, Math.trunc(parsed.migrationVersion))
      : 0,
    activeProfileId: typeof parsed.activeProfileId === 'string' ? parsed.activeProfileId : null,
    profiles,
  }
}

export function extractLocalProfileMetadata(profile: Profile): ProfileLocalMetadata {
  const normalized = normalizeProfile(profile, profile.name)
  const scopePopoutBounds = SCOPE_KINDS.reduce((acc, kind) => {
    const bounds = normalized.scopePopouts[kind]?.windowBounds
    if (bounds) {
      acc[kind] = bounds
    }
    return acc
  }, {} as Partial<Record<ScopeKind, WindowBounds>>)

  return {
    windowBounds: normalized.windowBounds,
    scopePopoutBounds: Object.keys(scopePopoutBounds).length > 0 ? scopePopoutBounds : undefined,
  }
}

export function profileFileToProfile(
  file: PrismProfileFile,
  localMetadata?: ProfileLocalMetadata,
): Profile {
  const metadata = normalizeProfileLocalMetadata(localMetadata)

  return {
    name: normalizeProfileName(file.name, DEFAULT_PROFILE_NAME),
    scopeOrder: normalizeScopeOrder(file.scopeOrder),
    hiddenScopes: normalizeHiddenScopes(file.hiddenScopes, file.scopeOrder ?? []),
    widthWeights: normalizeWidthWeights(file.widthWeights),
    scopeSettings: mergeScopeSettings(file.scopeSettings, {
      legacyProfileFileScale: isLegacyProfileFileVersion(file.version),
    }),
    analysisSettings: normalizeAnalysisSettings(
      'analysisSettings' in file ? file.analysisSettings : undefined,
    ),
    scopePopouts: SCOPE_KINDS.reduce((acc, kind) => {
      acc[kind] = {
        poppedOut: Boolean(file.scopePopouts[kind]?.poppedOut),
        windowBounds: metadata.scopePopoutBounds?.[kind],
      }
      return acc
    }, {} as ScopePopoutStateMap),
    windowBounds: metadata.windowBounds,
    moduleInstances: normalizeModuleInstances('moduleInstances' in file ? file.moduleInstances : undefined),
    workspaceOrder: normalizeWorkspaceOrder('workspaceOrder' in file ? file.workspaceOrder : undefined),
    workspaceSpans: normalizeWorkspaceSpans('workspaceSpans' in file ? file.workspaceSpans : undefined),
  }
}
