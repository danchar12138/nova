// miniaudio engine wrapper with our own spatialization math (bearing, elevation, distance attenuation, occlusion).

#include "nova/audio/audio.h"

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <format>
#include <unordered_map>

#include <miniaudio.h>

#include "nova/core/log.h"

// Defined in third_party/glue/stb_vorbis_impl.cpp (stb_vorbis built as C++).
extern "C" int stb_vorbis_decode_memory(const unsigned char* mem, int len, int* channels, int* sample_rate, short** output);

namespace nova::audio {
namespace {

constexpr float kPi = 3.14159265358979f;
constexpr float kOccludedGain = 0.15f;   // gain left when occlusion is 1 (a wall muffles, it does not silence)

struct Vec {
    float x, y, z;
};
Vec sub(const std::array<float, 3>& a, const std::array<float, 3>& b) { return {a[0] - b[0], a[1] - b[1], a[2] - b[2]}; }
float dot(const Vec& a, const Vec& b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
Vec cross(const Vec& a, const Vec& b) { return {a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x}; }
Vec normalized(const Vec& a) {
    const float l = std::sqrt(dot(a, a));
    return l > 1e-9f ? Vec{a.x / l, a.y / l, a.z / l} : Vec{0, 0, 0};
}

struct Sound {
    std::vector<float> pcm;   // interleaved
    uint32_t channels = 1;
    uint32_t sampleRate = 48000;
    uint64_t frames = 0;
    std::string name;
};

struct Source {
    ma_audio_buffer buffer{};
    ma_sound sound{};
    bool initialised = false;
    PlayDesc desc;
    float occlusion = 0.0f;
    SourceInfo info;
    uint32_t generation = 0;
};

uint32_t makeHandle(uint32_t generation, uint32_t index) { return (generation << 24) | (index & 0xFFFFFFu); }

}  // namespace

struct Audio::Impl {
    ma_engine engine{};
    bool engineReady = false;
    bool device = false;
    uint32_t rate = 48000;
    ListenerDesc listener;
    std::unordered_map<uint32_t, std::unique_ptr<Sound>> sounds;
    uint32_t nextSound = 1;
    std::vector<std::unique_ptr<Source>> sources;   // slot = handle index - 1; null = free
    std::vector<uint32_t> generations;

    Source* find(uint32_t handle) const {
        const uint32_t index = (handle & 0xFFFFFFu);
        if (index == 0 || index > sources.size()) return nullptr;
        Source* s = sources[index - 1].get();
        return s && s->generation == (handle >> 24) ? s : nullptr;
    }

    void refresh(Source& s) {
        SourceInfo& i = s.info;
        const PlayDesc& d = s.desc;
        i.occlusion = s.occlusion;
        if (!d.spatial) {
            i.bearing = i.elevation = i.distance = 0.0f;
            i.attenuation = 1.0f;
            i.pan = 0.0f;
            i.gain = d.volume;
            return;
        }
        const Vec v = sub(d.position, listener.position);
        const Vec fwd = normalized({listener.forward[0], listener.forward[1], listener.forward[2]});
        Vec right = normalized(cross(fwd, {listener.up[0], listener.up[1], listener.up[2]}));
        const Vec up = cross(right, fwd);
        const float dist = std::sqrt(dot(v, v));
        const float x = dot(v, right), y = dot(v, up), z = dot(v, fwd);
        i.distance = dist;
        i.bearing = dist > 1e-6f ? std::atan2(x, z) * 180.0f / kPi : 0.0f;
        i.elevation = dist > 1e-6f ? std::asin(std::clamp(y / dist, -1.0f, 1.0f)) * 180.0f / kPi : 0.0f;
        // Inverse distance model clamped to [min, max], fading to silence over the last 20 % before maxDistance.
        const float mn = std::max(d.minDistance, 1e-3f), mx = std::max(d.maxDistance, mn + 1e-3f);
        const float clamped = std::clamp(dist, mn, mx);
        float att = mn / (mn + d.rolloff * (clamped - mn));
        const float fadeStart = mn + (mx - mn) * 0.8f;
        if (dist > fadeStart) att *= std::clamp((mx - dist) / (mx - fadeStart), 0.0f, 1.0f);
        i.attenuation = att;
        i.gain = d.volume * att * (1.0f - (1.0f - kOccludedGain) * std::clamp(s.occlusion, 0.0f, 1.0f));
        i.pan = dist > 1e-6f ? std::clamp(x / dist, -1.0f, 1.0f) : 0.0f;   // sin(bearing) x cos(elevation)
    }

    void apply(Source& s) {
        refresh(s);
        ma_sound_set_volume(&s.sound, s.info.gain);
        ma_sound_set_pan(&s.sound, s.info.pan);
        ma_sound_set_pitch(&s.sound, s.desc.pitch);
    }

    void release(uint32_t index) {
        Source* s = sources[index].get();
        if (!s) return;
        if (s->initialised) {
            ma_sound_uninit(&s->sound);
            ma_audio_buffer_uninit(&s->buffer);
        }
        sources[index].reset();
    }
};

Audio::Audio(const AudioDesc& desc) : impl_(std::make_unique<Impl>()) {
    Impl& d = *impl_;
    d.rate = desc.sampleRate ? desc.sampleRate : 48000;
    ma_engine_config cfg = ma_engine_config_init();
    cfg.channels = 2;
    cfg.sampleRate = d.rate;
    cfg.noDevice = desc.device ? MA_FALSE : MA_TRUE;
    ma_result r = ma_engine_init(&cfg, &d.engine);
    if (r != MA_SUCCESS && desc.device) {
        log::warn(err::AUDIO_1, "audio", "no usable sound device ({}); audio runs silently", ma_result_description(r));
        cfg.noDevice = MA_TRUE;
        r = ma_engine_init(&cfg, &d.engine);
    }
    d.engineReady = r == MA_SUCCESS;
    d.device = d.engineReady && !cfg.noDevice;
    if (!d.engineReady) log::error(err::AUDIO_1, "audio", "the audio engine failed to start: {}", ma_result_description(r));
}

Audio::~Audio() {
    Impl& d = *impl_;
    for (size_t i = 0; i < d.sources.size(); ++i) d.release(static_cast<uint32_t>(i));
    if (d.engineReady) ma_engine_uninit(&d.engine);
}

bool Audio::hasDevice() const { return impl_->device; }
uint32_t Audio::sampleRate() const { return impl_->rate; }

Result<uint32_t> Audio::createSound(const std::vector<float>& samples, uint32_t sampleRate, uint32_t channels, const std::string& name) {
    if (channels == 0 || channels > 8 || sampleRate < 8000 || sampleRate > 384000) return makeError(err::AUDIO_1, std::format("sound '{}': {} channels at {} Hz is not supported", name, channels, sampleRate));
    if (samples.empty() || samples.size() % channels != 0) return makeError(err::AUDIO_1, std::format("sound '{}': {} samples do not fit {} channels", name, samples.size(), channels));
    auto s = std::make_unique<Sound>();
    s->pcm = samples;
    s->channels = channels;
    s->sampleRate = sampleRate;
    s->frames = samples.size() / channels;
    s->name = name;
    const uint32_t id = impl_->nextSound++;
    impl_->sounds[id] = std::move(s);
    return id;
}

Result<uint32_t> Audio::loadSound(const uint8_t* data, size_t size, const std::string& name) {
    if (size > 4 && std::memcmp(data, "OggS", 4) == 0) {
        // OGG Vorbis: decoded by stb_vorbis (miniaudio's own Vorbis path needs libvorbis).
        int channels = 0, rate = 0;
        short* decoded = nullptr;
        const int frames = stb_vorbis_decode_memory(data, static_cast<int>(size), &channels, &rate, &decoded);
        if (frames <= 0 || !decoded || channels <= 0) {
            std::free(decoded);
            return makeError(err::AUDIO_1, std::format("cannot decode sound '{}' (not a valid OGG Vorbis file)", name));
        }
        std::vector<float> pcm(static_cast<size_t>(frames) * channels);
        for (size_t i = 0; i < pcm.size(); ++i) pcm[i] = static_cast<float>(decoded[i]) / 32768.0f;
        std::free(decoded);
        return createSound(pcm, static_cast<uint32_t>(rate), static_cast<uint32_t>(channels), name);
    }
    ma_decoder_config dc = ma_decoder_config_init(ma_format_f32, 0, 0);
    ma_uint64 frames = 0;
    void* pcm = nullptr;
    const ma_result r = ma_decode_memory(data, size, &dc, &frames, &pcm);
    if (r != MA_SUCCESS || !pcm || frames == 0) return makeError(err::AUDIO_1, std::format("cannot decode sound '{}' ({}); wav, mp3, flac and ogg are supported", name, ma_result_description(r)));
    auto s = std::make_unique<Sound>();
    s->channels = dc.channels;
    s->sampleRate = dc.sampleRate;
    s->frames = frames;
    s->pcm.assign(static_cast<const float*>(pcm), static_cast<const float*>(pcm) + frames * dc.channels);
    s->name = name;
    ma_free(pcm, nullptr);
    const uint32_t id = impl_->nextSound++;
    impl_->sounds[id] = std::move(s);
    return id;
}

Result<void> Audio::destroySound(uint32_t sound) {
    if (!impl_->sounds.erase(sound)) return makeError(err::HANDLE_1, std::format("sound {} does not exist", sound));
    return {};
}

Result<double> Audio::soundDuration(uint32_t sound) const {
    auto it = impl_->sounds.find(sound);
    if (it == impl_->sounds.end()) return makeError(err::HANDLE_1, std::format("sound {} does not exist", sound));
    return static_cast<double>(it->second->frames) / it->second->sampleRate;
}

Result<uint32_t> Audio::play(const PlayDesc& desc) {
    Impl& d = *impl_;
    if (!d.engineReady) return makeError(err::AUDIO_1, "the audio engine is not running");
    auto it = d.sounds.find(desc.sound);
    if (it == d.sounds.end()) return makeError(err::HANDLE_1, std::format("sound {} does not exist", desc.sound));
    Sound& snd = *it->second;
    // Find a free slot (finished sources are freed here too, so a burst of one-shots does not grow the table).
    size_t slot = d.sources.size();
    for (size_t i = 0; i < d.sources.size(); ++i) {
        if (d.sources[i] && d.sources[i]->initialised && ma_sound_at_end(&d.sources[i]->sound)) d.release(static_cast<uint32_t>(i));
        if (!d.sources[i] && slot == d.sources.size()) slot = i;
    }
    if (slot == d.sources.size()) {
        if (slot >= 0xFFFFFE) return makeError(err::AUDIO_1, "too many sounds are playing");
        d.sources.emplace_back();
        d.generations.push_back(0);
    }
    auto src = std::make_unique<Source>();
    src->desc = desc;
    ma_audio_buffer_config bc = ma_audio_buffer_config_init(ma_format_f32, snd.channels, snd.frames, snd.pcm.data(), nullptr);
    bc.sampleRate = snd.sampleRate;
    ma_result r = ma_audio_buffer_init(&bc, &src->buffer);
    if (r != MA_SUCCESS) return makeError(err::AUDIO_1, std::format("cannot start sound '{}': {}", snd.name, ma_result_description(r)));
    r = ma_sound_init_from_data_source(&d.engine, &src->buffer, MA_SOUND_FLAG_NO_SPATIALIZATION, nullptr, &src->sound);
    if (r != MA_SUCCESS) {
        ma_audio_buffer_uninit(&src->buffer);
        return makeError(err::AUDIO_1, std::format("cannot start sound '{}': {}", snd.name, ma_result_description(r)));
    }
    src->initialised = true;
    ma_sound_set_pan_mode(&src->sound, ma_pan_mode_pan);
    ma_sound_set_looping(&src->sound, desc.loop ? MA_TRUE : MA_FALSE);
    src->generation = (++d.generations[slot]) & 0xFF;
    if (src->generation == 0) src->generation = d.generations[slot] = 1;
    d.apply(*src);
    ma_sound_start(&src->sound);
    src->info.playing = true;
    const uint32_t handle = makeHandle(src->generation, static_cast<uint32_t>(slot + 1));
    d.sources[slot] = std::move(src);
    return handle;
}

Result<void> Audio::stop(uint32_t source) {
    Source* s = impl_->find(source);
    if (!s) return makeError(err::HANDLE_1, std::format("sound source {} does not exist or has finished", source));
    impl_->release((source & 0xFFFFFFu) - 1);
    return {};
}

#define NOVA_WITH_SOURCE(handle)                                                                                    \
    Source* s = impl_->find(handle);                                                                                \
    if (!s) return makeError(err::HANDLE_1, std::format("sound source {} does not exist or has finished", handle))

Result<void> Audio::setPosition(uint32_t source, const std::array<float, 3>& position) {
    NOVA_WITH_SOURCE(source);
    s->desc.position = position;
    impl_->apply(*s);
    return {};
}
Result<void> Audio::setOcclusion(uint32_t source, float occlusion) {
    NOVA_WITH_SOURCE(source);
    s->occlusion = std::clamp(occlusion, 0.0f, 1.0f);
    impl_->apply(*s);
    return {};
}
Result<void> Audio::setVolume(uint32_t source, float volume) {
    NOVA_WITH_SOURCE(source);
    s->desc.volume = std::max(volume, 0.0f);
    impl_->apply(*s);
    return {};
}
Result<void> Audio::setPitch(uint32_t source, float pitch) {
    NOVA_WITH_SOURCE(source);
    s->desc.pitch = std::clamp(pitch, 0.1f, 10.0f);
    impl_->apply(*s);
    return {};
}
Result<SourceInfo> Audio::info(uint32_t source) const {
    NOVA_WITH_SOURCE(source);
    SourceInfo i = s->info;
    i.playing = s->initialised && !ma_sound_at_end(&s->sound);
    return i;
}

void Audio::setListener(const ListenerDesc& listener) {
    impl_->listener = listener;
    for (auto& s : impl_->sources) {
        if (s && s->initialised) impl_->apply(*s);
    }
}

void Audio::setMasterVolume(float volume) {
    if (impl_->engineReady) ma_engine_set_volume(&impl_->engine, std::max(volume, 0.0f));
}

void Audio::update() {
    Impl& d = *impl_;
    for (size_t i = 0; i < d.sources.size(); ++i) {
        Source* s = d.sources[i].get();
        if (!s) continue;
        if (s->initialised && ma_sound_at_end(&s->sound)) d.release(static_cast<uint32_t>(i));
    }
}

uint32_t Audio::activeSources() const {
    uint32_t n = 0;
    for (const auto& s : impl_->sources) {
        if (s && s->initialised && !ma_sound_at_end(&s->sound)) ++n;
    }
    return n;
}

Result<uint32_t> Audio::render(uint32_t frames, float* out, size_t capacityFloats) {
    Impl& d = *impl_;
    if (!d.engineReady) return makeError(err::AUDIO_1, "the audio engine is not running");
    if (d.device) return makeError(err::AUDIO_1, "render is only available without a sound device (AudioDesc.device = false)");
    const uint32_t n = static_cast<uint32_t>(std::min<size_t>(frames, capacityFloats / 2));
    ma_uint64 read = 0;
    const ma_result r = ma_engine_read_pcm_frames(&d.engine, out, n, &read);
    if (r != MA_SUCCESS && r != MA_AT_END) return makeError(err::AUDIO_1, std::format("mixing failed: {}", ma_result_description(r)));
    return static_cast<uint32_t>(read);
}

}  // namespace nova::audio
