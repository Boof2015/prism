import { SpectrumReferenceControls } from './SpectrumReference'
import { useId, useState, type JSX } from 'react'
import type { ScopeKind } from '../../types/scope'
import { SCOPE_SETTINGS_LABELS } from '../../types/scope'
import { DEFAULT_SCOPE_SETTINGS, type ScopeSettings } from '../../types/settings'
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
  MAX_VECTORSCOPE_ZOOM_DB,
  MIN_VECTORSCOPE_ZOOM_DB,
  VECTORSCOPE_ZOOM_STEP_DB,
} from '../../types/vectorscope'
import {
  ChipRow,
  SegmentedField,
  SelectField,
  SettingsAction,
  SettingsTile,
  TabStrip,
  ToggleChip,
  ValueStrip,
  formatContrast,
  formatDbPerOctave,
  formatDbfs,
  formatFraction,
  formatMultiplier,
  formatPixels,
  formatSeconds,
  formatSignedDb,
  tabId,
  tabPanelId,
  type SegmentOption,
} from './settingsControls'

type Update = <K extends ScopeKind>(kind: K, partial: Partial<ScopeSettings[K]>) => void

const fftOptions = (sizes: readonly number[]): SegmentOption<number>[] => sizes.map((size) => ({
  value: size,
  label: size >= 1024 ? `${size / 1024}K` : String(size),
  title: `${size}-point FFT`,
}))

const SCALE_OPTIONS: SegmentOption<ScopeSettings['spectrum']['scaleMode']>[] = [
  { value: 'log', label: 'Log' },
  { value: 'mel', label: 'Mel' },
  { value: 'linear', label: 'Linear' },
]

const RANGE_OPTIONS: SegmentOption<ScopeSettings['spectrum']['frequencyRangeMode']>[] = [
  { value: 'extended', label: 'Extended', title: '10 Hz to 24 kHz' },
  { value: 'audible', label: 'Audible', title: '20 Hz to 20 kHz' },
]

const TIMELINE_OPTIONS: SegmentOption<ScopeSettings['waveform']['timelineUnit']>[] = [
  { value: 'off', label: 'Off' },
  { value: 'bars-beats', label: 'Bars + beats' },
  { value: 'seconds', label: 'Seconds' },
]

const ROTATION_OPTIONS: SegmentOption<ScopeDisplayRotation>[] = SCOPE_DISPLAY_ROTATIONS.map((rotation) => ({
  value: rotation,
  label: `${rotation}°`,
}))

const formatZoom = formatSignedDb(0)

function VUReferenceControl({
  value,
  onChange,
}: {
  value: number
  onChange: (value: number) => void
}): JSX.Element {
  const matchedPreset = findVUReferencePreset(value)
  const defaultPreset = findVUReferencePreset(DEFAULT_VU_REFERENCE_DBFS)
  const [customExpanded, setCustomExpanded] = useState(matchedPreset === null)
  const showCustom = customExpanded || matchedPreset === null
  const selectValue = showCustom ? 'custom' : matchedPreset!.id

  return (
    <>
      <SelectField
        label="Reference"
        value={selectValue}
        onChange={(event) => {
          const next = event.target.value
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
            {`${preset.label} (${preset.dbfs} dBFS) · ${preset.description}`}
          </option>
        ))}
        <option value="custom">Custom…</option>
      </SelectField>

      {showCustom && (
        <ValueStrip
          label="Custom reference"
          value={value}
          min={VU_REFERENCE_MIN_DBFS}
          max={VU_REFERENCE_MAX_DBFS}
          step={0.5}
          format={formatDbfs}
          defaultValue={DEFAULT_VU_REFERENCE_DBFS}
          onChange={(next) => onChange(sanitizeVUReferenceDbfs(next))}
        />
      )}

      {value !== DEFAULT_VU_REFERENCE_DBFS && (
        <SettingsAction
          onClick={() => {
            setCustomExpanded(false)
            onChange(DEFAULT_VU_REFERENCE_DBFS)
          }}
        >
          {`Reset to ${defaultPreset?.label ?? `${DEFAULT_VU_REFERENCE_DBFS} dBFS`}`}
        </SettingsAction>
      )}
    </>
  )
}

function OrientationTile<K extends 'spectrum' | 'oscilloscope' | 'spectrogram' | 'waveform'>({
  kind,
  settings,
  onUpdate,
}: {
  kind: K
  settings: ScopeSettings[K]
  onUpdate: Update
}): JSX.Element {
  return (
    <SettingsTile title="Orientation">
      <SegmentedField
        label="Rotate"
        value={settings.rotation}
        options={ROTATION_OPTIONS}
        onChange={(rotation) => onUpdate(kind, { rotation } as Partial<ScopeSettings[K]>)}
      />
      <ChipRow label="Transform">
        <ToggleChip
          label="Mirror"
          title="Mirror horizontally"
          active={settings.mirrorHorizontal}
          onClick={() => onUpdate(kind, { mirrorHorizontal: !settings.mirrorHorizontal } as Partial<ScopeSettings[K]>)}
        />
      </ChipRow>
    </SettingsTile>
  )
}

function ScopeTiles({ kind, settings, onUpdate }: ScopeSettingsSectionProps): JSX.Element | null {
  switch (kind) {
    case 'spectrum': {
      const current = settings as ScopeSettings['spectrum']
      const defaults = DEFAULT_SCOPE_SETTINGS.spectrum
      const update = (partial: Partial<ScopeSettings['spectrum']>): void => onUpdate('spectrum', partial)
      return (
        <>
          <SettingsTile title="Analysis">
            <SegmentedField label="FFT size" wide value={current.fftSize} options={fftOptions([1024, 2048, 4096, 8192, 16384])} onChange={(fftSize) => update({ fftSize })} />
            <SegmentedField label="Scale" value={current.scaleMode} options={SCALE_OPTIONS} onChange={(scaleMode) => update({ scaleMode })} />
            <SegmentedField label="Range" value={current.frequencyRangeMode} options={RANGE_OPTIONS} onChange={(frequencyRangeMode) => update({ frequencyRangeMode })} />
          </SettingsTile>
          <SettingsTile title="Display">
            <ChipRow label="Display">
              <ToggleChip label="Fill" active={current.fillGradient} onClick={() => update({ fillGradient: !current.fillGradient })} />
              <ToggleChip label="Grid" active={current.showGrid} onClick={() => update({ showGrid: !current.showGrid })} />
              <ToggleChip label="Side" title="Show the side (L−R) spectrum" active={current.showSideLine} onClick={() => update({ showSideLine: !current.showSideLine })} />
            </ChipRow>
            <SegmentedField
              label="Peak"
              value={current.peakInfoMode}
              options={[
                { value: 'off', label: 'Off' },
                { value: 'on', label: 'On' },
                { value: 'following', label: 'Follow', title: 'The readout follows the strongest peak' },
              ]}
              onChange={(peakInfoMode) => update({ peakInfoMode })}
            />
          </SettingsTile>
          <SettingsTile title="Response">
            <ValueStrip label="Tilt" value={current.tiltDbPerOctave} min={0} max={6} step={0.5} format={formatDbPerOctave} defaultValue={defaults.tiltDbPerOctave} onChange={(tiltDbPerOctave) => update({ tiltDbPerOctave })} />
            <ValueStrip label="Smoothing" value={current.smoothing} min={0} max={0.99} step={0.01} format={formatFraction} defaultValue={defaults.smoothing} onChange={(smoothing) => update({ smoothing })} />
          </SettingsTile>
          <SettingsTile
            title="Heatmap"
            dimmed={!current.heatmap}
            toggle={{
              label: 'Heatmap',
              title: 'Color the spectrum by level',
              checked: current.heatmap,
              onChange: (heatmap) => update({ heatmap }),
            }}
          >
            <ValueStrip label="Heat tilt" value={current.heatmapTiltDbPerOctave} min={0} max={6} step={0.5} format={formatDbPerOctave} defaultValue={defaults.heatmapTiltDbPerOctave} disabled={!current.heatmap} onChange={(heatmapTiltDbPerOctave) => update({ heatmapTiltDbPerOctave })} />
            <ValueStrip label="Heat smoothing" value={current.heatmapSmoothing} min={0} max={0.99} step={0.01} format={formatFraction} defaultValue={defaults.heatmapSmoothing} disabled={!current.heatmap} onChange={(heatmapSmoothing) => update({ heatmapSmoothing })} />
          </SettingsTile>
          <OrientationTile kind="spectrum" settings={current} onUpdate={onUpdate} />
        </>
      )
    }

    case 'oscilloscope': {
      const current = settings as ScopeSettings['oscilloscope']
      const update = (partial: Partial<ScopeSettings['oscilloscope']>): void => onUpdate('oscilloscope', partial)
      return (
        <>
          <SettingsTile title="Display">
            <ChipRow label="Display">
              <ToggleChip label="Pitch lock" title="Hold the trace steady on the detected pitch" active={current.pitchLock} onClick={() => update({ pitchLock: !current.pitchLock })} />
              <ToggleChip label="Underfill" active={current.underfillEnabled} onClick={() => update({ underfillEnabled: !current.underfillEnabled })} />
              <ToggleChip label="Grid" active={current.showGrid} onClick={() => update({ showGrid: !current.showGrid })} />
            </ChipRow>
          </SettingsTile>
          <SettingsTile title="Trace">
            <ValueStrip label="Line width" value={current.lineWidth} min={0.5} max={4} step={0.5} format={formatPixels} defaultValue={DEFAULT_SCOPE_SETTINGS.oscilloscope.lineWidth} onChange={(lineWidth) => update({ lineWidth })} />
          </SettingsTile>
          <OrientationTile kind="oscilloscope" settings={current} onUpdate={onUpdate} />
        </>
      )
    }

    case 'vectorscope': {
      const current = settings as ScopeSettings['vectorscope']
      const defaults = DEFAULT_SCOPE_SETTINGS.vectorscope
      const update = (partial: Partial<ScopeSettings['vectorscope']>): void => onUpdate('vectorscope', partial)
      return (
        <>
          <SettingsTile title="View">
            <SelectField
              label="Mode"
              value={current.mode}
              onChange={(event) => update({ mode: event.target.value as ScopeSettings['vectorscope']['mode'] })}
            >
              <option value="lissajous">XY (L/R)</option>
              <option value="polar-unipolar">Polar (folded)</option>
              <option value="polar-bipolar">Polar (bipolar)</option>
              <option value="linear-unipolar">M/S linear (folded)</option>
              <option value="linear-bipolar">M/S linear (bipolar)</option>
            </SelectField>
            <ValueStrip label="Zoom" value={current.zoomDb} min={MIN_VECTORSCOPE_ZOOM_DB} max={MAX_VECTORSCOPE_ZOOM_DB} step={VECTORSCOPE_ZOOM_STEP_DB} format={formatZoom} defaultValue={defaults.zoomDb} onChange={(zoomDb) => update({ zoomDb })} />
          </SettingsTile>
          <SettingsTile title="Overlays">
            <ChipRow label="Overlays">
              <ToggleChip label="RGB" title="Color the trace by frequency band" active={current.multiband} onClick={() => update({ multiband: !current.multiband })} />
              <ToggleChip label="Grid" active={current.showGrid} onClick={() => update({ showGrid: !current.showGrid })} />
            </ChipRow>
          </SettingsTile>
          <SettingsTile title="Trace">
            <ValueStrip label="Persistence" value={current.persistence} min={0} max={0.5} step={0.01} format={formatFraction} defaultValue={defaults.persistence} onChange={(persistence) => update({ persistence })} />
            <ValueStrip label="Line width" value={current.lineWidth} min={0.5} max={4} step={0.5} format={formatPixels} defaultValue={defaults.lineWidth} onChange={(lineWidth) => update({ lineWidth })} />
          </SettingsTile>
        </>
      )
    }

    case 'spectrogram': {
      const current = settings as ScopeSettings['spectrogram']
      const defaults = DEFAULT_SCOPE_SETTINGS.spectrogram
      const update = (partial: Partial<ScopeSettings['spectrogram']>): void => onUpdate('spectrogram', partial)
      return (
        <>
          <SettingsTile title="Analysis">
            <SegmentedField label="FFT size" wide value={current.fftSize} options={fftOptions([512, 1024, 2048, 4096, 8192])} onChange={(fftSize) => update({ fftSize })} />
            <SegmentedField label="Scale" value={current.scaleMode} options={SCALE_OPTIONS} onChange={(scaleMode) => update({ scaleMode })} />
            <SegmentedField
              label="Clarity"
              wide
              value={current.clarityMode}
              options={[
                { value: 'classic', label: 'Classic' },
                { value: 'focused', label: 'Focused' },
                { value: 'sharp', label: 'Sharp' },
                { value: 'sharper', label: 'Sharper' },
              ]}
              onChange={(clarityMode) => update({ clarityMode })}
            />
            <SegmentedField label="Range" value={current.frequencyRangeMode} options={RANGE_OPTIONS} onChange={(frequencyRangeMode) => update({ frequencyRangeMode })} />
          </SettingsTile>
          <SettingsTile title="Display">
            <SegmentedField
              label="Color"
              value={current.colorScheme}
              options={[{ value: 'heat', label: 'Heat' }, { value: 'mono', label: 'Solid' }]}
              onChange={(colorScheme) => update({ colorScheme })}
            />
            <SegmentedField label="Timeline" wide value={current.timelineUnit} options={TIMELINE_OPTIONS} onChange={(timelineUnit) => update({ timelineUnit })} />
            <ChipRow label="Overlay">
              <ToggleChip label="Frequency grid" active={current.showGrid} onClick={() => update({ showGrid: !current.showGrid })} />
            </ChipRow>
          </SettingsTile>
          <SettingsTile title="Motion">
            <ValueStrip label="Speed" value={current.scrollSpeed} min={1} max={MAX_SPECTROGRAM_SCROLL_SPEED} step={1} format={formatMultiplier} defaultValue={defaults.scrollSpeed} onChange={(scrollSpeed) => update({ scrollSpeed })} />
            <ValueStrip label="Contrast" value={current.contrast} min={MIN_SPECTROGRAM_CONTRAST} max={MAX_SPECTROGRAM_CONTRAST} step={SPECTROGRAM_CONTRAST_STEP} format={formatContrast} defaultValue={defaults.contrast} onChange={(contrast) => update({ contrast })} />
            <ValueStrip label="Tilt" value={current.tiltDbPerOctave} min={MIN_SPECTROGRAM_TILT_DB_PER_OCTAVE} max={MAX_SPECTROGRAM_TILT_DB_PER_OCTAVE} step={SPECTROGRAM_TILT_STEP} format={formatDbPerOctave} defaultValue={defaults.tiltDbPerOctave} onChange={(tiltDbPerOctave) => update({ tiltDbPerOctave })} />
          </SettingsTile>
          <OrientationTile kind="spectrogram" settings={current} onUpdate={onUpdate} />
        </>
      )
    }

    case 'vumeter': {
      const current = settings as ScopeSettings['vumeter']
      const update = (partial: Partial<ScopeSettings['vumeter']>): void => onUpdate('vumeter', partial)
      return (
        <>
          <SettingsTile title="Meter">
            <SegmentedField
              label="Mode"
              value={current.mode}
              options={[{ value: 'bar', label: 'Bar' }, { value: 'needle', label: 'Needle' }]}
              onChange={(mode) => update({ mode })}
            />
            {current.mode === 'bar' ? (
              <SegmentedField
                label="Orientation"
                value={current.orientation}
                options={[{ value: 'horizontal', label: 'Horizontal' }, { value: 'vertical', label: 'Vertical' }]}
                onChange={(orientation) => update({ orientation })}
              />
            ) : (
              <SegmentedField
                label="Needles"
                value={current.needleChannels}
                options={[{ value: 'stereo', label: 'Stereo' }, { value: 'combined', label: 'Combined' }]}
                onChange={(needleChannels) => update({ needleChannels })}
              />
            )}
          </SettingsTile>
          <SettingsTile title="Calibration">
            <VUReferenceControl value={current.referenceDb} onChange={(referenceDb) => update({ referenceDb })} />
          </SettingsTile>
        </>
      )
    }

    case 'lufsmeter': {
      const current = settings as ScopeSettings['lufsmeter']
      return (
        <SettingsTile title="Readout">
          <SegmentedField
            label="Readout"
            wide
            value={current.readout}
            options={[
              { value: 'integrated', label: 'Integrated' },
              { value: 'shortTerm', label: 'Short-term' },
              { value: 'momentary', label: 'Momentary' },
            ]}
            onChange={(readout) => onUpdate('lufsmeter', { readout })}
          />
        </SettingsTile>
      )
    }

    case 'waveform': {
      const current = settings as ScopeSettings['waveform']
      const update = (partial: Partial<ScopeSettings['waveform']>): void => onUpdate('waveform', partial)
      return (
        <>
          <SettingsTile title="Display">
            <SegmentedField
              label="Mode"
              value={current.mode}
              options={[{ value: 'mono', label: 'Mono' }, { value: 'stereo', label: 'Stereo' }]}
              onChange={(mode) => update({ mode })}
            />
            <SegmentedField label="Timeline" wide value={current.timelineUnit} options={TIMELINE_OPTIONS} onChange={(timelineUnit) => update({ timelineUnit })} />
            <ChipRow label="Bands">
              <ToggleChip label="Multiband" title="Color by frequency band" active={current.multiband} onClick={() => update({ multiband: !current.multiband })} />
            </ChipRow>
          </SettingsTile>
          <SettingsTile title="Motion">
            <ValueStrip label="Speed" value={current.scrollSpeed} min={MIN_WAVEFORM_SCROLL_SPEED} max={MAX_WAVEFORM_SCROLL_SPEED} step={WAVEFORM_SCROLL_SPEED_STEP} format={formatMultiplier} defaultValue={DEFAULT_SCOPE_SETTINGS.waveform.scrollSpeed} onChange={(scrollSpeed) => update({ scrollSpeed })} />
          </SettingsTile>
          <OrientationTile kind="waveform" settings={current} onUpdate={onUpdate} />
        </>
      )
    }

    case 'waterfall': {
      const current = settings as ScopeSettings['waterfall']
      const defaults = DEFAULT_SCOPE_SETTINGS.waterfall
      const update = (partial: Partial<ScopeSettings['waterfall']>): void => onUpdate('waterfall', partial)
      return (
        <>
          <SettingsTile title="Analysis">
            <SegmentedField label="FFT size" wide value={current.fftSize} options={fftOptions([1024, 2048, 4096, 8192, 16384])} onChange={(fftSize) => update({ fftSize })} />
            <SegmentedField label="Scale" value={current.scaleMode} options={SCALE_OPTIONS} onChange={(scaleMode) => update({ scaleMode })} />
            <SegmentedField label="Range" value={current.frequencyRangeMode} options={RANGE_OPTIONS} onChange={(frequencyRangeMode) => update({ frequencyRangeMode })} />
          </SettingsTile>
          <SettingsTile title="Display">
            <SegmentedField
              label="Ridges"
              wide
              value={current.density}
              options={[
                { value: 'sparse', label: 'Sparse' },
                { value: 'balanced', label: 'Balanced' },
                { value: 'dense', label: 'Dense' },
              ]}
              onChange={(density) => update({ density })}
            />
            <SegmentedField
              label="Color"
              value={current.colorMode}
              options={[{ value: 'theme', label: 'Theme' }, { value: 'heat', label: 'Heat' }]}
              onChange={(colorMode) => update({ colorMode })}
            />
            <ChipRow label="Display">
              <ToggleChip label="Guides" active={current.showGrid} onClick={() => update({ showGrid: !current.showGrid })} />
            </ChipRow>
          </SettingsTile>
          <SettingsTile title="Response">
            <ValueStrip label="History" value={current.historySeconds} min={1} max={30} step={1} format={formatSeconds} defaultValue={defaults.historySeconds} onChange={(historySeconds) => update({ historySeconds })} />
            <ValueStrip label="Tilt" value={current.tiltDbPerOctave} min={-2} max={8} step={0.1} format={formatDbPerOctave} defaultValue={defaults.tiltDbPerOctave} onChange={(tiltDbPerOctave) => update({ tiltDbPerOctave })} />
            <ValueStrip label="Smoothing" value={current.smoothing} min={0} max={0.99} step={0.01} format={formatFraction} defaultValue={defaults.smoothing} onChange={(smoothing) => update({ smoothing })} />
          </SettingsTile>
        </>
      )
    }

    case 'nowPlaying': {
      const current = settings as ScopeSettings['nowPlaying']
      const update = (partial: Partial<ScopeSettings['nowPlaying']>): void => onUpdate('nowPlaying', partial)
      return (
        <SettingsTile title="Show">
          <ChipRow label="Visible elements">
            <ToggleChip label="Cover art" active={current.showCoverArt} onClick={() => update({ showCoverArt: !current.showCoverArt })} />
            <ToggleChip label="Title" active={current.showTitle} onClick={() => update({ showTitle: !current.showTitle })} />
            <ToggleChip label="Artist" active={current.showArtist} onClick={() => update({ showArtist: !current.showArtist })} />
            <ToggleChip label="Progress bar" active={current.showProgress} onClick={() => update({ showProgress: !current.showProgress })} />
            <ToggleChip label="Time" active={current.showTime} onClick={() => update({ showTime: !current.showTime })} />
            <ToggleChip label="Controls" active={current.showControls} onClick={() => update({ showControls: !current.showControls })} />
          </ChipRow>
        </SettingsTile>
      )
    }
  }

  return null
}

interface ScopeSettingsSectionProps {
  kind: ScopeKind
  settings: ScopeSettings[ScopeKind]
  onUpdate: Update
}

type SpectrumSettingsTab = 'general' | 'reference'

const SPECTRUM_TABS: ReadonlyArray<{ value: SpectrumSettingsTab; label: string }> = [
  { value: 'general', label: 'General' },
  { value: 'reference', label: 'Reference' },
]

let spectrumSettingsTab: SpectrumSettingsTab = 'general'

export default function ScopeSettingsSection({
  kind,
  settings,
  onUpdate,
}: ScopeSettingsSectionProps): JSX.Element {
  const [tab, setTab] = useState(spectrumSettingsTab)
  const idPrefix = useId()
  const hasTabs = kind === 'spectrum'
  const activeTab: SpectrumSettingsTab = hasTabs ? tab : 'general'

  return (
    <section className="settings-scope-section" aria-label={`${SCOPE_SETTINGS_LABELS[kind]} settings`}>
      <header className="settings-scope-section__header">
        <h3 className="settings-scope-section__title">{SCOPE_SETTINGS_LABELS[kind]}</h3>
        {hasTabs && (
          <TabStrip
            className="settings-tabs--compact"
            label="Spectrum settings"
            idPrefix={idPrefix}
            value={tab}
            tabs={SPECTRUM_TABS}
            onChange={(next) => {
              spectrumSettingsTab = next
              setTab(next)
            }}
          />
        )}
      </header>

      <div
        className="settings-tiles"
        role={hasTabs ? 'tabpanel' : undefined}
        id={hasTabs ? tabPanelId(idPrefix, activeTab) : undefined}
        aria-labelledby={hasTabs ? tabId(idPrefix, activeTab) : undefined}
      >
        {activeTab === 'reference'
          ? <SpectrumReferenceControls />
          : <ScopeTiles kind={kind} settings={settings} onUpdate={onUpdate} />}
      </div>
    </section>
  )
}
