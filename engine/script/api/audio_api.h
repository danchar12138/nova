#pragma once

// Native audio API as seen by scripts (see gpu_api.h for the annotation rules). Types are in nova/audio/audio.h. One audio engine per
// process; audioShutdown removes it (hot reload does this automatically). lib/nova/audio.ts is the script-facing wrapper.

#include <array>
#include <cstdint>
#include <span>
#include <string>
#include <vector>

#include "nova/audio/audio.h"
#include "nova/core/result.h"

namespace nova::script::api {

void audioShutdown();
void beginAudioCapture();
Result<std::span<const float>> finishAudioFrame(double dt);
std::string audioUsageJson();

// @fn
/// Starts the audio engine. `desc.device` false runs without a sound card (the mix is produced by audioRender only).
Result<void> audioInit(const audio::AudioDesc& desc);

// @fn
/// True when sound reaches a real device (false when silent or without a device).
Result<bool> audioHasDevice();

// @fn
/// Creates a sound from interleaved float samples (-1..1).
Result<uint32_t> audioCreateSound(const std::vector<float>& samples, uint32_t sampleRate, uint32_t channels, const std::string& name);

// @fn
/// Decodes a wav, mp3 or flac file given as bytes into a sound.
Result<uint32_t> audioLoadSound(std::span<const uint8_t> bytes, const std::string& name);

// @fn
/// Decodes new file bytes into an existing sound (asset hot reload); the sound handle stays valid and playing sources finish with the old samples. Returns the new length in seconds.
Result<double> audioReplaceSound(uint32_t sound, std::span<const uint8_t> bytes, const std::string& name);

// @fn
/// Releases a sound (sources already playing keep their own reference to the data until they end).
Result<void> audioDestroySound(uint32_t sound);

// @fn
/// Length of a sound in seconds.
Result<double> audioSoundDuration(uint32_t sound);

// @fn
/// Starts playing a sound; returns the source handle.
Result<uint32_t> audioPlay(const audio::PlayDesc& desc);

// @fn
/// Stops a source.
Result<void> audioStop(uint32_t source);

// @fn
/// Moves a spatial source (metres, world space).
Result<void> audioSetPosition(uint32_t source, const std::array<float, 3>& position);

// @fn
/// Sets how much geometry blocks a source: 0 clear, 1 fully blocked.
Result<void> audioSetOcclusion(uint32_t source, double occlusion);

// @fn
/// Changes a source's volume.
Result<void> audioSetVolume(uint32_t source, double volume);

// @fn
/// Changes a source's pitch (playback speed factor).
Result<void> audioSetPitch(uint32_t source, double pitch);

// @fn
/// The spatial values the mixer uses for a source: bearing, elevation, distance, attenuation, occlusion, gain, pan.
Result<audio::SourceInfo> audioSourceInfo(uint32_t source);

// @fn
/// Position and orientation of the listener.
Result<void> audioSetListener(const audio::ListenerDesc& listener);

// @fn
/// Master volume (1 = unchanged).
Result<void> audioSetMasterVolume(double volume);

// @fn
/// Handle of the mixer bus with this name, created under bus `parent` when new. Buses 0 "master", 1 "music", 2 "sfx" and 3 "voice" exist from the start.
Result<uint32_t> audioBus(const std::string& name, uint32_t parent);

// @fn
/// Sets the linear gain of a bus (the caller combines volume, mute and ducking); it moves there linearly over `rampSeconds` so there are no clicks.
Result<void> audioSetBusGain(uint32_t bus, double gain, double rampSeconds);

// @fn
/// Inserts a deterministic Freeverb reverb at the output of a bus (on first use with `wet` above 0) and sets `wet`, `room`, `damping`.
Result<void> audioSetBusReverb(uint32_t bus, const audio::ReverbDesc& reverb);

// @fn
/// Number of sources playing on a bus and its child buses.
Result<uint32_t> audioBusActive(uint32_t bus);

// @fn
/// Frees finished sources; call once per frame.
Result<void> audioUpdate();

// @fn
/// Number of sources that are playing.
Result<uint32_t> audioActive();

// @fn
/// Without a device: mixes `frames` stereo frames (float32, interleaved) into `out`; returns the frames written.
Result<uint32_t> audioRender(uint32_t frames, std::span<uint8_t> out);

}  // namespace nova::script::api
