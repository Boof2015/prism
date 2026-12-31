#include "equalizer_apo_napi.h"

#include "equalizer_apo.h"

#include <algorithm>
#include <cstring>
#include <string>
#include <vector>

// Runs the equalizer undo on recorded audio, for tests. Live capture applies it natively.
namespace {

Napi::Value Undo(const Napi::CallbackInfo& info) {
    const Napi::Env env = info.Env();
    if (info.Length() < 2 || !info[0].IsObject() || !info[1].IsArray()) {
        Napi::TypeError::New(env, "Expected device options and an array of channels.").ThrowAsJavaScriptException();
        return env.Undefined();
    }
    const auto options = info[0].As<Napi::Object>();
    const auto input = info[1].As<Napi::Array>();
    const auto number = [&](const char* key, double fallback) {
        const auto value = options.Get(key);
        return value.IsNumber() ? value.As<Napi::Number>().DoubleValue() : fallback;
    };
    const auto flag = [&](const char* key) { return !options.Has(key) || options.Get(key).ToBoolean().Value(); };

    Prism::Capture::EqualizerDevice device;
    device.configDirectory = options.Get("configDirectory").ToString().Utf16Value();
    device.name = options.Get("device").ToString().Utf8Value();
    device.sampleRate = number("sampleRate", device.sampleRate);
    device.channelCount = input.Length();
    device.channelMask = static_cast<uint32_t>(number("channelMask", 0));
    device.preMixInstalled = flag("preMix");
    device.postMixInstalled = flag("postMix");

    std::vector<Napi::Float32Array> channels;
    size_t frames = 0;
    for (uint32_t c = 0; c < input.Length(); ++c) {
        const Napi::Value value = input.Get(c);
        if (!value.IsTypedArray() || value.As<Napi::TypedArray>().TypedArrayType() != napi_float32_array) {
            Napi::TypeError::New(env, "Each channel must be a Float32Array.").ThrowAsJavaScriptException();
            return env.Undefined();
        }
        channels.push_back(value.As<Napi::Float32Array>());
        frames = c == 0 ? channels[c].ElementLength() : std::min(frames, channels[c].ElementLength());
    }

    const auto plan = Prism::Capture::planEqualizerUndo(device);
    Prism::Capture::EqualizerUndo undo;
    undo.configure(device.channelCount, device.sampleRate);
    undo.setPlan(plan);
    // Fade the plan in before the audio starts.
    std::vector<float> silence(4096 * device.channelCount);
    undo.process(silence.data(), 4096);
    std::vector<float> interleaved(frames * device.channelCount);
    for (uint32_t c = 0; c < device.channelCount; ++c) {
        for (size_t i = 0; i < frames; ++i) interleaved[i * device.channelCount + c] = channels[c][i];
    }
    const auto packet = static_cast<size_t>(std::max(1.0, number("packetFrames", 480)));
    // Tests can move on to another configuration partway, like an edit during playback.
    auto switchFrame = static_cast<size_t>(number("switchFrame", static_cast<double>(frames)));
    for (size_t at = 0; at < frames; at += packet) {
        if (at >= switchFrame) {
            device.configDirectory = options.Get("nextConfigDirectory").ToString().Utf16Value();
            undo.setPlan(Prism::Capture::planEqualizerUndo(device, plan));
            switchFrame = frames;
        }
        undo.process(interleaved.data() + at * device.channelCount, std::min(packet, frames - at));
    }

    auto output = Napi::Array::New(env, device.channelCount);
    for (uint32_t c = 0; c < device.channelCount; ++c) {
        auto samples = Napi::Float32Array::New(env, frames);
        for (size_t i = 0; i < frames; ++i) samples[i] = interleaved[i * device.channelCount + c];
        output.Set(c, samples);
    }
    auto problems = Napi::Array::New(env, plan->problems.size());
    for (size_t i = 0; i < plan->problems.size(); ++i) problems.Set(static_cast<uint32_t>(i), Napi::String::New(env, plan->problems[i]));
    auto lengths = Napi::Array::New(env, plan->channels.size());
    for (size_t c = 0; c < plan->channels.size(); ++c) {
        const auto& filter = plan->channels[c].filter;
        lengths.Set(static_cast<uint32_t>(c), Napi::Number::New(env, filter ? static_cast<double>(filter->length) : 0));
    }
    auto result = Napi::Object::New(env);
    result.Set("active", Napi::Boolean::New(env, plan->active));
    result.Set("undone", Napi::Boolean::New(env, !plan->channels.empty()));
    result.Set("problems", problems);
    result.Set("filterLengths", lengths);
    result.Set("channels", output);
    return result;
}

}  // namespace

void RegisterEqualizerApo(Napi::Env env, Napi::Object exports) {
    auto api = Napi::Object::New(env);
    api.Set("undo", Napi::Function::New(env, Undo));
    exports.Set("equalizerApo", api);
}
