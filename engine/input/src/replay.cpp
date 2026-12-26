#include "nova/input/replay.h"

#include <algorithm>
#include <cmath>
#include <fstream>
#include <limits>
#include <nlohmann/json.hpp>
#include <sstream>

#include "nova/core/fields.h"

namespace nova::input {
namespace {

using nlohmann::json;
using Type = platform::InputEvent::Type;

const json& schema() {
    static const auto contract = json::parse(
#include "replay.def"
    );
    return contract;
}

const char* typeName(Type t) {
    switch (t) {
        case Type::Key: return "key";
        case Type::MouseMove: return "mouse_move";
        case Type::MouseButton: return "mouse_button";
        case Type::Wheel: return "wheel";
        case Type::Text: return "text";
        case Type::GamepadButton: return "gamepad_button";
        case Type::GamepadAxis: return "gamepad_axis";
    }
    return "key";
}

json toJsonValue(const platform::InputEvent& e) {
    json j = {{"type", typeName(e.type)}};
    switch (e.type) {
        case Type::Key: j["key"] = e.key; j["down"] = e.down; break;
        case Type::MouseMove:
            j["x"] = e.x;
            j["y"] = e.y;
            if (e.hasDelta) {
                j["dx"] = e.dx;
                j["dy"] = e.dy;
            }
            break;
        case Type::MouseButton:
            j["button"] = e.button;
            j["down"] = e.down;
            if (e.hasPosition) {
                j["x"] = e.x;
                j["y"] = e.y;
            }
            break;
        case Type::Wheel: j["x"] = e.x; j["y"] = e.y; break;
        case Type::Text: j["text"] = e.key; break;
        case Type::GamepadButton: j["pad"] = e.pad; j["button"] = e.key; j["down"] = e.down; break;
        case Type::GamepadAxis: j["pad"] = e.pad; j["axis"] = e.key; j["value"] = e.x; break;
    }
    if (e.clientWidth && e.clientHeight) {
        j["clientWidth"] = e.clientWidth;
        j["clientHeight"] = e.clientHeight;
    }
    return j;
}

// Reads one event object; the nlohmann exceptions of type mismatches are caught by the caller.
Result<platform::InputEvent> eventFromValue(json j, const std::string& where) {
    if (!j.is_object() || !j.contains("type") || !j["type"].is_string()) {
        return makeError(err::CTL_2, where + ": an event needs a string 'type'");
    }
    platform::InputEvent e;
    const std::string type = j["type"].get<std::string>();
    j.erase("type");
    const auto& types = schema().at("events");
    if (!types.contains(type))
        return makeError(err::CTL_2, where + ": unknown event type '" + type + "'");
    if (auto error = validateFields(types.at(type), j); !error.empty())
        return makeError(err::CTL_2, where + ": " + error);
    if (type == "key") {
        e.type = Type::Key;
        e.key = j["key"].get<std::string>();
        e.down = j.at("down").get<bool>();
    } else if (type == "mouse_move" || type == "mouse_button") {
        const bool move = type == "mouse_move";
        e.type = move ? Type::MouseMove : Type::MouseButton;
        if (move) {
            e.hasDelta = j.contains("dx") || j.contains("dy");
            e.dx = j.value("dx", 0.0f);
            e.dy = j.value("dy", 0.0f);
        } else {
            e.button = j.at("button").get<int>();
            e.down = j.at("down").get<bool>();
        }
        e.hasPosition = j.contains("x") && j.contains("y");
        if (!e.hasPosition && (move || j.contains("x") || j.contains("y")))
            return makeError(
                err::CTL_2,
                where + ": " + type + " needs both x and y in client pixels; omit both on a button to keep the cursor");
        if (e.hasPosition) {
            e.x = j.at("x").get<float>();
            e.y = j.at("y").get<float>();
        }
        if (!std::isfinite(e.x) || !std::isfinite(e.y) || !std::isfinite(e.dx) || !std::isfinite(e.dy))
            return makeError(err::CTL_2, where + ": mouse coordinates and deltas must be finite");
        if (j.contains("clientWidth") || j.contains("clientHeight")) {
            if (!e.hasPosition || !j.contains("clientWidth") || !j.contains("clientHeight"))
                return makeError(err::CTL_2,
                                 where + ": provide x/y and positive integer clientWidth/clientHeight together");
            e.clientWidth = j["clientWidth"].get<uint32_t>();
            e.clientHeight = j["clientHeight"].get<uint32_t>();
        }
    } else if (type == "wheel") {
        e.type = Type::Wheel;
        e.x = j.value("x", 0.0f);
        e.y = j.value("y", 0.0f);
    } else if (type == "gamepad_button") {
        e.type = Type::GamepadButton;
        e.pad = j.at("pad").get<int>();
        e.key = j.at("button").get<std::string>();
        e.down = j.at("down").get<bool>();
    } else if (type == "gamepad_axis") {
        e.type = Type::GamepadAxis;
        e.pad = j.at("pad").get<int>();
        e.key = j.at("axis").get<std::string>();
        e.x = j.at("value").get<float>();
    } else if (type == "text") {
        e.type = Type::Text;
        e.key = j.at("text").get<std::string>();
    } else {
        return makeError(err::CTL_2, where + ": unknown event type '" + type + "' (key, mouse_move, mouse_button, wheel, text, gamepad_button, gamepad_axis)");
    }
    if (!std::isfinite(e.x) || !std::isfinite(e.y))
        return makeError(err::CTL_2, where + ": coordinates must be finite");
    return e;
}

}  // namespace

std::string replayContract() {
    return schema().dump();
}

uint64_t Replay::lastFrame() const {
    uint64_t last = 0;
    if (!events.empty()) last = std::max(last, events.back().frame);
    if (!checks.empty()) last = std::max(last, checks.back().frame);
    return last;
}

std::string toJson(const platform::InputEvent& event) { return toJsonValue(event).dump(); }

std::string toJson(const std::vector<platform::InputEvent>& events) {
    json a = json::array();
    for (const auto& e : events) a.push_back(toJsonValue(e));
    return a.dump();
}

Result<std::vector<platform::InputEvent>> parseEvents(const std::string& jsonArray) {
    json doc = json::parse(jsonArray, nullptr, false);
    if (doc.is_discarded() || !doc.is_array()) return makeError(err::CTL_2, "events must be a JSON array of event objects");
    std::vector<platform::InputEvent> out;
    try {
        for (size_t i = 0; i < doc.size(); ++i) {
            auto e = eventFromValue(doc[i], "events[" + std::to_string(i) + "]");
            if (!e) return e.error();
            out.push_back(e.takeValue());
        }
    } catch (const json::exception& ex) {
        return makeError(err::CTL_2, std::string("invalid event: ") + ex.what());
    }
    return out;
}

Result<Replay> loadReplay(const std::filesystem::path& file) {
    std::ifstream in(file, std::ios::binary);
    if (!in) return makeError(err::CTL_2, "cannot read replay file " + file.string());
    std::stringstream buffer;
    buffer << in.rdbuf();
    return parseReplay(buffer.str(), file.string());
}

Result<Replay> parseReplay(const std::string& text, const std::string& name) {
    const std::filesystem::path file = name;
    json doc = json::parse(text, nullptr, false);
    if (doc.is_discarded() || !doc.is_object()) return makeError(err::CTL_2, name + " is not a JSON object");
    Replay replay;
    try {
        if (auto error = validateFields(schema().at("file"), doc); !error.empty())
            return makeError(err::CTL_2, name + ": " + error);
        if (doc.contains("seed")) {
            if (!doc["seed"].is_number_unsigned())
                return makeError(err::CTL_2, "'seed' must be a non-negative integer");
            replay.hasSeed = true;
            replay.seed = doc["seed"].get<uint64_t>();
        }
        if (doc.contains("events")) {
            const json& events = doc["events"];
            if (!events.is_array()) return makeError(err::CTL_2, "'events' must be an array");
            for (size_t i = 0; i < events.size(); ++i) {
                const std::string where = file.filename().string() + ": events[" + std::to_string(i) + "]";
                json timing = json::object();
                json event = events[i];
                if (event.contains("frame")) {
                    timing["frame"] = event.at("frame");
                    event.erase("frame");
                }
                if (auto error = validateFields(schema().at("timing"), timing); !error.empty())
                    return makeError(err::CTL_2, where + ": " + error);
                auto e = eventFromValue(std::move(event), where);
                if (!e) return e.error();
                replay.events.push_back({events[i]["frame"].get<uint64_t>(), e.takeValue()});
            }
        }
        if (doc.contains("checks")) {
            const json& checks = doc["checks"];
            if (!checks.is_array()) return makeError(err::CTL_2, "'checks' must be an array");
            for (size_t i = 0; i < checks.size(); ++i) {
                auto c = checks[i];
                if (auto error = validateFields(schema().at("check"), c); !error.empty())
                    return makeError(err::CTL_2,
                                     file.filename().string() + ": checks[" + std::to_string(i) + "]: " + error);
                replay.checks.push_back({c["frame"].get<uint64_t>(), c["eval"].get<std::string>(), c["equals"].dump()});
            }
        }
    } catch (const json::exception& ex) {
        return makeError(err::CTL_2, file.filename().string() + ": " + ex.what());
    }
    std::stable_sort(replay.events.begin(), replay.events.end(),
                     [](const TimedEvent& a, const TimedEvent& b) { return a.frame < b.frame; });
    std::stable_sort(replay.checks.begin(), replay.checks.end(),
                     [](const ReplayCheck& a, const ReplayCheck& b) { return a.frame < b.frame; });
    return replay;
}

void Recorder::add(uint64_t frame, const std::vector<platform::InputEvent>& events) {
    for (const auto& e : events) events_.push_back({frame, e});
}

Result<void> Recorder::save(const std::filesystem::path& file, bool hasSeed, uint64_t seed) const {
    json doc = {{"version", 1}};
    if (hasSeed) doc["seed"] = seed;
    json events = json::array();
    for (const auto& t : events_) {
        json j = toJsonValue(t.event);
        j["frame"] = t.frame;
        events.push_back(std::move(j));
    }
    doc["events"] = std::move(events);
    doc["checks"] = json::array();
    std::error_code ec;
    std::filesystem::create_directories(file.parent_path(), ec);
    std::ofstream out(file, std::ios::binary);
    if (!out) return makeError(err::IO_1, "cannot write " + file.string());
    out << doc.dump(2) << "\n";
    out.close();
    if (!out)
        return makeError(err::IO_1, "cannot finish writing " + file.string());
    return {};
}

}  // namespace nova::input
