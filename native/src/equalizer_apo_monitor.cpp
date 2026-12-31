#include "equalizer_apo_monitor.h"

#if defined(_WIN32)

#include <windows.h>
#include <mmdeviceapi.h>
#include <propidl.h>
#include <wrl/client.h>

#include <algorithm>
#include <system_error>

namespace Prism::Capture {
namespace {

using Microsoft::WRL::ComPtr;

constexpr wchar_t kApoKey[] = L"SOFTWARE\\EqualizerAPO";
constexpr wchar_t kRenderDevicesKey[] = L"SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\MMDevices\\Audio\\Render\\";
// The two halves of Equalizer APO: per application stream, and after mixing.
constexpr wchar_t kPreMixClass[] = L"{EACD2258-FCAC-4FF4-B36D-419E924A6D79}";
constexpr wchar_t kPostMixClass[] = L"{EC1CC9CE-FAED-4822-828A-82A81A6F018F}";
// PKEY_FX_* effect slots: LFX, GFX, stream, mode and endpoint effect.
constexpr const wchar_t* kEffectSlots[] = {
    L"{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},1", L"{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},2",
    L"{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},5", L"{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},6",
    L"{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},7",
};
constexpr wchar_t kDisableEffects[] = L"{1da5d803-d492-4edd-8c23-e0c0ffee7f0e},5";
constexpr PROPERTYKEY kConnectionName = {{0xa45c254e, 0xdf1c, 0x4efd, {0x80, 0x20, 0x67, 0xd1, 0x46, 0xa8, 0x50, 0xe0}}, 2};
constexpr PROPERTYKEY kDeviceName = {{0xb3f8fa53, 0x0004, 0x438e, {0x90, 0x03, 0x51, 0xa4, 0x6e, 0x13, 0x9b, 0xfc}}, 6};
// Editors save in several steps; wait for them to settle.
constexpr DWORD kSettleMilliseconds = 40;
constexpr DWORD kBusyRetryMilliseconds = 50;
constexpr int kBusyRetries = 40;
constexpr DWORD kWatchRetryMilliseconds = 5000;

std::wstring readString(const std::wstring& key, const wchar_t* name) {
    DWORD bytes = 0;
    if (RegGetValueW(HKEY_LOCAL_MACHINE, key.c_str(), name, RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY, nullptr, nullptr, &bytes) != ERROR_SUCCESS) return {};
    std::wstring value(bytes / sizeof(wchar_t), L'\0');
    if (RegGetValueW(HKEY_LOCAL_MACHINE, key.c_str(), name, RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY, nullptr, value.data(), &bytes) != ERROR_SUCCESS) return {};
    value.resize(wcslen(value.c_str()));
    return value;
}

std::string narrow(const std::wstring& text) {
    std::string result(text.size() * 3, '\0');
    result.resize(static_cast<size_t>(WideCharToMultiByte(
        CP_UTF8, 0, text.data(), static_cast<int>(text.size()), result.data(), static_cast<int>(result.size()), nullptr, nullptr)));
    return result;
}

std::wstring readProperty(IPropertyStore* properties, const PROPERTYKEY& key) {
    PROPVARIANT value;
    PropVariantInit(&value);
    std::wstring text;
    if (SUCCEEDED(properties->GetValue(key, &value)) && value.vt == VT_LPWSTR && value.pwszVal != nullptr) text = value.pwszVal;
    PropVariantClear(&value);
    return text;
}

}  // namespace

struct EqualizerApoMonitor::Target {
    EqualizerDevice device;
    std::wstring effectsKey;

    // Reads which stages are installed; false when Equalizer APO does not touch the device.
    bool refresh() {
        DWORD disabled = 0, size = sizeof(disabled);
        RegGetValueW(HKEY_LOCAL_MACHINE, effectsKey.c_str(), kDisableEffects, RRF_RT_REG_DWORD | RRF_SUBKEY_WOW6464KEY, nullptr, &disabled, &size);
        device.preMixInstalled = device.postMixInstalled = false;
        for (const wchar_t* slot : kEffectSlots) {
            const std::wstring effect = readString(effectsKey, slot);
            device.preMixInstalled |= _wcsicmp(effect.c_str(), kPreMixClass) == 0;
            device.postMixInstalled |= _wcsicmp(effect.c_str(), kPostMixClass) == 0;
        }
        return disabled == 0 && (device.preMixInstalled || device.postMixInstalled);
    }
};

void EqualizerApoMonitor::start(IMMDevice* endpoint, double sampleRate, uint32_t channelCount, uint32_t channelMask) {
    stop();
    undo_.configure(channelCount, sampleRate);
    const std::wstring configDirectory = readString(kApoKey, L"ConfigPath");
    if (configDirectory.empty() || endpoint == nullptr) return;

    LPWSTR rawId = nullptr;
    ComPtr<IPropertyStore> properties;
    if (FAILED(endpoint->GetId(&rawId)) || FAILED(endpoint->OpenPropertyStore(STGM_READ, &properties))) {
        CoTaskMemFree(rawId);
        return;
    }
    const std::wstring id = rawId;
    CoTaskMemFree(rawId);
    const std::wstring guid = id.substr(id.rfind(L'{') == std::wstring::npos ? 0 : id.rfind(L'{'));

    auto target = std::make_unique<Target>();
    target->device.configDirectory = configDirectory;
    target->device.name = narrow(readProperty(properties.Get(), kConnectionName) + L' ' + readProperty(properties.Get(), kDeviceName) + L' ' + guid);
    target->device.sampleRate = sampleRate;
    target->device.channelCount = channelCount;
    target->device.channelMask = channelMask;
    target->device.cancelled = &stopping_;
    target->effectsKey = kRenderDevicesKey + guid + L"\\FxProperties";

    {
        std::lock_guard<std::mutex> lock(mutex_);
        stopEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        changedEvent_ = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        if (stopEvent_ == nullptr || changedEvent_ == nullptr) return;
    }
    stopping_.store(false);
    try {
        thread_ = std::thread([this, owned = std::move(target)]() mutable { run(std::move(owned)); });
    } catch (const std::system_error&) {
        // A monitor thread is optional. Keep capturing without an inverse.
        stop();
    }
}

void EqualizerApoMonitor::stop() {
    stopping_.store(true);
    if (stopEvent_ != nullptr) SetEvent(stopEvent_);
    if (thread_.joinable()) thread_.join();
    std::lock_guard<std::mutex> lock(mutex_);
    for (void** event : {&stopEvent_, &changedEvent_}) {
        if (*event != nullptr) CloseHandle(*event);
        *event = nullptr;
    }
    const uint64_t revision = status_.revision + 1;
    status_ = {};
    status_.revision = revision;
}

void EqualizerApoMonitor::setEnabled(bool enabled) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (enabled_ == enabled) return;
    enabled_ = enabled;
    if (changedEvent_ != nullptr) SetEvent(changedEvent_);
}

EqualizerStatus EqualizerApoMonitor::status() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return status_;
}

uint64_t EqualizerApoMonitor::revision() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return status_.revision;
}

void EqualizerApoMonitor::publish(const EqualizerUndoPlan& plan, bool enabled) {
    const bool undone = enabled && !plan.channels.empty();
    std::lock_guard<std::mutex> lock(mutex_);
    if (status_.active == plan.active && status_.undone == undone && status_.problems == plan.problems) return;
    status_ = {plan.active, undone, plan.problems, status_.revision + 1};
}

void EqualizerApoMonitor::run(std::unique_ptr<Target> target) {
    HANDLE files = INVALID_HANDLE_VALUE;
    HKEY effects = nullptr;
    RegOpenKeyExW(HKEY_LOCAL_MACHINE, target->effectsKey.c_str(), 0, KEY_NOTIFY | KEY_WOW64_64KEY, &effects);
    const HANDLE effectsEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);

    bool watchingEffects = false;
    int busyAttempts = 0;
    std::shared_ptr<const EqualizerUndoPlan> plan;
    while (true) {
        // Start watching before reading, so that no edit falls in between.
        if (files == INVALID_HANDLE_VALUE) {
            files = FindFirstChangeNotificationW(
                target->device.configDirectory.c_str(), TRUE, FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_LAST_WRITE);
        }
        DWORD timeout = files == INVALID_HANDLE_VALUE ? kWatchRetryMilliseconds : INFINITE;
        // A file edit or toggle leaves the previous registry wait outstanding.
        if (!watchingEffects && effects != nullptr && effectsEvent != nullptr) {
            watchingEffects = RegNotifyChangeKeyValue(
                effects, FALSE, REG_NOTIFY_CHANGE_LAST_SET, effectsEvent, TRUE) == ERROR_SUCCESS;
        }
        std::shared_ptr<const EqualizerUndoPlan> next;
        try {
            next = target->refresh() ? planEqualizerUndo(target->device, plan) : std::make_shared<const EqualizerUndoPlan>();
        } catch (const std::exception&) {
            // Out of memory or an unreadable path: show the audio as it is.
            next = std::make_shared<const EqualizerUndoPlan>();
        }
        if (stopping_.load()) break;
        if (next->busy && busyAttempts < kBusyRetries) {
            // Equalizer APO is waiting for the same file and keeps its old configuration until then.
            ++busyAttempts;
            timeout = kBusyRetryMilliseconds;
        } else {
            busyAttempts = 0;
            plan = std::move(next);
            bool enabled;
            {
                std::lock_guard<std::mutex> lock(mutex_);
                enabled = enabled_;
            }
            undo_.setPlan(enabled ? plan : nullptr);
            publish(*plan, enabled);
        }

        HANDLE events[4] = {stopEvent_, changedEvent_};
        DWORD count = 2;
        if (watchingEffects) events[count++] = effectsEvent;
        if (files != INVALID_HANDLE_VALUE) events[count++] = files;
        const DWORD signaled = WaitForMultipleObjects(count, events, FALSE, timeout);
        if (signaled == WAIT_OBJECT_0) break;
        if (signaled == WAIT_TIMEOUT) continue;
        if (signaled == WAIT_FAILED) {
            undo_.setPlan(nullptr);
            publish({}, false);
            break;
        }
        const HANDLE event = events[signaled - WAIT_OBJECT_0];
        if (event == effectsEvent) watchingEffects = false;
        if (event == files) {
            if (WaitForSingleObject(stopEvent_, kSettleMilliseconds) == WAIT_OBJECT_0) break;
            if (!FindNextChangeNotification(files)) {
                FindCloseChangeNotification(files);
                files = INVALID_HANDLE_VALUE;
            }
        }
    }
    if (files != INVALID_HANDLE_VALUE) FindCloseChangeNotification(files);
    if (effects != nullptr) RegCloseKey(effects);
    if (effectsEvent != nullptr) CloseHandle(effectsEvent);
}

}  // namespace Prism::Capture

#endif
