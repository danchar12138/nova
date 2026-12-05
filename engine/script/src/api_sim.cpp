// Implementations of the native simulation API declared in api/sim_api.h.

#include "../api/sim_api.h"

#include <nlohmann/json.hpp>

#include "host_internal.h"

namespace nova::script::api {
namespace {
std::string g_result;
bool g_finished = false;
}  // namespace

Result<void> simReport(const std::string& json) {
    auto parsed = nlohmann::json::parse(json, nullptr, false);
    if (parsed.is_discarded() || !parsed.is_object()) return makeError(err::SIM_1, "sim.report needs a JSON object (numbers, strings, booleans)");
    g_result = parsed.dump();
    return {};
}
Result<void> simFinish() {
    g_finished = true;
    return {};
}
std::string simResultJson() { return g_result; }
bool simFinished() { return g_finished; }
void simReset() {
    g_result.clear();
    g_finished = false;
}

}  // namespace nova::script::api
