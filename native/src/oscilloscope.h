#pragma once

#include "dsp_utils.h"
#include <vector>
#include <cstdint>
#include <memory>

namespace Visualizer {

struct OscilloscopeResult {
    float triggerIndex;
    int samplesToShow;
    float detectedPitch;
};

// Circular buffer size (same as pulse-visualizer)
constexpr size_t OSCILLOSCOPE_BUFFER_SIZE = 32768;

// Retain raw input and compute the FIR outputs the trigger search actually reads.
class OscilloscopeTriggerHistory {
public:
    OscilloscopeTriggerHistory();
    void tune(float pitch, float sampleRate);
    void push(const float* input, size_t count);
    float sampleAtAge(size_t age); // 1 is the newest sample, OSCILLOSCOPE_BUFFER_SIZE the oldest.
    size_t getDelay() const { return design_->getDelay(); }
    bool entireHistorySilent() const;
    void reset(float sampleRate);

private:
    static constexpr size_t blockSize = 32;
    // Reading the oldest visible block can require two more turns of the FIR delay line.
    static constexpr size_t historyBlocks = (2 * (DSP::FIRFilter::maxOrder + 1) + blockSize - 1) / blockSize;
    static constexpr size_t capacity = OSCILLOSCOPE_BUFFER_SIZE + (historyBlocks + 1) * blockSize;
    static_assert(OSCILLOSCOPE_BUFFER_SIZE % blockSize == 0);

    // A pending range replays from the exact filter state captured at its last tuning.
    struct Block {
        std::shared_ptr<const DSP::FIRFilter> design;
        uint64_t samplesSinceTune = 0;
        size_t begin = 0, end = 0;
    };
    std::vector<float> raw_, filtered_;
    std::vector<Block> blocks_;
    std::shared_ptr<const DSP::FIRFilter> design_;
    DSP::FIRFilter scratch_;
    size_t writePos_ = 0;
    uint64_t samplesSinceTune_ = 0;
    uint64_t silenceStart_ = 0;
    void restore(const DSP::FIRFilter& design, uint64_t samplesSinceTune, size_t position);
    void filterBlock(size_t index);
};

class Oscilloscope {
public:
    Oscilloscope();

    // Configuration
    void setSampleRate(float sampleRate);
    void setPitchLock(bool enabled);
    void setDisplaySamples(int samples);

    // Push samples into circular buffer (continuous capture)
    void pushSamples(const float* samples, size_t count);

    // Process and find trigger point (uses circular buffer)
    OscilloscopeResult process();

    // Legacy: Process snapshot (for backwards compatibility)
    OscilloscopeResult processSnapshot(const float* audioData, size_t length);

    // Get current write position
    size_t getWritePos() const { return writePos_; }

    // Latest unsmoothed detector result. The stable detectedPitch returned by
    // process() remains the value used for pitch-locked triggering.
    float getLatestDetectedPitch() const { return latestDetectedPitch_; }

    // Get samples from circular buffer (for rendering)
    void getSamples(float* output, size_t startPos, size_t count) const;

    // Get samples with sub-sample interpolation (preserves trigger precision)
    void getSamplesInterpolated(float* output, float startPos, size_t count) const;

    // Reset state
    void reset();

private:
    float sampleRate_;
    bool pitchLock_;
    int displaySamples_;

    size_t writePos_;

    // Linear-phase FIR bandpass filter for stable trigger detection
    OscilloscopeTriggerHistory triggerHistory_;
    float lastFilterPitch_;  // Track pitch for filter redesign

    // High shelf filter to reduce HF before pitch detection
    DSP::BiquadFilter pitchAnalysisShelf_;

    // Display filtering (high shelf + steep lowpass)
    DSP::BiquadFilter displayShelf_;      // High shelf for display
    DSP::BiquadFilter displayLowpass1_;   // First stage of cascaded lowpass
    DSP::BiquadFilter displayLowpass2_;   // Second stage (4th order total = 24dB/oct)
    std::vector<float> displayBuffer_;    // Lowpass filtered samples for tracking
    std::vector<float> visualBuffer_;     // Visual-only samples (display shelf applied)

    // Pitch detection lowpass (after existing high shelf)
    DSP::BiquadFilter pitchLowpass1_;     // First stage
    DSP::BiquadFilter pitchLowpass2_;     // Second stage

    float lastTrigger_;
    float smoothedPitch_;
    float latestDetectedPitch_;
    int pitchSamplesProcessed_;  // Track samples for adaptive smoothing

    // Internal helpers
    float triggerSample(size_t position);
    float findTriggerBackwards(size_t target, size_t range);
};

} // namespace Visualizer
