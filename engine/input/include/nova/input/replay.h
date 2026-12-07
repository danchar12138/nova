#pragma once

// Input events as JSON, input recording and replay (PLAN sections 3.10, 8.3 and 12.6).
//
// Replay file:
//   { "version": 1, "seed": 7,
//     "events": [ {"frame": 3, "type": "key", "key": "W", "down": true}, {"frame": 9, "type": "mouse_move", "x": 10, "y": 20} ],
//     "checks": [ {"frame": 120, "eval": "player.x", "equals": 4.5} ] }
// `frame` is the 1-based simulation frame in which the script first sees the event; a check runs after that frame.

#include <cstdint>
#include <filesystem>
#include <string>
#include <utility>
#include <vector>

#include "nova/core/result.h"
#include "nova/platform/window.h"

namespace nova::input {

struct TimedEvent {
    uint64_t frame = 0;
    platform::InputEvent event;
};

struct ReplayCheck {
    uint64_t frame = 0;
    std::string eval;         // script expression
    std::string equalsJson;   // expected value as JSON text
};

struct Replay {
    std::vector<TimedEvent> events;   // sorted by frame (stable)
    std::vector<ReplayCheck> checks;  // sorted by frame (stable)
    bool hasSeed = false;
    uint64_t seed = 0;
    uint64_t lastFrame() const;       // the last frame that has an event or check
};

Result<Replay> loadReplay(const std::filesystem::path& file);

/// Parses the text of a replay file; `name` is used in error messages (the file name, or the path inside the game archive).
Result<Replay> parseReplay(const std::string& text, const std::string& name);

/// Parses a JSON array of events without `frame` members (ctl `input.send`).
Result<std::vector<platform::InputEvent>> parseEvents(const std::string& jsonArray);

/// One event as a JSON object text, and a list as a JSON array text (what the scripts receive each frame).
std::string toJson(const platform::InputEvent& event);
std::string toJson(const std::vector<platform::InputEvent>& events);

/// Collects the events that reached the scripts, with their simulation frames, for `record-input=`.
class Recorder {
public:
    void add(uint64_t frame, const std::vector<platform::InputEvent>& events);
    Result<void> save(const std::filesystem::path& file, bool hasSeed, uint64_t seed) const;
    size_t size() const { return events_.size(); }

private:
    std::vector<TimedEvent> events_;
};

}  // namespace nova::input
