#pragma once

#include <algorithm>
#include <cmath>
#include <nlohmann/json.hpp>
#include <string>

namespace nova {
// Offline tools read the same field definitions as the native handlers.
inline std::string validateFields(const nlohmann::json& fields, nlohmann::json& object) {
    if (!object.is_object())
        return "expected an object";
    for (const auto& [name, value] : object.items()) {
        if (!fields.contains(name))
            return "unknown field '" + name + "'";
        const auto& rule = fields.at(name);
        const auto& type = rule.at("type");
        bool valid = type == "json" || (type == "array" && value.is_array()) ||
                     (type == "string" && value.is_string()) || (type == "boolean" && value.is_boolean()) ||
                     (type == "number" && value.is_number() && std::isfinite(value.get<double>())) ||
                     (type == "uint" && value.is_number_unsigned());
        if (valid && rule.contains("min"))
            valid = value >= rule.at("min");
        if (valid && rule.contains("max"))
            valid = value <= rule.at("max");
        if (valid && rule.contains("choices")) {
            const auto& choices = rule.at("choices");
            valid = std::find(choices.begin(), choices.end(), value) != choices.end();
        }
        if (!valid)
            return name + " expects " + rule.dump();
    }
    for (const auto& [name, rule] : fields.items()) {
        if (object.contains(name))
            continue;
        if (rule.contains("default"))
            object[name] = rule.at("default");
        else if (!rule.value("optional", false))
            return "missing field '" + name + "'";
    }
    return {};
}
}  // namespace nova
