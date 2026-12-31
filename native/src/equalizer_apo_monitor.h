#pragma once

#include "equalizer_apo.h"
#include "system_audio_capture.h"

#include <atomic>
#include <memory>
#include <mutex>
#include <string>
#include <thread>

struct IMMDevice;

namespace Prism::Capture {

// Finds out whether Equalizer APO processes an output device and keeps an EqualizerUndo in step
// with its configuration files while that device is being recorded.
class EqualizerApoMonitor {
public:
    explicit EqualizerApoMonitor(EqualizerUndo& undo) : undo_(undo) {}
    ~EqualizerApoMonitor() { stop(); }

    void start(IMMDevice* device, double sampleRate, uint32_t channelCount, uint32_t channelMask);
    void stop();
    void setEnabled(bool enabled);
    EqualizerStatus status() const;
    uint64_t revision() const;

private:
    struct Target;
    void run(std::unique_ptr<Target> target);
    void publish(const EqualizerUndoPlan& plan, bool enabled);

    EqualizerUndo& undo_;
    std::thread thread_;
    void* stopEvent_ = nullptr;
    void* changedEvent_ = nullptr;
    std::atomic<bool> stopping_{false};
    mutable std::mutex mutex_;
    bool enabled_ = true;
    EqualizerStatus status_;
};

}  // namespace Prism::Capture
