# Undoing Equalizer APO

[Equalizer APO](https://sourceforge.net/projects/equalizerapo/) runs inside the Windows audio engine, ahead of the point
where WASAPI loopback records. Without further steps Prism therefore shows music plus
headphone or room correction. **Undo EQ** removes the equalizer from the recording, so every
scope, the loudness readings, and rolling capture work with the audio as it was before.

The switch appears under Settings → Audio while Equalizer APO is processing the captured output.
It is on by default and stored with the other audio preferences, not in profiles. `prism-tui`
has the same setting on its General page. Capture without Equalizer APO is unaffected: the
recorded samples are passed on untouched.

## How it works

`equalizer_apo_monitor.cpp` (Windows) checks the output device's effect slots for Equalizer
APO, respects the "disable enhancements" setting, and watches both that key and the
configuration directory. Edits take effect within about a tenth of a second, with a 20 ms
crossfade.

`equalizer_apo.cpp` (portable, no Windows dependency beyond text decoding) does the rest. Its parsing
rules and filter designs follow the source of Equalizer APO, which is free software under the
GPL 2.0 or later:

1. It reads `config.txt` like Equalizer APO: device, stage, and channel selection, includes and
   their scoping, and the formats written by the Configuration Editor, Peace, AutoEq, and
   Room EQ Wizard. Each output channel becomes a route from one input channel through filters.
2. It computes the impulse response of each route with Equalizer APO's own filter designs,
   including the 16384-tap minimum-phase design of `GraphicEQ`.
3. It inverts the magnitude and derives a minimum-phase filter from it. Equalizer filters are
   minimum phase themselves, so this restores the waveform and not just the levels.
4. It applies that filter to every source channel before routing, trim, and metering. The first
   512 taps run in the time domain and the rest as FFT partitions, so no latency is added.

Before a filter is used, the equalizer is combined with it. If the result differs from a single
impulse, or any level between 20 Hz and 20 kHz is off by more than 0.5 dB, the interface says what
is left over.

| Command | Undone |
| --- | --- |
| `Preamp`, `Filter` (peaking and shelving types, `IIR`), `GraphicEQ` | Yes |
| `Convolution` with WAV files | Levels always; timing if the response is minimum phase |
| `Copy` that swaps, duplicates, scales, or inverts channels | Yes |
| `Delay` | Channels are realigned to the latest one |
| `Filter` low-pass, high-pass, band-pass, notch | Up to 60 dB below the loudest band |
| `Filter` all-pass | No, reported as a remaining phase shift |
| `Copy` that mixes channels, `VSTPlugin`, `LoudnessCorrection` | No, reported |
| `If` and inline expressions | Not evaluated; the recording stays as it is and Prism says so |

Windows scales loopback audio by the volume slider on outputs without a hardware volume
control. That is unrelated to the equalizer and remains visible.

## Verification

`npm run test:equalizer-apo-native` runs on every platform. Its fixture,
`test/fixtures/equalizer-apo.json`, holds impulse responses produced by the filter engine of
Equalizer APO 1.4.2; the undo has to turn each of them back into a single impulse with less
than −60 dB left over. The remaining tests cover selection and scoping rules, delays, partial
results, packet sizes, and convolution files.

To record another case, run the `Benchmark.exe` that ships with Equalizer APO on a WAV file
containing one impulse, with the case as the active configuration.

During development the undo was also compared with that engine on 63 configurations at 44.1 to
192 kHz, and end to end on Windows 11: noise at −100 dBFS was played to outputs with and
without Equalizer APO while Prism recorded them. After the undo the recordings matched the
played signal to −95 dB or better. Undoing a typical curve takes about 0.5% of one CPU core at
48 kHz.
