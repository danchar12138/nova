// Implementations of the native audio API declared in api/audio_api.h.

#include "../api/audio_api.h"

#include <cstring>
#include <memory>

#include "host_internal.h"

namespace nova::script::api {
namespace {
std::unique_ptr<audio::Audio> g_audio;

template <typename F>
auto withAudio(F&& call) -> decltype(call(std::declval<audio::Audio&>())) {
    if (!g_audio) return makeError(err::AUDIO_1, "audio is not started: call audioInit first (new AudioSystem() in lib/nova/audio.ts does)");
    return call(*g_audio);
}
}  // namespace

void audioShutdown() { g_audio.reset(); }

Result<void> audioInit(const audio::AudioDesc& desc) {
    g_audio.reset();
    g_audio = std::make_unique<audio::Audio>(desc);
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
Result<uint32_t> audioPlay(const audio::PlayDesc& desc) { return withAudio([&](audio::Audio& a) { return a.play(desc); }); }
Result<void> audioStop(uint32_t source) { return withAudio([&](audio::Audio& a) { return a.stop(source); }); }
Result<void> audioSetPosition(uint32_t source, const std::array<float, 3>& position) { return withAudio([&](audio::Audio& a) { return a.setPosition(source, position); }); }
Result<void> audioSetOcclusion(uint32_t source, double occlusion) { return withAudio([&](audio::Audio& a) { return a.setOcclusion(source, static_cast<float>(occlusion)); }); }
Result<void> audioSetVolume(uint32_t source, double volume) { return withAudio([&](audio::Audio& a) { return a.setVolume(source, static_cast<float>(volume)); }); }
Result<void> audioSetPitch(uint32_t source, double pitch) { return withAudio([&](audio::Audio& a) { return a.setPitch(source, static_cast<float>(pitch)); }); }
Result<audio::SourceInfo> audioSourceInfo(uint32_t source) { return withAudio([&](audio::Audio& a) { return a.info(source); }); }
Result<void> audioSetListener(const audio::ListenerDesc& listener) { return withAudio([&](audio::Audio& a) -> Result<void> { a.setListener(listener); return {}; }); }
Result<void> audioSetMasterVolume(double volume) { return withAudio([&](audio::Audio& a) -> Result<void> { a.setMasterVolume(static_cast<float>(volume)); return {}; }); }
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
        std::memcpy(out.data(), scratch.data(), static_cast<size_t>(r.value()) * 2 * sizeof(float));
        return r.value();
    });
}

}  // namespace nova::script::api
