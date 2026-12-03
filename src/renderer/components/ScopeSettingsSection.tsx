import { SpectrumReferenceControls } from './SpectrumReference'
import { useState, type CSSProperties, type JSX, type ReactNode } from 'react'
import type { ScopeKind } from '../../types/scope'
import { SCOPE_LABELS, isAudioScopeKind, isTransformableScopeKind } from '../../types/scope'
import { useAudioStore } from '../stores/audioStore'
import { useScopeChannelStore } from '../stores/scopeChannelStore'
import type { ScopeSettings } from '../../types/settings'
import { frequencyRangeLabel } from '../../types/frequencyScale'
import { SCOPE_DISPLAY_ROTATIONS, type ScopeDisplayRotation } from '../../types/scopeTransform'
import {
  MAX_SPECTROGRAM_CONTRAST,
  MAX_SPECTROGRAM_SCROLL_SPEED,
  MAX_SPECTROGRAM_TILT_DB_PER_OCTAVE,
  MIN_SPECTROGRAM_CONTRAST,
  MIN_SPECTROGRAM_TILT_DB_PER_OCTAVE,
  SPECTROGRAM_CONTRAST_STEP,
  SPECTROGRAM_TILT_STEP,
} from '../../types/spectrogram'
import {
  DEFAULT_VU_REFERENCE_DBFS,
  VU_METER_GAIN_MAX_DB,
  VU_METER_GAIN_MIN_DB,
  VU_NOISE_THRESHOLD_MAX_DB,
  VU_NOISE_THRESHOLD_MIN_DB,
  VU_REFERENCE_MAX_DBFS,
  VU_REFERENCE_MIN_DBFS,
  VU_REFERENCE_PRESETS,
  findVUReferencePreset,
  sanitizeVUReferenceDbfs,
} from '../../types/vumeter'
import {
  MAX_WAVEFORM_SCROLL_SPEED,
  MIN_WAVEFORM_SCROLL_SPEED,
  WAVEFORM_SCROLL_SPEED_STEP,
} from '../../types/waveform'
import {
  formatVectorscopeZoomDb,
  MAX_VECTORSCOPE_ZOOM_DB,
  MIN_VECTORSCOPE_ZOOM_DB,
  VECTORSCOPE_ZOOM_STEP_DB,
} from '../../types/vectorscope'
import ThemedSelect from './ThemedSelect'

function vectorscopeModeLabel(mode: ScopeSettings['vectorscope']['mode']): string {
  switch (mode) {
    case 'lissajous':
      return 'XY (L/R)'
    case 'polar-unipolar':
      return 'Polar (Folded)'
    case 'polar-bipolar':
      return 'Polar (Bipolar)'
    case 'linear-unipolar':
      return 'M/S Linear (Folded)'
    case 'linear-bipolar':
      return 'M/S Linear (Bipolar)'
  }
}

function lufsReadoutLabel(readout: ScopeSettings['lufsmeter']['readout']): string {
  switch (readout) {
    case 'integrated':
      return 'Integrated'
    case 'shortTerm':
      return 'Short-term'
    case 'momentary':
      return 'Momentary'
  }
}

function nowPlayingVisibleLabels(settings: ScopeSettings['nowPlaying']): string[] {
  const labels: string[] = []
  if (settings.showCoverArt) labels.push('Cover')
  if (settings.showTitle) labels.push('Title')
  if (settings.showArtist) labels.push('Artist')
  if (settings.showProgress) labels.push('Bar')
  if (settings.showTime) labels.push('Time')
  if (settings.showControls) labels.push('Controls')
  return labels
}

function appendTransformSummary(
  parts: string[],
  settings: { rotation: ScopeDisplayRotation; mirrorHorizontal: boolean },
): string {
  if (settings.rotation !== 0) parts.push(`R${settings.rotation}°`)
  if (settings.mirrorHorizontal) parts.push('Mirror')
  return parts.join(' · ')
}

export function scopeSummary(kind: ScopeKind, settings: ScopeSettings[ScopeKind]): string {
  switch (kind) {
    case 'waterfall': {
      const s = settings as ScopeSettings['waterfall']
      return `Spectrum history · ${s.historySeconds}s · ${s.density} · ${s.colorMode === 'heat' ? 'Heat' : 'Theme'}`
    }
    case 'spectrum': {
      const scopeSettings = settings as ScopeSettings['spectrum']
      const summary = `${scopeSettings.scaleMode.toUpperCase()} · ${frequencyRangeLabel(scopeSettings.frequencyRangeMode)} · ${scopeSettings.heatmap ? 'Heat' : 'Fill'} · FFT ${scopeSettings.fftSize}`
      const parts = [summary]
      if (scopeSettings.showSideLine) {
        parts.push('Side')
      }
      if (scopeSettings.peakInfoMode === 'on') {
        parts.push('Peak')
      } else if (scopeSettings.peakInfoMode === 'following') {
        parts.push('Peak Follow')
      }
      return appendTransformSummary(parts, scopeSettings)
    }
    case 'oscilloscope': {
      const scopeSettings = settings as ScopeSettings['oscilloscope']
      const mode = scopeSettings.pitchLock ? 'Pitch Lock' : 'Free Run'
      return appendTransformSummary(
        scopeSettings.underfillEnabled ? [mode, 'Fill'] : [mode],
        scopeSettings,
      )
    }
    case 'vectorscope': {
      const scopeSettings = settings as ScopeSettings['vectorscope']
      const parts = [vectorscopeModeLabel(scopeSettings.mode)]
      if (scopeSettings.zoomDb !== 0) parts.push(`Zoom ${formatVectorscopeZoomDb(scopeSettings.zoomDb)}`)
      if (scopeSettings.multiband) parts.push('RGB')
      return parts.join(' · ')
    }
    case 'spectrogram': {
      const scopeSettings = settings as ScopeSettings['spectrogram']
      return [
        `${scopeSettings.rotation}°`,
        scopeSettings.scaleMode.toUpperCase(),
        frequencyRangeLabel(scopeSettings.frequencyRangeMode),
        scopeSettings.clarityMode,
        ...(scopeSettings.mirrorHorizontal ? ['Mirror'] : []),
      ].join(' · ')
    }
    case 'vumeter': {
      const scopeSettings = settings as ScopeSettings['vumeter']
      const matchedPreset = findVUReferencePreset(scopeSettings.referenceDb)
      const refLabel = matchedPreset
        ? matchedPreset.label
        : `${scopeSettings.referenceDb.toFixed(1)} dBFS`
      const base = scopeSettings.mode === 'needle'
        ? `${scopeSettings.mode.toUpperCase()} · ${scopeSettings.needleChannels.toUpperCase()}`
        : `${scopeSettings.mode.toUpperCase()} · ${scopeSettings.orientation.toUpperCase()}`
      const gainLabel = scopeSettings.gainDb ? ` · ${scopeSettings.gainDb > 0 ? '+' : ''}${scopeSettings.gainDb.toFixed(1)} dB gain` : ''
      return `${base} · ${refLabel}${gainLabel}`
    }
    case 'pitch': {
      const current = settings as ScopeSettings['pitch']
      return `${current.fullMode ? 'Full · three needles' : 'Single needle'} · ${current.mode === 'auto' ? 'Auto' : `Target ${current.secondaryTargetHz} Hz`}`
    }
    case 'lufsmeter':
      return `${lufsReadoutLabel((settings as ScopeSettings['lufsmeter']).readout)} LUFS`
    case 'waveform': {
      const scopeSettings = settings as ScopeSettings['waveform']
      const summary = [scopeSettings.mode === 'stereo' ? 'Stereo' : 'Mono']
      if (scopeSettings.multiband) {
        summary.push('RGB')
      }
      return appendTransformSummary(summary, scopeSettings)
    }
    case 'nowPlaying': {
      const visible = nowPlayingVisibleLabels(settings as ScopeSettings['nowPlaying'])
      return visible.length > 0 ? visible.join(' · ') : 'Hidden'
    }
  }
}

function ToggleChip({
  label,
  active,
  onClick,
}: {
  label: string
  active: boolean
  onClick: () => void
}): JSX.Element {
  return (
    <button
      type="button"
      className={`settings-chip ${active ? 'is-active' : ''}`.trim()}
      onClick={onClick}
    >
      {label}
    </button>
  )
}

function ToggleGroup({
  label,
  children,
}: {
  label: string
  children: ReactNode
}): JSX.Element {
  return (
    <div className="settings-control settings-control--full settings-control--stack">
      <span className="settings-control__label">{label}</span>
      <div className="settings-chip-row">
        {children}
      </div>
    </div>
  )
}

function SelectControl({
  label,
  value,
  children,
  onChange,
}: {
  label: string
  value: string | number
  children: ReactNode
  onChange: (value: string) => void
}): JSX.Element {
  return (
    <label className="settings-control">
      <span className="settings-control__label">{label}</span>
      <ThemedSelect
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        {children}
      </ThemedSelect>
    </label>
  )
}

function RangeControl({
  label,
  value,
  valueLabel,
  min,
  max,
  step,
  fullWidth = true,
  disabled = false,
  onChange,
}: {
  label: string
  value: number
  valueLabel: string
  min: number
  max: number
  step: number
  fullWidth?: boolean
  disabled?: boolean
  onChange: (value: number) => void
}): JSX.Element {
  const percent = max > min
    ? Math.min(100, Math.max(0, ((value - min) / (max - min)) * 100))
    : 0

  return (
    <label className={`settings-control ${fullWidth ? 'settings-control--full' : ''} ${disabled ? 'is-disabled' : ''}`.trim()}>
      <span className="settings-control__label">
        {label}
        <span className="settings-control__value">{valueLabel}</span>
      </span>
      <input
        className="settings-control__range"
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        style={{ '--range-percent': `${percent}%` } as CSSProperties}
        disabled={disabled}
        onChange={(event) => onChange(Number(event.target.value))}
      />
    </label>
  )
}

function VUReferenceControl({
  value,
  onChange,
}: {
  value: number
  onChange: (value: number) => void
}): JSX.Element {
  const matchedPreset = findVUReferencePreset(value)
  const [customExpanded, setCustomExpanded] = useState(matchedPreset === null)
  const showCustom = customExpanded || matchedPreset === null
  const selectValue = showCustom ? 'custom' : matchedPreset!.id

  return (
    <>
      <SelectControl
        label="Reference"
        value={selectValue}
        onChange={(next) => {
          if (next === 'custom') {
            setCustomExpanded(true)
            return
          }
          const preset = VU_REFERENCE_PRESETS.find((entry) => entry.id === next)
          if (preset) {
            setCustomExpanded(false)
            onChange(preset.dbfs)
          }
        }}
      >
        {VU_REFERENCE_PRESETS.map((preset) => (
          <option key={preset.id} value={preset.id}>
            {`${preset.label} (${preset.dbfs} dBFS) — ${preset.description}`}
          </option>
        ))}
        <option value="custom">Custom…</option>
      </SelectControl>

      {showCustom && (
        <RangeControl
          label="Custom reference"
          value={value}
          valueLabel={`${value.toFixed(1)} dBFS`}
          min={VU_REFERENCE_MIN_DBFS}
          max={VU_REFERENCE_MAX_DBFS}
          step={0.5}
          onChange={(next) => onChange(sanitizeVUReferenceDbfs(next))}
        />
      )}
    </>
  )
}

interface ScopeSettingsSectionProps {
  kind: ScopeKind
  settings: ScopeSettings[ScopeKind]
  onUpdate: <K extends ScopeKind>(kind: K, partial: Partial<ScopeSettings[K]>) => void
  instanceLabel?: string
  channelPairLeft?: number
  onChannelPairChange?: (left: number | null) => void
  onRemove?: () => void
  settingsLinked?: boolean
  onSettingsLinkedChange?: (linked: boolean) => void
  extraControls?: ReactNode
}

let spectrumSettingsTab: 'general' | 'reference' = 'general'

export default function ScopeSettingsSection({
  kind,
  settings,
  onUpdate,
  instanceLabel,
  channelPairLeft,
  onChannelPairChange,
  onRemove,
  settingsLinked = false,
  onSettingsLinkedChange,
  extraControls,
}: ScopeSettingsSectionProps): JSX.Element {
  const [tab, setTab] = useState(spectrumSettingsTab)
  const sourceChannelCount = useAudioStore((s) => s.sourceChannelCount)
  const storedPair = useScopeChannelStore((s) => isAudioScopeKind(kind) ? s.pairs[kind] : undefined)
  const setPair = useScopeChannelStore((s) => s.setPair)
  const selectedPair = onChannelPairChange ? channelPairLeft : storedPair
  return (
    <section className="settings-scope-section">
      <div className="settings-scope-section__header">
        <div className="settings-scope-section__title">{instanceLabel ?? SCOPE_LABELS[kind]}</div>
        <div className="settings-scope-section__summary">{scopeSummary(kind, settings)}</div>
        {onSettingsLinkedChange && <button type="button" className={`settings-chip ${settingsLinked ? 'is-active' : ''}`} onClick={() => onSettingsLinkedChange(!settingsLinked)}>Link settings</button>}
        {onRemove && <button type="button" className="settings-chip" onClick={onRemove}>Remove</button>}
      </div>

      {kind === 'spectrum' && <div className="settings-scope-tabs" role="tablist" aria-label="Spectrum settings">
        {(['general', 'reference'] as const).map(value => <button type="button" role="tab" key={value}
          className={`settings-chip ${tab === value ? 'is-active' : ''}`}
          aria-selected={tab === value} tabIndex={tab === value ? 0 : -1} aria-controls={`spectrum-${value}-settings`}
          onClick={() => { spectrumSettingsTab = value; setTab(value) }}
          onKeyDown={event => {
            if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
              event.preventDefault()
              const next = event.key === 'Home' ? 'general' : event.key === 'End' ? 'reference' : tab === 'general' ? 'reference' : 'general'
              spectrumSettingsTab = next; setTab(next)
              const buttons = event.currentTarget.parentElement?.querySelectorAll('button')
              buttons?.[next === 'general' ? 0 : 1]?.focus()
            }
          }}>{value === 'general' ? 'General' : 'Reference'}</button>)}
      </div>}
      {kind === 'spectrum' && tab === 'reference' && <div role="tabpanel" id="spectrum-reference-settings"><SpectrumReferenceControls /></div>}
      <div className="settings-scope-section__controls" id={kind === 'spectrum' ? 'spectrum-general-settings' : undefined}
        role={kind === 'spectrum' ? 'tabpanel' : undefined} hidden={kind === 'spectrum' && tab !== 'general'}>
        {extraControls}
        {isAudioScopeKind(kind) && sourceChannelCount > 2 && (
          <SelectControl label="Source channels" value={selectedPair === undefined ? 'default' : String(selectedPair)}
            onChange={(value) => {
              const next = value === 'default' ? null : Number(value)
              if (onChannelPairChange) onChannelPairChange(next)
              else setPair(kind, next)
            }}>
            <option value="default">Global L/R route</option>
            {Array.from({ length: Math.min(4, Math.floor(sourceChannelCount / 2)) }, (_, pair) => (
              <option key={pair} value={pair * 2}>Channels {pair * 2 + 1}–{pair * 2 + 2}</option>
            ))}
          </SelectControl>
        )}
        {kind === 'waterfall' && (() => {
          const current = settings as ScopeSettings['waterfall']
          return <>
            <RangeControl label="History" value={current.historySeconds} valueLabel={`${current.historySeconds}s`} min={1} max={30} step={1} fullWidth={false} onChange={(value) => onUpdate('waterfall', { historySeconds: value })} />
            <SelectControl label="Ridges" value={current.density} onChange={(value) => onUpdate('waterfall', { density: value as ScopeSettings['waterfall']['density'] })}>
              <option value="sparse">Sparse</option><option value="balanced">Balanced</option><option value="dense">Dense</option>
            </SelectControl>
            <SelectControl label="Color" value={current.colorMode} onChange={(value) => onUpdate('waterfall', { colorMode: value as ScopeSettings['waterfall']['colorMode'] })}>
              <option value="theme">Theme</option><option value="heat">Heat</option>
            </SelectControl>
            <SelectControl label="FFT" value={String(current.fftSize)} onChange={(value) => onUpdate('waterfall', { fftSize: Number(value) })}>
              {[1024, 2048, 4096, 8192, 16384].map((size) => <option key={size} value={size}>{size}</option>)}
            </SelectControl>
            <SelectControl label="Scale" value={current.scaleMode} onChange={(value) => onUpdate('waterfall', { scaleMode: value as ScopeSettings['waterfall']['scaleMode'] })}>
              <option value="log">Log</option><option value="mel">Mel</option><option value="linear">Linear</option>
            </SelectControl>
            <SelectControl label="Range" value={current.frequencyRangeMode} onChange={(value) => onUpdate('waterfall', { frequencyRangeMode: value as ScopeSettings['waterfall']['frequencyRangeMode'] })}>
              <option value="extended">Extended (10 Hz–up to 24 kHz)</option><option value="audible">Audible (20 Hz–20 kHz)</option>
            </SelectControl>
            <ToggleGroup label="Display"><ToggleChip label="Guides" active={current.showGrid} onClick={() => onUpdate('waterfall', { showGrid: !current.showGrid })} /></ToggleGroup>
            <RangeControl label="Tilt" value={current.tiltDbPerOctave} valueLabel={`${current.tiltDbPerOctave.toFixed(1)} dB/oct`} min={-2} max={8} step={0.1} fullWidth={false} onChange={(value) => onUpdate('waterfall', { tiltDbPerOctave: value })} />
            <RangeControl label="Smoothing" value={current.smoothing} valueLabel={current.smoothing.toFixed(2)} min={0} max={0.99} step={0.01} fullWidth={false} onChange={(value) => onUpdate('waterfall', { smoothing: value })} />
          </>
        })()}

        {kind === 'spectrum' && (() => {
          const current = settings as ScopeSettings['spectrum']
          return (
            <>
              <SelectControl
                label="FFT Size"
                value={current.fftSize}
                onChange={(value) => onUpdate('spectrum', { fftSize: Number(value) })}
              >
                {[1024, 2048, 4096, 8192, 16384].map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </SelectControl>

              <SelectControl
                label="Scale"
                value={current.scaleMode}
                onChange={(value) => onUpdate('spectrum', {
                  scaleMode: value as ScopeSettings['spectrum']['scaleMode'],
                })}
              >
                <option value="log">Log</option>
                <option value="mel">Mel</option>
                <option value="linear">Linear</option>
              </SelectControl>

              <SelectControl
                label="Range"
                value={current.frequencyRangeMode}
                onChange={(value) => onUpdate('spectrum', {
                  frequencyRangeMode: value as ScopeSettings['spectrum']['frequencyRangeMode'],
                })}
              >
                <option value="extended">Extended (10 Hz–up to 24 kHz)</option>
                <option value="audible">Audible (20 Hz–20 kHz)</option>
              </SelectControl>

              <SelectControl
                label="Peak"
                value={current.peakInfoMode}
                onChange={(value) => onUpdate('spectrum', {
                  peakInfoMode: value as ScopeSettings['spectrum']['peakInfoMode'],
                })}
              >
                <option value="off">Off</option>
                <option value="on">On</option>
                <option value="following">Following</option>
              </SelectControl>

              <ToggleGroup label="Display">
                <ToggleChip
                  label="Fill"
                  active={current.fillGradient}
                  onClick={() => onUpdate('spectrum', { fillGradient: !current.fillGradient })}
                />
                <ToggleChip
                  label="Heatmap"
                  active={current.heatmap}
                  onClick={() => onUpdate('spectrum', { heatmap: !current.heatmap })}
                />
                <ToggleChip
                  label="Grid"
                  active={current.showGrid}
                  onClick={() => onUpdate('spectrum', { showGrid: !current.showGrid })}
                />
                <ToggleChip
                  label="Side"
                  active={current.showSideLine}
                  onClick={() => onUpdate('spectrum', { showSideLine: !current.showSideLine })}
                />
              </ToggleGroup>

              <RangeControl
                label="Tilt"
                value={current.tiltDbPerOctave}
                valueLabel={`${current.tiltDbPerOctave.toFixed(1)} dB/oct`}
                min={0}
                max={6}
                step={0.5}
                fullWidth={false}
                onChange={(value) => onUpdate('spectrum', { tiltDbPerOctave: value })}
              />

              <RangeControl
                label="Heat Tilt"
                value={current.heatmapTiltDbPerOctave}
                valueLabel={`${current.heatmapTiltDbPerOctave.toFixed(1)} dB/oct`}
                min={0}
                max={6}
                step={0.5}
                fullWidth={false}
                disabled={!current.heatmap}
                onChange={(value) => onUpdate('spectrum', { heatmapTiltDbPerOctave: value })}
              />

              <RangeControl
                label="Heat Smoothing"
                value={current.heatmapSmoothing}
                valueLabel={current.heatmapSmoothing.toFixed(2)}
                min={0}
                max={0.99}
                step={0.01}
                fullWidth={false}
                disabled={!current.heatmap}
                onChange={(value) => onUpdate('spectrum', { heatmapSmoothing: value })}
              />

              <RangeControl
                label="Smoothing"
                value={current.smoothing}
                valueLabel={current.smoothing.toFixed(2)}
                min={0}
                max={0.99}
                step={0.01}
                fullWidth={false}
                onChange={(value) => onUpdate('spectrum', { smoothing: value })}
              />
            </>
          )
        })()}

        {kind === 'oscilloscope' && (() => {
          const current = settings as ScopeSettings['oscilloscope']
          return (
            <>
              <ToggleGroup label="Options">
                <ToggleChip
                  label="Pitch Lock"
                  active={current.pitchLock}
                  onClick={() => onUpdate('oscilloscope', { pitchLock: !current.pitchLock })}
                />
                <ToggleChip
                  label="Underfill"
                  active={current.underfillEnabled}
                  onClick={() => onUpdate('oscilloscope', { underfillEnabled: !current.underfillEnabled })}
                />
                <ToggleChip
                  label="Grid"
                  active={current.showGrid}
                  onClick={() => onUpdate('oscilloscope', { showGrid: !current.showGrid })}
                />
              </ToggleGroup>

              <RangeControl
                label="Line Width"
                value={current.lineWidth}
                valueLabel={`${current.lineWidth.toFixed(1)} px`}
                min={0.5}
                max={4}
                step={0.5}
                fullWidth={false}
                onChange={(value) => onUpdate('oscilloscope', { lineWidth: value })}
              />
            </>
          )
        })()}

        {kind === 'vectorscope' && (() => {
          const current = settings as ScopeSettings['vectorscope']
          return (
            <>
              <SelectControl
                label="Mode"
                value={current.mode}
                onChange={(value) => onUpdate('vectorscope', { mode: value as ScopeSettings['vectorscope']['mode'] })}
              >
                <option value="lissajous">XY (L/R)</option>
                <option value="polar-unipolar">Polar (Folded)</option>
                <option value="polar-bipolar">Polar (Bipolar)</option>
                <option value="linear-unipolar">M/S Linear (Folded)</option>
                <option value="linear-bipolar">M/S Linear (Bipolar)</option>
              </SelectControl>

              <RangeControl
                label="Zoom"
                value={current.zoomDb}
                valueLabel={formatVectorscopeZoomDb(current.zoomDb)}
                min={MIN_VECTORSCOPE_ZOOM_DB}
                max={MAX_VECTORSCOPE_ZOOM_DB}
                step={VECTORSCOPE_ZOOM_STEP_DB}
                fullWidth={false}
                onChange={(value) => onUpdate('vectorscope', { zoomDb: value })}
              />

              <ToggleGroup label="Overlays">
                <ToggleChip
                  label="RGB"
                  active={current.multiband}
                  onClick={() => onUpdate('vectorscope', { multiband: !current.multiband })}
                />
                <ToggleChip
                  label="Grid"
                  active={current.showGrid}
                  onClick={() => onUpdate('vectorscope', { showGrid: !current.showGrid })}
                />
              </ToggleGroup>

              <RangeControl
                label="Persistence"
                value={current.persistence}
                valueLabel={current.persistence.toFixed(2)}
                min={0}
                max={0.5}
                step={0.01}
                fullWidth={false}
                onChange={(value) => onUpdate('vectorscope', { persistence: value })}
              />

              <RangeControl
                label="Line Width"
                value={current.lineWidth}
                valueLabel={`${current.lineWidth.toFixed(1)} px`}
                min={0.5}
                max={4}
                step={0.5}
                fullWidth={false}
                onChange={(value) => onUpdate('vectorscope', { lineWidth: value })}
              />
            </>
          )
        })()}

        {kind === 'spectrogram' && (() => {
          const current = settings as ScopeSettings['spectrogram']
          return (
            <>
              <SelectControl
                label="FFT Size"
                value={current.fftSize}
                onChange={(value) => onUpdate('spectrogram', { fftSize: Number(value) })}
              >
                {[512, 1024, 2048, 4096, 8192].map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </SelectControl>

              <SelectControl
                label="Scale"
                value={current.scaleMode}
                onChange={(value) => onUpdate('spectrogram', { scaleMode: value as ScopeSettings['spectrogram']['scaleMode'] })}
              >
                <option value="log">Log</option>
                <option value="mel">Mel</option>
                <option value="linear">Linear</option>
              </SelectControl>

              <SelectControl
                label="Clarity"
                value={current.clarityMode}
                onChange={(value) => onUpdate('spectrogram', { clarityMode: value as ScopeSettings['spectrogram']['clarityMode'] })}
              >
                <option value="classic">Classic</option>
                <option value="focused">Focused</option>
                <option value="sharp">Sharp</option>
                <option value="sharper">Sharper</option>
              </SelectControl>

              <SelectControl
                label="Range"
                value={current.frequencyRangeMode}
                onChange={(value) => onUpdate('spectrogram', {
                  frequencyRangeMode: value as ScopeSettings['spectrogram']['frequencyRangeMode'],
                })}
              >
                <option value="extended">Extended (10 Hz–up to 24 kHz)</option>
                <option value="audible">Audible (20 Hz–20 kHz)</option>
              </SelectControl>

              <SelectControl
                label="Color"
                value={current.colorScheme}
                onChange={(value) => onUpdate('spectrogram', { colorScheme: value as ScopeSettings['spectrogram']['colorScheme'] })}
              >
                <option value="heat">Heat</option>
                <option value="mono">Solid</option>
              </SelectControl>

              <SelectControl
                label="Timeline"
                value={current.timelineUnit}
                onChange={(value) => onUpdate('spectrogram', { timelineUnit: value as ScopeSettings['spectrogram']['timelineUnit'] })}
              >
                <option value="off">Off</option>
                <option value="bars-beats">Bars + Beats</option>
                <option value="seconds">Seconds</option>
              </SelectControl>

              <ToggleGroup label="Overlay">
                <ToggleChip
                  label="Frequency Grid"
                  active={current.showGrid}
                  onClick={() => onUpdate('spectrogram', { showGrid: !current.showGrid })}
                />
              </ToggleGroup>

              <RangeControl
                label="Speed"
                value={current.scrollSpeed}
                valueLabel={`x${current.scrollSpeed.toFixed(0)}`}
                min={1}
                max={MAX_SPECTROGRAM_SCROLL_SPEED}
                step={1}
                fullWidth={false}
                onChange={(value) => onUpdate('spectrogram', { scrollSpeed: value })}
              />

              <RangeControl
                label="Contrast"
                value={current.contrast}
                valueLabel={`${current.contrast.toFixed(1)}x`}
                min={MIN_SPECTROGRAM_CONTRAST}
                max={MAX_SPECTROGRAM_CONTRAST}
                step={SPECTROGRAM_CONTRAST_STEP}
                fullWidth={false}
                onChange={(value) => onUpdate('spectrogram', { contrast: value })}
              />

              <RangeControl
                label="Tilt"
                value={current.tiltDbPerOctave}
                valueLabel={`${current.tiltDbPerOctave.toFixed(1)} dB/oct`}
                min={MIN_SPECTROGRAM_TILT_DB_PER_OCTAVE}
                max={MAX_SPECTROGRAM_TILT_DB_PER_OCTAVE}
                step={SPECTROGRAM_TILT_STEP}
                fullWidth={false}
                onChange={(value) => onUpdate('spectrogram', { tiltDbPerOctave: value })}
              />
            </>
          )
        })()}

        {kind === 'vumeter' && (() => {
          const current = settings as ScopeSettings['vumeter']
          return (
            <>
              <ToggleGroup label="Audio">
                <ToggleChip label="Correlation" active={current.showCorrelation !== false} onClick={() => onUpdate('vumeter', { showCorrelation: current.showCorrelation === false })} />
              </ToggleGroup>
              <RangeControl label="Low Cut" value={Math.round(1000 * Math.log((current.lowCutHz ?? 20) / 20) / Math.log(1000))} valueLabel={`${current.lowCutHz ?? 20} Hz`} min={0} max={1000} step={1} onChange={(value) => { const hz = 20 * 1000 ** (value / 1000); onUpdate('vumeter', { lowCutHz: Math.min(current.highCutHz ?? 20000, hz < 1000 ? Math.round(hz) : Math.round(hz / 100) * 100) }) }} />
              <RangeControl label="High Cut" value={Math.round(1000 * Math.log((current.highCutHz ?? 20000) / 20) / Math.log(1000))} valueLabel={`${current.highCutHz ?? 20000} Hz`} min={0} max={1000} step={1} onChange={(value) => { const hz = 20 * 1000 ** (value / 1000); onUpdate('vumeter', { highCutHz: Math.max(current.lowCutHz ?? 20, hz < 1000 ? Math.round(hz) : Math.round(hz / 100) * 100) }) }} />
              <RangeControl label="Attack" value={current.attackMs ?? 5} valueLabel={`${current.attackMs ?? 5} ms`} min={1} max={200} step={1} onChange={(value) => onUpdate('vumeter', { attackMs: value })} />
              <RangeControl label="Release" value={current.releaseMs ?? 180} valueLabel={`${current.releaseMs ?? 180} ms`} min={1} max={2000} step={1} onChange={(value) => onUpdate('vumeter', { releaseMs: value })} />
              <RangeControl label="Meter Gain" value={current.gainDb ?? 0} valueLabel={`${(current.gainDb ?? 0) > 0 ? '+' : ''}${(current.gainDb ?? 0).toFixed(1)} dB`} min={VU_METER_GAIN_MIN_DB} max={VU_METER_GAIN_MAX_DB} step={0.5} onChange={(value) => onUpdate('vumeter', { gainDb: value })} />
              <RangeControl label="Noise Threshold" value={current.noiseThresholdDb ?? -60} valueLabel={(current.noiseThresholdDb ?? -60) <= -60 ? 'Off' : `${(current.noiseThresholdDb ?? -60).toFixed(0)} dBFS`} min={VU_NOISE_THRESHOLD_MIN_DB} max={VU_NOISE_THRESHOLD_MAX_DB} step={1} onChange={(value) => onUpdate('vumeter', { noiseThresholdDb: value })} />
              <SelectControl
                label="Mode"
                value={current.mode}
                onChange={(value) => onUpdate('vumeter', { mode: value as ScopeSettings['vumeter']['mode'] })}
              >
                <option value="bar">Bar</option>
                <option value="needle">Needle</option>
              </SelectControl>

              {current.mode === 'bar' ? (
                <SelectControl
                  label="Orientation"
                  value={current.orientation}
                  onChange={(value) => onUpdate('vumeter', { orientation: value as ScopeSettings['vumeter']['orientation'] })}
                >
                  <option value="horizontal">Horizontal</option>
                  <option value="vertical">Vertical</option>
                </SelectControl>
              ) : (
                <SelectControl
                  label="Needles"
                  value={current.needleChannels}
                  onChange={(value) => onUpdate('vumeter', { needleChannels: value as ScopeSettings['vumeter']['needleChannels'] })}
                >
                  <option value="stereo">Stereo</option>
                  <option value="combined">Combined</option>
                </SelectControl>
              )}

              <VUReferenceControl
                value={current.referenceDb}
                onChange={(value) => onUpdate('vumeter', { referenceDb: value })}
              />

              {current.referenceDb !== DEFAULT_VU_REFERENCE_DBFS && (
                <ToggleGroup label="Calibration">
                  <ToggleChip
                    label="Reset to default"
                    active={false}
                    onClick={() => onUpdate('vumeter', { referenceDb: DEFAULT_VU_REFERENCE_DBFS })}
                  />
                </ToggleGroup>
              )}
            </>
          )
        })()}

        {kind === 'lufsmeter' && (() => {
          const current = settings as ScopeSettings['lufsmeter']
          return (
            <SelectControl
              label="Readout"
              value={current.readout}
              onChange={(value) => onUpdate('lufsmeter', { readout: value as ScopeSettings['lufsmeter']['readout'] })}
            >
              <option value="integrated">Integrated</option>
              <option value="shortTerm">Short-term</option>
              <option value="momentary">Momentary</option>
            </SelectControl>
          )
        })()}

        {kind === 'pitch' && (() => {
          const current = settings as ScopeSettings['pitch']
          return <>
            <ToggleGroup label="Needles"><ToggleChip label="Full mode" active={current.fullMode === true} onClick={() => onUpdate('pitch', { fullMode: !current.fullMode })} /></ToggleGroup>
            <SelectControl label="Detection" value={current.mode} onChange={(value) => onUpdate('pitch', { mode: value as ScopeSettings['pitch']['mode'] })}>
              <option value="auto">Auto (bass + lower instruments)</option><option value="semi-auto">Target range</option>
            </SelectControl>
            <RangeControl label="Smoothing" value={current.smoothing ?? 50} valueLabel={`${current.smoothing ?? 50}%`} min={0} max={100} step={1} onChange={(value) => onUpdate('pitch', { smoothing: value })} />
            {current.mode === 'semi-auto' && <>
              <RangeControl label={current.fullMode ? 'Bass target' : 'Target'} value={Math.min(current.fullMode ? 125 : 500, current.secondaryTargetHz)} valueLabel={`${Math.min(current.fullMode ? 125 : 500, current.secondaryTargetHz).toFixed(0)} Hz`} min={20} max={current.fullMode ? 125 : 500} step={1} onChange={(value) => onUpdate('pitch', { secondaryTargetHz: value })} />
              {current.fullMode && <RangeControl label="High target" value={current.primaryTargetHz} valueLabel={`${current.primaryTargetHz.toFixed(0)} Hz`} min={750} max={3000} step={1} onChange={(value) => onUpdate('pitch', { primaryTargetHz: value })} />}
            </>}
          </>
        })()}

        {kind === 'waveform' && (() => {
          const current = settings as ScopeSettings['waveform']
          return (
            <>
              <ToggleGroup label="Mode">
                <ToggleChip
                  label="Mono"
                  active={current.mode === 'mono'}
                  onClick={() => onUpdate('waveform', { mode: 'mono' })}
                />
                <ToggleChip
                  label="Stereo"
                  active={current.mode === 'stereo'}
                  onClick={() => onUpdate('waveform', { mode: 'stereo' })}
                />
              </ToggleGroup>

              <ToggleGroup label="Bands">
                <ToggleChip
                  label="Multiband"
                  active={current.multiband}
                  onClick={() => onUpdate('waveform', { multiband: !current.multiband })}
                />
              </ToggleGroup>

              <SelectControl
                label="Timeline"
                value={current.timelineUnit}
                onChange={(value) => onUpdate('waveform', { timelineUnit: value as ScopeSettings['waveform']['timelineUnit'] })}
              >
                <option value="off">Off</option>
                <option value="bars-beats">Bars + Beats</option>
                <option value="seconds">Seconds</option>
              </SelectControl>

              <RangeControl
                label="Speed"
                value={current.scrollSpeed}
                valueLabel={`x${current.scrollSpeed.toFixed(0)}`}
                min={MIN_WAVEFORM_SCROLL_SPEED}
                max={MAX_WAVEFORM_SCROLL_SPEED}
                step={WAVEFORM_SCROLL_SPEED_STEP}
                fullWidth={false}
                onChange={(value) => onUpdate('waveform', { scrollSpeed: value })}
              />
            </>
          )
        })()}

        {kind === 'nowPlaying' && (() => {
          const current = settings as ScopeSettings['nowPlaying']
          return (
            <ToggleGroup label="Visible Elements">
              <ToggleChip
                label="Cover"
                active={current.showCoverArt}
                onClick={() => onUpdate('nowPlaying', { showCoverArt: !current.showCoverArt })}
              />
              <ToggleChip
                label="Title"
                active={current.showTitle}
                onClick={() => onUpdate('nowPlaying', { showTitle: !current.showTitle })}
              />
              <ToggleChip
                label="Artist"
                active={current.showArtist}
                onClick={() => onUpdate('nowPlaying', { showArtist: !current.showArtist })}
              />
              <ToggleChip
                label="Bar"
                active={current.showProgress}
                onClick={() => onUpdate('nowPlaying', { showProgress: !current.showProgress })}
              />
              <ToggleChip
                label="Time"
                active={current.showTime}
                onClick={() => onUpdate('nowPlaying', { showTime: !current.showTime })}
              />
              <ToggleChip
                label="Controls"
                active={current.showControls}
                onClick={() => onUpdate('nowPlaying', { showControls: !current.showControls })}
              />
            </ToggleGroup>
          )
        })()}

        {isTransformableScopeKind(kind) && (() => {
          const current = settings as ScopeSettings[typeof kind]
          return (
            <>
              <SelectControl
                label="Rotate"
                value={current.rotation}
                onChange={(value) => onUpdate(kind, { rotation: Number(value) as ScopeDisplayRotation })}
              >
                {SCOPE_DISPLAY_ROTATIONS.map((rotation) => (
                  <option key={rotation} value={rotation}>{rotation}°</option>
                ))}
              </SelectControl>

              <ToggleGroup label="Transform">
                <ToggleChip
                  label="Mirror Horizontal"
                  active={current.mirrorHorizontal}
                  onClick={() => onUpdate(kind, { mirrorHorizontal: !current.mirrorHorizontal })}
                />
              </ToggleGroup>
            </>
          )
        })()}
      </div>
    </section>
  )
}
