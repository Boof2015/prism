#define _USE_MATH_DEFINES
#include "spectrum.h"
#include <cmath>
#include <algorithm>
#include <cstring>

namespace Visualizer {

Spectrum::Spectrum(size_t fftSize)
    : fftSize_(fftSize)
    , sampleRate_(44100.0f)
    , smoothing_(0.9f)
    , bufferedSamples_(0) {
    fft_ = std::make_unique<DSP::FFT>(fftSize);
    rebuildHannWindow();
    historyBuffer_.resize(fftSize, 0.0f);
    sideHistoryBuffer_.resize(fftSize, 0.0f);
    windowedInput_.resize(fftSize);
    midSpectrum_.resize(fftSize);
    sideSpectrum_.resize(fftSize);
    rawMagnitudes_.resize(fftSize / 2, -100.0f);
    // Initialize to silence (-100.0f dB)
    smoothedMagnitudes_.resize(fftSize / 2, -100.0f);
    sideSmoothedMagnitudes_.resize(fftSize / 2, -100.0f);
    leftSmoothedMagnitudes_.resize(fftSize / 2, -100.0f);
    rightSmoothedMagnitudes_.resize(fftSize / 2, -100.0f);
    channelMaxMagnitudes_.resize(fftSize / 2, -100.0f);
}

void Spectrum::setFFTSize(size_t size) {
    if (size != fftSize_) {
        const float silenceDb = referenceEnabled_ ? -120.0f : -100.0f;
        fftSize_ = size;
        fft_ = std::make_unique<DSP::FFT>(size);
        rebuildHannWindow();
        historyBuffer_.assign(size, 0.0f);
        sideHistoryBuffer_.assign(size, 0.0f);
        windowedInput_.resize(size);
        midSpectrum_.resize(size);
        sideSpectrum_.resize(size);
        rawMagnitudes_.assign(size / 2, silenceDb);
        // Initialize to silence (-100.0f dB)
        smoothedMagnitudes_.assign(size / 2, silenceDb);
        sideSmoothedMagnitudes_.assign(size / 2, silenceDb);
        leftSmoothedMagnitudes_.assign(size / 2, silenceDb);
        rightSmoothedMagnitudes_.assign(size / 2, silenceDb);
        channelMaxMagnitudes_.assign(size / 2, silenceDb);
        bufferedSamples_ = 0;
        referenceSmoothingPrimed_ = false;
        referenceSignalSamples_ = 0;
    }
}

void Spectrum::setSampleRate(float sampleRate) {
    if (sampleRate_ == sampleRate) return;
    sampleRate_ = sampleRate;
    if (referenceEnabled_) reset();
}

void Spectrum::setReferenceEnabled(bool enabled) {
    if (referenceEnabled_ == enabled) return;
    referenceEnabled_ = enabled;
    reset();
}

void Spectrum::setAnalysisOutputs(bool sideLine, bool channelMax) {
    if (sideLineEnabled_ == sideLine && channelMaxEnabled_ == channelMax) return;
    sideLineEnabled_ = sideLine;
    channelMaxEnabled_ = channelMax;
    reset();
}

void Spectrum::setSmoothing(float smoothing) {
    smoothing_ = std::clamp(smoothing, 0.0f, 0.99f);
}

void Spectrum::rebuildHannWindow() {
    hannWindow_.assign(fftSize_, 1.0f);
    if (fftSize_ <= 1) return;

    for (size_t i = 0; i < fftSize_; ++i) {
        hannWindow_[i] = 0.5f * (1.0f - cosf(2.0f * M_PI * i / (fftSize_ - 1)));
    }
}

void Spectrum::applyWindow(const std::vector<float>& input) {
    for (size_t i = 0; i < fftSize_; ++i) {
        windowedInput_[i] = input[i] * hannWindow_[i];
    }
}

void Spectrum::pushHistory(std::vector<float>& history, const float* input, size_t length) {
    if (length == 0 || fftSize_ == 0) {
        return;
    }

    // Keep only the most recent fftSize_ samples.
    if (length >= fftSize_) {
        std::memcpy(history.data(), input + (length - fftSize_), fftSize_ * sizeof(float));
        return;
    }

    const size_t keep = fftSize_ - length;
    std::move(history.begin() + length, history.end(), history.begin());
    std::memcpy(history.data() + keep, input, length * sizeof(float));
}

void Spectrum::pushZeroHistory(std::vector<float>& history, size_t length) {
    if (length == 0 || fftSize_ == 0) {
        return;
    }

    if (length >= fftSize_) {
        std::fill(history.begin(), history.end(), 0.0f);
        return;
    }

    const size_t keep = fftSize_ - length;
    std::move(history.begin() + length, history.end(), history.begin());
    std::fill(history.begin() + keep, history.end(), 0.0f);
}

float Spectrum::magnitudeToDb(float magnitude, float correctionDb) const {
    const float db = 20.0f * log10f(std::max(magnitude, 1e-10f)) + correctionDb;
    return std::clamp(db, -120.0f, 12.0f);
}

void Spectrum::updateSmoothedMagnitude(float db, float& smoothedMagnitude) {
    if (bufferedSamples_ < fftSize_ || (referenceEnabled_ && !referenceSmoothingPrimed_)) {
        smoothedMagnitude = db;
    } else if (referenceEnabled_) {
        // The imported curve averages linear power. Averaging live dB instead
        // heavily weights quiet frames and biases comparisons below zero.
        const float power = smoothing_ * std::pow(10.0f, smoothedMagnitude / 10.0f)
            + (1.0f - smoothing_) * std::pow(10.0f, db / 10.0f);
        smoothedMagnitude = 10.0f * std::log10(std::max(1e-12f, power));
    } else {
        smoothedMagnitude = smoothing_ * smoothedMagnitude + (1.0f - smoothing_) * db;
    }
    if (!std::isfinite(smoothedMagnitude)) {
        smoothedMagnitude = -100.0f;
    }
}

void Spectrum::updateMagnitudes() {
    if (historyBuffer_.empty() || rawMagnitudes_.empty()) {
        return;
    }

    if (referenceEnabled_) {
        // Do not compare a zero-padded startup window with a recorded track.
        // Prime from the first complete signal window, including after silence.
        if (referenceSignalSamples_ < fftSize_) {
            std::fill(rawMagnitudes_.begin(), rawMagnitudes_.end(), -120.0f);
            std::fill(smoothedMagnitudes_.begin(), smoothedMagnitudes_.end(), -120.0f);
            std::fill(sideSmoothedMagnitudes_.begin(), sideSmoothedMagnitudes_.end(), -120.0f);
            std::fill(channelMaxMagnitudes_.begin(), channelMaxMagnitudes_.end(), -120.0f);
            return;
        }
        double energy = 0;
        for (size_t i = 0; i < fftSize_; ++i)
            energy += static_cast<double>(historyBuffer_[i]) * historyBuffer_[i]
                + static_cast<double>(sideHistoryBuffer_[i]) * sideHistoryBuffer_[i];
        if (energy / fftSize_ <= 1e-16) {
            referenceSignalSamples_ = 0;
            referenceSmoothingPrimed_ = false;
        }
    }

    applyWindow(historyBuffer_);
    fft_->forward(windowedInput_.data(), midSpectrum_.data());
    if (needsSideSpectrum()) {
        applyWindow(sideHistoryBuffer_);
        fft_->forward(windowedInput_.data(), sideSpectrum_.data());
    }

    const float scale = 2.0f / static_cast<float>(fftSize_);
    const float coherentGain = fftSize_ > 1
        ? static_cast<float>(fftSize_ - 1) / (2.0f * static_cast<float>(fftSize_))
        : 1.0f;
    const float correctionDb = -20.0f * log10f(coherentGain);
    for (size_t i = 0; i < rawMagnitudes_.size(); i++) {
        const float midDb = magnitudeToDb(std::abs(midSpectrum_[i]) * scale, correctionDb);
        rawMagnitudes_[i] = midDb;
        updateSmoothedMagnitude(midDb, smoothedMagnitudes_[i]);
    }
    if (sideLineEnabled_ || referenceEnabled_) {
        for (size_t i = 0; i < sideSmoothedMagnitudes_.size(); i++) {
            const float sideDb = magnitudeToDb(std::abs(sideSpectrum_[i]) * scale, correctionDb);
            updateSmoothedMagnitude(sideDb, sideSmoothedMagnitudes_[i]);
        }
    }
    if (channelMaxEnabled_ || referenceEnabled_) {
        for (size_t i = 0; i < channelMaxMagnitudes_.size(); i++) {
            const auto mid = midSpectrum_[i];
            const auto side = sideSpectrum_[i];
            const float leftDb = magnitudeToDb(std::abs(mid + side) * scale, correctionDb);
            const float rightDb = magnitudeToDb(std::abs(mid - side) * scale, correctionDb);
            updateSmoothedMagnitude(leftDb, leftSmoothedMagnitudes_[i]);
            updateSmoothedMagnitude(rightDb, rightSmoothedMagnitudes_[i]);
            channelMaxMagnitudes_[i] = std::max(leftSmoothedMagnitudes_[i], rightSmoothedMagnitudes_[i]);
        }
    }
    if (referenceEnabled_) referenceSmoothingPrimed_ = referenceSignalSamples_ >= fftSize_;
}

void Spectrum::pushSamples(const float* input, size_t length) {
    if (referenceEnabled_ && !processingReference_ && input && length) {
        pushStereoSamples(input, input, length);
        return;
    }
    if (input != nullptr && length > 0) {
        pushHistory(historyBuffer_, input, length);
        if (needsSideSpectrum()) pushZeroHistory(sideHistoryBuffer_, length);
        bufferedSamples_ = length >= fftSize_ ? fftSize_ : std::min(fftSize_, bufferedSamples_ + length);
        updateMagnitudes();
        return;
    }
    updateMagnitudes();
}

void Spectrum::pushStereoSamples(const float* left, const float* right, size_t length) {
    if (referenceEnabled_ && !processingReference_ && left && length) {
        if (!referenceLive_) referenceLive_ = std::make_unique<ReferenceLiveState>(sampleRate_);
        referenceLive_->push(left, right, length, [this](const float* l, const float* r, size_t n) {
            processingReference_ = true;
            const size_t hop = std::max<size_t>(1, fftSize_ / 4);
            while (n) {
                const auto count = std::min(n, hop);
                pushStereoSamples(l, r, count);
                l += count; r += count; n -= count;
            }
            processingReference_ = false;
        });
        return;
    }
    if (left != nullptr && right != nullptr && length > 0 && fftSize_ > 0) {
        if (referenceEnabled_) {
            const bool hasSignal = referenceSignalSamples_ > 0
                || std::any_of(left, left + length, [](float value) { return std::abs(value) > 1e-8f; })
                || std::any_of(right, right + length, [](float value) { return std::abs(value) > 1e-8f; });
            if (hasSignal) referenceSignalSamples_ = std::min(fftSize_, referenceSignalSamples_ + length);
        }
        const bool needSide = needsSideSpectrum();
        const size_t count = std::min(length, fftSize_);
        const size_t keep = fftSize_ - count;
        if (keep > 0) {
            std::move(historyBuffer_.begin() + count, historyBuffer_.end(), historyBuffer_.begin());
            if (needSide) std::move(sideHistoryBuffer_.begin() + count, sideHistoryBuffer_.end(), sideHistoryBuffer_.begin());
        }
        const size_t start = length - count;
        for (size_t i = 0; i < count; i++) {
            const float leftValue = left[start + i];
            const float rightValue = right[start + i];
            historyBuffer_[keep + i] = (leftValue + rightValue) * 0.5f;
            if (needSide) sideHistoryBuffer_[keep + i] = (leftValue - rightValue) * 0.5f;
        }
        bufferedSamples_ = std::min(fftSize_, bufferedSamples_ + count);
    }
    updateMagnitudes();
}

const std::vector<float>& Spectrum::process(const float* audioData, size_t length) {
    pushSamples(audioData, length);
    return smoothedMagnitudes_;
}

float Spectrum::binToFrequency(int bin) const {
    return bin * (referenceEnabled_ ? referenceSampleRate : sampleRate_) / fftSize_;
}

void Spectrum::reset() {
    referenceLive_.reset();
    referenceSmoothingPrimed_ = false;
    referenceSignalSamples_ = 0;
    std::fill(historyBuffer_.begin(), historyBuffer_.end(), 0.0f);
    std::fill(sideHistoryBuffer_.begin(), sideHistoryBuffer_.end(), 0.0f);
    const float silenceDb = referenceEnabled_ ? -120.0f : -100.0f;
    std::fill(rawMagnitudes_.begin(), rawMagnitudes_.end(), silenceDb);
    std::fill(smoothedMagnitudes_.begin(), smoothedMagnitudes_.end(), silenceDb);
    std::fill(sideSmoothedMagnitudes_.begin(), sideSmoothedMagnitudes_.end(), silenceDb);
    std::fill(leftSmoothedMagnitudes_.begin(), leftSmoothedMagnitudes_.end(), silenceDb);
    std::fill(rightSmoothedMagnitudes_.begin(), rightSmoothedMagnitudes_.end(), silenceDb);
    std::fill(channelMaxMagnitudes_.begin(), channelMaxMagnitudes_.end(), silenceDb);
    bufferedSamples_ = 0;
}

} // namespace Visualizer
