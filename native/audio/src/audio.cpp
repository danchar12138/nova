// miniaudio engine wrapper with our own spatialization math (bearing, elevation, distance attenuation, occlusion).

#include "nova/audio/audio.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <format>
#include <unordered_map>

#include <miniaudio.h>

#include "nova/core/log.h"

// Defined in third_party/src/glue/stb_vorbis_impl.cpp (stb_vorbis built as C++).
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
    std::shared_ptr<const std::vector<float>> pcm;   // interleaved; sources that play it share the data, so a reload or destroy never pulls it out from under them
    uint32_t channels = 1;
    uint32_t sampleRate = 48000;
    uint64_t frames = 0;
    std::string name;
};

// Freeverb (Schroeder-Moorer): eight damped feedback combs and four allpasses per channel, in the node graph as an insert effect. No randomness, per-sample
// parameter ramps and state that is owned by the mixing thread, so the same calls give the same samples.
struct ReverbNode {
    ma_node_base base{};   // first member: miniaudio hands the node back as a ma_node*
    std::atomic<float> targetWet{0.0f}, room{0.5f}, damping{0.5f}, rampFrames{12000.0f};
    float curWet = 0.0f;
    bool active = false;
    struct Comb { std::vector<float> buf; size_t pos = 0; float store = 0.0f; };
    struct Allpass { std::vector<float> buf; size_t pos = 0; };
    std::array<std::array<Comb, 8>, 2> combs;
    std::array<std::array<Allpass, 4>, 2> allpasses;

    void init(uint32_t rate) {
        static constexpr int kComb[8] = {1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617};
        static constexpr int kAllpass[4] = {556, 441, 341, 225};
        const double scale = static_cast<double>(rate) / 44100.0;
        for (int ch = 0; ch < 2; ++ch) {
            for (int i = 0; i < 8; ++i) combs[ch][i].buf.assign(static_cast<size_t>((kComb[i] + ch * 23) * scale), 0.0f);
            for (int i = 0; i < 4; ++i) allpasses[ch][i].buf.assign(static_cast<size_t>((kAllpass[i] + ch * 23) * scale), 0.0f);
        }
    }
    void clear() {
        for (auto& chn : combs) for (auto& c : chn) { std::fill(c.buf.begin(), c.buf.end(), 0.0f); c.pos = 0; c.store = 0.0f; }
        for (auto& chn : allpasses) for (auto& a : chn) { std::fill(a.buf.begin(), a.buf.end(), 0.0f); a.pos = 0; }
    }
    static float undenormal(float v) { return std::fabs(v) < 1e-20f ? 0.0f : v; }

    static void process(ma_node* pNode, const float** ppIn, ma_uint32* pCountIn, float** ppOut, ma_uint32* pCountOut) {
        auto* self = reinterpret_cast<ReverbNode*>(pNode);
        const float* in = ppIn[0];
        float* out = ppOut[0];
        const ma_uint32 n = *pCountOut < *pCountIn ? *pCountOut : *pCountIn;
        const float target = self->targetWet.load();
        if (!self->active && target <= 0.0f && self->curWet <= 0.0f) {   // idle: pass through without touching the tail
            std::memcpy(out, in, static_cast<size_t>(n) * 2 * sizeof(float));
            *pCountIn = *pCountOut = n;
            return;
        }
        if (!self->active) { self->clear(); self->active = true; }
        const float room = std::clamp(self->room.load(), 0.0f, 1.0f), damping = std::clamp(self->damping.load(), 0.0f, 1.0f);
        const float feedback = 0.7f + 0.28f * room, damp = damping * 0.4f;
        const float step = 1.0f / std::max(1.0f, self->rampFrames.load());
        for (ma_uint32 i = 0; i < n; ++i) {
            if (self->curWet < target) self->curWet = std::min(target, self->curWet + step);
            else if (self->curWet > target) self->curWet = std::max(target, self->curWet - step);
            const float l = in[i * 2], r = in[i * 2 + 1];
            const float feed = (l + r) * 0.015f;
            float wet[2];
            for (int ch = 0; ch < 2; ++ch) {
                float sum = 0.0f;
                for (auto& c : self->combs[ch]) {
                    const float o = undenormal(c.buf[c.pos]);
                    c.store = undenormal(o * (1.0f - damp) + c.store * damp);
                    c.buf[c.pos] = feed + c.store * feedback;
                    if (++c.pos >= c.buf.size()) c.pos = 0;
                    sum += o;
                }
                for (auto& a : self->allpasses[ch]) {
                    const float b = undenormal(a.buf[a.pos]);
                    a.buf[a.pos] = sum + b * 0.5f;
                    if (++a.pos >= a.buf.size()) a.pos = 0;
                    sum = b - sum;
                }
                wet[ch] = sum;
            }
            out[i * 2] = l + wet[0] * self->curWet * 3.0f;
            out[i * 2 + 1] = r + wet[1] * self->curWet * 3.0f;
        }
        *pCountIn = *pCountOut = n;
        if (self->curWet <= 0.0f && target <= 0.0f) self->active = false;   // the tail is cut when the wet level reaches zero
    }
};

ma_node_vtable g_reverbVtable = {ReverbNode::process, nullptr, 1, 1, MA_NODE_FLAG_CONTINUOUS_PROCESSING};

struct Bus {
    std::string name;
    uint32_t parent = 0;
    std::unique_ptr<ma_sound_group> group;
    std::unique_ptr<ReverbNode> reverb;
};

struct Source {
    std::shared_ptr<const std::vector<float>> data;   // keeps the samples `buffer` points at alive
    ma_audio_buffer buffer{};
    ma_sound sound{};
    bool initialised = false;
    PlayDesc desc;
    float occlusion = 0.0f;
    SourceInfo info;
    uint32_t generation = 0;
    uint32_t bus = 2;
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
    std::vector<std::unique_ptr<Bus>> buses;   // index = bus handle; 0 master, 1 music, 2 sfx, 3 voice

    ma_node* busInput(uint32_t index) { return index < buses.size() ? static_cast<ma_node*>(buses[index]->group.get()) : ma_engine_get_endpoint(&engine); }
    // Where the output of the bus goes: its parent's input (the parent's reverb is in front of the parent's group output, not behind it).
    ma_node* busParentInput(uint32_t index) { return index == 0 ? ma_engine_get_endpoint(&engine) : busInput(buses[index]->parent); }

    Result<uint32_t> addBus(const std::string& name, uint32_t parent) {
        auto b = std::make_unique<Bus>();
        b->name = name;
        b->parent = parent;
        b->group = std::make_unique<ma_sound_group>();
        ma_sound_group* parentGroup = name == "master" ? nullptr : buses[parent]->group.get();
        const ma_result r = ma_sound_group_init(&engine, MA_SOUND_FLAG_NO_SPATIALIZATION, parentGroup, b->group.get());
        if (r != MA_SUCCESS) return makeError(err::AUDIO_1, std::format("cannot create the audio bus '{}': {}", name, ma_result_description(r)));
        buses.push_back(std::move(b));
        return static_cast<uint32_t>(buses.size() - 1);
    }

    Source* find(uint32_t handle) const {
        const uint32_t index = (handle & 0xFFFFFFu);
        if (index == 0 || index > sources.size()) return nullptr;
        Source* s = sources[index - 1].get();
        return s && s->generation == (handle >> 24) ? s : nullptr;
    }

    void refresh(Source& s) {
        SourceInfo& i = s.info;
        const PlayDesc& d = s.desc;
        i.volume = d.volume;
        i.pitch = d.pitch;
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
    if (!d.engineReady) {
        log::error(err::AUDIO_1, "audio", "the audio engine failed to start: {}", ma_result_description(r));
        return;
    }
    d.addBus("master", 0);
    for (const char* name : {"music", "sfx", "voice"}) d.addBus(name, 0);
}

Audio::~Audio() {
    Impl& d = *impl_;
    for (size_t i = 0; i < d.sources.size(); ++i) d.release(static_cast<uint32_t>(i));
    for (size_t i = d.buses.size(); i-- > 0;) {   // children before parents
        if (d.buses[i]->reverb) ma_node_uninit(&d.buses[i]->reverb->base, nullptr);
        ma_sound_group_uninit(d.buses[i]->group.get());
    }
    if (d.engineReady) ma_engine_uninit(&d.engine);
}

bool Audio::hasDevice() const { return impl_->device; }
uint32_t Audio::sampleRate() const { return impl_->rate; }

namespace {

Result<std::unique_ptr<Sound>> makeSound(std::vector<float> samples, uint32_t sampleRate, uint32_t channels, const std::string& name) {
    if (channels == 0 || channels > 8 || sampleRate < 8000 || sampleRate > 384000) return makeError(err::AUDIO_1, std::format("sound '{}': {} channels at {} Hz is not supported", name, channels, sampleRate));
    if (samples.empty() || samples.size() % channels != 0) return makeError(err::AUDIO_1, std::format("sound '{}': {} samples do not fit {} channels", name, samples.size(), channels));
    if (!std::ranges::all_of(samples, [](float v) { return std::isfinite(v); }))
        return makeError(err::AUDIO_1, std::format("sound '{}' has nonfinite PCM samples", name));
    auto s = std::make_unique<Sound>();
    s->frames = samples.size() / channels;
    s->pcm = std::make_shared<const std::vector<float>>(std::move(samples));
    s->channels = channels;
    s->sampleRate = sampleRate;
    s->name = name;
    return s;
}

// wav, mp3, flac (miniaudio) and ogg (stb_vorbis) bytes to a sound.
Result<std::unique_ptr<Sound>> decodeSound(const uint8_t* data, size_t size, const std::string& name) {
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
        return makeSound(std::move(pcm), static_cast<uint32_t>(rate), static_cast<uint32_t>(channels), name);
    }
    ma_decoder_config dc = ma_decoder_config_init(ma_format_f32, 0, 0);
    ma_uint64 frames = 0;
    void* pcm = nullptr;
    const ma_result r = ma_decode_memory(data, size, &dc, &frames, &pcm);
    if (r != MA_SUCCESS || !pcm || frames == 0) return makeError(err::AUDIO_1, std::format("cannot decode sound '{}' ({}); wav, mp3, flac and ogg are supported", name, ma_result_description(r)));
    std::vector<float> samples(static_cast<const float*>(pcm), static_cast<const float*>(pcm) + frames * dc.channels);
    ma_free(pcm, nullptr);
    return makeSound(std::move(samples), dc.sampleRate, dc.channels, name);
}

}  // namespace

Result<uint32_t> Audio::createSound(const std::vector<float>& samples, uint32_t sampleRate, uint32_t channels, const std::string& name) {
    auto s = makeSound(samples, sampleRate, channels, name);
    if (!s) return s.error();
    const uint32_t id = impl_->nextSound++;
    impl_->sounds[id] = std::move(s.value());
    return id;
}

Result<uint32_t> Audio::loadSound(const uint8_t* data, size_t size, const std::string& name) {
    auto s = decodeSound(data, size, name);
    if (!s) return s.error();
    const uint32_t id = impl_->nextSound++;
    impl_->sounds[id] = std::move(s.value());
    return id;
}

Result<double> Audio::replaceSound(uint32_t sound, const uint8_t* data, size_t size, const std::string& name) {
    auto it = impl_->sounds.find(sound);
    if (it == impl_->sounds.end()) return makeError(err::HANDLE_1, std::format("sound {} does not exist", sound));
    auto s = decodeSound(data, size, name);
    if (!s) return s.error();
    it->second = std::move(s.value());   // sources that are playing keep the old samples until they end
    return static_cast<double>(it->second->frames) / it->second->sampleRate;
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
    if (!std::isfinite(desc.volume) || !std::isfinite(desc.pitch) || !std::isfinite(desc.minDistance) ||
        !std::isfinite(desc.maxDistance) || !std::isfinite(desc.rolloff) || desc.rolloff < 0 ||
        !std::ranges::all_of(desc.position, [](float v) { return std::isfinite(v); }))
        return makeError(
            err::AUDIO_1,
            std::format("sound {} requires finite playback parameters and nonnegative rolloff", desc.sound));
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
    src->desc.volume = std::max(desc.volume, 0.0f);
    src->desc.pitch = std::clamp(desc.pitch, 0.1f, 10.0f);
    src->data = snd.pcm;
    ma_audio_buffer_config bc = ma_audio_buffer_config_init(ma_format_f32, snd.channels, snd.frames, snd.pcm->data(), nullptr);
    bc.sampleRate = snd.sampleRate;
    ma_result r = ma_audio_buffer_init(&bc, &src->buffer);
    if (r != MA_SUCCESS) return makeError(err::AUDIO_1, std::format("cannot start sound '{}': {}", snd.name, ma_result_description(r)));
    src->bus = desc.bus < d.buses.size() ? desc.bus : 2;
    r = ma_sound_init_from_data_source(&d.engine, &src->buffer, MA_SOUND_FLAG_NO_SPATIALIZATION, d.buses[src->bus]->group.get(), &src->sound);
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
    if (!std::ranges::all_of(position, [](float v) { return std::isfinite(v); }))
        return makeError(err::AUDIO_1, std::format("source {} position must be finite", source));
    s->desc.position = position;
    impl_->apply(*s);
    return {};
}
Result<void> Audio::setOcclusion(uint32_t source, float occlusion) {
    NOVA_WITH_SOURCE(source);
    if (!std::isfinite(occlusion))
        return makeError(err::AUDIO_1, std::format("source {} occlusion must be finite", source));
    s->occlusion = std::clamp(occlusion, 0.0f, 1.0f);
    impl_->apply(*s);
    return {};
}
Result<void> Audio::setVolume(uint32_t source, float volume) {
    NOVA_WITH_SOURCE(source);
    if (!std::isfinite(volume))
        return makeError(err::AUDIO_1, std::format("source {} volume must be finite", source));
    s->desc.volume = std::max(volume, 0.0f);
    impl_->apply(*s);
    return {};
}
Result<void> Audio::setPitch(uint32_t source, float pitch) {
    NOVA_WITH_SOURCE(source);
    if (!std::isfinite(pitch))
        return makeError(err::AUDIO_1, std::format("source {} pitch must be finite", source));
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

Result<uint32_t> Audio::bus(const std::string& name, uint32_t parent) {
    Impl& d = *impl_;
    if (!d.engineReady) return makeError(err::AUDIO_1, "the audio engine is not running");
    if (name.empty()) return makeError(err::AUDIO_1, "an audio bus needs a name");
    for (size_t i = 0; i < d.buses.size(); ++i) {
        if (d.buses[i]->name == name) return static_cast<uint32_t>(i);
    }
    if (parent >= d.buses.size()) return makeError(err::HANDLE_1, std::format("audio bus {} does not exist", parent));
    return d.addBus(name, parent);
}

Result<void> Audio::setBusGain(uint32_t bus, float gain, float rampSeconds) {
    Impl& d = *impl_;
    if (bus >= d.buses.size()) return makeError(err::HANDLE_1, std::format("audio bus {} does not exist", bus));
    if (!std::isfinite(gain) || !std::isfinite(rampSeconds))
        return makeError(err::AUDIO_1, "bus gain and ramp time must be finite");
    const ma_uint64 frames = static_cast<ma_uint64>(std::max(rampSeconds, 0.0f) * static_cast<float>(d.rate));
    ma_sound_set_fade_in_pcm_frames(d.buses[bus]->group.get(), -1.0f, std::max(gain, 0.0f), std::max<ma_uint64>(frames, 1));
    return {};
}

Result<void> Audio::setBusReverb(uint32_t bus, const ReverbDesc& reverb) {
    Impl& d = *impl_;
    if (bus >= d.buses.size()) return makeError(err::HANDLE_1, std::format("audio bus {} does not exist", bus));
    if (!std::isfinite(reverb.wet) || !std::isfinite(reverb.room) || !std::isfinite(reverb.damping) ||
        !std::isfinite(reverb.rampSeconds))
        return makeError(err::AUDIO_1, "reverb parameters must be finite");
    Bus& b = *d.buses[bus];
    if (!b.reverb) {
        if (reverb.wet <= 0.0f) return {};   // nothing to insert yet
        auto node = std::make_unique<ReverbNode>();
        node->init(d.rate);
        ma_node_config nc = ma_node_config_init();
        nc.vtable = &g_reverbVtable;
        const ma_uint32 channels = 2;
        nc.pInputChannels = &channels;
        nc.pOutputChannels = &channels;
        const ma_result r = ma_node_init(ma_engine_get_node_graph(&d.engine), &nc, nullptr, &node->base);
        if (r != MA_SUCCESS) return makeError(err::AUDIO_1, std::format("cannot create the reverb of bus '{}': {}", b.name, ma_result_description(r)));
        ma_node_attach_output_bus(&node->base, 0, d.busParentInput(bus), 0);
        ma_node_attach_output_bus(b.group.get(), 0, &node->base, 0);
        b.reverb = std::move(node);
    }
    ReverbNode& n = *b.reverb;
    n.room = reverb.room;
    n.damping = reverb.damping;
    n.rampFrames = std::max(1.0f, reverb.rampSeconds * static_cast<float>(d.rate));
    n.targetWet = std::clamp(reverb.wet, 0.0f, 1.0f);
    return {};
}

Result<uint32_t> Audio::busActive(uint32_t bus) const {
    const Impl& d = *impl_;
    if (bus >= d.buses.size()) return makeError(err::HANDLE_1, std::format("audio bus {} does not exist", bus));
    uint32_t n = 0;
    for (const auto& s : d.sources) {
        if (!s || !s->initialised || ma_sound_at_end(&s->sound)) continue;
        for (uint32_t b = s->bus;; b = d.buses[b]->parent) {   // the bus and its ancestors
            if (b == bus) { ++n; break; }
            if (b == 0) break;
        }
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
