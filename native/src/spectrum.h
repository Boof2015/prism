#pragma once

#include "dsp_utils.h"
#include "reference_analysis.h"
#include <vector>
#include <memory>

namespace Visualizer {

class Spectrum {
public:
    explicit Spectrum(size_t fftSize = 2048);

    // Configuration
    void setFFTSize(size_t size);
    size_t getFFTSize() const { return fftSize_; }
    void setSampleRate(float sampleRate);
    // Changing outputs starts a fresh history. Reference analysis always uses all outputs.
    void setAnalysisOutputs(bool sideLine, bool channelMax);
    void setReferenceEnabled(bool enabled);
    bool isReferenceEnabled() const { return referenceEnabled_; }
    double getReferenceMeanSquare() const { return referenceLive_ ? referenceLive_->meanSquare() : 0; }
    double getReferenceSeconds() const { return referenceLive_ ? referenceLive_->seconds() : 0; }
    void setSmoothing(float smoothing); // 0.0 - 1.0

    // Feed new samples into the rolling history and update the latest magnitudes.
    void pushSamples(const float* input, size_t length);
    void pushStereoSamples(const float* left, const float* right, size_t length);

    // Initial/reset magnitudes are placeholders until audio has been processed.
    bool hasSpectrumData() const { return bufferedSamples_ > 0; }

    // Read the latest raw clamped dB magnitudes without mutating analyzer state.
    const std::vector<float>& getRawMagnitudes() const { return rawMagnitudes_; }

    // Read the latest smoothed magnitudes without mutating analyzer state.
    const std::vector<float>& getMagnitudes() const { return smoothedMagnitudes_; }
    const std::vector<float>& getSideMagnitudes() const { return sideSmoothedMagnitudes_; }
    const std::vector<float>& getChannelMaxMagnitudes() const { return channelMaxMagnitudes_; }

    // Process audio and get spectrum data
    // Returns magnitude data (size = fftSize / 2)
    const std::vector<float>& process(const float* audioData, size_t length);

    // Get frequency for a given bin
    float binToFrequency(int bin) const;

    // Reset state
    void reset();

private:
    bool sideLineEnabled_ = true;
    bool channelMaxEnabled_ = true;
    bool needsSideSpectrum() const { return referenceEnabled_ || sideLineEnabled_ || channelMaxEnabled_; }
    bool referenceEnabled_ = false;
    bool processingReference_ = false;
    bool referenceSmoothingPrimed_ = false;
    size_t referenceSignalSamples_ = 0;
    std::unique_ptr<ReferenceLiveState> referenceLive_;
    size_t fftSize_;
    float sampleRate_;
    float smoothing_;

    std::unique_ptr<DSP::FFT> fft_;
    std::vector<float> historyBuffer_;
    std::vector<float> sideHistoryBuffer_;
    std::vector<float> hannWindow_;
    std::vector<float> windowedInput_;
    std::vector<std::complex<float>> midSpectrum_;
    std::vector<std::complex<float>> sideSpectrum_;
    std::vector<float> rawMagnitudes_;
    std::vector<float> smoothedMagnitudes_;
    std::vector<float> sideSmoothedMagnitudes_;
    std::vector<float> leftSmoothedMagnitudes_;
    std::vector<float> rightSmoothedMagnitudes_;
    std::vector<float> channelMaxMagnitudes_;
    size_t bufferedSamples_;

    void rebuildHannWindow();
    void applyWindow(const std::vector<float>& input);
    void pushHistory(std::vector<float>& history, const float* input, size_t length);
    void pushZeroHistory(std::vector<float>& history, size_t length);
    float magnitudeToDb(float magnitude, float correctionDb) const;
    void updateSmoothedMagnitude(float db, float& smoothedMagnitude);
    void updateMagnitudes();
};

} // namespace Visualizer
