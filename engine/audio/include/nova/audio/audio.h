#pragma once

// Audio (PLAN section 12.9, ADR 0009): sounds are decoded or synthesized PCM; sources are playing instances. Spatialization is computed
// here (bearing, elevation, distance attenuation, occlusion supplied by the caller) and applied as gain and pan, so the values can be
// logged and checked against the geometry. Game thread only. Structs marked `// @struct` are script-visible (tools/bindgen).

#include <array>
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

#include "nova/core/result.h"

namespace nova::audio {

// @struct
struct AudioDesc {
    bool device = true;                     // false: no sound card, the mix is only produced by `render` (tests, simulations)
    uint32_t sampleRate = 48000;
};

// @struct
struct ListenerDesc {
    std::array<float, 3> position = {0.0f, 0.0f, 0.0f};   // metres
    std::array<float, 3> forward = {0.0f, 0.0f, -1.0f};
    std::array<float, 3> up = {0.0f, 1.0f, 0.0f};
};

// @struct
struct PlayDesc {
    uint32_t sound = 0;
    float volume = 1.0f;                    // 0..1 (more amplifies)
    float pitch = 1.0f;                     // playback speed factor
    bool loop = false;
    bool spatial = false;                   // true: position, distance and occlusion shape the sound
    std::array<float, 3> position = {0.0f, 0.0f, 0.0f};
    float minDistance = 1.0f;               // metres: full volume inside
    float maxDistance = 50.0f;              // metres: silent beyond
    float rolloff = 1.0f;                   // 1 = inverse distance
};

// @struct
struct SourceInfo {
    bool playing = false;
    float bearing = 0.0f;                   // degrees: 0 straight ahead, +90 to the right, +-180 behind
    float elevation = 0.0f;                 // degrees: +90 straight up
    float distance = 0.0f;                  // metres
    float attenuation = 1.0f;               // 0..1 from distance
    float occlusion = 0.0f;                 // 0..1 as set by the caller
    float gain = 1.0f;                      // volume x attenuation x occlusion factor, what the mixer applies
    float pan = 0.0f;                       // -1 left .. +1 right
};

class Audio {
public:
    explicit Audio(const AudioDesc& desc);
    ~Audio();
    Audio(const Audio&) = delete;
    Audio& operator=(const Audio&) = delete;

    bool hasDevice() const;
    uint32_t sampleRate() const;

    /// Sound from interleaved float samples (-1..1).
    Result<uint32_t> createSound(const std::vector<float>& samples, uint32_t sampleRate, uint32_t channels, const std::string& name);
    /// Sound from the bytes of a wav, mp3 or flac file.
    Result<uint32_t> loadSound(const uint8_t* data, size_t size, const std::string& name);
    Result<void> destroySound(uint32_t sound);
    Result<double> soundDuration(uint32_t sound) const;

    Result<uint32_t> play(const PlayDesc& desc);
    Result<void> stop(uint32_t source);
    Result<void> setPosition(uint32_t source, const std::array<float, 3>& position);
    Result<void> setOcclusion(uint32_t source, float occlusion);
    Result<void> setVolume(uint32_t source, float volume);
    Result<void> setPitch(uint32_t source, float pitch);
    Result<SourceInfo> info(uint32_t source) const;
    void setListener(const ListenerDesc& listener);
    void setMasterVolume(float volume);
    /// Applies the spatial values to the mixer and frees finished sources. Call once per frame.
    void update();
    uint32_t activeSources() const;
    /// Without a device: mixes `frames` stereo frames into `out` (interleaved float32); returns the frames written.
    Result<uint32_t> render(uint32_t frames, float* out, size_t capacityFloats);

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace nova::audio
