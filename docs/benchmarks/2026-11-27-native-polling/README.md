# Native capture polling on macOS

**Retain polling in Prism 0.5.0.** Notifications eliminated empty drains, reduced whole-app idle wakeups and improved typical capture-to-presentation latency. Under renderer contention at display-sync, the three paired changes in Spectrum presentation P99 were **+0.25, +1.26 and −0.97 ms**. The one-sided 95% upper bound including software clock uncertainty was **+2.56 ms**. That leaves room for a slowdown larger than the agreed 0.5 ms limit.

## Active audio on the default rack

CPU is milliseconds of CPU time per elapsed second, summed across Prism processes. Wakeups are OS-reported idle wakeups per second. Each latency triplet gives the median, P95 and P99 in milliseconds. Each figure is the median of three runs. For each latency percentile, the table uses the slowest of the four scopes within each run.

| Frame target | Transport | Whole-app CPU | Idle wakeups/s | Capture to draw | Capture to reported presentation |
| --- | --- | ---: | ---: | ---: | ---: |
| display-sync | Polling | 480.7 | 520 | 7.12 / 11.77 / 12.89 | 25.50 / 30.25 / 33.56 |
| display-sync | Notification | 484.6 | 349 | 5.24 / 9.02 / 9.82 | 23.57 / 27.28 / 28.78 |
| 60 | Polling | 338.8 | 478 | 12.27 / 21.10 / 26.72 | 30.06 / 41.75 / 45.16 |
| 60 | Notification | 339.4 | 328 | 10.52 / 20.11 / 25.63 | 28.18 / 39.23 / 42.88 |

In active audio, polling made 106–119 empty drains/s. Time inside those empty calls totaled 1.5–3.0 ms/s of elapsed renderer time. Notifications recorded zero empty drains in these runs. Across the active and digital-silence pairs at both targets, notifications reduced idle wakeups by 30.1–35.3%. Whole-app CPU showed no repeatable 5% saving. In the three display-sync active pairs CPU was 0.6–2.7% higher with notifications.

## Tail latency and delivery

The table reports capture-to-presentation P99 in milliseconds for every workload. The acceptance check compared each scope within each pair. It used a one-sided t bound on the three run-level differences and added the largest combined software clock allowance from the pair. Individual runs had ±0.21–0.28 ms software uncertainty. Chromium’s macOS presentation estimate carries additional unquantified error.

| Workload | Display-sync polling | Display-sync notification | 60 target polling | 60 target notification |
| --- | ---: | ---: | ---: | ---: |
| Active audio | 33.56 | 28.78 | 45.16 | 42.88 |
| Digital silence | 32.58 | 32.93 | 45.71 | 43.18 |
| Playback stop and resume | 31.66 | 29.68 | 46.04 | 43.14 |
| Renderer contention | 35.07 | 35.31 | 46.00 | 43.53 |
| Window hide and restore | 32.86 | 32.67 | 45.10 | 42.83 |

- The accepted runs recorded **90,203 chunks and 46,183,936 stereo sample frames**. Both transports had zero sequence gaps, native overwrites, router overwrites, over-period callbacks and OS-reported CoreAudio overloads. The maximum queue depths observed before a drain were 2 chunks for polling and 4 for notifications.
- Active-audio P95 delivery jitter ranged from 3.64–4.39 ms with polling and 0.82–1.52 ms with notifications. In untraced runs the native callback P99 upper-bin values were 19–25 µs and 24–34 µs, respectively.
- After playback resumed, the first fresh non-silent chunk reached reported presentation in 23.10–48.60 ms with polling and 21.13–33.37 ms with notifications across targets and repeats, using the slowest scope in each run. Individual first-frame times for playback resume and window restore are in the results.
- Exact Chromium frame links covered 83,876 of 84,284 eligible visible chunk/scope records. The 408 unlinked records occurred at the 60 FPS target under contention, with 176 for polling and 232 for notifications. Their presentation latency is unknown. At display-sync every eligible record was linked. These endpoints use Chromium’s macOS presentation estimate. Physical scanout and pixel response were outside the measurement.

## Measurement and reproduction

Tested commit `ce76918` on an Apple M5 Pro, macOS 26.5.1, Electron 40.8.3, built-in speakers and 48 kHz stereo capture. The 1200 × 360 window used a 120 Hz display and the Spectrum, Oscilloscope, Vectorscope and VU rack. Active-audio cadence was approximately 120 FPS at display-sync and 53–58 FPS at the 60 target. The benchmark used isolated settings, AC power and a thermal cooldown.

The initial attribution experiment used 16 control runs. Both control arms delivered real audio on animation frames. Adding an empty native drain timer raised whole-app idle wakeups by 58–83/s in all four 60-target pairs, which justified testing the notification prototype. The prototype signals a preallocated Mach semaphore from the CoreAudio callback. A helper posts a coalesced renderer callback and the existing queue still drains up to 32 chunks at a time.

The comparison used three alternating-order pairs per workload and target, with 12-second untraced and separate four-second traced measurements. Both arms used the same addon, renderer and three-second session warmup. CPU and wakeup results use the untraced measurements. One 60-target polling silence trial captured 35 nonzero chunks. Both arms were repeated, and the excluded originals are identified in the data. The earlier standalone baseline exposed a missing silence-draw marker. The paired build counts Spectrum’s grid draw during silence.

The trace analysis checks animation and compositor IDs. A forked compositor report must link the originating fully presented frame and the presentation-side reporter through the same exact 64-bit display ID, layer-tree host and presentation timestamp. Hidden-window frames are excluded from visible presentation statistics. Electron reported the document visible during the physical window hide on this setup. A unit test exercises the hidden-document backoff.

The native lifecycle check verified a 64-chunk backlog and sample identity across two passes with a live renderer reload, restart and unavailable-source recovery. This Mac had one physical output. Successful switching between two device IDs was covered with a renderer test double. Windows, Linux and device-input transports were outside the experiment.

The archive contains the benchmark-only implementation, probes, analysis, and tests. Apply it to a separate checkout of the measured commit. The data includes per-run, per-scope distributions, presentation coverage, validity checks, and the SHA-256 hashes for the measured and archived source patches. Post-run changes cover result analysis, test coverage, and selecting replacement trials. The native addon and capture, routing, and draw paths used for the paired runs match the archive. [Study patch](study.patch) · [Per-run results](results.json)

```sh
git worktree add --detach ../prism-poll-study ce76918
git -C ../prism-poll-study apply "$PWD/docs/benchmarks/2026-11-27-native-polling/study.patch"
cd ../prism-poll-study
npm ci
npm run typecheck
npm run test:latency
npm run bench:latency -- --paired --output benchmark-results/paired
npm run bench:latency:report -- benchmark-results/paired
node scripts/benchmark/compare.mjs benchmark-results/paired
```
