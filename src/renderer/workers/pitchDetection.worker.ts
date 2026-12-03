import type { PitchSettings } from '../../types/moduleInstance'

interface Peak { hz: number; power: number }
interface Request { id: number; ownerId?: number; samples: Float32Array; sampleRate: number; settings: PitchSettings; allowUpper?: boolean }
interface Candidate extends Peak { score: number }
const ridgeHistory = new Map<number, { last: Candidate[]; before: Candidate[] }>()

function spectrum(samples: Float32Array): Float64Array {
  const size = 2 ** Math.floor(Math.log2(samples.length))
  const real = new Float64Array(size)
  const imaginary = new Float64Array(size)
  let mean = 0
  for (let i = 0; i < size; i += 1) mean += samples[i]!
  mean /= size
  for (let i = 0; i < size; i += 1) real[i] = (samples[i]! - mean) * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (size - 1)))
  for (let i = 1, j = 0; i < size; i += 1) {
    let bit = size >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) [real[i], real[j]] = [real[j]!, real[i]!]
  }
  for (let length = 2; length <= size; length <<= 1) {
    const angle = -2 * Math.PI / length
    const stepR = Math.cos(angle), stepI = Math.sin(angle)
    for (let start = 0; start < size; start += length) {
      let wr = 1, wi = 0
      for (let offset = 0; offset < length / 2; offset += 1) {
        const even = start + offset, odd = even + length / 2
        const tr = wr * real[odd]! - wi * imaginary[odd]!
        const ti = wr * imaginary[odd]! + wi * real[odd]!
        real[odd] = real[even]! - tr; imaginary[odd] = imaginary[even]! - ti
        real[even] += tr; imaginary[even] += ti
        const nextWr = wr * stepR - wi * stepI
        wi = wr * stepI + wi * stepR; wr = nextWr
      }
    }
  }
  const magnitudes = new Float64Array(size / 2)
  for (let i = 0; i < magnitudes.length; i += 1) magnitudes[i] = Math.hypot(real[i]!, imaginary[i]!) / size
  return magnitudes
}

function findPeaks(samples: Float32Array, sampleRate: number): Candidate[] {
  const magnitudes = spectrum(samples)
  const binHz = sampleRate / (magnitudes.length * 2)
  const first = Math.max(2, Math.floor(20 / binHz))
  const last = Math.min(magnitudes.length - 2, Math.floor(3000 / binHz))
  const candidates: Candidate[] = []
  for (let i = first; i <= last; i += 1) {
    const amplitude = magnitudes[i]!
    if (amplitude < (i * binHz < 125 ? 0.00005 : 0.0003) || amplitude <= magnitudes[i - 1]! || amplitude < magnitudes[i + 1]!) continue
    const floor = Math.max(magnitudes[Math.max(1, i - 4)]!, magnitudes[Math.min(magnitudes.length - 1, i + 4)]!, 0.0001)
    const prominence = amplitude / floor
    if (prominence < (i * binHz < 125 ? 1.1 : 1.4)) continue
    const left = magnitudes[i - 1]!, right = magnitudes[i + 1]!
    const denominator = left - 2 * amplitude + right
    const offset = denominator === 0 ? 0 : Math.max(-0.5, Math.min(0.5, 0.5 * (left - right) / denominator))
    const hz = (i + offset) * binHz
    const harmonic = (multiple: number): number => {
      const index = Math.round(hz * multiple / binHz)
      return index < magnitudes.length - 1 ? Math.max(magnitudes[index - 1]!, magnitudes[index]!, magnitudes[index + 1]!) : 0
    }
    const score = amplitude * Math.min(3, Math.sqrt(prominence)) + harmonic(2) * 0.22 + harmonic(3) * 0.1
    if (hz >= 20) candidates.push({ hz, power: amplitude, score })
  }
  return candidates
}

function findSubBass(samples: Float32Array, sampleRate: number): Candidate | undefined {
  if (samples.length < 4096) return undefined
  const windowed = new Float32Array(samples.length)
  for (let i = 0; i < samples.length; i += 1) windowed[i] = samples[i]! * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (samples.length - 1)))
  let best: Candidate | undefined
  for (let hz = 20; hz <= 35; hz += 1) {
    const coefficient = 2 * Math.cos(2 * Math.PI * hz / sampleRate)
    let previous = 0, beforePrevious = 0
    for (const sample of windowed) {
      const next = sample + coefficient * previous - beforePrevious
      beforePrevious = previous; previous = next
    }
    const amplitude = Math.sqrt(Math.max(0, previous * previous + beforePrevious * beforePrevious - coefficient * previous * beforePrevious)) / samples.length
    if (!best || amplitude > best.power) best = { hz, power: amplitude, score: amplitude }
  }
  return best && best.power > 0.001 ? best : undefined
}

function rankFundamentals(candidates: Candidate[]): Candidate[] {
  const match = (hz: number): Candidate | undefined => candidates.find((peak) => Math.abs(peak.hz / hz - 1) < 0.025)
  const fundamentals = candidates.flatMap((peak) => [peak.hz, peak.hz / 2, peak.hz / 3])
  return fundamentals.map((hz) => {
    const fundamental = match(hz)
    const second = match(hz * 2)
    const third = match(hz * 3)
    const fourth = match(hz * 4)
    // Two unrelated notes can look like the second and third harmonics of a
    // nonexistent lower note. Require another partial before inferring it.
    if (!fundamental && !(second && third && fourth)) return null
    const support = [fundamental, second, third, fourth].filter(Boolean).length
    const score = (fundamental?.score ?? 0) * 1.2 + (second?.score ?? 0) * 0.9 +
      (third?.score ?? 0) * 1.3 + (fourth?.score ?? 0) * 0.3
    return { hz: fundamental?.hz ?? hz, power: fundamental?.power ?? Math.min(second!.power, third!.power), score: score * (support >= 3 ? 1.35 : 1) }
  }).filter((item): item is Candidate => item !== null)
}

function detect({ samples, sampleRate, settings, ownerId, allowUpper = true }: Request): Array<Peak | undefined> {
  if (samples.length < 2048 || sampleRate <= 0) return []
  const lowCandidates = findPeaks(samples, sampleRate)
  const subBass = findSubBass(samples, sampleRate)
  if (subBass && !lowCandidates.some((candidate) => candidate.hz >= 20 && candidate.hz <= 35)) lowCandidates.push(subBass)
  const highCandidates = findPeaks(samples.subarray(Math.max(0, samples.length - 4096)), sampleRate)
  const lowRanked = rankFundamentals(lowCandidates)
  const highRanked = rankFundamentals(highCandidates)
  const ranked = [...lowRanked.filter((peak) => peak.hz < 180), ...highRanked.filter((peak) => peak.hz >= 180)]
  const previous = ownerId === undefined ? undefined : ridgeHistory.get(ownerId)
  const ridgeWeight = (candidate: Candidate): number => {
    if (!previous) return 1
    const nearby = previous.last.find((peak) => Math.abs(12 * Math.log2(candidate.hz / peak.hz)) < 3)
    if (!nearby) return 1
    const earlier = previous.before.find((peak) => Math.abs(12 * Math.log2(nearby.hz / peak.hz)) < 3)
    const predicted = earlier ? nearby.hz * nearby.hz / earlier.hz : nearby.hz
    const distance = Math.abs(12 * Math.log2(candidate.hz / predicted))
    return 1 + 0.2 + (distance < 2 ? 0.12 * (1 - distance / 2) : 0)
  }
  if (ownerId !== undefined) {
    ridgeHistory.set(ownerId, {
      last: ranked.filter((peak) => peak.hz >= 20 && peak.hz <= 500).sort((a, b) => b.score - a.score).slice(0, 24),
      before: previous?.last ?? [],
    })
  }
  const target = settings.secondaryTargetHz
  const bandPriority = (hz: number): number => hz < 100 ? 1.8 : hz >= 300 ? 1.35 : 1
  const weight = (candidate: Candidate): number => candidate.score * ridgeWeight(candidate) * bandPriority(candidate.hz)
  const select = (candidates: Candidate[], minHz: number, maxHz: number, score = weight): Peak | undefined => {
    const best = candidates.filter((candidate) => candidate.hz >= minHz && candidate.hz <= maxHz && Number.isFinite(candidate.score))
      .sort((a, b) => score(b) - score(a))[0]
    return best && { hz: best.hz, power: best.power }
  }
  if (settings.fullMode) {
    const bassTarget = Math.min(125, target)
    const bass = select(ranked, settings.mode === 'semi-auto' ? Math.max(20, bassTarget * 0.7) : 20,
      settings.mode === 'semi-auto' ? Math.min(125, bassTarget * 1.4) : 125)
    const middle = select(highRanked, 200, 750, (candidate) => candidate.score)
    const high = select(highCandidates, settings.mode === 'semi-auto' ? Math.max(750, settings.primaryTargetHz * 0.8) : 750,
      settings.mode === 'semi-auto' ? Math.min(3000, settings.primaryTargetHz * 1.25) : 3000,
      (candidate) => candidate.score * (candidate.hz >= 2000 ? 0.6 : 1))
    return [bass, middle, high]
  }
  const best = select(ranked.filter((candidate) => (allowUpper || candidate.hz < 300) &&
    (settings.mode !== 'semi-auto' || (candidate.hz >= target * 0.7 && candidate.hz <= target * 1.4))), 20, 500)
  return [best]
}

self.onmessage = (event: MessageEvent<Request | { resetOwnerId: number }>): void => {
  if ('resetOwnerId' in event.data) {
    ridgeHistory.delete(event.data.resetOwnerId)
    return
  }
  self.postMessage({ id: event.data.id, peaks: detect(event.data) })
}
