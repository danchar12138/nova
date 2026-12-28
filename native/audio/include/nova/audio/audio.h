#pragma once

// Audio: sounds are decoded or synthesized PCM; sources are playing instances. Spatialization is computed
// here (bearing, elevation, distance attenuation, occlusion supplied by the caller) and applied as gain and pan, so the
// values can be logged and checked against the geometry. Game thread only. Structs marked `// @struct` are
// script-visible (tools/bindgen).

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
    uint32_t bus = 2;                       // mixer bus the source plays on (0 master, 1 music, 2 sfx, 3 voice, or a handle from `bus()`)
};

// @struct
struct ReverbDesc {
    float wet = 0.0f;                       // 0..1: reverberated signal added on top of the dry signal (0 = off)
    float room = 0.5f;                      // 0..1: room size (decay time)
    float damping = 0.5f;                   // 0..1: how fast high frequencies die in the tail
    float rampSeconds = 0.25f;              // time to move to a new `wet` (zones fade in and out)
};

// @struct
struct SourceInfo {
    float volume = 1.0f;
    float pitch = 1.0f;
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
    /// Decodes new file bytes into an existing sound (hot reload): the handle stays valid, sources that are playing finish with the old samples. Returns the new duration in seconds.
    Result<double> replaceSound(uint32_t sound, const uint8_t* data, size_t size, const std::string& name);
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

    /// Mixer buses: a bus is a group that sources play on; its gain, mute and reverb apply to everything on it (and on its child buses).
    /// 0 master, 1 music, 2 sfx, 3 voice exist from the start. Returns the handle of the bus with this name, creating it under `parent` when new.
    Result<uint32_t> bus(const std::string& name, uint32_t parent);
    /// Linear gain of a bus (volume x mute x ducking, computed by the caller), reached linearly over `rampSeconds` (no clicks).
    Result<void> setBusGain(uint32_t bus, float gain, float rampSeconds);
    /// Inserts a reverb on the bus (created on first use, deterministic) and sets its parameters.
    Result<void> setBusReverb(uint32_t bus, const ReverbDesc& reverb);
    /// Number of sources playing on the bus or its child buses.
    Result<uint32_t> busActive(uint32_t bus) const;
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
