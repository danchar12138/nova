#pragma once

#include <cmath>
#include <map>
#include <string>
#include <nlohmann/json.hpp>

namespace nova::app {

// Marker intervals are sequential GPU timestamp regions, not inclusive lexical graph execution scopes.
inline void attachGraphTimings(nlohmann::json& graphs, const nlohmann::json& perf) {
    if (!graphs.is_array() || !perf.is_object()) return;
    struct Measurement {
        double ms = 0.0;
        size_t invocations = 0;
    };
    std::map<std::string, Measurement> measured;
    std::map<std::string, size_t> owners;
    const bool available = perf.value("passes_available", false);
    if (available && perf.contains("passes") && perf["passes"].is_array()) {
        for (const auto& pass : perf["passes"]) {
            const auto key = pass.contains("timing_key") && pass["timing_key"].is_string() ? pass["timing_key"].get<std::string>() : std::string{};
            if (key.empty() || !pass.contains("gpu_ms") || !pass["gpu_ms"].is_number()) continue;
            const double ms = pass["gpu_ms"].get<double>();
            if (!std::isfinite(ms) || ms < 0.0) continue;
            auto& m = measured[key];
            m.ms += ms;
            ++m.invocations;
        }
    }
    for (const auto& graph : graphs) {
        if (!graph.is_object() || !graph.contains("passes") || !graph["passes"].is_array()) continue;
        for (const auto& pass : graph["passes"]) {
            if (!pass.is_object()) continue;
            const auto key = pass.contains("timing_key") && pass["timing_key"].is_string() ? pass["timing_key"].get<std::string>() : std::string{};
            if (!key.empty()) ++owners[key];
        }
    }
    for (auto& graph : graphs) {
        if (!graph.is_object() || !graph.contains("passes") || !graph["passes"].is_array()) continue;
        size_t count = 0;
        double sum = 0.0;
        for (auto& pass : graph["passes"]) {
            if (!pass.is_object()) continue;
            const auto key = pass.contains("timing_key") && pass["timing_key"].is_string() ? pass["timing_key"].get<std::string>() : std::string{};
            const auto it = measured.find(key);
            const bool unique = !key.empty() && owners[key] == 1;
            const bool found = unique && it != measured.end();
            pass["gpu_ms"] = found ? nlohmann::json(it->second.ms) : nlohmann::json(nullptr);
            pass["timing_invocations"] = found ? nlohmann::json(it->second.invocations) : nlohmann::json(nullptr);
            pass["timing_available"] = found;
            pass["timing_status"] = !available ? "unavailable" : key.empty() ? "missing_identity" : !unique ? "ambiguous_identity" : found ? "measured" : "not_observed";
            if (found) {
                sum += it->second.ms;
                ++count;
            }
        }
        const bool complete = count > 0 && count == graph["passes"].size();
        graph["timing_available"] = complete;
        graph["timing_status"] = complete ? "complete" : count > 0 ? "partial" : "unavailable";
        graph["timing_frame"] = available ? perf.value("passes_frame", nlohmann::json(nullptr)) : nlohmann::json(nullptr);
        graph["gpu_ms_total"] = complete ? nlohmann::json(sum) : nlohmann::json(nullptr);
        graph["gpu_ms_measured"] = count > 0 ? nlohmann::json(sum) : nlohmann::json(nullptr);
        graph["gpu_ms_total_scope"] = "marker_intervals";
        graph["frame_gpu_ms"] = available ? perf.value("gpu_ms", nlohmann::json(nullptr)) : nlohmann::json(nullptr);
    }
}

}  // namespace nova::app
