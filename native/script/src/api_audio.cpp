// Implementations of the native audio API declared in api/audio_api.h.

#include <algorithm>
#include <cmath>
#include <cstring>
#include <format>
#include <memory>

#include "../api/audio_api.h"
#include "host_internal.h"

namespace nova::script::api {
namespace {
std::unique_ptr<audio::Audio> g_audio;
struct AudioUsage {
    uint64_t initializations = 0;
    uint64_t plays = 0;
    uint64_t offlineFrames = 0;
};
AudioUsage g_usage;

// One game-thread tap at the actual render boundary, including direct native calls and module initialization.
constexpr uint32_t kBlock = 48000 / 60;
struct AudioCapture {
    bool enabled = false;
    bool incompatible = false;
    uint64_t pending = 0;
    uint64_t filled = 0;
    std::array<float, kBlock * 2> samples{};
};
AudioCapture g_capture;

template <typename F>
auto withAudio(F&& call) -> decltype(call(std::declval<audio::Audio&>())) {
    if (!g_audio) return makeError(err::AUDIO_1, "audio is not started: call audioInit first (new AudioSystem() in engine/audio.ts does)");
    return call(*g_audio);
}
}  // namespace

void audioShutdown() {
    g_audio.reset();
    g_usage = {};
    g_capture = {};
}

void beginAudioCapture() {
    g_capture.enabled = true;
}

Result<std::span<const float>> finishAudioFrame(double dt) {
    auto& c = g_capture;
    if (!g_audio)
        return std::span<const float>{};
    if (c.incompatible)
        return makeError(err::AUDIO_1, "capture requires a 48000 Hz offline mixer (device:false)");
    if (!std::isfinite(dt) || std::abs(dt - 1.0 / 60.0) > 1e-7)
        return makeError(err::AUDIO_1, "capture requires 60 Hz simulation");
    if (c.pending > kBlock)
        return makeError(err::AUDIO_1, std::format("project rendered {} sample frames, capture allows {} per step",
                                                   c.pending, kBlock));
    const auto missing = kBlock - static_cast<uint32_t>(c.pending);
    if (missing) {
        auto r = g_audio->render(missing, c.samples.data() + 2 * c.pending, 2 * missing);
        if (!r)
            return r.error();
        if (r.value() != missing)
            return makeError(err::AUDIO_1, "short offline audio block");
        g_usage.offlineFrames += missing;
        c.filled += missing;
    }
    c.pending = 0;
    return std::span<const float>(c.samples);
}

std::string audioUsageJson() {
    return std::format(
        R"({{"initializations":{},"plays":{},"offline_sample_frames":{},"capture_fill_frames":{},"device_open":{}}})",
        g_usage.initializations, g_usage.plays, g_usage.offlineFrames, g_capture.filled,
        g_audio && g_audio->hasDevice());
}

Result<void> audioInit(const audio::AudioDesc& desc) {
    g_audio.reset();
    g_audio = std::make_unique<audio::Audio>(desc);
    if (g_capture.enabled && (g_audio->hasDevice() || g_audio->sampleRate() != 48000))
        g_capture.incompatible = true;
    ++g_usage.initializations;
    return {};
}
Result<bool> audioHasDevice() { return withAudio([&](audio::Audio& a) -> Result<bool> { return a.hasDevice(); }); }
Result<uint32_t> audioCreateSound(const std::vector<float>& samples, uint32_t sampleRate, uint32_t channels, const std::string& name) {
    return withAudio([&](audio::Audio& a) { return a.createSound(samples, sampleRate, channels, name); });
}
Result<uint32_t> audioLoadSound(std::span<const uint8_t> bytes, const std::string& name) {
    return withAudio([&](audio::Audio& a) { return a.loadSound(bytes.data(), bytes.size(), name); });
}
Result<double> audioReplaceSound(uint32_t sound, std::span<const uint8_t> bytes, const std::string& name) {
    return withAudio([&](audio::Audio& a) { return a.replaceSound(sound, bytes.data(), bytes.size(), name); });
}
Result<void> audioDestroySound(uint32_t sound) { return withAudio([&](audio::Audio& a) { return a.destroySound(sound); }); }
Result<double> audioSoundDuration(uint32_t sound) { return withAudio([&](audio::Audio& a) { return a.soundDuration(sound); }); }
Result<uint32_t> audioPlay(const audio::PlayDesc& desc) {
    auto result = withAudio([&](audio::Audio& a) { return a.play(desc); });
    if (result)
        ++g_usage.plays;
    return result;
}
Result<void> audioStop(uint32_t source) { return withAudio([&](audio::Audio& a) { return a.stop(source); }); }
Result<void> audioSetPosition(uint32_t source, const std::array<float, 3>& position) { return withAudio([&](audio::Audio& a) { return a.setPosition(source, position); }); }
Result<void> audioSetOcclusion(uint32_t source, double occlusion) { return withAudio([&](audio::Audio& a) { return a.setOcclusion(source, static_cast<float>(occlusion)); }); }
Result<void> audioSetVolume(uint32_t source, double volume) { return withAudio([&](audio::Audio& a) { return a.setVolume(source, static_cast<float>(volume)); }); }
Result<void> audioSetPitch(uint32_t source, double pitch) { return withAudio([&](audio::Audio& a) { return a.setPitch(source, static_cast<float>(pitch)); }); }
Result<audio::SourceInfo> audioSourceInfo(uint32_t source) { return withAudio([&](audio::Audio& a) { return a.info(source); }); }
Result<void> audioSetListener(const audio::ListenerDesc& listener) {
    const auto finite = [](float v) { return std::isfinite(v); };
    if (!std::ranges::all_of(listener.position, finite) || !std::ranges::all_of(listener.forward, finite) ||
        !std::ranges::all_of(listener.up, finite))
        return makeError(err::AUDIO_1, "listener pose must be finite");
    return withAudio([&](audio::Audio& a) -> Result<void> {
        a.setListener(listener);
        return {};
    });
}
Result<void> audioSetMasterVolume(double volume) {
    if (!std::isfinite(static_cast<float>(volume)))
        return makeError(err::AUDIO_1, "master volume must be finite");
    return withAudio([&](audio::Audio& a) -> Result<void> {
        a.setMasterVolume(static_cast<float>(volume));
        return {};
    });
}
Result<void> audioUpdate() { return withAudio([&](audio::Audio& a) -> Result<void> { a.update(); return {}; }); }
Result<uint32_t> audioActive() { return withAudio([&](audio::Audio& a) -> Result<uint32_t> { return a.activeSources(); }); }
Result<uint32_t> audioBus(const std::string& name, uint32_t parent) { return withAudio([&](audio::Audio& a) { return a.bus(name, parent); }); }
Result<void> audioSetBusGain(uint32_t bus, double gain, double rampSeconds) {
    return withAudio([&](audio::Audio& a) { return a.setBusGain(bus, static_cast<float>(gain), static_cast<float>(rampSeconds)); });
}
Result<void> audioSetBusReverb(uint32_t bus, const audio::ReverbDesc& reverb) { return withAudio([&](audio::Audio& a) { return a.setBusReverb(bus, reverb); }); }
Result<uint32_t> audioBusActive(uint32_t bus) { return withAudio([&](audio::Audio& a) { return a.busActive(bus); }); }
Result<uint32_t> audioRender(uint32_t frames, std::span<uint8_t> out) {
    return withAudio([&](audio::Audio& a) -> Result<uint32_t> {
        std::vector<float> scratch(out.size() / 4);   // the span may be unaligned
        auto r = a.render(frames, scratch.data(), scratch.size());
        if (!r) return r.error();
        if (g_capture.enabled) {
            auto& c = g_capture;
            if (c.pending + r.value() <= kBlock)
                std::copy_n(scratch.data(), 2 * r.value(), c.samples.data() + 2 * c.pending);
            c.pending += r.value();
        }
        g_usage.offlineFrames += r.value();
        std::memcpy(out.data(), scratch.data(), static_cast<size_t>(r.value()) * 2 * sizeof(float));
        return r.value();
    });
}

}  // namespace nova::script::api
