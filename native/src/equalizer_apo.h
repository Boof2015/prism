#pragma once

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

namespace Prism::Capture {

// Windows records loopback audio after Equalizer APO has processed it. The code here reads the
// same configuration files as Equalizer APO, works out what they do to one output device, and
// filters the recording so that it matches the audio before the equalizer.
//
// Nothing in this header depends on Windows; see equalizer_apo_monitor.h for finding the
// configuration and following changes to it.

struct EqualizerDevice {
    std::filesystem::path configDirectory;  // the directory that holds config.txt
    std::string name;                       // "connection device {guid}": what Device: lines match
    double sampleRate = 48000.0;
    uint32_t channelCount = 2;
    uint32_t channelMask = 0;               // 0 selects the usual layout for channelCount
    bool preMixInstalled = true;
    bool postMixInstalled = true;
    const std::atomic<bool>* cancelled = nullptr;  // set by another thread to abandon planning

    bool isCancelled() const { return cancelled != nullptr && cancelled->load(); }
};

struct EqualizerUndoPlan {
    struct Filter {
        size_t blockSize = 0;
        size_t length = 0;                  // taps
        std::vector<float> head;            // up to blockSize taps
        std::vector<float> partitions;      // spectra of the following blocks: real parts, then imaginary
    };
    struct Channel {
        uint32_t source = 0;                // the recorded channel that carries this one
        std::shared_ptr<const Filter> filter;  // null when the channel only needs copying
    };

    bool active = false;                    // Equalizer APO changes this device's audio
    std::vector<Channel> channels;          // empty when the recording has to stay as it is
    std::vector<std::string> problems;      // what could not be undone, in words for the interface
    std::string signature;                  // everything the plan was derived from
    bool busy = false;                      // a file was in use; the plan is worth another try
};

// Returns `previous` when a changed file did not change what happens to this device.
std::shared_ptr<const EqualizerUndoPlan> planEqualizerUndo(
    const EqualizerDevice& device, const std::shared_ptr<const EqualizerUndoPlan>& previous = nullptr);

// Applies a plan to interleaved audio without adding latency. process() belongs to one thread;
// setPlan() may be called from any other and crossfades to the new plan.
class EqualizerUndo {
public:
    void configure(uint32_t channelCount, double sampleRate);
    void setPlan(std::shared_ptr<const EqualizerUndoPlan> plan);
    void process(float* interleaved, size_t frames);
    // False while process() would leave the audio alone. Call from the processing thread.
    bool running();

    static size_t blockSizeFor(double sampleRate);

private:
    struct Input {
        std::vector<float> samples;         // the previous block followed by the current one
        std::vector<float> spectra;         // a ring of past block spectra, newest at newest_
    };
    struct Voice {
        std::shared_ptr<const EqualizerUndoPlan> plan;
        std::vector<std::vector<float>> tails;  // per channel: what older blocks add to this one
    };

    void beginPendingPlan();
    void finishBlock();
    void computeTails(Voice& voice);
    void render(const Voice& voice, uint32_t channel, size_t count, float* output) const;

    uint32_t channelCount_ = 0;
    size_t blockSize_ = 0;
    size_t position_ = 0;                   // samples of the current block already received
    size_t ringSize_ = 0;
    size_t newest_ = 0;
    size_t silentBlocks_ = 0;
    bool blockHasSound_ = false;
    std::vector<Input> inputs_;
    Voice current_;
    Voice next_;
    size_t fadePosition_ = 0;
    size_t fadeLength_ = 0;                 // 0 while no crossfade is running
    std::vector<float> rendered_, faded_, sumRe_, sumIm_;
    std::vector<double> scratch_;

    std::mutex pendingMutex_;
    std::shared_ptr<const EqualizerUndoPlan> pending_;
    bool hasPending_ = false;
};

}  // namespace Prism::Capture
