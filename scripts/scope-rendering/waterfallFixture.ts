// Waterfall-only entry point for the paired Electron and WKWebView harness.
import { NativeFrameScheduler } from 'scope-source/plugin-ui/NativeFrameScheduler'
import { Waterfall } from 'scope-source/renderer/visualizers/Waterfall'
import { BridgeWaterfallAnalyzer } from 'scope-source/plugin-ui/BridgeWaterfallAnalyzer'
import { decodeWaterfallFrame } from 'scope-source/plugin-ui/juceBridge'

const host = window as any
const config = host.scopeRunConfig
const rate = 48000
const chunkSize = rate / config.fps
const historySeconds = config.historySeconds ?? 5
const pcm = Float32Array.from({ length: rate }, (_, i) =>
  (0.4 + 0.15 * Math.sin(i * 2 * Math.PI / rate)) *
  (Math.sin(i * 2 * Math.PI * 733 / rate) + 0.2 * Math.cos(i * 2 * Math.PI * 3217 / rate)))
const canvas = document.createElement('canvas')
document.body.appendChild(canvas)
Object.defineProperty(window, 'devicePixelRatio', { value: config.dpr })
function size(width: number, height: number) {
  canvas.width = width * config.dpr
  canvas.height = height * config.dpr
  canvas.style.width = width + 'px'
  canvas.style.height = height + 'px'
}
size(config.width, config.height)
const bridge = config.transport === 'bridge' ? new BridgeWaterfallAnalyzer(() => {}) : null
const analyzer = bridge ?? host.visualizerAPI.waterfall
let frame = 0, samples = 0, visibleRows = 0, playing = true
const scheduler = new NativeFrameScheduler()
let sessionChanged!: () => void
const scope = new Waterfall(canvas, {
  frameScheduler: scheduler,
  dataSource: {
    getSampleRate: () => rate, isPlaying: () => playing,
    subscribeToSessionChanges(fn) {
      sessionChanged = () => fn({ sessionId: 1, sampleRate: rate, channelCount: 2, capturing: true, suspended: !playing, backendKind: null })
      sessionChanged()
      return () => {}
    },
    getPendingWaterfallSamples() {
      const offset = samples % rate
      const chunk = pcm.subarray(offset, offset + chunkSize)
      return [{ left: chunk, right: chunk, sequence: frame + 1 }]
    },
  },
  nativeAnalyzer: {
    retainsFrameSnapshots: analyzer.retainsFrameSnapshots,
    configure: options => analyzer.configure(options),
    reset: () => analyzer.reset(),
    processStereo: (l, r) => analyzer.processStereo(l, r),
    getFrame(ridges, columns) {
      const result = analyzer.getFrame(ridges, columns)
      visibleRows = result.ages.length
      return result
    },
  },
  historySeconds, colorMode: config.colorMode, density: config.density, fftSize: config.fftSize ?? 2048,
})
// Model the plugin's immutable projected slices. The WebView receives full snapshots.
let bank: Float32Array[] = [], frequencies = new Float32Array(0)
function base64(bytes: Uint8Array | Uint8ClampedArray): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384))
  return btoa(binary)
}
const encode = (values: Float32Array) => base64(new Uint8Array(values.buffer, values.byteOffset, values.byteLength))
function bridgePacket(samplePosition = samples) {
  const { revision, columns, ridges } = bridge!.getRequest()
  if (frequencies.length !== columns) {
    frequencies = Float32Array.from({ length: columns }, (_, x) => 10 * 2400 ** (x / (columns - 1)))
    bank = Array.from({ length: 128 }, (_, slice) => Float32Array.from({ length: columns }, (_, x) =>
      -82 + 51 * Math.exp(-((x / columns - 0.35 - 0.09 * Math.sin(slice / 20)) ** 2) * 400) + 6 * Math.sin(x * 0.13 + slice / 19)))
  }
  const audioSeconds = samplePosition / rate, spacing = historySeconds / (ridges - 1)
  const anchor = Math.floor(audioSeconds / spacing) * spacing
  const ticks: number[] = []
  for (let r = 0; r < ridges; r++) {
    if (r === 1 && audioSeconds - anchor < 1 / 60) continue
    const tick = Math.floor((r === 0 ? audioSeconds : anchor - (r - 1) * spacing) * 60 + 1e-8)
    if (tick >= 0 && audioSeconds - tick / 60 <= historySeconds) ticks.push(tick)
  }
  const ages = Float32Array.from(ticks, tick => audioSeconds - tick / 60)
  const levels = new Float32Array(ticks.length * columns)
  ticks.forEach((tick, i) => levels.set(bank[tick % bank.length], i * columns))
  return { columns, audioSeconds, ages: encode(ages), levels: encode(levels), frequencies: encode(frequencies), revision, sampleRate: rate }
}
const replay: ReturnType<typeof bridgePacket>[] = []
function deliver(packet: ReturnType<typeof bridgePacket>) {
  const decoded = decodeWaterfallFrame(packet)
  if (!decoded) throw new Error('Invalid waterfall bridge fixture')
  bridge!.pushFrame(decoded)
}
function tick(sendBridge = true) {
  if (bridge && playing && sendBridge && (!config.holdSnapshot || visibleRows < 2)) {
    const packet = replay.length ? replay[frame % replay.length] : bridgePacket()
    deliver(packet)
  }
  scheduler.dispatchFrame()
  if (playing) { samples += chunkSize; frame++ }
}
function state() {
  if (visibleRows < 2) throw new Error('Waterfall fixture has no populated history')
  return { frames: frame, visibleRows, gpu: [false], glErrors: [0] }
}
function dispose() {
  scope.dispose()
  visibleRows = -1
  scheduler.dispatchFrame()
  if (visibleRows !== -1) throw new Error('Waterfall frame callback leaked')
}
host.scopeFixture = { tick, state, dispose }
host.scopeReady = (async () => {
  await document.fonts.ready
  scope.start()
  tick()
  for (let i = 0; i <= historySeconds; ++i) {
    if (!bridge) analyzer.processStereo(pcm, pcm)
    samples += rate
  }
  tick()
  if (config.mode !== 'visual') {
    // Encoding is host work. In timed WebView trials replay one second of
    // wire packets through the production decoder and the normal bridge.
    if (bridge) for (let i = 0; i < config.fps; i++) replay.push(bridgePacket(samples + i * chunkSize))
    return
  }
  for (let i = 0; i < 12; ++i) tick()
  if (config.transition === 'resize' || config.transition === 'late') {
    const late = bridge && bridgePacket()
    size(config.width - 70, config.height + 20)
    scope.resize()
    tick(false) // Request the new viewport while the old snapshot is still visible.
    if (config.transition === 'late') { deliver(late!); tick(false) }
    else tick()
  } else if (config.transition === 'pause' || config.transition === 'resume') {
    playing = false
    sessionChanged()
    tick()
    if (config.transition === 'resume') { playing = true; sessionChanged(); tick() }
  }
  const rgba = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data
  let ink = 0
  for (let y = 0; y < canvas.height - 30 * config.dpr; y++) {
    for (let x = 45 * config.dpr; x < canvas.width - 15 * config.dpr; x++) {
      if (rgba[(y * canvas.width + x) * 4 + 3]) ink++
    }
  }
  if (ink < 100) throw new Error('Missing waterfall traces inside the plot')
  const result = { ...state(), captures: [{ kind: 'waterfall', width: canvas.width, height: canvas.height,
    rgba: base64(rgba), png: canvas.toDataURL() }] }
  dispose()
  return result
})()
