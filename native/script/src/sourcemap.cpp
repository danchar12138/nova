#include "nova/script/sourcemap.h"

#include <algorithm>
#include <charconv>
#include <nlohmann/json.hpp>

namespace nova::script {
namespace {

// esbuild encodes non-ASCII and reserved characters in source URLs. Decode once for local diagnostics.
std::string sourcePath(const std::string& url) {
    std::string path;
    for (size_t i = 0; i < url.size(); ++i) {
        if (url[i] == '%' && i + 2 < url.size()) {
            unsigned int byte = 0;
            const char* start = url.data() + i + 1;
            const auto result = std::from_chars(start, start + 2, byte, 16);
            if (result.ec == std::errc{} && result.ptr == start + 2 && byte != 0) {
                path.push_back(static_cast<char>(byte));
                i += 2;
                continue;
            }
        }
        path.push_back(url[i]);
    }
    return path;
}

int base64Value(char c) {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '+') return 62;
    if (c == '/') return 63;
    return -1;
}

// Decodes one base64 VLQ value starting at `pos`; returns false at the end of the segment.
bool readVlq(const std::string& text, size_t& pos, int64_t& out) {
    int64_t result = 0;
    int shift = 0;
    bool any = false;
    while (pos < text.size()) {
        int digit = base64Value(text[pos]);
        if (digit < 0) return any;
        ++pos;
        any = true;
        result |= static_cast<int64_t>(digit & 31) << shift;
        if ((digit & 32) == 0) {
            out = (result & 1) ? -(result >> 1) : (result >> 1);
            return true;
        }
        shift += 5;
    }
    return false;
}

}  // namespace

bool SourceMap::parse(const std::string& json, const std::filesystem::path& baseDir) {
    lines_.clear();
    sources_.clear();
    names_.clear();
    nlohmann::json doc = nlohmann::json::parse(json, nullptr, false);
    if (doc.is_discarded() || !doc.contains("mappings") || !doc["mappings"].is_string()) return false;

    std::string sourceRoot = doc.value("sourceRoot", std::string());
    if (doc.contains("sources")) {
        for (const auto& s : doc["sources"]) {
            std::filesystem::path p = std::filesystem::path(sourcePath(sourceRoot)) / sourcePath(s.get<std::string>());
            if (p.is_relative()) p = baseDir / p;
            sources_.push_back(p.lexically_normal().generic_string());
        }
    }
    if (doc.contains("names")) {
        for (const auto& n : doc["names"]) names_.push_back(n.get<std::string>());
    }

    const std::string& mappings = doc["mappings"].get_ref<const std::string&>();
    int64_t source = 0, srcLine = 0, srcColumn = 0, name = 0;
    std::vector<Segment> current;
    int64_t genColumn = 0;
    size_t pos = 0;
    auto endLine = [&] {
        std::sort(current.begin(), current.end(), [](const Segment& a, const Segment& b) { return a.genColumn < b.genColumn; });
        lines_.push_back(std::move(current));
        current.clear();
        genColumn = 0;
    };
    while (pos <= mappings.size()) {
        if (pos == mappings.size()) {
            endLine();
            break;
        }
        char c = mappings[pos];
        if (c == ';') {
            endLine();
            ++pos;
            continue;
        }
        if (c == ',') {
            ++pos;
            continue;
        }
        int64_t v = 0;
        if (!readVlq(mappings, pos, v)) return false;
        genColumn += v;
        Segment seg{static_cast<uint32_t>(genColumn), 0, 0, 0, -1};
        bool hasSource = false;
        if (pos < mappings.size() && mappings[pos] != ',' && mappings[pos] != ';') {
            int64_t ds = 0, dl = 0, dc = 0;
            if (!readVlq(mappings, pos, ds) || !readVlq(mappings, pos, dl) || !readVlq(mappings, pos, dc)) return false;
            source += ds;
            srcLine += dl;
            srcColumn += dc;
            seg.source = static_cast<uint32_t>(source);
            seg.line = static_cast<uint32_t>(srcLine);
            seg.column = static_cast<uint32_t>(srcColumn);
            hasSource = true;
            if (pos < mappings.size() && mappings[pos] != ',' && mappings[pos] != ';') {
                int64_t dn = 0;
                if (!readVlq(mappings, pos, dn)) return false;
                name += dn;
                seg.name = static_cast<int32_t>(name);
            }
        }
        if (hasSource) current.push_back(seg);
    }
    return true;
}

std::optional<SourcePosition> SourceMap::lookup(uint32_t line, uint32_t column) const {
    if (line == 0 || line > lines_.size()) return std::nullopt;
    const auto& segments = lines_[line - 1];
    if (segments.empty()) return std::nullopt;
    uint32_t col0 = column > 0 ? column - 1 : 0;
    auto it = std::upper_bound(segments.begin(), segments.end(), col0,
                               [](uint32_t value, const Segment& s) { return value < s.genColumn; });
    if (it == segments.begin()) return std::nullopt;
    const Segment& seg = *(it - 1);
    if (seg.source >= sources_.size()) return std::nullopt;
    SourcePosition pos;
    pos.file = sources_[seg.source];
    pos.line = seg.line + 1;
    pos.column = seg.column + 1;
    if (seg.name >= 0 && static_cast<size_t>(seg.name) < names_.size()) pos.name = names_[static_cast<size_t>(seg.name)];
    return pos;
}

}  // namespace nova::script
