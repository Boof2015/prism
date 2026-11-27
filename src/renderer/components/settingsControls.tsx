import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  type SelectHTMLAttributes,
} from 'react'
import ThemedSelect from './ThemedSelect'

/*
 * Shared building blocks for Prism's settings surfaces (scope columns, popouts,
 * the plugin panel and the bottom bar). Styling lives in globals.css under
 * "Settings controls"; every surface derives its tone steps from theme tokens.
 */

export type SegmentValue = string | number | null

export interface SegmentOption<T extends SegmentValue> {
  value: T
  label: string
  title?: string
  disabled?: boolean
}

function joinClassNames(...names: Array<string | false | null | undefined>): string {
  return names.filter(Boolean).join(' ')
}

/**
 * Keeps one highlight element under the selected child of `containerRef` and
 * slides it when the selection changes. Layout changes (column drags, wrapping,
 * tab panels becoming visible) reposition it without animating.
 */
export function useSlidingIndicator(selectionKey: unknown): {
  containerRef: RefObject<HTMLDivElement | null>
  indicatorRef: RefObject<HTMLSpanElement | null>
} {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const indicatorRef = useRef<HTMLSpanElement | null>(null)
  // The rect the indicator was last moved to; null until it has been placed.
  const placedRectRef = useRef<string | null>(null)

  const place = useCallback((animate: boolean): void => {
    const container = containerRef.current
    const indicator = indicatorRef.current
    if (!container || !indicator) return

    const selected = container.querySelector<HTMLElement>(
      ':scope > [aria-checked="true"], :scope > [aria-selected="true"]',
    )
    if (!selected || selected.offsetWidth === 0) {
      indicator.style.opacity = '0'
      placedRectRef.current = null
      return
    }

    const { offsetLeft: x, offsetTop: y, offsetWidth: width, offsetHeight: height } = selected
    const rect = `${x},${y},${width},${height}`
    // A selection change can also resize the container (bold labels); that
    // resize must not cut the slide short when the target is unchanged.
    if (rect === placedRectRef.current) return

    const instant = !animate || placedRectRef.current === null
    if (instant) indicator.style.transition = 'none'
    indicator.style.opacity = ''
    indicator.style.transform = `translate(${x}px, ${y}px)`
    indicator.style.width = `${width}px`
    indicator.style.height = `${height}px`
    if (instant) {
      void indicator.offsetWidth
      indicator.style.transition = ''
    }
    placedRectRef.current = rect
  }, [])

  useLayoutEffect(() => {
    place(true)
  }, [place, selectionKey])

  useLayoutEffect(() => {
    const container = containerRef.current
    if (!container) return
    // Docked settings render into a child window; observe with that window's
    // ResizeObserver so callbacks follow its rendering.
    const View = container.ownerDocument.defaultView ?? window
    const observer = new View.ResizeObserver(() => place(false))
    observer.observe(container)
    return () => observer.disconnect()
  }, [place])

  return { containerRef, indicatorRef }
}

export function Segmented<T extends SegmentValue>({
  label,
  labelledBy,
  value,
  options,
  onChange,
  disabled = false,
  className,
}: {
  label: string
  labelledBy?: string
  value: T
  options: ReadonlyArray<SegmentOption<T>>
  onChange: (value: T) => void
  disabled?: boolean
  className?: string
}): JSX.Element {
  const selectedIndex = options.findIndex((option) => option.value === value)
  const { containerRef, indicatorRef } = useSlidingIndicator(selectedIndex)
  useSegmentFontReady()
  const segmentWidth = estimateSegmentWidth(options)

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const enabled = options.flatMap((option, optionIndex) => (option.disabled ? [] : [optionIndex]))
    if (enabled.length === 0) return
    const position = Math.max(0, enabled.indexOf(index))
    const step = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1
    const nextPosition = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? enabled.length - 1
        : (position + step + enabled.length) % enabled.length
    const next = enabled[nextPosition]!
    if (next !== selectedIndex) onChange(options[next]!.value)
    containerRef.current?.querySelectorAll<HTMLButtonElement>(':scope > button')[next]?.focus()
  }

  return (
    <div
      ref={containerRef}
      className={joinClassNames('settings-segmented', className)}
      role="radiogroup"
      aria-label={labelledBy ? undefined : label}
      aria-labelledby={labelledBy}
      aria-disabled={disabled || undefined}
      style={{
        '--segment-min': `${segmentWidth}px`,
        '--segmented-min': `${options.length * segmentWidth + (options.length - 1) * 2 + 4}px`,
      } as CSSProperties}
    >
      <span ref={indicatorRef} className="settings-segmented__indicator" aria-hidden="true" />
      {options.map((option, index) => {
        const checked = index === selectedIndex
        return (
          <button
            key={String(option.value)}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked || (selectedIndex < 0 && index === 0) ? 0 : -1}
            disabled={disabled || option.disabled}
            title={option.title}
            onClick={() => {
              if (!checked) onChange(option.value)
            }}
            onKeyDown={(event) => handleKeyDown(event, index)}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

/**
 * Tabs that share the segmented control's sliding highlight. Panels use
 * `tabPanelId(idPrefix, value)` / `tabId(idPrefix, value)` to link up.
 */
export const tabId = (idPrefix: string, value: string): string => `${idPrefix}-tab-${value}`
export const tabPanelId = (idPrefix: string, value: string): string => `${idPrefix}-panel-${value}`

export function TabStrip<T extends string>({
  label,
  value,
  tabs,
  onChange,
  idPrefix,
  className,
}: {
  label: string
  value: T
  tabs: ReadonlyArray<{ value: T; label: string }>
  onChange: (value: T) => void
  idPrefix: string
  className?: string
}): JSX.Element {
  const selectedIndex = tabs.findIndex((tab) => tab.value === value)
  const { containerRef, indicatorRef } = useSlidingIndicator(selectedIndex)

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const next = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? tabs.length - 1
        : (index + (event.key === 'ArrowLeft' ? -1 : 1) + tabs.length) % tabs.length
    onChange(tabs[next]!.value)
    containerRef.current?.querySelectorAll<HTMLButtonElement>(':scope > button')[next]?.focus()
  }

  return (
    <div ref={containerRef} className={joinClassNames('settings-tabs', className)} role="tablist" aria-label={label}>
      <span ref={indicatorRef} className="settings-segmented__indicator" aria-hidden="true" />
      {tabs.map((tab, index) => {
        const selected = index === selectedIndex
        return (
          <button
            key={tab.value}
            type="button"
            role="tab"
            id={tabId(idPrefix, tab.value)}
            aria-controls={tabPanelId(idPrefix, tab.value)}
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(tab.value)}
            onKeyDown={(event) => handleKeyDown(event, index)}
          >
            {tab.label}
          </button>
        )
      })}
    </div>
  )
}

// Selected options are semibold, so measure at that weight to fit every state.
const SEGMENT_FONT = '600 11.5px Inter'
const segmentLabelWidths = new Map<string, number>()
let segmentMeasureContext: CanvasRenderingContext2D | null | undefined

// document.fonts.check() also passes before any matching face has started
// loading, so look for a loaded semibold Inter face instead.
function isSegmentFontLoaded(): boolean {
  if (typeof document === 'undefined' || !document.fonts) return false
  for (const face of document.fonts) {
    if (face.status === 'loaded' && face.weight === '600' && face.family.replace(/["']/g, '') === 'Inter') return true
  }
  return false
}

function measureSegmentLabel(label: string): number {
  const cached = segmentLabelWidths.get(label)
  if (cached !== undefined) return cached
  if (typeof document !== 'undefined' && segmentMeasureContext === undefined) {
    segmentMeasureContext = document.createElement('canvas').getContext('2d')
  }
  if (!segmentMeasureContext) {
    // No canvas: approximate from character classes.
    return [...label].reduce((width, char) => width + (/[0-9A-Z]/.test(char) ? 7.4 : 6.4), 0)
  }
  segmentMeasureContext.font = `${SEGMENT_FONT}, sans-serif`
  const width = segmentMeasureContext.measureText(label).width
  // Only keep measurements taken with the real face, not a loading fallback.
  if (isSegmentFontLoaded()) segmentLabelWidths.set(label, width)
  return width
}

/**
 * Re-renders once the UI face has loaded, so widths measured against a
 * fallback font at startup are measured again.
 */
function useSegmentFontReady(): void {
  const [, setLoaded] = useState(false)
  useEffect(() => {
    const fonts = typeof document === 'undefined' ? undefined : document.fonts
    if (!fonts || isSegmentFontLoaded()) return
    let cancelled = false
    void fonts.load(SEGMENT_FONT, 'Extended 0123456789°').then(() => {
      if (!cancelled) setLoaded(true)
    }).catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])
}

/**
 * Width one option needs when all options share a width (label plus 8px
 * padding), so selectors drop their label above, or wrap options onto another
 * row, only when they would otherwise truncate.
 */
function estimateSegmentWidth(options: ReadonlyArray<SegmentOption<SegmentValue>>): number {
  return Math.ceil(Math.max(0, ...options.map((option) => measureSegmentLabel(option.label))) + 9)
}

/** A labelled segmented selector. `wide` puts the label above when there are many options. */
export function SegmentedField<T extends SegmentValue>({
  label,
  wide = false,
  className,
  ...props
}: {
  label: string
  value: T
  options: ReadonlyArray<SegmentOption<T>>
  onChange: (value: T) => void
  wide?: boolean
  disabled?: boolean
  className?: string
}): JSX.Element {
  const labelId = useId()
  return (
    <div
      className={joinClassNames(
        'settings-field settings-field--segmented',
        wide && 'is-wide',
        props.disabled && 'is-disabled',
        className,
      )}
    >
      <span className="settings-field__label" id={labelId}>{label}</span>
      <Segmented {...props} label={label} labelledBy={labelId} />
    </div>
  )
}

export function SelectField({
  label,
  fieldClassName,
  children,
  ...selectProps
}: SelectHTMLAttributes<HTMLSelectElement> & {
  label: string
  fieldClassName?: string
  children: ReactNode
}): JSX.Element {
  return (
    <label
      className={joinClassNames(
        'settings-field settings-field--select',
        selectProps.disabled && 'is-disabled',
        fieldClassName,
      )}
    >
      <span className="settings-field__label">{label}</span>
      <ThemedSelect {...selectProps}>{children}</ThemedSelect>
    </label>
  )
}

/** Formats a slider value as [number, unit]. */
export type StripFormat = (value: number) => readonly [string, string?]

function stripPercent(value: number, min: number, max: number): number {
  return max > min ? Math.min(100, Math.max(0, ((value - min) / (max - min)) * 100)) : 0
}

/**
 * A full-row slider: drag anywhere on it, the fill shows the value, and the
 * small tick marks the default. Double-clicking resets to the default.
 */
export function ValueStrip({
  label,
  value,
  min,
  max,
  step,
  format,
  defaultValue,
  disabled = false,
  onChange,
  title,
  className,
  valueSlot,
}: {
  label: string
  value: number
  min: number
  max: number
  step: number
  format: StripFormat
  defaultValue?: number
  disabled?: boolean
  onChange: (value: number) => void
  title?: string
  className?: string
  /** Replaces the formatted readout, e.g. with an editable number field. */
  valueSlot?: ReactNode
}): JSX.Element {
  const [number, unit] = format(value)
  const hasDefault = defaultValue !== undefined && Number.isFinite(defaultValue)
  const style = {
    '--strip-value': `${stripPercent(value, min, max)}%`,
    ...(hasDefault ? { '--strip-default': `${stripPercent(defaultValue, min, max)}%` } : {}),
  } as CSSProperties

  return (
    <div
      className={joinClassNames('settings-strip', disabled && 'is-disabled', className)}
      style={style}
      title={title ?? (hasDefault && !disabled ? 'Double-click to reset' : undefined)}
    >
      <span className="settings-strip__fill" aria-hidden="true" />
      {hasDefault ? <span className="settings-strip__default" aria-hidden="true" /> : null}
      <input
        className="settings-strip__input"
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-label={label}
        aria-valuetext={unit ? `${number} ${unit}` : number}
        onChange={(event) => onChange(Number(event.target.value))}
        onDoubleClick={hasDefault && !disabled
          ? () => {
            if (value !== defaultValue) onChange(defaultValue)
          }
          : undefined}
      />
      <span className="settings-strip__label" aria-hidden="true">{label}</span>
      {valueSlot ?? (
        <span className="settings-strip__value" aria-hidden="true">
          <b>{number}</b>
          {unit ? <i>{unit}</i> : null}
        </span>
      )}
    </div>
  )
}

export function ToggleChip({
  label,
  active,
  onClick,
  title,
  disabled,
}: {
  label: string
  active: boolean
  onClick: () => void
  title?: string
  disabled?: boolean
}): JSX.Element {
  return (
    <button
      type="button"
      className={joinClassNames('settings-chip', active && 'is-active')}
      aria-pressed={active}
      title={title}
      disabled={disabled}
      onClick={onClick}
    >
      {label}
    </button>
  )
}

export function ChipRow({ label, children }: { label?: string; children: ReactNode }): JSX.Element {
  return (
    <div className="settings-chip-row" role="group" aria-label={label}>
      {children}
    </div>
  )
}

export function Switch({
  checked,
  onChange,
  label,
  title,
  disabled,
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  label: string
  title?: string
  disabled?: boolean
}): JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={title}
      disabled={disabled}
      className="settings-switch"
      onClick={() => onChange(!checked)}
    >
      <span className="settings-switch__knob" />
    </button>
  )
}

/** A labelled on/off pill, used where a setting stands on its own (bottom bar). */
export function SwitchField({
  label,
  checked,
  onChange,
  title,
  disabled,
}: {
  label: string
  checked: boolean
  onChange: (checked: boolean) => void
  title?: string
  disabled?: boolean
}): JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      title={title}
      disabled={disabled}
      className="settings-switch-field"
      onClick={() => onChange(!checked)}
    >
      <span className="settings-switch-field__label">{label}</span>
      <span className="settings-switch" aria-hidden="true">
        <span className="settings-switch__knob" />
      </span>
    </button>
  )
}

export function SettingsTile({
  title,
  toggle,
  dimmed = false,
  children,
}: {
  title: string
  /** A switch in the tile header that turns the whole group on or off. */
  toggle?: { label: string; checked: boolean; onChange: (checked: boolean) => void; title?: string }
  dimmed?: boolean
  children: ReactNode
}): JSX.Element {
  const titleId = useId()
  return (
    <div className={joinClassNames('settings-tile', dimmed && 'is-dimmed')} role="group" aria-labelledby={titleId}>
      <div className="settings-tile__head">
        <span className="settings-tile__title" id={titleId}>{title}</span>
        {toggle ? <Switch {...toggle} /> : null}
      </div>
      <div className="settings-tile__body">{children}</div>
    </div>
  )
}

export function SettingsAction({
  children,
  quiet = false,
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { quiet?: boolean }): JSX.Element {
  return (
    <button type="button" {...props} className={joinClassNames('settings-action', quiet && 'is-quiet', className)}>
      {children}
    </button>
  )
}

export type StatusTone = 'capturing' | 'connected' | 'connecting' | 'waiting' | 'error' | 'idle'

export function StatusIndicator({
  tone,
  label,
  title,
  className,
}: {
  tone?: StatusTone | null
  label: string
  title?: string
  className?: string
}): JSX.Element {
  return (
    <span className={joinClassNames('settings-status-pill', tone && `is-${tone}`, className)} title={title}>
      {label}
    </span>
  )
}

/* Value formatters for strips. Negative numbers use a true minus sign. */
const minus = (value: number, digits: number): string => `${value < 0 ? '−' : ''}${Math.abs(value).toFixed(digits)}`
const signed = (value: number, digits: number): string => {
  const rounded = Number(value.toFixed(digits))
  return `${rounded > 0 ? '+' : rounded < 0 ? '−' : ''}${Math.abs(value).toFixed(digits)}`
}

export const formatDbPerOctave: StripFormat = (value) => [minus(value, 1), 'dB/oct']
export const formatFraction: StripFormat = (value) => [value.toFixed(2)]
export const formatPixels: StripFormat = (value) => [value.toFixed(1), 'px']
export const formatMultiplier: StripFormat = (value) => [`×${value.toFixed(0)}`]
export const formatContrast: StripFormat = (value) => [value.toFixed(1), '×']
export const formatSeconds: StripFormat = (value) => [value.toFixed(0), 's']
export const formatSignedDb: (digits: number) => StripFormat = (digits) => (value) => [signed(value, digits), 'dB']
export const formatDbfs: StripFormat = (value) => [minus(value, 1), 'dBFS']
export const formatPercent: StripFormat = (value) => [value.toFixed(0), '%']
