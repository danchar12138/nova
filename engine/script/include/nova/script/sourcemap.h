#pragma once

// Source map v3 decoding, so that errors and console output in the bundled JavaScript point at the original TS lines.

#include <cstdint>
#include <filesystem>
#include <optional>
#include <string>
#include <vector>

namespace nova::script {

struct SourcePosition {
    std::string file;   // path as written in the map's `sources`, resolved against the map location when possible
    uint32_t line = 0;  // 1-based
    uint32_t column = 0;  // 1-based
    std::string name;   // original identifier, if the map has one
};

class SourceMap {
public:
    /// Parses a source map JSON document. `baseDir` resolves relative `sources`. Returns false on malformed input.
    bool parse(const std::string& json, const std::filesystem::path& baseDir);

    /// Maps a position in the generated file (1-based line and column) to the original source.
    std::optional<SourcePosition> lookup(uint32_t line, uint32_t column) const;

    bool empty() const { return lines_.empty(); }

private:
    struct Segment {
        uint32_t genColumn;
        uint32_t source;
        uint32_t line;
        uint32_t column;
        int32_t name;
    };
    std::vector<std::vector<Segment>> lines_;  // per generated line, sorted by genColumn
    std::vector<std::string> sources_;
    std::vector<std::string> names_;
};

}  // namespace nova::script
